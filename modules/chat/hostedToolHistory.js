import { collectToolBatchRanges } from '../renderer/toolBatchRegions.js';
import { collectToolResultRanges, isToolResultHidden } from '../renderer/toolResultRegions.js';

const BATCH_START_TS_RE = /<<<\[VCP_TOOL_BATCH_START:([^\]\r\n]+)\]>>>/u;

function extractVisibleInkBlocks(receiptText) {
    const raw = typeof receiptText === 'string' ? receiptText : '';
    if (!raw) return { timestamp: '', blocks: [] };
    const tsMatch = BATCH_START_TS_RE.exec(raw);
    const timestamp = tsMatch ? tsMatch[1] : '';
    const ranges = collectToolResultRanges(raw);
    const blocks = [];
    for (const range of ranges) {
        const blockRaw = raw.slice(range.start, range.end);
        if (!isToolResultHidden(blockRaw)) blocks.push(blockRaw);
    }
    return { timestamp, blocks };
}

function formatVisibleInkReceiptBatch(blocks, timestamp = '') {
    if (!blocks.length) return '';
    const tag = timestamp || 'ink';
    return `<<<[VCP_TOOL_BATCH_START:${tag}]>>>\n\n${blocks.join('\n\n')}\n\n<<<[VCP_TOOL_BATCH_END:${tag}]>>>`;
}

const ROLE_START = /^\s*<<<\[ROLE_DIVIDE_USER\]>>>\s*/u;
const ROLE_END = /^\s*<<<\[END_ROLE_DIVIDE_USER\]>>>[ \t]*(?:\r?\n|$)/u;

/** Only an immediately following, fully closed receipt can close a structured FC. */
export function splitLeadingReceipt(text) {
    const opening = ROLE_START.exec(text);
    const start = opening?.[0].length ?? text.length - text.trimStart().length;
    if (!text.startsWith('<<<[VCP_TOOL_BATCH_START:', start)) return null;
    const [batch] = collectToolBatchRanges(text);
    if (!batch?.closed || batch.start !== start) return null;
    const closing = opening && ROLE_END.exec(text.slice(batch.end));
    if (opening && !closing) return null;
    const end = batch.end + (closing?.[0].length ?? 0);
    return { receipt: text.slice(batch.start, batch.end), raw: text.slice(0, end), rest: text.slice(end) };
}

/** One boundary rule for the session snapshot and the live DOM projection. */
export function appendAssistantSegmentText(segments, text) {
    const tail = segments.at(-1);
    const extend = typeof tail?.content === 'string' && !tail.receipt;
    const prefix = extend ? segments.slice(0, -1) : segments;
    const incoming = (extend ? tail.content : '') + text;
    const sealed = prefix.at(-1)?.tool_calls && splitLeadingReceipt(incoming);
    if (!sealed) {
        return [...prefix, Object.freeze({
            content: incoming,
            ...(extend && tail?.reasoning_content ? { reasoning_content: tail.reasoning_content } : {}),
        })];
    }
    return [...prefix, Object.freeze({ content: sealed.raw, receipt: true }),
        ...(sealed.rest ? [Object.freeze({
            content: sealed.rest,
            ...(extend && tail?.reasoning_content ? { reasoning_content: tail.reasoning_content } : {}),
        })] : [])];
}
const MAX_SILENT_RECEIPT_CHARS = 600;

function clipSilentReceiptText(text, maxChars = MAX_SILENT_RECEIPT_CHARS) {
    if (typeof text !== 'string' || text.length <= maxChars) return text;
    let end = maxChars;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end -= 1;
    return `${text.slice(0, end)}…`;
}

