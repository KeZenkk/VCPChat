import { effectiveContextHistory, isContextCheckpoint, prepareCompactionState, projectContextHistory } from './contextCompactionState.js';
import { assembleRequestMessages, buildDefaultMessageContent, normalizeAgentContextWindowSize } from './chatContextPipeline.js';
import { readCompactionResponse } from './contextCompactionStream.js';
import { expandHostedHistoryMessage } from './hostedToolHistory.js';
import { compactionSettings, buildCompactionMessages, createCheckpointMessage, createV2CheckpointMessage } from './contextCompactionPrompts.js';
import {
    NoGainMemory,
    RouteBreaker,
    attachStageSidecar,
    buildForgeSidecarMessages,
    buildForgeT2Messages,
    buildGeneralPhaseCompactionMessages,
    estimateTokens as estimateV2Tokens,
    evaluateGain,
    extractSidecarExtraContext,
    fnv1aHash,
    hasHostedFcActivity,
    normalizeSidecarNote,
    planV2Compaction,
    renderV2StageMarkdown,
    resolveCompactionBudget,
    stageT2,
} from './forgeCompaction/index.js';
export { compactionSettings };

export function isCompactionEnabled(settings) {
    return compactionSettings(settings || {}).enabled === true;
}
import { vcpChatUrl } from '../utils/vcpServerRoutes.mjs';

const scopeKey = scope => `${scope.itemType || 'agent'}:${scope.itemId}:${scope.topicId}`;

/** Compare consumed state, not renderer/runtime metadata or JSON object key order. */
function serializeCompactionState(state) {
    return JSON.stringify(state, (_key, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
        return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    });
}

// 计数方式：以最近一条带上游用量的 assistant 为基准（上游实际计费的输入），
// 只对它及之后新增的内容做本地估算；没有用量时整段估算。
// 估算公式：汉字按 2 个字符、其余按 1 个字符计，再除以 3。
const ESTIMATED_TOKEN_CHAR_DIVISOR = 3;
const IMAGE_TOKEN_ESTIMATE = 765;
const IMAGE_ATTACHMENT = /^image\//i;

/** Local heuristic for text the provider has not counted yet. */
export function estimateTextTokens(text) {
    const source = String(text ?? '');
    if (!source) return 0;
    // Counted in a loop: a global regex match over megabytes of history allocates one string per character.
    let chineseChars = 0;
    for (let index = 0; index < source.length; index++) {
        const code = source.charCodeAt(index);
        if (code >= 0x4e00 && code <= 0x9fff) chineseChars++;
    }
    return Math.ceil((chineseChars + source.length) / ESTIMATED_TOKEN_CHAR_DIVISOR);
}

const MESSAGE_TOKEN_CACHE = new WeakMap();

function canCacheMessageTokens(message) {
    if (!message || typeof message !== 'object') return false;
    if (typeof message.content !== 'string' && message.content != null) return false;
    if (Array.isArray(message.attachments) && message.attachments.length > 0) return false;
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return false;
    return true;
}

function estimateMessageTokens(message) {
    if (canCacheMessageTokens(message)) {
        const cached = MESSAGE_TOKEN_CACHE.get(message);
        const segs = Array.isArray(message.assistantSegments) ? message.assistantSegments : null;
        if (cached
            && cached.content === message.content
            && cached.checkpoint === message.contextCompaction?.checkpoint
            && cached.segsRef === segs
            && cached.segsLen === (segs ? segs.length : 0)
            && (!segs || cached.segSig === segs.map(s => (s?.content?.length || 0) + ':' + (s?.tool_calls?.length || 0)).join(','))) {
            return cached.tokens;
        }
    }
    const content = message?.content;
    let text = '';
    let images = 0;
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
        for (const part of content) {
            if (typeof part === 'string') text += part;
            else if (part?.type === 'text') text += String(part.text ?? '');
            else if (part?.type === 'image_url') images += 1;
        }
    } else if (content != null) text = JSON.stringify(content);
    if (!text && message?.contextCompaction?.checkpoint) text = message.contextCompaction.checkpoint;
    const estimateCalls = calls => Array.isArray(calls) && calls.length
        ? estimateTextTokens(JSON.stringify(calls)) : 0;
    let callTokens = estimateCalls(message?.tool_calls);
    if (!Array.isArray(message?.tool_calls) && Array.isArray(message?.assistantSegments)) {
        for (const segment of message.assistantSegments) callTokens += estimateCalls(segment?.tool_calls);
    }
    for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
        const data = attachment?._fileManagerData || attachment;
        text += `${attachment?.name || ''}${data?.extractedText || attachment?.extractedText || ''}`;
        const frames = data?.imageFrames || attachment?.imageFrames;
        if (Array.isArray(frames) && frames.length) images += frames.length;
        else if (IMAGE_ATTACHMENT.test(String(attachment?.type || data?.type || ''))) images += 1;
    }
    const tokens = estimateTextTokens(text) + callTokens + images * IMAGE_TOKEN_ESTIMATE;
    if (canCacheMessageTokens(message)) {
        const segs = Array.isArray(message.assistantSegments) ? message.assistantSegments : null;
        MESSAGE_TOKEN_CACHE.set(message, {
            content: message.content,
            checkpoint: message.contextCompaction?.checkpoint,
            segsRef: segs,
            segsLen: segs ? segs.length : 0,
            segSig: segs ? segs.map(s => (s?.content?.length || 0) + ':' + (s?.tool_calls?.length || 0)).join(',') : '',
            tokens,
        });
    }
    return tokens;
}

