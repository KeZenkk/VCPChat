import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import {
    FORCE_REINCARNATE_TOKENS,
    PRESSURE_RING_CIRCUMFERENCE,
    computeContextPressureSnapshot,
    computePromptCacheStats,
    estimateDraftTokens,
    formatCacheHitPercent,
    formatPressurePercent,
    formatTokenCount,
    mountComposerContextPressure,
    resolvePressureLevel,
} from '../modules/renderer/composerContextPressure.js';
import { createContextCompactionService, isCompactionEnabled } from '../modules/chat/contextCompactionService.js';
import { projectVersion2History } from '../modules/chat/contextCompactionState.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

test('formatTokenCount / formatPressurePercent / estimateDraftTokens 纯函数契约', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(-12), '0');
    assert.equal(formatTokenCount(842), '842');
    assert.equal(formatTokenCount(12400), '12.4K');
    assert.equal(formatTokenCount(10000), '10K');
    assert.equal(formatTokenCount(370400), '370K');
    assert.equal(formatTokenCount(1_000_000), '1M');
    assert.equal(formatTokenCount(1_250_000), '1.25M');

    assert.equal(formatPressurePercent(0), '0%');
    assert.equal(formatPressurePercent(0.004), '<1%');
    assert.equal(formatPressurePercent(0.004, { precise: true }), '0.4%');
    assert.equal(formatPressurePercent(0.376), '38%');
    assert.equal(formatPressurePercent(0.376, { precise: true }), '37.6%');
    assert.equal(formatPressurePercent(1.04), '104%');

    const draftPlain = estimateDraftTokens({ text: 'hello world' });
    assert.ok(draftPlain > 0);
    const draftWithImage = estimateDraftTokens({
        text: '看图',
        attachments: [
            { name: 'shot.png', type: 'image/png' },
            { name: 'doc.txt', extractedText: 'abcdefghi', imageFrames: [{}, {}] },
        ],
    });
    assert.ok(draftWithImage >= 765 * 3, '应包含图片与多帧视频截图的定额 token 估算');
});

test('resolvePressureLevel: 色阶判定覆盖空闲/健康/黄灯/高压/临界/无上限与开关联动', () => {
    assert.equal(resolvePressureLevel({ hasConversation: false, totalTokens: 50000, limit: 100000 }), 'idle');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 0, limit: 100000 }), 'cool');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 20000, limit: null }), 'unbounded');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 40000, limit: 100000 }), 'cool');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 52000, limit: 100000 }), 'warm');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 75000, limit: 100000 }), 'high');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 90000, limit: 100000 }), 'critical');

    // 1M 窗口 + 350K 自动压缩 + 390K 强制重生线
    assert.equal(FORCE_REINCARNATE_TOKENS, 390_000);
    assert.equal(resolvePressureLevel({
        hasConversation: true,
        totalTokens: 260_000,
        limit: 1_000_000,
        remindTokens: 260_000,
        autoCompactTokens: 350_000,
        compactionEnabled: true,
    }), 'warm');
    assert.equal(resolvePressureLevel({
        hasConversation: true,
        totalTokens: 360_000,
        limit: 1_000_000,
        remindTokens: 260_000,
        autoCompactTokens: 350_000,
        compactionEnabled: true,
    }), 'high');
    assert.equal(resolvePressureLevel({
        hasConversation: true,
        totalTokens: 360_000,
        limit: 1_000_000,
        remindTokens: 260_000,
        autoCompactTokens: 350_000,
        compactionEnabled: false,
    }), 'warm');
    assert.equal(resolvePressureLevel({
        hasConversation: true,
        totalTokens: 390_000,
        limit: 1_000_000,
        remindTokens: 260_000,
        autoCompactTokens: 350_000,
        compactionEnabled: true,
    }), 'critical');
    assert.equal(resolvePressureLevel({
        hasConversation: true,
        totalTokens: 395_000,
        limit: 1_000_000,
        remindTokens: 260_000,
        autoCompactTokens: 350_000,
        compactionEnabled: false,
    }), 'critical');
});

