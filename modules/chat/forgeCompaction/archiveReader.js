/**
 * VCP Compaction v2 · archiveReader.js
 *
 * Read-only coordinate access to the original messages hidden by v2
 * `shadowedSpans`. Pure functions: no filesystem, no IPC and no mutation.
 */

import { estimateTokens, flattenMessageContent } from './virtualLog.js';

const COMPACTION_KIND = 'vchat-context-checkpoint';
const RECEIPT_END = /<<<\[(?:END_ROLE_DIVIDE_USER|VCP_TOOL_BATCH_END:[^\]]+)\]>>>/gu;

function isV2Checkpoint(message) {
    return message?.contextCompaction?.kind === COMPACTION_KIND
        && message.contextCompaction.version === 2
        && Array.isArray(message.contextCompaction.shadowedSpans);
}

function messageIndexMap(history) {
    const map = new Map();
    history.forEach((message, index) => {
        if (typeof message?.id !== 'string' || !message.id) return;
        const list = map.get(message.id) || [];
        list.push({ message, index });
        map.set(message.id, list);
    });
    return map;
}

function segmentsOf(message) {
    return Array.isArray(message?.assistantSegments) ? message.assistantSegments : null;
}

function visibleContent(message) {
    if (!message) return '';
    if (Array.isArray(message.assistantSegments)) {
        return message.assistantSegments.map(segment => segment?.content ?? '').join('');
    }
    return flattenMessageContent(message.content);
}

function toolCallsOf(message) {
    const calls = [];
    if (Array.isArray(message?.tool_calls)) calls.push(...message.tool_calls);
    if (Array.isArray(message?.assistantSegments)) {
        for (const segment of message.assistantSegments) {
            if (Array.isArray(segment?.tool_calls)) calls.push(...segment.tool_calls);
        }
    }
    return calls;
}

function searchContentOf(message) {
    if (!message) return '';
    const visible = visibleContent(message);
    const calls = toolCallsOf(message);
    if (!calls.length) return visible;
    let serialized = '';
    try {
        serialized = JSON.stringify(calls);
    } catch {
        serialized = '';
    }
    return `${visible}\n${serialized}`;
}

function shadowedSearchContentOf(original, wholeMessage, split) {
    if (!original) return '';
    if (wholeMessage) return searchContentOf(original);
    const prefixText = split?.prefix || '';
    const prefixCalls = [];
    if (Array.isArray(split?.prefixSegments)) {
        for (const segment of split.prefixSegments) {
            if (Array.isArray(segment?.tool_calls)) prefixCalls.push(...segment.tool_calls);
        }
    }
    if (!prefixCalls.length) return prefixText;
    let serialized = '';
    try {
        serialized = JSON.stringify(prefixCalls);
    } catch {
        serialized = '';
    }
    return `${prefixText}\n${serialized}`;
}

function isReceiptSegment(segment) {
    return segment?.receipt === true || (typeof segment?.content === 'string'
        && /<<<\[(?:END_ROLE_DIVIDE_USER|VCP_TOOL_BATCH_END:)/u.test(segment.content));
}

function splitSegmentPrefix(segments, endTurn) {
    const limit = Math.max(0, Number.isSafeInteger(endTurn) ? endTurn : 0);
    let turns = 0;
    let boundary = -1;
    for (let index = 0; index < segments.length; index++) {
        if (!isReceiptSegment(segments[index])) continue;
        if (turns === limit) {
            boundary = index + 1;
            break;
        }
        turns += 1;
    }
    if (boundary === -1) {
        // Fewer closed turns than requested: projection retains the original
        // message verbatim, so archiveReader must agree nothing was shadowed.
        return { prefix: [], suffix: segments.slice(), boundary: 0, matched: false };
    }
    return { prefix: segments.slice(0, boundary), suffix: segments.slice(boundary), boundary, matched: true };
}

function splitTextPrefix(text, endTurn) {
    const marks = [...String(text ?? '').matchAll(RECEIPT_END)];
    const limit = Math.max(0, Number.isSafeInteger(endTurn) ? endTurn : 0);
    const mark = marks[limit];
    if (!mark) return { prefix: '', suffix: String(text ?? ''), boundary: 0, matched: false };
    const boundary = mark.index + mark[0].length;
    return { prefix: text.slice(0, boundary), suffix: text.slice(boundary), boundary, matched: true };
}

function splitMessageByTurn(message, endTurn) {
    const segments = segmentsOf(message);
    if (segments) {
        const split = splitSegmentPrefix(segments, endTurn);
        return {
            prefix: split.prefix.map(segment => segment?.content ?? '').join(''),
            suffix: split.suffix.map(segment => segment?.content ?? '').join(''),
            prefixSegments: split.prefix,
            suffixSegments: split.suffix,
            boundarySegment: split.boundary,
            matched: split.matched,
        };
    }
    const text = visibleContent(message);
    const split = splitTextPrefix(text, endTurn);
    return { prefix: split.prefix, suffix: split.suffix, prefixSegments: null, suffixSegments: null, boundarySegment: split.boundary, matched: split.matched };
}

function clipText(text, maxChars) {
    if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) {
        return { text, truncated: false };
    }
    const marker = `\n…[归档截断：原文 ${text.length} chars]…\n`;
    const head = Math.max(0, Math.floor((maxChars - marker.length) * 0.6));
    const tail = Math.max(0, maxChars - marker.length - head);
    return { text: `${text.slice(0, head)}${marker}${text.slice(-tail)}`, truncated: true };
}

