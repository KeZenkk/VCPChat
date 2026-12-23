/**
 * VCP Compaction v2 · stages.js
 *
 * Deterministic T1/T2 engineering ledgers. Model-authored sidecar notes are
 * optional; every file/todo/test statement below is host-owned and derived
 * only from observed receipts.
 */

import { extractSpanFacts } from './facts.js';
import { estimateTokens } from './virtualLog.js';

function asItems(value) {
    if (Array.isArray(value)) return value;
    if (Array.isArray(value?.items)) return value.items;
    return [];
}

function unique(values) {
    return [...new Set(values.filter(value => typeof value === 'string' && value))];
}

function safeInline(value) {
    const text = String(value ?? '').replace(/\r?\n/gu, ' ').trim();
    if (!text) return '';
    return text.includes('`') ? `\`\`${text}\`\`` : `\`${text}\``;
}

function signatureOf(item) {
    return `${item?.invocationKey || ''}|${item?.messageId || ''}|${item?.command || ''}|${item?.op || ''}|${item?.path || item?.to || ''}`;
}

const CANONICAL_FILE_OPS = new Set(['create', 'write', 'edit', 'copy', 'move', 'delete']);

function normalizeOperation(item) {
    const rawOp = String(item?.op || '').toLowerCase();
    const command = String(item?.command || item?.op || '');
    const lower = command.toLowerCase();
    let normalized = CANONICAL_FILE_OPS.has(rawOp) ? rawOp : '';
    if (!normalized) {
        if (item?.state === 'net-zero' || item?.netZero === true) normalized = '';
        else if (item?.state === 'removed' || item?.present === false) normalized = 'delete';
        else if (item?.movedFrom || /move/.test(lower)) normalized = 'move';
        else if (item?.copiedFrom || /copy/.test(lower)) normalized = 'copy';
        else if (/remove|delete/.test(lower)) normalized = 'delete';
        else if (item?.createdInSpan === true || /create/.test(lower)) normalized = 'create';
        else if (item?.state === 'landed' || /edit|write|append/.test(lower)) normalized = 'edit';
    }
    const evidence = {
        command: command || rawOp || 'unknown',
        node: item?.node || '',
        batchId: item?.batchId || '',
        messageId: item?.messageId || '',
        invocationKey: item?.invocationKey || '',
        diff: item?.diff || null,
    };
    return {
        op: normalized,
        command: command || rawOp || 'unknown',
        projectId: item?.projectId || '',
        path: item?.path || item?.to || '',
        from: item?.from || item?.movedFrom || item?.copiedFrom || '',
        to: item?.to || item?.path || '',
        node: item?.node || '',
        batchId: item?.batchId || '',
        messageId: item?.messageId || '',
        invocationKey: item?.invocationKey || '',
        diff: item?.diff || { added: 0, removed: 0 },
        confirmed: item?.confirmed !== false,
        createdInSpan: item?.createdInSpan === true,
        evidence,
        signature: signatureOf(item),
    };
}

function makeState(operation) {
    return {
        path: operation.to || operation.path,
        projectId: operation.projectId,
        present: true,
        createdInSpan: operation.createdInSpan || operation.op === 'create',
        movedFrom: operation.op === 'move' ? operation.from : '',
        copiedFrom: operation.op === 'copy' ? operation.from : '',
        command: operation.command,
        commands: [operation.command],
        node: operation.node,
        batchId: operation.batchId,
        messageId: operation.messageId,
        invocationKey: operation.invocationKey,
        diff: { ...operation.diff },
        evidence: [operation.evidence],
    };
}

function addEvidence(state, operation) {
    state.command = operation.command || state.command;
    state.commands = unique([...state.commands, operation.command]);
    state.node = operation.node || state.node;
    state.batchId = operation.batchId || state.batchId;
    state.messageId = operation.messageId || state.messageId;
    state.invocationKey = operation.invocationKey || state.invocationKey;
    state.projectId = operation.projectId || state.projectId;
    state.diff = {
        added: (state.diff?.added || 0) + (operation.diff?.added || 0),
        removed: (state.diff?.removed || 0) + (operation.diff?.removed || 0),
    };
    if (operation.createdInSpan) state.createdInSpan = true;
    if (!state.evidence.some(item => JSON.stringify(item) === JSON.stringify(operation.evidence))) {
        state.evidence.push(operation.evidence);
    }
}

