/**
 * 聊天输入栏 VCP 压缩快速开关按钮控制器。
 * 读写全局设置中的 `enableVcpCompaction`（默认 true），关闭时同时：
 * 1. 禁用 VCPChat 前端上下文压缩；
 * 2. 通过 `vcpchatExtensions.vcpCompaction: false` 与 `X-VCP-Compaction: off` 通知 VCPToolBox 跳过纯后端压缩。
 */

export function isVcpCompactionEnabled(settings) {
    return settings?.enableVcpCompaction !== false;
}

export function mountComposerCompactionToggle({
    button,
    getSettings,
    updateSettings,
    saveSettings,
    onExternalSettingsUpdated = null,
    settingsEvents = typeof window !== 'undefined' ? window : null,
    notify = () => {},
} = {}) {
    if (!button) {
        return {
            sync() {},
            dispose() {},
        };
    }

    let disposed = false;
    let inFlight = false;
    let pendingEnabled = null;
    let committedEnabled = isVcpCompactionEnabled(getSettings?.());

    const render = (enabled) => {
        const on = enabled !== false;
        button.setAttribute('aria-pressed', String(on));
        button.dataset.vcpCompaction = on ? 'on' : 'off';
        button.classList.toggle('is-compaction-enabled', on);
        button.classList.toggle('is-compaction-disabled', !on);
        const label = on
            ? 'VCP 压缩：已开启（点击快速关闭，适配反代模型）'
            : 'VCP 压缩：已关闭（前后端同步绕过，点击重新开启）';
        button.title = label;
        button.setAttribute('aria-label', label);
    };

    const sync = (overrideSettings = null) => {
        if (disposed || inFlight) return;
        const next = isVcpCompactionEnabled(overrideSettings || getSettings?.());
        committedEnabled = next;
        render(next);
    };

    const drain = async () => {
        if (inFlight) return;
        inFlight = true;
        try {
            while (!disposed && pendingEnabled !== null) {
                const target = pendingEnabled;
                pendingEnabled = null;
                try {
                    const result = await saveSettings?.({ enableVcpCompaction: target });
                    if (result && result.success === false) {
                        throw new Error(result.error || '设置保存失败');
                    }
                    committedEnabled = target;
                    if (!disposed && pendingEnabled === null) {
                        render(target);
                        notify?.(
                            target ? 'VCP 压缩已开启' : 'VCP 压缩已关闭（前后端同步绕过）',
                            'info'
                        );
                    }
                } catch (error) {
                    pendingEnabled = null;
                    if (!disposed) {
                        updateSettings?.('enableVcpCompaction', committedEnabled);
                        render(committedEnabled);
                        notify?.(`切换 VCP 压缩失败：${error?.message || error}`, 'error');
                    }
                    break;
                }
            }
        } finally {
            inFlight = false;
        }
    };

    const onClick = () => {
        if (disposed || button.disabled) return;
        const current = pendingEnabled !== null
            ? pendingEnabled
            : isVcpCompactionEnabled(getSettings?.());
        const next = !current;
        pendingEnabled = next;
        updateSettings?.('enableVcpCompaction', next);
        render(next);
        void drain();
    };

    const onGlobalSettingsUpdated = (event) => {
        const incoming = event?.detail?.settings;
        sync(incoming && typeof incoming === 'object' ? incoming : null);
    };

    button.addEventListener('click', onClick);
    settingsEvents?.addEventListener?.('global-settings-updated', onGlobalSettingsUpdated);
    const offExternal = typeof onExternalSettingsUpdated === 'function'
        ? onExternalSettingsUpdated((payload) => {
            if (disposed || inFlight) return;
            const incoming = payload?.settings || payload;
            if (!incoming || typeof incoming !== 'object') return;
            if ('enableVcpCompaction' in incoming) {
                const next = incoming.enableVcpCompaction !== false;
                updateSettings?.('enableVcpCompaction', next);
                committedEnabled = next;
                render(next);
            }
        })
        : null;

    sync();

    return {
        sync,
        dispose() {
            if (disposed) return;
            disposed = true;
            pendingEnabled = null;
            button.removeEventListener('click', onClick);
            settingsEvents?.removeEventListener?.('global-settings-updated', onGlobalSettingsUpdated);
            if (typeof offExternal === 'function') offExternal();
        },
    };
}
