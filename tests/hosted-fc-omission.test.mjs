import test from 'node:test';
import assert from 'node:assert/strict';

import { expandHostedHistoryMessage } from '../modules/chat/hostedToolHistory.js';
import { assembleRequestMessages } from '../modules/chat/chatContextPipeline.js';
import { buildOutboundAnchors } from '../modules/chat/contextContinuityClient.js';
import { projectVersion2History } from '../modules/chat/contextCompactionState.js';
import {
    assertContextWithinLimit,
    isCompactionEnabled,
    preflightContextSend,
    shouldCompactContext,
} from '../modules/chat/contextCompactionService.js';
import { setToolResultHidden } from '../modules/renderer/toolResultRegions.js';

const TS = '2026-12-23T21:55:00.000+08:00';

function mkCall(id, toolName, extraArgs = {}) {
    return {
        id,
        type: 'function',
        function: {
            name: 'vcptools',
            arguments: JSON.stringify({ tool_name: toolName, ...extraArgs }),
        },
    };
}

function mkSummaryReceipt(summaryText, { inlineBlocks = [], ts = TS } = {}) {
    const inline = inlineBlocks.length ? `${inlineBlocks.join('\n\n')}\n\n` : '';
    return `\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:${ts}]>>>\n【工具返回批次开始｜时间：${ts}】\n${inline}[本轮工具调用摘要:]\n${summaryText}\n[本轮工具调用摘要结束]\n【工具返回批次结束｜时间：${ts}】<<<[VCP_TOOL_BATCH_END:${ts}]>>><<<[END_ROLE_DIVIDE_USER]>>>\n`;
}

function mkInlineBlock(toolName, body, { status = '✅ SUCCESS', hidden = false } = {}) {
    const inner = `[[VCP调用结果信息汇总:\n- 工具名称: ${toolName}\n- 执行状态: ${status}\n- 返回内容: ${body}\nVCP调用结果结束]]`;
    return hidden ? setToolResultHidden(inner, true) : inner;
}