// Budget the same completed transactions that the next request will replay. Never count local archives twice.
function replayMode(settings) {
    if (settings?.preserveNativeFcHistory === true && settings?.enableVcpToolInjection !== false) return 'full';
    if (settings?.enableVcpToolInjection === false || settings?.preserveNativeFcHistory === false) return 'summary';
    return undefined;
}
function hasHostedResults(message) {
    return message?.role === 'assistant' && message.assistantSegments?.some?.(s => s?.tool_results?.length);
}
function projectedTokens(message, mode) {
    if (!mode || !hasHostedResults(message)) return estimateMessageTokens(message);
    const entries = expandHostedHistoryMessage(message, { preserveNativeFc: true, summariesOnly: mode === 'summary' });
    return entries.reduce((n, row) => n + estimateMessageTokens(row), 0);
}
function latestUsageAnchor(messages, mode) {
    const firstHosted = mode ? messages.findIndex(hasHostedResults) : -1;
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        const usage = message?.role === 'assistant' ? message.contextUsage : undefined;
        // Old full-replay counters cannot anchor a slim projection (or the reverse).
        if (firstHosted >= 0 && index > firstHosted && usage?.toolReplay !== mode) continue;
        if (Number.isFinite(usage?.inputTokens) && usage.inputTokens > 0) {
            const prefixEstimate = Number.isFinite(usage.prefixEstimate) && usage.prefixEstimate >= 0
                ? usage.prefixEstimate : undefined;
            const finalInputTokens = Number.isFinite(usage.finalInputTokens) && usage.finalInputTokens > 0
                ? Math.round(usage.finalInputTokens) : undefined;
            const finalOutputTokens = Number.isFinite(usage.finalOutputTokens) && usage.finalOutputTokens >= 0
                ? Math.round(usage.finalOutputTokens) : undefined;
            return { index, inputTokens: usage.inputTokens, prefixEstimate, finalInputTokens, finalOutputTokens };
        }
    }
    return null;
}

/**
 * 推导当前锚点下的不可压缩固定底噪。
 * 当最新锚点因服务端历史折叠或本地估算偏高而出现 inputTokens < covered 倒挂时，
 * 回溯同段有效历史中更早未倒挂的祖先实报锚点（或 systemPrompt 字面估算），避免 fixed 被错误清零。
 */
function inferAnchorFixedTokens(messages, estimates, anchor, covered, systemPrompt) {
    if (anchor.inputTokens >= covered) {
        return Math.max(0, anchor.inputTokens - covered);
    }
    let ancestorFixed = 0;
    for (let i = anchor.index - 1; i >= 0; i--) {
        const usage = messages[i]?.role === 'assistant' ? messages[i].contextUsage : undefined;
        if (!Number.isFinite(usage?.inputTokens) || usage.inputTokens <= 0) continue;
        let prevCovered = Number.isFinite(usage.prefixEstimate) && usage.prefixEstimate >= 0
            ? usage.prefixEstimate
            : 0;
        if (!(Number.isFinite(usage.prefixEstimate) && usage.prefixEstimate >= 0)) {
            for (let j = 0; j < i; j++) prevCovered += estimates[j];
        }
        if (usage.inputTokens > prevCovered) {
            ancestorFixed = Math.round(usage.inputTokens - prevCovered);
            break;
        }
    }
    const candidate = ancestorFixed > 0 ? ancestorFixed : estimateTextTokens(systemPrompt);
    return Math.min(Math.max(0, candidate), Math.max(0, anchor.inputTokens - 1));
}

/**
 * Local estimate of the effective messages before `index`, recorded beside a
 * provider usage so later edits or deletions of those messages can be applied
 * to the provider count.
 */
export function estimateHistoryPrefixTokens(history, index, mode) {
    if (!Array.isArray(history) || index <= 0) return 0;
    return effectiveContextHistory(history.slice(0, index))
        .reduce((total, message) => total + projectedTokens(message, mode), 0);
}

/**
 * The usage anchor stored on an assistant reply that arrived whole (streaming off):
 * provider input tokens plus the local estimate of the messages they covered.
 */
export function providerUsageAnchor(usage, history, index) {
    if (!usage || typeof usage !== 'object' || usage.estimated === true) return undefined;
    const inputTokens = Number(usage.inputTokens ?? usage.prompt_tokens);
    if (!Number.isFinite(inputTokens) || inputTokens <= 0) return undefined;
    const outputTokens = Number(usage.outputTokens ?? usage.completion_tokens);
    const rawCached = usage.cachedInputTokens
        ?? usage.prompt_tokens_details?.cached_tokens
        ?? usage.input_tokens_details?.cached_tokens
        ?? usage.cache_read_input_tokens
        ?? usage.prompt_cache_hit_tokens
        ?? usage.cached_tokens
        ?? usage.cachedContentTokenCount;
    const cachedInputTokens = rawCached !== undefined && rawCached !== null && Number.isFinite(Number(rawCached)) && Number(rawCached) >= 0
        ? Math.round(Number(rawCached)) : undefined;
    const rawCreation = usage.cacheCreationTokens
        ?? usage.cache_creation_input_tokens
        ?? usage.prompt_tokens_details?.cache_creation_tokens
        ?? usage.input_tokens_details?.cache_creation_tokens;
    const cacheCreationTokens = rawCreation !== undefined && rawCreation !== null && Number.isFinite(Number(rawCreation)) && Number(rawCreation) > 0
        ? Math.round(Number(rawCreation)) : undefined;
    return {
        inputTokens: Math.round(inputTokens),
        ...(Number.isFinite(outputTokens) && outputTokens >= 0 ? { outputTokens: Math.round(outputTokens) } : {}),
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
        prefixEstimate: estimateHistoryPrefixTokens(history, index),
    };
}

/**
 * Context size in provider tokens. With a provider-reported anchor `total` is
 * the anchor's input tokens plus a local estimate of the anchor reply and every
 * later message; without one the system prompt and all messages are estimated.
 * `fixed` is the part compaction cannot shrink (expanded system prompt, tool
 * definitions, server-side injections): anchor input minus the estimated
 * messages it covered, or the estimated system prompt without an anchor.
 * When the anchor recorded the estimate of the messages it covered, messages
 * edited or deleted since then are re-estimated instead of trusting the stale
 * provider count.
 */
