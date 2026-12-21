/**
 * VCPChat — CCE v2 客户端历史锚点、协议协商、持久化确认与删改/遗忘通知层
 *
 * 严格遵循 docs/CONTEXT_CONTINUITY_ENGINE.md §21–22：
 * - VCPChat 始终是原始历史、编辑、删除、分叉、重生成与检查点的唯一权威。
 * - 不把派生注入伪装成真人消息写回 history.json；不把 UI 隐藏当成清除。
 * - 不使用数组下标、首句文本或气泡内容冒充稳定身份。
 * - 仅在显式启用时向 vcpchatExtensions.contextContinuity 注入协议信封；旧后端或关闭时零影响。
 */

export const CCE_CLIENT_PROTOCOL_VERSION = 2;

const ALLOWED_CLIENT_RAG_MODES = Object.freeze(new Set([
    'in_place_replay',
    'tail_ephemeral',
    'epoch_delta_replay',
]));

export function normalizeClientRagMode(mode) {
    if (typeof mode !== 'string') return null;
    const normalized = mode.trim().toLowerCase();
    return ALLOWED_CLIENT_RAG_MODES.has(normalized) ? normalized : null;
}

export function isClientContextContinuityEnabled(settings) {
    return settings?.enableContextContinuity === true;
}

export function formatTopicRef(agentId, topicId) {
    const a = String(agentId || '').trim();
    const t = String(topicId || '').trim();
    if (!a || !t) return '';
    return `${a}:${t}`;
}

export function createBrowserForgetStorage(prefix = 'vcp_cce_forget_v1:') {
    const mem = new Map();
    const getStore = () => {
        try {
            const candidate = typeof globalThis !== 'undefined' ? globalThis.localStorage : null;
            if (
                candidate
                && typeof candidate.getItem === 'function'
                && typeof candidate.setItem === 'function'
                && typeof candidate.removeItem === 'function'
            ) {
                return candidate;
            }
        } catch { /* ignore restricted storage */ }
        return null;
    };
    return {
        loadForgetRules(scopeKey) {
            const store = getStore();
            if (store) {
                try {
                    const raw = store.getItem(`${prefix}${scopeKey}`);
                    if (!raw) return [];
                    const parsed = JSON.parse(raw);
                    return Array.isArray(parsed) ? parsed : [];
                } catch {
                    return [];
                }
            }
            return mem.get(scopeKey) || [];
        },
        saveForgetRules(scopeKey, rules) {
            const safeRules = Array.isArray(rules) ? rules : [];
            const store = getStore();
            if (store) {
                try {
                    if (safeRules.length === 0) store.removeItem(`${prefix}${scopeKey}`);
                    else store.setItem(`${prefix}${scopeKey}`, JSON.stringify(safeRules));
                    return;
                } catch { /* fallback to memory */ }
            }
            mem.set(scopeKey, safeRules);
        },
    };
}

/**
 * 对比同一话题前后两次持久化历史（自动过滤流式 isThinking 占位），
 * 仅在已有前缀被删减、改写或插入检查点时判定为失效；纯尾部正常追加绝不误报。
 */
