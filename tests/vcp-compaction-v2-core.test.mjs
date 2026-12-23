import test from 'node:test';
import assert from 'node:assert/strict';

import { createV2CheckpointMessage } from '../modules/chat/contextCompactionPrompts.js';
import { expandHostedHistoryMessage } from '../modules/chat/hostedToolHistory.js';
import {
    MIN_T1_BELLY_TOKENS,
    MIN_FLOWLOCK_COMPACT_TOKENS,
    RECENT_TAIL_MIN_TURNS,
    RECENT_TAIL_MAX_TOKENS,
    FLOWLOCK_FALLBACK_TAIL_ROUNDS,
    NoGainMemory,
    RouteBreaker,
    RouteBreakerError,
    resolveCompactionBudget,
} from '../modules/chat/forgeCompaction/index.js';
import * as core from '../modules/chat/forgeCompaction/index.js';

const native = (id, args, name = 'vcptools') => ({
    id, type: 'function', function: { name, arguments: JSON.stringify(args) },
});
const forge = (id, projectId, command, extra = {}) => native(id, {
    tool_name: 'ProjectForge', command, projectId, ...extra,
});
const power = (id, powershell) => native(id, {
    tool_name: 'PowerShellExecutor', command: 'ExecutePowerShell', powershell,
});
const result = (tool, body, status = '✅ SUCCESS') => [
    '[[VCP调用结果信息汇总:',
    `- 工具名称: ${tool}`,
    `- 执行状态: ${status}`,
    `- 返回内容: ${body}`,
    'VCP调用结果结束]]',
].join('\n');
const batch = (id, text) => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${text}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const wrapped = (id, text) => `\n<<<[ROLE_DIVIDE_USER]>>>\n${batch(id, text)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const bubble = (id, segments) => ({
    id, role: 'assistant', content: segments.map(segment => segment?.content ?? '').join(''), assistantSegments: segments,
});
const editBody = (path, projectId, extra = '') => [
    `## ✅ 已写入 · \`${path}\``,
    `- 节点 \`n1\` · 批次 \`b8\` · 工程 \`${projectId}\``,
    '### Diff (+3 -1)',
    extra,
].filter(Boolean).join('\n');
const todoBody = projectId => [
    `## Todo 已更新 · demo（\`${projectId}\`）`,
    '- 变更：#1→done',
    '## Todo',
    '- [x] #1 实现',
].join('\n');

function makeTurnBubble(id, turns) {
    const segments = [{ content: 'lead\n' }];
    for (let index = 0; index < turns; index++) {
        segments.push({
            tool_calls: [native(`tc-${index}`, {
                tool_name: 'ProjectForge', command: 'ReadCode', projectId: 'p1', path: `f${index}.js`,
            })],
        });
        const body = `## ReadCode · f${index}.js:${index + 1}-${index + 2}\n`
            + (index === 0 ? 'early-needle\n' : index === 2 ? 'late-needle\n' : '');
        segments.push({ receipt: true, content: wrapped(String(index + 1), result('ProjectForge', body)) });
    }
    segments.push({ content: 'tail\n' });
    return bubble(id, segments);
}

function makeCheckpoint(id, spans, anchorMessageId, extra = {}) {
    return {
        id,
        role: 'user',
        timestamp: 1,
        content: '<context_checkpoint>summary</context_checkpoint>',
        contextCompaction: {
            kind: 'vchat-context-checkpoint',
            version: 2,
            tier: 'T1',
            mode: 'forge-todo',
            trigger: 'manual',
            checkpoint: 'summary',
            diaries: [],
            shadowedSpans: spans,
            anchorMessageId,
            v2Stage: {
                version: 2, tier: 'T1', mode: 'forge-todo', activeProjectId: 'p1',
                facts: { items: [], pendingShells: [] }, notes: [], retired: [], openIssues: [],
                supersededOpenIssues: [], sourceStats: { beforeTokens: 100, afterTokens: 10, savedTokens: 90 },
            },
            sourceStats: { beforeTokens: 100, afterTokens: 10, savedTokens: 90, sourceMessageIds: [] },
            warnings: [],
            createdAt: 1,
            ...extra,
        },
    };
}

