/**
 * VCP Compaction v2 · virtualLog.js
 *
 * Pure ES2022 virtual event stream over the persisted chat history.
 * No third-party packages and no Node built-ins: this module is imported by
 * both the Chromium renderer and `node --test`.
 *
 * The log is observational. It never mutates a message and never claims that a
 * historical tool receipt proves current disk state.
 */

import { hostedToolName, readHostedToolFields } from '../hostedToolFields.js';
import { parseHostedToolSummaryText } from '../../renderer/hostedToolSummary.js';

export const COMPACTION_KIND = 'vchat-context-checkpoint';
export const ESTIMATED_TOKEN_CHAR_DIVISOR = 3;
export const IMAGE_TOKEN_ESTIMATE = 765;

const TOOL_RESULT_START = '[[VCP调用结果信息汇总:';
const TOOL_RESULT_END = 'VCP调用结果结束]]';
const TOOL_REQUEST_START = '<<<[TOOL_REQUEST]>>>';
const TOOL_REQUEST_END = '<<<[END_TOOL_REQUEST]>>>';
const FLOWLOCK_START = /\[\[Flowlock::NextPrompt(?:::[ \t]*compact[ \t]*)?\]\]/gi;
const FLOWLOCK_END = '[[/Flowlock::NextPrompt]]';
const RECEIPT_MARKER = /<<<\[(?:END_ROLE_DIVIDE_USER|VCP_TOOL_BATCH_END:)/u;

const asText = value => (typeof value === 'string' ? value : '');

/** Stable content flattening used only for observation, not for rewriting. */
export function flattenMessageContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(part => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : ''))).join('');
    }
    return typeof content?.text === 'string' ? content.text : '';
}

function objectTokens(value) {
    try {
        return Math.ceil(JSON.stringify(value)?.length / ESTIMATED_TOKEN_CHAR_DIVISOR) || 0;
    } catch {
        return 0;
    }
}

/**
 * Conservative local token estimate. It is deliberately not a provider
 * tokenizer: budgets use it only for pre-flight shaping and NO_GAIN checks.
 */
