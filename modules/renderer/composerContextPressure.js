import {
    createFixedBaselineStore,
    createPressureReports,
    extractReportSystemTokens,
    renderInputSources,
} from './contextPressureReport.js';
/**
 * 聊天输入栏「动态上下文压力」图标与详情浮卡控制器。
 *
 * 计量口径与 VCPChat 发送前压缩判断 100% 同源：
 * - 复用 `measureContextTokens`（优先锚定最近一条 assistant 的上游实报 usage，再叠加之后增量与本地估算）；
 * - 复用 `resolveCompactionBudget`（准确反映自动压缩线、提醒线及托管工具 350K 封顶）；
 * - 实时叠加当前话题的流式增长文本/工具调用与未发送草稿/附件估算。
 */

import {
    estimateTextTokens,
    measureContextTokens,
} from '../chat/contextCompactionService.js';
import {
    effectiveContextHistory,
    isContextCheckpoint,
} from '../chat/contextCompactionState.js';
import { normalizeAgentContextWindowSize, selectAgentContextHistory } from '../chat/chatContextPipeline.js';
import { isVcpCompactionEnabled } from './composerCompactionToggle.js';

export const PRESSURE_RING_RADIUS = 8;
export const PRESSURE_RING_CIRCUMFERENCE = 2 * Math.PI * PRESSURE_RING_RADIUS;
export const FORCE_REINCARNATE_TOKENS = 390_000;

const IMAGE_TOKEN_ESTIMATE = 765;
const IMAGE_ATTACHMENT_RE = /^image\//i;
const FAST_DRAFT_ESTIMATE_THRESHOLD = 200_000;
const SERVER_MACRO_PLACEHOLDER_RE = /\{\{[^{}\r\n]+\}\}/;

const LEVEL_META = Object.freeze({
    idle: Object.freeze({ label: '待命', shortLabel: '空闲' }),
    cool: Object.freeze({ label: '健康', shortLabel: '充裕' }),
    warm: Object.freeze({ label: '黄灯注意', shortLabel: '注意' }),
    high: Object.freeze({ label: '高压预警', shortLabel: '高压' }),
    critical: Object.freeze({ label: '临近上限', shortLabel: '临界' }),
    unbounded: Object.freeze({ label: '未设上限', shortLabel: '无上限' }),
});

/**
 * 将 token 数量格式化为紧凑易读字符串（如 `842`、`12.4K`、`370K`、`1M`）。
 */