test('computeContextPressureSnapshot: 锚定上游 usage、叠加草稿/流式增量、隔离跨话题并识别托管 FC 封顶', () => {
    const idleSnap = computeContextPressureSnapshot({ selectedItem: null, topicId: null });
    assert.equal(idleSnap.hasConversation, false);
    assert.equal(idleSnap.level, 'idle');
    assert.equal(idleSnap.badgeText, '--');
    assert.equal(idleSnap.canCompact, false);

    const agent = {
        id: 'agent-mingyue',
        type: 'agent',
        name: '溟月',
        config: {
            systemPrompt: '你是溟月',
            contextTokenLimit: 1_000_000,
        },
    };
    const history = [
        { id: 'u1', role: 'user', content: '帮我查代码' },
        {
            id: 'a1',
            role: 'assistant',
            content: '已查完',
            assistantSegments: [
                {
                    content: '',
                    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'vcptools', arguments: '{}' } }],
                },
            ],
            contextUsage: { inputTokens: 348_000, prefixEstimate: 1_000 },
        },
        { id: 'u2', role: 'user', content: '继续分析' },
    ];

    const snap = computeContextPressureSnapshot({
        selectedItem: agent,
        topicId: 'topic-1',
        history,
        settings: { enableVcpCompaction: true },
        draft: { text: '这是一段新输入的测试草稿', attachments: [{ name: 'a.png', type: 'image/png' }] },
        liveStream: {
            active: true,
            itemId: 'agent-mingyue',
            topicId: 'topic-1',
            messageId: 'a2',
            text: '正在实时流式输出中'.repeat(600),
        },
    });

    assert.equal(snap.hasConversation, true);
    assert.equal(snap.source, 'provider_usage');
    assert.equal(snap.hostedFc, false);
    assert.equal(snap.autoCompactTokens, null);
    assert.equal(snap.hostedFcCapTokens, null);
    assert.equal(snap.isStreaming, true);
    assert.ok(snap.liveStreamTokens > 3000);
    assert.ok(snap.draftTokens >= 765);
    assert.ok(snap.totalTokens > 350_000);
    assert.equal(snap.level, 'warm');
    assert.equal(snap.localAutoCompactionEnabled, false);
    assert.equal(snap.canCompact, false, '流式回复期间不可触发手动后端压缩');
    assert.match(snap.compactDisabledReason, /当前回复结束/);

    // 跨话题流式数据不应污染当前话题
    const otherTopicSnap = computeContextPressureSnapshot({
        selectedItem: agent,
        topicId: 'topic-1',
        history,
        settings: { enableVcpCompaction: true },
        liveStream: {
            active: true,
            itemId: 'agent-mingyue',
            topicId: 'topic-other',
            messageId: 'a99',
            text: '别的槽位很长'.repeat(5000),
        },
    });
    assert.equal(otherTopicSnap.isStreaming, false);
    assert.equal(otherTopicSnap.liveStreamTokens, 0);
    assert.equal(otherTopicSnap.canCompact, true, '空闲单聊且总开关开启时允许触发后端压缩');
    assert.equal(otherTopicSnap.compactDisabledReason, '');

    // 高缓存命中 + 低水位时给出轻提醒（不禁用）
    const hotCacheSnap = computeContextPressureSnapshot({
        selectedItem: agent,
        topicId: 'topic-1',
        history: [
            { id: 'u1', role: 'user', content: 'hi' },
            { id: 'a1', role: 'assistant', content: 'ok', contextUsage: { inputTokens: 219_000, cachedInputTokens: 215_000 } },
        ],
        settings: { enableVcpCompaction: true },
    });
    assert.equal(hotCacheSnap.canCompact, true);
    assert.equal(hotCacheSnap.highCacheWarning, true);

    // 群聊支持显示压力且保持不可手动压缩
    const groupSnap = computeContextPressureSnapshot({
        selectedItem: { id: 'g1', type: 'group', name: '开发群', config: {} },
        topicId: 'gt1',
        history: [{ id: 'gu1', role: 'user', content: '大家好'.repeat(100) }],
        settings: { enableVcpCompaction: true },
    });
    assert.equal(groupSnap.level, 'unbounded');
    assert.equal(groupSnap.canCompact, false);

    // 达到 390K 强制重生线时升级为深红「强制重生」
    const reincarnateSnap = computeContextPressureSnapshot({
        selectedItem: agent,
        topicId: 'topic-1',
        history: [
            { id: 'u1', role: 'user', content: '长对话' },
            { id: 'a1', role: 'assistant', content: '回复', contextUsage: { inputTokens: 392_000 } },
        ],
        settings: { enableVcpCompaction: true },
    });
    assert.equal(reincarnateSnap.reincarnateTokens, 390_000);
    assert.equal(reincarnateSnap.reincarnateReached, true);
    assert.equal(reincarnateSnap.level, 'critical');
    assert.equal(reincarnateSnap.levelLabel, '强制重生');

    // 总开关关闭时提示后端压缩已关闭
    const disabledSnap = computeContextPressureSnapshot({
        selectedItem: agent,
        topicId: 'topic-1',
        history,
        settings: { enableVcpCompaction: false },
    });
    assert.equal(disabledSnap.compactionEnabled, false);
    assert.equal(disabledSnap.canCompact, false);
    assert.match(disabledSnap.compactDisabledReason, /总开关已关闭/);
});

