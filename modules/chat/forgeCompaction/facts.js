/**
 * VCP Compaction v2 · facts.js
 *
 * Deterministic fact extraction from the virtual FC event stream. This module
 * owns coordinates, invocation identity, Todo recognition and green-test
 * cancellation of earlier red errors. It never calls a model.
 */

import { buildVirtualEventStream, estimateTokens, flattenMessageContent } from './virtualLog.js';

const TEST_COMMAND = /\b(?:node\s+--test|npm\s+(?:run\s+)?test|npx\s+(?:vitest|jest)|pnpm\s+test|yarn\s+test|pytest|go\s+test|cargo\s+test|mvn\s+test|gradle\s+test)\b/i;
const FAILURE_TEXT = /(?:^|\n)(?:[^\n]*(?:✗|✘|❌|AssertionError|tests?\s+failed|[1-9]\d*\s+fail(?:ed|ing)?\b)|\s*(?:not ok\b|FAIL(?:ED|URE)?\b)(?!\s+0\b))/i;
const SUCCESS_TEXT = /(?:^|\n)[^\n]*(?:\bpass(?:ed)?\b|#\s*pass\s+\d+|\d+\s+passing\b|\bgreen\b)/i;
const URL_PATTERN = /https?:\/\/[^\s<>"'`\\^|{}\])\u3000-\u303f\uff01-\uff5e]+/gu;
const HASH_PATTERN = /\b(?=[0-9a-f]{7,64}\b)[0-9a-f]*[a-f][0-9a-f]*\b/gi;
const FILE_COMMANDS = new Set(['createfile', 'editcode', 'removefile', 'movefile', 'movecode', 'copycode', 'rollback', 'writefile', 'appendfile', 'deletefile', 'renamefile']);
const TODO_COMMANDS = new Set(['createtask', 'createtodo', 'updatetodos', 'taskaction']);

function stableStringify(value, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    let result;
    if (Array.isArray(value)) {
        result = `[${value.map(item => stableStringify(item, seen)).join(',')}]`;
    } else {
        result = `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(',')}}`;
    }
    seen.delete(value);
    return result;
}

/**
 * 32-bit FNV-1a over UTF-16 code units. Non-cryptographic: change detection
 * only, never authentication, permission or proof of execution.
 */
export function fnv1aHash(value) {
    const text = typeof value === 'string' ? value : stableStringify(value);
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) {
        hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

function field(fields, ...names) {
    if (!fields || typeof fields !== 'object') return '';
    const wanted = names.map(name => name.toLowerCase());
    for (const name of wanted) {
        for (const [key, value] of Object.entries(fields)) {
            if (key.toLowerCase() !== name) continue;
            if (typeof value === 'string' && value.trim()) return value.trim();
            if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        }
    }
    return '';
}

function fieldValue(fields, ...names) {
    if (!fields || typeof fields !== 'object') return undefined;
    const wanted = names.map(name => name.toLowerCase());
    for (const name of wanted) {
        for (const [key, value] of Object.entries(fields)) {
            if (key.toLowerCase() === name && value !== undefined && value !== null && value !== '') return value;
        }
    }
    return undefined;
}

function asArray(value) {
    if (Array.isArray(value)) return value;
    if (value === undefined || value === null || value === '') return [];
    return [value];
}

function sequenceIds(value) {
    if (Array.isArray(value)) return value.map(item => String(item)).filter(Boolean);
    if (typeof value !== 'string' || !value.trim()) return [];
    const parts = value.replace(/^\s*\[|\]\s*$/g, '').split(/[\s,，、]+/).filter(Boolean);
    return parts.every(part => /^#?[1-9]\d*$/.test(part)) ? parts.map(part => part.replace(/^#/, '')) : [];
}

function invocationKeyOf(toolName, fields, fallback = '') {
    const command = field(fields, 'command', 'action', 'tool_name');
    const normalized = {
        tool: String(toolName || '').trim().toLowerCase(),
        command: command.toLowerCase(),
        projectId: field(fields, 'projectId', 'project'),
        path: field(fields, 'path', 'filePath', 'file'),
        from: field(fields, 'from', 'source', 'sourcePath'),
        to: field(fields, 'to', 'destination', 'target', 'destinationPath'),
        symbol: field(fields, 'symbol', 'qualifiedName'),
        powershell: field(fields, 'powershell', 'command'),
        script: field(fields, 'script', 'code'),
        query: field(fields, 'query', 'q', 'search', 'keyword', 'searchTerm'),
        fallback,
    };
    for (const key of Object.keys(normalized)) {
        if (!normalized[key]) delete normalized[key];
    }
    return `${fnv1aHash(stableStringify(normalized))}`;
}

function snippet(text, max = 240) {
    const value = typeof text === 'string' ? text.trim().replace(/\s+/gu, ' ') : '';
    return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function diffOf(body) {
    const match = /### Diff \(\+(\d+) -(\d+)\)/u.exec(body || '');
    return match ? { added: Number(match[1]), removed: Number(match[2]) } : { added: 0, removed: 0 };
}

function coordinatesOf(call, body) {
    const node = /节点 `([^`\r\n]+)`/u.exec(body || '')?.[1] || field(call?.fields, 'node', 'nodeId');
    const batch = /批次 `([^`\r\n]+)`/u.exec(body || '')?.[1] || field(call?.fields, 'batch', 'batchId');
    const projectId = field(call?.fields, 'projectId', 'project')
        || /工程 `([^`\r\n]+)`/u.exec(body || '')?.[1]
        || /projectId[：:]\s*`?([A-Za-z0-9_-]+)`?/u.exec(body || '')?.[1]
        || '';
    return { node, batch, projectId };
}

function parsePathList(value) {
    return asArray(value).flatMap(item => String(item).split(/[\n,，]/u)).map(item => item.trim()).filter(Boolean);
}

function requestPath(call) {
    return field(call?.fields, 'path', 'filePath', 'file');
}

function resultPath(body, fallback = '') {
    const write = /^## ✅ (?:已新建|已覆盖|已写入) · `([^`\r\n]+)`/mu.exec(body || '');
    if (write) return write[1];
    const move = /^## ✅ 已移动 · `([^`\r\n]+)` → `([^`\r\n]+)`/mu.exec(body || '');
    if (move) return move[2];
    return fallback;
}

function confirmedResult(result) {
    if (result?.summaryOnly === true) return false;
    const body = typeof result?.body === 'string' ? result.body : '';
    return Boolean(result?.ok) || /^## ✅/mu.test(body);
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

function fileItemsFromResult(call, result) {
    const command = String(call.command || '').toLowerCase();
    const body = result?.body || '';
    const isQueryCommit = command === 'query' && /\[Query 已原子提交\]/u.test(body);
    if (!FILE_COMMANDS.has(command) && !isQueryCommit) return [];
    const request = requestPath(call);
    const fromRequest = field(call.fields, 'from', 'source', 'sourcePath') || request;
    const toRequest = field(call.fields, 'to', 'destination', 'target', 'destinationPath');
    const coordinates = coordinatesOf(call, body);
    const projectId = coordinates.projectId || call.projectId || '';
    const diff = diffOf(body);
    const common = {
        callId: call.callId, invocationKey: call.invocationKey, command: call.command,
        projectId, node: coordinates.node, batchId: coordinates.batch,
        messageId: call.messageId, messageIndex: call.messageIndex, segmentIndex: call.segmentIndex,
        confirmed: confirmedResult(result), resultMessageId: result?.messageId || call.messageId,
    };
    const records = [];
    if (isQueryCommit && confirmedResult(result)) {
        const header = /\[Query 已原子提交\]\s*@([A-Za-z0-9_-]+)\s*·\s*(b\d+)/u.exec(body);
        const commitProject = header?.[1] || projectId;
        const commitBatch = header?.[2] || coordinates.batch;
        for (const match of body.matchAll(/^-\s+`?([^`\r\n·]+?)`?\s*·\s*(n\d+)\s*·\s*\+(\d+)\/-(\d+)/gmu)) {
            records.push({
                ...common,
                projectId: commitProject,
                batchId: commitBatch,
                node: match[2],
                op: 'edit',
                path: match[1].trim(),
                requestPath: match[1].trim(),
                diff: { added: Number(match[3]), removed: Number(match[4]) },
            });
        }
        if (records.length) return records;
    }
    if (/^## ✅ 批量编辑已写入/mu.test(body) && confirmedResult(result)) {
        const batchHeader = /批次坐标[：:]\s*`?@([A-Za-z0-9_-]+)\s*·\s*(b\d+)`?/u.exec(body);
        const batchProject = batchHeader?.[1] || projectId;
        const batchId = batchHeader?.[2] || coordinates.batch;
        for (const match of body.matchAll(/^-\s+`?([^`\r\n·]+?)`?\s*·\s*(n\d+)\s*·\s*\+(\d+)\/-(\d+)/gmu)) {
            records.push({
                ...common,
                projectId: batchProject,
                batchId,
                node: match[2],
                op: 'edit',
                path: match[1].trim(),
                requestPath: match[1].trim(),
                diff: { added: Number(match[3]), removed: Number(match[4]) },
            });
        }
        if (records.length) return records;
    }
    const write = /^## ✅ (已新建|已覆盖|已写入) · `([^`\r\n]+)`/mu.exec(body);
    if (write) {
        const op = write[1] === '已新建' ? 'create' : write[1] === '已覆盖' ? 'write' : 'edit';
        records.push({ ...common, op, path: write[2], requestPath: request, diff });
        return records;
    }
    const move = /^## ✅ 已移动 · `([^`\r\n]+)` → `([^`\r\n]+)`/mu.exec(body);
    if (move) {
        records.push({ ...common, op: 'move', from: move[1], to: move[2], path: move[2], requestPath: request, diff });
        return records;
    }
    if (/^## ✅ RemoveFile/mu.test(body)) {
        const line = /已移到系统回收站：([^\r\n]+)/u.exec(body)?.[1] || '';
        let paths = [...line.matchAll(/`([^`\r\n]+)`（节点/gu)].map(match => match[1]);
        if (!paths.length) paths = parsePathList(fieldValue(call.fields, 'paths', 'files')) || [];
        if (!paths.length) paths = parsePathList(request || fromRequest);
        for (const path of paths) records.push({ ...common, op: 'delete', path, requestPath: request, diff });
        return records;
    }
    if (/^## ✅ 已回退/mu.test(body)) {
        for (const match of body.matchAll(/^- `([^`\r\n]+)`：(恢复内容|重建文件|移到回收站)（节点/gu)) {
            records.push({
                ...common,
                op: match[2] === '恢复内容' ? 'edit' : match[2] === '重建文件' ? 'create' : 'delete',
                path: match[1], requestPath: request, diff,
            });
        }
        return records;
    }
    if (/^## ✅ 已(?:剪切|复制) ·/mu.test(body)) {
        // Code moves touch several files. The request is still the only safe
        // mapping; the receipt body is a diff summary rather than a path list.
        const path = toRequest || request;
        if (path) records.push({ ...common, op: command === 'copycode' ? 'copy' : 'edit', path, requestPath: request, diff });
        return records;
    }
    if (confirmedResult(result)) {
        if (command === 'movefile' && fromRequest && toRequest) {
            records.push({ ...common, op: 'move', from: fromRequest, to: toRequest, path: toRequest, requestPath: request, diff });
        } else if (command === 'removefile') {
            for (const path of parsePathList(request || fieldValue(call.fields, 'paths', 'files'))) {
                records.push({ ...common, op: 'delete', path, requestPath: request, diff });
            }
        } else if (command === 'createfile' && request) {
            records.push({ ...common, op: 'create', path: resultPath(body, request), requestPath: request, diff });
        } else if (request || toRequest) {
            records.push({ ...common, op: 'edit', path: toRequest || request, requestPath: request, diff });
        }
    }
    return records;
}

function todoRecord(call, result) {
    const command = String(call.command || '').toLowerCase();
    if (!TODO_COMMANDS.has(command) && !['updateTodos', 'taskAction', 'createProject'].includes(call.command)) return null;
    const fields = call.fields || {};
    const done = sequenceIds(fieldValue(fields, 'done'));
    const doing = sequenceIds(fieldValue(fields, 'doing'));
    const pending = sequenceIds(fieldValue(fields, 'pending'));
    const blocked = sequenceIds(fieldValue(fields, 'blocked'));
    const removed = sequenceIds(fieldValue(fields, 'remove', 'removed'));
    const body = result?.body || '';
    const bodyDone = [...body.matchAll(/(?:^|，)#([1-9]\d*)→done(?=，|$)/gu)].map(match => match[1]);
    const taskId = field(fields, 'taskId', 'id', 'task');
    const action = field(fields, 'action', 'command');
    const hasPayload = done.length || doing.length || pending.length || blocked.length || removed.length
        || bodyDone.length || taskId || /(?:^|\n)##\s*Todo/mu.test(body);
    return {
        kind: 'todo', command: call.command || '', projectId: call.projectId || coordinatesOf(call, body).projectId,
        done: [...new Set([...done, ...bodyDone])], doing, pending, blocked, removed,
        taskId, action, messageId: call.messageId, resultMessageId: result?.messageId || call.messageId,
        invocationKey: call.invocationKey, hasPayload,
    };
}

function createProjectHasTodo(call, result) {
    if (String(call.command || '').toLowerCase() !== 'createproject') return false;
    const raw = stableStringify(call.fields || {});
    if (/todo|待办|tasks?/i.test(raw)) return true;
    const body = result?.body || '';
    return /(?:^|\n)##\s*Todo/mu.test(body) || /(?:^|\n)\s*- \[[ xX]\]/mu.test(body);
}

function collectCorpus(events) {
    const parts = [];
    for (const event of events) {
        if (typeof event.text === 'string') parts.push(event.text);
        if (typeof event.body === 'string') parts.push(event.body);
        if (typeof event.raw === 'string') parts.push(event.raw);
        if (event.fields && typeof event.fields === 'object') parts.push(stableStringify(event.fields));
    }
    return parts.join('\n');
}

function uniqueStrings(values) {
    return [...new Set(values.filter(value => typeof value === 'string' && value))];
}

function collectUrls(corpus) {
    return uniqueStrings([...corpus.matchAll(URL_PATTERN)].map(match => match[0].replace(/[.,;:!?]+$/u, '')));
}

function collectHashes(corpus) {
    return uniqueStrings([...corpus.matchAll(HASH_PATTERN)].map(match => match[0].toLowerCase())
        .filter(value => value.length >= 7 && !/^[nb]\d+$/u.test(value)));
}

function collectSearchQueries(events) {
    const queries = [];
    for (const event of events) {
        const fields = event.fields;
        if (!fields) continue;
        for (const [key, value] of Object.entries(fields)) {
            if (/^(?:query|q|search|keyword|searchTerm)$/i.test(key) && typeof value === 'string' && value.trim()) {
                queries.push(value.trim());
            }
        }
        if (event.type === 'tool-result' && typeof event.body === 'string') {
            for (const match of event.body.matchAll(/(?:搜索词|查询词|query)[：:]\s*([^\r\n]+)/giu)) {
                if (match[1].trim()) queries.push(match[1].trim());
            }
        }
    }
    return uniqueStrings(queries);
}

function collectReadRanges(events) {
    const ranges = [];
    for (const event of events) {
        const path = field(event.fields, 'path', 'filePath', 'file');
        if (path) {
            const start = field(event.fields, 'lineStart', 'startLine', 'start', 'offset');
            const end = field(event.fields, 'lineEnd', 'endLine', 'end', 'limit');
            if (start || end) ranges.push({ path, start, end, messageId: event.messageId });
        }
        if (event.type === 'tool-result' && typeof event.body === 'string') {
            for (const match of event.body.matchAll(/^##\s+ReadCode\s+·\s+`?([^`\r\n:]+)`?:(\d+)(?:-(\d+))?/gmu)) {
                ranges.push({ path: match[1].trim(), start: match[2], end: match[3] || '', messageId: event.messageId });
            }
        }
    }
    const seen = new Set();
    return ranges.filter(item => {
        const key = `${item.path}|${item.start}|${item.end}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function testStatusOf(call, result) {
    const shellLike = /powershell|shell|terminal|exec|bash|cmd|run/i.test(call.toolName || '')
        || /bash/i.test(call.command || '')
        || Boolean(field(call.fields, 'powershell', 'script', 'cmd'));
    if (!shellLike) return null;
    const commandText = [
        field(call.fields, 'powershell', 'script', 'cmd', 'code'),
        call.command || '',
        result?.body || '',
    ].filter(Boolean).join('\n');
    const body = result?.body || '';
    const hasTruthReceipt = /真值(?:收据|门闸)\s*\[(?:PASS|FAIL|FAKE_GREEN)\]/u.test(body);
    if (!TEST_COMMAND.test(commandText) && !hasTruthReceipt) return null;
    if (result?.summaryOnly === true && !body.trim()) {
        return result?.state === 'failed' ? 'failed' : null;
    }
    if (
        result?.state === 'failed'
        || /真值(?:收据|门闸)\s*\[(?:FAIL|FAKE_GREEN)\]/u.test(body)
        || /\bFAKE_GREEN\b/i.test(body)
        || /\bexit(?:\s+code)?\s*[:=]?\s*[1-9]\d*\b|nativeExit=[1-9]\d*/i.test(body)
        || /ℹ\s+fail\s+[1-9]\d*/i.test(body)
    ) return 'failed';
    if (/真值收据\s*\[PASS\]/u.test(body)) return 'passed';
    if (FAILURE_TEXT.test(body)) return 'failed';
    if (
        result?.state === 'succeeded'
        || SUCCESS_TEXT.test(body)
        || /ℹ\s+pass\s+[1-9]\d*/i.test(body)
    ) return 'passed';
    return 'unknown';
}

function shellInvocationKey(call) {
    const fields = call.fields || {};
    const command = field(fields, 'powershell', 'script', 'cmd', 'code', 'command');
    // A shell/test invocation is identified by its command text, not by the
    // message that happened to carry it: a later green run must cancel the
    // earlier red error with the same key.
    return invocationKeyOf(call.toolName, { command }, command ? '' : `${call.messageId || ''}|${call.segmentIndex ?? ''}`);
}

/**
 * Extract deterministic facts from virtual events (or a raw history).
 *
 * The result is the `facts` payload for a v2 stage:
 * `items` are confirmed file observations, `calls`/`results` retain raw
 * observations, `pendingShells` are calls without a receipt, `tests` and
 * `errors` implement same-invocation green-test cancellation.
 */
export function extractSpanFacts(eventsOrHistory, options = {}) {
    const events = Array.isArray(eventsOrHistory) && eventsOrHistory.some(event => event && typeof event.type === 'string' && 'messageIndex' in event)
        ? eventsOrHistory
        : buildVirtualEventStream(Array.isArray(eventsOrHistory) ? eventsOrHistory : [], options);
    const calls = [];
    const results = [];
    const items = [];
    const pending = [];
    const todos = [];
    const tests = [];
    const errors = [];
    const retired = [];
    const projectOrder = [];
    const toolNames = [];
    const sourceMessageIds = [];
    const seenSources = new Set();
    const testByKey = new Map();

    const rememberProject = projectId => {
        if (!projectId) return;
        const index = projectOrder.indexOf(projectId);
        if (index !== -1) projectOrder.splice(index, 1);
        projectOrder.push(projectId);
    };

    for (const event of events) {
        if (typeof event.messageId === 'string' && event.messageId && !seenSources.has(event.messageId)) {
            seenSources.add(event.messageId);
            sourceMessageIds.push(event.messageId);
        }
        if (event.type === 'tool-call') {
            const fields = event.fields && typeof event.fields === 'object' ? event.fields : null;
            const normalized = {
                type: 'call',
                callId: event.callId || null,
                toolName: event.toolName || '',
                command: event.command || field(fields, 'command', 'action'),
                projectId: event.projectId || field(fields, 'projectId', 'project'),
                path: requestPath({ fields }),
                from: field(fields, 'from', 'source', 'sourcePath'),
                to: field(fields, 'to', 'destination', 'target', 'destinationPath'),
                symbol: field(fields, 'symbol', 'qualifiedName'),
                todo: field(fields, 'todo', 'taskId', 'id'),
                batchId: field(fields, 'batch', 'batchId'),
                node: field(fields, 'node', 'nodeId'),
                fields,
                messageId: event.messageId || null,
                messageIndex: event.messageIndex,
                segmentIndex: event.segmentIndex,
                turnIndex: event.turnIndex,
                external: event.external === true,
                legacy: event.legacy === true,
            };
            normalized.invocationKey = normalized.external
                ? invocationKeyOf(normalized.toolName, null, `${normalized.messageId || ''}|${normalized.segmentIndex ?? ''}`)
                : shellInvocationKey(normalized);
            calls.push(normalized);
            pending.push(normalized);
            if (normalized.toolName && !toolNames.includes(normalized.toolName)) toolNames.push(normalized.toolName);
            rememberProject(normalized.projectId);
            continue;
        }
        if (event.type !== 'tool-result') continue;
        const result = {
            type: 'result',
            callId: event.callId || null,
            toolName: event.toolName || '',
            status: event.status || '',
            ok: event.ok === true,
            state: event.state || 'unknown',
            body: typeof event.body === 'string' ? event.body : '',
            raw: typeof event.raw === 'string' ? event.raw : '',
            messageId: event.messageId || null,
            messageIndex: event.messageIndex,
            segmentIndex: event.segmentIndex,
            turnIndex: event.turnIndex,
            legacy: event.legacy === true,
            summaryOnly: event.summaryOnly === true,
            source: event.source || '',
        };
        let callIndex = result.callId
            ? pending.findIndex(call => call.callId && call.callId === result.callId)
            : -1;
        if (callIndex === -1 && result.toolName) {
            const wanted = result.toolName.toLowerCase();
            const allCandidates = pending.map((call, index) => ({ call, index }))
                .filter(({ call }) => call.toolName && call.toolName.toLowerCase() === wanted);
            const sameTurn = Number.isSafeInteger(result.turnIndex)
                ? allCandidates.filter(({ call }) => call.messageIndex === result.messageIndex && call.turnIndex === result.turnIndex)
                : [];
            const candidates = sameTurn.length > 0 ? sameTurn : allCandidates;
            if (candidates.length === 1) {
                callIndex = candidates[0].index;
            } else if (candidates.length > 1) {
                const hints = resultHints(result);
                if (hints.projectId) {
                    const exact = candidates.find(({ call }) => call.projectId === hints.projectId
                        && (!hints.path || call.path === hints.path));
                    if (exact) callIndex = exact.index;
                    else {
                        const byProject = candidates.filter(({ call }) => call.projectId === hints.projectId);
                        if (byProject.length === 1) callIndex = byProject[0].index;
                    }
                }
                if (callIndex === -1 && hints.path) {
                    const exact = candidates.find(({ call }) => call.path === hints.path
                        || call.to === hints.path || call.from === hints.path);
                    if (exact) callIndex = exact.index;
                }
            }
        }
        if (callIndex === -1 && pending.length === 1) callIndex = 0;
        const call = callIndex === -1 ? null : pending.splice(callIndex, 1)[0];
        result.call = call;
        results.push(result);
        if (result.toolName && !toolNames.includes(result.toolName)) toolNames.push(result.toolName);
        if (call) {
            const coordinates = coordinatesOf(call, result.body);
            if (coordinates.projectId) rememberProject(coordinates.projectId);
            const record = result.summaryOnly
                ? null
                : todoRecord({ ...call, projectId: coordinates.projectId || call.projectId }, result);
            if (record) todos.push(record);
            if (!result.summaryOnly && (call.command || coordinates.projectId)) {
                const observations = fileItemsFromResult(call, result);
                items.push(...observations);
            }
            const status = result.summaryOnly ? null : testStatusOf(call, result);
            if (status) {
                const rawTestCmd = field(call.fields, 'powershell', 'script', 'cmd', 'code', 'command') || call.command || '';
                const test = {
                    kind: 'test', invocationKey: call.invocationKey, status,
                    command: snippet(rawTestCmd, 120),
                    toolName: call.toolName,
                    messageId: call.messageId, resultMessageId: result.messageId,
                    summary: snippet(result.body || result.status, 400),
                };
                tests.push(test);
                const prior = testByKey.get(test.invocationKey) || [];
                if (status === 'failed') {
                    const error = {
                        kind: 'error', invocationKey: test.invocationKey, reason: test.summary,
                        messageId: call.messageId, resultMessageId: result.messageId,
                        command: test.command, resolved: false, resolvedByMessageId: null,
                    };
                    errors.push(error);
                    prior.push(error);
                } else if (status === 'passed') {
                    for (const error of prior) {
                        if (error.resolved) continue;
                        error.resolved = true;
                        error.resolvedByMessageId = result.messageId || call.messageId || null;
                        retired.push({
                            invocationKey: error.invocationKey,
                            reason: 'green-test-cancels-red',
                            messageId: error.messageId,
                            resolvedByMessageId: error.resolvedByMessageId,
                        });
                    }
                }
                testByKey.set(test.invocationKey, prior);
            }
            if (result.state === 'failed' && !status) {
                errors.push({
                    kind: 'error', invocationKey: call.invocationKey,
                    reason: snippet(result.body || result.status, 400),
                    messageId: call.messageId, resultMessageId: result.messageId,
                    command: call.command || call.toolName, resolved: false, resolvedByMessageId: null,
                });
            }
        }
    }

    const pendingShells = pending.map(call => ({
        kind: 'pending-shell', callId: call.callId, invocationKey: call.invocationKey,
        toolName: call.toolName, command: call.command, projectId: call.projectId,
        path: call.path, from: call.from, to: call.to, symbol: call.symbol, todo: call.todo,
        messageId: call.messageId, messageIndex: call.messageIndex, segmentIndex: call.segmentIndex,
        reason: 'no-result',
    }));

    const corpus = collectCorpus(events);
    const hasForgeTodo = calls.some(call => {
        const command = String(call.command || '').toLowerCase();
        return command === 'updatetodos' || command === 'taskaction'
            || (command === 'createproject' && createProjectHasTodo(call, null));
    }) || todos.some(todo => todo.hasPayload);
    const lastSubmitIndex = calls.reduce((last, call, idx) => (
        /^(?:submitreport|closeproject|archiveproject)$/i.test(String(call.command || '')) ? idx : last
    ), -1);
    const hasPostCloseTodo = lastSubmitIndex >= 0 && calls.slice(lastSubmitIndex + 1).some(call => {
        const command = String(call.command || '').toLowerCase();
        return command === 'updatetodos' || command === 'taskaction'
            || (command === 'createproject' && createProjectHasTodo(call, null));
    });
    const projectClosed = lastSubmitIndex >= 0 && !hasPostCloseTodo;
    const rawActiveProjectId = [...projectOrder].reverse().find(Boolean) || '';
    const activeProjectId = projectClosed ? '' : rawActiveProjectId;
    const unresolvedErrors = errors.filter(error => !error.resolved);
    const retiredTextSet = new Set([
        ...retired.map(entry => (typeof entry === 'string' ? entry : entry?.text || '')),
        ...errors.filter(error => error.resolved).map(error => error.reason || ''),
        ...(Array.isArray(options.supersededOpenIssues) ? options.supersededOpenIssues : []).map(item => String(item || '')),
        ...(Array.isArray(options.inheritedStage?.supersededOpenIssues) ? options.inheritedStage.supersededOpenIssues : []).map(item => String(item || '')),
    ].filter(Boolean));
    const inheritedOpenIssues = (Array.isArray(options.openIssues) ? options.openIssues : [])
        .map(item => (typeof item === 'string' ? item : String(item?.text || '')))
        .filter(text => text && !retiredTextSet.has(text))
        .map(text => ({ kind: 'issue', text }));
    const openIssues = [
        ...unresolvedErrors.map(error => ({ kind: 'error', text: error.reason, messageId: error.messageId, invocationKey: error.invocationKey })),
        ...pendingShells.map(shell => ({
            kind: 'pending-shell',
            text: `${shell.toolName || 'tool'} ${shell.command || ''} ${shell.path || shell.from || ''}`.trim(),
            messageId: shell.messageId, invocationKey: shell.invocationKey,
        })),
        ...inheritedOpenIssues,
    ];
    const inheritedClosed = options.inheritedStage?.projectClosed === true
        || options.inheritedStage?.v2Stage?.projectClosed === true
        || options.inheritedStage?.facts?.projectClosed === true;
    const inheritedActive = !inheritedClosed && !projectClosed && Boolean(options.inheritedStage?.activeProjectId
        || options.inheritedStage?.v2Stage?.activeProjectId
        || options.inheritedStage?.facts?.activeProjectId);
    return {
        version: 2,
        items,
        calls,
        results,
        pendingShells,
        todos,
        tests,
        errors,
        retired,
        openIssues,
        projectIds: projectOrder,
        activeProjectId,
        projectClosed,
        hasForgeTodo: hasForgeTodo || inheritedActive,
        toolNames,
        urls: collectUrls(corpus),
        hashes: collectHashes(corpus),
        searchQueries: collectSearchQueries(events),
        readRanges: collectReadRanges(events),
        sourceMessageIds,
        estimatedTokens: estimateTokens(corpus),
    };
}

/**
 * The single mode split: a confirmed ProjectForge Todo activity in this span,
 * or an inherited non-closed `v2Stage.activeProjectId`, means `forge-todo`. Everything
 * else is `general-llm`; no crawler/search plugin allow-list exists here.
 */
export function hasActiveVForgeTodo(eventsOrFacts, inheritedStage = null) {
    const inheritedClosed = inheritedStage?.projectClosed === true
        || inheritedStage?.v2Stage?.projectClosed === true
        || inheritedStage?.facts?.projectClosed === true;
    const inherited = !inheritedClosed && Boolean(inheritedStage?.activeProjectId
        || inheritedStage?.v2Stage?.activeProjectId
        || inheritedStage?.facts?.activeProjectId);
    if (inherited) return true;
    if (!Array.isArray(eventsOrFacts)) {
        const facts = eventsOrFacts;
        if (!facts || typeof facts !== 'object') return false;
        if (facts.hasForgeTodo === true) return true;
        if (Array.isArray(facts.todos) && facts.todos.some(todo => todo?.hasPayload !== false && (todo?.command || todo?.taskId))) return true;
        if (Array.isArray(facts.calls)) {
            return facts.calls.some(call => {
                const command = String(call?.command || '').toLowerCase();
                return command === 'updatetodos' || command === 'taskaction'
                    || (command === 'createproject' && createProjectHasTodo(call, null));
            });
        }
        return false;
    }
    const hasCallShape = eventsOrFacts.some(event => event && typeof event.type === 'string');
    const events = hasCallShape ? eventsOrFacts : buildVirtualEventStream(eventsOrFacts);
    return events.some(event => {
        if (event.type === 'checkpoint' && event.v2Stage?.activeProjectId) return true;
        if (event.type !== 'tool-call') return false;
        const command = String(event.command || field(event.fields, 'command', 'action')).toLowerCase();
        if (command === 'updatetodos' || command === 'taskaction') return true;
        return command === 'createproject' && createProjectHasTodo({ fields: event.fields, command }, null);
    });
}

/** Exposed for tests and stage ledger code. */
export function invocationKeyFor(toolName, fields) {
    return invocationKeyOf(toolName, fields || {});
}

/** Pure helper: flatten a message exactly like the virtual log does. */
export function messageText(message) {
    return flattenMessageContent(message?.content);
}
