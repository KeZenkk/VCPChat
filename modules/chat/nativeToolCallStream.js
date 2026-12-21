import { normalizeStreamChunk } from './contentRuntime.js';

/** One assembler per stream operation. This projects calls; it never executes them. */
export function createNativeToolCallStream() {
    const pending = new Map();
    let pendingReasoning = '';
    let invalid = false;

    function validArguments(raw) {
        try {
            const value = JSON.parse(raw);
            return value !== null && typeof value === 'object' && !Array.isArray(value);
        } catch { return false; }
    }

    function flush() {
        const calls = [...pending].sort(([a], [b]) => a - b).map(([, call]) => call);
        const reasoning = pendingReasoning;
        const wasInvalid = invalid;
        pending.clear();
        pendingReasoning = '';
        invalid = false;
        const valid = !wasInvalid && calls.length > 0
            && new Set(calls.map(call => call.id)).size === calls.length
            && calls.every(call => call.id && call.type === 'function' && call.function.name
                && call.function.arguments && validArguments(call.function.arguments));
        if (valid) {
            return [{ vcpHostedToolCalls: calls, ...(reasoning ? { vcpHostedReasoning: reasoning } : {}) }];
        }
        if (!wasInvalid && calls.length === 0 && reasoning) {
            return [{ vcpFinalReasoning: reasoning }];
        }
        return [];
    }

    function append(parts, complete) {
        if (!Array.isArray(parts)) return;
        for (const [position, part] of parts.entries()) {
            const index = part?.index ?? position;
            if (!part || !Number.isSafeInteger(index) || index < 0 || index >= 1024) {
                invalid = true;
                continue;
            }
            const call = pending.get(index) ?? { id: '', type: '', function: { name: '', arguments: '' } };
            for (const key of ['id', 'type']) {
                if (part[key] === undefined) continue;
                if (typeof part[key] !== 'string' || (call[key] && call[key] !== part[key])) invalid = true;
                else call[key] = part[key];
            }
            for (const key of ['name', 'arguments']) {
                if (part.function?.[key] === undefined) continue;
                if (typeof part.function[key] !== 'string') invalid = true;
                else if (complete) call.function[key] = part.function[key];
                else call.function[key] += part.function[key];
            }
            if (part.extra_content !== undefined) call.extra_content = part.extra_content;
            pending.set(index, call);
        }
    }

    return {
        hasPending: () => pending.size > 0 || invalid,
        snapshotPending: () => [...pending.values()].map(call => ({ ...call, function: { ...call.function } })),
        push(chunk) {
            const choice = chunk?.choices?.find?.(choice => (choice?.index ?? 0) === 0);
            const text = choice && choice !== chunk.choices[0]
                ? normalizeStreamChunk({ choices: [choice] })
                : chunk?.choices?.length && !choice ? '' : normalizeStreamChunk(chunk);
            const calls = choice?.message?.tool_calls ?? choice?.delta?.tool_calls;
            const output = [];
            // A following text frame is a hard boundary even when the provider
            // omits an intermediate finish_reason in a multi-round response.
            if (text && !calls?.length) output.push(...flush());
            if (text) output.push(text);
            if (typeof choice?.delta?.vcp_reasoning_content === 'string' && choice.delta.vcp_reasoning_content) {
                pendingReasoning = choice.delta.vcp_reasoning_content;
            }
            append(calls, Boolean(choice?.message));
            if (choice?.delta?.vcp_tool_calls_complete === true || choice?.message?.tool_calls || choice?.finish_reason === 'tool_calls' || choice?.finish_reason === 'stop') {
                output.push(...flush());
            }
            const rawToolResults = Array.isArray(chunk?.vcp_tool_results)
                ? chunk.vcp_tool_results
                : (Array.isArray(choice?.delta?.vcp_tool_results) ? choice.delta.vcp_tool_results : null);
            if (rawToolResults && rawToolResults.length) {
                const results = rawToolResults.filter(r => r && typeof r.tool_call_id === 'string' && r.tool_call_id);
                if (results.length) output.push({ vcpHostedToolResults: results });
            }
            return output;
        },
        flush,
    };
}