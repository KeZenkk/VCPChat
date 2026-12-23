'use strict';
/**
 * ProjectForge · compactedArchive.js
 *
 * Read-only escape hatch for inspecting original chat messages shadowed by
 * VCP Compaction v1/v2 checkpoints (`ReadCompacted` / `SearchCompacted` / `ListCompacted`).
 * Strictly confined to AppData/userData topic history.json files; never mutates history.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const A = require('./args');
const { isPathInside } = require('../../shared/fileKit/paths');
const { textResult } = require('../../shared/fileKit/output');

const DEFAULT_APPDATA_ROOT = path.resolve(__dirname, '../../../AppData');
const MAX_READ_CHARS = 65536;
const MAX_SEARCH_LIMIT = 100;
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

function resolveAllowedAppDataRoots(executionContext = {}) {
    const roots = [];
    if (typeof executionContext.appDataDir === 'string' && executionContext.appDataDir.trim()) {
        roots.push(path.resolve(executionContext.appDataDir));
    }
    if (process.versions.electron) {
        try {
            const { app } = require('electron');
            if (app?.isPackaged) roots.push(path.resolve(app.getPath('userData')));
        } catch { /* test/headless */ }
    }
    roots.push(DEFAULT_APPDATA_ROOT);
    return [...new Set(roots)];
}

