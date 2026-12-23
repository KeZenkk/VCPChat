import '../tavernRulesEngine.js';
import { stripHiddenToolResults } from '../renderer/toolResultRegions.js';
import { isContextCheckpoint, projectContextHistory } from './contextCompactionState.js';
import { expandHostedHistoryMessage } from './hostedToolHistory.js';

function requireDependency(value, name) {
    if (!value) throw new Error(`SingleChatRequestOrchestrator requires ${name}`);
    return value;
}

function normalizeText(value) {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

function normalizeContentParts(content) {
    if (Array.isArray(content)) {
        return content.map(part => ({ ...part }));
    }
    if (content && typeof content === 'object' && typeof content.text === 'string') {
        return [{ type: 'text', text: content.text }];
    }
    return [{ type: 'text', text: normalizeText(content) }];
}

function updateFirstTextPart(content, transform) {
    const parts = normalizeContentParts(content);
    const textIndex = parts.findIndex(part => part?.type === 'text');
    if (textIndex >= 0) {
        parts[textIndex] = {
            ...parts[textIndex],
            text: transform(normalizeText(parts[textIndex].text)),
        };
    } else {
        parts.unshift({ type: 'text', text: transform('') });
    }
    return parts;
}

function attachTimestampMetadata(vcpMessage, historyMessage) {
    if (
        !historyMessage?.id
        || typeof historyMessage.timestamp !== 'number'
        || !Number.isFinite(historyMessage.timestamp)
    ) {
        return vcpMessage;
    }

    return {
        ...vcpMessage,
        __vcpchatTimestampMeta: {
            messageId: historyMessage.id,
            role: vcpMessage.role || historyMessage.role,
            timestamp: historyMessage.timestamp,
        },
    };
}

function getAttachmentData(attachment) {
    return {
        ...(attachment || {}),
        ...((attachment && attachment._fileManagerData) || {}),
    };
}

function getAttachmentPath(attachment, data) {
    // Every stored attachment receives a complete file:// internalPath from
    // fileManager. Preserve that URL regardless of attachment type so Agent
    // tools can locate images, documents, presentations, media and unknown
    // files alike. `src` is the UI-facing alias of the same capability.
    return attachment?.src
        || attachment?.internalPath
        || data?.internalPath
        || attachment?.name
        || data?.name
        || '未知文件';
}

function getAttachmentType(attachment, data) {
    return attachment?.type || data?.type || 'application/octet-stream';
}

function isLiveReferenceAttachment(attachment, data) {
    return attachment?.isLiveReference === true || data?.isLiveReference === true;
}

// 实时引用标签：工作区文件附带工作区别名与相对路径，外部文件注明源文件实时引用。
function describeLiveReference(data) {
    const ref = data?.workspaceRef;
    if (data?.liveSource === 'workspace' || ref) {
        const location = ref?.alias && ref?.relPath ? ` ${ref.alias}: ${ref.relPath}` : '';
        return `工作区${location}，实时文件，可直接修改`;
    }
    if (data?.liveSource === 'external') {
        return '外部源文件实时引用，可直接修改';
    }
    return '笔记区实时文件，可直接修改';
}

function describeLiveReferenceOrigin(data) {
    const ref = data?.workspaceRef;
    if (data?.liveSource === 'workspace' || ref) {
        const location = ref?.alias && ref?.relPath ? ` ${ref.alias}: ${ref.relPath}` : '';
        return `工作区${location}`;
    }
    if (data?.liveSource === 'external') {
        return '外部源文件引用';
    }
    return '笔记区实时文件';
}

// 实时引用状态快照刷新：优先走主进程 readLiveReference（含工作区搬家重定位与存在性判定），向后兼容单测 getTextContent 桩。
async function refreshLiveReferenceSnapshot(electronAPI, attachment, data) {
    if (!isLiveReferenceAttachment(attachment, data)) return null;
    if (data?.binarySkipped === true) {
        return { status: 'binary_skipped', text: null };
    }
    if (data?.oversizePathOnly === true) {
        return { status: 'oversize_path_only', text: null };
    }
    if (electronAPI && typeof electronAPI.readLiveReference === 'function') {
        try {
            const snap = await electronAPI.readLiveReference({ ...attachment, ...data, isLiveReference: true });
            if (snap && typeof snap.status === 'string') {
                return snap;
            }
        } catch (error) {
            console.warn('[SingleChatRequestOrchestrator] readLiveReference 调用异常，回退快照:', error);
            return { status: 'missing', text: null };
        }
    }
    if (!electronAPI || typeof electronAPI.getTextContent !== 'function') return null;
    const source = data?.sourcePath || data?.internalPath || attachment?.internalPath || attachment?.src;
    if (!source) return { status: 'missing', text: null };
    try {
        const result = await electronAPI.getTextContent(source, getAttachmentType(attachment, data));
        if (result && typeof result.text === 'string') {
            return { status: 'live', text: result.text };
        }
        return { status: 'missing', text: null };
    } catch (error) {
        console.warn(
            `[SingleChatRequestOrchestrator] 刷新实时引用 ${attachment?.name || source} 失败，使用快照内容:`,
            error
        );
        return { status: 'missing', text: null };
    }
}

async function refreshLiveReferenceText(electronAPI, attachment, data) {
    const snap = await refreshLiveReferenceSnapshot(electronAPI, attachment, data);
    return snap?.status === 'live' && typeof snap.text === 'string' ? snap.text : null;
}

function appendAttachmentContext(text, attachment, data, liveSnapshotOrText = null) {
    const path = getAttachmentPath(attachment, data);
    const name = attachment?.name || data?.name || '未知文件';
    const type = getAttachmentType(attachment, data);
    const imageFrames = data?.imageFrames || attachment?.imageFrames;
    const liveSnapshot = (liveSnapshotOrText && typeof liveSnapshotOrText === 'object')
        ? liveSnapshotOrText
        : (typeof liveSnapshotOrText === 'string' ? { status: 'live', text: liveSnapshotOrText } : null);
    const fallbackSnapshot = data?.extractedText || attachment?.extractedText || '';
    const extractedText = typeof liveSnapshot?.text === 'string'
        ? liveSnapshot.text
        : fallbackSnapshot;

    if (isLiveReferenceAttachment(attachment, data)) {
        const status = liveSnapshot?.status || (data?.binarySkipped ? 'binary_skipped' : (data?.oversizePathOnly ? 'oversize_path_only' : 'live'));
        const origin = describeLiveReferenceOrigin(data);
        if (status === 'binary_skipped' || data?.binarySkipped === true) {
            return `${text}\n\n[附加文件: ${path} (${origin} · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]`;
        }
        if (status === 'oversize_path_only' || data?.oversizePathOnly === true) {
            return `${text}\n\n[附加文件: ${path} (${origin} · 超大文件未内联全文，可按需通过工具分片读取该路径)]`;
        }
        if (status === 'missing') {
            if (fallbackSnapshot) {
                return `${text}\n\n[附加文件: ${path} (${origin} · 源文件当前未在原路径找到，以下为附加时的历史快照)]\n${fallbackSnapshot}\n[/附加文件结束: ${name}]`;
            }
            return `${text}\n\n[附加文件: ${path} (${origin} · 源文件当前未在原路径找到，无可用文本快照)]`;
        }
        return `${text}\n\n[附加文件: ${path} (${describeLiveReference(data)})]\n${extractedText || ''}\n[/附加文件结束: ${name}]`;
    }

    if (Array.isArray(imageFrames) && imageFrames.length > 0) {
        const totalPages = data?.pdfMeta?.totalPages;
        const pageHint = totalPages
            ? `(扫描版/图像型PDF，已内联 ${imageFrames.length} 页高清多模态图像/共 ${totalPages} 页)`
            : `(扫描版/图像型PDF，已提供 ${imageFrames.length} 页多模态图像)`;
        const summary = extractedText ? `\n${extractedText}` : '';
        return `${text}\n\n[附加文件: ${path} ${pageHint}]${summary}`;
    }
    if (extractedText) {
        return `${text}\n\n[附加文件: ${path}]\n${extractedText}\n[/附加文件结束: ${name}]`;
    }
    if (type.startsWith('image/')) {
        return `${text}\n\n[附加图片: ${path}]`;
    }
    return `${text}\n\n[附加文件: ${path}]`;
}

async function readAttachmentFrames(electronAPI, attachment, data, attachmentReads) {
    const embeddedFrames = data?.imageFrames || attachment?.imageFrames;
    if (Array.isArray(embeddedFrames) && embeddedFrames.length > 0) {
        return {
            type: 'image/jpeg',
            frames: embeddedFrames,
        };
    }

    const type = getAttachmentType(attachment, data);
    const supportsInlinePayload = type.startsWith('image/')
        || type.startsWith('audio/')
        || type.startsWith('video/');
    if (!supportsInlinePayload || typeof electronAPI.getFileAsBase64 !== 'function') {
        return null;
    }

    const source = attachment?.src || attachment?.internalPath || data?.internalPath;
    if (!source) return null;

    // Only content-addressed files from the managed attachment store qualify.
    const { hash, internalFileName, internalPath } = data;
    const cacheable = attachmentReads && !isLiveReferenceAttachment(attachment, data)
        && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)
        && source === internalPath && typeof source === 'string' && source.startsWith('file://')
        && typeof internalFileName === 'string'
        && source.replaceAll('\\', '/').endsWith(`/attachments/${internalFileName}`)
        && (internalFileName === hash || internalFileName.startsWith(`${hash}.`));
    try {
        const result = (cacheable ? attachmentReads.get(source) : undefined)
            ?? await electronAPI.getFileAsBase64(source);
        if (!result?.success || !Array.isArray(result.base64Frames)) {
            console.warn(
                `[SingleChatRequestOrchestrator] 跳过无法读取的附件 ${attachment?.name || source}:`,
                result?.error || '无法读取附件内容'
            );
            return null;
        }
        if (cacheable) attachmentReads.set(source, result);
        return {
            type: type.startsWith('image/') ? 'image/jpeg' : type,
            frames: result.base64Frames,
        };
    } catch (error) {
        console.warn(
            `[SingleChatRequestOrchestrator] 读取附件 ${attachment?.name || source} 时发生异常，已跳过:`,
            error
        );
        return null;
    }
}