test('public contract exports every frozen API and constant', () => {
    const expected = {
        estimateTokens: 'function', estimateMessageWeight: 'function', parseToolResultBlocks: 'function',
        stripInlineFlowlockNextPrompt: 'function', detectFlowlockCompactSignal: 'function',
        buildVirtualEventStream: 'function', detectGenesisPinMessageId: 'function', hasHostedFcActivity: 'function',
        fnv1aHash: 'function', extractSpanFacts: 'function', hasActiveVForgeTodo: 'function',
        reduceFileFacts: 'function', stageT1: 'function', stageT2: 'function', renderV2StageMarkdown: 'function',
        NoGainMemory: 'function', RouteBreaker: 'function', evaluateGain: 'function', resolveCompactionBudget: 'function',
        buildForgeSidecarMessages: 'function', buildForgeT2Messages: 'function', buildGeneralPhaseCompactionMessages: 'function',
        listArchivedSpans: 'function', readArchivedSpan: 'function', searchArchivedSpans: 'function',
        projectVersion2History: 'function', planV2Compaction: 'function',
    };
    for (const [name, type] of Object.entries(expected)) assert.equal(typeof core[name], type, name);
    assert.equal(MIN_T1_BELLY_TOKENS, 3000);
    assert.equal(MIN_FLOWLOCK_COMPACT_TOKENS, 4000);
    assert.equal(RECENT_TAIL_MIN_TURNS, 4);
    assert.equal(RECENT_TAIL_MAX_TOKENS, 40000);
    assert.equal(FLOWLOCK_FALLBACK_TAIL_ROUNDS, 2);
});

test('token estimates account for hosted segments exactly once', () => {
    assert.equal(core.estimateTokens('123456'), 2);
    assert.equal(core.estimateTokens(''), 0);
    assert.equal(core.estimateTokens(null), 0);
    const plain = { role: 'assistant', content: 'abc' };
    const hosted = bubble('h', [{ content: 'abc' }, { tool_calls: [native('1', { x: 1 })] }]);
    assert.ok(core.estimateMessageWeight(hosted) > core.estimateMessageWeight(plain));
    assert.equal(core.estimateMessageWeight({ role: 'user', content: 'abc' }), 1);
});

test('parseToolResultBlocks is nested/depth aware and ignores fenced examples', () => {
    const first = result('Demo', 'ok');
    const fenced = `\`\`\`\n${result('Fake', 'not real')}\n\`\`\``;
    const failed = result('Other', 'boom', '❌ ERROR');
    const blocks = core.parseToolResultBlocks(`before\n${first}\n${fenced}\n${failed}`);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].toolName, 'Demo');
    assert.equal(blocks[0].state, 'succeeded');
    assert.equal(blocks[1].toolName, 'Other');
    assert.equal(blocks[1].state, 'failed');
    assert.equal(blocks[1].ok, false);
});

test('stripInlineFlowlockNextPrompt removes top-level shells but preserves code and receipts', () => {
    assert.equal(core.stripInlineFlowlockNextPrompt(
        'A[[Flowlock::NextPrompt::compact]]secret[[/Flowlock::NextPrompt]]B'), 'AB');
    const fenced = '```\n[[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]]\n```';
    assert.equal(core.stripInlineFlowlockNextPrompt(fenced), fenced);
    const receipt = result('Demo', 'body [[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]] end');
    assert.equal(core.stripInlineFlowlockNextPrompt(receipt), receipt);
});

test('detectFlowlockCompactSignal follows last-effective-block and terminal precedence', () => {
    assert.equal(core.detectFlowlockCompactSignal('[[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]]'), true);
    assert.equal(core.detectFlowlockCompactSignal('[[Flowlock::NextPrompt]]x[[/Flowlock::NextPrompt]]'), false);
    assert.equal(core.detectFlowlockCompactSignal(
        '[[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]] [[Flowlock::NextPrompt]]y[[/Flowlock::NextPrompt]]'), false);
    assert.equal(core.detectFlowlockCompactSignal(
        '[[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]]\n[[Flowlock::Complete]]'), false);
    assert.equal(core.detectFlowlockCompactSignal(
        '[ERROR] upstream [[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]]'), false);
    assert.equal(core.detectFlowlockCompactSignal({ compactRequested: true }), true);
    assert.equal(core.detectFlowlockCompactSignal({ compactRequested: true, terminalType: 'complete' }), false);
    assert.equal(core.detectFlowlockCompactSignal('```\n[[Flowlock::NextPrompt::compact]]x[[/Flowlock::NextPrompt]]\n```'), false);
});