test('mountComposerContextPressure: 环弧更新、详情浮卡交互、手动压缩、流式增长与 dispose 卸载', async () => {
    const dom = new JSDOM(`<!doctype html><body>
        <div class="chat-input-card">
            <textarea id="messageInput"></textarea>
            <div class="chat-input-actions">
                <button id="contextPressureBtn" class="chat-context-pressure-button" type="button" aria-haspopup="dialog" aria-expanded="false">
                    <svg class="vcp-pressure-ring-svg" viewBox="0 0 24 24">
                        <circle class="vcp-pressure-ring-track" cx="12" cy="12" r="8" />
                        <circle class="vcp-pressure-ring-progress" cx="12" cy="12" r="8" />
                        <circle class="vcp-pressure-ring-core" cx="12" cy="12" r="2.6" />
                    </svg>
                    <span class="vcp-pressure-badge">--</span>
                </button>
            </div>
        </div>
        <div id="outsideArea"></div>
    </body>`, { url: 'https://vcp.local/' });

    const { window } = dom;
    const { document } = window;
    const card = document.querySelector('.chat-input-card');
    const button = document.getElementById('contextPressureBtn');
    const input = document.getElementById('messageInput');
    const outside = document.getElementById('outsideArea');

    let selectedItem = {
        id: 'agent-1',
        type: 'agent',
        name: '溟月',
        config: { systemPrompt: 'sys', contextTokenLimit: 100_000 },
    };
    let topicId = 'topic-a';
    let history = [
        { id: 'm1', role: 'user', content: '测试输入' },
        { id: 'm2', role: 'assistant', content: '回复', contextUsage: { inputTokens: 60_000 } },
    ];
    let settings = { enableVcpCompaction: true };
    let compactCalls = 0;
    let resolveCompact = null;
    let failCompact = false;
    const notices = [];
    let convWatcher = null;
    let externalSettingsCb = null;

    const controller = mountComposerContextPressure({
        button,
        composerCard: card,
        input,
        getSelectedItem: () => selectedItem,
        getTopicId: () => topicId,
        getHistory: () => history,
        getSettings: () => settings,
        getAttachments: () => [],
        onCompact: async (opts) => {
            compactCalls += 1;
            assert.equal(opts?.trigger, 'manual');
            assert.equal(opts?.tier, 'T2');
            if (failCompact) {
                failCompact = false;
                throw new Error('压缩服务暂不可用');
            }
            await new Promise((resolve) => { resolveCompact = resolve; });
            history = [
                {
                    id: 'cp1',
                    role: 'user',
                    content: '压缩摘要',
                    contextCompaction: { kind: 'vchat-context-checkpoint', version: 1, checkpoint: '摘要' },
                },
                { id: 'm3', role: 'assistant', content: '继续', contextUsage: { inputTokens: 12_000 } },
            ];
        },
        watchConversationCurrent: (cb) => {
            convWatcher = cb;
            return () => { convWatcher = null; };
        },
        onExternalSettingsUpdated: (cb) => {
            externalSettingsCb = cb;
            return () => { externalSettingsCb = null; };
        },
        settingsEvents: window,
        notify: (message, type) => notices.push({ message, type }),
        debounceMs: 20,
        streamThrottleMs: 15,
    });

    // 初始渲染：60K / 100K => 60%，warm 档，SVG 环弧已按 60% 推进
    const initialSnap = controller.getSnapshot();
    assert.equal(initialSnap.level, 'warm');
    assert.equal(button.dataset.pressureLevel, 'warm');
    const progressEl = button.querySelector('.vcp-pressure-ring-progress');
    const offsetAttr = progressEl.getAttribute('stroke-dashoffset');
    const offsetNum = Number(offsetAttr);
    assert.equal(progressEl.style.strokeDashoffset, offsetAttr);
    assert.ok(offsetNum > 0 && offsetNum < PRESSURE_RING_CIRCUMFERENCE * 0.5, `stroke-dashoffset 应反映约 60% 进度，实测=${offsetNum}`);

    // 点击打开浮卡
    const popover = card.querySelector('.vcp-context-pressure-popover');
    assert.ok(popover);
    assert.equal(popover.hidden, true);
    button.click();
    assert.equal(popover.hidden, false);
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.match(popover.querySelector('.vcp-pressure-tokens').textContent, /60K \/ 100K/);
    assert.equal(popover.querySelector('.vcp-pressure-metric-value').textContent, '上游实报锚定');

    // 输入草稿后防抖刷新
    input.value = '新增一段较长的草稿内容'.repeat(400);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick(45);
    assert.ok(controller.getSnapshot().draftTokens > 1000);
    assert.ok(controller.getSnapshot().totalTokens > initialSnap.totalTokens);
    input.value = '';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick(45);

    // 流式增量推送 -> data-streaming="true" -> 清除恢复
    controller.setLiveStream({
        active: true,
        messageId: 'stream-1',
        context: { agentId: 'agent-1', topicId: 'topic-a' },
        text: '流式长输出'.repeat(3000),
    });
    assert.equal(button.dataset.streaming, 'true');
    assert.ok(controller.getSnapshot().liveStreamTokens > 5000);
    controller.clearLiveStream('stream-1');
    assert.equal(button.dataset.streaming, 'false');

    // 浮卡「立即后端压缩」薄遥控按钮已亮回：可点击触发、执行中防连点且失败不锁死
    const compactBtn = popover.querySelector('.vcp-pressure-action-btn.is-primary');
    assert.equal(compactBtn.hidden, false);
    assert.equal(compactBtn.disabled, false);
    assert.equal(compactBtn.textContent, '立即后端压缩');
    failCompact = true;
    compactBtn.click();
    await tick(20);
    assert.equal(compactCalls, 1);
    assert.equal(compactBtn.disabled, false);
    assert.ok(notices.some(n => n.type === 'error' && /压缩服务暂不可用/.test(n.message)));
    compactBtn.click();
    await tick(10);
    assert.equal(compactBtn.disabled, true);
    assert.equal(compactBtn.textContent, '压缩中…');
    compactBtn.click(); // 防连点
    assert.equal(compactCalls, 2);
    resolveCompact?.();
    await tick(20);
    assert.equal(compactBtn.disabled, false);

    // 外部设置更新同步：关闭后端压缩总开关后快照实时反映
    settings = { enableVcpCompaction: false };
    externalSettingsCb?.();
    assert.equal(controller.getSnapshot().compactionEnabled, false);
    settings = { enableVcpCompaction: true };
    window.dispatchEvent(new window.CustomEvent('global-settings-updated'));
    assert.equal(controller.getSnapshot().compactionEnabled, true);

    // 点击外部关闭浮卡 + Esc 关闭
    outside.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
    assert.equal(popover.hidden, true);
    button.click();
    assert.equal(popover.hidden, false);
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(popover.hidden, true);

    // 卸载清理
    controller.dispose();
    assert.equal(convWatcher, null);
    assert.equal(externalSettingsCb, null);
    assert.equal(card.querySelector('.vcp-context-pressure-popover'), null);
});

