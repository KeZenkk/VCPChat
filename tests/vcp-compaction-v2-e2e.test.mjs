import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
    createContextCompactionService,
    shouldCompactContext,
} from '../modules/chat/contextCompactionService.js';
import {
    effectiveContextHistory,
} from '../modules/chat/contextCompactionState.js';
import {
    compactionSettings,
} from '../modules/chat/contextCompactionPrompts.js';
import {
    resolveCompactionConfig,
    resolveCompactionBudget,
    planV2Compaction,
} from '../modules/chat/forgeCompaction/index.js';
import {
    expandHostedHistoryMessage,
} from '../modules/chat/hostedToolHistory.js';

const require = createRequire(import.meta.url);
const SettingsManager = require('../modules/utils/appSettingsManager.js');
const ProjectForgeService = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService.js');

function validCheckpointXml(goal = '完成压缩 v2 验收', current = '推进下一阶段', nextStep = '运行门禁测试') {
    return `<context_checkpoint>
<overall_goal>${goal}</overall_goal>
<active_constraints>
- 保持 history.json 无损，仅做阴影投影
</active_constraints>
<current_state>
- ${current}
</current_state>
<files_and_identifiers>
- modules/chat/forgeCompaction/index.js
</files_and_identifiers>
<decisions_and_rationale>
- 采用 Ingest × Sink 双账本统一架构
</decisions_and_rationale>
<failed_approaches>
- 无
</failed_approaches>
<open_threads>
- 1. ${nextStep}
</open_threads>
</context_checkpoint>`;
}

function makeHostedReceiptTurn(callId, toolName, argsObj, resultText, assistantNote = '执行步骤', status = '✅ SUCCESS') {
    const batchId = `batch_${callId}`;
    const fullArgs = { tool_name: toolName, ...argsObj };
    return [
        { content: assistantNote },
        {
            tool_calls: [
                {
                    id: callId,
                    type: 'function',
                    function: {
                        name: 'vcptools',
                        arguments: JSON.stringify(fullArgs),
                    },
                },
            ],
        },
        {
            receipt: true,
            content: [
                '',
                '<<<[ROLE_DIVIDE_USER]>>>',
                `<<<[VCP_TOOL_BATCH_START:${batchId}]>>>`,
                '[[VCP调用结果信息汇总:',
                `- 工具名称: ${toolName}`,
                `- 执行状态: ${status}`,
                `- 返回内容: ${resultText}`,
                'VCP调用结果结束]]',
                `<<<[VCP_TOOL_BATCH_END:${batchId}]>>>`,
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                '',
            ].join('\n'),
        },
    ];
}

function makeHostedAssistantBubble(id, segments) {
    return {
        id,
        role: 'assistant',
        content: segments.map(seg => seg?.content ?? '').join(''),
        assistantSegments: segments,
    };
}

function makeAuthority(historyRef) {
    return {
        async mutate(_scope, mutator) {
            const next = mutator(structuredClone(historyRef.items));
            historyRef.items = next;
            return { committed: true, history: structuredClone(historyRef.items) };
        },
    };
}

function expandProjectedMessages(messages, options) {
    return messages.flatMap(msg => expandHostedHistoryMessage(msg, options));
}

function assertToolPairingBalanced(apiMessages) {
    const pendingCallIds = new Set();
    for (const msg of apiMessages) {
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
                assert.ok(tc.id, 'assistant tool_call must carry id');
                pendingCallIds.add(tc.id);
            }
        } else if (msg.role === 'tool') {
            assert.ok(
                pendingCallIds.has(msg.tool_call_id),
                `orphan tool result detected for tool_call_id=${msg.tool_call_id}`
            );
            pendingCallIds.delete(msg.tool_call_id);
        }
    }
    assert.equal(pendingCallIds.size, 0, `unmatched assistant tool_calls remaining: ${[...pendingCallIds].join(',')}`);
}