function toFact(state, netZero = false) {
    const stateName = !state.present
        ? 'removed'
        : state.movedFrom && /move/i.test(state.command || '') ? 'moved'
            : state.copiedFrom && /copy/i.test(state.command || '') ? 'copied' : 'landed';
    return {
        path: state.path,
        projectId: state.projectId || '',
        present: state.present === true,
        state: stateName,
        op: state.command,
        command: state.command,
        commands: [...state.commands],
        from: state.movedFrom || state.copiedFrom || '',
        to: state.movedFrom || state.copiedFrom ? state.path : '',
        movedFrom: state.movedFrom || '',
        copiedFrom: state.copiedFrom || '',
        node: state.node || '',
        batchId: state.batchId || '',
        messageId: state.messageId || '',
        invocationKey: state.invocationKey || '',
        diff: { ...state.diff },
        createdInSpan: state.createdInSpan === true,
        evidence: [...state.evidence],
        netZero,
    };
}

/**
 * Reduce confirmed observations to the net file state of the span.
 *
 * - create + delete => net zero (omitted by default, exposed with `keepNetZero`)
 * - consecutive moves are folded into one `from -> final to` entry
 * - a successful write is a terminal `landed` state, never a hint to re-read
 */
function fileStateKey(projectId, filePath) {
    return `${projectId || ''}\0${filePath}`;
}

