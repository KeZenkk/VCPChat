import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { expandHostedHistoryMessage } from '../modules/chat/hostedToolHistory.js';
import {
    assembleRequestMessages,
    shouldPreserveNativeFcHistory,
} from '../modules/chat/chatContextPipeline.js';
import { buildOutboundAnchors } from '../modules/chat/contextContinuityClient.js';

const BATCH_TS = '2026-12-23T18:30:00.000+08:00';
const makeReceipt = (summary) =>
    `\n<<<[ROLE_DIVIDE_USER]>>>\n\n<<<[VCP_TOOL_BATCH_START:${BATCH_TS}]>>>\n\n[本轮工具调用摘要:]\n${summary}\n[本轮工具调用摘要结束]\n\n<<<[VCP_TOOL_BATCH_END:${BATCH_TS}]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;

const mkCall = (id, toolName = 'ProjectForge') => ({
    id,
    type: 'function',
    extra_content: { google: { thought_signature: `sig-${id}` } },
    function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: toolName, command: 'ReadCode' }) },
});

function makeHostedSnapshot(enabled = true) {
    return {
        success: true,
        rules: enabled
            ? [{
                id: 'builtin_hosted_native_fc',
                source: 'official',
                runtimeSwitch: true,
                enabled: true,
                functionDescription: 'vcptools-desc',
            }]
            : [],
        workspaces: [],
        promptSettings: { enabled: false },
    };
}

function makeMixedHistory() {
    const receipt = makeReceipt('ProjectForge 调用成功 (记录ID: tcr-demo-1)');
    const multiHop = {
        id: 'a-multi',
        role: 'assistant',
        timestamp: 20,
        content: `先查一下${receipt}已定位根因`,
        assistantSegments: [
            { content: '先查一下' },
            { tool_calls: [mkCall('call_1')], reasoning_content: 'hop1-thinking-signature' },
            {
                content: receipt,
                receipt: true,
                tool_results: [{ tool_call_id: 'call_1', content: 'HUGE RAW FILE CONTENT...' }],
            },
            { content: '已定位根因', reasoning_content: 'leaf-thinking-signature' },
        ],
    };
    const singleHop = {
        id: 'a-single',
        role: 'assistant',
        timestamp: 40,
        content: '单跳答复正文',
        reasoning_content: 'single-hop-thinking-signature',
    };
    return [
        { id: 'u1', role: 'user', timestamp: 10, content: '帮我查下源码' },
        multiHop,
        { id: 'u2', role: 'user', timestamp: 30, content: '好，那换个问题' },
        singleHop,
        { id: 'u3', role: 'user', timestamp: 50, content: '继续' },
    ];
}

test('shouldPreserveNativeFcHistory defaults to false and respects explicit override', () => {
    assert.equal(shouldPreserveNativeFcHistory(), false);
    assert.equal(shouldPreserveNativeFcHistory({ settings: {} }), false);
    assert.equal(shouldPreserveNativeFcHistory({ settings: { preserveNativeFcHistory: false } }), false);
    assert.equal(shouldPreserveNativeFcHistory({ settings: { preserveNativeFcHistory: true } }), true);
    assert.equal(
        shouldPreserveNativeFcHistory({ settings: { preserveNativeFcHistory: true }, preserveNativeFcHistory: false }),
        false,
    );
    assert.equal(
        shouldPreserveNativeFcHistory({ settings: { preserveNativeFcHistory: false }, preserveNativeFcHistory: true }),
        true,
    );
});

test('assembleRequestMessages defaults to summary replay without historical reasoning while keeping current-turn hostedNativeFc enabled', async () => {
    const history = makeMixedHistory();
    const resDefault = await assembleRequestMessages({
        electronAPI: {},
        agentConfig: { id: 'mingyue', systemPrompt: '核心设定' },
        history,
        context: { agentId: 'mingyue', topicId: 't-summary-default' },
        conversationSnapshot: makeHostedSnapshot(true),
        tavernRules: [],
    });

    assert.equal(resDefault.hostedNativeFc, 'vcptools-desc', '当轮托管原生 FC 必须保持开启');
    const msgs = resDefault.messagesForVCP;
    assert.equal(msgs.some(m => m.tool_calls || m.role === 'tool' || m.tool_call_id), false, '默认模式不得展开历史原生 FC');
    assert.equal(msgs.some(m => 'reasoning_content' in m), false, '默认模式不得回放历史 reasoning_content');

    const serialized = JSON.stringify(msgs);
    assert.ok(!serialized.includes('[历史工具行动'), '默认模式不得注入任何 [历史工具行动] 跨轮摘要');
    assert.ok(!serialized.includes('[本轮工具调用摘要:]'), '默认模式不得注入旧版工具调用摘要');
    assert.ok(!serialized.includes('VCP_TOOL_BATCH_START'), '无显式 ink 留档时不得注入任何工具批次壳');
    assert.ok(!serialized.includes('tcr-demo-1'), '普通历史工具回执不得泄露进出站上下文');

    const assistantMsgs = msgs.filter(m => m.role === 'assistant');
    assert.equal(assistantMsgs.length, 2, '纯工具回合省略后两个原始 assistant 气泡应完整保留');
    assert.equal(assistantMsgs[0].content.map(p => p.text || '').join(''), '先查一下已定位根因', '原始模型播报与正文必须完整保留');
    assert.equal(assistantMsgs[1].content.map(p => p.text || '').join(''), '单跳答复正文');

    // CCE 锚点不得再出现已删除的 hosted_action_summary 分类
    const anchors = buildOutboundAnchors(msgs, { topicRef: 'mingyue:t-summary-default' });
    assert.ok(anchors.length >= 3);
    assert.equal(anchors.some(a => a.toolRep === 'hosted_action_summary'), false);
});

test('assembleRequestMessages with settings.preserveNativeFcHistory=true replays paired native FC and reasoning lineage', async () => {
    const history = makeMixedHistory();
    const resNative = await assembleRequestMessages({
        electronAPI: {},
        agentConfig: { id: 'mingyue', systemPrompt: '核心设定' },
        history,
        context: { agentId: 'mingyue', topicId: 't-native-optin' },
        conversationSnapshot: makeHostedSnapshot(true),
        tavernRules: [],
        settings: { preserveNativeFcHistory: true },
    });

    assert.equal(resNative.hostedNativeFc, 'vcptools-desc');
    const msgs = resNative.messagesForVCP;
    const fcAssistant = msgs.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls));
    const toolMsg = msgs.find(m => m.role === 'tool' && m.tool_call_id === 'call_1');
    const leafAssistant = msgs.find(m => m.role === 'assistant' && Array.isArray(m.content) && m.content[0]?.text === '已定位根因');
    const singleAssistant = msgs.find(m => m.role === 'assistant' && Array.isArray(m.content) && m.content[0]?.text === '单跳答复正文');

    assert.ok(fcAssistant, '开启开关后应回放原生 assistant tool_calls');
    assert.equal(fcAssistant.reasoning_content, 'hop1-thinking-signature');
    assert.equal(fcAssistant.tool_calls[0].extra_content?.google?.thought_signature, 'sig-call_1');
    assert.ok(toolMsg, '开启开关后应配对回放 role:tool 结果');
    assert.equal(leafAssistant?.reasoning_content, 'leaf-thinking-signature');
    assert.equal(singleAssistant?.reasoning_content, 'single-hop-thinking-signature');

    // 即使开关开启，当 Agent 未启用托管原生 FC 时也不得注入原生 tool_calls/tool
    const resNoFcRule = await assembleRequestMessages({
        electronAPI: {},
        agentConfig: { id: 'mingyue', systemPrompt: '核心设定' },
        history,
        context: { agentId: 'mingyue', topicId: 't-no-fc-rule' },
        conversationSnapshot: makeHostedSnapshot(false),
        tavernRules: [],
        settings: { preserveNativeFcHistory: true },
    });
    assert.equal(resNoFcRule.hostedNativeFc, false);
    assert.equal(resNoFcRule.messagesForVCP.some(m => m.tool_calls || m.role === 'tool'), false);
});

test('hostedToolHistory summary mode strips reasoning_content and clips oversized silent receipts safely across UTF-16 surrogates', () => {
    const huge = `${'A'.repeat(599)}🐋${'B'.repeat(400)}`;
    const silentMsg = {
        role: 'assistant',
        content: '记完啦',
        assistantSegments: [
            { content: '记完啦', reasoning_content: 'prose-sig' },
            {
                tool_calls: [mkCall('call_silent', 'DailyNote')],
                reasoning_content: 'silent-hop-sig',
                tool_results: [{ tool_call_id: 'call_silent', content: huge }],
            },
        ],
    };

    const summaryMode = expandHostedHistoryMessage(silentMsg, { preserveNativeFc: false });
    assert.equal(summaryMode.some(m => 'reasoning_content' in m), false, '摘要模式不得携带历史 reasoning_content');
    assert.equal(summaryMode.some(m => m.tool_calls || m.role === 'tool'), false);
    const silentReceipt = summaryMode.find(m => m.role === 'user');
    assert.ok(silentReceipt && silentReceipt.content.includes('VCP_TOOL_BATCH_START:silent'));
    assert.ok(silentReceipt.content.includes('…'), '超长静默回执应被截断');
    assert.ok(!silentReceipt.content.includes('BBBB'), '超长正文尾巴不得泄露进摘要回执');
    // 确认无悬空 UTF-16 高代理码元
    for (let i = 0; i < silentReceipt.content.length; i++) {
        const code = silentReceipt.content.charCodeAt(i);
        if (code >= 0xD800 && code <= 0xDBFF) {
            const next = silentReceipt.content.charCodeAt(i + 1);
            assert.ok(next >= 0xDC00 && next <= 0xDFFF, '截断不得撕裂 UTF-16 代理对');
        }
    }

    // 开启原生模式则完整保留原始 tool_results 与签名
    const nativeMode = expandHostedHistoryMessage(silentMsg, { preserveNativeFc: true });
    assert.equal(nativeMode.find(m => m.role === 'tool')?.content, huge);
    assert.equal(nativeMode.find(m => m.tool_calls)?.reasoning_content, 'silent-hop-sig');
});

test('all single-chat assembly entry points forward settings to assembleRequestMessages', () => {
    const checks = [
        ['../modules/event-listeners.js', /assembleRequestMessages\(\{[\s\S]{0,360}settings:\s*globalSettings/],
        ['../modules/renderer/messageContextMenu.js', /assembleRequestMessages\(\{[\s\S]{0,360}settings:\s*globalSettingsVal/],
        ['../Flowlockmodules/flowlock-integration.js', /assembleRequestMessages\(\{[\s\S]{0,360}settings:\s*globalSettings/],
        ['../modules/chat/contextCompactionService.js', /assembleRequestMessages\(\{[\s\S]{0,360}\bsettings,/],
    ];
    for (const [rel, pattern] of checks) {
        const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
        assert.match(src, pattern, `${rel} 必须将 settings 透传给 assembleRequestMessages`);
    }
});