test('Suite 1 [Mode A · V-Forge Todo T1/T2 + FC 配对守恒]：Genesis Pin 永驻、多跳半气泡遮蔽不断裂 FC 配对、T1 尾切 + T2 跨阶段折叠全绿', async () => {
    const pad = '源码分析与索引载荷_'.repeat(500);
    const historyRef = {
        items: [
            {
                id: 'u_genesis',
                role: 'user',
                content: '总任务：为 VCPChat 实现新一代 T1×T2 双轨压缩引擎并跑通全套单测，不许偷懒！',
            },
            {
                id: 'u_stage1_go',
                role: 'user',
                content: '开始阶段 #1 施工',
            },
            makeHostedAssistantBubble('a_stage1', [
                ...makeHostedReceiptTurn(
                    'call_pf_1',
                    'ProjectForge',
                    { command: 'UpdateTodos', projectId: 'pj000', doing: '#1' },
                    `## Todo 已更新 · demo（\`pj000\`）\n- 变更：#1→doing\n## Todo\n- [-] #1 核心规划器\n${pad}`,
                    '认领阶段 #1'
                ),
                ...makeHostedReceiptTurn(
                    'call_pf_2',
                    'ProjectForge',
                    { command: 'EditCode', projectId: 'pj000', path: 'modules/chat/forgeCompaction/index.js' },
                    `## ✅ 已写入 · \`modules/chat/forgeCompaction/index.js\`\n- 节点 \`n1001\` · 批次 \`b901\` · 工程 \`pj000\`\n${pad}`,
                    '写入核心规划器'
                ),
                ...makeHostedReceiptTurn(
                    'call_pf_3',
                    'ProjectForge',
                    { command: 'UpdateTodos', projectId: 'pj000', done: '#1' },
                    `## Todo 已更新 · demo（\`pj000\`）\n- 变更：#1→done\n## Todo\n- [x] #1 核心规划器\n- [-] #2 合龙 Service\n${pad}`,
                    '阶段 #1 结项转入 #2'
                ),
                ...makeHostedReceiptTurn(
                    'call_pf_4',
                    'ProjectForge',
                    { command: 'ReadCode', projectId: 'pj000', path: 'modules/chat/contextCompactionService.js' },
                    '阶段 #2 热尾读取片段（保留在活跃窗口）',
                    '开始侦察阶段 #2'
                ),
            ]),
        ],
    };

    const scope = { itemId: 'mingyue', itemType: 'agent', topicId: 't_mode_a' };
    const agentConfig = { id: 'mingyue', name: '溟月', contextTokenLimit: 1_000_000 };
    const settings = {
        enableContextCompaction: true,
        contextCompactionConfig: {
            models: {
                primary: 'main-compactor-v2',
                fallback: 'backup-compactor-v2',
                sidecar: 'fast-sidecar-mini',
            },
            thresholds: {
                minT1BellyTokens: 1000,
                recentTailMinTurns: 1,
                gainMinSavedTokens: 500,
                gainMinRatio: 0.1,
            },
        },
    };

    const attemptedModels = [];
    const service = createContextCompactionService({
        historyMutationAuthority: makeAuthority(historyRef),
        request: async ({ settings: reqSettings }) => {
            attemptedModels.push(reqSettings.contextCompactionModel);
            return validCheckpointXml('实现双轨压缩', '阶段 #1 已完成，正在推进 #2', '合龙 Service');
        },
    });

    // 1) T1 idle-todo-done fold
    const t1Result = await service.compact({
        scope,
        history: historyRef.items,
        settings,
        agentConfig,
        trigger: 'idle-todo-done',
        allowSkip: true,
    });
    assert.equal(Boolean(t1Result.skipped), false);
    assert.equal(attemptedModels[0], 'fast-sidecar-mini', 'T1 应优先路由到配置文件指定的轻量 sidecar 模型');

    const t1Checkpoint = historyRef.items.at(-1);
    assert.equal(t1Checkpoint.contextCompaction.version, 2);
    assert.equal(t1Checkpoint.contextCompaction.tier, 'T1');
    assert.equal(t1Checkpoint.contextCompaction.mode, 'forge-todo');

    // Genesis Pin must never be shadowed; a_stage1 should keep only turn 3 (call_pf_4) hot!
    const projectedAfterT1 = effectiveContextHistory(historyRef.items);
    assert.equal(projectedAfterT1[0].id, 'u_genesis', 'Genesis Pin 首条总指令必须永远置顶保留');
    const retainedAssistant = projectedAfterT1.find(m => m.id === 'a_stage1');
    assert.ok(retainedAssistant, '含热尾 turn 的多跳消息应保留未遮蔽的尾部 turn');

    const sealedCallIds = [];
    const reconstructedAfterT1 = expandProjectedMessages(
        projectedAfterT1.filter(m => !m.contextCompaction),
        { onSealedCalls: calls => sealedCallIds.push(...calls.map(tc => tc.id)) }
    );
    assertToolPairingBalanced(reconstructedAfterT1);
    assert.deepEqual(sealedCallIds, ['call_pf_4'], '前 3 跳已遮蔽、仅第 4 跳热尾保留且封口回执完整');
    assert.ok(
        reconstructedAfterT1.some(m => m.role === 'user' && String(m.content || '').includes('batch_call_pf_4')),
        '第 4 跳封口回执应作为 user 消息完整回放'
    );
    assert.ok(
        !reconstructedAfterT1.some(m => String(m.content || '').includes('batch_call_pf_1')),
        '前 3 跳已遮蔽回执不应再出现在出站回放中'
    );

    // 2) Push Stage #2 heavy work + Stage #3 hot tail and trigger T2 budget-auto collapse across T1 checkpoint
    historyRef.items.push(
        { id: 'u_followup', role: 'user', content: '继续把阶段 #2 大文件扫描做完' },
        makeHostedAssistantBubble('a_stage2', [
            ...makeHostedReceiptTurn(
                'call_pf_5',
                'ProjectForge',
                { command: 'EditCode', projectId: 'pj000', path: 'modules/chat/contextCompactionService.js' },
                `## ✅ 已写入 · \`modules/chat/contextCompactionService.js\`\n- 节点 \`n1002\` · 批次 \`b902\` · 工程 \`pj000\`\n${pad}\n${pad}`,
                `阶段 #2 重型扫描结果\n${pad}\n${pad}`
            ),
        ]),
        { id: 'u_stage3_go', role: 'user', content: '进入阶段 #3 热尾核验' },
        makeHostedAssistantBubble('a_stage3_tail', [
            ...makeHostedReceiptTurn(
                'call_pf_6',
                'ProjectForge',
                { command: 'ReadCode', projectId: 'pj000', path: 'modules/chatManager.js' },
                '最新一跳热尾侦察',
                '热尾保留'
            ),
        ])
    );

    const t2Settings = {
        ...settings,
        contextCompactionConfig: {
            ...settings.contextCompactionConfig,
            thresholds: {
                ...settings.contextCompactionConfig.thresholds,
                hostedFcAutoCapTokens: 3000,
                recentTailMinTurns: 1,
            },
        },
    };
    attemptedModels.length = 0;
    const t2Result = await service.compact({
        scope,
        history: historyRef.items,
        settings: t2Settings,
        agentConfig,
        trigger: 'budget-auto',
        allowSkip: true,
    });
    assert.equal(Boolean(t2Result.skipped), false);
    assert.equal(attemptedModels[0], 'main-compactor-v2', 'T2 跨阶段整合应路由到 primary 压缩模型');
    assert.equal(historyRef.items.at(-1).contextCompaction.tier, 'T2');

    const projectedAfterT2 = effectiveContextHistory(historyRef.items);
    assert.equal(projectedAfterT2[0].id, 'u_genesis', 'T2 折叠后 Genesis Pin 依然排在首位');
    const visibleCheckpoints = projectedAfterT2.filter(m => m.contextCompaction);
    assert.equal(visibleCheckpoints.length, 1, 'T2 检查点应遮蔽旧 T1 检查点，出站仅剩唯一最新检查点');
    assertToolPairingBalanced(expandProjectedMessages(projectedAfterT2.filter(m => !m.contextCompaction)));
});

