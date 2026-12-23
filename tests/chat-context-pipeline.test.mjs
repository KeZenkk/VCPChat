import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import engine from '../modules/tavernRulesEngine.js';
import { assembleRequestMessages, invalidateWorkspacePromptSnapshot } from '../modules/chat/chatContextPipeline.js';
import { createSingleChatRequestOrchestrator } from '../modules/chat/singleChatRequestOrchestrator.js';

const context = { agentId: 'a', topicId: 't' };
const rule = (type, content) => ({ id: type, type, content, enabled: true, scope: 'agent', wrap: false });
function fixture(systemPrompt = 'You are {{AgentName}}. {{VCPChatWorkSpace}}') {
    const snapshot = { success: true, rules: [
        rule('system_suffix', 'SUFFIX {{VCPChatWorkSpace}}'), rule('user_suffix', 'USER'),
        { ...rule('context_inject', 'INJECT'), role: 'assistant', depth: 0 },
    ] };
    const calls = [];
    return {
        snapshot, calls,
        agentConfig: { name: 'Kerr', systemPrompt, agentDataPath: 'H:\\Agents\\a', topics: [{ id: 't', createdAt: '2026-11-03T00:00:00' }] },
        electronAPI: {
            resolveConversationContext: async owner => { calls.push(['resolve', owner]); return snapshot; },
            tavernGetRules: async () => { throw new Error('global fallback forbidden'); },
            expandWorkspacePlaceholders: async (text, received) => {
                assert.equal(received, snapshot);
                calls.push(['expand', text]);
                return { success: true, text: text.replaceAll('{{VCPChatWorkSpace}}', 'TREE') };
            },
        },
    };
}

test('normal adapter and alternate entry intents produce identical messages and one expansion each', async () => {
    const f = fixture();
    const history = [{ id: 'u', role: 'user', content: 'hello', timestamp: 42 }];
    const before = structuredClone(history);
    const options = { ...f, tavernEngine: engine, history, context, currentUserMessageId: 'u' };
    const normal = await createSingleChatRequestOrchestrator({ ...f, tavernEngine: engine }).buildRequest({
        ...options, settings: {}, messageId: 'reply',
    });
    for (const mode of ['regenerate', 'continue', 'flowlock']) {
        const result = await assembleRequestMessages({ ...options, mode });
        assert.deepEqual(result.messagesForVCP, normal.messages);
    }
    assert.equal(f.calls.filter(([kind]) => kind === 'expand').length, 4);
    assert.match(normal.messages[0].content, /当前聊天记录文件路径: H:\\Agents\\a\\topics\\t\\history.json/);
    assert.match(normal.messages[0].content, /You are Kerr\. TREE\n\nSUFFIX TREE/);
    assert.deepEqual(history, before);
});

test('rules-only prompts expand once with supplied snapshot and skip global resolution', async () => {
    const f = fixture('');
    f.electronAPI.resolveConversationContext = () => { throw new Error('must reuse snapshot'); };
    const result = await assembleRequestMessages({
        ...f, tavernEngine: engine, context, history: [], conversationSnapshot: f.snapshot,
    });
    assert.equal(result.messagesForVCP[0].content, 'SUFFIX TREE');
    assert.equal(f.calls.length, 1);
});

