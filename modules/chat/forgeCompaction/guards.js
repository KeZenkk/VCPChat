/**
 * VCP Compaction v2 · guards.js
 *
 * Pure guard rails: NO_GAIN memory, primary/backup route breaker and the
 * adaptive 350K working budget. No timers, no I/O and no provider SDKs.
 */

import { resolveCompactionConfig } from './config.js';

export const MIN_T1_BELLY_TOKENS = 3000;
export const MIN_FLOWLOCK_COMPACT_TOKENS = 4000;
export const RECENT_TAIL_MIN_TURNS = 4;
export const RECENT_TAIL_MAX_TOKENS = 40000;
export const FLOWLOCK_FALLBACK_TAIL_ROUNDS = 2;
export const HOSTED_FC_AUTO_CAP_TOKENS = 350000;
export const DEFAULT_GAIN_MIN_SAVED_TOKENS = 2000;
export const DEFAULT_GAIN_MIN_RATIO = 0.15;
export const DEFAULT_AUTO_LINE_RATIO = 0.85;

function stableStringify(value, seen = new WeakSet()) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (seen.has(value)) return '"[Circular]"';
    seen.add(value);
    let result;
    if (Array.isArray(value)) result = `[${value.map(item => stableStringify(item, seen)).join(',')}]`;
    else result = `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key], seen)}`).join(',')}}`;
    seen.delete(value);
    return result;
}

function memoryKey(key) {
    if (typeof key === 'string') return key;
    return stableStringify(key);
}

/**
 * Evaluate whether a compaction proposal saves enough to justify replacing
 * raw history. Both thresholds must pass: net >= 15% AND >= 2,000 tokens.
 */
export function evaluateGain(beforeTokens, afterTokens, options = {}) {
    let before = beforeTokens;
    let after = afterTokens;
    if (beforeTokens && typeof beforeTokens === 'object') {
        before = beforeTokens.beforeTokens;
        after = beforeTokens.afterTokens;
        options = { ...beforeTokens, ...options };
    }
    if (!Number.isFinite(before) || !Number.isFinite(after) || before < 0 || after < 0) {
        throw new TypeError('evaluateGain requires finite non-negative token counts');
    }
    const minSavedTokens = Number.isFinite(options.minSavedTokens)
        ? options.minSavedTokens : DEFAULT_GAIN_MIN_SAVED_TOKENS;
    const minRatio = Number.isFinite(options.minRatio) ? options.minRatio : DEFAULT_GAIN_MIN_RATIO;
    const savedTokens = before - after;
    const savedRatio = before > 0 ? savedTokens / before : 0;
    let reason = 'ok';
    if (before === 0) reason = 'empty-span';
    else if (savedTokens <= 0) reason = 'no-saving';
    else if (savedTokens < minSavedTokens) reason = 'below-min-saved';
    else if (savedRatio < minRatio) reason = 'below-min-ratio';
    const acceptable = reason === 'ok';
    return {
        beforeTokens: before,
        afterTokens: after,
        savedTokens,
        savedRatio,
        acceptable,
        ok: acceptable,
        reason,
        minSavedTokens,
        minRatio,
    };
}

/**
 * Remembers NO_GAIN spans so an idle loop does not retry the same belly
 * forever. Keys are supplied by the caller (e.g. checkpoint boundary +
 * fingerprint); object keys are canonicalized.
 */
export const DEFAULT_NO_GAIN_TTL_MS = 10 * 60 * 1000;

export class NoGainMemory {
    constructor(options = {}) {
        this.maxEntries = Number.isSafeInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : 64;
        this.ttlMs = options.ttlMs === 0
            ? 0
            : (Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_NO_GAIN_TTL_MS);
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        this.entries = new Map();
    }

    keyOf(key) {
        return memoryKey(key);
    }

    get(key) {
        const normalized = this.keyOf(key);
        const entry = this.entries.get(normalized);
        if (!entry) return null;
        if (this.ttlMs > 0 && this.now() - entry.at >= this.ttlMs) {
            this.entries.delete(normalized);
            return null;
        }
        return entry;
    }

    has(key) {
        return this.get(key) !== null;
    }

    shouldSkip(key) {
        return this.has(key);
    }

    remember(key, evaluation) {
        const normalized = this.keyOf(key);
        this.entries.delete(normalized);
        const entry = {
            key: normalized,
            at: this.now(),
            reason: evaluation?.reason || 'no-gain',
            beforeTokens: evaluation?.beforeTokens ?? 0,
            afterTokens: evaluation?.afterTokens ?? 0,
            savedTokens: evaluation?.savedTokens ?? 0,
            savedRatio: evaluation?.savedRatio ?? 0,
        };
        this.entries.set(normalized, entry);
        while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            this.entries.delete(oldest);
        }
        return entry;
    }

    /** Evaluate and remember only rejected spans. Returns the evaluation. */
    check(key, beforeTokens, afterTokens, options = {}) {
        const evaluation = evaluateGain(beforeTokens, afterTokens, options);
        if (!evaluation.acceptable) this.remember(key, evaluation);
        return evaluation;
    }

    forget(key) {
        return this.entries.delete(this.keyOf(key));
    }

    clear() {
        this.entries.clear();
    }

    get size() {
        return this.entries.size;
    }

    snapshot() {
        return [...this.entries.values()].map(entry => ({ ...entry }));
    }
}

export class RouteBreakerError extends Error {
    constructor(message, details = {}) {
        super(message);
        this.name = 'RouteBreakerError';
        this.attempts = details.attempts || 0;
        this.failures = details.failures || [];
        this.allRoutesOpen = details.allRoutesOpen === true;
        this.cause = details.cause;
    }
}

function normalizeRoutes(routes) {
    const list = Array.isArray(routes) && routes.length ? routes : ['primary', 'backup'];
    return list.map((route, index) => {
        if (typeof route === 'string') return { id: route, index };
        return { id: String(route?.id || route?.name || `route-${index}`), index, ...route };
    });
}

/**
 * Primary/backup retry with a small circuit breaker. `run` returns the task's
 * value on success and throws RouteBreakerError only after every route fails.
 * Inject `now` for deterministic tests.
 */
export class RouteBreaker {
    constructor(options = {}) {
        this.routes = normalizeRoutes(options.routes);
        this.attemptsPerRoute = Number.isSafeInteger(options.attemptsPerRoute) && options.attemptsPerRoute > 0
            ? options.attemptsPerRoute : 1;
        this.failureThreshold = Number.isSafeInteger(options.failureThreshold) && options.failureThreshold > 0
            ? options.failureThreshold : 2;
        this.cooldownMs = Number.isFinite(options.cooldownMs) && options.cooldownMs >= 0
            ? options.cooldownMs : 30000;
        this.now = typeof options.now === 'function' ? options.now : () => Date.now();
        this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
        this.states = new Map(this.routes.map(route => [route.id, {
            id: route.id, failures: 0, successes: 0, attempts: 0,
            openedAt: null, halfOpen: false, lastError: null,
        }]));
        this.totalAttempts = 0;
    }

    stateOf(routeId) {
        const state = this.states.get(routeId);
        return state ? { ...state } : null;
    }

    isOpen(routeId) {
        const state = this.states.get(routeId);
        if (!state || state.openedAt === null) return false;
        if (this.now() - state.openedAt >= this.cooldownMs) {
            state.halfOpen = true;
            state.openedAt = null;
            return false;
        }
        return true;
    }

    recordSuccess(routeId) {
        const state = this.states.get(routeId);
        if (!state) return;
        state.failures = 0;
        state.successes += 1;
        state.openedAt = null;
        state.halfOpen = false;
        state.lastError = null;
        this.onEvent({ type: 'success', route: routeId });
    }

    recordFailure(routeId, error) {
        const state = this.states.get(routeId);
        if (!state) return;
        state.failures += 1;
        state.lastError = error?.message || String(error || 'unknown');
        if (state.failures >= this.failureThreshold) {
            state.openedAt = this.now();
            state.halfOpen = false;
            this.onEvent({ type: 'open', route: routeId, failures: state.failures });
        } else {
            this.onEvent({ type: 'failure', route: routeId, failures: state.failures });
        }
    }

    async runDetailed(task, options = {}) {
        if (typeof task !== 'function') throw new TypeError('RouteBreaker.run requires a task function');
        const routes = options.routes ? normalizeRoutes(options.routes) : this.routes;
        const attemptsPerRoute = Number.isSafeInteger(options.attemptsPerRoute) && options.attemptsPerRoute > 0
            ? options.attemptsPerRoute : this.attemptsPerRoute;
        const failures = [];
        let attempts = 0;
        for (const route of routes) {
            if (this.isOpen(route.id) && options.tryOpenRoute !== true) {
                this.onEvent({ type: 'skip-open', route: route.id });
                continue;
            }
            for (let attempt = 1; attempt <= attemptsPerRoute; attempt++) {
                attempts += 1;
                this.totalAttempts += 1;
                const state = this.states.get(route.id);
                if (state) state.attempts += 1;
                try {
                    const value = await task({ ...route, id: route.id }, attempt, {
                        route: route.id, attempt, attemptsPerRoute, routes,
                    });
                    this.recordSuccess(route.id);
                    return { ok: true, value, route: route.id, attempts, failures };
                } catch (error) {
                    failures.push({ route: route.id, attempt, error });
                    this.recordFailure(route.id, error);
                    if (options.stopOnFailure === true) break;
                }
            }
        }
        const allRoutesOpen = routes.every(route => this.isOpen(route.id));
        throw new RouteBreakerError(`All ${routes.length} route(s) failed after ${attempts} attempt(s)`, {
            attempts, failures, allRoutesOpen, cause: failures.at(-1)?.error,
        });
    }

    async run(task, options = {}) {
        const result = await this.runDetailed(task, options);
        return result.value;
    }

    reset(routeId = null) {
        if (routeId === null) {
            for (const state of this.states.values()) {
                state.failures = 0; state.successes = 0; state.attempts = 0;
                state.openedAt = null; state.halfOpen = false; state.lastError = null;
            }
            this.totalAttempts = 0;
            return;
        }
        const state = this.states.get(routeId);
        if (!state) return;
        state.failures = 0; state.openedAt = null; state.halfOpen = false; state.lastError = null;
    }

    snapshot() {
        return {
            routes: [...this.states.values()].map(state => ({ ...state })),
            totalAttempts: this.totalAttempts,
            failureThreshold: this.failureThreshold,
            cooldownMs: this.cooldownMs,
        };
    }
}

/**
 * Resolve the adaptive working budget.
 *
 * - pure text: floor(limit * 0.85), unchanged legacy policy
 * - hosted FC: min(floor(limit * 0.85), 350_000)
 * - flowlock hard-budget fallback keeps the last 2 closed rounds hot
 */
export function resolveCompactionBudget(limitOrOptions, maybeOptions = {}) {
    const options = typeof limitOrOptions === 'number'
        ? { ...maybeOptions, limit: limitOrOptions }
        : { ...(limitOrOptions || {}) };
    const limit = options.limit ?? options.contextLimit ?? options.windowLimit ?? options.maxContextTokens;
    if (!Number.isFinite(limit) || limit <= 0) throw new TypeError('resolveCompactionBudget requires a positive context limit');
    const resolved = resolveCompactionConfig(options, options);
    const thresholds = resolved.thresholds;
    const hostedFc = options.hasHostedFcActivity === true || options.hostedFc === true;
    const flowlock = options.flowlock === true || options.isFlowlock === true;
    const ratio = thresholds.autoCompactRatio;
    const baseAutoTokens = Math.floor(limit * ratio);
    const hostedCap = thresholds.hostedFcAutoCapTokens;
    const autoCompactTokens = (hostedFc || flowlock) ? Math.min(baseAutoTokens, hostedCap) : baseAutoTokens;
    const hasExplicitTailMax = options.recentTailMaxTokens !== undefined
        || options.thresholds?.recentTailMaxTokens !== undefined;
    const recentTailMaxTokens = hasExplicitTailMax
        ? thresholds.recentTailMaxTokens
        : Math.min(thresholds.recentTailMaxTokens, Math.max(512, Math.floor(limit * 0.1)));
    return {
        limit,
        ratio,
        baseAutoTokens,
        autoCompactTokens,
        remindTokens: Math.min(baseAutoTokens, thresholds.remindTokens),
        triggerTokens: autoCompactTokens,
        hardCapTokens: autoCompactTokens,
        hostedFc,
        hostedFcCapTokens: (hostedFc || flowlock) ? hostedCap : null,
        flowlock,
        keepRecentTurns: flowlock ? thresholds.flowlockFallbackTailRounds : thresholds.recentTailMinTurns,
        recentTailMinTurns: thresholds.recentTailMinTurns,
        recentTailMaxTokens,
        flowlockFallbackTailRounds: thresholds.flowlockFallbackTailRounds,
        minT1BellyTokens: thresholds.minT1BellyTokens,
        minFlowlockCompactTokens: thresholds.minFlowlockCompactTokens,
        gainMinSavedTokens: thresholds.gainMinSavedTokens,
        gainMinRatio: thresholds.gainMinRatio,
        maxBlockChars: thresholds.maxBlockChars,
    };
}