// The draft optimizer gets readable content, not the paths or tool hints used by chat Agents.
export async function buildDraftAttachmentParts(attachments, electronAPI, signal) {
    const parts = [];
    for (const attachment of attachments) {
        signal.throwIfAborted();
        if (attachment?.hiddenInContext === true) continue;
        const data = getAttachmentData(attachment);
        const type = getAttachmentType(attachment, data);
        if (/^(audio|video)\//.test(type)) continue;
        const text = (await refreshLiveReferenceText(electronAPI, attachment, data)) ?? data.extractedText;
        signal.throwIfAborted();
        const payload = await readAttachmentFrames(electronAPI, attachment, data);
        signal.throwIfAborted();
        const frames = payload?.type.startsWith('image/') ? payload.frames : [];
        const name = data.name || attachment.originalName || attachment.file?.name || '未知文件';
        parts.push({ type: 'text', text: JSON.stringify({
            attachment: name,
            ...(typeof text === 'string' && text ? { text } : {}),
            ...(frames.length ? { images: frames.length } : {}),
            ...(!text && !frames.length ? { status: '无可读取内容' } : {}),
        }) });
        for (const frame of frames) {
            parts.push({ type: 'image_url', image_url: { url: `data:${payload.type};base64,${frame}` } });
        }
    }
    return parts;
}

async function buildDefaultMessageContent({ message, electronAPI, includeAttachmentFrames = true, attachmentReads }) {
    const originalParts = normalizeContentParts(message?.content);
    let text = stripHiddenToolResults(originalParts.filter(part => part?.type === 'text').map(part => normalizeText(part.text)).join('\n'));
    const attachments = Array.isArray(message?.attachments) ? message.attachments : [];
    const mediaParts = originalParts.filter(part => part?.type !== 'text');

    const allAttachmentsHidden = attachments.length > 0 && attachments.every(att => att?.hiddenInContext === true);
    for (const attachment of attachments) {
        if (attachment?.hiddenInContext === true) continue;
        const data = getAttachmentData(attachment);
        const liveSnap = await refreshLiveReferenceSnapshot(electronAPI, attachment, data);
        text = appendAttachmentContext(text, attachment, data, liveSnap);
        if (!includeAttachmentFrames) continue;
        const framePayload = await readAttachmentFrames(electronAPI, attachment, data, attachmentReads);
        if (!framePayload) continue;

        for (const frame of framePayload.frames) {
            mediaParts.push({
                type: 'image_url',
                image_url: {
                    url: `data:${framePayload.type};base64,${frame}`,
                },
            });
        }
    }

    const parts = [];
    if (text.trim()) parts.push({ type: 'text', text });
    parts.push(...mediaParts);
    if (parts.length === 0 && message?.role === 'user') {
        parts.push({
            type: 'text',
            text: allAttachmentsHidden
                ? '(用户消息中的附件已从上下文隐藏)'
                : '(用户发送了附件，但无文本或可内联内容)',
        });
    }
    return parts;
}

function buildModelConfig(agentConfig = {}, overrides = {}) {
    const streamSetting = agentConfig.streamOutput;
    const stream = streamSetting === undefined
        ? true
        : streamSetting === true || streamSetting === 'true';

    return {
        model: agentConfig.model || 'gemini-pro',
        ...(agentConfig.temperature !== undefined
            && agentConfig.temperature !== null
            && agentConfig.temperature !== ''
            ? { temperature: Number.parseFloat(agentConfig.temperature) }
            : {}),
        ...(agentConfig.maxOutputTokens
            ? { max_tokens: Number.parseInt(agentConfig.maxOutputTokens, 10) }
            : {}),
        ...(agentConfig.contextTokenLimit !== undefined
            && agentConfig.contextTokenLimit !== null
            && agentConfig.contextTokenLimit !== ''
            ? { contextTokenLimit: Number.parseInt(agentConfig.contextTokenLimit, 10) }
            : {}),
        ...(agentConfig.top_p !== undefined
            && agentConfig.top_p !== null
            && agentConfig.top_p !== ''
            ? { top_p: Number.parseFloat(agentConfig.top_p) }
            : {}),
        ...(agentConfig.top_k !== undefined
            && agentConfig.top_k !== null
            && agentConfig.top_k !== ''
            ? { top_k: Number.parseInt(agentConfig.top_k, 10) }
            : {}),
        stream,
        ...overrides,
    };
}

async function loadTavernRules(electronAPI) {
    if (typeof electronAPI.tavernGetRules !== 'function') return [];
    try {
        const result = await electronAPI.tavernGetRules();
        if (!result?.success || !Array.isArray(result.store?.rules)) {
            if (result?.error) {
                console.warn('[SingleChatRequestOrchestrator] Failed to load Tavern rules:', result.error);
            }
            return [];
        }
        return result.store.rules;
    } catch (error) {
        console.warn(
            '[SingleChatRequestOrchestrator] Tavern rules unavailable; continuing without injection:',
            error
        );
        return [];
    }
}

function resolveTavernEngine(explicitEngine) {
    return explicitEngine || globalThis.TavernRulesEngine || null;
}

function applySystemRules(systemPrompt, rules, engine) {
    if (!engine || rules.length === 0) return systemPrompt;
    return engine.applySystemSuffix(systemPrompt, rules, 'agent');
}

function applyUserRules(content, rules, engine) {
    if (!engine || rules.length === 0) return normalizeContentParts(content);
    return updateFirstTextPart(content, text => engine.applyUserSuffix(text, rules, 'agent'));
}

function applyContextRules(messages, rules, engine) {
    if (!engine || rules.length === 0) return messages;
    const systemMessages = messages.filter(message => message.role === 'system');
    const conversationMessages = messages.filter(message => message.role !== 'system');
    const injected = engine.applyContextInject(conversationMessages, rules, 'agent', {
        makeMessage: (role, text) => ({
            role,
            content: [{ type: 'text', text }],
            __tavernInjected: true,
        }),
    });
    return [...systemMessages, ...injected];
}

// {{VCPChatWorkSpace}} / {{VCPChatWorkSpace:文件夹名}}：由主进程按工作区索引展开为目录树。
// 无占位符时不发 IPC；展开失败保留原文，不阻断发送。
// 为避免同话题内文件增删导致已索引文件数/目录树抖动击穿 system[0] 前缀缓存，
// 在携带工作区快照元数据时按话题 + 工作区配置 + 展开设置 + 压缩锚点 + 手动刷新代际做有界冻结。
const WORKSPACE_PLACEHOLDER_HINT = '{{VCPChatWorkSpace';
const WORKSPACE_SNAPSHOT_CACHE_LIMIT = 64;
const WORKSPACE_SNAPSHOT_STORAGE_KEY = 'vcp_workspace_prompt_snapshot_v1';
const WORKSPACE_SNAPSHOT_MAX_ENTRY_CHARS = 262144;
const TRANSIENT_WORKSPACE_FALLBACK_RE = /\[VCPChat 工作区(?:服务未就绪|展开失败:| [^\]]+ 索引不可用:)/;
const workspaceSnapshotCaches = new WeakMap();

function resolveWorkspaceSnapshotStorage(explicitStorage = undefined) {
    if (explicitStorage === null) return null;
    const candidate = explicitStorage !== undefined
        ? explicitStorage
        : (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
    if (
        candidate
        && typeof candidate.getItem === 'function'
        && typeof candidate.setItem === 'function'
        && typeof candidate.removeItem === 'function'
    ) {
        return candidate;
    }
    return null;
}

function loadPersistedWorkspaceSnapshots(storage) {
    if (!storage) return null;
    try {
        const raw = storage.getItem(WORKSPACE_SNAPSHOT_STORAGE_KEY);
        if (!raw) return new Map();
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed?.entries) ? parsed.entries : [];
        const map = new Map();
        for (const pair of list) {
            if (!Array.isArray(pair) || pair.length !== 2) continue;
            const [key, entry] = pair;
            if (
                typeof key === 'string' && key
                && entry && typeof entry === 'object'
                && typeof entry.fingerprint === 'string'
                && typeof entry.text === 'string'
                && isCacheableWorkspaceExpansion(entry.text)
            ) {
                map.set(key, { fingerprint: entry.fingerprint, text: entry.text });
            }
        }
        return map;
    } catch {
        return new Map();
    }
}

function savePersistedWorkspaceSnapshots(storage, map) {
    if (!storage || !(map instanceof Map)) return;
    try {
        if (map.size === 0) {
            storage.removeItem(WORKSPACE_SNAPSHOT_STORAGE_KEY);
            return;
        }
        const entries = [...map.entries()];
        while (entries.length > WORKSPACE_SNAPSHOT_CACHE_LIMIT) {
            entries.shift();
        }
        while (entries.length > 0) {
            try {
                storage.setItem(WORKSPACE_SNAPSHOT_STORAGE_KEY, JSON.stringify({ version: 1, entries }));
                return;
            } catch {
                // 配额不足时淘汰最旧条目重试，绝不抛错阻断聊天发送
                entries.shift();
            }
        }
        storage.removeItem(WORKSPACE_SNAPSHOT_STORAGE_KEY);
    } catch { /* ignore storage failure */ }
}

function getWorkspaceSnapshotCache(electronAPI, { create = false } = {}) {
    if (!electronAPI || (typeof electronAPI !== 'object' && typeof electronAPI !== 'function')) {
        return null;
    }
    let cache = workspaceSnapshotCaches.get(electronAPI);
    if (!cache && create) {
        cache = new Map();
        workspaceSnapshotCaches.set(electronAPI, cache);
    }
    return cache || null;
}

function hasWorkspaceSnapshotMetadata(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    return Array.isArray(snapshot.workspaces)
        || (snapshot.promptSettings != null && typeof snapshot.promptSettings === 'object')
        || Object.prototype.hasOwnProperty.call(snapshot, 'activeWorkspaceId')
        || snapshot.workspaceRebuildGeneration != null;
}

function buildCompactionAnchorSignature(history) {
    if (!Array.isArray(history) || history.length === 0) return 'none';
    for (let i = history.length - 1; i >= 0; i -= 1) {
        const msg = history[i];
        if (!isContextCheckpoint(msg)) continue;
        const cc = msg.contextCompaction || {};
        const spans = Array.isArray(cc.shadowedSpans) ? cc.shadowedSpans.length : 0;
        const body = typeof cc.checkpoint === 'string' ? cc.checkpoint : '';
        const bodySig = `${body.length}:${body.slice(0, 32)}:${body.slice(-32)}`;
        return `${msg.id || ''}|v${cc.version || 1}|${msg.timestamp || 0}|s${spans}|${bodySig}`;
    }
    return 'none';
}

function buildWorkspaceSnapshotFingerprint(text, snapshot, compactionAnchor = 'none') {
    const activeWorkspaceId = typeof snapshot?.activeWorkspaceId === 'string'
        ? snapshot.activeWorkspaceId
        : null;
    const rawSettings = snapshot?.promptSettings && typeof snapshot.promptSettings === 'object'
        ? snapshot.promptSettings
        : null;
    const promptSettings = rawSettings
        ? [
            rawSettings.enabled !== false,
            Number.isFinite(Number(rawSettings.maxChars)) ? Number(rawSettings.maxChars) : null,
            Number.isFinite(Number(rawSettings.maxDepth)) ? Number(rawSettings.maxDepth) : null,
        ]
        : null;
    // 故意仅抽取结构性工作区配置，忽略 fileCount / status 等随磁盘增删实时抖动的统计字段。
    const workspaces = Array.isArray(snapshot?.workspaces)
        ? snapshot.workspaces.map(ws => [
            ws?.id || '',
            ws?.alias || '',
            ws?.path || '',
            ws?.enabled !== false,
        ])
        : null;
    const rebuildGen = Number.isFinite(Number(snapshot?.workspaceRebuildGeneration))
        ? Number(snapshot.workspaceRebuildGeneration)
        : 0;
    return JSON.stringify([text, activeWorkspaceId, promptSettings, workspaces, rebuildGen, compactionAnchor]);
}

function buildWorkspaceTopicCacheKey(context) {
    const agentId = typeof context?.agentId === 'string' ? context.agentId.trim() : '';
    const topicId = typeof context?.topicId === 'string' ? context.topicId.trim() : '';
    if (!agentId || !topicId) return null;
    return `${agentId}::${topicId}`;
}

function invalidateWorkspacePromptSnapshot(electronAPI, { agentId, topicId, storage } = {}) {
    const cache = getWorkspaceSnapshotCache(electronAPI, { create: false });
    const persistedStorage = resolveWorkspaceSnapshotStorage(storage);
    const persisted = persistedStorage ? loadPersistedWorkspaceSnapshots(persistedStorage) : null;
    const removeFrom = (target) => {
        if (!target) return 0;
        if (agentId && topicId) {
            return target.delete(`${String(agentId).trim()}::${String(topicId).trim()}`) ? 1 : 0;
        }
        if (agentId) {
            const prefix = `${String(agentId).trim()}::`;
            let removed = 0;
            for (const key of [...target.keys()]) {
                if (key.startsWith(prefix)) {
                    target.delete(key);
                    removed += 1;
                }
            }
            return removed;
        }
        const size = target.size;
        target.clear();
        return size;
    };

    const memRemoved = removeFrom(cache);
    const persistedRemoved = removeFrom(persisted);
    if (persisted && persistedRemoved > 0) {
        savePersistedWorkspaceSnapshots(persistedStorage, persisted);
    }
    return Math.max(memRemoved, persistedRemoved);
}

function isCacheableWorkspaceExpansion(expandedText) {
    return typeof expandedText === 'string' && !TRANSIENT_WORKSPACE_FALLBACK_RE.test(expandedText);
}

async function expandWorkspacePlaceholdersInPrompt(electronAPI, text, snapshot = null, freezeOptions = null) {
    if (typeof text !== 'string' || !text.includes(WORKSPACE_PLACEHOLDER_HINT)) return text;
    if (typeof electronAPI?.expandWorkspacePlaceholders !== 'function') return text;

    const topicKey = typeof freezeOptions?.topicKey === 'string' && freezeOptions.topicKey
        ? freezeOptions.topicKey
        : null;
    const shouldFreeze = Boolean(
        topicKey
        && freezeOptions?.freeze !== false
        && (freezeOptions?.freeze === true || hasWorkspaceSnapshotMetadata(snapshot))
    );
    const cache = shouldFreeze ? getWorkspaceSnapshotCache(electronAPI, { create: true }) : null;
    const storage = shouldFreeze ? resolveWorkspaceSnapshotStorage(freezeOptions?.storage) : null;
    const fingerprint = shouldFreeze
        ? buildWorkspaceSnapshotFingerprint(text, snapshot, freezeOptions?.compactionAnchor || 'none')
        : null;

    if (cache && fingerprint) {
        let hit = cache.get(topicKey);
        if (!hit && storage) {
            const persisted = loadPersistedWorkspaceSnapshots(storage);
            const persistedHit = persisted?.get(topicKey);
            if (persistedHit && persistedHit.fingerprint === fingerprint) {
                hit = persistedHit;
                persisted.delete(topicKey);
                persisted.set(topicKey, hit);
                savePersistedWorkspaceSnapshots(storage, persisted);
            }
        }
        if (hit && hit.fingerprint === fingerprint) {
            // 刷新内存 LRU 顺序
            cache.delete(topicKey);
            cache.set(topicKey, hit);
            while (cache.size > WORKSPACE_SNAPSHOT_CACHE_LIMIT) {
                const oldestKey = cache.keys().next().value;
                if (oldestKey === undefined) break;
                cache.delete(oldestKey);
            }
            return hit.text;
        }
    }

    try {
        const result = await electronAPI.expandWorkspacePlaceholders(text, snapshot);
        if (result?.success && typeof result.text === 'string') {
            if (cache && fingerprint && isCacheableWorkspaceExpansion(result.text)) {
                const entry = { fingerprint, text: result.text };
                cache.delete(topicKey);
                cache.set(topicKey, entry);
                while (cache.size > WORKSPACE_SNAPSHOT_CACHE_LIMIT) {
                    const oldestKey = cache.keys().next().value;
                    if (oldestKey === undefined) break;
                    cache.delete(oldestKey);
                }
                if (storage && result.text.length <= WORKSPACE_SNAPSHOT_MAX_ENTRY_CHARS) {
                    const persisted = loadPersistedWorkspaceSnapshots(storage) || new Map();
                    persisted.delete(topicKey);
                    persisted.set(topicKey, entry);
                    savePersistedWorkspaceSnapshots(storage, persisted);
                }
            }
            return result.text;
        }
        console.warn('[SingleChatRequestOrchestrator] 工作区占位符展开失败，保留原文:', result?.error);
    } catch (error) {
        console.warn('[SingleChatRequestOrchestrator] 工作区占位符展开异常，保留原文:', error);
    }
    return text;
}

export function normalizeAgentContextWindowSize(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const size = Number(value);
    return Number.isInteger(size) && size >= 1 && size <= 10000 ? size : null;
}

export function selectAgentContextHistory(history, agentConfig) {
    const size = normalizeAgentContextWindowSize(agentConfig.contextMessageWindowSize);
    if (size === null || history.length <= size) return history;
    let start = history.length - size;
    // A tool-result suffix cannot be sent without the assistant call that precedes it.
    while (start < history.length && (history[start].role === 'tool' || history[start].tool_call_id)) start++;
    return history.slice(start);
}

// 跨伙伴 TopicSponsor 留言在落盘与 UI 保留 assistant 身份，但单聊出站投影为 user，
// 防止与当前助手上一条回复连续成两条匿名 assistant 后被上游无分隔拼接。
function resolveOutboundMessageRole(historyMessage, context = {}) {
    if (
        historyMessage?.role === 'assistant'
        && !historyMessage.tool_calls?.length
        && historyMessage._metadata?.isPluginReply === true
    ) {
        const speakerAgentId = typeof historyMessage._metadata.speaker_agent_id === 'string'
            ? historyMessage._metadata.speaker_agent_id.trim()
            : (typeof historyMessage.agentId === 'string' ? historyMessage.agentId.trim() : '');
        const targetAgentId = typeof context?.agentId === 'string' ? context.agentId.trim() : '';
        if (speakerAgentId && targetAgentId && speakerAgentId !== targetAgentId) {
            return 'user';
        }
    }
    return historyMessage.role;
}

function shouldPreserveNativeFcHistory({ settings = null, preserveNativeFcHistory } = {}) {
    if (typeof preserveNativeFcHistory === 'boolean') return preserveNativeFcHistory;
    return settings?.preserveNativeFcHistory === true;
}

// The entry point is intentionally mode-independent: intent chooses history, not prompt bytes.
async function assembleRequestMessages({
    electronAPI, tavernEngine = null, agentConfig = {}, history, settings,
    context = {}, currentUserMessageId, currentUserMessage = null,
    temporaryPrompt, conversationSnapshot,
    systemPromptAppend, systemPromptPrefix,
    transformMessageText = null, buildMessageContent = null,
    postProcessMessageContent = null, tavernRules = null,
    freezeWorkspaceSnapshot, workspaceSnapshotStorage,
    preserveNativeFcHistory,
} = {}) {
    requireDependency(electronAPI, 'electronAPI');
    if (!Array.isArray(history)) throw new TypeError('Single chat history must be an array');
    if (!context.agentId) throw new Error('Context assembly requires agentId');
    const projectedHistory = projectContextHistory(history, { stripFlowlockControls: true }).history;
    const retainedHistory = selectAgentContextHistory(projectedHistory, agentConfig);
    const hasTemporaryPrompt = Boolean(temporaryPrompt?.trim());
    if (hasTemporaryPrompt) currentUserMessage = { role: 'user', content: temporaryPrompt };
    let snapshot = conversationSnapshot;
    if (snapshot === undefined && typeof electronAPI.resolveConversationContext === 'function') {
        snapshot = await electronAPI.resolveConversationContext({ type: 'agent', id: context.agentId });
        if (!snapshot?.success) throw new Error(snapshot?.error || '无法解析会话配置');
    }
    if (snapshot !== undefined && snapshot !== null && !snapshot.success) {
        throw new Error(snapshot.error || '无法解析会话配置');
    }
    const fcRule = snapshot?.rules?.find?.(rule => rule?.runtimeSwitch === true &&
        rule.id === 'builtin_hosted_native_fc' && rule.source === 'official' && rule.enabled === true);
    const hostedNativeFc = fcRule ? (fcRule.functionDescription || true) : false;
    const preserveNativeHistory = shouldPreserveNativeFcHistory({ settings, preserveNativeFcHistory });
    const replayNativeFcHistory = Boolean(hostedNativeFc && preserveNativeHistory);
    const outboundHistory = retainedHistory.flatMap(message => expandHostedHistoryMessage(
        message,
        replayNativeFcHistory
            ? { preserveNativeFc: true, summariesOnly: settings?.enableVcpToolInjection === false }
            : { omitOrdinaryToolHistory: true },
    ));
    const effectiveHistory = hasTemporaryPrompt ? [...outboundHistory, currentUserMessage] : outboundHistory;
    const engine = resolveTavernEngine(tavernEngine);
    const rules = Array.isArray(tavernRules)
        ? tavernRules
        : snapshot ? (Array.isArray(snapshot.rules) ? snapshot.rules : []) : await loadTavernRules(electronAPI);
        const contentBuilder = buildMessageContent || buildDefaultMessageContent;
        const attachmentReads = contentBuilder === buildDefaultMessageContent ? new Map() : undefined;
        const messages = [];

        for (let index = 0; index < effectiveHistory.length; index += 1) {
            const historyMessage = effectiveHistory[index];
            let content = isContextCheckpoint(historyMessage)
                ? [{ type: 'text', text: normalizeText(historyMessage.content) }]
                : await contentBuilder({
                message: historyMessage,
                index,
                history: effectiveHistory,
                electronAPI,
                ...(attachmentReads ? { attachmentReads } : {}),
            });
            content = normalizeContentParts(content);

            if (!isContextCheckpoint(historyMessage) && typeof transformMessageText === 'function') {
                content = updateFirstTextPart(content, text => transformMessageText({
                    text,
                    message: historyMessage,
                    index,
                    history: effectiveHistory,
                }));
            }
            if (!isContextCheckpoint(historyMessage) && historyMessage.role === 'user' && (historyMessage === currentUserMessage || (currentUserMessageId != null && historyMessage.id === currentUserMessageId))) {
                content = applyUserRules(content, rules, engine);
            }
            if (!isContextCheckpoint(historyMessage) && typeof postProcessMessageContent === 'function') {
                content = normalizeContentParts(await postProcessMessageContent({
                    content,
                    message: historyMessage,
                    index,
                    history: effectiveHistory,
                    electronAPI,
                }));
            }

            const outboundRole = resolveOutboundMessageRole(historyMessage, context);
            messages.push(attachTimestampMetadata({
                role: outboundRole,
                content: outboundRole === 'assistant' && historyMessage.tool_calls?.length
                    && content.every(part => part.type === 'text' && !part.text?.trim()) ? null : content,
                ...(isContextCheckpoint(historyMessage) ? { __vcpContextCheckpoint: true } : {}),
                ...(historyMessage.name ? { name: historyMessage.name } : {}),
                ...(preserveNativeHistory && historyMessage.reasoning_content ? { reasoning_content: historyMessage.reasoning_content } : {}),
                ...(historyMessage.tool_calls ? { tool_calls: historyMessage.tool_calls } : {}),
                ...(historyMessage.tool_call_id ? { tool_call_id: historyMessage.tool_call_id } : {}),
            }, historyMessage));
        }

        const agentName = agentConfig.name || context.agentName || context.agentId;
        const baseSystemPrompt = normalizeText(agentConfig.systemPrompt)
            .replace(/\{\{AgentName\}\}/g, agentName);
        const prefix = systemPromptPrefix === undefined
            ? buildConversationSystemPrefix(agentConfig, context.topicId) : systemPromptPrefix;
        const append = systemPromptAppend === undefined
            ? await resolveRequestEmotionPrompt(electronAPI, context.agentId, agentConfig) : systemPromptAppend;
        const systemParts = [
            normalizeText(prefix).trim(),
            baseSystemPrompt.trim(),
            normalizeText(append).trim(),
        ].filter(Boolean);
        // 先追加 Tavern system_suffix，再展开工作区占位符，使预设规则中的占位符同样生效。
        const systemPrompt = await expandWorkspacePlaceholdersInPrompt(
            electronAPI,
            applySystemRules(systemParts.join('\n\n'), rules, engine),
            snapshot,
            {
                topicKey: buildWorkspaceTopicCacheKey(context),
                compactionAnchor: buildCompactionAnchorSignature(projectedHistory),
                freeze: freezeWorkspaceSnapshot,
                storage: workspaceSnapshotStorage,
            }
        );
        if (systemPrompt.trim()) {
            messages.unshift({ role: 'system', content: systemPrompt });
        }

        const messagesForVCP = applyContextRules(messages, rules, engine);
        return { messagesForVCP, conversationSnapshot: snapshot, retainedHistory, hostedNativeFc };
}

function joinAgentTopicHistoryPath(agentDataPath, topicId) {
    const base = String(agentDataPath || '').replace(/[\\/]+$/, '');
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
    return `${base}${sep}topics${sep}${topicId}${sep}history.json`;
}

function buildConversationSystemPrefix(agentConfig, topicId) {
    if (!agentConfig.systemPrompt) return '';
    const lines = [];
    if (agentConfig.agentDataPath && topicId) {
        lines.push(`当前聊天记录文件路径: ${joinAgentTopicHistoryPath(agentConfig.agentDataPath, topicId)}`);
    }
    const topic = agentConfig.topics?.find(item => item.id === topicId);
    if (topic?.createdAt) {
        const date = new Date(topic.createdAt);
        if (Number.isFinite(date.getTime())) {
            const pad = value => String(value).padStart(2, '0');
            lines.push(`当前话题创建于: ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`);
        }
    }
    return lines.join('\n');
}

async function resolveRequestEmotionPrompt(api, agentId, agentConfig) {
    if (typeof api.getAgentPortraits !== 'function') return '';
    try {
        const features = await import('../ui-system/side-pane/portrait-features.js');
        if (!features.PORTRAIT_EXPRESSIONS_ENABLED) return '';
        const { resolveEmotionTagPrompt } = await import('../emotion/emotionPrompt.js');
        return await resolveEmotionTagPrompt(api, agentId, agentConfig);
    } catch (error) {
        console.warn('[ChatContextPipeline] Failed to prepare emotion prompt:', error);
        return '';
    }
}

export {
    attachTimestampMetadata,
    expandWorkspacePlaceholdersInPrompt,
    invalidateWorkspacePromptSnapshot,
    describeLiveReference,
    buildDefaultMessageContent,
    buildModelConfig,
    shouldPreserveNativeFcHistory,
    assembleRequestMessages,
    buildConversationSystemPrefix,
    joinAgentTopicHistoryPath,
    normalizeContentParts,
    updateFirstTextPart,
};