export function reduceFileFacts(itemsOrFacts, options = {}) {
    const items = asItems(itemsOrFacts);
    const states = new Map();
    const tombstones = new Map();
    const netZero = [];
    const keepUnconfirmed = options.includeUnconfirmed === true;
    for (const raw of items) {
        if (!raw || typeof raw !== 'object') continue;
        const operation = normalizeOperation(raw);
        if (!operation.confirmed && !keepUnconfirmed) continue;
        if (!operation.op || !operation.path) continue;
        const path = operation.path;
        const key = fileStateKey(operation.projectId, path);
        if (operation.op === 'create') {
            const state = makeState(operation);
            states.set(key, state);
            tombstones.delete(key);
            continue;
        }
        if (operation.op === 'write' || operation.op === 'edit') {
            const existing = states.get(key);
            if (existing) {
                addEvidence(existing, operation);
            } else {
                states.set(key, makeState({ ...operation, createdInSpan: operation.createdInSpan === true }));
            }
            tombstones.delete(key);
            continue;
        }
        if (operation.op === 'copy') {
            const fromKey = fileStateKey(operation.projectId, operation.from);
            const toPath = operation.to || path;
            const toKey = fileStateKey(operation.projectId, toPath);
            const source = states.get(fromKey);
            const copied = makeState({ ...operation, createdInSpan: true });
            if (source) {
                copied.projectId = copied.projectId || source.projectId;
                copied.createdInSpan = source.createdInSpan === true;
            }
            states.set(toKey, copied);
            if (operation.from && !states.has(fromKey)) {
                // The source existed before this span; only the destination is new.
                copied.createdInSpan = false;
            }
            tombstones.delete(toKey);
            continue;
        }
        if (operation.op === 'move') {
            const from = operation.from;
            const to = operation.to || path;
            if (!from || !to) continue;
            const fromKey = fileStateKey(operation.projectId, from);
            const toKey = fileStateKey(operation.projectId, to);
            const source = states.get(fromKey) || null;
            tombstones.delete(toKey);
            tombstones.delete(fromKey);
            const moved = makeState({
                ...operation,
                path: to,
                to,
                createdInSpan: source ? source.createdInSpan === true : operation.createdInSpan === true,
            });
            moved.movedFrom = source?.movedFrom || from;
            moved.commands = unique([...(source?.commands || []), operation.command]);
            moved.projectId = operation.projectId || source?.projectId || '';
            moved.diff = {
                added: (source?.diff?.added || 0) + (operation.diff?.added || 0),
                removed: (source?.diff?.removed || 0) + (operation.diff?.removed || 0),
            };
            moved.evidence = [...(source?.evidence || []), operation.evidence];
            states.delete(fromKey);
            states.set(toKey, moved);
            continue;
        }
        if (operation.op === 'delete') {
            const existing = states.get(key);
            if (existing?.createdInSpan) {
                netZero.push({ path, projectId: existing.projectId || operation.projectId, createdInSpan: true, evidence: existing.evidence });
                states.delete(key);
                tombstones.delete(key);
                continue;
            }
            states.delete(key);
            tombstones.set(key, {
                path,
                projectId: operation.projectId || existing?.projectId || '',
                present: false,
                createdInSpan: false,
                command: operation.command,
                commands: unique([...(existing?.commands || []), operation.command]),
                node: operation.node,
                batchId: operation.batchId,
                messageId: operation.messageId,
                invocationKey: operation.invocationKey,
                diff: operation.diff,
                evidence: [...(existing?.evidence || []), operation.evidence],
                movedFrom: existing?.movedFrom || '',
                copiedFrom: existing?.copiedFrom || '',
            });
        }
    }
    const facts = [];
    for (const state of states.values()) facts.push(toFact(state));
    for (const state of tombstones.values()) facts.push(toFact({ ...state, present: false, diff: state.diff || { added: 0, removed: 0 }, evidence: state.evidence || [] }));
    if (options.keepNetZero === true) {
        for (const item of netZero) {
            facts.push({
                path: item.path, projectId: item.projectId || '', present: false, state: 'net-zero',
                op: 'net-zero', command: 'net-zero', commands: [], from: '', to: '',
                movedFrom: '', copiedFrom: '', node: '', batchId: '', messageId: '',
                invocationKey: '', diff: { added: 0, removed: 0 }, createdInSpan: true,
                evidence: item.evidence || [], netZero: true,
            });
        }
    }
    return facts.sort((left, right) => left.path.localeCompare(right.path) || left.projectId.localeCompare(right.projectId));
}