test('virtual event stream pairs concurrent same-tool receipts by self-reported coordinates', () => {
    const input = bubble('a', [
        { tool_calls: [forge('1', 'first', 'EditCode', { path: 'src/a.js' }), forge('2', 'second', 'EditCode', { path: 'src/b.js' })] },
        { receipt: true, content: wrapped('1', result('ProjectForge', editBody('src/b.js', 'second'))) },
    ]);
    const events = core.buildVirtualEventStream([input]);
    const calls = events.filter(event => event.type === 'tool-call');
    const results = events.filter(event => event.type === 'tool-result');
    assert.equal(calls.length, 2);
    assert.equal(results.length, 1);
    assert.equal(results[0].callId, '2');
    assert.equal(results[0].toolName, 'ProjectForge');
});

test('hosted FC detection is strict and Genesis Pin skips checkpoints/system messages', () => {
    const hosted = bubble('h', [{ tool_calls: [forge('1', 'p', 'EditCode', { path: 'a.js' })] }]);
    const legacy = { id: 'l', role: 'assistant', content: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」ProjectForge「末」\n<<<[END_TOOL_REQUEST]>>>' };
    assert.equal(core.hasHostedFcActivity([hosted]), true);
    assert.equal(core.hasHostedFcActivity([legacy]), false);
    const checkpoint = makeCheckpoint('cp', [], 'g');
    const genesis = { id: 'g', role: 'user', content: 'genesis' };
    assert.equal(core.detectGenesisPinMessageId([{ id: 's', role: 'system', content: 's' }, checkpoint, genesis]), 'g');
});

test('extractSpanFacts keeps concurrent batch coordinates, pending shells, URLs and hashes', () => {
    const body = editBody('src/b.js', 'second', [
        'https://example.com/a?x=1',
        '0123456789abcdef0123456789abcdef01234567',
    ].join('\n'));
    const input = bubble('a', [
        { tool_calls: [forge('1', 'first', 'EditCode', { path: 'src/a.js' }), forge('2', 'second', 'EditCode', { path: 'src/b.js' })] },
        { receipt: true, content: wrapped('1', result('ProjectForge', body)) },
    ]);
    const facts = core.extractSpanFacts([input]);
    assert.equal(facts.items.length, 1);
    assert.equal(facts.items[0].path, 'src/b.js');
    assert.equal(facts.items[0].projectId, 'second');
    assert.equal(facts.items[0].node, 'n1');
    assert.equal(facts.items[0].batchId, 'b8');
    assert.equal(facts.items[0].op, 'edit');
    assert.equal(facts.items[0].diff.added, 3);
    assert.equal(facts.pendingShells.length, 1);
    assert.equal(facts.pendingShells[0].callId, '1');
    assert.equal(facts.activeProjectId, 'second');
    assert.ok(facts.urls.includes('https://example.com/a?x=1'));
    assert.ok(facts.hashes.includes('0123456789abcdef0123456789abcdef01234567'));
});

test('green test with the same invocationKey cancels an earlier red error', () => {
    const red = bubble('red', [
        { tool_calls: [power('r1', 'node --test tests/x.test.mjs')] },
        { receipt: true, content: wrapped('1', result('PowerShellExecutor', '1 failing\nAssertionError: boom', '❌ ERROR')) },
    ]);
    const green = bubble('green', [
        { tool_calls: [power('r2', 'node --test tests/x.test.mjs')] },
        { receipt: true, content: wrapped('2', result('PowerShellExecutor', '# tests 3\n# pass 3\nok')) },
    ]);
    const facts = core.extractSpanFacts([red, green]);
    assert.equal(facts.tests.length, 2);
    assert.equal(facts.tests[0].status, 'failed');
    assert.equal(facts.tests[1].status, 'passed');
    assert.equal(facts.errors.length, 1);
    assert.equal(facts.errors[0].resolved, true);
    assert.equal(facts.retired[0].reason, 'green-test-cancels-red');
});

test('hasActiveVForgeTodo strictly distinguishes Forge Todo from general chat', () => {
    const todo = bubble('todo', [{ tool_calls: [forge('1', 'p1', 'UpdateTodos', { done: '#1' })] }]);
    const todoFacts = core.extractSpanFacts([todo]);
    assert.equal(core.hasActiveVForgeTodo(todoFacts), true);
    assert.equal(core.hasActiveVForgeTodo([], { activeProjectId: 'p1' }), true);
    const createNoTodo = bubble('create', [{ tool_calls: [forge('2', 'p2', 'CreateProject', { name: 'demo' })] }]);
    assert.equal(core.hasActiveVForgeTodo(core.extractSpanFacts([createNoTodo])), false);
    const createWithTodo = bubble('create2', [{
        tool_calls: [forge('3', 'p2', 'CreateProject', { name: 'demo', todos: ['实现 A'] })],
    }]);
    assert.equal(core.hasActiveVForgeTodo(core.extractSpanFacts([createWithTodo])), true);
    assert.equal(core.hasActiveVForgeTodo([{ id: 'u', role: 'user', content: 'hello' }]), false);
});

test('reduceFileFacts folds create+delete to net zero and consecutive moves to one entry', () => {
    const base = { projectId: 'p1', confirmed: true, messageId: 'm1' };
    const netZero = core.reduceFileFacts([
        { ...base, op: 'create', command: 'CreateFile', path: 'a.js' },
        { ...base, op: 'delete', command: 'RemoveFile', path: 'a.js' },
    ]);
    assert.deepEqual(netZero, []);
    const withNetZero = core.reduceFileFacts([
        { ...base, op: 'create', command: 'CreateFile', path: 'a.js' },
        { ...base, op: 'delete', command: 'RemoveFile', path: 'a.js' },
    ], { keepNetZero: true });
    assert.equal(withNetZero.length, 1);
    assert.equal(withNetZero[0].state, 'net-zero');
    assert.equal(withNetZero[0].netZero, true);

    const moved = core.reduceFileFacts([
        { ...base, op: 'move', command: 'MoveFile', from: 'a.js', to: 'b.js' },
        { ...base, op: 'move', command: 'MoveFile', from: 'b.js', to: 'c.js' },
    ]);
    assert.equal(moved.length, 1);
    assert.equal(moved[0].path, 'c.js');
    assert.equal(moved[0].from, 'a.js');
    assert.equal(moved[0].state, 'moved');

    const landed = core.reduceFileFacts([
        { ...base, op: 'edit', command: 'EditCode', path: 'src/a.js', node: 'n1', batchId: 'b8' },
    ]);
    assert.equal(landed[0].state, 'landed');
    assert.equal(landed[0].command, 'EditCode');
});

test('stageT1 limits sidecar to 300 chars and degrades deterministically', () => {
    const facts = {
        items: [{ op: 'edit', command: 'EditCode', path: 'src/a.js', projectId: 'p1', node: 'n1', batchId: 'b8', messageId: 'm1', confirmed: true }],
        pendingShells: [], errors: [], retired: [], openIssues: [], estimatedTokens: 100,
    };
    const stage = core.stageT1(facts, { sidecar: 'x'.repeat(400), now: 5 });
    assert.equal(stage.tier, 'T1');
    assert.equal(Array.from(stage.notes[0]).length, 300);
    assert.ok(stage.notes[0].endsWith('…'));
    const degraded = core.stageT1(facts, { degraded: true, sidecarError: 'timeout', now: 5 });
    assert.equal(degraded.sidecar.degraded, true);
    assert.ok(degraded.notes.length > 0);
});

test('stageT2 algebraically merges create+delete and retires superseded issues', () => {
    const t1a = core.stageT1({
        items: [{ op: 'create', command: 'CreateFile', path: 'a.js', projectId: 'p1', messageId: 'm1', confirmed: true }],
        pendingShells: [], errors: [], retired: [], openIssues: ['issue A'], estimatedTokens: 100,
    }, { now: 1 });
    const t1b = core.stageT1({
        items: [{ op: 'delete', command: 'RemoveFile', path: 'a.js', projectId: 'p1', messageId: 'm2', confirmed: true }],
        pendingShells: [], errors: [], retired: [], openIssues: ['issue B'], supersededOpenIssues: ['issue A'], estimatedTokens: 120,
    }, { now: 2 });
    const t2 = core.stageT2([t1a, t1b], { now: 3 });
    assert.equal(t2.tier, 'T2');
    assert.deepEqual(t2.facts.items, []);
    assert.deepEqual(t2.openIssues, ['issue B']);
    assert.ok(t2.supersededOpenIssues.includes('issue A'));
});

test('renderV2StageMarkdown writes deterministic landed terminal state', () => {
    const stage = core.stageT1({
        items: [{ op: 'edit', command: 'EditCode', path: 'src/a.js', projectId: 'p1', node: 'n1', batchId: 'b8', messageId: 'm1', confirmed: true }],
        pendingShells: [], errors: [], retired: [], openIssues: [], estimatedTokens: 100,
    }, { now: 1 });
    const markdown = core.renderV2StageMarkdown(stage);
    assert.ok(markdown.includes('- [已落盘·勿重探] `src/a.js` (`EditCode` · `n1/b8` · `@p1`)'));
});

test('V2 carryover omits visit logs without erasing evidence or weakening file and hash audits', () => {
    const assetUrl = 'http://localhost:6005/pw=fixture/images/sticker.webp';
    const evidenceUrl = 'https://example.com/spec';
    const t1 = core.stageT1({
        urls: [assetUrl, evidenceUrl],
        items: [{ op: 'edit', command: 'EditCode', path: 'src/a.js', confirmed: true }],
        tests: [{ command: 'node --test suite', status: 'passed' }],
    });
    const t2 = core.stageT2([t1]);
    for (const stage of [t1, t2]) {
        assert.deepEqual(new Set(stage.facts.urls), new Set([assetUrl, evidenceUrl]));
        const markdown = core.renderV2StageMarkdown(stage);
        assert.doesNotMatch(markdown, /已抓取坐标|勿重爬|sticker\.webp|example\.com/);
        assert.match(markdown, /src\/a\.js/);
        assert.match(markdown, /node --test suite/);
    }
    const [, synthesis] = core.buildForgeT2Messages([t1]);
    assert.ok(!synthesis.content.includes(assetUrl));

    const [, general] = core.buildGeneralPhaseCompactionMessages([
        { id: 'proof', role: 'user', content: `参考规范：${evidenceUrl}` },
    ], { trigger: 'flowlock-compact', previousAuditMissing: [assetUrl, 'src/a.js'] });
    assert.ok(!general.content.includes(assetUrl));
    assert.ok(general.content.includes(`参考规范：${evidenceUrl}`));
    assert.ok(general.content.includes('本次必须逐字保留，或明确声明其已失效：src/a.js'));

    const { contextCompaction: checkpoint } = createV2CheckpointMessage({
        plan: { tier: 'T2', mode: 'forge-todo', stage: t2 },
        response: core.renderV2StageMarkdown(t2),
        auditMessages: [{ content: `${assetUrl}\n${evidenceUrl}\nsrc/missing.js @ deadbeef` }],
    });
    assert.deepEqual(checkpoint.fidelity.missing.url, []);
    assert.deepEqual(checkpoint.fidelity.missing.path, ['src/missing.js']);
    assert.deepEqual(checkpoint.fidelity.missing.hash, ['deadbeef']);
});

test('evaluateGain enforces both 15% and 2000-token NO_GAIN floors', () => {
    assert.equal(core.evaluateGain(100000, 50000).acceptable, true);
    assert.equal(core.evaluateGain(10000, 9000).reason, 'below-min-saved');
    assert.equal(core.evaluateGain(100000, 86000).reason, 'below-min-ratio');
    assert.equal(core.evaluateGain(0, 0).reason, 'empty-span');
    assert.throws(() => core.evaluateGain(-1, 0), TypeError);
});

test('NoGainMemory remembers rejected spans and never blocks accepted ones', () => {
    const memory = new NoGainMemory({ maxEntries: 2, ttlMs: 100, now: () => 10 });
    const rejected = memory.check({ checkpoint: 'a', end: 1 }, 10000, 9000);
    assert.equal(rejected.acceptable, false);
    assert.equal(memory.shouldSkip({ checkpoint: 'a', end: 1 }), true);
    const accepted = memory.check({ checkpoint: 'b', end: 2 }, 100000, 50000);
    assert.equal(accepted.acceptable, true);
    assert.equal(memory.shouldSkip({ checkpoint: 'b', end: 2 }), false);
    assert.equal(memory.size, 1);
});

test('RouteBreaker falls over, opens the failed route and retries after cooldown', async () => {
    let now = 0;
    let calls = [];
    const events = [];
    const breaker = new RouteBreaker({
        routes: ['primary', 'backup'], failureThreshold: 1, cooldownMs: 1000,
        now: () => now, onEvent: event => events.push(event),
    });
    const task = async route => {
        calls.push(route.id);
        if (route.id === 'primary') throw new Error('down');
        return 'backup-ok';
    };
    assert.equal(await breaker.run(task), 'backup-ok');
    assert.deepEqual(calls, ['primary', 'backup']);
    calls = [];
    assert.equal(await breaker.run(task), 'backup-ok');
    assert.deepEqual(calls, ['backup']);
    now = 1001;
    calls = [];
    assert.equal(await breaker.run(task), 'backup-ok');
    assert.deepEqual(calls, ['primary', 'backup']);
    assert.ok(events.some(event => event.type === 'open'));

    const failing = new RouteBreaker({ routes: ['only'], failureThreshold: 1, now: () => 0 });
    await assert.rejects(() => failing.run(async () => { throw new Error('always'); }), RouteBreakerError);
});

test('resolveCompactionBudget preserves pure-text 85% and caps hosted FC at 350K', () => {
    const pure = resolveCompactionBudget(1_000_000);
    assert.equal(pure.autoCompactTokens, 850000);
    assert.equal(pure.hostedFc, false);
    assert.equal(pure.keepRecentTurns, 4);
    const hosted = resolveCompactionBudget({ limit: 1_000_000, hasHostedFcActivity: true });
    assert.equal(hosted.autoCompactTokens, 350000);
    assert.equal(hosted.hostedFcCapTokens, 350000);
    const flowlock = resolveCompactionBudget({ limit: 1_000_000, hasHostedFcActivity: true, flowlock: true });
    assert.equal(flowlock.keepRecentTurns, 2);
    assert.throws(() => resolveCompactionBudget(0), TypeError);
});

test('prompt builders inject host ledgers and high-fidelity general constraints', () => {
    const forgeMessages = core.buildForgeSidecarMessages({
        items: [{ op: 'edit', command: 'EditCode', path: 'src/a.js', projectId: 'p1', node: 'n1', batchId: 'b8', confirmed: true }],
        pendingShells: [], errors: [], retired: [], openIssues: [], estimatedTokens: 100,
    }, { maxChars: 300 });
    assert.equal(forgeMessages.length, 2);
    assert.match(forgeMessages[1].content, /src\/a\.js/);
    assert.match(forgeMessages[1].content, /不超过 300/);

    const long = 'x'.repeat(5000);
    const general = core.buildGeneralPhaseCompactionMessages([
        { id: 'u1', role: 'user', content: 'hello' },
        { id: 'a1', role: 'assistant', content: long },
    ], { maxBlockChars: 1000 });
    assert.match(general[0].content, /403/);
    assert.match(general[0].content, /#msgId/);
    assert.doesNotMatch(general[0].content, /PowerShellExecutor|ProjectForge|ReadCode/);
    assert.match(general[1].content, /宿主截断/);
});

test('archiveReader lists, reads and searches whole and half-bubble originals', () => {
    const genesis = { id: 'g', role: 'user', content: 'genesis' };
    const whole = { id: 'a1', role: 'assistant', content: 'alpha whole' };
    const turns = makeTurnBubble('a2', 4);
    const checkpoint = makeCheckpoint('cp2', [
        { messageId: 'a1', wholeMessage: true },
        { messageId: 'a2', wholeMessage: false, startTurn: 0, endTurn: 1 },
    ], 'a1');
    const history = [genesis, whole, turns, checkpoint];
    const snapshot = JSON.stringify(history);
    const spans = core.listArchivedSpans(history);
    assert.equal(spans.length, 2);
    assert.ok(spans.every(span => span.available && span.chars > 0));
    const partial = core.readArchivedSpan(history, { checkpointId: 'cp2', messageId: 'a2' });
    assert.equal(partial.found, true);
    assert.equal(partial.wholeMessage, false);
    assert.equal(partial.splitMatched, true);
    assert.equal(partial.content, partial.shadowedContent + partial.retainedContent);
    assert.ok(partial.shadowedContent.includes('early-needle'));
    assert.ok(partial.retainedContent.includes('late-needle'));
    const wholeRead = core.readArchivedSpan(history, { checkpointId: 'cp2', messageId: 'a1' });
    assert.equal(wholeRead.shadowedContent, 'alpha whole');
    assert.equal(wholeRead.retainedContent, '');
    assert.equal(core.searchArchivedSpans(history, 'early-needle').length, 1);
    assert.equal(core.searchArchivedSpans(history, /early-needle/i, { caseSensitive: false }).length, 1);
    assert.equal(core.searchArchivedSpans(history, 'late-needle').length, 0);
    assert.equal(core.searchArchivedSpans(history, 'late-needle', { includeRetained: true }).length, 1);
    assert.equal(JSON.stringify(history), snapshot);
});

test('projectVersion2History half-bubble keeps only turns > endTurn and preserves expansion equality', () => {
    const genesis = { id: 'g', role: 'user', content: 'genesis' };
    const turns = makeTurnBubble('a2', 4);
    const checkpoint = makeCheckpoint('cp2', [
        { messageId: 'a2', wholeMessage: false, startTurn: 0, endTurn: 1 },
    ], 'a2');
    const history = [genesis, turns, checkpoint];
    const snapshot = JSON.stringify(history);
    const projected = core.projectVersion2History(history);
    assert.equal(projected.length, 3);
    assert.equal(projected[1].id, 'cp2');
    const sliced = projected[2];
    assert.equal(sliced.id, 'a2');
    assert.ok(sliced.assistantSegments.length < turns.assistantSegments.length);
    assert.equal(sliced.content, sliced.assistantSegments.map(segment => segment?.content ?? '').join(''));
    const expanded = expandHostedHistoryMessage(sliced);
    assert.ok(expanded.length > 1);
    assert.notEqual(expanded[0], sliced);
    assert.equal(JSON.stringify(history), snapshot);
});

test('projectVersion2History retires old v2 T1 checkpoints shadowed by a higher generation', () => {
    const genesis = { id: 'g', role: 'user', content: 'genesis' };
    const oldBubble = { id: 'a1', role: 'assistant', content: 'old belly' };
    const oldCheckpoint = makeCheckpoint('cp1', [{ messageId: 'a1', wholeMessage: true }], 'a1');
    const newCheckpoint = makeCheckpoint('cp2', [
        { messageId: 'a1', wholeMessage: true },
        { messageId: 'cp1', wholeMessage: true },
    ], 'a1', { tier: 'T2' });
    const projected = core.projectVersion2History([genesis, oldBubble, oldCheckpoint, newCheckpoint]);
    assert.deepEqual(projected.map(message => message.id), ['g', 'cp2']);
});

test('projectVersion2History leaves v1 checkpoints intact and strips consumed Flowlock shells', () => {
    const v1 = {
        id: 'v1', role: 'user', content: 'v1 body',
        contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: 'v1 body' },
    };
    const plain = { id: 'a', role: 'assistant', content: 'hello [[Flowlock::NextPrompt::compact]]next[[/Flowlock::NextPrompt]] end' };
    const projected = core.projectVersion2History([v1, plain]);
    assert.equal(projected[0], v1);
    assert.equal(projected[1].content, 'hello  end');
    assert.match(plain.content, /Flowlock::NextPrompt/);
});

test('projectVersion2History never mutates input and keeps system/genesis outside planned spans', () => {
    const history = [
        { id: 's', role: 'system', content: 'system' },
        { id: 'g', role: 'user', content: 'genesis' },
        { id: 'u1', role: 'user', content: 'work' },
    ];
    const snapshot = JSON.stringify(history);
    const projected = core.projectVersion2History(history);
    assert.equal(JSON.stringify(history), snapshot);
    assert.deepEqual(projected.map(message => message.id), ['s', 'g', 'u1']);
});

test('planV2Compaction produces a forge T1 idle tail plan only after a closed Todo', () => {
    const history = [
        { id: 'g', role: 'user', content: 'genesis instruction' },
        { id: 'u1', role: 'user', content: 'please implement the feature' },
        bubble('a1', [
            { tool_calls: [forge('t1', 'p1', 'UpdateTodos', { done: '#1' })] },
            { receipt: true, content: wrapped('1', result('ProjectForge', todoBody('p1'))) },
        ]),
    ];
    const plan = core.planV2Compaction(history, {
        limit: 100000,
        trigger: 'idle-todo-done',
        minT1BellyTokens: 1,
        minSavedTokens: 1,
        minRatio: 0,
        afterTokens: 1,
        now: 1,
    });
    assert.equal(plan.action, 'compact');
    assert.equal(plan.mode, 'forge-todo');
    assert.equal(plan.tier, 'T1');
    assert.equal(plan.trigger, 'idle-todo-done');
    assert.ok(plan.stage);
    assert.ok(plan.shadowedSpans.length >= 2);
    assert.ok(!plan.shadowedSpans.some(span => span.messageId === 'g'));
    assert.ok(plan.markdown.includes('<context_checkpoint>'));
});

test('planV2Compaction handles Flowlock compact and general high-fidelity budgets', () => {
    const flowlockHistory = [
        { id: 'g', role: 'user', content: 'genesis' },
        { id: 'u1', role: 'user', content: 'work' },
        bubble('a1', [
            { tool_calls: [forge('t1', 'p1', 'UpdateTodos', { done: '#1' })] },
            { receipt: true, content: wrapped('1', result('ProjectForge', todoBody('p1'))) },
        ]),
        { id: 'a2', role: 'assistant', content: 'phase done [[Flowlock::NextPrompt::compact]]continue[[/Flowlock::NextPrompt]]' },
    ];
    const flowlockPlan = core.planV2Compaction(flowlockHistory, {
        limit: 100000, flowlock: true, minFlowlockCompactTokens: 1,
        minSavedTokens: 1, minRatio: 0, afterTokens: 1, now: 1,
    });
    assert.equal(flowlockPlan.action, 'compact');
    assert.equal(flowlockPlan.trigger, 'flowlock-compact');
    assert.ok(flowlockPlan.shadowedSpans.some(span => span.messageId === 'a2'));

    const generalHistory = [{ id: 'g', role: 'user', content: 'g'.repeat(100) }];
    for (let index = 0; index < 10; index++) {
        generalHistory.push({ id: `u${index}`, role: 'user', content: 'u'.repeat(100) });
        generalHistory.push({ id: `a${index}`, role: 'assistant', content: 'a'.repeat(100) });
    }
    const generalPlan = core.planV2Compaction(generalHistory, { limit: 100, now: 1 });
    assert.equal(generalPlan.action, 'compact');
    assert.equal(generalPlan.mode, 'general-llm');
    assert.equal(generalPlan.stage, null);
    assert.ok(generalPlan.generalFacts);
    assert.ok(generalPlan.shadowedSpans.length > 0);
});

test('planV2Compaction skips active streams, no-gain memory and below-budget ticks', () => {
    const active = core.planV2Compaction([{ id: 'u', role: 'user', content: 'x', isPendingStream: true }], { limit: 100 });
    assert.equal(active.action, 'skip');
    assert.equal(active.reason, 'active-stream');

    const history = [
        { id: 'g', role: 'user', content: 'genesis' },
        { id: 'u1', role: 'user', content: 'work' },
        bubble('a1', [
            { tool_calls: [forge('t1', 'p1', 'UpdateTodos', { done: '#1' })] },
            { receipt: true, content: wrapped('1', result('ProjectForge', todoBody('p1'))) },
        ]),
    ];
    const memory = { shouldSkip: () => true, remember: () => {} };
    const remembered = core.planV2Compaction(history, {
        limit: 100000,
        trigger: 'manual',
        range: { startIndex: 1, endIndex: 3 },
        minT1BellyTokens: 1,
        minSavedTokens: 1,
        minRatio: 0,
        afterTokens: 1,
        noGainMemory: memory,
        now: 1,
    });
    assert.equal(remembered.action, 'skip');
    assert.equal(remembered.reason, 'no-gain-memory');

    const tiny = core.planV2Compaction([{ id: 'u', role: 'user', content: 'short' }], { limit: 100000 });
    assert.equal(tiny.action, 'skip');
    assert.equal(tiny.reason, 'no-trigger');
});