test('temporary prompt alone receives user suffix; multimodal history and timestamp remain intact', async () => {
    const f = fixture();
    const result = await assembleRequestMessages({
        ...f, tavernEngine: engine, context,
        history: [{ id: 'u', role: 'user', timestamp: 10, content: [
            { type: 'text', text: 'old' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,x' } },
        ] }],
        temporaryPrompt: 'continue',
    });
    const users = result.messagesForVCP.filter(m => m.role === 'user');
    assert.equal(users[0].content[0].text, 'old');
    assert.equal(users[0].content[1].image_url.url, 'data:image/png;base64,x');
    assert.equal(users[0].__vcpchatTimestampMeta.timestamp, 10);
    assert.equal(users[1].content[0].text, 'continue\n\nUSER');
});

test('checkpoint bypasses builders and suffixes and removes earlier history', async () => {
    const f = fixture();
    const checkpoint = { role: 'user', content: 'RAW $&', contextCompaction: {
        kind: 'vchat-context-checkpoint', version: 1, checkpoint: 'raw',
    } };
    const result = await assembleRequestMessages({
        ...f, tavernEngine: engine, context, history: [{ role: 'user', content: 'OLD' }, checkpoint],
        currentUserMessage: checkpoint,
        buildMessageContent: () => { throw new Error('checkpoint must bypass'); },
    });
    assert.equal(result.messagesForVCP[1].content[0].text, 'RAW $&');
    assert.equal(result.messagesForVCP[1].__vcpContextCheckpoint, true);
});

test('snapshot failure aborts; workspace failure preserves the original prompt', async () => {
    const f = fixture();
    await assert.rejects(assembleRequestMessages({
        ...f, context, history: [], conversationSnapshot: { success: false, error: 'denied' },
    }), /denied/);
    f.electronAPI.expandWorkspacePlaceholders = async () => { throw new Error('offline'); };
    const result = await assembleRequestMessages({ ...f, tavernEngine: engine, context, history: [] });
    assert.match(result.messagesForVCP[0].content, /\{\{VCPChatWorkSpace\}\}/);
});

test('four entry points delegate and cannot own Tavern/system/workspace assembly', () => {
    for (const path of [
        'modules/chat/singleChatRequestOrchestrator.js', 'modules/renderer/messageContextMenu.js',
        'modules/event-listeners.js', 'Flowlockmodules/flowlock-integration.js',
    ]) {
        const source = fs.readFileSync(new URL('../' + path, import.meta.url), 'utf8');
        assert.match(source, /await assembleRequestMessages\(/, path);
        assert.doesNotMatch(source, /\.applySystemSuffix\(|\.applyContextInject\(|\.expandWorkspacePlaceholders\(/, path);
    }
});

test('agent history window keeps the latest persisted floor, not thinking or temporary prompts', async () => {
    const f = fixture();
    const history = [
        { id: 'old', role: 'user', content: 'outside-window', timestamp: 10 },
        { id: 'new', role: 'user', content: 'current-floor', timestamp: 20 },
        { id: 'thinking', role: 'assistant', content: 'placeholder', isThinking: true },
    ];
    const before = structuredClone(history);
    const options = { ...f, context, history, tavernRules: [],
        agentConfig: { ...f.agentConfig, contextMessageWindowSize: 1 } };
    const manual = await createSingleChatRequestOrchestrator({ electronAPI: f.electronAPI }).buildRequest({
        ...options, settings: {}, messageId: 'out', currentUserMessageId: 'new',
    });
    assert.deepEqual(manual.messages.map(m => m.role), ['system', 'user']);
    assert.equal(manual.messages[1].content[0].text, 'current-floor');
    assert.equal(manual.messages[1].__vcpchatTimestampMeta.timestamp, 20);
    const auto = await assembleRequestMessages({ ...options, temporaryPrompt: 'continue' });
    assert.deepEqual(auto.messagesForVCP.map(m => m.role), ['system', 'user', 'user']);
    assert.equal(auto.messagesForVCP.at(-1).content[0].text, 'continue');
    assert.equal(auto.messagesForVCP.at(-1).__vcpchatTimestampMeta, undefined);
    assert.equal(JSON.stringify(auto.messagesForVCP).includes('outside-window'), false);
    assert.deepEqual(history, before);

    const unlimited = await assembleRequestMessages({ ...options, agentConfig: f.agentConfig });
    assert.equal(unlimited.messagesForVCP[1].content[0].text, 'outside-window');
});

test('window does not cut a tool exchange or include a compacted earlier floor', async () => {
    const f = fixture();
    const history = [
        { role: 'user', content: 'pre-checkpoint' },
        { role: 'user', content: 'checkpoint', contextCompaction: {
            kind: 'vchat-context-checkpoint', version: 1, checkpoint: 'raw',
        } },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call-1' }] },
        { role: 'tool', content: 'result', tool_call_id: 'call-1' },
        { role: 'user', content: 'latest' },
    ];
    const options = { ...f, context, history, tavernRules: [] };
    const run = async size => (await assembleRequestMessages({
        ...options, agentConfig: { ...f.agentConfig, contextMessageWindowSize: size },
    })).messagesForVCP;
    assert.deepEqual((await run(2)).map(m => m.role), ['system', 'user']);
    const fullExchange = await run(3);
    assert.deepEqual(fullExchange.map(m => m.role), ['system', 'assistant', 'tool', 'user']);
    assert.equal(fullExchange[2].tool_call_id, 'call-1');
    assert.equal(JSON.stringify(await run(100)).includes('pre-checkpoint'), false);
});

test('POSIX agentDataPath uses forward slashes for history.json while preserving Windows paths', async () => {
    const f = fixture();
    f.agentConfig.agentDataPath = '/home/spike/workspace/Agents-Driven-Projects/vcp-chat/AppData/UserData/Nova_1/';
    const result = await assembleRequestMessages({ ...f, context, history: [], tavernRules: [] });
    assert.match(
        result.messagesForVCP[0].content,
        /当前聊天记录文件路径: \/home\/spike\/workspace\/Agents-Driven-Projects\/vcp-chat\/AppData\/UserData\/Nova_1\/topics\/t\/history\.json/
    );
});

test('request-local media reuse preserves every outbound part and excludes live references', async () => {
    const f = fixture();
    const hash = 'a'.repeat(64);
    const file = `${hash}.png`;
    const source = `file://H:\\Users\\attachments\\${file}`;
    const managed = { src: source, type: 'image/png', _fileManagerData: { hash, internalPath: source, internalFileName: file } };
    const live = { ...managed, isLiveReference: true };
    const external = { ...managed, src: `/other/${file}` };
    const reads = [];
    let liveReads = 0;
    f.electronAPI.readLiveReference = async () => ({ status: 'live', text: `live-${++liveReads}` });
    f.electronAPI.getFileAsBase64 = async path => {
        reads.push(path);
        return { success: true, base64Frames: ['AAAA'] };
    };
    const options = { ...f, context, tavernEngine: engine, history: [
        { id: 'u1', role: 'user', content: 'one', attachments: [managed, external, live] },
        { id: 'u2', role: 'user', content: 'two', attachments: [{ ...managed, type: 'video/mp4' }, live] },
    ] };
    const run = async () => (await assembleRequestMessages(options)).messagesForVCP;
    const first = await run();
    assert.deepEqual(reads, [source, external.src, source, source]);
    assert.equal(liveReads, 2);
    const outboundUrls = first.filter(m => m.role === 'user').map(m => m.content.flatMap(p => p.image_url?.url ?? []));
    assert.deepEqual(outboundUrls, [
        Array(3).fill('data:image/jpeg;base64,AAAA'),
        ['data:video/mp4;base64,AAAA', 'data:image/jpeg;base64,AAAA'],
    ]);
    await run();
    assert.equal(reads.length, 8);
    assert.equal(liveReads, 4);

    let attempts = 0;
    f.electronAPI.getFileAsBase64 = async () => ++attempts === 1
        ? { success: false, error: 'fixture temporary failure' } : { success: true, base64Frames: ['AAAA'] };
    options.history = [{ id: 'u3', role: 'user', content: 'retry', attachments: [managed, managed, managed] }];
    const retried = await run();
    assert.equal(attempts, 2);
    assert.equal(retried.find(m => m.role === 'user').content.filter(p => p.image_url).length, 2);
});

test('cross-agent plugin replies project to user role outbound without mutating history or self-posts', async () => {
    const f = fixture();
    const history = [
        {
            id: 'partner-1', role: 'assistant', name: 'Nova', agentId: 'Nova', timestamp: 100,
            content: '[Nova的发言]:\nfirst ping',
            _metadata: { createdBy: 'plugin', isPluginReply: true, speaker_agent_id: 'Nova', speaker_name: 'Nova' },
        },
        { id: 'self-1', role: 'assistant', name: 'Kerr', agentId: 'a', timestamp: 200, content: 'my reply' },
        {
            id: 'self-plugin', role: 'assistant', name: 'Kerr', agentId: 'a', timestamp: 250,
            content: '[Kerr的发言]:\nself note',
            _metadata: { createdBy: 'plugin', isPluginReply: true, speaker_agent_id: 'a', speaker_name: 'Kerr' },
        },
        {
            id: 'partner-2', role: 'assistant', name: 'Nova', agentId: 'Nova', timestamp: 300,
            content: '[Nova的发言]:\nsecond ping',
            _metadata: { createdBy: 'plugin', isPluginReply: true, speaker_agent_id: 'Nova', speaker_name: 'Nova' },
        },
    ];
    const before = structuredClone(history);
    const result = await assembleRequestMessages({
        ...f, tavernEngine: engine, context, history,
        temporaryPrompt: '[系统提示:] 话题中有新的伙伴留言',
    });
    const nonSystem = result.messagesForVCP.filter(m => m.role !== 'system' && !m.__tavernInjected);
    assert.deepEqual(nonSystem.map(m => m.role), ['user', 'assistant', 'assistant', 'user', 'user']);
    assert.equal(nonSystem[0].__vcpchatTimestampMeta.role, 'user');
    assert.equal(nonSystem[3].__vcpchatTimestampMeta.role, 'user');
    assert.equal(nonSystem[3].content[0].text, '[Nova的发言]:\nsecond ping');
    assert.equal(nonSystem[4].content[0].text, '[系统提示:] 话题中有新的伙伴留言\n\nUSER');
    assert.deepEqual(history, before);
});

test('workspace prompt snapshot freezes per topic across fileCount churn and invalidates on switch/settings/rebuild/compaction', async () => {
    let treeSeq = 0;
    let expandCalls = 0;
    let currentSnapshot = {
        success: true,
        rules: [],
        activeWorkspaceId: 'ws-1',
        promptSettings: { enabled: true, maxChars: 20000, maxDepth: 6 },
        workspaceRebuildGeneration: 0,
        workspaces: [
            { id: 'ws-1', alias: 'toolbox', path: 'C:\\ws\\toolbox', enabled: true, fileCount: 21850 },
            { id: 'ws-2', alias: 'chat', path: 'C:\\ws\\chat', enabled: true, fileCount: 814 },
        ],
    };
    const agentConfig = {
        name: 'Mingyue',
        systemPrompt: 'Agent {{AgentName}}\n{{VCPChatWorkSpace}}',
        agentDataPath: 'H:\\Agents\\m',
        topics: [
            { id: 'topic-a', createdAt: '2026-12-21T02:21:00' },
            { id: 'topic-b', createdAt: '2026-12-21T03:00:00' },
        ],
    };
    const electronAPI = {
        resolveConversationContext: async () => structuredClone(currentSnapshot),
        expandWorkspacePlaceholders: async text => {
            expandCalls += 1;
            const seq = ++treeSeq;
            const active = currentSnapshot.workspaces.find(w => w.id === currentSnapshot.activeWorkspaceId);
            return {
                success: true,
                text: text.replaceAll('{{VCPChatWorkSpace}}', `TREE#${seq}:${active?.alias}:${active?.fileCount}`),
            };
        },
    };

    const run = (topicId, history, extra = {}) => assembleRequestMessages({
        electronAPI,
        tavernEngine: engine,
        agentConfig,
        history,
        context: { agentId: 'm', topicId },
        ...extra,
    });

    // 1) 同话题首轮展开并冻结
    const r1 = await run('topic-a', [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }]);
    assert.equal(expandCalls, 1);
    assert.match(r1.messagesForVCP[0].content, /TREE#1:toolbox:21850/);

    // 2) 磁盘文件增删引起 fileCount 变化，同话题下 system[0] 保持 100% 字节冻结
    currentSnapshot.workspaces[0].fileCount = 21859;
    const r2 = await run('topic-a', [
        { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
        { id: 'a1', role: 'assistant', content: 'ok', timestamp: 2 },
        { id: 'u2', role: 'user', content: 'next', timestamp: 3 },
    ]);
    assert.equal(expandCalls, 1, '同话题内 fileCount 抖动不得触发重新展开');
    assert.equal(r2.messagesForVCP[0].content, r1.messagesForVCP[0].content);

    // 3) 切换话题独立展开，切回原话题仍命中原冻结快照
    const rb = await run('topic-b', [{ id: 'ub1', role: 'user', content: 'b', timestamp: 4 }]);
    assert.equal(expandCalls, 2);
    assert.match(rb.messagesForVCP[0].content, /TREE#2:toolbox:21859/);
    const r2Again = await run('topic-a', [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }]);
    assert.equal(expandCalls, 2);
    assert.equal(r2Again.messagesForVCP[0].content, r1.messagesForVCP[0].content);

    // 4) 切换活动工作区自动失效
    currentSnapshot.activeWorkspaceId = 'ws-2';
    const r3 = await run('topic-a', [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }]);
    assert.equal(expandCalls, 3);
    assert.match(r3.messagesForVCP[0].content, /TREE#3:chat:814/);

    // 5) 修改展开设置自动失效
    currentSnapshot.promptSettings = { enabled: true, maxChars: 12000, maxDepth: 4 };
    const r4 = await run('topic-a', [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }]);
    assert.equal(expandCalls, 4);
    assert.match(r4.messagesForVCP[0].content, /TREE#4:chat:814/);

    // 6) 手动触发工作区索引重建（workspaceRebuildGeneration 递增）自动失效
    currentSnapshot.workspaceRebuildGeneration = 1;
    currentSnapshot.workspaces[1].fileCount = 820;
    const r5 = await run('topic-a', [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }]);
    assert.equal(expandCalls, 5);
    assert.match(r5.messagesForVCP[0].content, /TREE#5:chat:820/);

    // 7) 话题压缩写入新 checkpoint 锚点时自动失效刷新
    const checkpoint = {
        id: 'cp-1',
        role: 'user',
        content: 'summary',
        timestamp: 50,
        contextCompaction: { kind: 'vchat-context-checkpoint', version: 2, checkpoint: 'summary-v2', shadowedSpans: [[0, 2]] },
    };
    currentSnapshot.workspaces[1].fileCount = 830;
    const r6 = await run('topic-a', [checkpoint, { id: 'u3', role: 'user', content: 'after', timestamp: 51 }]);
    assert.equal(expandCalls, 6);
    assert.match(r6.messagesForVCP[0].content, /TREE#6:chat:830/);

    // 压缩后的后续轮次在同一 checkpoint 锚点下再次保持冻结
    currentSnapshot.workspaces[1].fileCount = 835;
    const r6Frozen = await run('topic-a', [checkpoint, { id: 'u3', role: 'user', content: 'after', timestamp: 51 }]);
    assert.equal(expandCalls, 6);
    assert.equal(r6Frozen.messagesForVCP[0].content, r6.messagesForVCP[0].content);

    // 8) 显式 invalidateWorkspacePromptSnapshot 与 freezeWorkspaceSnapshot: false 立即生效
    assert.equal(invalidateWorkspacePromptSnapshot(electronAPI, { agentId: 'm', topicId: 'topic-a' }), 1);
    const r7 = await run('topic-a', [checkpoint, { id: 'u3', role: 'user', content: 'after', timestamp: 51 }]);
    assert.equal(expandCalls, 7);
    assert.match(r7.messagesForVCP[0].content, /TREE#7:chat:835/);

    const rBypass = await run('topic-a', [checkpoint], { freezeWorkspaceSnapshot: false });
    assert.equal(expandCalls, 8);
    assert.match(rBypass.messagesForVCP[0].content, /TREE#8:chat:835/);

    // 9) 跨客户端重启持久化：全新 electronAPI 实例共享持久 storage，文件数抖动下重启首轮仍 100% 命中冻结快照
    const persistedMem = new Map();
    const mockStorage = {
        getItem: k => (persistedMem.has(k) ? persistedMem.get(k) : null),
        setItem: (k, v) => { persistedMem.set(k, String(v)); },
        removeItem: k => { persistedMem.delete(k); },
    };
    let persistExpandCalls = 0;
    const makeRestartableApi = () => ({
        resolveConversationContext: async () => structuredClone(currentSnapshot),
        expandWorkspacePlaceholders: async text => {
            persistExpandCalls += 1;
            const active = currentSnapshot.workspaces.find(w => w.id === currentSnapshot.activeWorkspaceId);
            return {
                success: true,
                text: text.replaceAll('{{VCPChatWorkSpace}}', `PERSIST#${persistExpandCalls}:${active?.alias}:${active?.fileCount}`),
            };
        },
    });
    const apiBeforeRestart = makeRestartableApi();
    const p1 = await assembleRequestMessages({
        electronAPI: apiBeforeRestart,
        tavernEngine: engine,
        agentConfig,
        history: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }],
        context: { agentId: 'm', topicId: 'topic-persist' },
        workspaceSnapshotStorage: mockStorage,
    });
    assert.equal(persistExpandCalls, 1);
    assert.match(p1.messagesForVCP[0].content, /PERSIST#1:/);

    // 模拟重启客户端（换全新 electronAPI 对象，WeakMap 内存缓存归零）且磁盘 fileCount 发生变化
    currentSnapshot.workspaces[0].fileCount += 37;
    const apiAfterRestart = makeRestartableApi();
    const p2 = await assembleRequestMessages({
        electronAPI: apiAfterRestart,
        tavernEngine: engine,
        agentConfig,
        history: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }],
        context: { agentId: 'm', topicId: 'topic-persist' },
        workspaceSnapshotStorage: mockStorage,
    });
    assert.equal(persistExpandCalls, 1, '重启客户端后仍应命中持久化快照，不重算文件数击穿 system[0]');
    assert.equal(p2.messagesForVCP[0].content, p1.messagesForVCP[0].content);

    // 显式失效同步清理持久化存储，再次展开重新计算
    assert.equal(invalidateWorkspacePromptSnapshot(apiAfterRestart, {
        agentId: 'm',
        topicId: 'topic-persist',
        storage: mockStorage,
    }), 1);
    const p3 = await assembleRequestMessages({
        electronAPI: apiAfterRestart,
        tavernEngine: engine,
        agentConfig,
        history: [{ id: 'u1', role: 'user', content: 'hi', timestamp: 1 }],
        context: { agentId: 'm', topicId: 'topic-persist' },
        workspaceSnapshotStorage: mockStorage,
    });
    assert.equal(persistExpandCalls, 2);
    assert.match(p3.messagesForVCP[0].content, /PERSIST#2:/);
});

test('workspace prompt snapshot never caches transient failure/fallback and evicts LRU beyond 64 topics', async () => {
    let calls = 0;
    const snapshot = {
        success: true,
        rules: [],
        activeWorkspaceId: 'ws-1',
        promptSettings: { enabled: true, maxChars: 20000, maxDepth: 6 },
        workspaces: [{ id: 'ws-1', alias: 'demo', path: 'C:\\ws\\demo', enabled: true }],
    };
    const agentConfig = { name: 'Kerr', systemPrompt: '{{VCPChatWorkSpace}}' };
    const electronAPI = {
        resolveConversationContext: async () => snapshot,
        expandWorkspacePlaceholders: async text => {
            calls += 1;
            if (calls === 1) return { success: false, error: 'busy' };
            if (calls === 2) {
                return { success: true, text: text.replaceAll('{{VCPChatWorkSpace}}', '[VCPChat 工作区 demo 索引不可用: scanning]') };
            }
            return { success: true, text: text.replaceAll('{{VCPChatWorkSpace}}', `OK#${calls}`) };
        },
    };

    const runTopic = topicId => assembleRequestMessages({
        electronAPI,
        agentConfig,
        history: [],
        context: { agentId: 'a', topicId },
    });

    // 失败与瞬态索引不可用不得污染缓存
    const failRes = await runTopic('t-transient');
    assert.match(failRes.messagesForVCP[0].content, /\{\{VCPChatWorkSpace\}\}/);
    const unavailableRes = await runTopic('t-transient');
    assert.match(unavailableRes.messagesForVCP[0].content, /索引不可用: scanning/);
    const okRes = await runTopic('t-transient');
    assert.match(okRes.messagesForVCP[0].content, /OK#3/);
    const hitRes = await runTopic('t-transient');
    assert.equal(calls, 3, '恢复正常展开后才开始命中缓存');
    assert.equal(hitRes.messagesForVCP[0].content, okRes.messagesForVCP[0].content);

    // 超过 64 个话题后最旧条目按 LRU 淘汰
    for (let i = 0; i < 64; i += 1) {
        await runTopic(`t-lru-${i}`);
    }
    assert.equal(calls, 3 + 64);
    const evicted = await runTopic('t-transient');
    assert.equal(calls, 3 + 64 + 1, '第 65 个话题写入后最旧话题应被 LRU 淘汰并重新展开');
    assert.match(evicted.messagesForVCP[0].content, /OK#68/);
});