function mkSnapshot(enabled = true) {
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

// ---------------------------------------------------------------------------
// Legacy v2 checkpoint read compatibility & frontend compaction retirement
// ---------------------------------------------------------------------------

test('legacy v2 compatibility: projectVersion2History shadows old v2 checkpoint spans without mutating history', () => {
    const rawHistory = [
        { id: 'u0', role: 'user', content: '原始任务说明' },
        { id: 'a1', role: 'assistant', content: '旧阶段输出 A' },
        {
            id: 'cp_v2',
            role: 'user',
            content: '<context_checkpoint>\n## 旧版 v2 摘要\n</context_checkpoint>',
            contextCompaction: {
                kind: 'vchat-context-checkpoint',
                version: 2,
                tier: 'T1',
                checkpoint: '<context_checkpoint>\n## 旧版 v2 摘要\n</context_checkpoint>',
                anchorMessageId: 'a1',
                shadowedSpans: [{ messageId: 'a1', wholeMessage: true }],
            },
        },
        { id: 'u2', role: 'user', content: '继续下一阶段' },
    ];
    const snapshotBefore = JSON.stringify(rawHistory);
    const projected = projectVersion2History(rawHistory);

    assert.equal(JSON.stringify(rawHistory), snapshotBefore, '只读投影绝不得修改本地 history.json 内存数组');
    assert.deepEqual(projected.map(m => m.id), ['u0', 'cp_v2', 'u2']);
});

test('legacy v2 compatibility: projectVersion2History retains unsliced trailing segments in partially shadowed bubble', () => {
    const partialMsg = {
        id: 'a_half',
        role: 'assistant',
        content: '前半段已压[回执]后半段保留',
        assistantSegments: [
            { content: '前半段已压' },
            { content: '[回执]', receipt: true },
            { content: '后半段保留' },
        ],
    };
    const projected = projectVersion2History([
        partialMsg,
        {
            id: 'cp_half',
            role: 'user',
            content: '<context_checkpoint>半气泡摘要</context_checkpoint>',
            contextCompaction: {
                kind: 'vchat-context-checkpoint',
                version: 2,
                tier: 'T1',
                checkpoint: '<context_checkpoint>半气泡摘要</context_checkpoint>',
                shadowedSpans: [{ messageId: 'a_half', wholeMessage: false, endTurn: 0 }],
            },
        },
    ]);
    assert.equal(projected.length, 2);
    assert.equal(projected[0].id, 'a_half');
    assert.equal(projected[0].content, '后半段保留');
    assert.equal(projected[0].assistantSegments.length, 1);
    assert.equal(projected[1].id, 'cp_half');
});

test('frontend compaction retirement: triggers stay disabled and oversized history is not blocked before backend', async () => {
    assert.equal(isCompactionEnabled({ enableContextCompaction: true, enableVcpCompaction: true }), false);
    assert.equal(shouldCompactContext({ tokens: 900_000, limit: 100_000, settings: { enableContextCompaction: true } }), false);
    assert.equal(assertContextWithinLimit({ tokens: 900_000, limit: 100_000 }), undefined);

    const res = await preflightContextSend({
        context: { agentId: 'a1', topicId: 't1' },
        electronAPI: {},
        agentConfig: { contextTokenLimit: 500 },
        settings: { enableContextCompaction: true, enableVcpCompaction: true },
        history: [{ id: 'u1', role: 'user', content: '很长'.repeat(600) }],
        pendingMessage: { id: 'u2', role: 'user', content: '继续' },
    });
    assert.equal(res.shouldCompact, false);
    assert.ok(res.tokens > 500);
});

// ---------------------------------------------------------------------------
// Cross-turn omission: prose + explicit visible ink only, zero summaries
// ---------------------------------------------------------------------------

test('omitOrdinaryToolHistory drops ordinary FC batches and summaries while keeping prose and explicit visible ink blocks', () => {
    const pureReceipt = mkSummaryReceipt('ProjectForge 调用成功；ProjectForge 调用成功。');
    const visibleInk = mkInlineBlock('VAbility', '## V工程手册原文\n完整签名内容');
    const hiddenInk = mkInlineBlock('SecretTool', 'TOP_SECRET_HIDDEN_BODY', { hidden: true });
    const mixedReceipt = mkSummaryReceipt('VAbility 调用成功；SecretTool 调用成功。', {
        inlineBlocks: [visibleInk, hiddenInk],
    });

    const msg = {
        id: 'a_omit_mix',
        role: 'assistant',
        timestamp: 100,
        content: `先读手册${mixedReceipt}再查代码${pureReceipt}分析完毕`,
        assistantSegments: [
            { content: '先读手册', reasoning_content: 'r1' },
            {
                tool_calls: [
                    mkCall('c_va', 'VAbility', { get: 'V工程' }),
                    mkCall('c_sec', 'SecretTool', {}),
                ],
                reasoning_content: 'r2',
            },
            { content: mixedReceipt, receipt: true },
            { content: '再查代码' },
            {
                tool_calls: [
                    mkCall('c_rc', 'ProjectForge', { command: 'ReadCode', projectId: 'pyjck', path: 'src/x.js' }),
                    mkCall('c_ed', 'ProjectForge', { command: 'EditCode', projectId: 'pyjck', path: 'src/x.js' }),
                ],
            },
            {
                content: pureReceipt,
                receipt: true,
                tool_results: [
                    { tool_call_id: 'c_rc', content: 'export const x = 1;' },
                    { tool_call_id: 'c_ed', content: '## ✅ 已写入 · `src/x.js`\n- 批次 `b9001`' },
                ],
            },
            { content: '分析完毕' },
        ],
    };

    const expanded = expandHostedHistoryMessage(msg, { omitOrdinaryToolHistory: true });
    assert.deepEqual(expanded.map(m => m.role), ['assistant', 'user', 'assistant']);
    assert.equal(expanded[0].content, '先读手册');
    assert.ok(expanded[1].content.includes('V工程手册原文'), '显式未隐藏 ink 资料应独立以 user 角色保留');
    assert.ok(!expanded[1].content.includes('TOP_SECRET_HIDDEN_BODY'), '隐藏块不得泄露');
    assert.ok(!expanded[1].content.includes('[本轮工具调用摘要:]'), '显式 ink 块不得夹带旧版调用摘要');
    assert.equal(expanded[2].content, '再查代码分析完毕', '普通工具批次省略后原始播报与结语应完整保留且不生成空消息');

    const serialized = JSON.stringify(expanded);
    assert.ok(!serialized.includes('[历史工具行动'), '不得注入任何 [历史工具行动] 摘要');
    assert.ok(!serialized.includes('ProjectForge.EditCode'), '不得注入普通工具行动摘要');
    assert.ok(!serialized.includes('b9001'), '不得注入批次凭据文本摘要');
    assert.ok(expanded.every(m => !m.tool_calls && !m.tool_call_id && !('reasoning_content' in m)));

    const anchors = buildOutboundAnchors(expanded, { topicRef: 't_omit' });
    assert.equal(anchors[0].toolRep, 'none');
    assert.equal(anchors[1].toolRep, 'hosted_receipt');
    assert.equal(anchors[2].toolRep, 'none');
    assert.equal(anchors.some(a => a.toolRep === 'hosted_action_summary'), false);
});

test('omitOrdinaryToolHistory emits no empty message for tool-only bubbles and keeps attachments safely', () => {
    const pureReceipt = mkSummaryReceipt('ProjectForge 调用成功。');
    const toolOnlyMsg = {
        id: 'a_tool_only',
        role: 'assistant',
        content: pureReceipt,
        assistantSegments: [
            { tool_calls: [mkCall('c1', 'ProjectForge', { command: 'Query', projectId: 'pyjck' })] },
            { content: pureReceipt, receipt: true },
        ],
    };
    assert.deepEqual(expandHostedHistoryMessage(toolOnlyMsg, { omitOrdinaryToolHistory: true }), []);

    const withAttachment = {
        ...toolOnlyMsg,
        id: 'a_tool_att',
        attachments: [{ name: 'pic.png', type: 'image/png', src: 'file:///pic.png' }],
    };
    const expandedAtt = expandHostedHistoryMessage(withAttachment, { omitOrdinaryToolHistory: true });
    assert.equal(expandedAtt.length, 1);
    assert.equal(expandedAtt[0].role, 'assistant');
    assert.equal(expandedAtt[0].content, '');
    assert.equal(expandedAtt[0].attachments.length, 1);
});

test('assembleRequestMessages omits all ordinary hosted FC summaries across multiple turns', async () => {
    const receipt = mkSummaryReceipt('ProjectForge 调用成功；ProjectForge 调用成功。');
    const makeTurn = (id, pre, post) => ({
        id,
        role: 'assistant',
        content: `${pre}${receipt}${post}`,
        assistantSegments: [
            { content: pre },
            {
                tool_calls: [
                    mkCall(`${id}_q`, 'ProjectForge', { command: 'Query', projectId: 'pyjck' }),
                    mkCall(`${id}_e`, 'ProjectForge', { command: 'EditCode', projectId: 'pyjck', path: 'src/core.js' }),
                ],
            },
            {
                content: receipt,
                receipt: true,
                tool_results: [
                    { tool_call_id: `${id}_q`, content: 'ok' },
                    { tool_call_id: `${id}_e`, content: '## ✅ 已写入 · `src/core.js`\n- 批次 `b505`\n### Diff (+10 -2)' },
                ],
            },
            { content: post },
        ],
    });

    const history = [
        { id: 'u1', role: 'user', content: '查一下旧问题' },
        makeTurn('a1', '收到，先查一下。', '修好啦。'),
        { id: 'u2', role: 'user', content: '再看个新问题' },
        makeTurn('a2', '这就看看。', '搞定。'),
        { id: 'u3', role: 'user', content: '现在怎么样？' },
    ];

    const res = await assembleRequestMessages({
        electronAPI: {},
        agentConfig: { id: 'mingyue', systemPrompt: '核心设定' },
        history,
        context: { agentId: 'mingyue', topicId: 't-omit-e2e' },
        conversationSnapshot: mkSnapshot(true),
        tavernRules: [],
    });

    assert.deepEqual(res.messagesForVCP.map(m => m.role), ['system', 'user', 'assistant', 'user', 'assistant', 'user']);
    assert.equal(res.messagesForVCP[2].content[0].text, '收到，先查一下。修好啦。');
    assert.equal(res.messagesForVCP[4].content[0].text, '这就看看。搞定。');

    const serialized = JSON.stringify(res.messagesForVCP);
    assert.ok(!serialized.includes('[历史工具行动'));
    assert.ok(!serialized.includes('[本轮工具调用摘要:]'));
    assert.ok(!serialized.includes('VCP_TOOL_BATCH_START'));
    assert.ok(!serialized.includes('b505'));
    assert.ok(!serialized.includes('pyjck'));
    assert.equal(res.hostedNativeFc, 'vcptools-desc', '当轮原生 FC 执行能力必须保持开启');
});

test('preserveNativeFcHistory=true continues to replay intact native FC pairs untouched', async () => {
    const receipt = mkSummaryReceipt('ProjectForge 调用成功。');
    const history = [
        { id: 'u1', role: 'user', content: '查代码' },
        {
            id: 'a1',
            role: 'assistant',
            content: `先查${receipt}完成`,
            assistantSegments: [
                { content: '先查', reasoning_content: 'sig-1' },
                { tool_calls: [mkCall('c1', 'ProjectForge', { command: 'ReadCode', path: 'a.js' })], reasoning_content: 'sig-call' },
                { content: receipt, receipt: true, tool_results: [{ tool_call_id: 'c1', content: 'file body' }] },
                { content: '完成' },
            ],
        },
        { id: 'u2', role: 'user', content: '继续' },
    ];

    const res = await assembleRequestMessages({
        electronAPI: {},
        agentConfig: { id: 'mingyue', systemPrompt: '核心设定' },
        history,
        context: { agentId: 'mingyue', topicId: 't-native-keep' },
        conversationSnapshot: mkSnapshot(true),
        tavernRules: [],
        settings: { preserveNativeFcHistory: true },
    });

    assert.ok(res.messagesForVCP.some(m => Array.isArray(m.tool_calls) && m.tool_calls.length === 1));
    assert.ok(res.messagesForVCP.some(m => m.role === 'tool' && m.tool_call_id === 'c1'));
});

test('omitOrdinaryToolHistory respects batch boundary when an inline block contains malformed markers', () => {
    const brokenInner = '[[VCP调用结果信息汇总:\n- 工具名称: VAbility\n- 执行状态: ✅ SUCCESS\n- 返回内容: 正文里带 [[VCP调用结果信息汇总: 伪开头\nVCP调用结果结束]]';
    const goodSecond = mkInlineBlock('WebReadFile', '第二条真实资料');
    const receipt = mkSummaryReceipt('VAbility 调用成功；WebReadFile 调用成功。', {
        inlineBlocks: [brokenInner, goodSecond],
    });
    const msg = {
        id: 'a_boundary',
        role: 'assistant',
        content: `查资料${receipt}整理完毕`,
        assistantSegments: [
            { content: '查资料' },
            { tool_calls: [mkCall('c1', 'VAbility', { get: 'V工程' }), mkCall('c2', 'WebReadFile', { url: 'https://example.com' })] },
            { content: receipt, receipt: true },
            { content: '整理完毕' },
        ],
    };
    const expanded = expandHostedHistoryMessage(msg, { omitOrdinaryToolHistory: true });
    assert.deepEqual(expanded.map(m => m.role), ['assistant', 'user', 'assistant']);
    assert.ok(expanded[1].content.includes('第二条真实资料'), '未损坏的后续显式 ink 块应保留');
    assert.ok(!expanded[1].content.includes('[本轮工具调用摘要:]'));
    assert.equal(expanded[2].content, '整理完毕');
});
