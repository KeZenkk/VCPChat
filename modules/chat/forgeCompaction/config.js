/**
 * VCP Compaction v2 · config.js
 *
 * Zero-dependency configuration schema and resolver for compaction models,
 * adaptive token thresholds, hot-tail retention and circuit-breaker limits.
 * Shared identically by browser renderer, main process and Node unit tests.
 */

export const DEFAULT_COMPACTION_CONFIG = Object.freeze({
    schemaVersion: 2,
    models: Object.freeze({
        primary: '',
        fallback: '',
        sidecar: '',
        preferFileModels: false,
    }),
    thresholds: Object.freeze({
        autoCompactRatio: 0.85,
        hostedFcAutoCapTokens: 350000,
        remindTokens: 260000,
        minT1BellyTokens: 3000,
        minFlowlockCompactTokens: 4000,
        recentTailMinTurns: 4,
        recentTailMaxTokens: 40000,
        flowlockFallbackTailRounds: 2,
        gainMinSavedTokens: 2000,
        gainMinRatio: 0.15,
        maxBlockChars: 64000,
    }),
    circuitBreaker: Object.freeze({
        failureThreshold: 3,
        cooldownMs: 300000,
    }),
    prompts: Object.freeze({
        sidecarSystem: '',
        t2System: '',
        generalSystem: '',
        extraConstraints: '',
    }),
});

function finiteNumber(value, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
    if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    const normalized = integer ? Math.trunc(num) : num;
    if (normalized < min || normalized > max) return fallback;
    return normalized;
}

