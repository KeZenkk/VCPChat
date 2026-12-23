/**
 * VCP Compaction v2 · index.js
 *
 * Unified pure-kernel entry point: v2 shadowed-span projection and the
 * deterministic compaction planner. No I/O, no model calls and no mutation of
 * the caller's history.
 */

import {
    buildVirtualEventStream,
    countHostedReceiptTurns,
    detectFlowlockCompactSignal,
    detectGenesisPinMessageId,
    estimateMessageWeight,
    flattenMessageContent,
    hasHostedFcActivity,
    stripInlineFlowlockNextPrompt,
} from './virtualLog.js';
import { extractSpanFacts, fnv1aHash, hasActiveVForgeTodo } from './facts.js';
import { estimateStageTokens, renderV2StageMarkdown, stageT1, stageT2 } from './stages.js';
import {
    FLOWLOCK_FALLBACK_TAIL_ROUNDS,
    MIN_FLOWLOCK_COMPACT_TOKENS,
    MIN_T1_BELLY_TOKENS,
    RECENT_TAIL_MIN_TURNS,
    evaluateGain,
    resolveCompactionBudget,
} from './guards.js';

export * from './config.js';
export * from './virtualLog.js';
export * from './facts.js';
export * from './stages.js';
export * from './guards.js';
export * from './prompts.js';
export * from './archiveReader.js';

const COMPACTION_KIND = 'vchat-context-checkpoint';
const RECEIPT_END_SOURCE = /<<<\[(?:END_ROLE_DIVIDE_USER|VCP_TOOL_BATCH_END:[^\]]+)\]>>>/gu;

function isV2Checkpoint(message) {
    return message?.contextCompaction?.kind === COMPACTION_KIND
        && message.contextCompaction.version === 2;
}

function isAnyCheckpoint(message) {
    return message?.contextCompaction?.kind === COMPACTION_KIND;
}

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

const STRIP_CONTROLS_CACHE = new WeakMap();