export function detectHistoryInvalidation(prevAnchors, nextMessages, { topicRef = 'default' } = {}) {
    const filtered = Array.isArray(nextMessages)
        ? nextMessages.filter((m) => m && typeof m === 'object' && m.isThinking !== true)
        : [];
    const nextAnchors = buildOutboundAnchors(filtered, { topicRef });
    if (!Array.isArray(prevAnchors)) {
        return { invalidated: false, reason: 'baseline', affectedRefs: [], bumpWindow: false, anchors: nextAnchors };
    }
    const affected = new Set();
    let changed = false;
    let truncated = false;
    let newCheckpoint = false;

    if (nextAnchors.length < prevAnchors.length) {
        truncated = true;
        changed = true;
        for (let i = nextAnchors.length; i < prevAnchors.length; i++) {
            if (prevAnchors[i]?.messageId) affected.add(prevAnchors[i].messageId);
        }
    }

    const commonLen = Math.min(prevAnchors.length, nextAnchors.length);
    for (let i = 0; i < commonLen; i++) {
        const prev = prevAnchors[i];
        const next = nextAnchors[i];
        if (prev.messageId !== next.messageId || prev.contentHash !== next.contentHash) {
            changed = true;
            if (prev.messageId) affected.add(prev.messageId);
            if (next.messageId) affected.add(next.messageId);
            if (next.isCheckpoint && !prev.isCheckpoint) newCheckpoint = true;
        }
    }

    if (!changed) {
        for (let i = prevAnchors.length; i < nextAnchors.length; i++) {
            if (nextAnchors[i]?.isCheckpoint) {
                changed = true;
                newCheckpoint = true;
                if (nextAnchors[i].messageId) affected.add(nextAnchors[i].messageId);
            }
        }
    }

    if (!changed) {
        return { invalidated: false, reason: 'append_only', affectedRefs: [], bumpWindow: false, anchors: nextAnchors };
    }
    return {
        invalidated: true,
        reason: newCheckpoint ? 'context_checkpoint' : (truncated ? 'history_truncated' : 'history_edited'),
        affectedRefs: Array.from(affected).slice(0, 128),
        bumpWindow: newCheckpoint,
        anchors: nextAnchors,
    };
}

