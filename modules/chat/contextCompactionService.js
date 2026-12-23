import { effectiveContextHistory, isContextCheckpoint, projectContextHistory } from './contextCompactionState.js';
import { assembleRequestMessages, buildDefaultMessageContent, normalizeAgentContextWindowSize } from './chatContextPipeline.js';
import { expandHostedHistoryMessage } from './hostedToolHistory.js';
import { compactionSettings } from './contextCompactionPrompts.js';
export { compactionSettings };

/** Frontend heavy compaction is retired; backend VCPToolBox owns compaction decisions. */
export function isCompactionEnabled() {
    return false;
}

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

/** Retired: frontend never triggers compaction or refuses oversized history before backend compaction. */
export function contextExceedsCompactableBudget() {
    return false;
}

export function shouldCompactContext() {
    return false;
}

export function assertContextWithinLimit() {
    // No-op: backend backendCompaction decides when and how to compact oversized history.
}

export async function preflightContextSend({
    electronAPI, agentConfig, context, history, pendingMessage,
    extraContextHistory = [], createRequestTextOptions, settings = null,
}) {
    const limit = Number(agentConfig?.contextTokenLimit);
    if (!Number.isFinite(limit) || limit <= 0) return { shouldCompact: false };
    const assemble = (messages, conversationSnapshot) => assembleRequestMessages({
        ...createRequestTextOptions?.(agentConfig, messages, pendingMessage.id),
        electronAPI, agentConfig, context, history: messages, conversationSnapshot, settings,
        currentUserMessageId: pendingMessage.id,
        buildMessageContent: args => buildDefaultMessageContent({ ...args, includeAttachmentFrames: false }),
    });
    const estimate = ({ messagesForVCP }) => estimateContextTokens(messagesForVCP.map(message => ({
        ...message,
        content: Array.isArray(message.content)
            ? message.content.filter(part => part?.type === 'text')
            : message.content,
    })));
    const full = await assemble([...extraContextHistory, ...history, pendingMessage]);
    const measured = normalizeAgentContextWindowSize(agentConfig.contextMessageWindowSize) === null
        ? measureContextTokens([...extraContextHistory, ...history, pendingMessage], agentConfig.systemPrompt || '', settings)
        : { source: 'estimate', total: 0, fixed: 0 };
    const anchored = measured.source === 'provider_usage';
    const tokens = Math.max(estimate(full), anchored ? measured.total : 0);
    return { shouldCompact: false, tokens };
}

export async function requestCompaction() {
    throw new Error('前端上下文压缩已退役，压缩由 VCPToolBox 后端统一接管');
}

/** Retired no-op service stub preserving lifecycle contract for existing callers. */
export function createContextCompactionService() {
    return Object.freeze({
        isBusy: () => false,
        hasAnyBusy: () => false,
        cancel: () => false,
        compact: async () => ({ skipped: true, reason: 'frontend-compaction-retired' }),
        dispose() {},
    });
}