function buildSilentNativeReceipt(toolCalls, pairedResults) {
    const lines = pairedResults.map((item, index) => {
        const call = toolCalls[index];
        let label = call?.function?.name || 'tool';
        try {
            const parsed = JSON.parse(call?.function?.arguments || '{}');
            if (typeof parsed?.tool_name === 'string' && parsed.tool_name.trim()) {
                label = parsed.tool_name.trim();
            }
        } catch {
            // Ignore malformed arguments and fall back to outer function name.
        }
        const text = typeof item.content === 'string'
            ? item.content.trim()
            : (Array.isArray(item.content)
                ? item.content.map(part => (typeof part?.text === 'string' ? part.text.trim() : '')).filter(Boolean).join('\n').trim()
                : '');
        return clipSilentReceiptText(text) || `[静默工具 "${label}" 已执行完成]`;
    });
    return `<<<[VCP_TOOL_BATCH_START:silent]>>>\n${lines.join('\n\n')}\n<<<[VCP_TOOL_BATCH_END:silent]>>>`;
}

/** Storage remains one chat bubble; only this projection builds replayable turns. */
export function splitHostedAssistantTurns(segments) {
    const turns = [];
    let content = '';
    let proseReasoning = '';
    let pending = null;
    let pendingReasoning = '';
    let pendingResults = null;
    const flush = () => {
        const pairedSilent = pending ? pairCompleteNativeResults(pending, pendingResults) : null;
        if (pairedSilent) {
            turns.push({
                content,
                tool_calls: pending,
                receipt: buildSilentNativeReceipt(pending, pairedSilent),
                ...(pendingReasoning ? { reasoning_content: pendingReasoning } : {}),
                tool_results: pendingResults,
            });
        } else if (content.trim()) {
            turns.push({
                content,
                ...(proseReasoning ? { reasoning_content: proseReasoning } : {}),
            });
        }
        content = '';
        proseReasoning = '';
        pending = null;
        pendingReasoning = '';
        pendingResults = null;
    };
    for (const segment of segments) {
        if (Array.isArray(segment?.tool_calls) && segment.tool_calls.length) {
            if (pending) flush();
            pending = segment.tool_calls;
            pendingReasoning = typeof segment.reasoning_content === 'string' && segment.reasoning_content
                ? segment.reasoning_content : '';
            pendingResults = Array.isArray(segment.tool_results) && segment.tool_results.length
                ? segment.tool_results : null;
            proseReasoning = '';
            continue;
        }
        if (typeof segment?.content !== 'string') continue;
        if (!pending) {
            content += segment.content;
            if (typeof segment.reasoning_content === 'string' && segment.reasoning_content) {
                proseReasoning = segment.reasoning_content;
            }
            continue;
        }
        const sealed = splitLeadingReceipt(segment.content);
        if (sealed) {
            const { rest, receipt } = sealed;
            const tool_results = Array.isArray(segment.tool_results) && segment.tool_results.length
                ? segment.tool_results : pendingResults;
            turns.push({
                content,
                tool_calls: pending,
                receipt,
                ...(pendingReasoning ? { reasoning_content: pendingReasoning } : {}),
                ...(tool_results ? { tool_results } : {}),
            });
            content = rest;
            proseReasoning = rest && typeof segment.reasoning_content === 'string' && segment.reasoning_content
                ? segment.reasoning_content : '';
            pending = null;
            pendingReasoning = '';
            pendingResults = null;
        } else {
            flush();
            // With a role wrapper or bare batch prefix this is a partial receipt,
            // not model prose. Leave it in history, but never replay it as dialogue.
            if (!/^\s*<<<\[(?:ROLE_DIVIDE_USER|VCP_TOOL_BATCH_START)/u.test(segment.content)) {
                content = segment.content;
                proseReasoning = typeof segment.reasoning_content === 'string' && segment.reasoning_content
                    ? segment.reasoning_content : '';
            }
        }
    }
    flush();
    return turns;
}

function pairCompleteNativeResults(toolCalls, toolResults, { restoreArchive = false } = {}) {
    if (!Array.isArray(toolCalls) || !toolCalls.length || !Array.isArray(toolResults) || !toolResults.length) {
        return null;
    }
    const byId = new Map();
    for (const item of toolResults) {
        if (!item || typeof item.tool_call_id !== 'string' || !item.tool_call_id || item.content === undefined) {
            return null;
        }
        if (byId.has(item.tool_call_id)) return null;
        // Local full replay must not depend on a short-lived backend page or an earlier delta.
        const archive = item.archive_content;
        const useArchive = restoreArchive && (typeof archive === 'string' || Array.isArray(archive));
        byId.set(item.tool_call_id, useArchive ? archive : item.content);
    }
    if (byId.size !== toolCalls.length || new Set(toolCalls.map(c => c?.id)).size !== toolCalls.length) return null;
    const paired = [];
    for (const call of toolCalls) {
        if (!call?.id || !byId.has(call.id)) return null;
        paired.push({ role: 'tool', tool_call_id: call.id, content: byId.get(call.id) });
    }
    return paired;
}

function isExplicitHistoryCall(call) {
    if (call?.function?.name !== 'vcptools') return true;
    const raw = call.function.arguments;
    try {
        const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
        // An opaque/unknown call cannot be safely classified as ordinary VCP history.
        if (!args || typeof args !== 'object' || !args.tool_name) return true;
        return typeof args.ink === 'string' && args.ink.trim() === 'mark_history';
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return true;
    }
}

function statusReceipt(receipt, count) {
    // Old receipts may contain full visible output from an earlier setting. Only keep the status footer.
    const start = '[本轮工具调用摘要:]';
    const stop = '[本轮工具调用摘要结束]';
    const i = receipt.lastIndexOf(start);
    const j = receipt.lastIndexOf(stop);
    if (i >= 0 && j > i && j - i <= 4096) return receipt.slice(i, j + stop.length);
    return start + ' 已封存 ' + count + ' 条历史工具回执（非待执行指令）。' + stop;
}

function projectProseAndInkTurns(base, turns) {
    const projected = [];
    let hasAssistant = false;
    let assistantParts = [];

    const flushAssistant = ({ allowAttachmentOnly = false } = {}) => {
        const combined = assistantParts.filter(Boolean).join('');
        assistantParts = [];
        if (combined.trim() || (allowAttachmentOnly && !hasAssistant && base.attachments?.length)) {
            projected.push({
                ...base,
                content: combined,
                ...(hasAssistant ? { attachments: [] } : {}),
            });
            hasAssistant = true;
        }
    };

    for (const { content, receipt, tool_calls } of turns) {
        if (typeof content === 'string' && content.trim()) {
            assistantParts.push(content);
        }
        if (!tool_calls) continue;

        const { timestamp, blocks } = extractVisibleInkBlocks(receipt);
        if (blocks.length > 0) {
            flushAssistant();
            projected.push({
                role: 'user',
                content: formatVisibleInkReceiptBatch(blocks, timestamp),
            });
        }
    }

    flushAssistant({ allowAttachmentOnly: true });
    if (!hasAssistant && base.attachments?.length) projected.unshift({ ...base, content: '' });
    return projected;
}

/** Replay prose and sealed receipts; native call IDs replay only when intact & enabled. */
export function expandHostedHistoryMessage(message, {
    onSealedCalls,
    preserveNativeFc = false,
    summariesOnly = false,
    omitOrdinaryToolHistory = false,
} = {}) {
    if (message?.role !== 'assistant' || !Array.isArray(message.assistantSegments)) return [message];
    const { assistantSegments, ...base } = message;
    delete base.tool_calls;
    delete base.tool_call_id;
    delete base.function_call;
    delete base.reasoning_content;
    const flat = assistantSegments.map(segment => segment?.content ?? '').join('');
    if (typeof base.content === 'string' && flat !== base.content) return [base];
    const turns = splitHostedAssistantTurns(assistantSegments);
    if (omitOrdinaryToolHistory && !preserveNativeFc && !onSealedCalls) {
        return projectProseAndInkTurns(base, turns);
    }
    const projected = [];
    let hasAssistant = false;
    for (const { content, receipt, tool_calls, reasoning_content, tool_results } of turns) {
        const nativeResults = preserveNativeFc && !onSealedCalls
            ? pairCompleteNativeResults(tool_calls, tool_results, { restoreArchive: true })
            : null;
        // Only project a completed transaction. Never rewrite the stored segments or a compression audit.
        if (tool_calls && nativeResults && summariesOnly) {
            const keep = tool_calls.map(call => isExplicitHistoryCall(call));
            if (!keep.every(Boolean)) {
                const retained = tool_calls.filter((_, i) => keep[i]);
                if (content.trim() || retained.length || (!hasAssistant && base.attachments?.length)) {
                    // Changed call sets must not inherit the original batch's reasoning signature.
                    projected.push({ ...base, content: content.trim() ? content : '',
                        ...(retained.length ? { tool_calls: retained } : {}),
                        ...(hasAssistant ? { attachments: [] } : {}) });
                    hasAssistant = true;
                }
                projected.push(...nativeResults.filter((_, i) => keep[i]));
                projected.push({ role: 'user', content: statusReceipt(receipt, tool_calls.length) });
                continue;
            }
        }
        if (tool_calls && nativeResults) {
            projected.push({
                ...base,
                content: content.trim() ? content : '',
                ...(reasoning_content ? { reasoning_content } : {}),
                tool_calls,
                ...(hasAssistant ? { attachments: [] } : {}),
            });
            hasAssistant = true;
            projected.push(...nativeResults);
            continue;
        }
        if (content.trim() || (!hasAssistant && base.attachments?.length)) {
            projected.push({
                ...base,
                content,
                ...(preserveNativeFc && !onSealedCalls && !(summariesOnly && tool_calls) && reasoning_content ? { reasoning_content } : {}),
                ...(hasAssistant ? { attachments: [] } : {}),
            });
            hasAssistant = true;
        }
        if (tool_calls) {
            // A damaged native batch may contain old visible output; do not bypass the off policy.
            const entry = { role: 'user', content: summariesOnly && !onSealedCalls
                ? statusReceipt(receipt, tool_calls.length) : receipt };
            onSealedCalls?.(tool_calls, entry);
            projected.push(entry);
        }
    }
    if (!hasAssistant && base.attachments?.length) projected.unshift({ ...base, content: '' });
    return projected;
}

/** The flat editor edits text, never the structured call records. */
export function reconcileEditedAssistantSegments(segments, text) {
    if (!Array.isArray(segments) || typeof text !== 'string') return segments;
    let original = segments.map(segment => segment.content ?? '').join('');
    if (text === original) return segments;
    // textarea.value folds CRLF and CR into LF. Compare in that same coordinate
    // space so a trailing edit does not span every receipt after the first CR.
    if (original.includes('\r') && !text.includes('\r')) {
        let afterCR = false;
        segments = segments.map(segment => {
            const raw = segment.content;
            if (typeof raw !== 'string' || !raw) return segment;
            // A CRLF can straddle two text segments in the flat editor.
            const content = (afterCR && raw.startsWith('\n') ? raw.slice(1) : raw).replace(/\r\n?/g, '\n');
            afterCR = raw.endsWith('\r');
            return content === raw ? segment : { ...segment, content };
        });
        original = segments.map(segment => segment.content ?? '').join('');
        if (text === original) return segments;
    }
    let start = 0;
    while (start < original.length && start < text.length && original[start] === text[start]) start++;
    let end = original.length, newEnd = text.length;
    while (end > start && newEnd > start && original[end - 1] === text[newEnd - 1]) { end--; newEnd--; }
    const inserted = text.slice(start, newEnd);
    const result = segments.slice();
    let offset = 0, placed = false;
    for (const [index, segment] of segments.entries()) {
        if (typeof segment.content !== 'string') continue;
        const next = offset + segment.content.length;
        if (next > start && offset < end || !placed && start >= offset && start < next) {
            const from = Math.max(0, start - offset);
            const to = Math.min(segment.content.length, end - offset);
            const { reasoning_content: _staleReasoning, ...restSegment } = segment;
            result[index] = { ...restSegment, content: segment.content.slice(0, from) + (placed ? '' : inserted) + segment.content.slice(to) };
            placed = true;
        }
        offset = next;
    }
    if (!placed && inserted) result.push({ content: inserted });
    return result;
}