export function measureContextTokens(history, systemPrompt = '', options = {}) {
    const settings = options && ('preserveNativeFcHistory' in options || 'enableVcpToolInjection' in options)
        ? options
        : options?.settings;
    const messages = options?.forgeProjection === false
        ? effectiveContextHistory(history)
        : projectContextHistory(history).history;
    const mode = replayMode(settings);
    const anchor = latestUsageAnchor(messages, mode);
    const estimates = messages.map(message => projectedTokens(message, mode));
    const sum = list => list.reduce((total, value) => total + value, 0);
    if (!anchor) {
        const fixed = estimateTextTokens(systemPrompt);
        return { total: fixed + sum(estimates), fixed, source: 'estimate' };
    }
    const coveredNow = sum(estimates.slice(0, anchor.index));
    const covered = anchor.prefixEstimate ?? coveredNow;
    const fixed = inferAnchorFixedTokens(messages, estimates, anchor, covered, systemPrompt);
    const inverted = covered > 0 && anchor.inputTokens < covered;

    if (Number.isFinite(anchor.finalInputTokens) && anchor.finalInputTokens > 0) {
        const endOfAnchor = anchor.finalInputTokens + (anchor.finalOutputTokens ?? 0);
        const tailAfterAnchor = sum(estimates.slice(anchor.index + 1));
        let delta = 0;
        if (coveredNow !== covered) {
            if (inverted) {
                const historyAnchor = Math.max(0, anchor.inputTokens - fixed);
                delta = Math.round((coveredNow - covered) * (historyAnchor / covered));
            } else {
                delta = coveredNow - covered;
            }
        }
        const total = Math.max(fixed, endOfAnchor + delta) + tailAfterAnchor;
        return {
            total,
            fixed: Math.min(total, fixed),
            source: 'provider_usage',
        };
    }

    if (inverted) {
        // The provider received less than the local estimate of these messages: the server
        // shortened old tool results before sending, or the estimate runs high for this text.
        // Preserve the inferred fixed overhead and scale only the compressible history part.
        const historyAnchor = Math.max(0, anchor.inputTokens - fixed);
        return {
            total: fixed + Math.round(coveredNow * (historyAnchor / covered)) + sum(estimates.slice(anchor.index)),
            fixed,
            source: 'provider_usage',
        };
    }
    return {
        total: fixed + coveredNow + sum(estimates.slice(anchor.index)),
        fixed,
        source: 'provider_usage',
    };
}

export function estimateContextTokens(history, systemPrompt = '', options = {}) {
    return measureContextTokens(history, systemPrompt, options).total;
}

/** True when compaction is both needed and able to bring the context under `limit`. */
export function contextExceedsCompactableBudget(history, systemPrompt, limit, options = {}) {
    const { total, fixed } = measureContextTokens(history, systemPrompt, options);
    return fixed < limit && total >= limit;
}

export function shouldCompactContext(history, agentConfig, pendingText = '', options = {}) {
    const limit = Number(agentConfig?.contextTokenLimit);
    if (!Number.isFinite(limit) || limit <= 0) return false;
    const effective = effectiveContextHistory(history);
    if (!effective.length) return false;
    // A checkpoint alone cannot be compressed endlessly when diary retention exceeds the budget.
    if (effective.length === 1 && effective[0].contextCompaction) return false;
    const budget = resolveCompactionBudget({
        ...(options?.settings || {}),
        ...options,
        limit,
        hasHostedFcActivity: hasHostedFcActivity(effective),
        flowlock: options?.flowlock === true,
    });
    // 不可压缩的部分已超过阈值时压缩无济于事，否则每轮都会重新压缩；交给服务端裁剪兜底。
    return contextExceedsCompactableBudget(
        [...effective, { role: 'user', content: pendingText }],
        agentConfig.systemPrompt || '',
        budget.autoCompactTokens,
        options
    );
}

/**
 * Hard check for sends that do not go through the full preflight (continue,
 * regenerate, heartbeat): refuse instead of sending a request the limit cannot hold.
 * Uses the same measurement as the compaction trigger.
 */
export function assertContextWithinLimit(history, agentConfig, pendingText = '', settings) {
    const limit = Number(agentConfig?.contextTokenLimit);
    if (!Number.isFinite(limit) || limit <= 0) return;
    const effective = effectiveContextHistory(history);
    let messages = pendingText ? [...effective, { role: 'user', content: pendingText }] : effective;
    // A message window sends only the newest messages, so neither the older ones nor a
    // provider count taken over the whole topic say anything about the request size.
    const windowSize = normalizeAgentContextWindowSize(agentConfig.contextMessageWindowSize);
    if (windowSize !== null) {
        messages = messages.slice(-windowSize).map(({ contextUsage, ...message }) => message);
    }
    const { total } = measureContextTokens(messages, agentConfig.systemPrompt || '', settings);
    if (total > limit) {
        throw new Error(`当前上下文估算 ${total} token，超过上限 ${limit}；请先压缩上下文、缩短内容或调整上限。`);
    }
}

/**
 * Estimate assembled text only; encoded media bytes are not text tokens.
 * The assembled request only contains what this client expands. Whatever the
 * server adds (expanded prompt variables, memory, tool definitions) is known
 * from the latest provider usage, so the larger of the two counts is used.
 */