test('源码接线静态核验: main.html / chat-input.css / renderer.js / stream adapter 闭环完整', () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'main.html'), 'utf8');
    const css = fs.readFileSync(path.join(REPO_ROOT, 'styles/ui-system/chat-input.css'), 'utf8');
    const rendererJs = fs.readFileSync(path.join(REPO_ROOT, 'renderer.js'), 'utf8');
    const adapterJs = fs.readFileSync(path.join(REPO_ROOT, 'modules/renderer/mainChatSurfaceAdapter.js'), 'utf8');
    const compJs = fs.readFileSync(path.join(REPO_ROOT, 'modules/renderer/mainChatComposition.js'), 'utf8');
    const authJs = fs.readFileSync(path.join(REPO_ROOT, 'modules/chat/mainChatStateAuthority.js'), 'utf8');
    const chatManagerJs = fs.readFileSync(path.join(REPO_ROOT, 'modules/chatManager.js'), 'utf8');
    const compactionSvcJs = fs.readFileSync(path.join(REPO_ROOT, 'modules/chat/contextCompactionService.js'), 'utf8');

    assert.match(html, /id="contextPressureBtn"/);
    assert.match(html, /class="vcp-pressure-ring-progress"/);
    assert.match(css, /\.chat-context-pressure-button/);
    assert.match(css, /\.vcp-context-pressure-popover/);
    assert.match(css, /backdrop-filter:\s*blur\(/);
    assert.match(css, /@keyframes vcp-pressure-spin/);
    assert.match(rendererJs, /mountComposerContextPressure/);
    assert.match(authJs, /onSelectionChange/);
    assert.doesNotMatch(chatManagerJs, /forgeCompaction/);
    assert.match(compactionSvcJs, /frontend-compaction-retired/);
});

