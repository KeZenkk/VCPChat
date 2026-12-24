import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { expandHostedHistoryMessage } from '../modules/chat/hostedToolHistory.js';

const receipt = '\n<<<[ROLE_DIVIDE_USER]>>>\n\n<<<[VCP_TOOL_BATCH_START:1]>>>\n[本轮工具调用摘要:]\nProbe 调用成功\n[本轮工具调用摘要结束]\n\n<<<[VCP_TOOL_BATCH_END:1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n';

const mkCall = (id) => ({
    id,
    type: 'function',
    function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: 'Probe', id }) },
});

test('hostedToolHistory: 拒绝 tool_calls 重复 ID 与冗余 tool_results，绝不发畸形原生配对', () => {
    // 1. 冗余 tool_results（byId.size > toolCalls.length）
    const extraResultMsg = {
        role: 'assistant',
        content: 'step' + receipt + 'done',
        assistantSegments: [
            { content: 'step' },
            { tool_calls: [mkCall('call_1')], reasoning_content: 'sig-1' },
            {
                content: receipt,
                receipt: true,
                tool_results: [
                    { tool_call_id: 'call_1', content: 'ok-1' },
                    { tool_call_id: 'call_extra', content: 'rogue' },
                ],
            },
            { content: 'done', reasoning_content: 'sig-final' },
        ],
    };
    const projectedExtra = expandHostedHistoryMessage(extraResultMsg, { preserveNativeFc: true });
    assert.ok(!projectedExtra.some(m => m.tool_calls || m.role === 'tool'), '冗余 tool_results 必须降级，不能透传原生配对');
    assert.equal(projectedExtra.at(-1).reasoning_content, 'sig-final');

    // 2. tool_calls 自身存在重复 ID
    const dupCallMsg = {
        role: 'assistant',
        content: 'step' + receipt + 'done',
        assistantSegments: [
            { content: 'step' },
            { tool_calls: [mkCall('dup_id'), mkCall('dup_id')], reasoning_content: 'sig-dup' },
            {
                content: receipt,
                receipt: true,
                tool_results: [{ tool_call_id: 'dup_id', content: 'ok-dup' }],
            },
            { content: 'done', reasoning_content: 'sig-final' },
        ],
    };
    const projectedDup = expandHostedHistoryMessage(dupCallMsg, { preserveNativeFc: true });
    assert.ok(!projectedDup.some(m => m.tool_calls || m.role === 'tool'), '重复 tool_call.id 必须降级，不能透传原生配对');

    // 3. 严格 1:1 正常配对依然完整保链
    const validMsg = {
        role: 'assistant',
        content: 'step' + receipt + 'done',
        assistantSegments: [
            { content: 'step' },
            { tool_calls: [mkCall('c1'), mkCall('c2')], reasoning_content: 'sig-ok' },
            {
                content: receipt,
                receipt: true,
                tool_results: [
                    { tool_call_id: 'c2', content: 'res-2' },
                    { tool_call_id: 'c1', content: 'res-1' },
                ],
            },
            { content: 'done', reasoning_content: 'sig-final' },
        ],
    };
    const projectedValid = expandHostedHistoryMessage(validMsg, { preserveNativeFc: true });
    const toolMsgs = projectedValid.filter(m => m.role === 'tool');
    assert.deepEqual(toolMsgs.map(m => m.tool_call_id), ['c1', 'c2']);
    assert.equal(projectedValid.find(m => m.tool_calls)?.reasoning_content, 'sig-ok');
});

test('trackReplayUsage: 估算块不能建立或覆盖实报锚点', async () => {
    const { default: tracker } = await import('../modules/modelTrajectory.js');
    const estimate = { estimated: true, prompt_tokens: 99999 };
    assert.equal(tracker.trackReplayUsage(null, estimate, true, false), null);
    const first = tracker.trackReplayUsage(null, { prompt_tokens: 1200 }, true, false);
    assert.equal(first.inputTokens, 1200);
    assert.equal(tracker.trackReplayUsage(first, estimate, true, false), first);
});

test('续写(event-listeners.js) 与 心流心跳(flowlock-integration.js) 均已接入 CCE v2 信封与提交/回滚闭环', () => {
    for (const file of ['modules/event-listeners.js', 'Flowlockmodules/flowlock-integration.js']) {
        const src = fs.readFileSync(file, 'utf8');
        assert.match(src, /getContextContinuityCoordinator/, `${file} 必须读取 CCE 协调器`);
        assert.match(src, /buildEnvelope\(/, `${file} 必须构建 cceEnvelope`);
        assert.match(src, /cceEnvelope/, `${file} 必须将 cceEnvelope 透传给 sendToVCP`);
        assert.match(src, /confirmHistoryPersisted/, `${file} 非流式落盘必须调用 confirmHistoryPersisted`);
        assert.match(src, /abortPendingCandidate/, `${file} 失败或 streamError 时必须调用 abortPendingCandidate`);
    }
});
