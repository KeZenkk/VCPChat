import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeToolCallStream } from '../modules/chat/nativeToolCallStream.js';
import {
    appendAssistantSegmentText,
    expandHostedHistoryMessage,
    reconcileEditedAssistantSegments,
} from '../modules/chat/hostedToolHistory.js';
import { createStreamSession } from '../modules/chat/streamSession.js';
import { createStreamCoordinator } from '../modules/chat/streamCoordinator.js';
import { createStreamTransientHistory } from '../modules/chat/streamTransientHistory.js';
import { createMainChatStreamConsumer } from '../modules/renderer/mainChatStreamConsumer.js';

const BATCH_TS = '2026-12-21T21:30:00.000+08:00';
const makeReceipt = summary => `\n<<<[ROLE_DIVIDE_USER]>>>\n\n<<<[VCP_TOOL_BATCH_START:${BATCH_TS}]>>>\n\n[本轮工具调用摘要:]\n${summary}\n[本轮工具调用摘要结束]\n\n<<<[VCP_TOOL_BATCH_END:${BATCH_TS}]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;

test('multi-hop hosted turn persists final-hop vcp_reasoning_content on leaf segment and replays exact Stravia signature', async () => {
    const parser = createNativeToolCallStream();
    const session = createStreamSession({ sessionId: 's-multi', conversationKey: 'agent:nova/topic:t1' });

    const feedRawChunk = rawChunk => {
        for (const normalized of parser.push(rawChunk)) {
            session.pushChunk(normalized);
        }
    };

    const hop1Reasoning = '[Stravia · Thinking · Hop1]\n筹划首跳检查\n[/Stravia][Stravia · Ref · Hop1Sig]';
    const hop2Reasoning = '[Stravia · Thinking · Hop2]\n筹划次跳核验\n[/Stravia]';
    const finalLeafReasoning = '[Stravia · Thinking · Leaf]\n收束最终报告\n[/Stravia][Stravia · Ref · LeafSig13389]';

    // Hop 1: pure tool call
    feedRawChunk({ choices: [{ index: 0, delta: { content: `<think>\n${hop1Reasoning}\n</think>\n` }, finish_reason: null }] });
    feedRawChunk({
        choices: [{
            index: 0,
            delta: {
                tool_calls: [{
                    index: 0,
                    id: 'call_hop1',
                    type: 'function',
                    extra_content: { google: { thought_signature: 'sig_hop1' } },
                    function: { name: 'vcptools', arguments: '{"tool_name":"PowerShellExecutor"}' },
                }],
                vcp_reasoning_content: hop1Reasoning,
                vcp_tool_calls_complete: true,
            },
            finish_reason: null,
        }],
    });
    feedRawChunk({ choices: [{ index: 0, delta: { content: makeReceipt('PowerShellExecutor 调用成功。') }, finish_reason: null }] });
    feedRawChunk({
        choices: [{
            index: 0,
            delta: { vcp_tool_results: [{ tool_call_id: 'call_hop1', content: 'PID 29624 OK' }] },
            finish_reason: null,
        }],
    });

    // Hop 2: progress text + tool call
    feedRawChunk({ choices: [{ index: 0, delta: { content: `<think>\n${hop2Reasoning}\n</think>\n进度：已核实前端进程。` }, finish_reason: null }] });
    feedRawChunk({
        choices: [{
            index: 0,
            delta: {
                tool_calls: [{
                    index: 0,
                    id: 'call_hop2',
                    type: 'function',
                    extra_content: { google: { thought_signature: 'sig_hop2' } },
                    function: { name: 'vcptools', arguments: '{"tool_name":"MottyController"}' },
                }],
                vcp_reasoning_content: hop2Reasoning,
                vcp_tool_calls_complete: true,
            },
            finish_reason: null,
        }],
    });
    feedRawChunk({ choices: [{ index: 0, delta: { content: makeReceipt('MottyController 调用成功。') }, finish_reason: null }] });
    feedRawChunk({
        choices: [{
            index: 0,
            delta: { vcp_tool_results: [{ tool_call_id: 'call_hop2', content: 'NODE 13388 OK' }] },
            finish_reason: null,
        }],
    });

    // Hop 3 (Final Leaf): <think> + visible HTML + final stop chunk with vcp_reasoning_content
    const leafVisibleHtml = '<div id="vcp-root" class="demo">终稿正文</div>';
    feedRawChunk({ choices: [{ index: 0, delta: { content: `<think>\n${finalLeafReasoning}\n</think>\n${leafVisibleHtml}` }, finish_reason: null }] });
    feedRawChunk({
        choices: [{
            index: 0,
            delta: { vcp_reasoning_content: finalLeafReasoning },
            finish_reason: 'stop',
        }],
    });
    for (const rest of parser.flush()) session.pushChunk(rest);
    session.terminal('completed', { finishReason: 'stop' });

    const snap = session.snapshot;
    let baseHistory = [{ id: 'u1', role: 'user', timestamp: 1 }];
    const context = { agentId: 'nova', topicId: 't1' };
    const transient = createStreamTransientHistory({
        repository: { getHistory: async () => structuredClone(baseHistory) },
        currentHistory: { get: () => baseHistory, replace: next => { baseHistory = next; } },
    });
    await transient.prepare({ id: 'm-multi', role: 'assistant', replyToMessageId: 'u1', timestamp: 2 }, context, { visible: true });
    const finalized = await transient.finalize({
        messageId: 'm-multi',
        context,
        content: snap.text,
        assistantSegments: snap.assistantSegments,
        reasoning_content: snap.reasoning_content,
        finishReason: 'completed',
        visible: true,
    });

    const saved = finalized.message;
    assert.equal(saved.reasoning_content, undefined, 'multi-hop message stores reasoning per segment, not top-level');
    assert.equal(saved.assistantSegments.map(s => s.content ?? '').join(''), saved.content, 'flat text invariant must hold');
    assert.equal(saved.assistantSegments.at(-1).reasoning_content, finalLeafReasoning);

    // Cross-turn replay with preserveNativeFc: true
    const replayed = expandHostedHistoryMessage(saved, { preserveNativeFc: true });
    assert.deepEqual(replayed.map(m => m.role), ['assistant', 'tool', 'assistant', 'tool', 'assistant']);
    assert.equal(replayed[0].reasoning_content, hop1Reasoning);
    assert.equal(replayed[2].reasoning_content, hop2Reasoning);
    assert.equal(replayed[4].reasoning_content, finalLeafReasoning);

    // Simulate agentConfig.stripRegexes stripping <think>...</think> on outbound replay
    const strippedLeafContent = replayed[4].content.replace(/<think>[\s\S]*?<\/think>\s*/gi, '');
    assert.equal(strippedLeafContent, leafVisibleHtml);

    // Compaction mode (onSealedCalls) must NOT leak reasoning_content
    const compacted = expandHostedHistoryMessage(saved, { onSealedCalls: () => {} });
    assert.equal(compacted.some(m => 'reasoning_content' in m), false);

    // Editing final leaf prose invalidates only the edited leaf signature while preserving prior tool-hop signatures
    const editedText = saved.content.replace('终稿正文', '人工修订后的终稿');
    const reconciled = reconcileEditedAssistantSegments(saved.assistantSegments, editedText);
    assert.equal(reconciled.at(-1).reasoning_content, undefined);
    const replayedAfterEdit = expandHostedHistoryMessage(
        { ...saved, content: editedText, assistantSegments: reconciled },
        { preserveNativeFc: true },
    );
    assert.equal(replayedAfterEdit[0].reasoning_content, hop1Reasoning);
    assert.equal(replayedAfterEdit[2].reasoning_content, hop2Reasoning);
    assert.equal(replayedAfterEdit[4].reasoning_content, undefined);
});

test('single-hop stream persists top-level reasoning_content via mainChatStreamConsumer and clears it on non-reasoning regeneration', async () => {
    let durableHistory = [{ id: 'u-single', role: 'user', timestamp: 1 }];
    const context = { agentId: 'nova', topicId: 't-single' };
    const transient = createStreamTransientHistory({
        repository: { getHistory: async () => structuredClone(durableHistory) },
        currentHistory: { get: () => durableHistory, replace: next => { durableHistory = next; } },
    });
    await transient.prepare({ id: 'm-single', role: 'assistant', replyToMessageId: 'u-single', timestamp: 2 }, context, { visible: true });

    let persistedTerminal = null;
    const capabilities = {
        start: async () => {},
        append() {},
        projectTerminal: async (messageId, finishReason, ctx, payload) => {
            const res = await transient.finalize({
                messageId,
                context: ctx,
                content: payload.fullResponse,
                assistantSegments: payload.assistantSegments,
                reasoning_content: payload.reasoning_content,
                finishReason,
                visible: true,
            });
            return { messageId, context: ctx, content: payload.fullResponse, finishReason, history: res.history };
        },
        async persistTerminal(projected) {
            persistedTerminal = projected.history.find(m => m.id === projected.messageId);
            return { success: true };
        },
    };

    const singleHopSig = '[Stravia · Thinking · Single]\n直接作答\n[/Stravia][Stravia · Ref · SingleSig]';
    const consumer = createMainChatStreamConsumer({
        type: 'start',
        messageId: 'm-single',
        streamOperationId: 'op-1',
        context,
    }, capabilities);

    await consumer.prepare({ type: 'start', messageId: 'm-single', streamOperationId: 'op-1', context });

    const coordinator = createStreamCoordinator({
        run: async (_req, controls) => {
            const rawFrames = [
                { choices: [{ index: 0, delta: { content: `<think>\n${singleHopSig}\n</think>\n单跳正文` }, finish_reason: null }] },
                { choices: [{ index: 0, delta: { vcp_reasoning_content: singleHopSig }, finish_reason: 'stop' }] },
            ];
            for (const raw of rawFrames) {
                for (const chunk of consumer.normalizeChunks(raw)) controls.pushChunk(chunk);
            }
            for (const chunk of consumer.flushChunks()) controls.pushChunk(chunk);
            return { kind: 'completed', finishReason: 'stop', context };
        },
        persist: value => consumer.persist(value),
    });
    const op = coordinator.start({
        sessionId: 'm-single',
        messageId: 'm-single',
        conversationKey: 'agent:nova/topic:t-single',
    });
    await op.done;

    assert.equal(persistedTerminal.content, `<think>\n${singleHopSig}\n</think>\n单跳正文`);
    assert.equal(persistedTerminal.reasoning_content, singleHopSig);
    assert.equal(persistedTerminal.assistantSegments, undefined);

    // Regeneration without reasoning_content must remove stale signature
    await transient.prepare({ id: 'm-single', role: 'assistant', replyToMessageId: 'u-single', timestamp: 3 }, context, { visible: true });
    const regen = await transient.finalize({
        messageId: 'm-single',
        context,
        content: '普通无思考模型回复',
        finishReason: 'completed',
        visible: true,
    });
    assert.equal(regen.message.reasoning_content, undefined);
});

test('appendAssistantSegmentText preserves existing reasoning_content when extending trailing prose', () => {
    const initial = [Object.freeze({ content: '正文前半', reasoning_content: '[Stravia · Ref · KeepMe]' })];
    const extended = appendAssistantSegmentText(initial, '\n');
    assert.equal(extended.length, 1);
    assert.equal(extended[0].content, '正文前半\n');
    assert.equal(extended[0].reasoning_content, '[Stravia · Ref · KeepMe]');
});

test('messageContextMenu regeneration matches chatContextPipeline [附加图片:] format, wires CCE envelope/candidate, and clears stale single-hop reasoning on edit', async () => {
    const fs = await import('node:fs');
    const menuSrc = fs.readFileSync(new URL('../modules/renderer/messageContextMenu.js', import.meta.url), 'utf8');
    assert.match(menuSrc, /typeof effectiveType === 'string' && effectiveType\.startsWith\('image\/'\)[\s\S]{0,120}\[附加图片:/);
    assert.match(menuSrc, /cceCoordinator\.buildEnvelope\(/);
    assert.match(menuSrc, /cceCoordinator\.noteServerCandidate\?\.\(/);
    assert.match(menuSrc, /cceCoordinator\.confirmHistoryPersisted\?\.\(/);
    assert.match(menuSrc, /delete editedEntry\.reasoning_content/);

    const { buildOutboundAnchors } = await import('../modules/chat/contextContinuityClient.js');
    const longMessages = Array.from({ length: 600 }, (_, i) => ({
        id: `m_${i}`,
        role: i === 0 ? 'system' : (i % 2 === 1 ? 'user' : 'assistant'),
        content: `msg-${i}`,
    }));
    const anchors = buildOutboundAnchors(longMessages, { topicRef: 'agent:long' });
    assert.equal(anchors.length, 600, 'default maxAnchors should support >512 expanded tool-loop messages');
});