test('contextCompactionService.compact 已退役：安全跳过且绝不发压缩请求或改写历史，旧版 v2 检查点只读投影兼容保持完整', async () => {
    let mutated = false;
    let modelRequests = 0;
    const service = createContextCompactionService({
        historyMutationAuthority: {
            async mutate() {
                mutated = true;
                return { history: [] };
            },
        },
        request: async () => {
            modelRequests += 1;
            return '<context_checkpoint>nope</context_checkpoint>';
        },
    });
    assert.equal(isCompactionEnabled({ enableVcpCompaction: true, enableContextCompaction: true }), false);
    const retiredRes = await service.compact({
        scope: { itemId: 'agent-1', itemType: 'agent', topicId: 'topic-1' },
        history: [{ id: 'u1', role: 'user', content: '测试' }],
        settings: { enableVcpCompaction: true, enableContextCompaction: true },
        trigger: 'manual',
    });
    assert.equal(retiredRes?.skipped, true);
    assert.equal(retiredRes?.reason, 'frontend-compaction-retired');
    assert.equal(modelRequests, 0);
    assert.equal(mutated, false);

    // 旧版 v2 历史检查点仍可正常只读投影，不把被遮蔽原文炸回上下文
    const legacyHistory = [
        { id: 'u0', role: 'user', content: '总任务入口', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: '旧阶段详情', timestamp: 2 },
        {
            id: 'cp-v2',
            role: 'user',
            content: '<context_checkpoint>旧阶段检查点</context_checkpoint>',
            contextCompaction: {
                kind: 'vchat-context-checkpoint',
                version: 2,
                tier: 'T1',
                checkpoint: '<context_checkpoint>旧阶段检查点</context_checkpoint>',
                anchorMessageId: 'a1',
                shadowedSpans: [{ messageId: 'a1', wholeMessage: true }],
            },
            timestamp: 3,
        },
        { id: 'a2', role: 'assistant', content: '最新阶段回复', timestamp: 4 },
    ];
    const projected = projectVersion2History(legacyHistory);
    assert.deepEqual(projected.map(m => m.id), ['u0', 'cp-v2', 'a2']);
});

test('computePromptCacheStats 兼容 OpenAI / Anthropic 口径、缺省缓存按 0 命中计入并在浮卡渲染前缀缓存', () => {
    const noUsage = computePromptCacheStats([
        { id: 'a1', role: 'assistant', content: 'hi' },
    ]);
    assert.equal(noUsage.available, false);
    assert.equal(noUsage.level, 'none');

    const omittedAsZero = computePromptCacheStats([
        { id: 'a1', role: 'assistant', content: 'hi', contextUsage: { inputTokens: 50_000 } },
    ]);
    assert.equal(omittedAsZero.available, true);
    assert.equal(omittedAsZero.lastCachedTokens, 0);
    assert.equal(omittedAsZero.lastHitRatio, 0);
    assert.equal(omittedAsZero.sessionHitRatio, 0);
    assert.equal(omittedAsZero.level, 'low');
    assert.equal(omittedAsZero.sessionLevel, 'low');

    const mixedOmitted = computePromptCacheStats([
        { id: 'a1', role: 'assistant', content: 't1', contextUsage: { inputTokens: 100_000, cachedInputTokens: 80_000 } },
        { id: 'a2', role: 'assistant', content: 't2', contextUsage: { inputTokens: 100_000 } },
    ]);
    assert.equal(mixedOmitted.reportedTurns, 2);
    assert.equal(mixedOmitted.lastHitRatio, 0);
    assert.ok(Math.abs(mixedOmitted.sessionHitRatio - 0.4) < 1e-6);
    assert.equal(mixedOmitted.sessionLevel, 'mid');

    const multiTurn = computePromptCacheStats([
        { id: 'a1', role: 'assistant', content: 't1', contextUsage: { inputTokens: 100_000, cachedInputTokens: 50_000 } },
        // 反代/Anthropic 风格：cachedInputTokens > inputTokens，分母应自动取 input + cached + creation
        { id: 'a2', role: 'assistant', content: 't2', contextUsage: { inputTokens: 20_000, cachedInputTokens: 80_000, cacheCreationTokens: 10_000 } },
    ]);
    assert.equal(multiTurn.available, true);
    assert.equal(multiTurn.reportedTurns, 2);
    assert.equal(multiTurn.lastInputTokens, 110_000);
    assert.equal(multiTurn.lastCachedTokens, 80_000);
    assert.equal(multiTurn.lastCacheCreationTokens, 10_000);
    assert.ok(multiTurn.lastHitRatio > 0.72 && multiTurn.lastHitRatio < 0.73);
    assert.equal(multiTurn.level, 'high');
    assert.ok(multiTurn.sessionHitRatio > 0.61 && multiTurn.sessionHitRatio < 0.62);

    const dom = new JSDOM(`
        <!doctype html><html><body>
            <div class="chat-input-card">
                <textarea id="messageInput"></textarea>
                <button id="contextPressureBtn" class="chat-context-pressure-button" type="button">
                    <svg class="vcp-pressure-ring-svg" viewBox="0 0 24 24">
                        <circle class="vcp-pressure-ring-track" cx="12" cy="12" r="8" />
                        <circle class="vcp-pressure-ring-progress" cx="12" cy="12" r="8" stroke-dasharray="50.27" stroke-dashoffset="50.27" />
                        <circle class="vcp-pressure-ring-core" cx="12" cy="12" r="2.6" />
                    </svg>
                    <span class="vcp-pressure-badge">--</span>
                </button>
                <button id="promptCacheBtn" class="chat-prompt-cache-button" type="button" data-cache-level="none">
                    <span class="vcp-cache-badge">--</span>
                    <span class="vcp-cache-meter"><span class="vcp-cache-meter-fill"></span></span>
                </button>
            </div>
        </body></html>
    `);
    const { document } = dom.window;
    const button = document.getElementById('contextPressureBtn');
    const cacheBtn = document.getElementById('promptCacheBtn');
    const card = document.querySelector('.chat-input-card');
    const controller = mountComposerContextPressure({
        button,
        cacheButton: cacheBtn,
        composerCard: card,
        input: document.getElementById('messageInput'),
        getSelectedItem: () => ({ id: 'agent-1', type: 'agent', config: { contextTokenLimit: 200_000 } }),
        getTopicId: () => 'topic-cache',
        getHistory: () => [
            { id: 'u1', role: 'user', content: 'q1' },
            { id: 'a1', role: 'assistant', content: 'r1', contextUsage: { inputTokens: 100_000, cachedInputTokens: 86_000, prefixEstimate: 2 } },
        ],
        getSettings: () => ({ enableVcpCompaction: true }),
    });
    assert.equal(cacheBtn.dataset.cacheLevel, 'high');
    assert.equal(cacheBtn.querySelector('.vcp-cache-badge').textContent, '86%');
    assert.equal(cacheBtn.querySelector('.vcp-cache-meter-fill').style.width, '86%');
    assert.match(cacheBtn.title, /前缀缓存命中 86%.*86K \/ 100K/);
    cacheBtn.click();
    assert.equal(cacheBtn.getAttribute('aria-expanded'), 'true');
    const values = [...card.querySelectorAll('.vcp-pressure-metric-value')];
    const cacheVal = values[values.length - 1];
    assert.equal(cacheVal.dataset.cacheLevel, 'high');
    assert.match(cacheVal.textContent, /86% \(86K \/ 100K\)/);
    assert.doesNotMatch(button.title, /缓存/);
    cacheBtn.click();
    assert.equal(cacheBtn.getAttribute('aria-expanded'), 'false');
});