function safeSegment(raw, label) {
    const text = String(raw ?? '').trim();
    if (!text || text.includes('..') || /[\\/:*?"<>|]/.test(text)) {
        throw new Error(`[ProjectForge] 非法 ${label}：“${text}”`);
    }
    return text;
}

async function loadArchiveReader() {
    const esmPath = path.resolve(__dirname, '../../../modules/chat/forgeCompaction/archiveReader.js');
    return import(pathToFileURL(esmPath).href);
}

async function resolveHistoryArray(fields, executionContext = {}) {
    if (Array.isArray(executionContext.history)) {
        return { history: executionContext.history, sourceLabel: 'executionContext.history' };
    }
    const allowedRoots = resolveAllowedAppDataRoots(executionContext);
    const explicitPath = A.str(fields, 'historyPath', 'filePath', 'path');
    let candidatePath = '';
    if (explicitPath) {
        candidatePath = path.resolve(explicitPath);
        if (path.basename(candidatePath).toLowerCase() !== 'history.json') {
            throw new Error('[ProjectForge] 归档回读仅允许读取话题 history.json 文件');
        }
    } else {
        const agentId = safeSegment(
            A.str(fields, 'agentId', 'itemId') || executionContext.agentId || executionContext.itemId,
            'agentId'
        );
        const topicId = safeSegment(
            A.str(fields, 'topicId', 'topic') || executionContext.topicId,
            'topicId'
        );
        candidatePath = path.join(allowedRoots[0], agentId, 'topics', topicId, 'history.json');
    }
    const lexicallyAllowed = allowedRoots.some(root => {
        if (!isPathInside(candidatePath, root)) return false;
        const relParts = path.relative(root, candidatePath).split(path.sep).filter(Boolean);
        return relParts.length >= 2;
    });
    if (!lexicallyAllowed) {
        throw new Error(`[ProjectForge] 拒绝越界访问 AppData 之外或根目录的历史路径：${candidatePath}`);
    }
    let verifiedPath = '';
    try {
        verifiedPath = await fs.realpath(candidatePath);
    } catch {
        throw new Error(`[ProjectForge] 历史文件不存在或不可解析：${candidatePath}`);
    }
    if (path.basename(verifiedPath).toLowerCase() !== 'history.json') {
        throw new Error('[ProjectForge] 归档回读仅允许读取话题 history.json 文件');
    }
    const realAllowedRoots = await Promise.all(
        allowedRoots.map(root => fs.realpath(root).catch(() => root))
    );
    const insideAllowed = realAllowedRoots.some(root => {
        if (!isPathInside(verifiedPath, root)) return false;
        const relParts = path.relative(root, verifiedPath).split(path.sep).filter(Boolean);
        return relParts.length >= 2;
    });
    if (!insideAllowed) {
        throw new Error(`[ProjectForge] 拒绝越界访问 AppData 之外或根目录的历史路径：${candidatePath}`);
    }
    const stat = await fs.stat(verifiedPath);
    if (stat.size > MAX_HISTORY_BYTES) {
        throw new Error(`[ProjectForge] 历史文件过大（>${MAX_HISTORY_BYTES} bytes），拒绝全量载入`);
    }
    const raw = await fs.readFile(verifiedPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
        throw new Error('[ProjectForge] history.json 格式无效（非数组）');
    }
    return { history: parsed, sourceLabel: candidatePath };
}

async function handleCompactedCommand(command, args = {}, executionContext = {}) {
    try {
        return await runCompactedCommand(command, args, executionContext);
    } catch (error) {
        return {
            status: 'error',
            error: error?.message || String(error),
        };
    }
}

async function runCompactedCommand(command, args = {}, executionContext = {}) {
    const fields = A.lowerKeys(args);
    const { history, sourceLabel } = await resolveHistoryArray(fields, executionContext);
    const reader = await loadArchiveReader();

    if (command === 'listcompacted') {
        const spans = reader.listArchivedSpans(history);
        return textResult([
            `## ListCompacted · 共 ${spans.length} 条已归档消息区间`,
            `- 来源：\`${sourceLabel}\``,
            ...(spans.length
                ? spans.map((span, idx) => `- #${idx + 1} messageId=\`${span.messageId}\` · checkpoint=\`${span.checkpointId || '-'}\` · tier=${span.checkpointTier || 'v2'}${span.wholeMessage ? '' : ` · turns=0..${span.endTurn ?? 0}`} · ${span.chars} chars`)
                : ['- （当前话题暂无已归档压缩区间）']),
        ].join('\n'));
    }

    if (command === 'readcompacted') {
        const messageId = A.str(fields, 'messageId', 'targetMessageId', 'msgId', 'coordinates');
        const checkpointId = A.str(fields, 'checkpointId') || undefined;
        if (!messageId) {
            const spans = reader.listArchivedSpans(history);
            return textResult([
                `## ReadCompacted · 请指定 messageId（当前共 ${spans.length} 条已归档消息）`,
                ...spans.slice(0, 20).map((span, idx) => `- #${idx + 1} messageId=\`${span.messageId}\` · checkpoint=\`${span.checkpointId || '-'}\` · preview=${JSON.stringify(span.preview || '')}`),
            ].join('\n'));
        }
        const rawMaxChars = Number(A.str(fields, 'maxChars'));
        const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars > 0
            ? Math.min(MAX_READ_CHARS, Math.trunc(rawMaxChars))
            : 16000;
        const hit = reader.readArchivedSpan(history, messageId, { maxChars, checkpointId, includeMessage: true });
        if (!hit.found) {
            return textResult(`## ReadCompacted · 未命中 \`${messageId}\`\n- 原因：not-archived`);
        }
        const toolCallSummary = Array.isArray(hit.contentParts?.toolCalls) && hit.contentParts.toolCalls.length
            ? `\n- 原生 FC 工具调用（${hit.contentParts.toolCalls.length}）：${hit.contentParts.toolCalls.map(tc => tc?.function?.name || tc?.name || 'tool').join(', ')}`
            : '';
        return textResult([
            `## ReadCompacted · \`${hit.messageId}\`（role=${hit.message?.role || 'unknown'}${hit.wholeMessage ? '' : ` · 半气泡遮蔽 0..${hit.endTurn ?? 0}`}）`,
            `- 所属检查点：\`${hit.checkpointId || '-'}\`（${hit.checkpointTier || 'v2'}）${hit.truncated ? ` · 已截断至 ${maxChars} 字符` : ''}${toolCallSummary}`,
            '',
            hit.shadowedContent || hit.content || '（空正文）',
        ].join('\n'));
    }

    if (command === 'searchcompacted') {
        const query = A.str(fields, 'query', 'keyword', 'q');
        if (!query) throw new Error('[ProjectForge] SearchCompacted 需要提供 query 关键词或正则');
        const isRegex = A.bool(fields.isregex, false);
        const rawLimit = Number(A.str(fields, 'limit', 'maxResults'));
        const maxResults = Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.min(MAX_SEARCH_LIMIT, Math.trunc(rawLimit))
            : 20;
        if (isRegex && typeof reader.assertSafeSearchRegex === 'function') {
            reader.assertSafeSearchRegex(query);
        }
        const searchPattern = isRegex ? new RegExp(query, 'i') : query;
        const hits = reader.searchArchivedSpans(history, searchPattern, { maxResults, budgetMs: 200 });
        return textResult([
            `## SearchCompacted · 命中 ${hits.length} 处（query=\`${query}\`）`,
            `- 来源：\`${sourceLabel}\``,
            ...(hits.length
                ? hits.map((h, idx) => `- #${idx + 1} messageId=\`${h.messageId}\` · line=${h.line}${h.wholeMessage ? '' : ` · turns=0..${h.endTurn ?? 0}`} · checkpoint=\`${h.checkpointId || '-'}\`\n  > ${String(h.excerpt || '').replace(/\r?\n/g, ' ')}`)
                : ['- （未在已压缩归档区间命中匹配内容）']),
        ].join('\n'));
    }

    throw new Error(`[ProjectForge] 未知归档命令：${command}`);
}

module.exports = {
    COMPACTED_COMMANDS: new Set(['listcompacted', 'readcompacted', 'searchcompacted']),
    handleCompactedCommand,
};