export function formatTokenCount(tokens) {
    const n = Number(tokens);
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n < 1000) return String(Math.round(n));
    if (n < 100_000) {
        return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`;
    }
    if (n < 1_000_000) {
        return `${Math.round(n / 1000)}K`;
    }
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
}

/**
 * 将 0..N 比例格式化为百分比文本。
 */
export function formatPressurePercent(ratio, { precise = false } = {}) {
    const n = Number(ratio);
    if (!Number.isFinite(n) || n <= 0) return '0%';
    const pct = n * 100;
    if (pct > 0 && pct < 1) return precise ? `${pct.toFixed(1)}%` : '<1%';
    if (precise && pct < 100) {
        return `${pct.toFixed(1).replace(/\.0$/, '')}%`;
    }
    return `${Math.round(pct)}%`;
}

/**
 * 估算输入框当前未发送草稿与待发附件的 token 增量。
 */
export function estimateDraftTokens({ text = '', attachments = [] } = {}) {
    let tokens = 0;
    const raw = typeof text === 'string' ? text : '';
    if (raw.length > 0) {
        if (raw.length > FAST_DRAFT_ESTIMATE_THRESHOLD) {
            tokens += Math.ceil((raw.length * 1.35) / 3);
        } else {
            tokens += estimateTextTokens(raw);
        }
    }
    if (Array.isArray(attachments) && attachments.length > 0) {
        for (const attachment of attachments) {
            if (!attachment || typeof attachment !== 'object') continue;
            const data = attachment._fileManagerData || attachment;
            const name = attachment.name || data.name || '';
            const extracted = data.extractedText || attachment.extractedText || '';
            if (name || extracted) {
                const combined = `${name}${extracted}`;
                tokens += combined.length > FAST_DRAFT_ESTIMATE_THRESHOLD
                    ? Math.ceil((combined.length * 1.35) / 3)
                    : estimateTextTokens(combined);
            }
            const frames = data.imageFrames || attachment.imageFrames;
            if (Array.isArray(frames) && frames.length > 0) {
                tokens += frames.length * IMAGE_TOKEN_ESTIMATE;
            } else if (IMAGE_ATTACHMENT_RE.test(String(attachment.type || data.type || ''))) {
                tokens += IMAGE_TOKEN_ESTIMATE;
            }
        }
    }
    return tokens;
}

/**
 * 计算无上限模式下的柔和视觉填充比（对数软曲线，参考点 128K，上限封顶 0.86）。
 */
function unboundedFillRatio(tokens) {
    if (!Number.isFinite(tokens) || tokens <= 0) return 0;
    const ratio = Math.log10(1 + tokens / 2000) / Math.log10(1 + 128_000 / 2000);
    return Math.max(0.06, Math.min(0.86, ratio));
}

/**
 * 将前缀缓存命中率格式化为紧凑百分比。
 * 严格小于 100% 时封顶 99% / 99.9%，避免 99.7% 被四舍五入虚报为 100%。
 */
export function formatCacheHitPercent(ratio, { precise = false } = {}) {
    const n = Number(ratio);
    if (!Number.isFinite(n) || n <= 0) return '0%';
    if (n >= 1) return '100%';
    const pct = n * 100;
    if (pct > 0 && pct < 1) return precise ? `${Math.max(0.1, Number(pct.toFixed(1)))}%` : '<1%';
    if (precise) {
        const capped = Math.min(99.9, Number(pct.toFixed(1)));
        return `${capped.toFixed(1).replace(/\.0$/, '')}%`;
    }
    return `${Math.min(99, Math.round(pct))}%`;
}

/**
 * 依据真实窗口占比与压缩预算判定压力等级。
 * 对齐 VCP 双端水位：350K 自动压缩线触发高压预警，390K 强制重生线触发深红临界。
 */
export function resolvePressureLevel({
    hasConversation = false,
    totalTokens = 0,
    limit = null,
    remindTokens = null,
    autoCompactTokens = null,
    reincarnateTokens = null,
    compactionEnabled = true,
} = {}) {
    if (!hasConversation) return 'idle';
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) {
        return limit ? 'cool' : 'idle';
    }
    if (!Number.isFinite(limit) || limit <= 0) {
        return 'unbounded';
    }
    const windowRatio = totalTokens / limit;
    const effectiveAuto = Number.isFinite(autoCompactTokens) && autoCompactTokens > 0
        ? autoCompactTokens
        : Math.floor(limit * 0.85);
    const effectiveRemind = Number.isFinite(remindTokens) && remindTokens > 0
        ? remindTokens
        : Math.min(effectiveAuto, 260_000);
    const effectiveReincarnate = Number.isFinite(reincarnateTokens) && reincarnateTokens > 0
        ? reincarnateTokens
        : (limit >= FORCE_REINCARNATE_TOKENS ? FORCE_REINCARNATE_TOKENS : null);

    if (
        windowRatio >= 0.88
        || totalTokens >= limit
        || (effectiveReincarnate !== null && totalTokens >= effectiveReincarnate)
        || (compactionEnabled && totalTokens >= Math.max(Math.round(effectiveAuto * 1.15), Math.round(limit * 0.85)))
    ) {
        return 'critical';
    }
    if (
        windowRatio >= 0.72
        || (compactionEnabled && totalTokens >= effectiveAuto)
    ) {
        return 'high';
    }
    if (windowRatio >= 0.50 || totalTokens >= effectiveRemind) {
        return 'warm';
    }
    return 'cool';
}

/**
 * 统计会话内上游实报的前缀缓存（Prompt Cache）命中情况。
 * 兼容 OpenAI/Gemini/DeepSeek（prompt_tokens 已含缓存）与 Anthropic/反代（cached > input 时自动兜底分母）。
 */
export function computePromptCacheStats(history = [], liveUsage = null) {
    const list = Array.isArray(history) ? history : [];
    let reportedTurns = 0;
    let sessionCachedTokens = 0;
    let sessionInputTokens = 0;
    let lastCachedTokens = null;
    let lastInputTokens = null;
    let lastCacheCreationTokens = 0;

    const recordUsage = (usage) => {
        if (!usage || typeof usage !== 'object') return;
        const rawInput = Number(usage.cacheInputTokens ?? usage.inputTokens);
        const rawCached = usage.cachedInputTokens;
        if (!Number.isFinite(rawInput) || rawInput <= 0) return;
        const parsedCached = (rawCached !== undefined && rawCached !== null) ? Number(rawCached) : 0;
        const cached = Number.isFinite(parsedCached) && parsedCached >= 0 ? Math.round(parsedCached) : 0;
        const rawCreation = Number(usage.cacheCreationTokens);
        const creation = Number.isFinite(rawCreation) && rawCreation > 0 ? Math.round(rawCreation) : 0;
        const denom = cached > rawInput ? (rawInput + cached + creation) : rawInput;
        if (denom <= 0) return;
        reportedTurns++;
        sessionCachedTokens += cached;
        sessionInputTokens += denom;
        lastCachedTokens = cached;
        lastInputTokens = denom;
        lastCacheCreationTokens = creation;
    };

    for (const msg of list) {
        if (msg?.role !== 'assistant' || !msg.contextUsage || typeof msg.contextUsage !== 'object') continue;
        recordUsage(msg.contextUsage);
    }
    if (liveUsage && typeof liveUsage === 'object') {
        recordUsage(liveUsage);
    }

    if (reportedTurns === 0 || lastInputTokens === null || lastInputTokens <= 0) {
        return {
            available: false,
            reportedTurns: 0,
            lastCachedTokens: null,
            lastInputTokens: null,
            lastCacheCreationTokens: 0,
            lastHitRatio: null,
            sessionCachedTokens: 0,
            sessionInputTokens: 0,
            sessionHitRatio: null,
            level: 'none',
            sessionLevel: 'none',
        };
    }

    const lastHitRatio = Math.max(0, Math.min(1, lastCachedTokens / lastInputTokens));
    const sessionHitRatio = sessionInputTokens > 0
        ? Math.max(0, Math.min(1, sessionCachedTokens / sessionInputTokens))
        : lastHitRatio;
    const toCacheLevel = ratio => (ratio >= 0.7 ? 'high' : (ratio >= 0.3 ? 'mid' : 'low'));
    const level = toCacheLevel(lastHitRatio);
    const sessionLevel = toCacheLevel(sessionHitRatio);

    return {
        available: true,
        reportedTurns,
        lastCachedTokens,
        lastInputTokens,
        lastCacheCreationTokens,
        lastHitRatio,
        sessionCachedTokens,
        sessionInputTokens,
        sessionHitRatio,
        level,
        sessionLevel,
    };
}

function matchesLiveConversation(stream, item, topicId) {
    return Boolean(stream && stream.active !== false && item?.id && topicId
        && stream.itemId === item.id && stream.topicId === topicId
        && (!stream.itemType || stream.itemType === item.type));
}

/**
 * 构建当前会话的完整上下文压力快照（纯函数，无副作用）。
 */
export function computeContextPressureSnapshot({
    selectedItem = null,
    topicId = null,
    history = [],
    settings = {},
    liveStream = null,
    report = null,
    fixedBaseline = null,
    draft = null,
    isCompacting = false,
    compactBlockReason = '',
} = {}) {
    const itemId = selectedItem?.id ?? null;
    const itemType = selectedItem?.type ?? null;
    const hasConversation = Boolean(itemId && topicId && (itemType === 'agent' || itemType === 'group'));
    const compactionEnabled = isVcpCompactionEnabled(settings);
    const localAutoCompactionEnabled = false;

    if (!hasConversation) {
        return {
            hasConversation: false,
            itemId: null,
            itemType: null,
            topicId: null,
            level: 'idle',
            levelLabel: LEVEL_META.idle.label,
            badgeText: '--',
            totalTokens: 0,
            baseTokens: 0,
            fixedTokens: 0,
            historyTokens: 0,
            draftTokens: 0,
            liveStreamTokens: 0,
            limit: null,
            windowRatio: null,
            fillRatio: 0,
            remindTokens: null,
            autoCompactTokens: null,
            reincarnateTokens: null,
            reincarnateReached: false,
            hostedFc: false,
            hostedFcCapTokens: null,
            source: 'estimate',
            baselineApplied: false,
            hasUnexpandedSystemMacros: false,
            calibratedFixedTokens: null,
            compactionEnabled,
            localAutoCompactionEnabled,
            isCompacting: Boolean(isCompacting),
            isStreaming: false,
            checkpointCount: 0,
            messageCount: 0,
            effectiveMessageCount: 0,
            canCompact: false,
            compactDisabledReason: '请先打开一个单聊话题',
            promptCache: computePromptCacheStats([]),
        };
    }

    const config = selectedItem?.config && typeof selectedItem.config === 'object'
        ? selectedItem.config
        : (selectedItem || {});
    const rawHistory = Array.isArray(history) ? history : [];

    let checkpointCount = 0;
    for (const msg of rawHistory) {
        if (isContextCheckpoint(msg)) checkpointCount++;
    }

    const liveMatchesScope = Boolean(
        liveStream
        && typeof liveStream === 'object'
        && liveStream.active !== false
        && (!liveStream.topicId || liveStream.topicId === topicId)
        && (
            (itemType === 'agent' && (!liveStream.itemId || liveStream.itemId === itemId))
            || (itemType === 'group' && (!liveStream.itemId || liveStream.itemId === itemId))
        )
    );

    const workingHistory = liveMatchesScope
        ? [
            ...rawHistory.filter(msg => !liveStream.messageId || msg?.id !== liveStream.messageId),
            {
                id: liveStream.messageId || '__live_stream__',
                role: 'assistant',
                content: typeof liveStream.text === 'string' ? liveStream.text : '',
                ...(Array.isArray(liveStream.tool_calls) && liveStream.tool_calls.length > 0
                    ? { tool_calls: liveStream.tool_calls }
                    : {}),
            },
        ]
        : rawHistory;

    const systemPrompt = itemType === 'agent' ? String(config.systemPrompt || '') : '';
    const windowSize = itemType === 'agent'
        ? normalizeAgentContextWindowSize(config.contextMessageWindowSize)
        : 0;

    const effective = effectiveContextHistory(workingHistory);
    let measured;
    let effectiveCount = 0;
    let effectiveForAnchor = null;
    if (windowSize > 0) {
        const hasPendingDraft = Boolean(draft?.text?.trim?.() || draft?.attachments?.length);
        const pendingSlot = { role: 'user', content: '' };
        const retained = selectAgentContextHistory(hasPendingDraft ? [...effective, pendingSlot] : effective, config);
        effectiveCount = retained.length - Number(retained.includes(pendingSlot));
        measured = measureContextTokens(retained.map(({ contextUsage, ...entry }) => entry), systemPrompt, settings);
    } else {
        effectiveForAnchor = effective;
        effectiveCount = effective.length;
        measured = measureContextTokens(workingHistory, systemPrompt, settings);
    }

    const liveUsage = liveMatchesScope && liveStream.usage && typeof liveStream.usage === 'object'
        && Number.isFinite(Number(liveStream.usage.inputTokens)) && Number(liveStream.usage.inputTokens) > 0
        ? liveStream.usage
        : null;
    const liveText = liveMatchesScope && typeof liveStream.text === 'string' ? liveStream.text : '';
    const liveCalls = liveMatchesScope && Array.isArray(liveStream.tool_calls) ? liveStream.tool_calls : [];
    const liveStreamTokens = liveMatchesScope
        ? estimateTextTokens(liveText)
            + (liveCalls.length > 0 ? estimateTextTokens(JSON.stringify(liveCalls)) : 0)
        : 0;
    const liveTailDeltaTokens = liveUsage
        ? estimateTextTokens(liveText.slice(Math.max(0, Number(liveStream.usageTextOffset) || 0)))
            + (liveCalls.length > Math.max(0, Number(liveStream.usageToolCallCount) || 0)
                ? estimateTextTokens(JSON.stringify(liveCalls.slice(Math.max(0, Number(liveStream.usageToolCallCount) || 0))))
                : 0)
        : 0;

    const draftTokens = draft ? estimateDraftTokens(draft) : 0;
    const measuredBaseTokens = Math.max(0, Number(measured?.total) || 0);
    const rawMeasuredFixed = Math.max(0, Number(measured?.fixed) || 0);
    const hasUnexpandedSystemMacros = itemType === 'agent' && SERVER_MACRO_PLACEHOLDER_RE.test(systemPrompt);
    const validBaseline = Number.isFinite(Number(fixedBaseline)) && Number(fixedBaseline) > 0
        ? Math.round(Number(fixedBaseline))
        : null;
    const completed = liveMatchesScope ? null : effectiveForAnchor?.at(-1);
    const finishedTools = completed?.assistantSegments?.some?.(s => s?.tool_results?.length);
    const current = !(finishedTools && settings?.enableVcpToolInjection === false) && itemType === 'agent' && !windowSize && report &&
        (liveMatchesScope ? liveStream.messageId : effectiveForAnchor?.at(-1)?.id) === report.messageId ? report : null;
    const reportSystemTokens = extractReportSystemTokens(current);
    const increment = liveMatchesScope && current ? Math.max(0, liveStreamTokens - (current.offset || 0)) : 0;
    const canApplyBaseline = !current && !liveUsage && measured?.source !== 'provider_usage'
        && validBaseline !== null && validBaseline > rawMeasuredFixed;
    const baseTokens = current
        ? current.total + increment
        : liveUsage
            ? Math.max(0, Math.round(Number(liveUsage.inputTokens)) + liveTailDeltaTokens)
            : canApplyBaseline
                ? validBaseline + Math.max(0, measuredBaseTokens - rawMeasuredFixed)
                : measuredBaseTokens;
    const providerDerivedFixed = measured?.source === 'provider_usage' && rawMeasuredFixed > 0
        ? rawMeasuredFixed
        : 0;
    const fixedTokens = current
        ? Math.min(baseTokens, reportSystemTokens || providerDerivedFixed || (validBaseline ?? 0))
        : canApplyBaseline
            ? Math.min(baseTokens, validBaseline)
            : Math.min(baseTokens, rawMeasuredFixed);
    const calibratedFixedTokens = reportSystemTokens > 0
        ? Math.min(baseTokens, reportSystemTokens)
        : (providerDerivedFixed > 0 ? Math.min(baseTokens, providerDerivedFixed) : null);
    const historyTokens = Math.max(0, baseTokens - fixedTokens);
    const totalTokens = baseTokens + draftTokens;
    const source = current?.estimated ? 'checkpoint'
        : (current || liveUsage || measured?.source === 'provider_usage')
            ? 'provider_usage'
            : (canApplyBaseline ? 'baseline_estimate' : 'estimate');

    const rawLimit = Number(config.contextTokenLimit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : null;

    let remindTokens = null;
    let autoCompactTokens = null;
    let reincarnateTokens = null;
    let hostedFc = false;
    let hostedFcCapTokens = null;

    if (limit !== null) {
        remindTokens = Math.min(Math.round(limit * 0.7), 260_000);
        const serverTrigger = Number(current?.checkpoint?.triggerTokens);
        autoCompactTokens = Number.isFinite(serverTrigger) && serverTrigger > 0
            ? Math.round(serverTrigger)
            : null;
        reincarnateTokens = limit >= FORCE_REINCARNATE_TOKENS ? FORCE_REINCARNATE_TOKENS : null;
    }

    const reincarnateReached = reincarnateTokens !== null && totalTokens >= reincarnateTokens;
    const level = resolvePressureLevel({
        hasConversation,
        totalTokens,
        limit,
        remindTokens,
        autoCompactTokens,
        reincarnateTokens,
        compactionEnabled,
    });
    const windowRatio = limit !== null ? totalTokens / limit : null;
    const fillRatio = limit !== null
        ? Math.max(0, Math.min(1, windowRatio))
        : unboundedFillRatio(totalTokens);

    const badgeText = isCompacting
        ? '压缩'
        : (windowRatio !== null
            ? formatPressurePercent(windowRatio)
            : (totalTokens > 0 ? formatTokenCount(totalTokens) : '0'));

    const trimmedBlockReason = typeof compactBlockReason === 'string' ? compactBlockReason.trim() : '';
    const canCompact = Boolean(
        hasConversation
        && itemType === 'agent'
        && compactionEnabled
        && effectiveCount >= 2
        && !isCompacting
        && !liveMatchesScope
        && !trimmedBlockReason
    );
    const compactDisabledReason = !compactionEnabled
        ? 'VCP 压缩总开关已关闭，请先开启左侧压缩按钮'
        : itemType !== 'agent'
            ? '群聊暂不支持手动触发后端压缩'
            : isCompacting
                ? '正在执行后端压缩，请稍候'
                : liveMatchesScope
                    ? '请等待当前回复结束后再压缩'
                    : trimmedBlockReason
                        ? trimmedBlockReason
                        : effectiveCount < 2
                            ? '当前话题历史不足，暂无可压腹地'
                            : '';

    const promptCache = computePromptCacheStats(
        liveMatchesScope && liveStream?.messageId
            ? rawHistory.filter(msg => msg?.id !== liveStream.messageId)
            : rawHistory,
        liveUsage
    );
    const highCacheWarning = Boolean(
        canCompact
        && promptCache?.available
        && promptCache.lastHitRatio >= 0.8
        && (windowRatio === null || windowRatio < 0.7)
    );

    return {
        hasConversation,
        itemId,
        itemType,
        topicId,
        level,
        levelLabel: isCompacting
            ? '压缩中'
            : (reincarnateReached ? '强制重生' : (LEVEL_META[level]?.label || '待命')),
        badgeText,
        totalTokens,
        baseTokens,
        fixedTokens,
        historyTokens,
        draftTokens,
        report: current,
        ...(finishedTools && completed.contextUsage?.peakInputTokens ? { previousToolUsage: completed.contextUsage } : {}),
        liveStreamTokens: current ? increment : liveStreamTokens,
        limit,
        windowRatio,
        fillRatio,
        remindTokens,
        autoCompactTokens,
        reincarnateTokens,
        reincarnateReached,
        hostedFc,
        hostedFcCapTokens,
        source,
        baselineApplied: canApplyBaseline,
        hasUnexpandedSystemMacros,
        calibratedFixedTokens,
        compactionEnabled,
        localAutoCompactionEnabled,
        isCompacting: Boolean(isCompacting),
        isStreaming: liveMatchesScope,
        checkpointCount,
        messageCount: rawHistory.length,
        effectiveMessageCount: effectiveCount,
        canCompact,
        compactDisabledReason,
        highCacheWarning,
        promptCache,
    };
}

function buildButtonSummary(snapshot) {
    if (!snapshot.hasConversation) {
        return '上下文压力：未选择对话（点击查看详情）';
    }
    const sourceText = snapshot.source === 'checkpoint' ? '存档后估算'
        : snapshot.source === 'provider_usage' ? '上游实报'
            : snapshot.source === 'baseline_estimate' ? '基线估算' : '本地估算';
    const prev = snapshot.previousToolUsage;
    const hopInfo = prev ? ' · 上轮输入 首跳 ' + prev.inputTokens + ' / 末跳 ' + prev.lastInputTokens + ' / 峰值 ' + prev.peakInputTokens + '；当前为下轮估算' : '';
    const compactState = snapshot.isCompacting
        ? ' · 正在压缩'
        : (!snapshot.compactionEnabled ? ' · 压缩已关闭' : '') + hopInfo;
    if (snapshot.limit !== null) {
        const pct = formatPressurePercent(snapshot.windowRatio, { precise: true });
        return `上下文压力 ${pct}（${snapshot.levelLabel}）· ${formatTokenCount(snapshot.totalTokens)} / ${formatTokenCount(snapshot.limit)} tokens（${sourceText}${compactState}）· 点击查看详情`;
    }
    return `当前上下文约 ${formatTokenCount(snapshot.totalTokens)} tokens（未设上限 · ${sourceText}${compactState}）· 点击查看详情`;
}

function createPopoverDom(doc) {
    const root = doc.createElement('div');
    root.className = 'vcp-context-pressure-popover';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '上下文压力详情');
    root.hidden = true;

    const header = doc.createElement('div');
    header.className = 'vcp-pressure-popover-header';
    const title = doc.createElement('span');
    title.className = 'vcp-pressure-popover-title';
    title.textContent = '上下文压力';
    const pill = doc.createElement('span');
    pill.className = 'vcp-pressure-status-pill';
    header.append(title, pill);

    const headline = doc.createElement('div');
    headline.className = 'vcp-pressure-headline';
    const tokensEl = doc.createElement('span');
    tokensEl.className = 'vcp-pressure-tokens';
    const percentEl = doc.createElement('span');
    percentEl.className = 'vcp-pressure-percent';
    headline.append(tokensEl, percentEl);

    const barTrack = doc.createElement('div');
    barTrack.className = 'vcp-pressure-bar-track';
    const barFill = doc.createElement('div');
    barFill.className = 'vcp-pressure-bar-fill';
    const remindTick = doc.createElement('span');
    remindTick.className = 'vcp-pressure-bar-tick is-remind';
    remindTick.hidden = true;
    const autoTick = doc.createElement('span');
    autoTick.className = 'vcp-pressure-bar-tick is-auto';
    autoTick.hidden = true;
    const reincarnateTick = doc.createElement('span');
    reincarnateTick.className = 'vcp-pressure-bar-tick is-reincarnate';
    reincarnateTick.hidden = true;
    barTrack.append(barFill, remindTick, autoTick, reincarnateTick);

    const grid = doc.createElement('div');
    grid.className = 'vcp-pressure-metrics-grid';
    const makeCell = (labelText, { wide = false } = {}) => {
        const cell = doc.createElement('div');
        cell.className = wide ? 'vcp-pressure-metric-cell is-wide' : 'vcp-pressure-metric-cell';
        const label = doc.createElement('span');
        label.className = 'vcp-pressure-metric-label';
        label.textContent = labelText;
        const value = doc.createElement('span');
        value.className = 'vcp-pressure-metric-value';
        cell.append(label, value);
        grid.appendChild(cell);
        return value;
    };
    const sourceVal = makeCell('计量口径');
    const fixedVal = makeCell('固定底噪');
    const historyVal = makeCell('有效历史');
    const thresholdVal = makeCell('自动压缩线');
    const cacheVal = makeCell('前缀缓存', { wide: true });

    const extraNote = doc.createElement('div');
    extraNote.className = 'vcp-pressure-extra-note';
    extraNote.hidden = true;

    const actions = doc.createElement('div');
    actions.className = 'vcp-pressure-popover-actions';
    const compactBtn = doc.createElement('button');
    compactBtn.type = 'button';
    compactBtn.className = 'vcp-pressure-action-btn is-primary';
    compactBtn.textContent = '立即压缩';
    const refreshBtn = doc.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'vcp-pressure-action-btn';
    refreshBtn.textContent = '刷新';
    actions.append(compactBtn, refreshBtn);

    const sources = doc.createElement('div');
    sources.className = 'vcp-pressure-sources';
    const segments = doc.createElement('div');
    segments.className = 'vcp-pressure-segments';
    const budget = doc.createElement('div');
    budget.className = 'vcp-pressure-budget';
    root.append(header, headline, barTrack, budget, segments, sources, grid, extraNote, actions);
    return {
        root, sources, segments, budget,
        pill,
        tokensEl,
        percentEl,
        barFill,
        remindTick,
        autoTick,
        reincarnateTick,
        sourceVal,
        fixedVal,
        historyVal,
        thresholdVal,
        cacheVal,
        extraNote,
        compactBtn,
        refreshBtn,
    };
}

/**
 * 在聊天输入栏挂载动态上下文压力图标与详情浮卡。
 */
export function mountComposerContextPressure({
    button,
    cacheButton = null,
    composerCard = null,
    input = null,
    getSelectedItem,
    getTopicId,
    getHistory,
    getSettings,
    getAttachments = () => [],
    isCompactionBusy = () => false,
    getCompactionBlockReason = null,
    onCompact = null,
    watchConversationCurrent = null,
    followConversationSelection = null,
    onExternalSettingsUpdated = null,
    settingsEvents = typeof window !== 'undefined' ? window : null,
    notify = () => {},
    debounceMs = 180,
    streamThrottleMs = 240,
} = {}) {
    if (!button) {
        return {
            refresh() {},
            setLiveStream() {},
            clearLiveStream() {},
            acceptPressureEvent() {},
            setCompacting() {},
            getSnapshot() { return null; },
            dispose() {},
        };
    }

    const doc = button.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const win = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
    const hostCard = composerCard || button.closest?.('.chat-input-card') || button.parentElement;

    const ringProgressEl = button.querySelector?.('.vcp-pressure-ring-progress') || null;
    const badgeEl = button.querySelector?.('.vcp-pressure-badge') || null;
    const cacheBadgeEl = cacheButton?.querySelector?.('.vcp-cache-badge') || null;
    const cacheMeterFillEl = cacheButton?.querySelector?.('.vcp-cache-meter-fill') || null;

    if (ringProgressEl) {
        ringProgressEl.setAttribute('stroke-dasharray', PRESSURE_RING_CIRCUMFERENCE.toFixed(2));
    }

    const popover = doc && hostCard ? createPopoverDom(doc) : null;
    if (popover && hostCard) {
        hostCard.appendChild(popover.root);
    }

    let disposed = false;
    let popoverOpen = false;
    const liveStreams = new Map();
    const reports = createPressureReports(win);
    const baselines = createFixedBaselineStore(win);
    let liveStreamState = null;
    let forcedCompacting = false;
    let manualCompactRunning = false;
    let draftTimer = null;
    let streamTimer = null;
    let lastStreamRenderAt = 0;
    let currentSnapshot = null;

    const readDraft = () => ({
        text: typeof input?.value === 'string' ? input.value : '',
        attachments: typeof getAttachments === 'function' ? (getAttachments() || []) : [],
    });

    const renderPopover = (snapshot) => {
        if (!popover) return;
        popover.root.dataset.pressureLevel = snapshot.level;
        popover.root.dataset.compacting = String(snapshot.isCompacting);
        popover.pill.textContent = snapshot.levelLabel;
        renderInputSources(popover.sources, popover.segments, snapshot.report, formatTokenCount);
        const cp = snapshot.report?.checkpoint;
        const localAuto = snapshot.localAutoCompactionEnabled && snapshot.autoCompactTokens;
        const autoBeforeReincarnate = Boolean(
            localAuto && (snapshot.reincarnateTokens === null || snapshot.autoCompactTokens < snapshot.reincarnateTokens)
        );
        const remaining = line => formatTokenCount(Math.max(0, line - snapshot.totalTokens));
        const budgetLead = autoBeforeReincarnate
            ? `距本地自动压缩 ${remaining(localAuto)}`
            : (!snapshot.compactionEnabled
                ? (snapshot.reincarnateTokens !== null ? `压缩已关闭 · 距重生 ${remaining(snapshot.reincarnateTokens)}` : '')
                : (!snapshot.localAutoCompactionEnabled
                    ? (cp?.triggerTokens
                        ? ''
                        : (snapshot.reincarnateTokens !== null
                            ? `后端自动压缩 · 距重生 ${remaining(snapshot.reincarnateTokens)}`
                            : '后端自动压缩已接管'))
                    : (snapshot.reincarnateTokens !== null ? `距强制重生 ${remaining(snapshot.reincarnateTokens)}` : '')));
        popover.budget.textContent = [
            budgetLead,
            cp && `存档已生效 ${formatTokenCount(cp.tokensBefore)} → ${formatTokenCount(cp.tokensAfter)}`,
            cp?.triggerTokens && `服务端触发线 ${formatTokenCount(cp.triggerTokens)}（余 ${remaining(cp.triggerTokens)}）`,
            cp?.waitTokens && `等待线 ${formatTokenCount(cp.waitTokens)}`,
        ].filter(Boolean).join(' · ');

        if (!snapshot.hasConversation) {
            popover.tokensEl.textContent = '未选择会话';
            popover.percentEl.textContent = '--';
            popover.barFill.style.width = '0%';
            popover.remindTick.hidden = true;
            popover.autoTick.hidden = true;
            popover.reincarnateTick.hidden = true;
            popover.sourceVal.textContent = '--';
            popover.fixedVal.textContent = '--';
            popover.historyVal.textContent = '--';
            popover.thresholdVal.textContent = '--';
            popover.cacheVal.textContent = '--';
            popover.cacheVal.dataset.cacheLevel = 'none';
            popover.extraNote.hidden = true;
            popover.compactBtn.hidden = true;
            popover.compactBtn.disabled = true;
            popover.compactBtn.title = snapshot.compactDisabledReason;
            popover.compactBtn.textContent = '立即后端压缩';
            return;
        }

        if (snapshot.limit !== null) {
            popover.tokensEl.textContent = `${formatTokenCount(snapshot.totalTokens)} / ${formatTokenCount(snapshot.limit)}`;
            popover.percentEl.textContent = formatPressurePercent(snapshot.windowRatio, { precise: true });
            popover.barFill.style.width = `${(snapshot.fillRatio * 100).toFixed(1)}%`;

            const remindPct = snapshot.remindTokens !== null
                ? Math.max(0, Math.min(100, (snapshot.remindTokens / snapshot.limit) * 100))
                : null;
            if (remindPct !== null && remindPct > 0 && remindPct < 100) {
                popover.remindTick.hidden = false;
                popover.remindTick.style.left = `${remindPct.toFixed(1)}%`;
                popover.remindTick.title = `提醒线 ${formatTokenCount(snapshot.remindTokens)}`;
            } else {
                popover.remindTick.hidden = true;
            }

            const serverTriggerTokens = Number.isFinite(cp?.triggerTokens) && cp.triggerTokens > 0
                ? cp.triggerTokens
                : null;
            const autoTickTokens = serverTriggerTokens !== null
                ? serverTriggerTokens
                : (snapshot.localAutoCompactionEnabled
                    && snapshot.autoCompactTokens !== null
                    && (snapshot.reincarnateTokens === null || snapshot.autoCompactTokens < snapshot.reincarnateTokens)
                    ? snapshot.autoCompactTokens
                    : null);
            const autoPct = autoTickTokens !== null
                ? Math.max(0, Math.min(100, (autoTickTokens / snapshot.limit) * 100))
                : null;
            if (autoPct !== null && autoPct > 0 && autoPct <= 100) {
                popover.autoTick.hidden = false;
                popover.autoTick.style.left = `${autoPct.toFixed(1)}%`;
                popover.autoTick.title = serverTriggerTokens !== null
                    ? `服务端触发线 ${formatTokenCount(serverTriggerTokens)}`
                    : `自动压缩线 ${formatTokenCount(autoTickTokens)}`;
            } else {
                popover.autoTick.hidden = true;
            }

            const reincarnatePct = snapshot.reincarnateTokens !== null
                ? Math.max(0, Math.min(100, (snapshot.reincarnateTokens / snapshot.limit) * 100))
                : null;
            if (reincarnatePct !== null && reincarnatePct > 0 && reincarnatePct <= 100) {
                popover.reincarnateTick.hidden = false;
                popover.reincarnateTick.style.left = `${reincarnatePct.toFixed(1)}%`;
                popover.reincarnateTick.title = `强制重生线 ${formatTokenCount(snapshot.reincarnateTokens)}`;
            } else {
                popover.reincarnateTick.hidden = true;
            }
        } else {
            popover.tokensEl.textContent = `${formatTokenCount(snapshot.totalTokens)} tokens`;
            popover.percentEl.textContent = snapshot.itemType === 'group' ? '群聊' : '无上限';
            popover.barFill.style.width = `${(snapshot.fillRatio * 100).toFixed(1)}%`;
            popover.remindTick.hidden = true;
            popover.autoTick.hidden = true;
            popover.reincarnateTick.hidden = true;
        }

        popover.sourceVal.textContent = snapshot.source === 'checkpoint' ? '存档后估算'
            : snapshot.source === 'provider_usage' ? '上游实报锚定'
                : snapshot.source === 'baseline_estimate' ? '历史基线估算' : '本地算法估算';
        if (snapshot.previousToolUsage) {
            const u = snapshot.previousToolUsage;
            popover.sourceVal.textContent += ' · 上轮输入 首跳 ' + formatTokenCount(u.inputTokens)
                + ' / 末跳 ' + formatTokenCount(u.lastInputTokens) + ' / 峰值 ' + formatTokenCount(u.peakInputTokens);
        }
        popover.fixedVal.textContent = snapshot.baselineApplied
            ? `≈${formatTokenCount(snapshot.fixedTokens)} tokens（记忆基线）`
            : (snapshot.source === 'estimate' && snapshot.hasUnexpandedSystemMacros
                ? `${formatTokenCount(snapshot.fixedTokens)}+（含未展开宏）`
                : `${formatTokenCount(snapshot.fixedTokens)} tokens`);
        const cpHint = snapshot.checkpointCount > 0 ? ` · ${snapshot.checkpointCount} 压缩点` : '';
        popover.historyVal.textContent = `${formatTokenCount(snapshot.historyTokens)} (${snapshot.effectiveMessageCount}条${cpHint})`;

        if (snapshot.report) {
            popover.fixedVal.textContent = snapshot.fixedTokens ? formatTokenCount(snapshot.fixedTokens) : '未单独计量';
            popover.historyVal.textContent = `${snapshot.effectiveMessageCount} 条`;
        }
        if (!snapshot.compactionEnabled) {
            popover.thresholdVal.textContent = snapshot.reincarnateTokens !== null
                ? `已关闭 · 重生 ${formatTokenCount(snapshot.reincarnateTokens)}`
                : '已关闭绕过';
        } else if (!snapshot.localAutoCompactionEnabled) {
            const backendHead = cp?.triggerTokens ? `后端 ${formatTokenCount(cp.triggerTokens)}` : '后端接管';
            popover.thresholdVal.textContent = snapshot.reincarnateTokens !== null
                ? `${backendHead} · 重生 ${formatTokenCount(snapshot.reincarnateTokens)}`
                : backendHead;
        } else if (snapshot.autoCompactTokens !== null) {
            const fcTag = snapshot.hostedFcCapTokens !== null ? ' (FC)' : '';
            if (snapshot.reincarnateTokens !== null && snapshot.autoCompactTokens >= snapshot.reincarnateTokens) {
                popover.thresholdVal.textContent = `重生 ${formatTokenCount(snapshot.reincarnateTokens)} · 纯文本 ${formatTokenCount(snapshot.autoCompactTokens)}`;
            } else {
                const reincarnateTag = snapshot.reincarnateTokens !== null
                    ? ` · 重生 ${formatTokenCount(snapshot.reincarnateTokens)}`
                    : '';
                popover.thresholdVal.textContent = `${formatTokenCount(snapshot.autoCompactTokens)}${fcTag}${reincarnateTag}`;
            }
        } else {
            popover.thresholdVal.textContent = '未设置上限';
        }

        const pc = snapshot.promptCache;
        if (pc?.available) {
            const parts = pc.reportedTurns >= 2
                ? [
                    `均值 ${formatCacheHitPercent(pc.sessionHitRatio, { precise: true })}`,
                    `上轮 ${formatCacheHitPercent(pc.lastHitRatio, { precise: true })} (${formatTokenCount(pc.lastCachedTokens)} / ${formatTokenCount(pc.lastInputTokens)})`,
                ]
                : [`${formatCacheHitPercent(pc.lastHitRatio, { precise: true })} (${formatTokenCount(pc.lastCachedTokens)} / ${formatTokenCount(pc.lastInputTokens)})`];
            if (pc.lastCacheCreationTokens > 0) {
                parts.push(`写 ${formatTokenCount(pc.lastCacheCreationTokens)}`);
            }
            popover.cacheVal.textContent = parts.join(' · ');
            popover.cacheVal.dataset.cacheLevel = pc.sessionLevel;
        } else {
            popover.cacheVal.textContent = '上游未上报';
            popover.cacheVal.dataset.cacheLevel = 'none';
        }

        const notes = [];
        if (snapshot.reincarnateReached) {
            notes.push(`已达 ${formatTokenCount(snapshot.reincarnateTokens)} 强制重生线，建议立即换新对话接力`);
        }
        if (snapshot.isStreaming) {
            notes.push(snapshot.liveStreamTokens ? `流式生成中（本轮约 +${formatTokenCount(snapshot.liveStreamTokens)}）` : '流式生成中');
        }
        if (!snapshot.baselineApplied && snapshot.source === 'estimate' && snapshot.hasUnexpandedSystemMacros) {
            notes.push('角色卡含服务端占位符，首轮回复后自动校准底噪');
        }
        if (snapshot.draftTokens > 0) {
            notes.push(`含输入框草稿/附件 +${formatTokenCount(snapshot.draftTokens)}`);
        }
        if (snapshot.limit === null && snapshot.itemType === 'agent') {
            notes.push('可在右侧 Agent 设置填写「上下文Token上限」以启用百分比预警');
        }
        if (snapshot.highCacheWarning) {
            notes.push(`上轮缓存命中 ${formatCacheHitPercent(snapshot.promptCache.lastHitRatio, { precise: true })}，低水位强压可能打断热缓存`);
        }
        if (notes.length > 0) {
            popover.extraNote.textContent = notes.join(' · ');
            popover.extraNote.hidden = false;
        } else {
            popover.extraNote.hidden = true;
        }

        const hasRemoteTrigger = typeof onCompact === 'function' && snapshot.itemType === 'agent';
        popover.compactBtn.hidden = !hasRemoteTrigger;
        popover.compactBtn.disabled = !hasRemoteTrigger || !snapshot.canCompact;
        popover.compactBtn.textContent = snapshot.isCompacting ? '压缩中…' : '立即后端压缩';
        popover.compactBtn.title = snapshot.compactDisabledReason
            || (snapshot.highCacheWarning
                ? '低水位强压可能打断热前缀缓存；点击仍会触发后端压缩（不改写本地 history.json）'
                : '触发后端立即压缩并写入 archive.db（不改写本地 history.json，下轮发送 0ms 复用）');
    };

    const render = () => {
        if (disposed) return null;
        const busy = forcedCompacting || manualCompactRunning || Boolean(isCompactionBusy?.());
        const selectedItem = getSelectedItem?.() || null;
        const topicId = getTopicId?.() ?? null;
        const selectedConfig = selectedItem?.config && typeof selectedItem.config === 'object'
            ? selectedItem.config
            : (selectedItem || {});
        const agentSystemPrompt = selectedItem?.type === 'agent' ? String(selectedConfig.systemPrompt || '') : '';
        const agentModel = selectedItem?.type === 'agent' ? String(selectedConfig.model || '') : '';
        const fixedBaseline = selectedItem?.type === 'agent'
            ? baselines.get(selectedItem.id, { systemPrompt: agentSystemPrompt, model: agentModel })
            : null;
        const snapshot = computeContextPressureSnapshot({
            selectedItem,
            topicId,
            history: getHistory?.() || [],
            report: selectedItem?.type === 'agent' && topicId ? reports.get(selectedItem.id, topicId) : null,
            fixedBaseline,
            settings: getSettings?.() || {},
            liveStream: liveStreamState,
            draft: readDraft(),
            isCompacting: busy,
            compactBlockReason: typeof getCompactionBlockReason === 'function' ? (getCompactionBlockReason() || '') : '',
        });
        if (selectedItem?.type === 'agent' && snapshot.calibratedFixedTokens > 0) {
            baselines.record(selectedItem.id, snapshot.calibratedFixedTokens, {
                systemPrompt: agentSystemPrompt,
                model: agentModel,
                rawFixedEstimate: estimateTextTokens(agentSystemPrompt),
                limit: snapshot.limit,
            });
        }
        currentSnapshot = snapshot;

        button.dataset.pressureLevel = snapshot.level;
        button.dataset.compacting = String(snapshot.isCompacting);
        button.dataset.streaming = String(snapshot.isStreaming);
        button.dataset.compactionEnabled = String(snapshot.compactionEnabled);
        button.dataset.pressureSource = snapshot.source;

        if (ringProgressEl) {
            const dashOffset = snapshot.isCompacting
                ? PRESSURE_RING_CIRCUMFERENCE * 0.65
                : PRESSURE_RING_CIRCUMFERENCE * (1 - snapshot.fillRatio);
            const dashOffsetText = dashOffset.toFixed(2);
            ringProgressEl.setAttribute('stroke-dashoffset', dashOffsetText);
            ringProgressEl.style.strokeDashoffset = dashOffsetText;
        }
        if (badgeEl) {
            badgeEl.textContent = snapshot.badgeText;
        }

        const summary = buildButtonSummary(snapshot);
        button.title = summary;
        button.setAttribute('aria-label', summary);

        if (cacheButton) {
            const pc = snapshot.promptCache;
            const cacheLevel = snapshot.hasConversation && pc?.available ? pc.sessionLevel : 'none';
            cacheButton.dataset.cacheLevel = cacheLevel;
            const pctText = snapshot.hasConversation && pc?.available
                ? formatCacheHitPercent(pc.sessionHitRatio)
                : '--';
            if (cacheBadgeEl) {
                cacheBadgeEl.textContent = pctText;
            }
            if (cacheMeterFillEl) {
                const pctWidth = snapshot.hasConversation && pc?.available
                    ? `${Math.max(0, Math.min(100, pc.sessionHitRatio * 100)).toFixed(1)}%`
                    : '0%';
                cacheMeterFillEl.style.width = pctWidth;
            }
            let cacheSummary = '前缀缓存：未选择对话（点击查看详情）';
            if (snapshot.hasConversation) {
                if (pc?.available) {
                    const detailParts = [];
                    if (pc.reportedTurns >= 2) {
                        detailParts.push(`均值 ${formatCacheHitPercent(pc.sessionHitRatio, { precise: true })}（${pc.reportedTurns} 轮累计 ${formatTokenCount(pc.sessionCachedTokens)} / ${formatTokenCount(pc.sessionInputTokens)}）`);
                        detailParts.push(`上轮 ${formatCacheHitPercent(pc.lastHitRatio, { precise: true })}（${formatTokenCount(pc.lastCachedTokens)} / ${formatTokenCount(pc.lastInputTokens)}）`);
                    } else {
                        detailParts.push(`命中 ${formatCacheHitPercent(pc.lastHitRatio, { precise: true })}（${formatTokenCount(pc.lastCachedTokens)} / ${formatTokenCount(pc.lastInputTokens)}）`);
                    }
                    if (pc.lastCacheCreationTokens > 0) {
                        detailParts.push(`写入 ${formatTokenCount(pc.lastCacheCreationTokens)}`);
                    }
                    cacheSummary = `前缀缓存${detailParts.join(' · ')} · 点击查看详情`;
                } else {
                    cacheSummary = '前缀缓存：上游未上报（点击查看详情）';
                }
            }
            cacheButton.title = cacheSummary;
            cacheButton.setAttribute('aria-label', cacheSummary);
        }

        if (popoverOpen) {
            renderPopover(snapshot);
        }
        return snapshot;
    };

    const positionPopover = () => {
        if (!popover || !hostCard) return;
        const cardRect = hostCard.getBoundingClientRect?.();
        const btnRect = button.getBoundingClientRect?.();
        if (!cardRect || !btnRect || cardRect.width <= 0) return;
        const popWidth = Math.min(296, Math.max(220, cardRect.width - 16));
        const rawLeft = btnRect.left - cardRect.left;
        const clampedLeft = Math.max(8, Math.min(rawLeft, Math.max(8, cardRect.width - popWidth - 8)));
        popover.root.style.left = `${Math.round(clampedLeft)}px`;
        popover.root.style.width = `${Math.round(popWidth)}px`;
        if (cardRect.top > 0) popover.root.style.maxHeight = `${Math.max(80, cardRect.top - 22)}px`;
    };

    const setPopoverOpen = (nextOpen) => {
        if (!popover) return;
        const open = Boolean(nextOpen);
        if (popoverOpen === open) return;
        popoverOpen = open;
        popover.root.hidden = !open;
        button.setAttribute('aria-expanded', String(open));
        button.classList.toggle('is-popover-open', open);
        cacheButton?.setAttribute('aria-expanded', String(open));
        cacheButton?.classList.toggle('is-popover-open', open);
        if (open) {
            render();
            positionPopover();
        }
    };

    const onButtonClick = (event) => {
        event?.stopPropagation?.();
        if (disposed) return;
        setPopoverOpen(!popoverOpen);
    };

    const onDocumentPointerDown = (event) => {
        if (!popoverOpen || !popover) return;
        const target = event?.target;
        if (button.contains(target) || cacheButton?.contains?.(target) || popover.root.contains(target)) return;
        setPopoverOpen(false);
    };

    const onDocumentKeyDown = (event) => {
        if (!popoverOpen) return;
        if (event?.key === 'Escape') {
            event.stopPropagation?.();
            setPopoverOpen(false);
            button.focus?.();
        }
    };

    const onWindowBlur = () => {
        if (popoverOpen) setPopoverOpen(false);
    };

    const onCompactClick = async () => {
        if (disposed || manualCompactRunning || typeof onCompact !== 'function') return;
        const snap = render();
        if (!snap?.canCompact) {
            if (snap?.compactDisabledReason) notify?.(snap.compactDisabledReason, 'info');
            return;
        }
        manualCompactRunning = true;
        render();
        try {
            await onCompact({ trigger: 'manual', tier: 'T2' });
        } catch (error) {
            const detail = error?.message || '未知错误';
            notify?.(detail.startsWith('上下文压缩失败') ? detail : `上下文压缩失败：${detail}`, 'error');
        } finally {
            manualCompactRunning = false;
            if (!disposed) render();
        }
    };

    const onRefreshClick = () => {
        if (disposed) return;
        render();
    };

    const scheduleDraftRefresh = () => {
        if (disposed) return;
        if (draftTimer !== null) clearTimeout(draftTimer);
        draftTimer = setTimeout(() => {
            draftTimer = null;
            if (!disposed) render();
        }, debounceMs);
    };

    const setLiveStream = (payload) => {
        if (disposed) return;
        if (!payload || payload.active === false) {
            clearLiveStream(payload?.messageId);
            return;
        }
        const prevUsage = liveStreamState?.usage || null;
        const nextUsage = payload.usage && typeof payload.usage === 'object' ? payload.usage : prevUsage;
        const usageChanged = Boolean(
            nextUsage
            && (
                nextUsage.inputTokens !== prevUsage?.inputTokens
                || nextUsage.cachedInputTokens !== prevUsage?.cachedInputTokens
                || nextUsage.cacheCreationTokens !== prevUsage?.cacheCreationTokens
            )
        );
        const context = payload.context;
        const itemType = payload.itemType ?? (context?.groupId || context?.isGroupMessage ? 'group' : context?.agentId ? 'agent' : null);
        liveStreamState = {
            messageId: payload.messageId || null,
            itemId: payload.itemId ?? context?.agentId ?? context?.groupId ?? null,
            itemType,
            topicId: payload.topicId ?? context?.topicId ?? null,
            text: typeof payload.text === 'string' ? payload.text : '',
            tool_calls: Array.isArray(payload.tool_calls) ? payload.tool_calls : [],
            usage: nextUsage,
            usageTextOffset: payload.usage ? (Number(payload.usageTextOffset) || 0) : (liveStreamState?.usageTextOffset || 0),
            usageToolCallCount: payload.usage ? (Number(payload.usageToolCallCount) || 0) : (liveStreamState?.usageToolCallCount || 0),
            active: true,
        };
        if (liveStreamState.messageId && liveStreamState.itemId && liveStreamState.topicId) {
            liveStreams.delete(liveStreamState.messageId);
            liveStreams.set(liveStreamState.messageId, {
                messageId: liveStreamState.messageId,
                itemId: liveStreamState.itemId,
                itemType: liveStreamState.itemType,
                topicId: liveStreamState.topicId,
                text: liveStreamState.text,
                tool_calls: liveStreamState.tool_calls,
            });
        }
        const now = Date.now();
        const wait = (payload.immediate === true || usageChanged) ? 0 : (streamThrottleMs - (now - lastStreamRenderAt));
        if (wait <= 0) {
            if (streamTimer !== null) {
                clearTimeout(streamTimer);
                streamTimer = null;
            }
            lastStreamRenderAt = now;
            render();
        } else if (streamTimer === null) {
            streamTimer = setTimeout(() => {
                streamTimer = null;
                lastStreamRenderAt = Date.now();
                if (!disposed) render();
            }, wait);
        }
    };

    const clearLiveStream = (messageId = null) => {
        if (messageId) {
            liveStreams.delete(messageId);
            if (liveStreamState?.messageId && liveStreamState.messageId !== messageId) {
                return;
            }
        } else {
            liveStreams.clear();
        }
        liveStreamState = null;
        if (streamTimer !== null) {
            clearTimeout(streamTimer);
            streamTimer = null;
        }
        if (!disposed) render();
    };

    const setCompacting = (busy) => {
        forcedCompacting = Boolean(busy);
        if (!disposed) render();
    };

    const onSettingsUpdated = () => {
        if (!disposed) render();
    };

    const onWindowResize = () => {
        if (popoverOpen) positionPopover();
    };

    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', onButtonClick);
    cacheButton?.setAttribute('aria-haspopup', 'dialog');
    cacheButton?.setAttribute('aria-expanded', 'false');
    cacheButton?.addEventListener('click', onButtonClick);
    popover?.compactBtn?.addEventListener('click', onCompactClick);
    popover?.refreshBtn?.addEventListener('click', onRefreshClick);
    input?.addEventListener?.('input', scheduleDraftRefresh);
    doc?.addEventListener?.('pointerdown', onDocumentPointerDown);
    doc?.addEventListener?.('keydown', onDocumentKeyDown);
    win?.addEventListener?.('blur', onWindowBlur);
    win?.addEventListener?.('resize', onWindowResize);
    settingsEvents?.addEventListener?.('global-settings-updated', onSettingsUpdated);
    settingsEvents?.addEventListener?.('vcp-context-pressure-refresh', onSettingsUpdated);

    const disposers = [];
    if (typeof watchConversationCurrent === 'function') {
        const off = watchConversationCurrent(() => {
            if (!disposed) render();
        });
        if (typeof off === 'function') disposers.push(off);
    }
    if (typeof followConversationSelection === 'function') {
        const off = followConversationSelection(() => {
            liveStreamState = null;
            if (!disposed) render();
        });
        if (typeof off === 'function') disposers.push(off);
    }
    if (typeof onExternalSettingsUpdated === 'function') {
        const off = onExternalSettingsUpdated(() => {
            if (!disposed) render();
        });
        if (typeof off === 'function') disposers.push(off);
    }

    render();

    return {
        refresh: render,
        acceptPressureEvent(event) {
            if (disposed || !event?.messageId) return;
            if (event.type === 'end' || event.type === 'error') {
                if (liveStreams.get(event.messageId)?.reportOnly) clearLiveStream(event.messageId);
                return;
            }
            if (event.type !== 'data' || !(event.chunk?.usage || event.chunk?.vcp_checkpoint)) return;
            const stream = liveStreams.get(event.messageId);
            const offset = estimateTextTokens(stream?.text || '') + (stream?.tool_calls?.length
                ? estimateTextTokens(JSON.stringify(stream.tool_calls)) : 0);
            const update = reports.accept(event, offset);
            if (!update) return;
            if (!stream) liveStreams.set(event.messageId, {
                reportOnly: true, messageId: event.messageId,
                itemId: event.context.agentId, itemType: 'agent', topicId: event.context.topicId,
            });
            if (!matchesLiveConversation(liveStreams.get(event.messageId), getSelectedItem?.(), getTopicId?.())) return;
            const snapshot = render();
            if (update.applied && snapshot?.report) notify('上下文存档已生效', 'info');
        },
        setLiveStream,
        clearLiveStream,
        setCompacting,
        openPopover: () => setPopoverOpen(true),
        closePopover: () => setPopoverOpen(false),
        getSnapshot: () => currentSnapshot,
        dispose() {
            if (disposed) return;
            disposed = true;
            liveStreams.clear();
            if (draftTimer !== null) {
                clearTimeout(draftTimer);
                draftTimer = null;
            }
            if (streamTimer !== null) {
                clearTimeout(streamTimer);
                streamTimer = null;
            }
            button.removeEventListener('click', onButtonClick);
            cacheButton?.removeEventListener('click', onButtonClick);
            popover?.compactBtn?.removeEventListener('click', onCompactClick);
            popover?.refreshBtn?.removeEventListener('click', onRefreshClick);
            input?.removeEventListener?.('input', scheduleDraftRefresh);
            doc?.removeEventListener?.('pointerdown', onDocumentPointerDown);
            doc?.removeEventListener?.('keydown', onDocumentKeyDown);
            win?.removeEventListener?.('blur', onWindowBlur);
            win?.removeEventListener?.('resize', onWindowResize);
            settingsEvents?.removeEventListener?.('global-settings-updated', onSettingsUpdated);
            settingsEvents?.removeEventListener?.('vcp-context-pressure-refresh', onSettingsUpdated);
            for (const off of disposers) {
                try {
                    off();
                } catch (error) {
                    console.warn('[ComposerContextPressure] dispose listener failed:', error);
                }
            }
            disposers.length = 0;
            popover?.root?.remove?.();
        },
    };
}
