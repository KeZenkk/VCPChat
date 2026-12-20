import { createSingleChatRequestOrchestrator } from './singleChatRequestOrchestrator.js';
import { normalizeContextUsage } from './streamTransientHistory.js';
import {
    buildOutboundAnchors,
    formatTopicRef,
    isClientContextContinuityEnabled,
} from './contextContinuityClient.js';

export const DEFAULT_TOPIC_REPLY_INVITE = '[系统提示:] 话题中有新的伙伴留言，现在请结合上下文回应。需要回信时可自行调用 TopicSponsor；无需回信时正常回复即可。';

/** Prepare before acknowledging acceptance. No GUI selection or Flowlock session mutation. */
export async function prepareTopicAdmissionSingleChat({
    request, api, settings, persistAssistant, onCommitted, onFinalized, onStarting, createRequestTextOptions,
    contextContinuityCoordinator = null,
}) {
    if (request.scope.itemType !== 'agent') throw new TypeError('Single chat requires agent target');
    const { itemId: agentId, topicId } = request.scope;
    const [agentConfig, history] = await Promise.all([
        api.getAgentConfig(agentId), api.getChatHistory(agentId, topicId),
    ]);
    if (!agentConfig || agentConfig.error || !Array.isArray(history)) {
        throw new Error(agentConfig?.error || '无法读取目标话题');
    }
    const orchestrator = createSingleChatRequestOrchestrator({
        electronAPI: api,
        contextContinuityCoordinator,
    });
    const messageId = `admission_${request.token}`;
    const topicRef = formatTopicRef(agentId, topicId);
    const context = {
        agentId, topicId, itemType: 'agent', agentName: agentConfig.name,
        avatarUrl: agentConfig.avatarUrl,
        avatarColor: agentConfig.avatarCalculatedColor || agentConfig.avatarColor,
        admissionToken: request.token,
    };
    const currentUserMessageId = request.automatic ? undefined : request.messageId;
    const requestHistory = history.filter(message => !message.isThinking);
    const prepared = await orchestrator.buildRequest({
        ...createRequestTextOptions?.(agentConfig, requestHistory, currentUserMessageId),
        settings, agentConfig,
        history: history.filter(message => !message.isThinking),
        messageId, context,
        currentUserMessageId: request.automatic ? undefined : request.messageId,
        temporaryPrompt: request.automatic ? request.invitePrompt || DEFAULT_TOPIC_REPLY_INVITE : undefined,
    });
    if (!settings.vcpServerUrl) throw new Error('VCP 服务器 URL 未配置');
    return {
        messageId,
        async start() {
            await onStarting?.({
                scope: request.scope, streaming: prepared.modelConfig.stream === true,
                message: {
                    id: messageId, role: 'assistant', name: agentConfig.name, agentId, topicId,
                    admissionToken: request.token, context,
                    // 记下回的是哪条用户消息：发出后很快按停止时连同它一起撤回（mainChatSendOwner）
                    ...(currentUserMessageId ? { replyToMessageId: currentUserMessageId } : {}),
                    avatarUrl: context.avatarUrl, avatarColor: context.avatarColor,
                    content: '', isThinking: true, timestamp: Date.now(),
                },
            });
            const abortCce = () => {
                if (contextContinuityCoordinator && topicRef) {
                    contextContinuityCoordinator.abortPendingCandidate?.({
                        topicRef,
                        branchRef: context.branchRef || 'main',
                        turnRef: messageId,
                    });
                }
            };
            let result;
            try {
                result = await orchestrator.sendPrepared(prepared, settings);
            } catch (sendErr) {
                abortCce();
                throw sendErr;
            }
            if (
                contextContinuityCoordinator
                && topicRef
                && result?.cceCandidate?.candidateRef
                && isClientContextContinuityEnabled(settings)
            ) {
                contextContinuityCoordinator.noteServerCandidate?.({
                    topicRef,
                    branchRef: context.branchRef || 'main',
                    candidateRef: result.cceCandidate.candidateRef,
                    turnRef: messageId,
                    baseRevision: result.cceCandidate.baseRevision,
                    expiresAt: result.cceCandidate.expiresAt,
                });
            }
            if (prepared.modelConfig.stream === true) {
                // 用户按停止、页面已在本地收尾（并放开了话题），首包前断开不算失败
                if (result?.aborted === true) {
                    abortCce();
                    return;
                }
                if (!result?.streamingStarted || result.streamError) {
                    abortCce();
                    throw new Error(result?.error || '流式启动失败');
                }
                // StreamCoordinator persists the response and releases admissionToken.
                return;
            }
            const response = result?.response ?? result;
            if (response?.error || !response?.choices?.length) {
                abortCce();
                throw new Error(response?.error || '未知响应格式');
            }
            const message = {
                id: messageId, role: 'assistant', name: agentConfig.name, agentId,
                admissionToken: request.token, admissionTerminal: true,
                avatarUrl: context.avatarUrl, avatarColor: context.avatarColor,
                content: response.choices[0].message.content,
                timestamp: Date.now(), finishReason: 'completed', isThinking: false,
            };
            const contextUsage = normalizeContextUsage(response.usage);
            if (contextUsage) message.contextUsage = contextUsage;
            try {
                await persistAssistant(request.scope, message);
            } catch (persistErr) {
                abortCce();
                throw persistErr;
            }
            if (contextContinuityCoordinator && topicRef && isClientContextContinuityEnabled(settings)) {
                let committedAnchors = [];
                try {
                    const latestHistory = await api.getChatHistory(agentId, topicId);
                    const source = Array.isArray(latestHistory) ? latestHistory : [...requestHistory, message];
                    committedAnchors = buildOutboundAnchors(
                        source.filter(m => m && m.isThinking !== true),
                        { topicRef },
                    );
                } catch {
                    committedAnchors = buildOutboundAnchors([...requestHistory, message], { topicRef });
                }
                contextContinuityCoordinator.confirmHistoryPersisted?.({
                    topicRef,
                    branchRef: context.branchRef || 'main',
                    turnRef: messageId,
                    candidateRef: result?.cceCandidate?.candidateRef || null,
                    committedAnchors,
                });
            }
            const released = await api.topicAdmissionRelease(request.scope, request.token, { saved: true });
            if (!released?.success) throw new Error(released?.error || released?.code || '入场租约释放失败');
            try { await onCommitted?.(request.scope); }
            catch (error) { console.error('[AdmissionSingleChat] post-commit projection failed', error); }
            try {
                await onFinalized?.({
                    type: 'end', messageId, context, content: message.content,
                    finishReason: message.finishReason, error: null,
                });
            } catch (error) {
                console.error('[AdmissionSingleChat] post-commit finalization failed', error);
            }
        },
    };
}