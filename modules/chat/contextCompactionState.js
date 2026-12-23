import { readToolRequestField, replaceToolRequestBlocks, findUnclosedToolRequest } from '../renderer/toolRequestScanner.js';
import { collectToolResultRanges, collectCodeDomainsOutsideToolResults, isToolResultHidden } from '../renderer/toolResultRegions.js';
import { extractAnchors, flattenContent } from './contextCompactionFidelity.js';
import { extractOpenIssueWindows } from './contextCompactionContinuity.js';
import { expandHostedHistoryMessage } from './hostedToolHistory.js';
import { hostedToolName, readHostedToolFields } from './hostedToolFields.js';

const RECEIPT_END_SOURCE = /<<<\[(?:END_ROLE_DIVIDE_USER|VCP_TOOL_BATCH_END:[^\]]+)\]>>>/gu;
const FLOWLOCK_NEXT_START_RE = /\[\[Flowlock::NextPrompt(?:::[ \t]*compact)?\]\]/gi;
const FLOWLOCK_NEXT_END = '[[/Flowlock::NextPrompt]]';
const STRIP_CONTROLS_CACHE = new WeakMap();

function isReceiptSegment(segment) {
    return segment?.receipt === true || (typeof segment?.content === 'string'
        && /<<<\[(?:END_ROLE_DIVIDE_USER|VCP_TOOL_BATCH_END:)/u.test(segment.content));
}

function mergeShadowSpan(map, span) {
    if (!span || typeof span !== 'object' || typeof span.messageId !== 'string' || !span.messageId) return;
    const whole = span.wholeMessage !== false;
    const normalized = whole
        ? { messageId: span.messageId, wholeMessage: true }
        : {
            messageId: span.messageId,
            wholeMessage: false,
            startTurn: Number.isSafeInteger(span.startTurn) ? span.startTurn : 0,
            endTurn: Number.isSafeInteger(span.endTurn) ? span.endTurn : 0,
        };
    const existing = map.get(span.messageId);
    if (!existing) { map.set(span.messageId, normalized); return; }
    if (existing.wholeMessage || normalized.wholeMessage) {
        map.set(span.messageId, { messageId: span.messageId, wholeMessage: true });
        return;
    }
    map.set(span.messageId, {
        messageId: span.messageId,
        wholeMessage: false,
        startTurn: Math.min(existing.startTurn, normalized.startTurn),
        endTurn: Math.max(existing.endTurn, normalized.endTurn),
    });
}

function replaceMessageText(message, text) {
    if (typeof message.content === 'string') return { ...message, content: text };
    if (Array.isArray(message.content) && message.content.length === 1
        && message.content[0]?.type === 'text' && typeof message.content[0].text === 'string') {
        return { ...message, content: [{ ...message.content[0], text }] };
    }
    return { ...message, content: text };
}

function stripInlineFlowlockNextPrompt(text) {
    const source = typeof text === 'string' ? text : '';
    if (!source || !/flowlock::nextprompt/i.test(source)) return source;
    if (typeof globalThis.flowlockProtocol?.stripNextPromptBlocks === 'function') {
        return globalThis.flowlockProtocol.stripNextPromptBlocks(source);
    }
    const toolRanges = collectToolResultRanges(source);
    const codeRanges = collectCodeDomainsOutsideToolResults(source, toolRanges);
    const chars = source.split('');
    for (const range of [...toolRanges, ...codeRanges]) {
        for (let i = Math.max(0, range.start); i < Math.min(chars.length, range.end); i++) {
            if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
        }
    }
    const safe = chars.join('');
    const ranges = [];
    FLOWLOCK_NEXT_START_RE.lastIndex = 0;
    let match;
    while ((match = FLOWLOCK_NEXT_START_RE.exec(safe)) !== null) {
        const close = safe.indexOf(FLOWLOCK_NEXT_END, match.index + match[0].length);
        if (close === -1) {
            FLOWLOCK_NEXT_START_RE.lastIndex = match.index + match[0].length;
            continue;
        }
        const end = close + FLOWLOCK_NEXT_END.length;
        ranges.push({ start: match.index, end });
        FLOWLOCK_NEXT_START_RE.lastIndex = Math.max(end, match.index + match[0].length);
    }
    if (!ranges.length) return source;
    return removeRanges(source, ranges).replace(/[ \t]+\r?\n/gu, '\n').replace(/\n{3,}/gu, '\n\n');
}

function stripMessageControls(message) {
    if (!message || isContextCheckpoint(message) || message.role === 'user' || message.role === 'system') return message;
    if (Array.isArray(message.assistantSegments)) {
        const segs = message.assistantSegments;
        const cached = STRIP_CONTROLS_CACHE.get(message);
        if (cached && cached.segsRef === segs && cached.segsLen === segs.length && cached.contentRef === message.content) {
            let same = true;
            for (let i = 0; i < segs.length; i++) {
                if (cached.segContents[i] !== segs[i]?.content) { same = false; break; }
            }
            if (same) return cached.result;
        }
        let changed = false;
        const segContents = new Array(segs.length);
        const segments = segs.map((segment, i) => {
            segContents[i] = segment?.content;
            if (typeof segment?.content !== 'string') return segment;
            const stripped = stripInlineFlowlockNextPrompt(segment.content);
            if (stripped === segment.content) return segment;
            changed = true;
            return { ...segment, content: stripped };
        });
        const result = !changed
            ? message
            : { ...message, assistantSegments: segments, content: segments.map(segment => segment?.content ?? '').join('') };
        STRIP_CONTROLS_CACHE.set(message, { segsRef: segs, segsLen: segs.length, contentRef: message.content, segContents, result });
        return result;
    }
    if (typeof message.content === 'string') {
        const cached = STRIP_CONTROLS_CACHE.get(message);
        if (cached && cached.contentRef === message.content && cached.segsRef === null) return cached.result;
        const stripped = stripInlineFlowlockNextPrompt(message.content);
        const result = stripped === message.content ? message : { ...message, content: stripped };
        STRIP_CONTROLS_CACHE.set(message, { segsRef: null, contentRef: message.content, result });
        return result;
    }
    if (Array.isArray(message.content) && message.content.length === 1
        && message.content[0]?.type === 'text' && typeof message.content[0].text === 'string') {
        const stripped = stripInlineFlowlockNextPrompt(message.content[0].text);
        return stripped === message.content[0].text
            ? message : { ...message, content: [{ ...message.content[0], text: stripped }] };
    }
    return message;
}

function sliceHostedMessageAfterTurn(message, endTurn) {
    if (!Array.isArray(message?.assistantSegments)) return null;
    const flat = message.assistantSegments.map(segment => segment?.content ?? '').join('');
    if (typeof message.content === 'string' && flat !== message.content) return null;
    let turns = 0;
    let boundary = -1;
    for (let index = 0; index < message.assistantSegments.length; index++) {
        if (!isReceiptSegment(message.assistantSegments[index])) continue;
        if (turns === Math.max(0, Number.isSafeInteger(endTurn) ? endTurn : 0)) {
            boundary = index + 1;
            break;
        }
        turns += 1;
    }
    if (boundary === -1) return null;
    const assistantSegments = message.assistantSegments.slice(boundary);
    return {
        ...message,
        assistantSegments,
        content: assistantSegments.map(segment => segment?.content ?? '').join(''),
    };
}

function slicePlainMessageAfterTurn(message, endTurn) {
    const text = flattenContent(message?.content);
    const marks = [...text.matchAll(RECEIPT_END_SOURCE)];
    const mark = marks[Math.max(0, Number.isSafeInteger(endTurn) ? endTurn : 0)];
    if (!mark) return null;
    const boundary = mark.index + mark[0].length;
    return replaceMessageText(message, text.slice(boundary));
}

/**
 * Read-only compatibility projection for historical v2 shadowed-span checkpoints.
 * Never generates new checkpoints and never mutates stored topic history.
 */
export function projectVersion2History(effectiveHistory, options = {}) {
    const history = Array.isArray(effectiveHistory) ? effectiveHistory : [];
    const warnings = Array.isArray(options.warnings) ? options.warnings : [];
    const checkpoints = [];
    history.forEach((message, index) => {
        if (isV2ContextCheckpoint(message)) checkpoints.push({ message, index, checkpoint: message.contextCompaction });
    });
    if (!checkpoints.length) {
        return options.stripFlowlockControls === false ? history.slice() : history.map(stripMessageControls);
    }
    const checkpointByIndex = new Map(checkpoints.map(item => [item.index, item]));
    const checkpointByMessageId = new Map();
    for (const item of checkpoints) {
        if (typeof item.message.id === 'string' && item.message.id && !checkpointByMessageId.has(item.message.id)) {
            checkpointByMessageId.set(item.message.id, item);
        }
    }
    const shadowedCheckpointIndexes = new Set();
    const shadowMap = new Map();
    for (const item of checkpoints) {
        const spans = Array.isArray(item.checkpoint.shadowedSpans) ? item.checkpoint.shadowedSpans : [];
        for (const span of spans) {
            mergeShadowSpan(shadowMap, span);
            if (span?.wholeMessage === false || typeof span?.messageId !== 'string') continue;
            const target = checkpointByMessageId.get(span.messageId);
            if (target && target.index < item.index) shadowedCheckpointIndexes.add(target.index);
        }
    }
    const activeCheckpoints = checkpoints.filter(item => !shadowedCheckpointIndexes.has(item.index));
    const activeCheckpointSet = new Set(activeCheckpoints.map(item => item.index));
    const existingMessageIds = new Set();
    for (let index = 0; index < history.length; index++) {
        if (checkpointByIndex.has(index)) continue;
        const id = history[index]?.id;
        if (typeof id === 'string' && id) existingMessageIds.add(id);
    }
    const anchorMap = new Map();
    for (const item of activeCheckpoints) {
        const anchor = item.checkpoint.anchorMessageId;
        if (typeof anchor !== 'string' || !anchor || !existingMessageIds.has(anchor)) continue;
        const list = anchorMap.get(anchor) || [];
        list.push(item);
        anchorMap.set(anchor, list);
    }
    for (const list of anchorMap.values()) list.sort((left, right) => left.index - right.index);
    const inserted = new Set();
    const output = [];
    const insertAnchored = messageId => {
        const list = anchorMap.get(messageId) || [];
        for (const item of list) {
            if (inserted.has(item.index)) continue;
            inserted.add(item.index);
            output.push(item.message);
        }
    };
    for (let index = 0; index < history.length; index++) {
        const message = history[index];
        const messageId = typeof message?.id === 'string' ? message.id : null;
        if (messageId) insertAnchored(messageId);
        const checkpointItem = checkpointByIndex.get(index);
        if (checkpointItem) {
            if (activeCheckpointSet.has(index) && !inserted.has(index)) {
                const anchor = checkpointItem.checkpoint.anchorMessageId;
                if (typeof anchor !== 'string' || !anchor || !existingMessageIds.has(anchor)) {
                    inserted.add(index);
                    output.push(checkpointItem.message);
                }
            }
            continue;
        }
        if (messageId && shadowMap.has(messageId)) {
            const span = shadowMap.get(messageId);
            if (span.wholeMessage) continue;
            let projected = null;
            if (Array.isArray(message.assistantSegments)) {
                projected = sliceHostedMessageAfterTurn(message, span.endTurn);
                if (!projected) {
                    warnings.push(`半遮蔽失败：${messageId} 的轮次边界不可定位，已保留原文`);
                    projected = message;
                } else if (!projected.assistantSegments.length) {
                    continue;
                }
            } else {
                projected = slicePlainMessageAfterTurn(message, span.endTurn);
                if (!projected) {
                    warnings.push(`半遮蔽失败：${messageId} 无闭合批次边界，已保留原文`);
                    projected = message;
                }
            }
            output.push(options.stripFlowlockControls === false ? projected : stripMessageControls(projected));
            continue;
        }
        output.push(options.stripFlowlockControls === false ? message : stripMessageControls(message));
    }
    for (const item of activeCheckpoints) {
        if (inserted.has(item.index)) continue;
        inserted.add(item.index);
        output.push(item.message);
    }
    return output;
}

export const COMPACTION_KIND = 'vchat-context-checkpoint';

export function isV1ContextCheckpoint(message) {
    return message?.role === 'user'
        && message.contextCompaction?.kind === COMPACTION_KIND
        && message.contextCompaction?.version === 1
        && typeof message.contextCompaction.checkpoint === 'string';
}

export function isV2ContextCheckpoint(message) {
    return message?.role === 'user'
        && message.contextCompaction?.kind === COMPACTION_KIND
        && message.contextCompaction?.version === 2
        && typeof message.contextCompaction.checkpoint === 'string'
        && Array.isArray(message.contextCompaction.shadowedSpans);
}

export function isContextCheckpoint(message) {
    return isV1ContextCheckpoint(message) || isV2ContextCheckpoint(message);
}

function checkpointFailure(value) {
    if (typeof value !== 'string' || !value.trim()) return '压缩模型未返回有效文本，原历史未修改';
    const text = value.trimStart();
    if (/^(?:\[UPSTREAM_ERROR\]|upstream_stalled(?=$|[\s:：]))/i.test(text)
        || /^\{\s*"error"\s*:/.test(text)) {
        return '压缩模型返回上游错误信封，未保存快照';
    }
    return null;
}

function isBrokenCheckpoint(message) {
    return isContextCheckpoint(message) && checkpointFailure(message.contextCompaction.checkpoint) !== null;
}

/** UI history remains complete; v1 cuts prefix, v2 shadows spans in place while preserving Genesis Pin and recent-tail. */
export function effectiveContextHistory(history = []) {
    let start = 0;
    for (let index = history.length - 1; index >= 0; index--) {
        if (isV1ContextCheckpoint(history[index]) && !isBrokenCheckpoint(history[index])) {
            start = index;
            break;
        }
    }
    const clean = history.slice(start).filter(message => message && !message.isThinking && !isBrokenCheckpoint(message));
    return projectVersion2History(clean, { stripFlowlockControls: false });
}

/** Request-boundary projection shared by sending, pre-send pricing and T2.
 * Never use its savings to price an already running server tool loop. */
export function projectContextHistory(history = [], options = {}) {
    let start = 0;
    for (let index = history.length - 1; index >= 0; index--) {
        if (isV1ContextCheckpoint(history[index]) && !isBrokenCheckpoint(history[index])) {
            start = index;
            break;
        }
    }
    const clean = history.slice(start).filter(message => message && !message.isThinking && !isBrokenCheckpoint(message));
    const v2Projected = projectVersion2History(clean, {
        stripFlowlockControls: options.stripFlowlockControls === true,
    });
    return { history: v2Projected, stages: [] };
}

function removeRanges(text, ranges) {
    let output = '';
    let cursor = 0;
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
        if (range.start >= cursor) output += text.slice(cursor, range.start);
        cursor = Math.max(cursor, range.end);
    }
    return output + text.slice(cursor);
}

function countOccurrences(text, target) {
    if (!target) return 0;
    let count = 0;
    let cursor = 0;
    while ((cursor = text.indexOf(target, cursor)) !== -1) {
        count++;
        cursor += target.length;
    }
    return count;
}

function applyDiaryEvent(event, diaries, warnings) {
    const fields = event.fields;
    if (event.command === 'update') {
        const target = fields.target;
        const replacement = fields.replace;
        const candidates = diaries.filter(diary =>
            !diary.unparsed
            && ['fileName', 'folder', 'agent', 'date'].every(key => !fields[key] || diary[key] === fields[key])
            && typeof target === 'string' && target.length > 0
            && countOccurrences(diary.content, target) === 1);
        if (replacement !== null && candidates.length === 1) {
            const diary = candidates[0];
            // Function replacement is essential: $&, $' and $$ are literal diary characters.
            diary.content = diary.content.replace(target, () => replacement);
        } else {
            warnings.push('日记更新未能唯一匹配，已跳过并保留原文');
        }
        return;
    }
    diaries.push({
        fileName: fields.fileName || '',
        folder: fields.folder || '',
        agent: fields.agent || '',
        date: fields.date || '',
        tag: fields.tag || '',
        content: fields.content ?? event.raw,
        unparsed: fields.content === null,
    });
    if (fields.content === null) warnings.push('日记内容无法解析，已原样保留整个日记块');
}

function readDiaryFields(body) {
    const raw = name => readToolRequestField(body, name, { trim: false });
    const meta = name => readToolRequestField(body, name) || '';
    return {
        content: raw('Content'),
        target: raw('target'),
        replace: raw('replace'),
        fileName: meta('fileName'),
        folder: meta('folder'),
        agent: meta('maid') || meta('maidName') || meta('valet') || meta('valetName'),
        date: meta('Date'),
        tag: raw('Tag'),
    };
}

/** Extract actual protocol blocks without interpreting marker-looking code or result payloads. */
export function extractDiaryText(text, diaries, warnings) {
    const events = [];
    const requests = [];
    replaceToolRequestBlocks(text, (raw, body, start, end) => {
        requests.push({ start, end });
        const name = readToolRequestField(body, 'tool_name')
            || body.match(/<tool_name>([\s\S]*?)<\/tool_name>/i)?.[1];
        if (name?.trim().toLowerCase() === 'dailynote') {
            const fields = readDiaryFields(body);
            const command = (readToolRequestField(body, 'command') || '').toLowerCase();
            events.push({
                start, end, raw, fields,
                command: command === 'update' || (!command && fields.target !== null && fields.replace !== null) ? 'update' : 'create',
            });
        }
        return raw;
    });

    const results = collectToolResultRanges(text);
    const codes = collectCodeDomainsOutsideToolResults(text, results)
        .filter(range => range.kind === 'fence' || !text.slice(range.start, range.end).includes('\n'));
    const blocked = [...results, ...codes, ...requests];
    const legacyStart = '<<<DailyNoteStart>>>';
    const legacyEnd = '<<<DailyNoteEnd>>>';
    let cursor = 0;
    while ((cursor = text.indexOf(legacyStart, cursor)) !== -1) {
        const start = cursor;
        cursor += legacyStart.length;
        if (blocked.some(range => start >= range.start && start < range.end)) continue;
        const close = text.indexOf(legacyEnd, cursor);
        const end = close === -1 ? text.length : close + legacyEnd.length;
        const body = text.slice(cursor, close === -1 ? text.length : close);
        const contentMarker = /(?:^|\n)Content:[ \t]*/i.exec(body);
        const metadata = key => body.match(new RegExp(`(?:^|\\n)${key}:[ \\t]*([^\\r\\n]*)`, 'i'))?.[1]?.trim() || '';
        events.push({
            start, end, raw: text.slice(start, end), command: 'create',
            fields: {
                content: contentMarker && close !== -1 ? body.slice(contentMarker.index + contentMarker[0].length) : null,
                agent: metadata('Maid') || metadata('Valet'), date: metadata('Date'),
                fileName: metadata('fileName'), folder: metadata('folder'), tag: '',
            },
        });
        cursor = end;
    }
    const unclosed = findUnclosedToolRequest(text);
    if (unclosed && readToolRequestField(unclosed.content.slice('<<<[TOOL_REQUEST]>>>'.length), 'tool_name')?.toLowerCase() === 'dailynote') {
        events.push({
            start: unclosed.startIndex, end: text.length, raw: unclosed.content,
            command: 'create', fields: { content: null },
        });
    }
    events.sort((a, b) => a.start - b.start);
    for (const event of events) applyDiaryEvent(event, diaries, warnings);

    // DailyNote receipts are excluded too; never treat nested marker text as a new invocation.
    const receipts = results.filter(range => {
        const raw = text.slice(range.start, range.end);
        return isToolResultHidden(raw)
            || /^[ \t]*-[ \t]*(?:工具名称|tool_name):[ \t]*DailyNote[ \t]*\r?$/im.test(raw);
    });
    return removeRanges(text, [...events, ...receipts]);
}

function transformContent(content, transform) {
    if (typeof content === 'string') return transform(content);
    if (Array.isArray(content)) return content.map(part =>
        part?.type === 'text' && typeof part.text === 'string' ? { ...part, text: transform(part.text) } : part);
    if (content && typeof content.text === 'string') return { ...content, text: transform(content.text) };
    return content;
}

/** No mutation of the source history or the previous checkpoint's diary state. */
export function prepareCompactionState(history = []) {
    const effective = effectiveContextHistory(history);
    const previous = isContextCheckpoint(effective[0]) ? effective[0] : null;
    const diaries = (previous?.contextCompaction.diaries || []).map(diary => ({ ...diary }));
    const warnings = [...(previous?.contextCompaction.warnings || [])];
    const hostedAuditSources = [];
    const messages = effective.flatMap(message => {
        if (isContextCheckpoint(message)) {
            return [{ role: 'user', content: message.contextCompaction.checkpoint }];
        }
        const callsByReceipt = new Map();
        const projected = expandHostedHistoryMessage(message, {
            onSealedCalls: (calls, receipt) => callsByReceipt.set(receipt, calls),
        });
        return projected.map(entry => {
            for (const call of callsByReceipt.get(entry) ?? []) {
                const args = readHostedToolFields(call);
                if (hostedToolName(args) !== 'dailynote') {
                    if (typeof call?.function?.arguments === 'string') hostedAuditSources.push({ content: call.function.arguments });
                    continue;
                }
                const pick = (...keys) => keys.map(key => args[key]).find(value => typeof value === 'string') ?? null;
                const fields = {
                    content: pick('Content', 'content'), target: pick('target'), replace: pick('replace'),
                    fileName: pick('fileName'), folder: pick('folder'),
                    agent: pick('maid', 'maidName', 'valet', 'valetName'), date: pick('Date', 'date'), tag: pick('Tag', 'tag'),
                };
                const command = pick('command')?.trim().toLowerCase();
                const update = command === 'update' || (!command && fields.target !== null && fields.replace !== null);
                applyDiaryEvent({ fields, command: update ? 'update' : 'create', raw: call.function.arguments }, diaries, warnings);
            }
            const copy = { role: entry.role, content: transformContent(entry.content, text => extractDiaryText(text, diaries, warnings)) };
            for (const key of ['name', 'tool_calls', 'tool_call_id', 'attachments']) {
                if (entry[key] !== undefined) copy[key] = entry[key];
            }
            return copy;
        });
    });
    // Closed loop: the previous checkpoint's audit misses are surfaced to the
    // next compression request, so the model is told exactly what it dropped.
    const previousAuditMissing = previous ? [...new Set([
        ...((previous.contextCompaction.fidelity?.missing?.path) || []),
        ...((previous.contextCompaction.fidelity?.missing?.hash) || []),
        ...((previous.contextCompaction.fidelity?.missing?.url) || []),
        ...((previous.contextCompaction.continuity?.anchors?.missing) || []),
    ].filter(Boolean))].slice(0, 16) : [];
    return {
        messages, diaries, hostedAuditSources, warnings: [...new Set(warnings)], sourceCount: effective.length,
        previousCheckpoint: previous ? previous.contextCompaction.checkpoint : null,
        previousAuditMissing,
    };
}

export function validateCheckpoint(value) {
    if (Array.isArray(value)) {
        if (value.some(part => !['text', 'output_text'].includes(part?.type) || typeof part.text !== 'string')) {
            throw new Error('压缩模型返回了非文本内容，未保存快照');
        }
        value = value.map(part => part.text).join('');
    }
    const failure = checkpointFailure(value);
    if (failure) throw new Error(failure);
    // Report quality belongs to the prompt. Metadata, not model-authored tags,
    // owns the context boundary. Preserve every character of the returned report.
    return value;
}


/**
 * Cheap pre-flight digest of what a compaction is about to consume: message
 * count, distinct identifier anchors, and open-issue windows carried over
 * from the previous checkpoint. Pure local statistics surfaced to the user
 * while a compaction is running; not a gate, not an estimate of quality.
 * @param {Array} history raw chat history
 * @returns {{sourceCount: number, anchors: number, openWindows: number}}
 */
export function summarizeCompactionInput(history = []) {
    const effective = effectiveContextHistory(history);
    const previousCheckpoint = (isContextCheckpoint(effective[0]) ? effective[0] : null)
        ?.contextCompaction?.checkpoint || null;
    let anchors = 0;
    for (const message of effective) {
        for (const anchorsOfKind of extractAnchors(flattenContent(message?.content)).values()) {
            anchors += anchorsOfKind.size;
        }
    }
    return {
        sourceCount: effective.length,
        anchors,
        openWindows: extractOpenIssueWindows(previousCheckpoint).length,
    };
}