export async function preflightContextSend({
    electronAPI, agentConfig, context, history, pendingMessage,
    extraContextHistory = [], createRequestTextOptions, afterCompaction = false, settings = null,
}) {
    const limit = Number(agentConfig?.contextTokenLimit);
    if (!Number.isFinite(limit) || limit <= 0) return { shouldCompact: false };

    const assemble = (messages, conversationSnapshot) => assembleRequestMessages({
        ...createRequestTextOptions?.(agentConfig, messages, pendingMessage.id),
        electronAPI, agentConfig, context, history: messages, conversationSnapshot, settings,
        currentUserMessageId: pendingMessage.id,
        buildMessageContent: args => buildDefaultMessageContent({ ...args, includeAttachmentFrames: false }),
        settings,
    });
    const estimate = ({ messagesForVCP }) => estimateContextTokens(messagesForVCP.map(message => ({
        ...message,
        content: Array.isArray(message.content)
            ? message.content.filter(part => part?.type === 'text')
            : message.content,
    })));
    const full = await assemble([...extraContextHistory, ...history, pendingMessage]);
    // A message window sends only part of the history, so the usage-anchored count of the whole topic does not apply.
    const measured = normalizeAgentContextWindowSize(agentConfig.contextMessageWindowSize) === null
        ? measureContextTokens([...extraContextHistory, ...history, pendingMessage], agentConfig.systemPrompt || '', settings)
        : { source: 'estimate', total: 0, fixed: 0 };
    const anchored = measured.source === 'provider_usage';
    const tokens = Math.max(estimate(full), anchored ? measured.total : 0);
    const budget = resolveCompactionBudget({
        ...(settings || {}),
        limit,
        hasHostedFcActivity: hasHostedFcActivity(history),
        flowlock: context?.flowlock === true,
    });
    if (tokens < budget.autoCompactTokens) return { shouldCompact: false, tokens };

    const oldIds = new Set(history.map(item => item?.id).filter(Boolean));
    const oldHistory = new Set(history);
    const canCompact = !afterCompaction && full.retainedHistory.some(message =>
        message !== pendingMessage
        && (oldHistory.has(message) || (message?.id && oldIds.has(message.id)))
        && !isContextCheckpoint(message));
    if (canCompact) {
        // Do not spend a compaction request if the new turn cannot fit even on its own.
        const minimum = Math.max(
            estimate(await assemble([pendingMessage], full.conversationSnapshot)),
            anchored ? measured.fixed + estimateMessageTokens(pendingMessage) : 0);
        if (minimum <= limit) return { shouldCompact: true, tokens };
        throw new Error(`本轮内容（含展开附件）与提示词估算 ${minimum} token，超过上限 ${limit}；请缩短内容、移除附件或调整上限。`);
    }
    if (tokens > limit) {
        const subject = afterCompaction ? '压缩后的请求' : '当前请求（含展开附件）';
        throw new Error(`${subject}估算 ${tokens} token，超过上限 ${limit}；请缩短内容、移除附件或调整上限。`);
    }
    return { shouldCompact: false, tokens };
}

function ensureToolUseForbiddenMessages(messages = []) {
    if (!Array.isArray(messages) || !messages.length) return messages;
    const first = messages[0];
    if (first?.role === 'system' && typeof first.content === 'string' && !first.content.startsWith('[[VCPToolUse=Forbidden]]')) {
        return [{ ...first, content: `[[VCPToolUse=Forbidden]]\n${first.content}` }, ...messages.slice(1)];
    }
    return messages;
}