test('工具轮逐次覆盖，存档先回落、复用不重复提示，后续实报接管', t => {
    const dom = new JSDOM('<div><button></button></div>', { url: 'https://example.test/' });
    const { document, localStorage } = dom.window;
    const notices = [];
    const context = { agentId: 'a', topicId: 't' };
    const history = [{ id: 'm', role: 'assistant', content: 'ok' }];
    let topic = 't';
    const mount = () => mountComposerContextPressure({
        button: document.querySelector('button'), composerCard: document.querySelector('div'),
        getSelectedItem: () => ({ type: 'agent', id: 'a', config: { contextTokenLimit: 10000 } }),
        getHistory: () => history, getTopicId: () => topic,
        getSettings: () => ({ enableContextCompaction: true }), notify: text => notices.push(text),
    });
    let meter = mount();
    t.after(() => { meter.dispose(); dom.window.close(); });
    meter.openPopover();
    const send = chunk => meter.acceptPressureEvent({ type: 'data', messageId: 'm', context, chunk });
    send({ usage: { prompt_tokens: 5000 } });
    assert.equal(meter.getSnapshot().totalTokens, 5000);
    meter.setLiveStream({ messageId: 'm', context, text: 'long text'.repeat(100) });
    send({ usage: { prompt_tokens: 8000, completion_tokens: 200 } });
    assert.equal(meter.getSnapshot().totalTokens, 8200);
    const cp = { tokensBefore: 8200, tokensAfter: 3200, triggerTokens: 8000, waitTokens: 9300,
        tokenParts: { system: 2000, archive: 600, retained: 450, tail: 150 } };
    send({ vcp_checkpoint: cp });
    assert.equal(meter.getSnapshot().totalTokens, 3200);
    assert.match(document.body.textContent, /触发线.*等待线.*保留原文/);
    send({ usage: { prompt_tokens: 3400 }, vcp_input_audit: { items: [
        { kind: 'tool', name: 'Search', round: 2, tokensEstimate: 1700, content: 'private' },
        { kind: 'image', width: 800, height: 600, source: 'private' }, { kind: 'private' },
    ] } });
    send({ vcp_checkpoint: cp });
    assert.equal(meter.getSnapshot().totalTokens, 3400);
    assert.equal(notices.length, 1);
    assert.doesNotMatch(localStorage.getItem(localStorage.key(0)), /private/);
    meter.clearLiveStream('m');
    meter.dispose();
    meter = mount();
    meter.openPopover();
    assert.equal(meter.getSnapshot().totalTokens, 3400);
    const rows = document.querySelectorAll('.vcp-pressure-sources summary');
    assert.equal(rows.length, 2);
    rows[0].click();
    assert.equal(rows[0].parentElement.open, true);
    assert.match(rows[0].parentElement.textContent, /50.0%.*Search/);
    assert.match(rows[1].parentElement.textContent, /未计量.*800×600/);
    topic = 'other';
    assert.equal(meter.refresh().report, null);
    assert.doesNotMatch(document.body.textContent, /Search/);
    topic = 't';
    history.pop();
    assert.equal(meter.refresh().report, null);
});