test('Suite 2 [Mode B · 无 Todo 心流锁 ::compact 主动封箱 + 虚拟事件流锚点 + 4K 暂缓 + 硬上限兜底]', async () => {
    const compactShell = '[[Flowlock::NextPrompt::compact]]继续调研下一个仓库[[/Flowlock::NextPrompt]]';
    const smallHistory = [
        { id: 'u_flow_root', role: 'user', content: '开启心流锁：调研 GitHub 上 5 个主流 Agent 压缩框架并写入 DailyNote。' },
        makeHostedAssistantBubble('a_flow_r1', [
            ...makeHostedReceiptTurn(
                'call_web_1',
                'DoubaoSearch',
                { query: 'agent context compaction github' },
                '搜索命中 https://github.com/openai/codex 等仓库摘要（短内容不足 4K）',
                '首轮检索'
            ),
            { content: `已完成第 1 个仓库粗看。\n${compactShell}` },
        ]),
    ];

    const cfg = {
        enableContextCompaction: true,
        contextCompactionConfig: {
            models: { primary: 'flow-compactor' },
            thresholds: {
                minFlowlockCompactTokens: 4000,
                hostedFcAutoCapTokens: 12000,
                flowlockFallbackTailRounds: 2,
                gainMinSavedTokens: 500,
                gainMinRatio: 0.1,
            },
        },
    };

    // 1) Below 4K -> defer without LLM call
    const deferredPlan = planV2Compaction(smallHistory, { settings: cfg, flowlock: true, limit: 1_000_000 });
    assert.equal(deferredPlan.action, 'skip');
    assert.equal(deferredPlan.reason, 'flowlock-below-min');

    // 2) Accumulate Round 2 > 4K with Ingest (WebFetch) + Sink (DailyNoteWrite) + ::compact
    const heavyWebPayload = 'DeepWiki 与源码摘录详细分析段落_'.repeat(700);
    const flowHistoryRef = {
        items: [
            ...structuredClone(smallHistory),
            { id: 'u_cont_1', role: 'user', content: '请继续调研并沉淀笔记' },
            makeHostedAssistantBubble('a_flow_r2', [
                ...makeHostedReceiptTurn(
                    'call_fetch_2',
                    'WebFetch',
                    { url: 'https://docs.example.com/compaction-architecture' },
                    heavyWebPayload,
                    '抓取架构文档'
                ),
                ...makeHostedReceiptTurn(
                    'call_diary_2',
                    'DailyNoteWrite',
                    { folder: '溟月的开发', title: '压缩框架对比调研', content: '已沉淀核心结论' },
                    '日记写入成功：溟月的开发/2026-12-01-压缩框架对比调研.txt',
                    '沉淀外部 Sink 锚点'
                ),
                { content: `本轮已完成外部资料抓取并写入日记，现主动封箱压缩！\n${compactShell}` },
            ]),
            { id: 'u_cont_2', role: 'user', content: '请继续对比第 3 个仓库（此条在 ::compact 之后应原样保留）' },
        ],
    };

    let capturedCompactionPrompt = '';
    const flowService = createContextCompactionService({
        historyMutationAuthority: makeAuthority(flowHistoryRef),
        request: async ({ customMessages }) => {
            capturedCompactionPrompt = JSON.stringify(customMessages);
            return validCheckpointXml(
                '调研 5 个压缩框架并写日记',
                '已完成前 2 个仓库调研并落盘 DailyNote',
                '继续第 3 个仓库'
            );
        },
    });

    const compactRes = await flowService.compact({
        scope: { itemId: 'mingyue', itemType: 'agent', topicId: 't_mode_b' },
        history: flowHistoryRef.items,
        settings: cfg,
        agentConfig: { id: 'mingyue', contextTokenLimit: 1_000_000 },
        flowlock: true,
        trigger: 'flowlock-compact',
        allowSkip: true,
    });
    assert.equal(Boolean(compactRes.skipped), false);
    assert.match(capturedCompactionPrompt, /docs\.example\.com\/compaction-architecture/);
    assert.match(capturedCompactionPrompt, /压缩框架对比调研/);

    const projectedFlow = effectiveContextHistory(flowHistoryRef.items);
    assert.equal(projectedFlow[0].id, 'u_flow_root', '心流总目标 Genesis Pin 永久保留');
    assert.ok(projectedFlow.some(m => m.id === 'u_cont_2'), '::compact 封箱点之后的新消息原样保留');
    assert.ok(!projectedFlow.some(m => m.id === 'a_flow_r1' || m.id === 'a_flow_r2'), '已封箱心流重载荷轮次已被遮蔽');
    for (const msg of projectedFlow) {
        assert.ok(!String(msg.content || '').includes('Flowlock::NextPrompt'), '出站投影不得残留 Flowlock::NextPrompt 控制外壳');
    }

    // 3) Hard fallback when Agent forgets ::compact and exceeds hostedFcAutoCapTokens
    const runawayPayload = '超长日志爬虫载荷段落_'.repeat(2400);
    const runawayHistory = [
        { id: 'u_runaway_root', role: 'user', content: '持续爬取分析日志' },
        { id: 'a_r1', role: 'assistant', content: `第 1 轮日志_${runawayPayload}` },
        { id: 'u_r2', role: 'user', content: '继续第 2 轮' },
        { id: 'a_r2', role: 'assistant', content: `第 2 轮日志_${runawayPayload}` },
        { id: 'u_r3', role: 'user', content: '继续第 3 轮' },
        { id: 'a_r3', role: 'assistant', content: '第 3 轮热尾 A（最近 2 轮保留）' },
        { id: 'u_r4', role: 'user', content: '继续第 4 轮' },
        { id: 'a_r4', role: 'assistant', content: '第 4 轮热尾 B（最近 2 轮保留）' },
    ];
    const fallbackPlan = planV2Compaction(runawayHistory, { settings: cfg, flowlock: true, limit: 1_000_000 });
    assert.equal(fallbackPlan.action, 'compact');
    assert.equal(fallbackPlan.trigger, 'budget-auto');
    const shadowedIds = new Set(fallbackPlan.shadowedSpans.map(s => s.messageId));
    assert.equal(shadowedIds.has('u_runaway_root'), false, 'Genesis Pin 不遮蔽');
    assert.equal(shadowedIds.has('a_r1'), true, '早期超预算轮次被兜底压缩');
    assert.equal(shadowedIds.has('a_r3'), false, '最近第 2 闭环轮热尾保留');
    assert.equal(shadowedIds.has('a_r4'), false, '最近第 1 闭环轮热尾保留');
});

