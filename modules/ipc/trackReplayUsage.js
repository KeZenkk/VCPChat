'use strict';
const { normalizeUsage } = require('../modelTrajectory');

// The first input anchors the saved prefix. Later samples already include part of this reply.
function trackReplayUsage(first, raw, hosted, inject) {
    if (!raw || raw.estimated === true) return first;
    const sample = normalizeUsage(raw);
    if (!(sample?.inputTokens > 0)) return first;
    if (!first) return hosted ? { ...sample, toolReplay: inject === false ? 'summary' : 'full' } : sample;
    return {
        ...first,
        lastInputTokens: sample.inputTokens,
        peakInputTokens: Math.max(first.peakInputTokens ?? first.inputTokens, sample.inputTokens),
    };
}

module.exports = { trackReplayUsage };