test('纯后端模式区分本地自动压缩与总开关，且 1M 窗口自动压缩线不倒挂在 390K 重生线右侧', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(`<!doctype html><div class="chat-input-card">
        <button id="btn"><svg><circle class="vcp-pressure-ring-progress"/></svg><span class="vcp-pressure-badge"></span></button>
        <textarea id="input"></textarea>
    </div>`, { url: 'http://localhost' });
    const doc = dom.window.document;
    let settings = { enableVcpCompaction: true, enableContextCompaction: false };
    let history = [];
    const selected = {
        id: 'agent-1m',
        type: 'agent',
        config: { systemPrompt: 'hello', contextTokenLimit: 1_000_000 },
    };

    const meter = mountComposerContextPressure({
        button: doc.getElementById('btn'),
        composerCard: doc.querySelector('.chat-input-card'),
        input: doc.getElementById('input'),
        getSelectedItem: () => selected,
        getTopicId: () => 'topic-1m',
        getHistory: () => history,
        getSettings: () => settings,
        onCompact: async () => {},
    });
    meter.openPopover();

    // 1. 纯后端模式（无论 enableContextCompaction 真假，前端自动压缩均已退役，不虚构本地 850K/350K 线）
    let snap = meter.getSnapshot();
    assert.equal(snap.compactionEnabled, true);
    assert.equal(snap.localAutoCompactionEnabled, false);
    assert.equal(snap.autoCompactTokens, null);
    assert.equal(snap.reincarnateTokens, 390_000);

    const budgetEl = doc.querySelector('.vcp-pressure-budget');
    const values = [...doc.querySelectorAll('.vcp-pressure-metric-value')].map(el => el.textContent);
    const autoTick = doc.querySelector('.vcp-pressure-bar-tick.is-auto');
    const reincarnateTick = doc.querySelector('.vcp-pressure-bar-tick.is-reincarnate');

    assert.doesNotMatch(budgetEl.textContent, /距本地自动压缩/);
    assert.match(budgetEl.textContent, /后端自动压缩 · 距重生/);
    assert.equal(values[3], '后端接管 · 重生 390K');
    assert.equal(autoTick.hidden, true);
    assert.equal(reincarnateTick.hidden, false);
    assert.equal(reincarnateTick.style.left, '39%');

    // 2. 即便旧 settings 中残留 enableContextCompaction=true，依然保持纯后端口径，不恢复本地自动压缩线
    settings = { enableVcpCompaction: true, enableContextCompaction: true };
    snap = meter.refresh();
    assert.equal(snap.localAutoCompactionEnabled, false);
    assert.equal(snap.autoCompactTokens, null);
    assert.equal(autoTick.hidden, true);
    assert.equal(reincarnateTick.hidden, false);

    meter.dispose();
});