function trimSidecar(value, maxChars = 300) {
    if (typeof value !== 'string') return '';
    const text = value.trim().replace(/\r\n/gu, '\n');
    const chars = Array.from(text);
    return chars.length <= maxChars ? text : `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function sidecarState(options) {
    const text = trimSidecar(options.sidecar ?? options.sidecarText, options.sidecarMaxChars ?? 300);
    if (text) return { text, degraded: false, reason: '' };
    if (options.degraded === true || options.sidecarError || options.sidecarFailed === true) {
        return {
            text: '',
            degraded: true,
            reason: String(options.sidecarError || options.degradedReason || 'sidecar-unavailable'),
        };
    }
    return { text: '', degraded: false, reason: '' };
}

function fallbackNotes(facts) {
    const notes = [];
    if (facts.pendingShells?.length) notes.push(`仍有 ${facts.pendingShells.length} 个工具调用缺少回执，下一步需核对。`);
    const unresolved = (facts.errors || []).filter(error => !error.resolved);
    if (unresolved.length) notes.push(`仍有 ${unresolved.length} 个错误未核销，已记入未决项。`);
    if (!notes.length) notes.push('本区间无新增小模型笔记；工程账本由宿主确定性生成。');
    return notes;
}

function openIssueTexts(facts) {
    const texts = [];
    for (const issue of Array.isArray(facts.openIssues) ? facts.openIssues : []) {
        if (typeof issue === 'string') texts.push(issue);
        else if (issue && typeof issue.text === 'string') texts.push(issue.text);
    }
    return unique(texts);
}

/**
 * Build the deterministic v2Stage payload for one T1 checkpoint.
 * Pass `sidecar` (already model-generated, ≤300 chars) when available.
 */
export function stageT1(factsOrEvents, options = {}) {
    let facts;
    if (Array.isArray(factsOrEvents)) {
        const looksLikeItems = factsOrEvents.some(item => item && typeof item === 'object'
            && (item.op || item.command) && !('type' in item));
        facts = looksLikeItems
            ? { items: factsOrEvents, pendingShells: [], errors: [], retired: [], openIssues: [], estimatedTokens: 0 }
            : extractSpanFacts(factsOrEvents, options);
    } else if (factsOrEvents && typeof factsOrEvents === 'object') {
        facts = factsOrEvents;
    } else {
        facts = extractSpanFacts([], options);
    }
    const files = reduceFileFacts(facts.items || facts);
    const sidecar = sidecarState(options);
    const notes = sidecar.text ? [sidecar.text] : sidecar.degraded ? fallbackNotes(facts) : [];
    const projectIds = unique(files.map(item => item.projectId).filter(Boolean));
    const activeProjectId = options.activeProjectId || facts.activeProjectId || projectIds.at(-1) || '';
    const pendingShells = Array.isArray(facts.pendingShells) ? facts.pendingShells : [];
    const sourceMessageIds = unique([
        ...(Array.isArray(facts.sourceMessageIds) ? facts.sourceMessageIds : []),
        ...files.flatMap(item => item.evidence.map(entry => entry.messageId)),
        ...pendingShells.map(item => item.messageId),
    ]);
    const stage = {
        version: 2,
        tier: 'T1',
        mode: options.mode || 'forge-todo',
        activeProjectId,
        projectClosed: facts.projectClosed === true || options.projectClosed === true,
        facts: {
            items: files,
            pendingShells,
            tools: unique(Array.isArray(facts.toolNames) ? facts.toolNames : []),
            urls: unique(Array.isArray(facts.urls) ? facts.urls : []),
            hashes: unique(Array.isArray(facts.hashes) ? facts.hashes : []),
            searchQueries: unique(Array.isArray(facts.searchQueries) ? facts.searchQueries : []),
            readRanges: Array.isArray(facts.readRanges) ? facts.readRanges : [],
            tests: Array.isArray(facts.tests) ? facts.tests : [],
            sourceMessageIds,
        },
        notes,
        retired: Array.isArray(facts.retired) ? facts.retired : [],
        openIssues: openIssueTexts(facts),
        supersededOpenIssues: unique([
            ...(Array.isArray(facts.supersededOpenIssues) ? facts.supersededOpenIssues : []),
            ...(Array.isArray(options.supersededOpenIssues) ? options.supersededOpenIssues : []),
        ]),
        sidecar,
        sourceStats: {
            beforeTokens: Number.isFinite(options.beforeTokens) ? options.beforeTokens : (facts.estimatedTokens || 0),
            afterTokens: Number.isFinite(options.afterTokens) ? options.afterTokens : 0,
            savedTokens: 0,
        },
        createdAt: Number.isFinite(options.now) ? options.now : 0,
    };
    stage.sourceStats.savedTokens = Math.max(0, stage.sourceStats.beforeTokens - stage.sourceStats.afterTokens);
    return stage;
}

/**
 * Attach a model-authored sidecar note to an already-built stage without
 * re-reducing its file ledger.
 */
export function attachStageSidecar(stage, options = {}) {
    if (!stage || typeof stage !== 'object') return stage;
    const sidecar = sidecarState(options);
    const notes = sidecar.text
        ? [sidecar.text]
        : sidecar.degraded
            ? fallbackNotes(stage.facts || {})
            : (Array.isArray(stage.notes) ? [...stage.notes] : []);
    const next = {
        ...stage,
        notes,
        sidecar,
    };
    if (Number.isFinite(options.afterTokens)) {
        const before = Number(stage.sourceStats?.beforeTokens) || 0;
        next.sourceStats = {
            ...(stage.sourceStats || {}),
            beforeTokens: before,
            afterTokens: options.afterTokens,
            savedTokens: Math.max(0, before - options.afterTokens),
        };
    }
    return next;
}

function asStageList(value) {
    const list = Array.isArray(value) ? value : Array.isArray(value?.stages) ? value.stages : [];
    return list.map(item => item?.contextCompaction?.v2Stage || item?.v2Stage || item).filter(item => item && typeof item === 'object');
}

function stageToOperations(stage) {
    const items = Array.isArray(stage?.facts?.items) ? stage.facts.items : [];
    const operations = [];
    for (const item of items) {
        const common = {
            projectId: item.projectId, command: item.command || item.op || 'unknown',
            node: item.node, batchId: item.batchId, messageId: item.messageId,
            invocationKey: item.invocationKey, diff: item.diff || { added: 0, removed: 0 },
            confirmed: item.confirmed !== false, evidence: item.evidence,
        };
        if (item.state === 'net-zero' || item.netZero === true) {
            continue;
        } else if (item.state === 'removed' || item.present === false) {
            operations.push({ ...common, op: 'delete', path: item.path, createdInSpan: item.createdInSpan === true });
        } else if (item.movedFrom) {
            operations.push({ ...common, op: 'move', from: item.movedFrom, to: item.path, path: item.path, createdInSpan: item.createdInSpan === true });
        } else if (item.copiedFrom) {
            operations.push({ ...common, op: 'copy', from: item.copiedFrom, to: item.path, path: item.path, createdInSpan: true });
        } else if (item.createdInSpan) {
            operations.push({ ...common, op: 'create', path: item.path, createdInSpan: true });
        } else {
            operations.push({ ...common, op: 'edit', path: item.path, createdInSpan: false });
        }
    }
    return operations;
}

/**
 * Algebraically merge prior T1/T2 stages into one T2 stage. File facts are
 * re-reduced so create→delete collapses to net zero across the whole span.
 */
export function stageT2(stages, options = {}) {
    const list = asStageList(stages);
    const operations = list.flatMap(stageToOperations);
    const files = reduceFileFacts(operations, { keepNetZero: options.keepNetZero === true });
    const pendingShells = [];
    const urls = [];
    const hashes = [];
    const searchQueries = [];
    const readRanges = [];
    const tests = [];
    const tools = [];
    const sourceMessageIds = [];
    const notes = [];
    const retired = [];
    const openIssues = [];
    const superseded = [];
    for (const stage of list) {
        const facts = stage.facts || {};
        pendingShells.push(...(Array.isArray(facts.pendingShells) ? facts.pendingShells : []));
        urls.push(...(Array.isArray(facts.urls) ? facts.urls : []));
        hashes.push(...(Array.isArray(facts.hashes) ? facts.hashes : []));
        searchQueries.push(...(Array.isArray(facts.searchQueries) ? facts.searchQueries : []));
        readRanges.push(...(Array.isArray(facts.readRanges) ? facts.readRanges : []));
        tests.push(...(Array.isArray(facts.tests) ? facts.tests : []));
        tools.push(...(Array.isArray(facts.tools) ? facts.tools : []));
        sourceMessageIds.push(...(Array.isArray(facts.sourceMessageIds) ? facts.sourceMessageIds : []));
        notes.push(...(Array.isArray(stage.notes) ? stage.notes : []));
        retired.push(...(Array.isArray(stage.retired) ? stage.retired : []));
        openIssues.push(...(Array.isArray(stage.openIssues) ? stage.openIssues : []));
        superseded.push(...(Array.isArray(stage.supersededOpenIssues) ? stage.supersededOpenIssues : []));
    }
    const sidecar = sidecarState({ sidecarMaxChars: 1200, ...options });
    if (sidecar.text) notes.push(sidecar.text);
    superseded.push(...(Array.isArray(options.supersededOpenIssues) ? options.supersededOpenIssues : []));
    const supersededSet = new Set(unique(superseded));
    for (const text of supersededSet) {
        retired.push({ reason: 'superseded-open-issue', text });
    }
    for (const entry of retired) {
        if (entry && typeof entry.text === 'string') supersededSet.add(entry.text);
    }
    const finalOpenIssues = unique(openIssues).filter(text => !supersededSet.has(text));
    const finalNotes = unique(notes);
    const activeProjectId = [...list].reverse().map(stage => stage.activeProjectId || '').find(Boolean) || '';
    const sourceStats = {
        beforeTokens: list.reduce((total, stage) => total + (Number(stage.sourceStats?.beforeTokens) || Number(stage.facts?.estimatedTokens) || 0), 0),
        afterTokens: Number.isFinite(options.afterTokens) ? options.afterTokens : 0,
        savedTokens: 0,
    };
    const lastStage = list.at(-1) || null;
    const projectClosed = lastStage?.projectClosed === true && !activeProjectId;
    const stage = {
        version: 2,
        tier: 'T2',
        mode: options.mode || list.at(-1)?.mode || 'forge-todo',
        activeProjectId,
        projectClosed,
        facts: {
            items: files,
            pendingShells: uniqueObjects(pendingShells, item => `${item?.messageId}|${item?.invocationKey}|${item?.callId}`),
            tools: unique(tools),
            urls: unique(urls),
            hashes: unique(hashes),
            searchQueries: unique(searchQueries),
            readRanges: uniqueObjects(readRanges, item => `${item?.path}|${item?.start}|${item?.end}`),
            tests: uniqueObjects(tests, item => `${item?.invocationKey}|${item?.messageId}|${item?.status}`),
            sourceMessageIds: unique(sourceMessageIds),
        },
        notes: finalNotes,
        retired: uniqueObjects(retired, item => JSON.stringify(item)),
        openIssues: finalOpenIssues,
        supersededOpenIssues: [...supersededSet],
        sidecar,
        sourceStats,
        createdAt: Number.isFinite(options.now) ? options.now : 0,
    };
    stage.sourceStats.savedTokens = Math.max(0, stage.sourceStats.beforeTokens - stage.sourceStats.afterTokens);
    return stage;
}

function uniqueObjects(values, keyOf) {
    const seen = new Set();
    const result = [];
    for (const value of values) {
        if (!value || typeof value !== 'object') continue;
        const key = keyOf(value);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(value);
    }
    return result;
}

function coordinateText(item) {
    const items = [];
    if (item.node && item.batchId) items.push(safeInline(`${item.node}/${item.batchId}`));
    else if (item.node) items.push(safeInline(item.node));
    else if (item.batchId) items.push(safeInline(item.batchId));
    return items.join('');
}

function metadataText(item) {
    const parts = [];
    if (item.command) parts.push(safeInline(item.command));
    else if (item.op) parts.push(safeInline(item.op));
    const coordinate = coordinateText(item);
    if (coordinate) parts.push(coordinate);
    if (item.projectId) parts.push(safeInline(`@${item.projectId}`));
    return parts.length ? ` (${parts.join(' · ')})` : '';
}

function fileLine(item) {
    const state = item.state || (item.present === false ? 'removed' : 'landed');
    if (state === 'net-zero' || item.netZero) {
        return `- [净零·已抵消] ${safeInline(item.path)}${metadataText(item)}`;
    }
    if (state === 'removed') {
        return `- [已删除·勿重探] ${safeInline(item.path)}${metadataText(item)}`;
    }
    if (state === 'moved' || item.movedFrom) {
        return `- [已迁移·勿重探] ${safeInline(item.movedFrom || item.from)} → ${safeInline(item.path)}${metadataText(item)}`;
    }
    if (state === 'copied' || item.copiedFrom) {
        return `- [已复制·勿重探] ${safeInline(item.copiedFrom || item.from)} → ${safeInline(item.path)}${metadataText(item)}`;
    }
    return `- [已落盘·勿重探] ${safeInline(item.path)}${metadataText(item)}`;
}

/**
 * Render the deterministic terminal-state card consumed by T1/T2 checkpoints.
 * No clock, no random ids and no model text invented here.
 */
export function renderV2StageMarkdown(stageOrCheckpoint, options = {}) {
    const stage = stageOrCheckpoint?.contextCompaction?.v2Stage || stageOrCheckpoint?.v2Stage || stageOrCheckpoint;
    if (!stage || typeof stage !== 'object') return '';
    const facts = stage.facts || {};
    const files = Array.isArray(facts.items) ? facts.items : [];
    const lines = [`## Forge 工程压缩账本 · ${stage.tier || 'T1'}${stage.activeProjectId ? ` · @${stage.activeProjectId}` : ''}`];
    lines.push('以下为宿主确定性账本；`已落盘` 是历史回执终态，不代表当前磁盘可跳过一致性校验。');
    if (files.length) {
        lines.push('### 净文件状态');
        for (const item of files) lines.push(fileLine(item));
    }
    if (Array.isArray(facts.pendingShells) && facts.pendingShells.length) {
        lines.push('### 待续调用（无回执）');
        for (const item of facts.pendingShells) {
            const detail = [item.toolName, item.command, item.path || item.from || item.to].filter(Boolean).map(value => safeInline(value)).join(' · ');
            lines.push(`- [待续·未验证] ${detail}${item.messageId ? `（#${item.messageId}）` : ''}`);
        }
    }
    // URL observations stay in structured facts, not in the carryover ledger.
    if (Array.isArray(facts.searchQueries) && facts.searchQueries.length) {
        lines.push('### 已检索词（勿重复搜索）');
        for (const query of facts.searchQueries) lines.push(`- [已检索] ${query}`);
    }
    if (Array.isArray(facts.readRanges) && facts.readRanges.length) {
        lines.push('### 已读区间（勿重读）');
        for (const range of facts.readRanges) {
            const span = range.start ? `${range.start}${range.end ? `-${range.end}` : ''}` : '';
            lines.push(`- [已读·勿重读] ${safeInline(range.path)}${span ? `:${span}` : ''}${range.messageId ? `（#${range.messageId}）` : ''}`);
        }
    }
    if (Array.isArray(facts.tests) && facts.tests.length) {
        lines.push('### 测试账本');
        for (const test of facts.tests) {
            const label = test.status === 'passed' ? '[绿测通过·勿重跑]' : test.status === 'failed' ? '[红测·未核销]' : '[测试未知]';
            lines.push(`- ${label} ${safeInline(test.command || test.toolName || 'test')}${test.messageId ? `（#${test.messageId}）` : ''}`);
        }
    }
    if (Array.isArray(stage.retired) && stage.retired.length) {
        lines.push('### 已核销');
        for (const item of stage.retired) {
            const text = item.reason === 'green-test-cancels-red'
                ? `绿测已核销前序红错：${item.invocationKey || ''}`
                : item.text || item.reason || '';
            lines.push(`- [已核销] ${text}${item.resolvedByMessageId ? `（#${item.resolvedByMessageId}）` : ''}`);
        }
    }
    if (Array.isArray(stage.supersededOpenIssues) && stage.supersededOpenIssues.length) {
        lines.push('### 已退役未决项');
        for (const text of stage.supersededOpenIssues) lines.push(`- [已退役] ${text}`);
    }
    if (Array.isArray(stage.openIssues) && stage.openIssues.length) {
        lines.push('### 未决项');
        for (const text of stage.openIssues) lines.push(`- [未决] ${text}`);
    }
    if (Array.isArray(stage.notes) && stage.notes.length) {
        lines.push('### 取舍与余险');
        for (const note of stage.notes) lines.push(`- ${note}`);
    }
    if (lines.length === 2) lines.push('- [空账本] 本区间无确认的工程变更。');
    const markdown = lines.join('\n');
    return options.wrap === true ? `<context_checkpoint>\n${markdown}\n</context_checkpoint>` : markdown;
}

/** Estimate the rendered card size for NO_GAIN checks. */
export function estimateStageTokens(stage) {
    return estimateTokens(renderV2StageMarkdown(stage));
}
