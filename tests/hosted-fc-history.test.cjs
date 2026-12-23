const test = require('node:test');
const assert = require('node:assert/strict');

const call = id => ({
    id, type: 'function',
    function: { name: 'vcptools', arguments: '{"tool_name":"Demo"}' },
});
const receipt = id => `<<<[VCP_TOOL_BATCH_START:${id}]>>>\n回执 ${id}\n<<<[VCP_TOOL_BATCH_END:${id}]>>>`;
const batch = id => `\n<<<[ROLE_DIVIDE_USER]>>>\n${receipt(id)}\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const frame = (tool_calls, content) => ({ choices: [{ index: 0, delta: { content, tool_calls } }] });
const complete = calls => frame(calls.map((entry, index) => ({ ...entry, index })));

async function runStream(chunks, { cancel = false } = {}) {
    const [
        { createVcpStreamBridge },
        { createMainChatStreamConsumer },
        { createStreamTransientHistory },
        { createChatHistoryPersistence },
    ] = await Promise.all([
        import('../modules/chat/vcpStreamBridge.js'),
        import('../modules/renderer/mainChatStreamConsumer.js'),
        import('../modules/chat/streamTransientHistory.js'),
        import('../modules/chat/chatHistoryPersistence.js'),
    ]);
    const messageId = 'reply';
    const context = { agentId: 'agent', topicId: 'topic' };
    const appendOrder = [];
    let visible = [], saved;
    let notify;
    const settled = new Promise(resolve => { notify = resolve; });
    const repository = {
        getHistory: async () => [],
        saveHistory: async () => assert.fail('must use the assistant transaction'),
        persistAssistant: async (_scope, terminal) => {
            saved = JSON.parse(JSON.stringify(terminal));
            return { success: true };
        },
    };
    const transient = createStreamTransientHistory({
        repository, currentHistory: { get: () => visible, replace: history => { visible = history; } },
    });
    const persistence = createChatHistoryPersistence(repository);
    const bridge = createVcpStreamBridge({
        createConsumer: event => createMainChatStreamConsumer(event, {
            start: message => transient.prepare(message, context, { visible: true }),
            append: (_id, value) => appendOrder.push(value),
            async projectTerminal(id, finishReason, streamContext, { fullResponse, assistantSegments }) {
                const projected = await transient.finalize({
                    messageId: id, context: streamContext, content: fullResponse, assistantSegments, finishReason, visible: true,
                });
                return { ...projected, context: streamContext, content: fullResponse, messageId: id, finishReason };
            },
            persistTerminal: projected => persistence.commit(projected),
            onSettled: notify,
        }),
    });
    const event = (type, extra) => bridge.accept({ messageId, context, type, ...extra });
    const contentChunk = content => ({ choices: [{ delta: { content } }] });
    event('start');
    for (const chunk of chunks) event('data', { chunk: typeof chunk === 'string' ? contentChunk(chunk) : chunk });
    if (cancel) await bridge.cancelOperation(messageId);
    else event('end');
    const outcome = await settled;
    await bridge.dispose();
    assert.equal(outcome.event.outcome.persistence.status, 'saved');
    return { saved, appendOrder };
}

test('two hosted rounds keep batch positions and original parallel IDs through durable history', { timeout: 3000 }, async () => {
    const first = [call('a'), call('b')], second = [call('c')];
    const { saved, appendOrder } = await runStream([
        frame(first.map((entry, index) => ({
            ...entry, index, function: { ...entry.function, arguments: '{"tool_' },
        })), 'A'),
        frame([1, 0].map(index => ({ index, function: { arguments: 'name":"Demo"}' } }))),
        batch('one').slice(0, -8), batch('one').slice(-8) + 'B',
        complete(second), batch('two') + 'C',
    ]);
    assert.deepEqual(appendOrder, ['A', { vcpHostedToolCalls: first },
        batch('one').slice(0, -8), batch('one').slice(-8) + 'B',
        { vcpHostedToolCalls: second }, batch('two') + 'C']);
    assert.deepEqual(saved.assistantSegments, [
        { content: 'A' }, { tool_calls: first }, { content: batch('one'), receipt: true }, { content: 'B' },
        { tool_calls: second }, { content: batch('two'), receipt: true }, { content: 'C' },
    ]);
    assert.equal(saved.content, `A${batch('one')}B${batch('two')}C`);
});

test('FC-only cancellation persists the partial call without injecting placeholder text', { timeout: 3000 }, async () => {
    const tools = [call('a')];
    const { saved } = await runStream([complete(tools)], { cancel: true });
    assert.equal(saved.content, '');
    assert.deepEqual(saved.assistantSegments, [{ tool_calls: tools }]);
    assert.equal(saved.finishReason, 'cancelled');
});

test('request assembly replays real receipts without historical native calls and synthetic results', async () => {
    const { assembleRequestMessages } = await import('../modules/chat/chatContextPipeline.js');
    const first = [call('a'), call('b')], second = [call('c')];
    const { saved } = await runStream([
        'A', complete(first), batch('one'), 'B',
        complete(second), receipt('two') + 'C',
    ]);
    const user = { id: 'next', role: 'user', content: 'next' };
    const { messagesForVCP, retainedHistory } = await assembleRequestMessages({
        electronAPI: {}, context: { agentId: 'a' }, tavernRules: [],
        history: [{ id: 'prior', role: 'user', content: 'prior' }, saved, user],
        agentConfig: { contextMessageWindowSize: 2 },
        systemPromptPrefix: '', systemPromptAppend: '',
        buildMessageContent: ({ message }) => message.content,
    });
    assert.equal(retainedHistory.length, 2);
    assert.deepEqual(messagesForVCP.map(message => message.role),
        ['assistant', 'user']);
    const assistantText = messagesForVCP[0].content[0].text;
    assert.equal(assistantText, 'ABC', 'ordinary hosted tool batches should be omitted while preserving original prose order');
    assert.ok(!assistantText.includes('[历史工具行动'), 'must not inject assistant action summaries');
    assert.ok(!assistantText.includes('[本轮工具调用摘要:]'), 'must not inject legacy batch summaries');
    assert.ok(!assistantText.includes('<<<[VCP_TOOL_BATCH_START:'), 'must not embed raw batch protocol markers');
    assert.equal(messagesForVCP[1].content[0].text, 'next');
    assert.ok(messagesForVCP.every(message => !message.tool_calls && !message.tool_call_id));
});


test('editing model prose keeps display records and real receipt replay in sync', async () => {
    const { reconcileEditedAssistantSegments, expandHostedHistoryMessage } = await import('../modules/chat/hostedToolHistory.js');
    const original = 'before' + batch('one') + 'after';
    const segments = [{ content: 'before' }, { tool_calls: [call('a')] },
        { content: batch('one'), receipt: true }, { content: 'after' }];
    assert.equal(reconcileEditedAssistantSegments(segments, original), segments);
    for (const text of [original.replace('before', 'new before'), original + '!', '']) {
        const edited = reconcileEditedAssistantSegments(segments, text);
        assert.equal(edited.map(segment => segment.content ?? '').join(''), text);
        assert.equal(edited[1], segments[1]);
        const replay = expandHostedHistoryMessage(JSON.parse(JSON.stringify({ role: 'assistant', content: text, assistantSegments: edited })));
        assert.deepEqual(replay.filter(message => message.role === 'user').map(message => message.content), text ? [receipt('one')] : []);
        assert.ok(replay.every(message => !message.tool_calls && !message.tool_call_id));
    }
});

test('failed or interrupted hosted calls cannot poison subsequent requests', async () => {
    const { expandHostedHistoryMessage } = await import('../modules/chat/hostedToolHistory.js');
    const broken = batch('broken').slice(0, -12);
    const assistantSegments = [
        { tool_calls: [call('ok')] }, { content: batch('ok') },
        { tool_calls: [call('broken')] }, { content: broken },
        { tool_calls: [call('aborted')] },
    ];
    const stored = { role: 'assistant', content: batch('ok') + broken, assistantSegments };
    assert.deepEqual(expandHostedHistoryMessage(stored), [{ role: 'user', content: receipt('ok') }]);
    assert.equal(stored.assistantSegments, assistantSegments);
    const { projectGroupFloor } = require('../Groupmodules/groupHostedHistory.js');
    assert.deepEqual(projectGroupFloor(stored, [], 'Nova', stored.content, msg => msg),
        [{ role: 'user', content: receipt('ok') }]);
});

test('compaction retains receipt and extracts sealed diary locally without replaying its call', async () => {
    const { prepareCompactionState } = await import('../modules/chat/contextCompactionState.js');
    const diaryCall = id => ({ ...call(id), function: { name: 'vcptools', arguments: JSON.stringify({
        tool_name: 'DailyNote', command: 'create', Content: '正文', fileName: id,
    }) } });
    const content = batch('ok');
    const { messages, diaries } = prepareCompactionState([{ role: 'assistant', content, assistantSegments: [
        { tool_calls: [diaryCall('sealed'), call('ordinary')] }, { content },
        { tool_calls: [diaryCall('aborted')] },
    ] }]);
    assert.deepEqual(messages, [{ role: 'user', content: receipt('ok') }]);
    assert.equal(diaries.length, 1);
    assert.equal(diaries[0].content, '正文');
});

const preview = (...parts) => ({ choices: [], vcp_fc_preview: { parts } });
test('preview cancellation preserves raw prefixes, not native calls', async () => {
    const raw = '{"content":"<script>\\u00';
    const { saved } = await runStream([preview({ index: 1, arguments: '{}' }, { index: 0, name: 'abc', arguments: raw })], { cancel: true });
    const [seg] = saved.assistantSegments;
    assert.equal(seg.tool_call_draft[0].arguments, raw);
    assert.equal(seg.tool_call_draft[1].arguments, '{}');
    assert.equal(seg.tool_calls, undefined);
    const { splitHostedAssistantTurns } = await import('../modules/chat/hostedToolHistory.js');
    assert.deepEqual(splitHostedAssistantTurns([seg]), []);
});
test('commit immediately replaces preview without duplicate arguments', async () => {
    const packet = complete([call('demo')]);
    packet.choices[0].delta.vcp_tool_calls_complete = true;
    const { saved, appendOrder } = await runStream([preview({ index: 0, arguments: '{' }), packet], { cancel: true });
    assert.deepEqual(saved.assistantSegments, [{ tool_calls: [call('demo')] }]);
    assert.equal(appendOrder.length, 2);
    const { createNativeToolCallStream } = await import('../modules/chat/nativeToolCallStream.js');
    const stream = createNativeToolCallStream();
    assert.equal(stream.push(packet).length, 1);
    assert.deepEqual(stream.flush(), []);
});
test('draft decoder accepts every split and resets on rejection', async () => {
    const { createDraftDecoder } = await import('../modules/renderer/fcDraft.js');
    const raw = String.raw`"a\n\u4e2d\\\""`;
    for (let i = 0; i <= raw.length; i++) {
        const decode = createDraftDecoder();
        assert.equal(decode(raw.slice(0,i)) + decode(raw.slice(i)), '"' + JSON.parse(raw) + '"');
    }
    const { saved } = await runStream([preview({ index: 0, arguments: '{' }), { vcp_fc_preview: null }, 'ok']);
    assert.equal(saved.assistantSegments, undefined);
});

test('preserveNativeFc replays complete sealed turns with reasoning/extra and falls back when incomplete or edited', async () => {
    const c1 = { ...call('alpha'), extra_content: { google: { thought_signature: 'sig_alpha' } } };
    const c2 = call('beta');
    const fcPacket = {
        choices: [{
            index: 0,
            delta: {
                tool_calls: [c1, c2],
                vcp_tool_calls_complete: true,
                vcp_reasoning_content: '[Stravia · Ref · TestAnchor]',
            },
            finish_reason: null,
        }],
    };
    const toolResultsPacket = {
        choices: [{
            index: 0,
            delta: {
                vcp_tool_results: [
                    { tool_call_id: 'alpha', content: 'result-alpha' },
                    { tool_call_id: 'beta', content: 'result-beta' },
                ],
            },
            finish_reason: null,
        }],
    };
    const { saved } = await runStream(['前导', fcPacket, toolResultsPacket, receipt('ok'), '收尾']);
    // 恒等式：所有 segment content 拼接仍严格等于 message.content
    assert.equal(saved.assistantSegments.map(s => s.content ?? '').join(''), saved.content);
    const callSeg = saved.assistantSegments.find(s => s.tool_calls);
    const receiptSeg = saved.assistantSegments.find(s => s.receipt);
    assert.equal(callSeg.reasoning_content, '[Stravia · Ref · TestAnchor]');
    assert.deepEqual(callSeg.tool_calls[0].extra_content, { google: { thought_signature: 'sig_alpha' } });
    assert.deepEqual(callSeg.tool_results || receiptSeg.tool_results, [
        { tool_call_id: 'alpha', content: 'result-alpha' },
        { tool_call_id: 'beta', content: 'result-beta' },
    ]);

    const { expandHostedHistoryMessage } = await import('../modules/chat/hostedToolHistory.js');
    // 默认关闭 preserveNativeFc：保持既有压扁行为
    const flattened = expandHostedHistoryMessage(saved);
    assert.ok(flattened.every(m => !m.tool_calls && !m.tool_call_id));
    // 显式开启 preserveNativeFc：完整配对直通回放 assistant + role:tool
    const replayed = expandHostedHistoryMessage(saved, { preserveNativeFc: true });
    assert.deepEqual(replayed.map(m => m.role), ['assistant', 'tool', 'tool', 'assistant']);
    assert.equal(replayed[0].reasoning_content, '[Stravia · Ref · TestAnchor]');
    assert.equal(replayed[0].tool_calls.length, 2);
    assert.equal(replayed[1].tool_call_id, 'alpha');
    assert.equal(replayed[1].content, 'result-alpha');
    assert.equal(replayed[2].tool_call_id, 'beta');
    assert.equal(replayed[2].content, 'result-beta');
    assert.equal(replayed[3].content, '收尾');

    // 缺一条 tool_result -> 自动降级回压扁回执，绝不制造悬垂调用
    const incomplete = {
        ...saved,
        assistantSegments: saved.assistantSegments.map(s => (s.tool_calls || s.receipt ? { ...s, tool_results: [{ tool_call_id: 'alpha', content: 'only-one' }] } : s)),
    };
    const fallbackIncomplete = expandHostedHistoryMessage(incomplete, { preserveNativeFc: true });
    assert.ok(fallbackIncomplete.every(m => !m.tool_calls && !m.tool_call_id));
    assert.ok(fallbackIncomplete.some(m => m.role === 'user' && m.content === receipt('ok')));

    // 手工改过气泡正文导致 flat !== content -> 自动降级
    const edited = { ...saved, content: saved.content + '（已编辑）' };
    const fallbackEdited = expandHostedHistoryMessage(edited, { preserveNativeFc: true });
    assert.deepEqual(fallbackEdited.map(m => m.role), ['assistant']);
    assert.equal(fallbackEdited[0].tool_calls, undefined);
});

test('silent native FC (archery: no_reply) with complete tool_results and no text batch replays without vanishing', async () => {
    const diaryCall = {
        id: 'call_diary_silent_1',
        type: 'function',
        function: {
            name: 'vcptools',
            arguments: JSON.stringify({ tool_name: 'DailyNote', command: 'create', archery: 'no_reply', fileName: '大睡理论考据' }),
        },
    };
    const fcPacket = {
        choices: [{
            index: 0,
            delta: {
                tool_calls: [diaryCall],
                vcp_tool_calls_complete: true,
            },
            finish_reason: null,
        }],
    };
    const silentResultsPacket = {
        choices: [{
            index: 0,
            delta: {
                vcp_tool_results: [{
                    tool_call_id: 'call_diary_silent_1',
                    content: '[静默工具 "DailyNote" 已执行完成 (archery: no_reply)]\n日记已保存',
                }],
            },
            finish_reason: null,
        }],
    };

    // 场景1：有正文后附静默原生 FC（无 VCP_TOOL_BATCH 文本壳）
    const { saved } = await runStream(['这是正式回复正文', fcPacket, silentResultsPacket]);
    assert.equal(saved.assistantSegments.map(s => s.content ?? '').join(''), saved.content);

    const { expandHostedHistoryMessage } = await import('../modules/chat/hostedToolHistory.js');
    const replayedNative = expandHostedHistoryMessage(saved, { preserveNativeFc: true });
    assert.deepEqual(replayedNative.map(m => m.role), ['assistant', 'tool']);
    assert.equal(replayedNative[0].content, '这是正式回复正文');
    assert.equal(replayedNative[0].tool_calls[0].id, 'call_diary_silent_1');
    assert.equal(replayedNative[1].tool_call_id, 'call_diary_silent_1');
    assert.match(replayedNative[1].content, /DailyNote/);

    // 关闭 preserveNativeFc 时回退到静默合成文本回执，同样不丢失上一轮执行记录
    const replayedFlat = expandHostedHistoryMessage(saved, { preserveNativeFc: false });
    assert.deepEqual(replayedFlat.map(m => m.role), ['assistant', 'user']);
    assert.match(replayedFlat[1].content, /VCP_TOOL_BATCH_START:silent/);
    assert.match(replayedFlat[1].content, /DailyNote/);

    // 场景2：真正半截悬挂（无 tool_results 且无文本批）依然严格丢弃，绝不向模型发出孤立 tool_calls
    const { saved: dangling } = await runStream(['半截回复', fcPacket]);
    const replayedDangling = expandHostedHistoryMessage(dangling, { preserveNativeFc: true });
    assert.deepEqual(replayedDangling.map(m => m.role), ['assistant']);
    assert.equal(replayedDangling[0].tool_calls, undefined);
});