test('无锚点新话题诚实标注未展开宏、自动记忆并复用同 Agent 实测底噪基线，且在配置变更后失效并支持 input_audit 系统底噪拆解', async () => {
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM(`<!doctype html><div class="chat-input-card">
        <button id="btn"><svg><circle class="vcp-pressure-ring-progress"/></svg><span class="vcp-pressure-badge"></span></button>
        <textarea id="input"></textarea>
    </div>`, { url: 'http://localhost' });
    const doc = dom.window.document;
    let topicId = 'topic-fresh';
    let history = [];
    let attachments = [{ name: 'image.png', type: 'image/png' }];
    let selected = {
        id: 'agent-demo-01',
        type: 'agent',
        config: {
            model: 'stravia/gemini-4-neon',
            contextTokenLimit: 1_000_000,
            systemPrompt: '{{mingyue}}\n{{VCPTavern::mingyue_coding,diary_relay}}\n{{VCPTavern::dailychat}}',
        },
    };

    const meter = mountComposerContextPressure({
        button: doc.getElementById('btn'),
        composerCard: doc.querySelector('.chat-input-card'),
        input: doc.getElementById('input'),
        getSelectedItem: () => selected,
        getTopicId: () => topicId,
        getHistory: () => history,
        getSettings: () => ({ enableVcpCompaction: true, enableContextCompaction: false }),
        getAttachments: () => attachments,
    });
    meter.openPopover();

    // 1. 冷启动无历史基线：诚实标明 26+（含未展开宏）
    let snap = meter.getSnapshot();
    assert.equal(snap.fixedTokens, 26);
    assert.equal(snap.draftTokens, 768);
    assert.equal(snap.totalTokens, 794);
    assert.equal(snap.baselineApplied, false);
    assert.equal(snap.hasUnexpandedSystemMacros, true);
    assert.match(doc.querySelectorAll('.vcp-pressure-metric-value')[1].textContent, /26\+（含未展开宏）/);
    assert.match(doc.querySelector('.vcp-pressure-extra-note').textContent, /服务端占位符/);

    // 2. 切到已产生上游实报的老话题，自动学习 fixed=20823 基线
    topicId = 'topic-old';
    attachments = [];
    history = [
        { id: 'u1', role: 'user', content: 'hi' },
        { id: 'a1', role: 'assistant', content: 'ok', contextUsage: { inputTokens: 31448, outputTokens: 500, prefixEstimate: 10625 } },
    ];
    snap = meter.refresh();
    assert.equal(snap.source, 'provider_usage');
    assert.equal(snap.fixedTokens, 20823);

    // 3. 切回空白新话题：自动套用历史基线（20823 + 768 = 21591）
    topicId = 'topic-fresh-2';
    history = [];
    attachments = [{ name: 'image.png', type: 'image/png' }];
    snap = meter.refresh();
    assert.equal(snap.source, 'baseline_estimate');
    assert.equal(snap.baselineApplied, true);
    assert.equal(snap.fixedTokens, 20823);
    assert.equal(snap.totalTokens, 20823 + 768);
    assert.equal(doc.querySelectorAll('.vcp-pressure-metric-value')[0].textContent, '历史基线估算');
    assert.match(doc.querySelectorAll('.vcp-pressure-metric-value')[1].textContent, /≈20\.8K tokens（记忆基线）/);

    // 4. 更改模型或 systemPrompt 后旧基线失效，绝不拿过期基线误导
    selected = {
        ...selected,
        config: { ...selected.config, model: 'openai/gpt-5' },
    };
    snap = meter.refresh();
    assert.equal(snap.source, 'estimate');
    assert.equal(snap.baselineApplied, false);
    assert.equal(snap.fixedTokens, 26);

    // 5. 服务端 vcp_input_audit 含 system 明细时，命中 report 后不再把固定底噪抹成“未单独计量”
    topicId = 'topic-audit';
    attachments = [];
    history = [
        { id: 'u1', role: 'user', content: 'check' },
        { id: 'm-audit', role: 'assistant', content: 'done' },
    ];
    meter.acceptPressureEvent({
        type: 'data',
        messageId: 'm-audit',
        context: { agentId: selected.id, topicId },
        chunk: {
            usage: { prompt_tokens: 24000, completion_tokens: 500 },
            vcp_input_audit: {
                items: [
                    { kind: 'system', tokensEstimate: 19200 },
                    { kind: 'message', tokensEstimate: 4800 },
                ],
            },
        },
    });
    snap = meter.refresh();
    assert.equal(snap.fixedTokens, 19200);
    assert.equal(snap.calibratedFixedTokens, 19200);
    assert.equal(doc.querySelectorAll('.vcp-pressure-metric-value')[1].textContent, '19.2K');

    meter.dispose();
});


test('消息窗口回归：contextMessageWindowSize > 0 时 computeContextPressureSnapshot 不抛 ReferenceError 且正确截窗', () => {
    const snap = computeContextPressureSnapshot({
        selectedItem: { id: 'agent-1', type: 'agent', config: { contextTokenLimit: 10_000, contextMessageWindowSize: 2 } },
        topicId: 'topic-1',
        history: [
            { id: 'u1', role: 'user', content: 'hello' },
            { id: 'a1', role: 'assistant', content: 'hi', contextUsage: { inputTokens: 9_900 } },
        ],
        draft: { text: 'new' },
    });
    assert.equal(snap.source, 'estimate');
    assert.equal(snap.effectiveMessageCount, 1);
});