function parseSupersededIssuesAndCleanBody(rawText = '') {
    const superseded = [];
    const bodyLines = [];
    for (const line of String(rawText ?? '').split(/\r?\n/)) {
        // Accept plain `SUPERSEDED: ...`, Markdown bullets `- SUPERSEDED: ...`,
        // numbered items `1. SUPERSEDED: ...`, bold `**SUPERSEDED:** ...` and full-width colon `：`.
        const match = /^\s*(?:[-*+]\s+|\d+\.\s+)?(?:\*{1,2}|_{1,2})?SUPERSEDED(?:\*{1,2}|_{1,2})?\s*[:：]\s*(?:\*{1,2}|_{1,2})?(.+?)(?:\*{1,2}|_{1,2})?\s*$/iu.exec(line);
        if (match && match[1]) {
            const cleaned = match[1].trim().replace(/^`([^`]+)`$/u, '$1').trim();
            if (cleaned) superseded.push(cleaned);
        } else {
            bodyLines.push(line);
        }
    }
    return {
        supersededOpenIssues: superseded,
        narrative: bodyLines.join('\n').trim(),
    };
}

const CAPACITY_REJECTION_PATTERN = /context[_ -]?length|maximum\s+context|max(?:imum)?\s+(?:input\s+)?tokens?|too\s+many\s+tokens?|token\s+limit|prompt\s+(?:is\s+)?too\s+long|input\s+(?:is\s+)?too\s+long|request\s+too\s+large|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum|context|token)/i;

function isCapacityRejection(status, bodyText = '') {
    if (status === 413) return true;
    if (status !== 400) return false;
    return CAPACITY_REJECTION_PATTERN.test(String(bodyText || ''));
}

function messageTextLength(message) {
    if (!message || typeof message !== 'object') return 0;
    if (typeof message.content === 'string') return message.content.length;
    if (Array.isArray(message.content)) {
        return message.content.reduce((sum, part) => sum + (typeof part?.text === 'string' ? part.text.length : 0), 0);
    }
    return 0;
}

function clipForCapacity(text, maxChars) {
    const source = String(text ?? '');
    if (source.length <= maxChars) return source;
    const head = Math.max(200, Math.floor(maxChars * 0.6));
    const tail = Math.max(100, Math.floor(maxChars * 0.35));
    const omitted = Math.max(0, source.length - head - tail);
    return `${source.slice(0, head)}\n[…压缩输入超小窗模型上限，已裁剪中间 ${omitted} 字符重试…]\n${source.slice(source.length - tail)}`;
}

function trimMessagesForCapacity(messages, targetChars) {
    if (!Array.isArray(messages) || !messages.length) return messages;
    const total = messages.reduce((sum, item) => sum + messageTextLength(item), 0);
    if (total <= targetChars) return messages;
    const budget = Math.max(4000, Math.floor(targetChars));
    const ratio = budget / Math.max(1, total);
    return messages.map((item, idx) => {
        // Keep system instruction intact unless it alone dwarfs the budget.
        if (idx === 0 && item?.role === 'system' && messageTextLength(item) < budget * 0.5) return item;
        if (typeof item?.content === 'string') {
            const cap = Math.max(400, Math.floor(item.content.length * ratio));
            return item.content.length > cap ? { ...item, content: clipForCapacity(item.content, cap) } : item;
        }
        if (Array.isArray(item?.content)) {
            return {
                ...item,
                content: item.content.map(part => {
                    if (!part || typeof part.text !== 'string') return part;
                    const cap = Math.max(400, Math.floor(part.text.length * ratio));
                    return part.text.length > cap ? { ...part, text: clipForCapacity(part.text, cap) } : part;
                }),
            };
        }
        return item;
    });
}

export async function requestContextCompaction({
    settings, state, customMessages = null, signal, requestId,
    fetchImpl = globalThis.fetch, onResponse = () => {},
}) {
    const config = compactionSettings(settings);
    let url;
    let messages;
    try {
        if (!config.model) throw new Error('请先配置上下文压缩模型');
        // Compression uses standard Chat Completions, never the tool-injection route.
        url = vcpChatUrl(settings.vcpServerUrl);
        messages = Array.isArray(customMessages) && customMessages.length
            ? ensureToolUseForbiddenMessages(customMessages)
            : buildCompactionMessages(state, settings);
    } catch (error) {
        // Changing the model cannot fix a shared request configuration.
        throw Object.assign(error, { compactionNoFallback: true });
    }
    const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...(settings.vcpApiKey ? { Authorization: `Bearer ${settings.vcpApiKey}` } : {}),
        },
        body: JSON.stringify({
            model: config.model,
            messages,
            tool_choice: 'none',
            stream: true,
            ...(requestId ? { requestId } : {}),
        }),
        signal,
    });
    if (!response.ok) {
        let errorBody = '';
        if (response.status === 400 || response.status === 413) {
            try { errorBody = (await response.text()).slice(0, 2048); } catch { errorBody = ''; }
        }
        // Do not leave the failed attempt's response body running.
        void response.body?.cancel?.().catch(() => {});
        const capacityExceeded = isCapacityRejection(response.status, errorBody);
        const message = capacityExceeded
            ? `上下文压缩请求超出模型窗口上限（HTTP ${response.status}）`
            : `上下文压缩请求失败（HTTP ${response.status}）`;
        throw Object.assign(new Error(message), {
            httpStatus: response.status,
            compactionCapacityExceeded: capacityExceeded,
            compactionNoFallback: response.status === 401 || response.status === 403,
        });
    }
    return readCompactionResponse(response, { signal, model: config.model, onResponse });
}

/** Topic-owned busy state; commit and UI projection remain explicit injected capabilities. */
export function createContextCompactionService({
    historyMutationAuthority,
    request = requestContextCompaction,
    onBusyChanged = () => {},
    timeoutMs = 600000,
    flowlock = null,
    interruptRequest = null,
    breakerOptions = {},
    noGainOptions = {},
} = {}) {
    const pending = new Map();
    const noGainMemory = new NoGainMemory(noGainOptions);
    const routeBreaker = new RouteBreaker({
        failureThreshold: 3,
        cooldownMs: 300000,
        ...breakerOptions,
    });
    let disposed = false;

    function isBusy(scope) {
        return Boolean(scope?.itemId && scope?.topicId && pending.has(scopeKey(scope)));
    }

    function interrupt(requestId) {
        if (!requestId) return;
        try {
            Promise.resolve(interruptRequest?.(requestId)).catch(error =>
                console.warn('[ContextCompaction] Upstream interrupt failed:', error));
        } catch (error) {
            console.warn('[ContextCompaction] Upstream interrupt failed:', error);
        }
    }

    function cancel(scope) {
        if (!scope?.itemId || !scope?.topicId) return false;
        const controller = pending.get(scopeKey(scope));
        if (!controller || controller.signal.aborted || controller.committing) return false;
        const requestId = controller.requestId;
        controller.abort();
        // Stop targets the active attempt and never blocks local cancellation.
        interrupt(requestId);
        return true;
    }

    async function attemptRawRequest({ controller, state, customMessages = null, plan = null, settings, record }) {
        const attempt = new AbortController();
        const requestId = `compaction_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
        controller.requestId = requestId;
        let timer;
        let cancelAttempt;
        let active = true;
        const deadline = new Promise((_, reject) => {
            cancelAttempt = () => {
                reject(new Error('上下文压缩已取消'));
                attempt.abort();
            };
            controller.signal.addEventListener('abort', cancelAttempt, { once: true });
            timer = setTimeout(() => {
                reject(new Error('上下文压缩超时，请重试'));
                attempt.abort();
                interrupt(requestId);
            }, timeoutMs);
        });
        let response;
        try {
            response = await Promise.race([
                deadline,
                (async () => request({
                    settings, state, customMessages, plan, signal: attempt.signal, requestId,
                    onResponse: diagnostic => { if (active && !attempt.signal.aborted) record.diagnostic = diagnostic; },
                }))(),
            ]);
        } finally {
            active = false;
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', cancelAttempt);
            controller.requestId = null;
        }
        if (controller.signal.aborted) throw new Error('上下文压缩已取消');
        record.content = response;
        return response;
    }

    async function runModelsWithFallback({
        controller, state, customMessages = null, plan = null, settings, models, attempts,
        validateResponse, buildTrimmedMessages = null,
    }) {
        const configuredModels = models.filter(Boolean);
        if (!configuredModels.length) {
            throw new Error('请先配置上下文压缩模型');
        }
        const usableModels = configuredModels.filter(item => !routeBreaker.isOpen(item));
        if (!usableModels.length) {
            throw new Error('上下文压缩模型处于熔断冷却期，暂缓重试（可检查模型配置、等待冷却或临时关闭自动压缩放行）');
        }
        const baseMessages = Array.isArray(customMessages) && customMessages.length
            ? customMessages
            : null;
        const initialCharSize = (baseMessages || buildCompactionMessages(state, settings))
            .reduce((sum, item) => sum + messageTextLength(item), 0);

        const tryPass = async (passMessages) => {
            const passErrors = [];
            for (let index = 0; index < usableModels.length; index++) {
                const attemptedModel = usableModels[index];
                if (controller.signal.aborted) throw new Error('上下文压缩已取消');
                const record = { model: attemptedModel };
                attempts.push(record);
                const attemptSettings = {
                    ...settings,
                    contextCompactionModel: attemptedModel,
                    ...(settings?.contextCompactionConfig ? {
                        contextCompactionConfig: {
                            ...settings.contextCompactionConfig,
                            models: {
                                ...(settings.contextCompactionConfig.models || {}),
                                preferFileModels: false,
                            },
                        },
                    } : {}),
                };
                try {
                    const raw = await attemptRawRequest({
                        controller, state, customMessages: passMessages, plan, record,
                        settings: attemptSettings,
                    });
                    const validated = validateResponse(raw);
                    routeBreaker.recordSuccess(attemptedModel);
                    return { ok: true, value: validated };
                } catch (error) {
                    record.error = error;
                    passErrors.push(error);
                    if (controller.signal.aborted) throw new Error('上下文压缩已取消');
                    // HTTP 400/413 context_length_exceeded means payload exceeded this small model's
                    // window, NOT that the upstream route is unhealthy — never trip the circuit breaker.
                    if (!error.compactionNoFallback && !error.compactionCapacityExceeded) {
                        routeBreaker.recordFailure(attemptedModel, error);
                    }
                    if (error.compactionNoFallback) {
                        return { ok: false, noFallback: true, passErrors };
                    }
                }
            }
            return { ok: false, noFallback: false, passErrors };
        };

        // Pass 0: untrimmed original payload across primary -> fallback so a larger backup model
        // always receives 100% full input without premature truncation.
        let outcome = await tryPass(baseMessages);
        if (outcome.ok) return outcome.value;

        // Pass 1..2: if every model rejected purely due to capacity/context-length overflow,
        // progressively halve the payload (50% -> 25%) and retry before giving up.
        if (!outcome.noFallback
            && outcome.passErrors.length > 0
            && outcome.passErrors.every(err => err?.compactionCapacityExceeded === true)
            && initialCharSize > 6000) {
            for (const factor of [0.5, 0.25]) {
                const targetChars = Math.max(4000, Math.floor(initialCharSize * factor));
                const trimmed = typeof buildTrimmedMessages === 'function'
                    ? buildTrimmedMessages(targetChars)
                    : trimMessagesForCapacity(baseMessages || buildCompactionMessages(state, settings), targetChars);
                if (!Array.isArray(trimmed) || !trimmed.length) break;
                outcome = await tryPass(trimmed);
                if (outcome.ok) return outcome.value;
                if (outcome.noFallback || !outcome.passErrors.every(err => err?.compactionCapacityExceeded === true)) {
                    break;
                }
            }
        }

        if (attempts.length === 1) throw attempts[0].error;
        throw new AggregateError(attempts.map(entry => entry.error),
            `主备模型压缩均失败：${attempts.map(entry => `${entry.model}：${entry.error.message}`).join('；')}`);
    }

    async function compact({
        scope, history, settings, throughMessageId = null,
        trigger = '', tier = '', flowlock: isFlowlock = false, agentConfig = null,
        engine = 'auto', allowSkip = false, allowDeterministicFallback,
        resumeOnFailure = false,
        onCommitted = () => {},
    }) {
        if (disposed) throw new Error('压缩服务已关闭');
        if (scope?.itemType !== 'agent') throw new Error('上下文压缩仅支持单聊');
        if (!historyMutationAuthority?.mutate) throw new Error('上下文压缩缺少历史写入权限');
        if (settings?.enableVcpCompaction === false) {
            throw new Error('VCP 压缩总开关已关闭，请先开启左侧压缩按钮');
        }
        const { enabled, model, fallbackModel, sidecarModel, thresholds, circuitBreaker } = compactionSettings(settings);
        const isManualTrigger = trigger === 'manual' || throughMessageId !== null;
        const normalizedTier = tier === 'T1' || tier === 'T2' ? tier : '';
        if (!enabled && !isManualTrigger) throw new Error('请先开启上下文智能压缩');
        if (circuitBreaker) {
            routeBreaker.failureThreshold = circuitBreaker.failureThreshold;
            routeBreaker.cooldownMs = circuitBreaker.cooldownMs;
        }
        const models = fallbackModel && model && fallbackModel !== model ? [model, fallbackModel] : [model];
        const sidecarModels = [sidecarModel, ...models].filter((item, idx, list) => item && list.indexOf(item) === idx);
        for (const candidateModel of [...models, ...sidecarModels]) {
            if (candidateModel && !routeBreaker.stateOf(candidateModel)) {
                routeBreaker.states.set(candidateModel, {
                    id: candidateModel, failures: 0, successes: 0, attempts: 0,
                    openedAt: null, halfOpen: false, lastError: null,
                });
            }
        }
        if (isBusy(scope)) throw new Error('当前话题正在压缩上下文');
        if (history.some(message => message?.isThinking || message?.isPendingStream)) {
            throw new Error('请等待当前回复结束后再压缩');
        }
        const snapshot = structuredClone(history);
        // Resolve the boundary before selecting the previous checkpoint: a later
        // checkpoint must never leak future knowledge into an earlier floor.
        const prefixThrough = entries => {
            if (throughMessageId === null) return entries;
            const index = entries.findIndex(message => message?.id === throughMessageId);
            if (index < 0) throw new Error('压缩截止楼层不存在或已变化，请重新选择');
            if (entries[index].isThinking || entries[index].isPendingStream) {
                throw new Error('请等待当前回复结束后再压缩');
            }
            return entries.slice(0, index + 1);
        };
        const prefixSnapshot = prefixThrough(snapshot);
        const useV2 = engine === 'v2'
            || (engine !== 'v1' && (isFlowlock === true || Boolean(trigger) || Boolean(normalizedTier) || hasHostedFcActivity(prefixSnapshot)));

        const state = prepareCompactionState(prefixSnapshot);
        if (!useV2 && !state.sourceCount) throw new Error('当前没有可压缩的上下文');

        let plan = null;
        if (useV2) {
            const effectiveTrigger = trigger || (throughMessageId ? 'manual' : (isFlowlock ? '' : 'manual'));
            const limit = Number(agentConfig?.contextTokenLimit) > 0 ? Number(agentConfig.contextTokenLimit) : 1_000_000;
            plan = planV2Compaction(prefixSnapshot, {
                settings,
                thresholds,
                trigger: effectiveTrigger,
                ...(normalizedTier ? { tier: normalizedTier } : {}),
                flowlock: isFlowlock === true,
                throughMessageId,
                limit,
                noGainMemory,
                ...(effectiveTrigger === 'manual' && !throughMessageId ? { recentTailTurns: 0 } : {}),
            });
            if (plan.action === 'skip' && !allowSkip && effectiveTrigger === 'manual') {
                plan = planV2Compaction(prefixSnapshot, {
                    settings,
                    thresholds,
                    trigger: 'manual',
                    ...(normalizedTier ? { tier: normalizedTier } : {}),
                    flowlock: isFlowlock === true,
                    throughMessageId,
                    limit,
                    recentTailTurns: 0,
                    minSavedTokens: 0,
                    minRatio: 0,
                    force: true,
                });
            } else if (plan.action === 'skip'
                && effectiveTrigger === 'budget-auto'
                && (plan.reason === 'empty-range' || plan.reason === 'no-shadowable-messages')
                && (!allowSkip || (plan.totalTokens ?? 0) >= Math.floor(limit * 0.9))) {
                plan = planV2Compaction(prefixSnapshot, {
                    settings,
                    thresholds,
                    trigger: 'budget-auto',
                    flowlock: isFlowlock === true,
                    limit,
                    recentTailTurns: 0,
                    force: true,
                });
            }
            if (plan.action === 'skip') {
                if (allowSkip) {
                    return {
                        skipped: true,
                        reason: plan.reason,
                        plan,
                        history: snapshot,
                        warnings: plan.warnings || [],
                    };
                }
                throw new Error('当前没有可压缩的上下文');
            }
        }

        const original = serializeCompactionState(state);
        const controller = new AbortController();

        const key = scopeKey(scope);
        pending.set(key, controller);
        const notifyBusy = busy => {
            try { onBusyChanged(scope, busy); }
            catch (error) { console.error('[ContextCompaction] Busy projection failed:', error); }
        };
        const attempts = [];
        let flowlockLease = null;
        let leaseResumed = false;
        const resumeFlowlockLease = () => {
            if (!flowlockLease || leaseResumed) return;
            leaseResumed = true;
            flowlock?.resumeAfterContextCompaction?.(flowlockLease);
        };
        try {
            flowlockLease = flowlock?.suspendForContextCompaction?.(scope.itemId, scope.topicId) || null;
            notifyBusy(true);
            let message;

            if (!useV2) {
                message = await runModelsWithFallback({
                    controller, state, settings, models, attempts,
                    validateResponse: raw => createCheckpointMessage(state, raw, settings),
                });
            } else {
                const effectivePrefix = projectContextHistory(prefixSnapshot, { stripFlowlockControls: false }).history;
                const rangeIdSet = new Set(Array.isArray(plan.range?.messageIds) ? plan.range.messageIds : []);
                const selectedMessages = rangeIdSet.size
                    ? effectivePrefix.filter(item => typeof item?.id === 'string' && rangeIdSet.has(item.id))
                    : effectivePrefix.slice(plan.range.startIndex, plan.range.endIndex);
                const deterministicFallback = allowDeterministicFallback ?? (isFlowlock === true || Boolean(trigger));
                const promptOverrides = compactionSettings(settings).prompts || {};
                const extraWarnings = [];
                let finalStage = plan.stage;
                let finalMarkdown = plan.markdown;

                if (plan.mode === 'forge-todo') {
                    if (plan.tier === 'T1') {
                        const sidecarExtra = extractSidecarExtraContext(selectedMessages);
                        const customMessages = buildForgeSidecarMessages(plan.stage, {
                            extraContext: sidecarExtra,
                            prompts: promptOverrides,
                        });
                        if (sidecarModels.length) {
                            try {
                                const rawSidecarNote = await runModelsWithFallback({
                                    controller,
                                    state: { ...state, messages: customMessages, v2Plan: plan },
                                    customMessages,
                                    plan,
                                    settings,
                                    models: sidecarModels,
                                    attempts,
                                    validateResponse: raw => createV2CheckpointMessage({
                                        plan, response: raw, settings,
                                    }).contextCompaction.checkpoint,
                                });
                                const sidecarNote = normalizeSidecarNote(rawSidecarNote);
                                finalStage = attachStageSidecar(plan.stage, {
                                    sidecar: sidecarNote,
                                });
                                finalMarkdown = renderV2StageMarkdown(finalStage);
                                finalStage = attachStageSidecar(finalStage, {
                                    sidecar: sidecarNote,
                                    afterTokens: estimateV2Tokens(finalMarkdown),
                                });
                            } catch (error) {
                                if (controller.signal.aborted || !deterministicFallback) throw error;
                                extraWarnings.push(`T1 sidecar 降级为确定性账本：${error.message}`);
                            }
                        }
                    } else {
                        const priorStages = selectedMessages
                            .map(item => item?.contextCompaction?.v2Stage)
                            .filter(Boolean);
                        const deltaStage = plan.rawT1Stage || (!priorStages.length ? plan.stage : null);
                        const stagesToMerge = [...priorStages, deltaStage].filter(Boolean);
                        const t2Extra = extractSidecarExtraContext(selectedMessages, { maxChars: 6000 });
                        const customMessages = buildForgeT2Messages(stagesToMerge, {
                            extraContext: t2Extra,
                            prompts: promptOverrides,
                        });
                        if (model) {
                            try {
                                const t2Text = await runModelsWithFallback({
                                    controller,
                                    state: { ...state, messages: customMessages, v2Plan: plan },
                                    customMessages,
                                    plan,
                                    settings,
                                    models,
                                    attempts,
                                    validateResponse: raw => createV2CheckpointMessage({
                                        plan, response: raw, settings,
                                    }).contextCompaction.checkpoint,
                                });
                                const parsed = parseSupersededIssuesAndCleanBody(t2Text);
                                finalStage = stageT2(stagesToMerge, {
                                    supersededOpenIssues: parsed.supersededOpenIssues,
                                    sidecar: parsed.narrative,
                                    sidecarMaxChars: 1200,
                                });
                                finalMarkdown = renderV2StageMarkdown(finalStage);
                                finalStage.sourceStats = {
                                    ...(finalStage.sourceStats || {}),
                                    beforeTokens: plan.beforeTokens,
                                    afterTokens: estimateV2Tokens(finalMarkdown),
                                    savedTokens: Math.max(0, plan.beforeTokens - estimateV2Tokens(finalMarkdown)),
                                    sourceMessageIds: plan.range?.messageIds || [],
                                };
                            } catch (error) {
                                if (controller.signal.aborted || !deterministicFallback) throw error;
                                extraWarnings.push(`T2 综述降级为代数归并账本：${error.message}`);
                            }
                        }
                    }
                    message = createV2CheckpointMessage({
                        plan: { ...plan, stage: finalStage },
                        response: finalMarkdown,
                        diaries: state.diaries,
                        warnings: [...state.warnings, ...extraWarnings],
                        settings,
                        auditMessages: state.messages,
                        previousCheckpoint: state.previousCheckpoint,
                    });
                } else {
                    const generalPromptOptions = {
                        maxBlockChars: thresholds.maxBlockChars,
                        flowlock: isFlowlock === true,
                        trigger: plan.trigger,
                        previousAuditMissing: state.previousAuditMissing,
                        prompts: promptOverrides,
                    };
                    const customMessages = buildGeneralPhaseCompactionMessages(selectedMessages, generalPromptOptions);
                    const rawSummary = await runModelsWithFallback({
                        controller,
                        state: { ...state, messages: customMessages, v2Plan: plan },
                        customMessages,
                        plan,
                        settings,
                        models,
                        attempts,
                        buildTrimmedMessages: targetChars => buildGeneralPhaseCompactionMessages(selectedMessages, {
                            ...generalPromptOptions,
                            maxBlockChars: Math.min(thresholds.maxBlockChars, Math.max(2000, Math.floor(targetChars / 4))),
                            maxTranscriptChars: targetChars,
                            isCapacityTrimmed: true,
                        }),
                        validateResponse: raw => createV2CheckpointMessage({
                            plan, response: raw, settings,
                        }).contextCompaction.checkpoint,
                    });
                    const summaryTokens = estimateV2Tokens(rawSummary);
                    const nearHardLimit = plan.trigger === 'budget-auto'
                        && Number.isFinite(plan.budget?.limit)
                        && (plan.totalTokens ?? 0) >= Math.floor(plan.budget.limit * 0.9);
                    const postGain = evaluateGain(plan.beforeTokens, summaryTokens, {
                        minSavedTokens: allowSkip
                            ? (nearHardLimit ? Math.min(thresholds.gainMinSavedTokens, 256) : thresholds.gainMinSavedTokens)
                            : 0,
                        minRatio: allowSkip
                            ? (nearHardLimit ? Math.min(thresholds.gainMinRatio, 0.03) : thresholds.gainMinRatio)
                            : 0,
                    });
                    if (allowSkip && !postGain.acceptable) {
                        const memKey = plan.memoryKey
                            || `${plan.anchorMessageId || 'no-anchor'}|${fnv1aHash((plan.range?.messageIds || []).join(','))}`;
                        noGainMemory.remember(memKey, postGain);
                        resumeFlowlockLease();
                        return {
                            skipped: true,
                            reason: postGain.reason || 'no-gain',
                            plan,
                            gain: postGain,
                            history: snapshot,
                            warnings: [...(plan.warnings || []), '压缩收益不足阈值，已记入 NoGainMemory 跳过落盘'],
                        };
                    }
                    const updatedPlan = {
                        ...plan,
                        afterTokens: summaryTokens,
                        savedTokens: Math.max(0, plan.beforeTokens - summaryTokens),
                        sourceStats: {
                            ...(plan.sourceStats || {}),
                            beforeTokens: plan.beforeTokens,
                            afterTokens: summaryTokens,
                            savedTokens: Math.max(0, plan.beforeTokens - summaryTokens),
                        },
                    };
                    message = createV2CheckpointMessage({
                        plan: updatedPlan,
                        response: rawSummary,
                        diaries: state.diaries,
                        warnings: state.warnings,
                        settings,
                        auditMessages: state.messages,
                        previousCheckpoint: state.previousCheckpoint,
                    });
                }
            }

            if (controller.signal.aborted) throw new Error('上下文压缩已取消');

            const outcome = await historyMutationAuthority.mutate({
                ...scope, category: 'context-compaction',
            }, current => {
                if (disposed || controller.signal.aborted) throw new Error('上下文压缩已取消');
                const prefix = prefixThrough(current);
                if (current.some(item => item?.isThinking || item?.isPendingStream)
                    || serializeCompactionState(prepareCompactionState(prefix)) !== original) {
                    throw new Error('压缩期间历史已变化，请重新压缩');
                }
                // Once the mutation has handed off to durable storage it cannot
                // safely be rolled back by aborting the network request.
                controller.committing = true;
                // Keep durable source messages and every later checkpoint intact.
                // Effective context is owned by the last checkpoint in floor order.
                return [...prefix, message, ...current.slice(prefix.length)];
            });
            // Durable success, not UI rendering, determines whether the heartbeat can resume.
            resumeFlowlockLease();
            try { await onCommitted(outcome.history, message); }
            catch (error) { console.error('[ContextCompaction] Committed checkpoint projection failed:', error); }
            return {
                message,
                history: outcome.history,
                warnings: message?.contextCompaction?.warnings || state.warnings,
                ...(plan ? { plan } : {}),
            };
        } catch (error) {
            if (resumeOnFailure && !controller.committing && !disposed) {
                resumeFlowlockLease();
            }
            if (attempts.length > 1 || attempts.some(record => record.diagnostic || record.content !== undefined)) {
                const details = attempts.map(record => {
                    const diagnostic = record.diagnostic;
                    const content = diagnostic?.content ?? record.content;
                    const raw = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
                    const responseModel = diagnostic?.model && diagnostic.model !== record.model
                        ? `（响应模型：${diagnostic.model}）` : '';
                    return [
                        `模型：${record.model || '未配置'}${responseModel}`,
                        `服务端结束原因：${diagnostic?.finishReason ?? '未提供'}`,
                        `尝试结果：${record.error?.message ?? (record.content === undefined ? '未返回正文' : '已返回正文')}`,
                        '模型返回正文（非请求历史）：',
                        raw ?? '（无正文）',
                    ].join('\n');
                });
                error.compactionDiagnostic = [
                    '上下文压缩失败诊断',
                    `失败原因：${error.message}`,
                    ...details,
                ].join('\n\n');
            }
            throw error;
        } finally {
            pending.delete(key);
            notifyBusy(false);
        }
    }

    return Object.freeze({
        isBusy,
        hasAnyBusy: () => pending.size > 0,
        cancel,
        compact,
        noGainMemory,
        routeBreaker,
        dispose() {
            disposed = true;
            for (const controller of pending.values()) controller.abort();
        },
    });
}