function cleanModel(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function cleanPromptText(value, maxChars = 12000) {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (!trimmed) return '';
    return trimmed.length <= maxChars ? trimmed : trimmed.slice(0, maxChars);
}

function extractFileConfig(input) {
    if (!input || typeof input !== 'object') return {};
    if (input.fileConfig && typeof input.fileConfig === 'object') return input.fileConfig;
    if (input.contextCompactionConfig && typeof input.contextCompactionConfig === 'object') {
        return input.contextCompactionConfig;
    }
    if (input.settings?.contextCompactionConfig && typeof input.settings.contextCompactionConfig === 'object') {
        return input.settings.contextCompactionConfig;
    }
    if (input.models || input.thresholds || input.circuitBreaker || input.prompts) return input;
    return {};
}

/**
 * Resolve effective compaction configuration by merging:
 *   DEFAULT_COMPACTION_CONFIG -> contextCompaction.config.json -> UI settings -> explicit overrides.
 */
export function resolveCompactionConfig(input = {}, explicitOverrides = {}) {
    const settings = input && typeof input === 'object' && input.settings && typeof input.settings === 'object'
        ? input.settings
        : (input && typeof input === 'object' ? input : {});
    const fileConfig = extractFileConfig(input);
    const overrides = explicitOverrides && typeof explicitOverrides === 'object' ? explicitOverrides : {};

    const fileModels = fileConfig?.models && typeof fileConfig.models === 'object' ? fileConfig.models : {};
    const overrideModels = overrides?.models && typeof overrides.models === 'object' ? overrides.models : {};
    const preferFileModels = overrideModels.preferFileModels === true || fileModels.preferFileModels === true;

    const uiPrimary = cleanModel(settings.contextCompactionModel);
    const uiFallback = cleanModel(settings.contextCompactionFallbackModel);
    const uiSidecar = cleanModel(settings.contextCompactionSidecarModel);

    const filePrimary = cleanModel(fileModels.primary ?? fileConfig.model ?? fileConfig.primaryModel);
    const fileFallback = cleanModel(fileModels.fallback ?? fileConfig.fallbackModel);
    const fileSidecar = cleanModel(fileModels.sidecar ?? fileConfig.sidecarModel);

    const primary = cleanModel(overrideModels.primary ?? overrides.model)
        || (preferFileModels ? (filePrimary || uiPrimary) : (uiPrimary || filePrimary))
        || DEFAULT_COMPACTION_CONFIG.models.primary;
    const fallback = cleanModel(overrideModels.fallback ?? overrides.fallbackModel)
        || (preferFileModels ? (fileFallback || uiFallback) : (uiFallback || fileFallback))
        || DEFAULT_COMPACTION_CONFIG.models.fallback;
    const sidecar = cleanModel(overrideModels.sidecar ?? overrides.sidecarModel)
        || (preferFileModels ? (fileSidecar || uiSidecar) : (uiSidecar || fileSidecar))
        || primary;

    const fileThresholds = fileConfig?.thresholds && typeof fileConfig.thresholds === 'object'
        ? fileConfig.thresholds : {};
    const settingsThresholds = settings?.contextCompactionThresholds && typeof settings.contextCompactionThresholds === 'object'
        ? settings.contextCompactionThresholds : {};
    const overrideThresholds = overrides?.thresholds && typeof overrides.thresholds === 'object'
        ? overrides.thresholds : {};
    const pickThreshold = (key, altKey = null) => {
        for (const layer of [overrideThresholds, overrides, settingsThresholds, fileThresholds, fileConfig]) {
            if (!layer || typeof layer !== 'object') continue;
            if (layer[key] !== undefined) return layer[key];
            if (altKey && layer[altKey] !== undefined) return layer[altKey];
        }
        return undefined;
    };

    const thresholds = {
        autoCompactRatio: finiteNumber(
            pickThreshold('autoCompactRatio', 'ratio'),
            DEFAULT_COMPACTION_CONFIG.thresholds.autoCompactRatio,
            { min: 0.05, max: 1 }
        ),
        hostedFcAutoCapTokens: finiteNumber(
            pickThreshold('hostedFcAutoCapTokens', 'hostedFcCapTokens'),
            DEFAULT_COMPACTION_CONFIG.thresholds.hostedFcAutoCapTokens,
            { min: 1000, integer: true }
        ),
        remindTokens: finiteNumber(
            pickThreshold('remindTokens'),
            DEFAULT_COMPACTION_CONFIG.thresholds.remindTokens,
            { min: 500, integer: true }
        ),
        minT1BellyTokens: finiteNumber(
            pickThreshold('minT1BellyTokens'),
            DEFAULT_COMPACTION_CONFIG.thresholds.minT1BellyTokens,
            { min: 0, integer: true }
        ),
        minFlowlockCompactTokens: finiteNumber(
            pickThreshold('minFlowlockCompactTokens'),
            DEFAULT_COMPACTION_CONFIG.thresholds.minFlowlockCompactTokens,
            { min: 0, integer: true }
        ),
        recentTailMinTurns: finiteNumber(
            pickThreshold('recentTailMinTurns'),
            DEFAULT_COMPACTION_CONFIG.thresholds.recentTailMinTurns,
            { min: 0, integer: true }
        ),
        recentTailMaxTokens: finiteNumber(
            pickThreshold('recentTailMaxTokens'),
            DEFAULT_COMPACTION_CONFIG.thresholds.recentTailMaxTokens,
            { min: 500, integer: true }
        ),
        flowlockFallbackTailRounds: finiteNumber(
            pickThreshold('flowlockFallbackTailRounds'),
            DEFAULT_COMPACTION_CONFIG.thresholds.flowlockFallbackTailRounds,
            { min: 0, integer: true }
        ),
        gainMinSavedTokens: finiteNumber(
            pickThreshold('gainMinSavedTokens', 'minSavedTokens'),
            DEFAULT_COMPACTION_CONFIG.thresholds.gainMinSavedTokens,
            { min: 0, integer: true }
        ),
        gainMinRatio: finiteNumber(
            pickThreshold('gainMinRatio', 'minRatio'),
            DEFAULT_COMPACTION_CONFIG.thresholds.gainMinRatio,
            { min: 0, max: 1 }
        ),
        maxBlockChars: finiteNumber(
            pickThreshold('maxBlockChars'),
            DEFAULT_COMPACTION_CONFIG.thresholds.maxBlockChars,
            { min: 2000, integer: true }
        ),
    };

    const fileBreaker = fileConfig?.circuitBreaker && typeof fileConfig.circuitBreaker === 'object'
        ? fileConfig.circuitBreaker : {};
    const overrideBreaker = overrides?.circuitBreaker && typeof overrides.circuitBreaker === 'object'
        ? overrides.circuitBreaker : {};

    const circuitBreaker = {
        failureThreshold: finiteNumber(
            overrideBreaker.failureThreshold ?? fileBreaker.failureThreshold,
            DEFAULT_COMPACTION_CONFIG.circuitBreaker.failureThreshold,
            { min: 1, max: 50, integer: true }
        ),
        cooldownMs: finiteNumber(
            overrideBreaker.cooldownMs ?? fileBreaker.cooldownMs,
            DEFAULT_COMPACTION_CONFIG.circuitBreaker.cooldownMs,
            { min: 0, integer: true }
        ),
    };

    const filePrompts = fileConfig?.prompts && typeof fileConfig.prompts === 'object'
        ? fileConfig.prompts : {};
    const overridePrompts = overrides?.prompts && typeof overrides.prompts === 'object'
        ? overrides.prompts : {};
    const prompts = {
        sidecarSystem: cleanPromptText(overridePrompts.sidecarSystem ?? filePrompts.sidecarSystem),
        t2System: cleanPromptText(overridePrompts.t2System ?? filePrompts.t2System),
        generalSystem: cleanPromptText(overridePrompts.generalSystem ?? filePrompts.generalSystem),
        extraConstraints: cleanPromptText(overridePrompts.extraConstraints ?? filePrompts.extraConstraints, 4000),
    };

    const enabled = typeof overrides.enabled === 'boolean'
        ? overrides.enabled
        : (settings.enableVcpCompaction === false
            ? false
            : (settings.enableContextCompaction === true || fileConfig.enabled === true));

    return {
        schemaVersion: 2,
        enabled,
        models: {
            primary,
            fallback,
            sidecar,
            preferFileModels,
        },
        thresholds,
        circuitBreaker,
        prompts,
    };
}