/**
 * List all archived coordinate spans, newest checkpoint first. Original
 * messages are attached only when the id is unique in the supplied history.
 */
export function listArchivedSpans(historyOrCheckpoints, options = {}) {
    const list = Array.isArray(historyOrCheckpoints) ? historyOrCheckpoints : [];
    const positions = messageIndexMap(list);
    const spans = [];
    list.forEach((message, checkpointIndex) => {
        if (!isV2Checkpoint(message)) return;
        const checkpoint = message.contextCompaction;
        for (const raw of checkpoint.shadowedSpans) {
            if (!raw || typeof raw !== 'object' || typeof raw.messageId !== 'string' || !raw.messageId) continue;
            const wholeMessage = raw.wholeMessage !== false;
            const startTurn = Number.isSafeInteger(raw.startTurn) ? raw.startTurn : 0;
            const endTurn = Number.isSafeInteger(raw.endTurn) ? raw.endTurn : wholeMessage ? null : startTurn;
            const matches = positions.get(raw.messageId) || [];
            const original = matches.length === 1 ? matches[0].message : null;
            const full = original ? visibleContent(original) : '';
            const split = original && !wholeMessage ? splitMessageByTurn(original, endTurn) : null;
            const shadowedContent = wholeMessage ? full : (split?.prefix || '');
            const retainedContent = wholeMessage ? '' : (split?.suffix || '');
            const searchable = original ? shadowedSearchContentOf(original, wholeMessage, split) : '';
            const fullSearchable = original ? searchContentOf(original) : '';
            const span = {
                checkpointId: typeof message.id === 'string' ? message.id : null,
                checkpointIndex,
                checkpointTier: checkpoint.tier || '',
                checkpointMode: checkpoint.mode || '',
                trigger: checkpoint.trigger || '',
                anchorMessageId: checkpoint.anchorMessageId || null,
                messageId: raw.messageId,
                messageIndex: matches.length === 1 ? matches[0].index : null,
                wholeMessage,
                startTurn: wholeMessage ? null : startTurn,
                endTurn,
                available: Boolean(original),
                chars: shadowedContent.length,
                tokens: estimateTokens(shadowedContent),
                preview: shadowedContent.slice(0, options.previewChars ?? 240),
                projectId: checkpoint.v2Stage?.activeProjectId || raw.projectId || '',
                sourceStats: checkpoint.sourceStats || null,
                splitMatched: wholeMessage ? true : Boolean(split?.matched),
                coordinates: {
                    checkpointId: typeof message.id === 'string' ? message.id : null,
                    messageId: raw.messageId,
                    wholeMessage,
                    startTurn: wholeMessage ? null : startTurn,
                    endTurn,
                },
            };
            if (options.includeContent === true) {
                span.content = full;
                span.shadowedContent = shadowedContent;
                span.retainedContent = retainedContent;
                span.searchContent = searchable;
                span.fullSearchContent = fullSearchable;
            }
            spans.push(span);
        }
    });
    return spans.sort((left, right) => right.checkpointIndex - left.checkpointIndex
        || (left.messageIndex ?? Number.MAX_SAFE_INTEGER) - (right.messageIndex ?? Number.MAX_SAFE_INTEGER));
}