test('Suite 3 [独立配置文件 AppData/contextCompaction.config.json · 自动播种、热重载、模型主备回退与 settings.json 纯净隔离]', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-compaction-cfg-'));
    try {
        const settingsPath = path.join(tmpDir, 'settings.json');
        const compactionConfigPath = path.join(tmpDir, 'contextCompaction.config.json');
        await fs.writeFile(settingsPath, JSON.stringify({
            enableContextCompaction: true,
            contextCompactionModel: '',
            contextCompactionFallbackModel: '',
        }, null, 2));

        const manager = new SettingsManager(settingsPath);
        const loaded1 = await manager.readSettings({ fresh: true });
        assert.ok(loaded1.contextCompactionConfig, '首次读取应自动播种并挂载 contextCompactionConfig');
        const seededStat = await fs.stat(compactionConfigPath);
        assert.ok(seededStat.size > 50, '磁盘应自动生成默认 contextCompaction.config.json');

        // Edit contextCompaction.config.json on disk to set custom models & custom thresholds
        await new Promise(resolve => setTimeout(resolve, 25));
        await fs.writeFile(compactionConfigPath, JSON.stringify({
            schemaVersion: 2,
            models: {
                primary: 'broken-primary-model',
                fallback: 'reliable-fallback-model',
                sidecar: 'tiny-sidecar-model',
                preferFileModels: true,
            },
            thresholds: {
                autoCompactRatio: 0.6,
                hostedFcAutoCapTokens: 42000,
                minFlowlockCompactTokens: 2500,
                minT1BellyTokens: 1800,
                gainMinSavedTokens: 400,
                gainMinRatio: 0.1,
            },
            circuitBreaker: {
                failureThreshold: 2,
                cooldownMs: 60000,
            },
        }, null, 2));

        const loaded2 = await manager.readSettings();
        assert.equal(loaded2.contextCompactionConfig.thresholds.hostedFcAutoCapTokens, 42000, 'mtime 变化后应自动热重载新阈值');
        const resolved = compactionSettings(loaded2);
        assert.equal(resolved.model, 'broken-primary-model');
        assert.equal(resolved.fallbackModel, 'reliable-fallback-model');
        assert.equal(resolved.sidecarModel, 'tiny-sidecar-model');

        const budget = resolveCompactionBudget({ limit: 100000, hasHostedFcActivity: true, settings: loaded2 });
        assert.equal(budget.baseAutoTokens, 60000, 'autoCompactRatio=0.6 生效');
        assert.equal(budget.autoCompactTokens, 42000, 'hostedFcAutoCapTokens=42000 生效');
        assert.equal(
            shouldCompactContext(
                [
                    { id: 'u1', role: 'user', content: '任务' },
                    makeHostedAssistantBubble(
                        'a1',
                        makeHostedReceiptTurn('c1', 'ProjectForge', { command: 'ReadCode' }, '长文本工具读取结果载荷_'.repeat(10000))
                    ),
                    { id: 'u2', role: 'user', content: '继续' },
                ],
                { contextTokenLimit: 100000, systemPrompt: '' },
                '下一步',
                { settings: loaded2 }
            ),
            true,
            'shouldCompactContext 应按配置文件的 42000 阈值触发压缩'
        );

        // Verify writeSettings strips transient contextCompactionConfig from settings.json
        await manager.writeSettings(loaded2);
        const rawSettingsDisk = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
        assert.equal('contextCompactionConfig' in rawSettingsDisk, false, 'settings.json 持久层不得混入独立配置文件镜像字段');

        // Verify primary -> fallback automatic failover using models from contextCompaction.config.json
        const heavy = '长对话历史内容_'.repeat(1200);
        const historyRef = {
            items: [
                { id: 'u_cfg', role: 'user', content: '测试主备模型故障切换' },
                { id: 'a_cfg_1', role: 'assistant', content: heavy },
                { id: 'u_cfg_2', role: 'user', content: '第二轮补充' },
                { id: 'a_cfg_2', role: 'assistant', content: heavy },
            ],
        };
        const attemptedModels = [];
        const svc = createContextCompactionService({
            historyMutationAuthority: makeAuthority(historyRef),
            request: async ({ settings: reqSettings }) => {
                attemptedModels.push(reqSettings.contextCompactionModel);
                if (reqSettings.contextCompactionModel === 'broken-primary-model') {
                    throw new Error('HTTP 503 upstream overloaded');
                }
                return validCheckpointXml();
            },
        });
        await svc.compact({
            scope: { itemId: 'mingyue', itemType: 'agent', topicId: 't_cfg' },
            history: historyRef.items,
            settings: loaded2,
            agentConfig: { id: 'mingyue', contextTokenLimit: 100000 },
            trigger: 'manual',
            engine: 'v2',
        });
        assert.deepEqual(attemptedModels, ['broken-primary-model', 'reliable-fallback-model']);
        assert.ok(historyRef.items.at(-1).contextCompaction, '备用模型成功返回后已落盘检查点');
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

test('Suite 4 [反鬼打墙 · NO_GAIN 指纹记忆零请求跳过 + RouteBreaker 连续失败熔断冷却]', async () => {
    const scope = { itemId: 'mingyue', itemType: 'agent', topicId: 't_nogain' };
    const agentConfig = { id: 'mingyue', contextTokenLimit: 3000 };
    const settings = {
        enableContextCompaction: true,
        contextCompactionConfig: {
            models: { primary: 'strict-gain-model' },
            thresholds: {
                autoCompactRatio: 0.5,
                gainMinSavedTokens: 50000, // 故意抬高收益地板触发 NO_GAIN
                gainMinRatio: 0.95,
                recentTailMinTurns: 0,
            },
        },
    };
    const historyRef = {
        items: [
            { id: 'u1', role: 'user', content: '固定任务' },
            { id: 'u2', role: 'user', content: '补充上下文' },
            { id: 'a1', role: 'assistant', content: '中等长度内容_'.repeat(1000) },
        ],
    };
    let llmCalls = 0;
    const svc = createContextCompactionService({
        historyMutationAuthority: makeAuthority(historyRef),
        request: async () => {
            llmCalls += 1;
            return validCheckpointXml();
        },
    });

    const first = await svc.compact({
        scope,
        history: historyRef.items,
        settings,
        agentConfig,
        trigger: 'budget-auto',
        allowSkip: true,
    });
    assert.equal(first.skipped, true);
    assert.equal(llmCalls, 1);

    // Second attempt on identical range MUST skip immediately in planner with zero new LLM calls
    const second = await svc.compact({
        scope,
        history: historyRef.items,
        settings,
        agentConfig,
        trigger: 'budget-auto',
        allowSkip: true,
    });
    assert.equal(second.skipped, true);
    assert.equal(second.reason, 'no-gain-memory');
    assert.equal(llmCalls, 1, 'NO_GAIN 记忆命中时严禁重复请求压缩模型');

    // RouteBreaker opens after 2 consecutive model failures and blocks 3rd call without hitting upstream
    const normalSettings = resolveCompactionConfig({
        settings: { enableContextCompaction: true },
        fileConfig: {
            models: { primary: 'flaky-route' },
            thresholds: { gainMinSavedTokens: 100, gainMinRatio: 0.05, recentTailMinTurns: 0 },
            circuitBreaker: { failureThreshold: 2, cooldownMs: 120000 },
        },
    });
    const bigHistoryRef = {
        items: [
            { id: 'u1', role: 'user', content: '起点' },
            { id: 'a1', role: 'assistant', content: '可压缩大数据块_'.repeat(800) },
        ],
    };
    let flakyCalls = 0;
    const breakerSvc = createContextCompactionService({
        historyMutationAuthority: makeAuthority(bigHistoryRef),
        request: async () => {
            flakyCalls += 1;
            throw new Error('upstream timeout');
        },
    });
    const brkSettings = {
        enableContextCompaction: true,
        contextCompactionConfig: {
            models: normalSettings.models,
            thresholds: normalSettings.thresholds,
            circuitBreaker: normalSettings.circuitBreaker,
        },
    };
    const brkScope = { itemId: 'mingyue', itemType: 'agent', topicId: 't_brk' };

    await assert.rejects(() => breakerSvc.compact({
        scope: brkScope, history: bigHistoryRef.items, settings: brkSettings, agentConfig, trigger: 'manual', engine: 'v2',
    }));
    await assert.rejects(() => breakerSvc.compact({
        scope: brkScope, history: bigHistoryRef.items, settings: brkSettings, agentConfig, trigger: 'manual', engine: 'v2',
    }));
    assert.equal(flakyCalls, 2);

    await assert.rejects(
        () => breakerSvc.compact({
            scope: brkScope, history: bigHistoryRef.items, settings: brkSettings, agentConfig, trigger: 'manual', engine: 'v2',
        }),
        /熔断冷却期/
    );
    assert.equal(flakyCalls, 2, '熔断器打开期间不应继续打爆上游模型接口');
});

test('Suite 5 [无损历史与 ProjectForge ReadCompacted / SearchCompacted / ListCompacted 端到端逃生舱回读]', async () => {
    const tmpAppData = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-appdata-archive-'));
    try {
        const secretToken = 'ARCHIVE_SECRET_ANCHOR_99421';
        const historyRef = {
            items: [
                { id: 'u_init', role: 'user', content: '排查支付网关签名错误' },
                makeHostedAssistantBubble('a_deep_trace', [
                    ...makeHostedReceiptTurn(
                        'call_arch_1',
                        'ProjectForge',
                        { command: 'ReadCode', path: 'gateway/hmac.js', query: 'HMAC_ROTATION_KEY_V3' },
                        `88 | const key = "${secretToken}";\n` + '上下文_'.repeat(500),
                        `定位到签名密钥常量 ${secretToken} 位于 gateway/hmac.js:88。`
                    ),
                ]),
                { id: 'u_latest', role: 'user', content: '开始修复并补单测' },
            ],
        };

        const svc = createContextCompactionService({
            historyMutationAuthority: makeAuthority(historyRef),
            request: async () => validCheckpointXml('修复网关签名', '已定位 hmac.js', '编写回归单测'),
        });

        await svc.compact({
            scope: { itemId: 'mingyue', itemType: 'agent', topicId: 'topic_escape' },
            history: historyRef.items,
            settings: {
                enableContextCompaction: true,
                contextCompactionConfig: {
                    models: { primary: 'arch-compactor' },
                    thresholds: { gainMinSavedTokens: 100, gainMinRatio: 0.05, recentTailMinTurns: 0 },
                },
            },
            agentConfig: { id: 'mingyue', contextTokenLimit: 100000 },
            throughMessageId: 'a_deep_trace',
            trigger: 'manual',
            engine: 'v2',
        });

        // Write intact history.json into AppData/<agentId>/topics/<topicId>/history.json
        const topicDir = path.join(tmpAppData, 'mingyue', 'topics', 'topic_escape');
        await fs.mkdir(topicDir, { recursive: true });
        const historyPath = path.join(topicDir, 'history.json');
        await fs.writeFile(historyPath, JSON.stringify(historyRef.items, null, 2), 'utf8');

        // Confirm outbound projection hides a_deep_trace while history.json retains 100% raw segments
        const outbound = effectiveContextHistory(historyRef.items);
        assert.equal(outbound.some(m => m.id === 'a_deep_trace'), false, '出站上下文已遮蔽 a_deep_trace');
        const diskRaw = JSON.parse(await fs.readFile(historyPath, 'utf8'));
        assert.equal(diskRaw.find(m => m.id === 'a_deep_trace').assistantSegments.length, 3, '磁盘原文与 assistantSegments 100% 无损');

        const execCtx = { appDataDir: tmpAppData, agentId: 'mingyue', topicId: 'topic_escape' };
        const textOf = res => res?.content?.[0]?.text || '';

        // 1) ListCompacted
        const listRes = await ProjectForgeService.processToolCall({ command: 'ListCompacted' }, execCtx);
        assert.match(textOf(listRes), /a_deep_trace/);

        // 2) SearchCompacted (matches both text secret AND native FC tool_calls argument!)
        const searchTextRes = await ProjectForgeService.processToolCall({
            command: 'SearchCompacted',
            query: secretToken,
        }, execCtx);
        assert.match(textOf(searchTextRes), /a_deep_trace/);
        assert.match(textOf(searchTextRes), new RegExp(secretToken));

        const searchToolArgRes = await ProjectForgeService.processToolCall({
            command: 'SearchCompacted',
            query: 'HMAC_ROTATION_KEY_V3',
        }, execCtx);
        assert.match(textOf(searchToolArgRes), /a_deep_trace/, 'SearchCompacted 应能命中被遮蔽原生 FC tool_calls 里的参数');

        // 3) ReadCompacted
        const readRes = await ProjectForgeService.processToolCall({
            command: 'ReadCompacted',
            messageId: 'a_deep_trace',
        }, execCtx);
        assert.match(textOf(readRes), new RegExp(secretToken));
        assert.match(textOf(readRes), /原生 FC 工具调用（1）：vcptools/);

        // 4) Security boundary: reject paths outside AppData!
        const outsidePath = path.join(os.tmpdir(), 'evil-outside-dir', 'history.json');
        const deniedRes = await ProjectForgeService.processToolCall(
            { command: 'ReadCompacted', historyPath: outsidePath },
            execCtx
        );
        assert.equal(deniedRes.status, 'error');
        assert.match(deniedRes.error || '', /拒绝越界访问/);
    } finally {
        await ProjectForgeService.cleanup();
        await fs.rm(tmpAppData, { recursive: true, force: true });
    }
});