function stripMessageControls(message) {
    if (!message || isAnyCheckpoint(message) || message.role === 'user' || message.role === 'system') return message;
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

/** Keep only hosted turns after `endTurn` (inclusive span start..endTurn). */
export function sliceHostedMessageAfterTurn(message, endTurn) {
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
    const text = flattenMessageContent(message?.content);
    const marks = [...text.matchAll(RECEIPT_END_SOURCE)];
    const mark = marks[Math.max(0, Number.isSafeInteger(endTurn) ? endTurn : 0)];
    if (!mark) return null;
    const boundary = mark.index + mark[0].length;
    return replaceMessageText(message, text.slice(boundary));
}

/**
 * Project v2 shadowed spans into ordinary outbound history.
 *
 * - never mutates any input message
 * - old v2 T1 checkpoints listed by a later checkpoint disappear
 * - active checkpoints are inserted at `anchorMessageId`
 * - half-bubble spans keep only turns > endTurn and recompute
 *   `projected.content === projectedSegments.map(s => s?.content ?? '').join('')`
 */
export function projectVersion2History(effectiveHistory, options = {}) {
    const history = Array.isArray(effectiveHistory) ? effectiveHistory : [];
    const warnings = Array.isArray(options.warnings) ? options.warnings : [];
    const checkpoints = [];
    history.forEach((message, index) => {
        if (isV2Checkpoint(message)) checkpoints.push({ message, index, checkpoint: message.contextCompaction });
    });
    if (!checkpoints.length) {
        const output = options.stripFlowlockControls === false ? history.slice() : history.map(stripMessageControls);
        return output;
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
            // Active checkpoints with a live anchor are emitted at their anchor;
            // if the anchor was deleted, keep the active checkpoint at its own
            // historical position instead of pushing it past newer messages.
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

function clampIndex(value, length, fallback) {
    if (!Number.isSafeInteger(value)) return fallback;
    return Math.max(0, Math.min(length, value));
}

function messageIndexById(history) {
    const map = new Map();
    history.forEach((message, index) => {
        if (typeof message?.id === 'string' && message.id && !map.has(message.id)) map.set(message.id, index);
    });
    return map;
}

function closedAssistantIndexes(history) {
    const result = [];
    history.forEach((message, index) => {
        if (message?.role !== 'assistant' || isAnyCheckpoint(message) || message.isThinking || message.isPendingStream) return;
        if (Array.isArray(message.assistantSegments)) {
            const hasCalls = message.assistantSegments.some(segment => Array.isArray(segment?.tool_calls) && segment.tool_calls.length);
            const hasReceipt = message.assistantSegments.some(isReceiptSegment);
            if (!hasCalls || hasReceipt) result.push(index);
        } else {
            result.push(index);
        }
    });
    return result;
}

function turnStartFor(history, assistantIndex) {
    let start = assistantIndex;
    for (let index = assistantIndex - 1; index >= 0; index--) {
        const message = history[index];
        if (message?.role === 'user' && !isAnyCheckpoint(message)) { start = index; break; }
        if (message?.role === 'assistant' && !isAnyCheckpoint(message)) break;
        if (message?.role === 'system') break;
    }
    return start;
}

function recentTailBoundary(history, keepTurns, maxTokens) {
    if (!Number.isFinite(keepTurns) || keepTurns <= 0) {
        return {
            startIndex: history.length,
            messageIds: [],
            turns: 0,
            tokens: 0,
        };
    }
    const starts = closedAssistantIndexes(history).map(index => turnStartFor(history, index));
    const turnStart = starts.length > keepTurns ? starts[starts.length - keepTurns] : 0;
    let tokenStart = history.length;
    let tokens = 0;
    for (let index = history.length - 1; index >= 0; index--) {
        const weight = estimateMessageWeight(history[index]);
        if (tokens + weight > maxTokens && index < history.length - 1) {
            tokenStart = index + 1;
            break;
        }
        tokens += weight;
        tokenStart = index;
    }
    // Keep at least the last N closed turns; only move the boundary forward if
    // those turns themselves exceed the hot-tail token budget.
    const startIndex = Math.max(0, Math.max(turnStart, tokenStart));
    let tailTokens = 0;
    for (let index = startIndex; index < history.length; index++) tailTokens += estimateMessageWeight(history[index]);
    return {
        startIndex,
        messageIds: history.slice(startIndex).map(message => message?.id).filter(id => typeof id === 'string'),
        turns: Math.max(0, closedAssistantIndexes(history).filter(index => index >= startIndex).length),
        tokens: tailTokens,
    };
}

function factDoneIndex(facts, indexById) {
    const done = (Array.isArray(facts.todos) ? facts.todos : []).filter(item =>
        (Array.isArray(item.done) && item.done.length)
        || /complete|advance|done/iu.test(item.action || ''));
    const latest = done.at(-1);
    if (!latest) return -1;
    const byResult = latest.resultMessageId ? indexById.get(latest.resultMessageId) : undefined;
    if (Number.isSafeInteger(byResult)) return byResult;
    const byMessage = latest.messageId ? indexById.get(latest.messageId) : undefined;
    return Number.isSafeInteger(byMessage) ? byMessage : -1;
}

function latestCompactSignalIndex(history, afterIndex = -1) {
    const floor = Number.isSafeInteger(afterIndex) && afterIndex >= 0 ? afterIndex + 1 : 0;
    let latestAssistantIndex = -1;
    for (let index = history.length - 1; index >= floor; index--) {
        const message = history[index];
        if (!message || isAnyCheckpoint(message)) continue;
        if (message.role !== 'assistant') continue;
        if (latestAssistantIndex === -1) {
            latestAssistantIndex = index;
            if (message.isUpstreamError === true || message.flowlock?.isUpstreamError === true
                || message.terminalType || message.flowlock?.terminalType) {
                return -1;
            }
        }
        if (detectFlowlockCompactSignal(message)) {
            return latestAssistantIndex;
        }
    }
    return -1;
}

function buildShadowedSpans(history, startIndex, endIndex, options, warnings) {
    const spans = [];
    const partialById = new Map();
    for (const span of Array.isArray(options.partialSpans) ? options.partialSpans : []) {
        if (span && typeof span.messageId === 'string' && Number.isSafeInteger(span.endTurn)) {
            partialById.set(span.messageId, {
                messageId: span.messageId,
                wholeMessage: false,
                startTurn: Number.isSafeInteger(span.startTurn) ? span.startTurn : 0,
                endTurn: span.endTurn,
            });
        }
    }
    const keepTurns = Number.isSafeInteger(options.recentTailTurns) && options.recentTailTurns >= 0
        ? options.recentTailTurns
        : (Number.isSafeInteger(options.keepRecentTurns) && options.keepRecentTurns >= 0
            ? options.keepRecentTurns
            : (options.flowlock === true ? FLOWLOCK_FALLBACK_TAIL_ROUNDS : RECENT_TAIL_MIN_TURNS));
    const lastIndex = endIndex - 1;
    const last = history[lastIndex];
    if (options.autoPartial !== false && last?.role === 'assistant' && Array.isArray(last.assistantSegments)
        && typeof last.id === 'string' && !partialById.has(last.id)) {
        const turns = countHostedReceiptTurns(last);
        if (keepTurns > 0 && turns > keepTurns) {
            partialById.set(last.id, {
                messageId: last.id,
                wholeMessage: false,
                startTurn: 0,
                endTurn: turns - keepTurns - 1,
            });
        }
    }
    const genesisPin = detectGenesisPinMessageId(history);
    for (let index = startIndex; index < endIndex; index++) {
        const message = history[index];
        if (!message || message.role === 'system') continue;
        if (typeof message.id !== 'string' || !message.id) {
            warnings.push(`区间消息缺少 id，无法写入 shadowedSpans：index=${index}`);
            continue;
        }
        if (message.id === genesisPin) continue;
        if (partialById.has(message.id)) spans.push(partialById.get(message.id));
        else spans.push({ messageId: message.id, wholeMessage: true });
    }
    return spans;
}

function makeSkip(reason, extras = {}) {
    return { action: 'skip', reason, shadowedSpans: [], warnings: [], ...extras };
}

function memoryKeyOf(anchorMessageId, selectedMessages) {
    const fingerprints = selectedMessages.map(message => {
        if (typeof message === 'string') return message;
        const id = typeof message?.id === 'string' ? message.id : '';
        const text = flattenMessageContent(message?.content);
        const seg = Array.isArray(message?.assistantSegments)
            ? message.assistantSegments.map(s => `${s?.content || ''}|${Array.isArray(s?.tool_calls) ? s.tool_calls.length : 0}`).join('\u001f')
            : '';
        return `${id}:${fnv1aHash(`${text}\u001e${seg}`)}`;
    });
    return `${anchorMessageId || 'no-anchor'}|${fnv1aHash(fingerprints.join(','))}`;
}

function isValidV1Checkpoint(message) {
    if (message?.role !== 'user') return false;
    if (message.contextCompaction?.kind !== COMPACTION_KIND) return false;
    if (message.contextCompaction?.version !== 1) return false;
    const text = message.contextCompaction.checkpoint;
    if (typeof text !== 'string' || !text.trim()) return false;
    const trimmed = text.trimStart();
    if (/^(?:\[UPSTREAM_ERROR\]|upstream_stalled(?=$|[\s:：]))/i.test(trimmed)
        || /^\{\s*"error"\s*:/.test(trimmed)) return false;
    return true;
}

function sliceFromLatestV1Checkpoint(history) {
    let start = 0;
    for (let index = history.length - 1; index >= 0; index--) {
        if (isValidV1Checkpoint(history[index])) {
            start = index;
            break;
        }
    }
    return history.slice(start);
}

/**
 * Deterministic planner. It selects a range, builds shadowed spans and, in
 * forge-todo mode, a T1/T2 deterministic stage. Model calls are the caller's
 * responsibility; this function is safe to run on every idle tick.
 */
export function planV2Compaction(history, options = {}) {
    const list = Array.isArray(history) ? history : [];
    const warnings = [];
    if (list.some(message => message?.isThinking || message?.isPendingStream)) {
        return makeSkip('active-stream', { warnings: ['存在活跃流，禁止落盘压缩检查点'] });
    }
    const effectiveHistory = projectVersion2History(sliceFromLatestV1Checkpoint(list), {
        stripFlowlockControls: false,
        warnings,
    });
    const totalTokens = effectiveHistory.reduce((total, message) => total + estimateMessageWeight(message), 0);
    const hosted = options.hasHostedFcActivity === true
        || (options.hasHostedFcActivity !== false && hasHostedFcActivity(effectiveHistory));
    const budget = resolveCompactionBudget({
        ...options,
        limit: options.limit ?? options.contextLimit ?? 1_000_000,
        hasHostedFcActivity: hosted,
        flowlock: options.flowlock === true,
    });
    const lastCheckpoint = [...effectiveHistory].reverse().find(isAnyCheckpoint) || null;
    const inheritedStage = options.inheritedStage || lastCheckpoint?.contextCompaction?.v2Stage || null;
    const events = buildVirtualEventStream(effectiveHistory, options);
    const facts = extractSpanFacts(events, {
        inheritedStage,
        openIssues: inheritedStage?.openIssues,
    });
    const mode = options.mode || (hasActiveVForgeTodo(facts, inheritedStage) ? 'forge-todo' : 'general-llm');
    const activeProjectId = options.activeProjectId || facts.activeProjectId || inheritedStage?.activeProjectId || '';
    const indexById = messageIndexById(effectiveHistory);
    const genesisPinMessageId = detectGenesisPinMessageId(effectiveHistory, options);
    const genesisIndex = genesisPinMessageId ? indexById.get(genesisPinMessageId) : undefined;
    const checkpointIndexes = effectiveHistory.map((message, index) => isAnyCheckpoint(message) ? index : -1).filter(index => index >= 0);
    const lastCheckpointIndex = checkpointIndexes.length ? checkpointIndexes.at(-1) : -1;
    const signalIndex = latestCompactSignalIndex(effectiveHistory, lastCheckpointIndex);
    const doneIndex = factDoneIndex(facts, indexById);
    let trigger = options.trigger || '';
    if (!trigger) {
        if (options.flowlock === true && signalIndex >= 0) trigger = 'flowlock-compact';
        else if (mode === 'forge-todo' && doneIndex >= 0) trigger = 'idle-todo-done';
        else if (totalTokens >= budget.autoCompactTokens) trigger = 'budget-auto';
    }
    if (!trigger) {
        return makeSkip('no-trigger', {
            mode, budget, totalTokens, hasHostedFcActivity: hosted,
            genesisPinMessageId, activeProjectId, warnings,
        });
    }
    const t1Start = Math.max(0, (Number.isSafeInteger(genesisIndex) ? genesisIndex + 1 : 0),
        lastCheckpointIndex >= 0 ? lastCheckpointIndex + 1 : 0);
    let tier = options.tier || (trigger === 'budget-auto' || trigger === 'stream-relay' ? 'T2' : 'T1');
    let startIndex = options.startIndex;
    let endIndex = options.endIndex;
    let recentTail = null;
    if (trigger === 'flowlock-compact') {
        if (signalIndex < 0) return makeSkip('no-flowlock-signal', { mode, budget, totalTokens, warnings });
        startIndex = clampIndex(startIndex, effectiveHistory.length, t1Start);
        endIndex = clampIndex(endIndex, effectiveHistory.length, signalIndex + 1);
    } else if (trigger === 'idle-todo-done') {
        if (doneIndex < 0) return makeSkip('no-idle-todo-done', { mode, budget, totalTokens, warnings });
        startIndex = clampIndex(startIndex, effectiveHistory.length, t1Start);
        endIndex = clampIndex(endIndex, effectiveHistory.length, doneIndex + 1);
    } else if (trigger === 'manual') {
        const range = options.range && typeof options.range === 'object' ? options.range : {};
        const throughIndex = typeof options.throughMessageId === 'string' ? indexById.get(options.throughMessageId) : undefined;
        const startMessageIndex = typeof options.startMessageId === 'string' ? indexById.get(options.startMessageId) : undefined;
        startIndex = clampIndex(startIndex ?? range.startIndex ?? startMessageIndex, effectiveHistory.length,
            tier === 'T2' ? Math.max(0, (genesisIndex ?? -1) + 1) : t1Start);
        endIndex = clampIndex(endIndex ?? range.endIndex ?? (Number.isSafeInteger(throughIndex) ? throughIndex + 1 : effectiveHistory.length),
            effectiveHistory.length, effectiveHistory.length);
    } else {
        const keepTailTurns = Number.isSafeInteger(options.recentTailTurns) ? options.recentTailTurns : budget.keepRecentTurns;
        const tailMaxTokens = Number.isSafeInteger(options.recentTailMaxTokens) ? options.recentTailMaxTokens : budget.recentTailMaxTokens;
        recentTail = options.recentTail || recentTailBoundary(effectiveHistory, keepTailTurns, tailMaxTokens);
        startIndex = clampIndex(startIndex, effectiveHistory.length,
            tier === 'T2' ? Math.max(0, (genesisIndex ?? -1) + 1) : t1Start);
        endIndex = clampIndex(endIndex, effectiveHistory.length, recentTail.startIndex);
        // If the hot-tail starts with a mega multi-turn hosted assistant bubble (e.g. latest
        // bubble with 30+ tool hops), include it so buildShadowedSpans can half-shadow its
        // older turns while preserving the latest keepTailTurns hot.
        if (options.autoPartial !== false && keepTailTurns > 0 && endIndex < effectiveHistory.length) {
            const tailHead = effectiveHistory[endIndex];
            if (tailHead?.role === 'assistant' && Array.isArray(tailHead.assistantSegments)
                && countHostedReceiptTurns(tailHead) > keepTailTurns
                && (endIndex <= startIndex || estimateMessageWeight(tailHead) > tailMaxTokens)) {
                endIndex = Math.min(effectiveHistory.length, endIndex + 1);
            }
        }
        if (options.force !== true && totalTokens < budget.autoCompactTokens) {
            return makeSkip('below-budget', {
                mode, tier, trigger, budget, totalTokens, hasHostedFcActivity: hosted,
                genesisPinMessageId, activeProjectId, recentTail, warnings,
            });
        }
    }
    if (endIndex <= startIndex) {
        return makeSkip('empty-range', {
            mode, tier, trigger, budget, totalTokens, hasHostedFcActivity: hosted,
            genesisPinMessageId, activeProjectId, recentTail, warnings,
        });
    }
    // Never leave standalone role:'tool' responses orphaned right after endIndex.
    while (endIndex > startIndex && endIndex < effectiveHistory.length
        && effectiveHistory[endIndex]?.role === 'tool') {
        endIndex += 1;
    }
    const selected = effectiveHistory.slice(startIndex, endIndex);
    const beforeTokens = selected.reduce((total, message) => total + estimateMessageWeight(message), 0);
    const selectedFacts = extractSpanFacts(buildVirtualEventStream(selected, options), {
        inheritedStage,
        openIssues: inheritedStage?.openIssues,
    });
    if (trigger === 'flowlock-compact' && beforeTokens < (options.minFlowlockCompactTokens ?? budget.minFlowlockCompactTokens ?? MIN_FLOWLOCK_COMPACT_TOKENS)) {
        return makeSkip('flowlock-below-min', {
            mode, tier, trigger, budget, totalTokens, beforeTokens, selectedCount: selected.length,
            hasHostedFcActivity: hosted, genesisPinMessageId, activeProjectId, recentTail, warnings,
        });
    }
    if (trigger === 'idle-todo-done' && beforeTokens < (options.minT1BellyTokens ?? budget.minT1BellyTokens ?? MIN_T1_BELLY_TOKENS)) {
        return makeSkip('t1-belly-below-min', {
            mode, tier, trigger, budget, totalTokens, beforeTokens, selectedCount: selected.length,
            hasHostedFcActivity: hosted, genesisPinMessageId, activeProjectId, recentTail, warnings,
        });
    }
    const shadowedSpans = buildShadowedSpans(effectiveHistory, startIndex, endIndex, {
        ...options,
        keepRecentTurns: budget.keepRecentTurns,
        flowlock: options.flowlock === true || trigger === 'flowlock-compact',
    }, warnings);
    if (!shadowedSpans.length) {
        return makeSkip('no-shadowable-messages', {
            mode, tier, trigger, budget, totalTokens, beforeTokens, hasHostedFcActivity: hosted,
            genesisPinMessageId, activeProjectId, recentTail, warnings,
        });
    }
    const anchorMessageId = shadowedSpans[0].messageId;
    let afterTokens = Number.isFinite(options.afterTokens) ? options.afterTokens : null;
    let stage = null;
    let rawT1Stage = null;
    let markdown = '';
    let generalFacts = null;
    if (mode === 'forge-todo') {
        const t1 = stageT1(selectedFacts, {
            ...options,
            activeProjectId,
            beforeTokens,
            afterTokens: 0,
            now: options.now ?? 0,
        });
        rawT1Stage = t1;
        if (tier === 'T2') {
            const priorStages = selected.filter(isAnyCheckpoint)
                .map(message => message.contextCompaction?.v2Stage)
                .filter(Boolean);
            stage = stageT2([...priorStages, t1], {
                ...options,
                now: options.now ?? 0,
                afterTokens: options.afterTokens,
                supersededOpenIssues: options.supersededOpenIssues,
            });
        } else {
            stage = t1;
        }
        if (afterTokens === null) afterTokens = estimateStageTokens(stage);
        stage.sourceStats = {
            beforeTokens,
            afterTokens,
            savedTokens: Math.max(0, beforeTokens - afterTokens),
            sourceMessageIds: selected.map(message => message?.id).filter(id => typeof id === 'string'),
        };
        markdown = renderV2StageMarkdown(stage, { wrap: options.wrap !== false });
    } else {
        generalFacts = {
            urls: selectedFacts.urls,
            hashes: selectedFacts.hashes,
            searchQueries: selectedFacts.searchQueries,
            readRanges: selectedFacts.readRanges,
            toolNames: selectedFacts.toolNames,
            errors: selectedFacts.errors,
            pendingShells: selectedFacts.pendingShells,
            sourceMessageIds: selected.map(message => message?.id).filter(id => typeof id === 'string'),
            estimatedTokens: beforeTokens,
        };
    }
    const nearHardLimit = trigger === 'budget-auto' && totalTokens >= Math.floor(budget.limit * 0.9);
    const effectiveMinSavedTokens = options.minSavedTokens
        ?? (nearHardLimit ? Math.min(budget.gainMinSavedTokens, 256) : budget.gainMinSavedTokens);
    const effectiveMinRatio = options.minRatio
        ?? (nearHardLimit ? Math.min(budget.gainMinRatio, 0.03) : budget.gainMinRatio);
    const gain = afterTokens === null
        ? { beforeTokens, afterTokens: null, savedTokens: null, savedRatio: null, acceptable: null, ok: null, reason: 'deferred' }
        : evaluateGain(beforeTokens, afterTokens, {
            minSavedTokens: effectiveMinSavedTokens,
            minRatio: effectiveMinRatio,
        });
    const key = memoryKeyOf(anchorMessageId, selected);
    const memory = options.noGainMemory || null;
    if (memory && typeof memory.shouldSkip === 'function' && memory.shouldSkip(key)) {
        return makeSkip('no-gain-memory', {
            mode, tier, trigger, budget, totalTokens, beforeTokens, afterTokens,
            hasHostedFcActivity: hosted, genesisPinMessageId, activeProjectId, recentTail, warnings,
            shadowedSpans, anchorMessageId, memoryKey: key, stage, markdown, gain,
        });
    }
    if (gain.acceptable === false) {
        if (memory && typeof memory.remember === 'function') memory.remember(key, gain);
        return makeSkip(gain.reason || 'no-gain', {
            mode, tier, trigger, budget, totalTokens, beforeTokens, afterTokens,
            hasHostedFcActivity: hosted, genesisPinMessageId, activeProjectId, recentTail, warnings,
            shadowedSpans, anchorMessageId, memoryKey: key, stage, markdown, gain,
        });
    }
    return {
        action: 'compact',
        reason: 'ok',
        mode,
        tier,
        trigger,
        budget,
        totalTokens,
        beforeTokens,
        afterTokens,
        savedTokens: gain.savedTokens,
        gain,
        hasHostedFcActivity: hosted,
        activeProjectId,
        genesisPinMessageId,
        memoryKey: key,
        range: {
            startIndex,
            endIndex,
            startMessageId: selected[0]?.id || null,
            endMessageId: selected.at(-1)?.id || null,
            messageIds: selected.map(message => message?.id).filter(id => typeof id === 'string'),
            messageCount: selected.length,
            beforeTokens,
            afterTokens,
            savedTokens: gain.savedTokens,
        },
        recentTail,
        shadowedSpans,
        anchorMessageId,
        stage,
        rawT1Stage,
        markdown,
        generalFacts,
        sourceStats: {
            beforeTokens,
            afterTokens,
            savedTokens: Math.max(0, beforeTokens - (afterTokens || 0)),
            sourceMessageIds: selected.map(message => message?.id).filter(id => typeof id === 'string'),
        },
        warnings,
    };
}
