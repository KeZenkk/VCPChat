import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CCE_CLIENT_PROTOCOL_VERSION,
    buildOutboundAnchors,
    createBrowserForgetStorage,
    createClientContextContinuityCoordinator,
    detectHistoryInvalidation,
    formatTopicRef,
    isClientContextContinuityEnabled,
    parseCceCandidateReceipt,
} from '../modules/chat/contextContinuityClient.js';
import { createSingleChatRequestOrchestrator } from '../modules/chat/singleChatRequestOrchestrator.js';
import { expandHostedHistoryMessage } from '../modules/chat/hostedToolHistory.js';

test('VChat CCE: 稳定锚点构建不依赖数组下标，且识别 checkpoint 与工具表示', () => {
    const msgs = [
        { id: 'sys_1', role: 'system', content: '核心规则' },
        { id: 'u_1', role: 'user', content: '请检查日志' },
        { id: 'a_1', role: 'assistant', content: '', tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
        { id: 't_1', role: 'tool', tool_call_id: 'tc_1', content: 'ok' },
        { id: 'cp_1', role: 'user', content: '<context_checkpoint>摘要</context_checkpoint>', __vcpContextCheckpoint: true },
    ];
    const anchors = buildOutboundAnchors(msgs, { topicRef: 'topic_a' });
    assert.equal(anchors.length, 5);
    assert.equal(anchors[0].messageId, 'sys_1');
    assert.equal(anchors[2].toolRep, 'native_fc');
    assert.equal(anchors[2].groupId, 'tc:tc_1');
    assert.equal(anchors[3].groupId, 'tc:tc_1');
    assert.equal(anchors[4].isCheckpoint, true);
    assert.equal(anchors[0].prevHash, 'root');
    assert.equal(anchors[1].prevHash, anchors[0].contentHash);
    // 确保未注入任何提权字段
    assert.equal('authority' in anchors[0], false);
    assert.equal('isTrustedSystem' in anchors[0], false);
});

test('VChat CCE: candidateRef 须经历史持久化确认才随下一轮发出 commitAck，取消即丢弃', () => {
    let clock = 1000;
    const coord = createClientContextContinuityCoordinator({ now: () => clock });
    const topicRef = 'topic_confirm';

    // 第 1 轮出站：baseRevision=0
    const env1 = coord.buildEnvelope({
        topicRef,
        turnRef: 'turn_1',
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
    });
    assert.equal(env1.version, CCE_CLIENT_PROTOCOL_VERSION);
    assert.equal(env1.baseRevision, 0);
    assert.equal(env1.commitAck, undefined);

    // 收到服务端 candidateRef
    assert.equal(coord.noteServerCandidate({
        topicRef,
        candidateRef: 'cand_1',
        turnRef: 'turn_1',
        baseRevision: 0,
        expiresAt: clock + 60_000,
    }), true);

    // 尚未持久化前不得出现 commitAck
    const envBeforePersist = coord.buildEnvelope({
        topicRef,
        turnRef: 'turn_2',
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
    });
    assert.equal(envBeforePersist.commitAck, undefined);

    // 历史持久化确认后才推进 committedRevision 并生成 commitAck
    const ackRes = coord.confirmHistoryPersisted({
        topicRef,
        turnRef: 'turn_1',
        candidateRef: 'cand_1',
        committedAnchors: [{ messageId: 'u1', revision: 'r1' }],
    });
    assert.equal(ackRes.committedRevision, 1);
    assert.equal(ackRes.hasCommitAck, true);

    const env2 = coord.buildEnvelope({
        topicRef,
        turnRef: 'turn_2',
        messages: [{ id: 'u1', role: 'user', content: 'hi' }, { id: 'a1', role: 'assistant', content: 'hello' }],
    });
    assert.equal(env2.commitAck.candidateRef, 'cand_1');
    assert.equal(env2.commitAck.committedRevision, 1);

    // 消费后不再重复携带
    const env3 = coord.buildEnvelope({
        topicRef,
        turnRef: 'turn_3',
        messages: [{ id: 'u1', role: 'user', content: 'hi' }],
    });
    assert.equal(env3.commitAck, undefined);

    // 流式取消丢弃候选
    coord.noteServerCandidate({
        topicRef,
        candidateRef: 'cand_abort',
        turnRef: 'turn_3',
        baseRevision: 1,
        expiresAt: clock + 60_000,
    });
    coord.abortPendingCandidate({ topicRef, turnRef: 'turn_3' });
    assert.equal(coord.getState(topicRef).hasPendingCandidate, false);
});

test('VChat CCE: 编辑/删除/话题忘记触发 invalidationEpoch 递增，且忘记规则跨存储恢复不丢', () => {
    const backed = new Map();
    const storage = {
        loadForgetRules: (k) => backed.get(k) || [],
        saveForgetRules: (k, rules) => backed.set(k, rules),
    };
    const coord = createClientContextContinuityCoordinator({ storage });
    coord.noteServerCandidate({
        topicRef: 't_inv',
        candidateRef: 'cand_old',
        turnRef: 'turn_1',
        baseRevision: 0,
        expiresAt: Date.now() + 60_000,
    });

    const inv = coord.recordInvalidation({
        topicRef: 't_inv',
        reason: 'message_edited',
        affectedRefs: ['u1'],
        bumpWindow: true,
    });
    assert.equal(inv.invalidationEpoch, 1);
    assert.equal(coord.getState('t_inv').hasPendingCandidate, false);
    assert.equal(coord.getState('t_inv').windowGeneration, 2);

    coord.addForgetRule({ topicRef: 't_inv', targetRef: 'file:///secret.txt', reason: 'user_forget' });
    assert.equal(coord.getState('t_inv').invalidationEpoch, 2);

    // 模拟客户端重启后重新创建协调器，忘掉规则依然生效
    const coordRestarted = createClientContextContinuityCoordinator({ storage });
    const env = coordRestarted.buildEnvelope({
        topicRef: 't_inv',
        turnRef: 'turn_2',
        messages: [{ id: 'u2', role: 'user', content: 'next' }],
    });
    assert.equal(env.forgetRules.length, 1);
    assert.equal(env.forgetRules[0].targetRef, 'file:///secret.txt');
});

test('VChat CCE: hostedToolHistory 展开后仍可被准确标注为 hosted_receipt', () => {
    const receipt = '<<<[VCP_TOOL_BATCH_START:b1]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b1]>>>';
    const expanded = expandHostedHistoryMessage({
        role: 'assistant',
        content: `${receipt}完成`,
        assistantSegments: [
            { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
            { content: receipt, receipt: true },
            { content: '完成' },
        ],
    });
    const anchors = buildOutboundAnchors(expanded, { topicRef: 'hosted_t' });
    assert.equal(anchors[0].role, 'user');
    assert.equal(anchors[0].toolRep, 'hosted_receipt');
    assert.equal(anchors[1].role, 'assistant');
});

test('VChat CCE 阶段2: singleChatRequestOrchestrator 开关默认关零注入，显式开启才注入 version=2 信封', async () => {
    const coord = createClientContextContinuityCoordinator();
    const electronAPI = {
        sendToVCP: async () => ({ streamingStarted: true }),
    };
    const orchestrator = createSingleChatRequestOrchestrator({
        electronAPI,
        contextContinuityCoordinator: coord,
    });
    const baseOptions = {
        agentConfig: { id: 'agent_1', name: '溟月', model: 'test-model', systemPrompt: '核心设定' },
        history: [{ id: 'u1', role: 'user', content: '你好' }],
        messageId: 'msg_turn_1',
        context: { agentId: 'agent_1', topicId: 'topic_1' },
    };

    // 默认关（enableContextContinuity 未设置或 false）：零注入
    const reqOff = await orchestrator.buildRequest({
        ...baseOptions,
        settings: { enableContextContinuity: false },
    });
    assert.equal(reqOff.context.cceEnvelope, undefined);
    assert.equal(isClientContextContinuityEnabled({ enableContextContinuity: false }), false);

    // 显式开启：注入完整 version=2 信封
    const reqOn = await orchestrator.buildRequest({
        ...baseOptions,
        settings: { enableContextContinuity: true },
    });
    assert.equal(isClientContextContinuityEnabled({ enableContextContinuity: true }), true);
    assert.equal(reqOn.context.cceEnvelope.version, CCE_CLIENT_PROTOCOL_VERSION);
    assert.equal(reqOn.context.cceEnvelope.topicRef, formatTopicRef('agent_1', 'topic_1'));
    assert.equal(reqOn.context.cceEnvelope.turnRef, 'msg_turn_1');
    assert.ok(Array.isArray(reqOn.context.cceEnvelope.anchors));
    assert.ok(reqOn.context.cceEnvelope.anchors.length >= 2);
});

test('VChat CCE 阶段2: observeSavedHistory 纯尾部追加零误报，编辑/删除/检查点自动触发撤权', () => {
    const coord = createClientContextContinuityCoordinator();
    const topicRef = formatTopicRef('agent_1', 'topic_obs');
    const initial = [
        { id: 'u1', role: 'user', content: '第1问' },
        { id: 'a1', role: 'assistant', content: '第1答' },
    ];
    coord.seedHistoryBaseline({ topicRef, messages: initial });

    // 流式 thinking 占位与纯尾部正常续聊追加：不得触发失效
    const appendWithThinking = [
        ...initial,
        { id: 'u2', role: 'user', content: '第2问' },
        { id: 'think_2', role: 'assistant', content: '', isThinking: true },
    ];
    assert.equal(coord.observeSavedHistory({ topicRef, messages: appendWithThinking }).invalidated, false);
    const appendFinal = [
        ...initial,
        { id: 'u2', role: 'user', content: '第2问' },
        { id: 'a2', role: 'assistant', content: '第2答' },
    ];
    assert.equal(coord.observeSavedHistory({ topicRef, messages: appendFinal }).invalidated, false);
    assert.equal(coord.getState(topicRef).invalidationEpoch, 0);

    // 收到服务端候选，随后用户编辑了 u1 → 立即作废候选并递增 invalidationEpoch
    const parsedCand = parseCceCandidateReceipt(JSON.stringify({ candidateRef: 'cand_x', baseRevision: 0 }));
    assert.equal(parsedCand.candidateRef, 'cand_x');
    coord.noteServerCandidate({ topicRef, candidateRef: parsedCand.candidateRef, turnRef: 'turn_2', baseRevision: 0 });
    assert.equal(coord.getState(topicRef).hasPendingCandidate, true);

    const edited = [
        { id: 'u1', role: 'user', content: '第1问（已修改）' },
        { id: 'a1', role: 'assistant', content: '第1答' },
        { id: 'u2', role: 'user', content: '第2问' },
        { id: 'a2', role: 'assistant', content: '第2答' },
    ];
    const editRes = coord.observeSavedHistory({ topicRef, messages: edited });
    assert.equal(editRes.invalidated, true);
    assert.equal(editRes.reason, 'history_edited');
    assert.equal(coord.getState(topicRef).invalidationEpoch, 1);
    assert.equal(coord.getState(topicRef).hasPendingCandidate, false);

    // 删除最后一条消息 → 触发 history_truncated
    const truncRes = coord.observeSavedHistory({ topicRef, messages: edited.slice(0, 3) });
    assert.equal(truncRes.invalidated, true);
    assert.equal(truncRes.reason, 'history_truncated');
    assert.equal(coord.getState(topicRef).invalidationEpoch, 2);

    // 插入压缩检查点 → 触发 context_checkpoint 且 windowGeneration 递增
    const cpRes = detectHistoryInvalidation(
        buildOutboundAnchors(edited.slice(0, 3), { topicRef }),
        [...edited.slice(0, 3), { id: 'cp1', role: 'user', content: '<context_checkpoint>摘要</context_checkpoint>', __vcpContextCheckpoint: true }],
        { topicRef },
    );
    assert.equal(cpRes.invalidated, true);
    assert.equal(cpRes.reason, 'context_checkpoint');
    assert.equal(cpRes.bumpWindow, true);
});

test('VChat CCE 阶段2: createBrowserForgetStorage 在无 DOM 与内存回退下保持 forgetRules 稳定', () => {
    const storage = createBrowserForgetStorage('test_cce_prefix:');
    const coord = createClientContextContinuityCoordinator({ storage });
    const topicRef = formatTopicRef('agent_f', 'topic_f');
    coord.addForgetRule({ topicRef, targetRef: 'entry:secret_42', reason: 'user_forget' });
    const env = coord.buildEnvelope({
        topicRef,
        turnRef: 'turn_f1',
        messages: [{ id: 'u1', role: 'user', content: 'next' }],
    });
    assert.equal(env.forgetRules.length, 1);
    assert.equal(env.forgetRules[0].targetRef, 'entry:secret_42');
    // 同一 storage 重建协调器后依然恢复
    const coord2 = createClientContextContinuityCoordinator({ storage });
    const env2 = coord2.buildEnvelope({
        topicRef,
        turnRef: 'turn_f2',
        messages: [{ id: 'u1', role: 'user', content: 'next2' }],
    });
    assert.equal(env2.forgetRules.length, 1);
    assert.equal(env2.forgetRules[0].targetRef, 'entry:secret_42');
});

test('VChat CCE 实机回归: prepareTopicAdmissionSingleChat 接入协调器注入信封并完成候选登记/落盘确认/失败撤权', async () => {
    const { prepareTopicAdmissionSingleChat } = await import('../modules/chat/topicAdmissionSingleChat.js');
    const coord = createClientContextContinuityCoordinator();
    const sentContexts = [];
    const persisted = [];
    const baseHistory = [{ id: 'u_live_1', role: 'user', content: '已经重启了' }];

    const makeApi = (sendResult) => ({
        getAgentConfig: async () => ({ id: 'agent_live', name: '溟月', model: 'test-model', systemPrompt: '设定', streamOutput: false }),
        getChatHistory: async () => [...baseHistory, ...persisted],
        topicAdmissionRelease: async () => ({ success: true }),
        sendToVCP: async (_url, _key, _msgs, _cfg, _msgId, _isGroup, ctx) => {
            sentContexts.push(ctx);
            return sendResult;
        },
    });

    const settings = { vcpServerUrl: 'http://127.0.0.1:6005', vcpApiKey: 'k', enableContextContinuity: true };

    // 1) 非流式成功：注入 version=2 信封 → 登记 candidateRef → persistAssistant 成功后推进 commitAck
    const opOk = await prepareTopicAdmissionSingleChat({
        request: { token: 'tok_ok', scope: { itemType: 'agent', itemId: 'agent_live', topicId: 'topic_live' }, messageId: 'u_live_1' },
        api: makeApi({
            choices: [{ message: { content: '实机验收通过' } }],
            cceCandidate: { candidateRef: 'cand_live_1', turnRef: 'admission_tok_ok', baseRevision: 0 },
        }),
        settings,
        contextContinuityCoordinator: coord,
        persistAssistant: async (_scope, msg) => { persisted.push(msg); return { success: true }; },
    });
    await opOk.start();
    assert.equal(sentContexts.length, 1);
    assert.equal(sentContexts[0].cceEnvelope?.version, CCE_CLIENT_PROTOCOL_VERSION);
    assert.equal(sentContexts[0].cceEnvelope?.topicRef, 'agent_live:topic_live');
    assert.equal(coord.getState('agent_live:topic_live').committedRevision, 1);
    assert.equal(coord.getState('agent_live:topic_live').hasPendingCommitAck, true);

    // 2) 下一轮自动带上 commitAck；若 persistAssistant 抛错，则本轮新候选立即撤权不污染下一轮
    const opFail = await prepareTopicAdmissionSingleChat({
        request: { token: 'tok_fail', scope: { itemType: 'agent', itemId: 'agent_live', topicId: 'topic_live' }, messageId: 'u_live_1' },
        api: makeApi({
            choices: [{ message: { content: '落盘失败测试' } }],
            cceCandidate: { candidateRef: 'cand_live_2', turnRef: 'admission_tok_fail', baseRevision: 1 },
        }),
        settings,
        contextContinuityCoordinator: coord,
        persistAssistant: async () => { throw new Error('disk_full'); },
    });
    await assert.rejects(() => opFail.start(), /disk_full/);
    assert.equal(sentContexts[1].cceEnvelope?.commitAck?.candidateRef, 'cand_live_1');
    assert.equal(coord.getState('agent_live:topic_live').committedRevision, 1);
    assert.equal(coord.getState('agent_live:topic_live').hasPendingCandidate, false);
});

test('VChat CCE: buildEnvelope 仅在显式合法 ragMode（非 auto）时注入 ragMode', () => {
    const coord = createClientContextContinuityCoordinator();
    const eAuto = coord.buildEnvelope({ topicRef: 'a:t', turnRef: 'u1', messages: [], ragMode: 'auto' });
    assert.equal(eAuto.ragMode, undefined);
    const eEpoch = coord.buildEnvelope({ topicRef: 'a:t', turnRef: 'u2', messages: [], ragMode: 'epoch_delta_replay' });
    assert.equal(eEpoch.ragMode, 'epoch_delta_replay');
    const eBad = coord.buildEnvelope({ topicRef: 'a:t', turnRef: 'u3', messages: [], ragMode: 'bogus_mode' });
    assert.equal(eBad.ragMode, undefined);
});

test('VChat CCE: 长工具轮（超 3 分钟 / 20 分钟）候选票据不因 180s 误过期丢失 commitAck', () => {
    let clock = 1_700_100_000_000;
    const coord = createClientContextContinuityCoordinator({ now: () => clock });
    const topicRef = 'agent_long:topic_long';

    // 1) 无服务端显式 expiresAt 时，默认回退 TTL=1800s，跑 10 分钟（600s）仍可确认提交
    assert.equal(coord.noteServerCandidate({
        topicRef,
        candidateRef: 'cand_default_ttl',
        turnRef: 'turn_long_1',
        baseRevision: 0,
    }), true);
    clock += 600_000; // 10 分钟 > 旧 180s
    const ack1 = coord.confirmHistoryPersisted({ topicRef, turnRef: 'turn_long_1', candidateRef: 'cand_default_ttl' });
    assert.equal(ack1.hasCommitAck, true);
    const env1 = coord.buildEnvelope({ topicRef, turnRef: 'turn_long_2', messages: [{ id: 'u1', role: 'user', content: 'hi' }] });
    assert.equal(env1.commitAck?.candidateRef, 'cand_default_ttl');

    // 2) 服务端透传 3600s 票据，跑 25 分钟（1500s）仍可正常提交；超过 3600s 才严格拦截
    assert.equal(coord.noteServerCandidate({
        topicRef,
        candidateRef: 'cand_3600s',
        turnRef: 'turn_long_2',
        baseRevision: 1,
        expiresAt: clock + 3_600_000,
    }), true);
    clock += 1_500_000; // 25 分钟
    const ack2 = coord.confirmHistoryPersisted({ topicRef, turnRef: 'turn_long_2', candidateRef: 'cand_3600s' });
    assert.equal(ack2.hasCommitAck, true);
    const env2 = coord.buildEnvelope({ topicRef, turnRef: 'turn_long_3', messages: [{ id: 'u1', role: 'user', content: 'hi' }] });
    assert.equal(env2.commitAck?.candidateRef, 'cand_3600s');

    assert.equal(coord.noteServerCandidate({
        topicRef,
        candidateRef: 'cand_long_20m',
        turnRef: 'turn_long_3',
        baseRevision: 2,
        expiresAt: clock + 180_000,
    }), true);
    clock += 1_200_000; // 同 turnRef 活跃长流超过初始 180s（达 20 分钟）仍放行落盘确认
    const ack3 = coord.confirmHistoryPersisted({
        topicRef,
        turnRef: 'turn_long_3',
        candidateRef: 'cand_long_20m',
        committedAnchors: [{ messageId: 'u1', revision: 'r1' }, { messageId: 'turn_long_3', revision: 'r2' }],
    });
    assert.equal(ack3.committedRevision, 3);
    assert.equal(ack3.hasCommitAck, true);
    const env3 = coord.buildEnvelope({ topicRef, turnRef: 'turn_long_4', messages: [{ id: 'u1', role: 'user', content: 'next' }] });
    assert.equal(env3.commitAck?.candidateRef, 'cand_long_20m');
    assert.equal(env3.commitAck?.committedRevision, 3);

    // 3) 未关联 turnRef 的过期悬空候选依然严格拦截
    assert.equal(coord.noteServerCandidate({
        topicRef,
        candidateRef: 'cand_expired',
        turnRef: '',
        baseRevision: 3,
        expiresAt: clock + 60_000,
    }), true);
    clock += 120_000;
    const ackStale = coord.confirmHistoryPersisted({
        topicRef,
        turnRef: null,
        committedAnchors: [],
    });
    assert.equal(ackStale.hasCommitAck, false);
});