function parseCoordinates(coordinates, options) {
    if (coordinates && typeof coordinates === 'object') return { ...coordinates };
    if (typeof coordinates !== 'string') return {};
    let value = coordinates.trim();
    let checkpointId = options.checkpointId;
    if (value.includes('::')) {
        const [head, ...rest] = value.split('::');
        checkpointId = head;
        value = rest.join('::');
    }
    return { checkpointId, messageId: value.replace(/^#/, '') };
}

function findSpan(history, coordinates, options) {
    const query = parseCoordinates(coordinates, options);
    if (!query.messageId) return null;
    const spans = listArchivedSpans(history, { includeContent: true, previewChars: options.previewChars });
    const candidates = spans.filter(span => span.messageId === query.messageId
        && (!query.checkpointId || span.checkpointId === query.checkpointId)
        && (query.wholeMessage === undefined || span.wholeMessage === query.wholeMessage)
        && (query.startTurn === undefined || span.startTurn === query.startTurn)
        && (query.endTurn === undefined || span.endTurn === query.endTurn));
    return candidates[0] || spans.find(span => span.messageId === query.messageId) || null;
}

/**
 * Read one archived span by `{ checkpointId, messageId, startTurn, endTurn }`
 * or `"checkpointId::messageId"`. Returns the full original, the shadowed
 * prefix and the retained suffix; never mutates the history.
 */
export function readArchivedSpan(historyOrCheckpoints, coordinates, options = {}) {
    const history = Array.isArray(historyOrCheckpoints) ? historyOrCheckpoints : [];
    const span = findSpan(history, coordinates, options);
    if (!span) {
        const query = parseCoordinates(coordinates, options);
        return { found: false, checkpointId: query.checkpointId || null, messageId: query.messageId || null };
    }
    const positions = messageIndexMap(history);
    const matches = positions.get(span.messageId) || [];
    const original = matches.length === 1 ? matches[0].message : null;
    const full = original ? visibleContent(original) : '';
    const split = original && !span.wholeMessage ? splitMessageByTurn(original, span.endTurn) : null;
    const shadowed = span.wholeMessage ? full : (split?.prefix || '');
    const retained = span.wholeMessage ? '' : (split?.suffix || '');
    const contentClip = clipText(full, options.maxChars);
    const shadowedClip = clipText(shadowed, options.maxChars);
    return {
        found: true,
        checkpointId: span.checkpointId,
        checkpointTier: span.checkpointTier,
        checkpointMode: span.checkpointMode,
        trigger: span.trigger,
        anchorMessageId: span.anchorMessageId,
        messageId: span.messageId,
        messageIndex: span.messageIndex,
        wholeMessage: span.wholeMessage,
        startTurn: span.startTurn,
        endTurn: span.endTurn,
        available: Boolean(original),
        content: contentClip.text,
        shadowedContent: shadowedClip.text,
        retainedContent: retained,
        contentParts: original ? {
            visible: full,
            toolCalls: toolCallsOf(original),
        } : null,
        chars: shadowed.length,
        tokens: estimateTokens(shadowed),
        truncated: contentClip.truncated || shadowedClip.truncated,
        splitMatched: span.wholeMessage ? true : Boolean(split?.matched),
        warning: original ? (span.wholeMessage || split?.matched ? '' : '半遮蔽轮次不足，已按整条前缀归档') : '原文不在当前历史快照中',
        ...(options.includeMessage === true && original ? { message: original } : {}),
    };
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * Search only archived (shadowed) originals. Each result carries a precise
 * `{ checkpointId, messageId, startTurn, endTurn }` coordinate for re-reading.
 */
const MAX_SEARCH_REGEX_LENGTH = 256;
const MAX_REGEX_LINE_CHARS = 16384;
const DEFAULT_SEARCH_BUDGET_MS = 200;

/**
 * Reject catastrophic-backtracking regex shapes (nested quantifiers,
 * quantified alternations, backreferences inside quantified groups) before
 * executing user-supplied regexes on archived transcripts.
 */
export function assertSafeSearchRegex(patternSource) {
    const source = String(patternSource ?? '');
    if (!source) throw new Error('检索正则不能为空');
    if (source.length > MAX_SEARCH_REGEX_LENGTH) {
        throw new Error(`检索正则过长（最大 ${MAX_SEARCH_REGEX_LENGTH} 字符）`);
    }
    const stack = [];
    let inClass = false;
    let escaped = false;
    const isQuantifierAt = index => {
        const ch = source[index];
        return ch === '+' || ch === '*' || ch === '{';
    };
    const markQuantifierOnAncestors = () => {
        for (const frame of stack) frame.hasQuantifier = true;
    };
    for (let index = 0; index < source.length; index++) {
        const ch = source[index];
        if (escaped) {
            if (!inClass && ch >= '1' && ch <= '9') {
                for (const frame of stack) frame.hasBackref = true;
            }
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (inClass) {
            if (ch === ']') inClass = false;
            continue;
        }
        if (ch === '[') {
            inClass = true;
            continue;
        }
        if (ch === '(') {
            stack.push({ hasQuantifier: false, hasAlternation: false, hasBackref: false });
            continue;
        }
        if (ch === '|') {
            if (stack.length) stack[stack.length - 1].hasAlternation = true;
            continue;
        }
        if (ch === ')') {
            const frame = stack.pop();
            const next = index + 1;
            const quantified = isQuantifierAt(next);
            if (frame && quantified && (frame.hasQuantifier || frame.hasAlternation || frame.hasBackref)) {
                throw new Error('拒绝高危嵌套量词或回溯正则（防 ReDoS）');
            }
            if (frame && stack.length) {
                const parent = stack[stack.length - 1];
                if (frame.hasQuantifier || quantified) parent.hasQuantifier = true;
                if (frame.hasBackref) parent.hasBackref = true;
            }
            continue;
        }
        if (ch === '+' || ch === '*') {
            if (isQuantifierAt(index + 1)) {
                throw new Error('拒绝连续堆叠量词正则（防 ReDoS）');
            }
            markQuantifierOnAncestors();
            continue;
        }
        if (ch === '{') {
            const closeBrace = source.indexOf('}', index + 1);
            if (closeBrace > index + 1 && /^\d+(?:,\d*)?$/.test(source.slice(index + 1, closeBrace))) {
                markQuantifierOnAncestors();
                index = closeBrace;
            }
        }
    }
    return source;
}

export function searchArchivedSpans(historyOrCheckpoints, query, options = {}) {
    const history = Array.isArray(historyOrCheckpoints) ? historyOrCheckpoints : [];
    if (typeof query !== 'string' && !(query instanceof RegExp)) throw new TypeError('searchArchivedSpans requires a string or RegExp query');
    const maxResults = Number.isSafeInteger(options.maxResults) && options.maxResults > 0
        ? Math.min(options.maxResults, 200) : 50;
    const contextChars = Number.isSafeInteger(options.contextChars) && options.contextChars >= 0 ? options.contextChars : 120;
    const budgetMs = Number.isFinite(options.budgetMs) && options.budgetMs > 0
        ? options.budgetMs : DEFAULT_SEARCH_BUDGET_MS;
    const isRegexQuery = query instanceof RegExp;
    if (isRegexQuery) assertSafeSearchRegex(query.source);
    let flags = isRegexQuery
        ? query.flags.replace(/g/gu, '')
        : (options.caseSensitive === true ? '' : 'i');
    if (options.caseSensitive === false && !flags.includes('i')) flags += 'i';
    if (options.caseSensitive === true && flags.includes('i')) flags = flags.replace(/i/gu, '');
    if (!flags.includes('g')) flags += 'g';
    const pattern = isRegexQuery
        ? new RegExp(query.source, flags)
        : new RegExp(escapeRegExp(query), flags);
    const startedAt = Date.now();
    const spans = listArchivedSpans(history, { includeContent: true });
    const results = [];
    for (const span of spans) {
        if (options.checkpointId && span.checkpointId !== options.checkpointId) continue;
        const target = options.includeRetained === true
            ? (span.fullSearchContent || span.content || '')
            : (span.searchContent || span.shadowedContent || '');
        if (!target) continue;
        const lines = target.split(/\r?\n/u);
        let offset = 0;
        for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
            if (Date.now() - startedAt > budgetMs) {
                throw new Error(`归档检索超过时间预算（${budgetMs}ms），请收窄查询条件`);
            }
            const rawLine = lines[lineIndex];
            const scanLine = isRegexQuery && rawLine.length > MAX_REGEX_LINE_CHARS
                ? rawLine.slice(0, MAX_REGEX_LINE_CHARS)
                : rawLine;
            pattern.lastIndex = 0;
            let match;
            while ((match = pattern.exec(scanLine)) !== null) {
                if (Date.now() - startedAt > budgetMs) {
                    throw new Error(`归档检索超过时间预算（${budgetMs}ms），请收窄查询条件`);
                }
                const start = offset + match.index;
                const end = start + match[0].length;
                const from = Math.max(0, start - contextChars);
                const to = Math.min(target.length, end + contextChars);
                const excerpt = `${from > 0 ? '…' : ''}${target.slice(from, to)}${to < target.length ? '…' : ''}`;
                results.push({
                    checkpointId: span.checkpointId,
                    checkpointTier: span.checkpointTier,
                    messageId: span.messageId,
                    wholeMessage: span.wholeMessage,
                    startTurn: span.startTurn,
                    endTurn: span.endTurn,
                    line: lineIndex + 1,
                    index: start,
                    length: match[0].length,
                    match: match[0],
                    excerpt,
                    coordinates: { ...span.coordinates },
                });
                if (results.length >= maxResults) return results;
                if (match[0].length === 0) pattern.lastIndex += 1;
            }
            offset += rawLine.length + 1;
        }
    }
    return results;
}

/** Convenience: does any v2 checkpoint hide this message? */
export function isMessageArchived(historyOrCheckpoints, messageId) {
    return listArchivedSpans(historyOrCheckpoints).some(span => span.messageId === messageId);
}