export function estimateTokens(value, options = {}) {
    if (value === null || value === undefined) return 0;
    const divisor = Number.isFinite(options.divisor) && options.divisor > 0
        ? options.divisor : ESTIMATED_TOKEN_CHAR_DIVISOR;
    if (typeof value === 'string') return Math.ceil(value.length / divisor);
    if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0;
    if (Array.isArray(value) && value.every(part => typeof part?.type === 'string')) {
        let total = 0;
        for (const part of value) {
            if (part.type === 'text' && typeof part.text === 'string') total += Math.ceil(part.text.length / divisor);
            else if (/^image\//i.test(part.type) || part.type === 'image_url') total += IMAGE_TOKEN_ESTIMATE;
            else total += objectTokens(part);
        }
        return total;
    }
    try {
        return Math.ceil((JSON.stringify(value) ?? '').length / divisor);
    } catch {
        return 0;
    }
}

/** Message weight includes hosted segments and tool-call arguments, exactly once. */
export function estimateMessageWeight(message) {
    if (!message || typeof message !== 'object') return 0;
    let text = flattenMessageContent(message.content);
    let total = Math.ceil(text.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
    if (!text && Array.isArray(message.assistantSegments)) {
        total = 0;
        for (const segment of message.assistantSegments) {
            if (typeof segment?.content === 'string') total += Math.ceil(segment.content.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
            if (Array.isArray(segment?.tool_calls) && segment.tool_calls.length) total += objectTokens(segment.tool_calls);
        }
    } else if (Array.isArray(message.assistantSegments)) {
        for (const segment of message.assistantSegments) {
            if (Array.isArray(segment?.tool_calls) && segment.tool_calls.length) total += objectTokens(segment.tool_calls);
        }
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length && !Array.isArray(message.assistantSegments)) {
        total += objectTokens(message.tool_calls);
    }
    if (Array.isArray(message.attachments)) {
        for (const attachment of message.attachments) {
            const type = attachment?.type || attachment?.mimeType || attachment?.mime || '';
            total += /^image\//i.test(type) ? IMAGE_TOKEN_ESTIMATE : objectTokens(attachment);
        }
    }
    if (typeof message.receipt === 'string' && message.receipt) total += Math.ceil(message.receipt.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
    return total;
}

/** Fenced code ranges are literal text; protocol markers inside them are examples. */
function collectFenceRanges(text) {
    const ranges = [];
    const lines = text.split(/(?<=\n)/);
    let offset = 0;
    let fence = null;
    let start = -1;
    for (const line of lines) {
        const body = line.replace(/\r?\n$/, '');
        const match = /^[ \t]*(`{3,}|~{3,})/.exec(body);
        if (!fence && match) {
            fence = { char: match[1][0], length: match[1].length };
            start = offset;
        } else if (fence && match && match[1][0] === fence.char && match[1].length >= fence.length) {
            ranges.push({ start, end: offset + line.length });
            fence = null;
            start = -1;
        }
        offset += line.length;
    }
    if (fence) ranges.push({ start, end: text.length });
    return ranges;
}

function collectInlineCodeRanges(text, fences) {
    const ranges = [];
    const pattern = /`+[^`\r\n]*`+/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        const at = match.index;
        if (fences.some(range => at >= range.start && at < range.end)) continue;
        ranges.push({ start: at, end: at + match[0].length });
    }
    return ranges;
}

function inRanges(index, ranges) {
    return ranges.some(range => index >= range.start && index < range.end);
}

function findToolResultEnd(text, contentStart) {
    let depth = 1;
    let cursor = contentStart;
    while (cursor < text.length) {
        const nextEnd = text.indexOf(TOOL_RESULT_END, cursor);
        if (nextEnd === -1) return text.length;
        const nextStart = text.indexOf(TOOL_RESULT_START, cursor);
        if (nextStart !== -1 && nextStart < nextEnd) {
            depth += 1;
            cursor = nextStart + TOOL_RESULT_START.length;
            continue;
        }
        depth -= 1;
        cursor = nextEnd + TOOL_RESULT_END.length;
        if (depth === 0) return cursor;
    }
    return text.length;
}

/**
 * Parse VCP tool result blocks in a safe top-level scan. Result markers inside
 * code fences, inline code or an outer result body are not new results.
 *
 * @returns {Array<{start:number,end:number,raw:string,toolName:string,status:string,
 *   ok:boolean,state:'succeeded'|'failed'|'unknown',body:string}>}
 */
export function parseToolResultBlocks(text) {
    const source = asText(text);
    if (!source || !source.includes(TOOL_RESULT_START)) return [];
    const fences = collectFenceRanges(source);
    const inline = collectInlineCodeRanges(source, fences);
    const literal = [...fences, ...inline];
    const blocks = [];
    let cursor = 0;
    while (cursor < source.length) {
        const start = source.indexOf(TOOL_RESULT_START, cursor);
        if (start === -1) break;
        if (inRanges(start, literal)) {
            cursor = start + TOOL_RESULT_START.length;
            continue;
        }
        const end = findToolResultEnd(source, start + TOOL_RESULT_START.length);
        const raw = source.slice(start, end);
        const inner = raw.slice(TOOL_RESULT_START.length, Math.max(TOOL_RESULT_START.length, raw.length - TOOL_RESULT_END.length));
        const toolName = /(?:^|\r?\n)- 工具名称:[ \t]*([^\r\n]+)/u.exec(inner)?.[1]?.trim() || '';
        const status = /(?:^|\r?\n)- 执行状态:[ \t]*([^\r\n]+)/u.exec(inner)?.[1]?.trim() || '';
        const body = /(?:^|\r?\n)- 返回内容:[ \t]?([\s\S]*)$/u.exec(inner)?.[1] ?? inner;
        const failed = /^(?:❌\s*)?(?:ERROR|FAILED|FAILURE|FAIL|失败)(?:\s|:|：|$)/iu.test(status) || status.includes('❌');
        const succeeded = !failed && /^(?:✅\s*)?(?:SUCCESS|SUCCEEDED|OK|成功)\s*$/iu.test(status);
        blocks.push({
            start, end, raw, toolName, status,
            ok: succeeded,
            state: succeeded ? 'succeeded' : failed ? 'failed' : 'unknown',
            body,
        });
        cursor = Math.max(end, start + TOOL_RESULT_START.length);
    }
    return blocks;
}

const DESKTOP_PUSH_START = '<<<[DESKTOP_PUSH]>>>';
const DESKTOP_PUSH_END = '<<<[DESKTOP_PUSH_END]>>>';
const TOOL_SUMMARY_START = '[本轮工具调用摘要:]';
const TOOL_SUMMARY_END = '[本轮工具调用摘要结束]';
const VCP_THOUGHT_START = '[--- VCP元思考链';
const VCP_THOUGHT_END = '[--- 元思考链结束 ---]';

function findToolRequestEndOffset(text, contentStart) {
    let cursor = contentStart;
    while (cursor < text.length) {
        const requestEnd = text.indexOf(TOOL_REQUEST_END, cursor);
        const normalStart = text.indexOf('「始」', cursor);
        const escapeStart = text.indexOf('「始ESCAPE」', cursor);
        const nearestField = Math.min(
            normalStart === -1 ? Infinity : normalStart,
            escapeStart === -1 ? Infinity : escapeStart
        );
        if (requestEnd !== -1 && requestEnd < nearestField) {
            return requestEnd + TOOL_REQUEST_END.length;
        }
        if (!Number.isFinite(nearestField)) {
            return requestEnd === -1 ? text.length : requestEnd + TOOL_REQUEST_END.length;
        }
        const isEscape = nearestField === escapeStart;
        const startMarker = isEscape ? '「始ESCAPE」' : '「始」';
        const endMarker = isEscape ? '「末ESCAPE」' : '「末」';
        const fieldEnd = text.indexOf(endMarker, nearestField + startMarker.length);
        if (fieldEnd === -1) return text.length;
        cursor = fieldEnd + endMarker.length;
    }
    return text.length;
}

function maskDelimited(text, chars, startToken, endToken, endResolver = null) {
    let cursor = 0;
    while (cursor < text.length) {
        const start = text.indexOf(startToken, cursor);
        if (start === -1) break;
        let end;
        if (typeof endResolver === 'function') {
            end = endResolver(text, start + startToken.length);
        } else {
            const endIndex = text.indexOf(endToken, start + startToken.length);
            end = endIndex === -1 ? text.length : endIndex + endToken.length;
        }
        for (let index = Math.max(0, start); index < Math.min(chars.length, end); index++) {
            if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
        }
        cursor = Math.max(end, start + startToken.length);
    }
}

function maskConventionalThoughts(text, chars) {
    const startRegex = /^[ \t]*<think(?:ing)?>[ \t]*(?:\r?\n|$)/gim;
    const endRegex = /^[ \t]*<\/think(?:ing)?>[ \t]*(?:\r?\n|$)/gim;
    let startMatch;
    while ((startMatch = startRegex.exec(text)) !== null) {
        endRegex.lastIndex = startMatch.index + startMatch[0].length;
        const endMatch = endRegex.exec(text);
        const end = endMatch ? endMatch.index + endMatch[0].length : text.length;
        for (let index = Math.max(0, startMatch.index); index < Math.min(chars.length, end); index++) {
            if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
        }
        startRegex.lastIndex = Math.max(end, startMatch.index + startMatch[0].length);
        endRegex.lastIndex = 0;
    }
    const inlineThink = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
    let inlineMatch;
    while ((inlineMatch = inlineThink.exec(text)) !== null) {
        const start = inlineMatch.index;
        const end = start + inlineMatch[0].length;
        for (let index = Math.max(0, start); index < Math.min(chars.length, end); index++) {
            if (chars[index] !== '\n' && chars[index] !== '\r') chars[index] = ' ';
        }
    }
}

function maskProtocolDomains(text) {
    const masked = text.split('');
    const mask = (start, end) => {
        for (let index = Math.max(0, start); index < Math.min(masked.length, end); index++) {
            if (masked[index] !== '\n' && masked[index] !== '\r') masked[index] = ' ';
        }
    };
    // 1) Nested tool results first (highest precedence, aligned with flowlock-protocol.js).
    for (const block of parseToolResultBlocks(text)) mask(block.start, block.end);
    // 2) Tool requests (field-aware), tool summaries, desktop pushes on masked scanText.
    let scanText = masked.join('');
    maskDelimited(scanText, masked, TOOL_REQUEST_START, TOOL_REQUEST_END, findToolRequestEndOffset);
    maskDelimited(scanText, masked, TOOL_SUMMARY_START, TOOL_SUMMARY_END);
    maskDelimited(scanText, masked, DESKTOP_PUSH_START, DESKTOP_PUSH_END);
    // 3) Code fences & inline code.
    scanText = masked.join('');
    const fences = collectFenceRanges(scanText);
    for (const range of fences) mask(range.start, range.end);
    for (const range of collectInlineCodeRanges(scanText, fences)) mask(range.start, range.end);
    // 4) VCP thought chains & conventional <think>/<thinking> blocks.
    scanText = masked.join('');
    maskDelimited(scanText, masked, VCP_THOUGHT_START, VCP_THOUGHT_END);
    maskConventionalThoughts(scanText, masked);
    return masked.join('');
}

/**
 * Strip Flowlock NextPrompt control shells from historical assistant text.
 * Fenced code, inline code and tool-result payloads are preserved verbatim.
 */
export function stripInlineFlowlockNextPrompt(text) {
    const source = asText(text);
    if (!source || (!source.includes('Flowlock') && !source.includes('flowlock') && !/flowlock::nextprompt/i.test(source))) return source;
    if (!/flowlock::nextprompt/i.test(source)) return source;
    const safe = maskProtocolDomains(source);
    const ranges = [];
    FLOWLOCK_START.lastIndex = 0;
    let match;
    while ((match = FLOWLOCK_START.exec(safe)) !== null) {
        const close = safe.indexOf(FLOWLOCK_END, match.index + match[0].length);
        if (close === -1) {
            // Do not truncate trailing prose on an unclosed NextPrompt mention.
            FLOWLOCK_START.lastIndex = match.index + match[0].length;
            continue;
        }
        const end = close + FLOWLOCK_END.length;
        ranges.push({ start: match.index, end });
        FLOWLOCK_START.lastIndex = Math.max(end, match.index + match[0].length);
    }
    if (!ranges.length) return source;
    let output = '';
    let cursor = 0;
    for (const range of ranges) {
        output += source.slice(cursor, range.start);
        cursor = range.end;
    }
    output += source.slice(cursor);
    return output.replace(/[ \t]+\r?\n/gu, '\n').replace(/\n{3,}/gu, '\n\n');
}

/**
 * True when the last effective Flowlock NextPrompt block is `::compact`.
 * Explicit host metadata wins over text scanning.
 */
export function detectFlowlockCompactSignal(messageOrText) {
    if (typeof messageOrText === 'string') return compactSignalInText(messageOrText);
    const message = messageOrText;
    if (!message || typeof message !== 'object') return false;
    if (message.isUpstreamError === true || message.flowlock?.isUpstreamError === true) return false;
    if (message.terminalType || message.flowlock?.terminalType) return false;
    if (message.compactRequested === true || message.flowlockCompactRequested === true
        || message.flowlock?.compactRequested === true || message.requestContext?.flowlockCompactRequested === true) return true;
    const candidates = [flattenMessageContent(message.content)];
    if (Array.isArray(message.assistantSegments)) {
        for (const segment of message.assistantSegments) {
            if (typeof segment?.content === 'string') candidates.push(segment.content);
        }
    }
    return candidates.some(candidate => compactSignalInText(candidate));
}

function compactSignalInText(text) {
    const source = asText(text);
    if (!source || (!source.includes('Flowlock') && !source.includes('flowlock') && !/flowlock::nextprompt/i.test(source))) return false;
    if (!/flowlock::nextprompt/i.test(source)) return false;
    if (/^\s*\[ERROR\]/i.test(source)) return false;
    const safe = maskProtocolDomains(source);
    // Flowlock terminal markers win over any later nextprompt block.
    if (/\[\[Flowlock::(?:Fail|Complete|Stop)(?:::[^\]]*)?\]\]/i.test(safe)) return false;
    const last = [...safe.matchAll(/\[\[Flowlock::NextPrompt([^\]]*)\]\]/gi)].at(-1);
    if (!last) return false;
    return /::[ \t]*compact[ \t]*$/i.test(last[1] || '');
}

function fieldsOf(call) {
    const fields = readHostedToolFields(call);
    if (fields) return fields;
    if (call?.function?.name && typeof call.function.arguments === 'string') {
        try {
            const value = JSON.parse(call.function.arguments);
            return value && !Array.isArray(value) && typeof value === 'object' ? value : null;
        } catch {
            return null;
        }
    }
    return null;
}

function legacyToolRequests(text) {
    if (!text.includes(TOOL_REQUEST_START)) return [];
    const requests = [];
    let cursor = 0;
    while (cursor < text.length) {
        const start = text.indexOf(TOOL_REQUEST_START, cursor);
        if (start === -1) break;
        const end = text.indexOf(TOOL_REQUEST_END, start + TOOL_REQUEST_START.length);
        const rangeEnd = end === -1 ? text.length : end + TOOL_REQUEST_END.length;
        const body = text.slice(start + TOOL_REQUEST_START.length, end === -1 ? text.length : end);
        const fields = {};
        for (const match of body.matchAll(/([A-Za-z_][\w]*)[ \t]*[:：][ \t]*(?:「始(?:ESCAPE)?」|\{始(?:ESCAPE)?\})([\s\S]*?)(?:「末(?:ESCAPE)?」|\{末(?:ESCAPE)?\})/gu)) {
            fields[match[1]] = match[2].trim();
        }
        const toolName = String(fields.tool_name || '').replace(/["'「」]/gu, '').trim();
        requests.push({ start, end: rangeEnd, body, fields, toolName });
        cursor = rangeEnd;
    }
    return requests;
}

function isReceiptContent(text) {
    return RECEIPT_MARKER.test(text) || (text.includes(TOOL_RESULT_START) && text.includes(TOOL_RESULT_END));
}

function resultHints(result) {
    const body = typeof result?.body === 'string' ? result.body : '';
    const projectId = /工程 `([^`\r\n]+)`/u.exec(body)?.[1]
        || /projectId[：:]\s*`?([A-Za-z0-9_-]+)`?/u.exec(body)?.[1]
        || '';
    const write = /^## ✅ (?:已新建|已覆盖|已写入) · `([^`\r\n]+)`/mu.exec(body);
    const move = /^## ✅ 已移动 · `([^`\r\n]+)` → `([^`\r\n]+)`/mu.exec(body);
    return { projectId, path: write?.[1] || move?.[2] || '' };
}

function pendingMatchIndex(pending, result) {
    const wanted = String(result.toolName || '').toLowerCase();
    const candidates = pending.map((call, index) => ({ call, index })).filter(({ call }) =>
        !wanted || !call.toolName || String(call.toolName).toLowerCase() === wanted);
    if (candidates.length === 1) return candidates[0].index;
    if (candidates.length > 1) {
        const hints = resultHints(result);
        if (hints.projectId) {
            const exact = candidates.find(({ call }) => call.projectId === hints.projectId
                && (!hints.path || call.fields?.path === hints.path || call.fields?.filePath === hints.path));
            if (exact) return exact.index;
            const byProject = candidates.filter(({ call }) => call.projectId === hints.projectId);
            if (byProject.length === 1) return byProject[0].index;
        }
        if (hints.path) {
            const exact = candidates.find(({ call }) => call.fields?.path === hints.path || call.fields?.filePath === hints.path);
            if (exact) return exact.index;
        }
        return -1;
    }
    return -1;
}

function segmentText(segment) {
    return typeof segment?.content === 'string' ? segment.content : '';
}

function plainTextEvents(message, messageIndex, options = {}) {
    const messageId = typeof message?.id === 'string' ? message.id : null;
    const text = flattenMessageContent(message?.content);
    if (!text) return [];
    const events = [];
    const requests = legacyToolRequests(text);
    const results = parseToolResultBlocks(text);
    const protectedRanges = [...requests.map(item => ({ start: item.start, end: item.end })),
        ...results.map(item => ({ start: item.start, end: item.end }))].sort((a, b) => a.start - b.start);
    const pending = [];
    for (const request of requests) {
        const event = {
            type: 'tool-call', messageId, messageIndex, segmentIndex: -1, turnIndex: 0,
            callId: request.fields.call_id || request.fields.id || null,
            toolName: request.toolName,
            fields: request.fields,
            command: String(request.fields.command || ''),
            projectId: String(request.fields.projectId || request.fields.project || ''),
            start: request.start, end: request.end, raw: text.slice(request.start, request.end),
            legacy: true,
        };
        events.push(event);
        pending.push(event);
    }
    for (const result of results) {
        const matched = pendingMatchIndex(pending, result);
        const call = matched === -1 ? null : pending.splice(matched, 1)[0];
        events.push({
            type: 'tool-result', messageId, messageIndex, segmentIndex: -1, turnIndex: 0,
            callId: call?.callId || null, toolName: result.toolName, status: result.status,
            ok: result.ok, state: result.state, body: result.body,
            start: result.start, end: result.end, raw: result.raw, legacy: true,
        });
    }
    let cursor = 0;
    for (const range of protectedRanges) {
        if (range.start > cursor) {
            const chunk = text.slice(cursor, range.start);
            if (chunk.trim()) events.push({ type: 'assistant-text', messageId, messageIndex, segmentIndex: -1, turnIndex: 0, text: chunk });
        }
        cursor = Math.max(cursor, range.end);
    }
    if (cursor < text.length && text.slice(cursor).trim()) {
        events.push({ type: 'assistant-text', messageId, messageIndex, segmentIndex: -1, turnIndex: 0, text: text.slice(cursor) });
    }
    events.sort((left, right) => (left.start ?? 0) - (right.start ?? 0)
        || (left.type === 'tool-call' ? -1 : 1));
    if (options.plainUserText !== false && message?.role === 'user' && !events.length) {
        events.push({ type: 'user-text', messageId, messageIndex, segmentIndex: -1, turnIndex: 0, text });
    }
    return events;
}

const TOOL_SUMMARY_BLOCK_RE = /\[本轮工具调用摘要:\]([\s\S]*?)\[本轮工具调用摘要结束\]/gu;
const HOSTED_SUMMARY_PLACEHOLDER = '原始结果保留上下文摘要';

function flattenToolResultContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map(part => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
            .filter(Boolean)
            .join('\n');
    }
    return typeof content?.text === 'string' ? content.text : '';
}

function extractReceiptSummaryEntries(text) {
    if (typeof text !== 'string' || !text.includes(TOOL_SUMMARY_START)) return [];
    const entries = [];
    TOOL_SUMMARY_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = TOOL_SUMMARY_BLOCK_RE.exec(text)) !== null) {
        const parsed = parseHostedToolSummaryText(match[1]);
        if (parsed.hasStructuredSummary && parsed.entries.length) {
            entries.push(...parsed.entries);
        }
    }
    return entries;
}

function inferNativeResultStatus(body, summaryEntry = null, inlineBlock = null) {
    if (inlineBlock) {
        return {
            status: inlineBlock.status || '',
            ok: inlineBlock.ok === true,
            state: inlineBlock.state || 'unknown',
        };
    }
    if (summaryEntry) {
        if (summaryEntry.status === 'success') {
            return { status: summaryEntry.statusText || '调用成功', ok: true, state: 'succeeded' };
        }
        if (summaryEntry.isError) {
            return { status: summaryEntry.statusText || '调用失败', ok: false, state: 'failed' };
        }
        return { status: summaryEntry.statusText || summaryEntry.status || '', ok: false, state: 'unknown' };
    }
    const trimmed = typeof body === 'string' ? body.trim() : '';
    if (!trimmed) return { status: '', ok: false, state: 'unknown' };
    const wrapped = parseToolResultBlocks(trimmed);
    if (wrapped.length === 1) {
        return { status: wrapped[0].status || '', ok: wrapped[0].ok === true, state: wrapped[0].state || 'unknown' };
    }
    const failed = /^(?:\[ERROR\]|❌|\[(?:异步工具|工具)[^\r\n]*?(?:返回了错误|执行失败|失败)|(?:Error|TypeError|SyntaxError|ReferenceError|RangeError):|Bash:\s+exited\s+\(exit\s+[1-9]\d*\))/imu.test(trimmed)
        || /\[execution=(?:error|failed|timeout)\b|terminatingError=true|nativeExit=[1-9]\d*|\bFAKE_GREEN\b/i.test(trimmed);
    if (failed) return { status: 'ERROR', ok: false, state: 'failed' };
    return { status: 'SUCCESS', ok: true, state: 'succeeded' };
}

function matchInlineIndexForCall(call, inlineBlocks, consumedInline) {
    if (!inlineBlocks.length) return -1;
    const wanted = String(call?.toolName || '').trim().toLowerCase();
    const candidates = inlineBlocks
        .map((block, index) => ({ block, index }))
        .filter(({ block, index }) => !consumedInline.has(index)
            && (!wanted || !block.toolName || block.toolName.trim().toLowerCase() === wanted));
    if (!candidates.length) return -1;
    if (candidates.length === 1) return candidates[0].index;
    const callPath = call?.fields?.path || call?.fields?.filePath || '';
    for (const candidate of candidates) {
        const hints = resultHints(candidate.block);
        if (call?.projectId && hints.projectId && hints.projectId === call.projectId) {
            if (!callPath || !hints.path || hints.path === callPath) return candidate.index;
        }
        if (callPath && hints.path && hints.path === callPath) return candidate.index;
    }
    return candidates[0].index;
}

function matchSummaryIndexForTool(toolName, summaryEntries, consumedSummary) {
    if (!summaryEntries.length) return -1;
    const wanted = String(toolName || '').trim().toLowerCase();
    if (!wanted) return -1;
    return summaryEntries.findIndex((entry, index) =>
        !consumedSummary.has(index) && String(entry.toolName || '').trim().toLowerCase() === wanted);
}

function hostedSegmentEvents(message, messageIndex, options = {}) {
    const messageId = typeof message?.id === 'string' ? message.id : null;
    const segments = message.assistantSegments;
    const flat = segments.map(segment => segment?.content ?? '').join('');
    if (typeof message.content === 'string' && flat !== message.content) {
        // expandHostedHistoryMessage would reject this bubble. Never invent a
        // structured replay from inconsistent persisted data.
        return plainTextEvents(message, messageIndex, options);
    }
    const events = [];
    let turnIndex = 0;
    const pendingCalls = [];
    let segmentIndex = 0;
    for (const segment of segments) {
        if (Array.isArray(segment?.tool_calls) && segment.tool_calls.length) {
            for (const call of segment.tool_calls) {
                const fields = fieldsOf(call);
                const toolName = hostedToolName(fields) || String(call?.function?.name || '').trim();
                const inferredCommand = String(fields?.command || fields?.action || '')
                    || (toolName === 'projectforge' && typeof fields?.code === 'string' && fields.code.trim() ? 'Query' : '');
                const event = {
                    type: 'tool-call', messageId, messageIndex, segmentIndex, turnIndex,
                    callId: typeof call?.id === 'string' ? call.id : null,
                    toolName,
                    fields,
                    command: inferredCommand,
                    projectId: String(fields?.projectId || fields?.project || ''),
                    external: !fields,
                    start: null, end: null,
                };
                events.push(event);
                pendingCalls.push(event);
            }
            if (Array.isArray(segment.tool_results) && segment.tool_results.length) {
                for (const item of segment.tool_results) {
                    const callId = typeof item?.tool_call_id === 'string' && item.tool_call_id ? item.tool_call_id : null;
                    if (!callId) continue;
                    const idx = pendingCalls.findIndex(call => call.callId === callId);
                    const call = idx === -1 ? null : pendingCalls.splice(idx, 1)[0];
                    const body = flattenToolResultContent(item.content);
                    const inferred = inferNativeResultStatus(body, null, null);
                    events.push({
                        type: 'tool-result', messageId, messageIndex, segmentIndex, turnIndex,
                        callId: call?.callId || callId,
                        toolName: call?.toolName || '',
                        status: inferred.status, ok: inferred.ok, state: inferred.state,
                        body, start: null, end: null, raw: body,
                        receipt: true, source: 'native-result',
                    });
                }
            }
            segmentIndex += 1;
            continue;
        }
        const text = segmentText(segment);
        const nativeResults = Array.isArray(segment?.tool_results) && segment.tool_results.length
            ? segment.tool_results : [];
        if (!text && !nativeResults.length) {
            segmentIndex += 1;
            continue;
        }
        const results = text ? parseToolResultBlocks(text) : [];
        const stripped = text ? maskResultRanges(text, results) : '';
        const summaryEntries = extractReceiptSummaryEntries(stripped);
        const consumedInline = new Set();
        const consumedSummary = new Set();
        let emittedToolResult = false;

        if (nativeResults.length) {
            for (const item of nativeResults) {
                const callId = typeof item?.tool_call_id === 'string' && item.tool_call_id ? item.tool_call_id : null;
                if (!callId) continue;
                const callIdx = pendingCalls.findIndex(call => call.callId === callId);
                const call = callIdx === -1 ? null : pendingCalls.splice(callIdx, 1)[0];
                const inlineIdx = matchInlineIndexForCall(call, results, consumedInline);
                const inlineBlock = inlineIdx === -1 ? null : results[inlineIdx];
                if (inlineIdx !== -1) consumedInline.add(inlineIdx);
                const resolvedToolName = call?.toolName || inlineBlock?.toolName || '';
                const summaryIdx = matchSummaryIndexForTool(resolvedToolName, summaryEntries, consumedSummary);
                const summaryEntry = summaryIdx === -1 ? null : summaryEntries[summaryIdx];
                if (summaryIdx !== -1) consumedSummary.add(summaryIdx);
                let body = flattenToolResultContent(item.content);
                const isPlaceholderOnly = body.trim() === HOSTED_SUMMARY_PLACEHOLDER && !inlineBlock?.body;
                if (body.trim() === HOSTED_SUMMARY_PLACEHOLDER) {
                    body = inlineBlock?.body || '';
                }
                const inferred = inferNativeResultStatus(body, summaryEntry, inlineBlock);
                events.push({
                    type: 'tool-result', messageId, messageIndex, segmentIndex, turnIndex,
                    callId: call?.callId || callId,
                    toolName: resolvedToolName || summaryEntry?.toolName || '',
                    status: inferred.status, ok: inferred.ok, state: inferred.state,
                    body,
                    start: inlineBlock?.start ?? null,
                    end: inlineBlock?.end ?? null,
                    raw: inlineBlock?.raw || body,
                    receipt: true,
                    ...(isPlaceholderOnly ? { summaryOnly: true, source: 'summary-placeholder' } : { source: 'native-result' }),
                });
                emittedToolResult = true;
            }
        }

        if (results.length) {
            for (let index = 0; index < results.length; index += 1) {
                if (consumedInline.has(index)) continue;
                const result = results[index];
                const matchIdx = pendingMatchIndex(pendingCalls, result);
                const call = matchIdx === -1 ? null : pendingCalls.splice(matchIdx, 1)[0];
                const summaryIdx = matchSummaryIndexForTool(result.toolName || call?.toolName, summaryEntries, consumedSummary);
                if (summaryIdx !== -1) consumedSummary.add(summaryIdx);
                events.push({
                    type: 'tool-result', messageId, messageIndex, segmentIndex, turnIndex,
                    callId: call?.callId || null,
                    toolName: result.toolName || call?.toolName || '',
                    status: result.status, ok: result.ok, state: result.state,
                    body: result.body, start: result.start, end: result.end, raw: result.raw,
                    receipt: true,
                });
                emittedToolResult = true;
            }
        }

        if (summaryEntries.length && pendingCalls.length) {
            for (let index = 0; index < summaryEntries.length; index += 1) {
                if (consumedSummary.has(index)) continue;
                const entry = summaryEntries[index];
                const wanted = String(entry.toolName || '').trim().toLowerCase();
                if (!wanted) continue;
                const callIdx = pendingCalls.findIndex(call =>
                    call.turnIndex === turnIndex && String(call.toolName || '').trim().toLowerCase() === wanted);
                if (callIdx === -1) continue;
                const call = pendingCalls.splice(callIdx, 1)[0];
                consumedSummary.add(index);
                const inferred = inferNativeResultStatus('', entry, null);
                events.push({
                    type: 'tool-result', messageId, messageIndex, segmentIndex, turnIndex,
                    callId: call.callId || null,
                    toolName: call.toolName || entry.toolName || '',
                    status: inferred.status, ok: inferred.ok, state: inferred.state,
                    body: '', start: null, end: null, raw: entry.rawEntry || '',
                    receipt: true, summaryOnly: true, source: 'summary-fallback',
                });
                emittedToolResult = true;
            }
        }

        if (results.length || emittedToolResult) {
            if (stripped.trim()) {
                events.push({
                    type: 'assistant-text', messageId, messageIndex, segmentIndex, turnIndex, text: stripped,
                    receipt: true,
                });
            }
            if (results.length || isReceiptContent(text)) turnIndex += 1;
            segmentIndex += 1;
            continue;
        }
        events.push({ type: 'assistant-text', messageId, messageIndex, segmentIndex, turnIndex, text });
        if (isReceiptContent(text)) turnIndex += 1;
        segmentIndex += 1;
    }
    if (!events.length) {
        return [{ type: 'assistant-text', messageId, messageIndex, segmentIndex: -1, turnIndex: 0, text: flat }];
    }
    return events;
}

function maskResultRanges(text, results) {
    const chunks = [];
    let cursor = 0;
    for (const result of results) {
        chunks.push(text.slice(cursor, result.start));
        cursor = result.end;
    }
    chunks.push(text.slice(cursor));
    return chunks.join('');
}

function checkpointEvent(message, messageIndex) {
    const checkpoint = message?.contextCompaction;
    if (!checkpoint || checkpoint.kind !== COMPACTION_KIND) return null;
    return {
        type: 'checkpoint',
        messageId: typeof message.id === 'string' ? message.id : null,
        messageIndex,
        segmentIndex: -1,
        turnIndex: 0,
        version: checkpoint.version === 2 ? 2 : 1,
        tier: checkpoint.tier || '',
        mode: checkpoint.mode || '',
        trigger: checkpoint.trigger || '',
        checkpoint: checkpoint.checkpoint || '',
        shadowedSpans: Array.isArray(checkpoint.shadowedSpans) ? checkpoint.shadowedSpans : [],
        anchorMessageId: checkpoint.anchorMessageId || null,
        v2Stage: checkpoint.v2Stage || null,
        sourceStats: checkpoint.sourceStats || null,
        createdAt: checkpoint.createdAt || 0,
    };
}

/**
 * Build a deterministic, chronological virtual event stream.
 *
 * Every event carries `messageIndex`/`messageId`; hosted FC events additionally
 * carry `segmentIndex` and the closed-turn `turnIndex` used by half-bubble
 * shadow spans (`startTurn`/`endTurn` are inclusive).
 */
export function buildVirtualEventStream(history, options = {}) {
    const events = [];
    const list = Array.isArray(history) ? history : [];
    list.forEach((message, messageIndex) => {
        if (!message || typeof message !== 'object') return;
        const checkpoint = checkpointEvent(message, messageIndex);
        if (checkpoint) {
            events.push(checkpoint);
            return;
        }
        if (message.role === 'assistant' && Array.isArray(message.assistantSegments)) {
            const hosted = hostedSegmentEvents(message, messageIndex, options);
            events.push(...hosted);
            return;
        }
        if (message.role === 'tool') {
            const text = flattenMessageContent(message.content);
            const result = parseToolResultBlocks(text)[0] || null;
            events.push({
                type: 'tool-result', messageId: typeof message.id === 'string' ? message.id : null,
                messageIndex, segmentIndex: -1, turnIndex: 0,
                callId: message.tool_call_id || null,
                toolName: result?.toolName || '',
                status: result?.status || '',
                ok: result?.ok ?? false,
                state: result?.state || 'unknown',
                body: result?.body ?? text,
                start: result?.start ?? 0,
                end: result?.end ?? text.length,
                raw: result?.raw ?? text,
                legacy: true,
            });
            return;
        }
        if (message.role === 'user' && !parseToolResultBlocks(flattenMessageContent(message.content)).length) {
            const text = flattenMessageContent(message.content);
            if (text) {
                events.push({
                    type: 'user-text', messageId: typeof message.id === 'string' ? message.id : null,
                    messageIndex, segmentIndex: -1, turnIndex: 0, text,
                });
            }
            return;
        }
        events.push(...plainTextEvents(message, messageIndex, options));
    });
    return events;
}

/**
 * Genesis Pin is the first real human instruction. Checkpoints and system
 * messages are never pins. Returns a message id (or null).
 */
export function detectGenesisPinMessageId(history, options = {}) {
    if (typeof options.genesisPinMessageId === 'string' && options.genesisPinMessageId) {
        return options.genesisPinMessageId;
    }
    for (const message of Array.isArray(history) ? history : []) {
        if (!message || typeof message !== 'object') continue;
        if (message.contextCompaction?.kind === COMPACTION_KIND) continue;
        if (message.role !== 'user') continue;
        if (message.isThinking || message.isPendingStream) continue;
        if (typeof message.id === 'string' && message.id) return message.id;
    }
    return null;
}

/** True only for hosted native FC activity (assistantSegments + tool_calls). */
export function hasHostedFcActivity(historyOrEvents, options = {}) {
    const list = Array.isArray(historyOrEvents) ? historyOrEvents : [];
    if (list.some(item => item?.type === 'tool-call')) {
        return list.some(item => item?.type === 'tool-call' && !item.legacy && !item.external);
    }
    if (options.includeLegacy === true && list.some(item => item?.type === 'assistant' && typeof item?.content === 'string')) {
        return list.some(item => legacyToolRequests(flattenMessageContent(item.content)).length > 0);
    }
    for (const message of list) {
        if (message?.role !== 'assistant' || !Array.isArray(message.assistantSegments)) continue;
        if (message.assistantSegments.some(segment => Array.isArray(segment?.tool_calls) && segment.tool_calls.length)) return true;
    }
    return false;
}

/** Count closed hosted FC turns in one assistant bubble without mutating it. */
export function countHostedReceiptTurns(message) {
    if (!Array.isArray(message?.assistantSegments)) return 0;
    let turns = 0;
    for (const segment of message.assistantSegments) {
        if (isReceiptContent(segmentText(segment))) turns += 1;
    }
    return turns;
}