export function parseCceCandidateReceipt(raw) {
    if (!raw) return null;
    let obj = raw;
    if (typeof raw === 'string') {
        if (raw.length > 2048) return null;
        try {
            obj = JSON.parse(raw);
        } catch {
            return null;
        }
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const candidateRef = typeof obj.candidateRef === 'string' ? obj.candidateRef.trim() : '';
    const turnRef = typeof obj.turnRef === 'string' ? obj.turnRef.trim() : '';
    if (!candidateRef || candidateRef.length > 128) return null;
    const baseRevision = Number.isSafeInteger(obj.baseRevision) && obj.baseRevision >= 0
        ? obj.baseRevision
        : undefined;
    const expiresAt = typeof obj.expiresAt === 'number' && Number.isFinite(obj.expiresAt)
        ? obj.expiresAt
        : undefined;
    return Object.freeze({
        candidateRef,
        ...(turnRef ? { turnRef } : {}),
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
}

export const DEFAULT_CCE_CAPABILITIES = Object.freeze([
    'surface_replay',
    'commit_ack',
    'invalidation_signal',
    'forget_rules',
    'header_candidate',
    'delta_rag',
]);

function extractText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
            .join('\n');
    }
    return '';
}

/**
 * 浏览器与 Node 兼容的确定性 64 位 FNV-1a 双半摘要（零 Node 专有依赖，避免渲染层崩溃）。
 */
function deterministicDigest(text) {
    const str = String(text ?? '');
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193);
        h2 ^= ch + (i & 0xff);
        h2 = Math.imul(h2, 0x85ebca6b);
    }
    return `fnv:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function classifyMsgToolRep(msg) {
    if (!msg || typeof msg !== 'object') return 'none';
    if (msg.role === 'tool' || (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)) {
        return 'native_fc';
    }
    const txt = extractText(msg.content);
    if (txt.includes('<<<[VCP_TOOL_BATCH_START:')) return 'hosted_receipt';
    if (txt.includes('<!-- VCP_TOOL_PAYLOAD -->') || txt.includes('<<<[TOOL_REQUEST]>>>')) return 'text_protocol';
    return 'none';
}

function stableMessageIdOf(message, fallbackSalt) {
    if (message?.id !== undefined && message?.id !== null && String(message.id).trim()) {
        return String(message.id).trim();
    }
    if (message?.__vcpchatTimestampMeta?.messageId) {
        return String(message.__vcpchatTimestampMeta.messageId).trim();
    }
    // 绝不拿裸下标充当稳定 ID；无 ID 时用内容+时间+角色哈希并显式标注合成锚点
    return `anon_${deterministicDigest(`${fallbackSalt}|${message?.role || ''}|${message?.timestamp || ''}|${extractText(message?.content).slice(0, 128)}`)}`;
}

/**
 * 基于最终出站 messages[] 生成稳定、单调、无权力的 anchors[]。
 */
export function buildOutboundAnchors(messages, { maxAnchors = 1024, topicRef = 'default' } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const anchors = [];
    const seenOrdinal = new Map();
    let prevHash = 'root';
    const limit = Math.min(messages.length, Math.max(1, maxAnchors));
    for (let i = 0; i < limit; i++) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;
        const role = String(msg.role || '');
        if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) continue;
        const messageId = stableMessageIdOf(msg, topicRef);
        const ordinal = seenOrdinal.get(messageId) || 0;
        seenOrdinal.set(messageId, ordinal + 1);
        const text = extractText(msg.content);
        const contentHash = deterministicDigest(`${role}|${text}|${Array.isArray(msg.tool_calls) ? msg.tool_calls.map((c) => c?.id || '').join(',') : ''}|${msg.tool_call_id || ''}`);
        const revision = msg.revision !== undefined && msg.revision !== null
            ? String(msg.revision)
            : (typeof msg.updatedAt === 'number' ? `u${msg.updatedAt}` : contentHash);
        const groupId = msg.tool_call_id
            ? `tc:${msg.tool_call_id}`
            : (Array.isArray(msg.tool_calls) && msg.tool_calls[0]?.id ? `tc:${msg.tool_calls[0].id}` : null);
        anchors.push(Object.freeze({
            messageId,
            revision,
            ordinal,
            messageIndex: i,
            role,
            groupId,
            toolRep: classifyMsgToolRep(msg),
            prevHash,
            contentHash,
            isCheckpoint: msg.__vcpContextCheckpoint === true || text.includes('<context_checkpoint'),
        }));
        prevHash = contentHash;
    }
    return anchors;
}

/**
 * 创建会话级 CCE v2 协调器：
 * - 记录持久化提交版本（只在 ChatHistoryMutationAuthority / Persistence 成功后推进）
 * - 暂存服务端 candidateRef，持久化确认后才随下次请求发出 commitAck
 * - 记录编辑/删除/重生成/话题忘记事件（忘掉规则独立保存，跨切窗与回退不丢失）
 */
export function createClientContextContinuityCoordinator({ storage = null, maxPendingPerTopic = 16, now = () => Date.now() } = {}) {
    const states = new Map();

    const scopeKey = (topicRef, branchRef = 'main') => `${String(topicRef || '').trim()}::${String(branchRef || 'main').trim()}`;

    const ensureState = (topicRef, branchRef = 'main') => {
        const key = scopeKey(topicRef, branchRef);
        let st = states.get(key);
        if (!st) {
            st = {
                topicRef: String(topicRef || '').trim(),
                branchRef: String(branchRef || 'main').trim(),
                committedRevision: 0,
                windowGeneration: 1,
                invalidationEpoch: 0,
                pendingCandidate: null,
                pendingCommitAck: null,
                pendingInvalidations: [],
                forgetRules: new Map(),
                lastKnownHistoryDigest: null,
                lastSavedAnchors: null,
                persistedForgetLoaded: false,
            };
            states.set(key, st);
        }
        if (storage && !st.persistedForgetLoaded && typeof storage.loadForgetRules === 'function') {
            try {
                const loaded = storage.loadForgetRules(key);
                if (Array.isArray(loaded)) {
                    for (const rule of loaded) {
                        if (rule && rule.targetRef) st.forgetRules.set(rule.targetRef, rule);
                    }
                }
            } catch { /* 忽略外部存储读错 */ }
            st.persistedForgetLoaded = true;
        }
        return st;
    };

    const persistForget = (key, st) => {
        if (storage && typeof storage.saveForgetRules === 'function') {
            try {
                storage.saveForgetRules(key, Array.from(st.forgetRules.values()));
            } catch { /* 不阻塞聊天 */ }
        }
    };

    return {
        /**
         * 记录服务端下发的短期 candidateRef（仅暂存，不等于已提交）。
         */
        noteServerCandidate({ topicRef, branchRef = 'main', candidateRef, turnRef, baseRevision, expiresAt }) {
            if (!topicRef || !candidateRef) return false;
            const st = ensureState(topicRef, branchRef);
            if (typeof expiresAt === 'number' && expiresAt <= now()) return false;
            if (typeof baseRevision === 'number' && baseRevision !== st.committedRevision) {
                return false;
            }
            st.pendingCandidate = {
                candidateRef: String(candidateRef),
                turnRef: String(turnRef || ''),
                baseRevision: typeof baseRevision === 'number' ? baseRevision : st.committedRevision,
                expiresAt: typeof expiresAt === 'number' ? expiresAt : (now() + 1_800_000),
            };
            return true;
        },

        /**
         * 仅在历史仓储确认持久化成功后调用：推进 committedRevision 并生成待随下轮携带的 commitAck。
         */
        confirmHistoryPersisted({ topicRef, branchRef = 'main', turnRef = null, committedAnchors = [], candidateRef = null }) {
            if (!topicRef) return null;
            const st = ensureState(topicRef, branchRef);
            st.committedRevision += 1;
            const activeStreamTurnMatch = Boolean(
                st.pendingCandidate
                && turnRef
                && st.pendingCandidate.turnRef
                && st.pendingCandidate.turnRef === turnRef
                && (!candidateRef || st.pendingCandidate.candidateRef === candidateRef)
            );
            const matchCand = st.pendingCandidate
                && (!candidateRef || st.pendingCandidate.candidateRef === candidateRef)
                && (!turnRef || !st.pendingCandidate.turnRef || st.pendingCandidate.turnRef === turnRef)
                && (st.pendingCandidate.expiresAt > now() || activeStreamTurnMatch);
            if (matchCand) {
                st.pendingCommitAck = {
                    candidateRef: st.pendingCandidate.candidateRef,
                    committedRevision: st.committedRevision,
                    committedAnchors: Array.isArray(committedAnchors)
                        ? committedAnchors.slice(0, 1024).map((a) => (typeof a === 'string' ? a : `${a.messageId}@${a.revision}`))
                        : [],
                };
                st.pendingCandidate = null;
            }
            return {
                committedRevision: st.committedRevision,
                hasCommitAck: Boolean(st.pendingCommitAck),
            };
        },

        /**
         * 取消/中断/流式失败：丢弃未持久化候选，绝不推进提交基线。
         */
        abortPendingCandidate({ topicRef, branchRef = 'main', turnRef = null }) {
            if (!topicRef) return;
            const st = ensureState(topicRef, branchRef);
            if (!turnRef || !st.pendingCandidate || st.pendingCandidate.turnRef === turnRef) {
                st.pendingCandidate = null;
            }
        },

        /**
         * 记录编辑、删除、重生成、撤权或检查点重建，立即递增 invalidationEpoch 并作废待确认候选。
         */
        recordInvalidation({ topicRef, branchRef = 'main', reason = 'history_edit', affectedRefs = [], bumpWindow = false, scope = 'topic' }) {
            if (!topicRef) return null;
            const st = ensureState(topicRef, branchRef);
            st.invalidationEpoch += 1;
            if (bumpWindow) st.windowGeneration += 1;
            st.pendingCandidate = null;
            st.pendingCommitAck = null;
            const record = Object.freeze({
                scope,
                invalidationEpoch: st.invalidationEpoch,
                affectedRefs: Object.freeze(Array.isArray(affectedRefs) ? affectedRefs.map(String).slice(0, 128) : []),
                reason: String(reason || 'history_edit'),
            });
            st.pendingInvalidations.push(record);
            if (st.pendingInvalidations.length > maxPendingPerTopic) {
                st.pendingInvalidations.splice(0, st.pendingInvalidations.length - maxPendingPerTopic);
            }
            return record;
        },

        /**
         * 记录“本话题忘掉某条记忆”的持久排除规则，并同步触发失效。
         */
        addForgetRule({ topicRef, branchRef = 'main', targetRef, kind = 'entry', reason = 'user_forget' }) {
            if (!topicRef || !targetRef) return null;
            const key = scopeKey(topicRef, branchRef);
            const st = ensureState(topicRef, branchRef);
            const rule = Object.freeze({
                targetRef: String(targetRef),
                kind: String(kind || 'entry'),
                reason: String(reason || 'user_forget'),
            });
            st.forgetRules.set(rule.targetRef, rule);
            persistForget(key, st);
            this.recordInvalidation({
                topicRef,
                branchRef,
                reason: 'user_forget',
                affectedRefs: [rule.targetRef],
            });
            return rule;
        },

        /**
         * 构造出站请求携带的 vcpchatExtensions.contextContinuity 信封。
         */
        buildEnvelope({ topicRef, branchRef = 'main', turnRef, messages = [], capabilities = DEFAULT_CCE_CAPABILITIES, ragMode = null, consumeTransient = true }) {
            if (!topicRef || !turnRef) return null;
            const st = ensureState(topicRef, branchRef);
            const anchors = buildOutboundAnchors(messages, { topicRef });
            const normalizedRagMode = normalizeClientRagMode(ragMode);
            const envelope = {
                version: CCE_CLIENT_PROTOCOL_VERSION,
                capabilities: Array.from(capabilities),
                topicRef: st.topicRef,
                branchRef: st.branchRef,
                baseRevision: st.committedRevision,
                windowGeneration: st.windowGeneration,
                turnRef: String(turnRef),
                anchors,
                ...(normalizedRagMode ? { ragMode: normalizedRagMode } : {}),
                ...(st.pendingCommitAck ? { commitAck: st.pendingCommitAck } : {}),
                ...(st.pendingInvalidations.length > 0 ? { invalidations: st.pendingInvalidations.slice() } : {}),
                ...(st.forgetRules.size > 0 ? { forgetRules: Array.from(st.forgetRules.values()) } : {}),
            };
            if (consumeTransient) {
                st.pendingCommitAck = null;
                st.pendingInvalidations = [];
            }
            return envelope;
        },

        getState(topicRef, branchRef = 'main') {
            const st = ensureState(topicRef, branchRef);
            return Object.freeze({
                topicRef: st.topicRef,
                branchRef: st.branchRef,
                committedRevision: st.committedRevision,
                windowGeneration: st.windowGeneration,
                invalidationEpoch: st.invalidationEpoch,
                hasPendingCandidate: Boolean(st.pendingCandidate),
                hasPendingCommitAck: Boolean(st.pendingCommitAck),
                pendingInvalidationCount: st.pendingInvalidations.length,
                forgetRuleCount: st.forgetRules.size,
            });
        },

        /**
         * 载入已有话题时立下锚点基线，确保随后首次编辑/删除即可准确触发 invalidation。
         * 默认仅在尚未建立基线时写入（避免切窗刷新覆盖已追踪状态）。
         */
        seedHistoryBaseline({ topicRef, branchRef = 'main', messages = [], force = false }) {
            if (!topicRef) return null;
            const st = ensureState(topicRef, branchRef);
            if (!force && Array.isArray(st.lastSavedAnchors)) {
                return st.lastSavedAnchors.length;
            }
            const res = detectHistoryInvalidation(null, messages, { topicRef: st.topicRef });
            st.lastSavedAnchors = res.anchors;
            return res.anchors.length;
        },

        /**
         * 监听仓储保存完成后的全量历史：纯尾部追加静默更新基线；
         * 删减/编辑/重生成/插入检查点则自动发出 invalidation 并作废挂起候选。
         */
        observeSavedHistory({ topicRef, branchRef = 'main', messages = [] }) {
            if (!topicRef) return { invalidated: false, reason: 'missing_topic' };
            const st = ensureState(topicRef, branchRef);
            const diff = detectHistoryInvalidation(st.lastSavedAnchors, messages, { topicRef: st.topicRef });
            st.lastSavedAnchors = diff.anchors;
            if (!diff.invalidated) {
                return { invalidated: false, reason: diff.reason };
            }
            const record = this.recordInvalidation({
                topicRef: st.topicRef,
                branchRef: st.branchRef,
                reason: diff.reason,
                affectedRefs: diff.affectedRefs,
                bumpWindow: diff.bumpWindow,
            });
            return { invalidated: true, reason: diff.reason, record };
        },
    };
}
