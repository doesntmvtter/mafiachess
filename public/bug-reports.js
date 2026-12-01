function redactReportText(value) {
    return value
        .replace(/(?:\ba=candidate:|\bcandidate:\d+)[^\r\n]*/gi, '[redacted ICE candidate]')
        .replace(/(?:^|[\r\n])v=0[\s\S]*/g, ' [redacted SDP]')
        .replace(/\b(?:stuns?|turns?):[^\s,;"']+/gi, '[redacted]')
        .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){1,7}(?::[0-9a-f]{0,4}){1,7}(?![\w:])|(?<![\w:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![\w:])/gi, '[redacted]')
        .replace(/(?:https?|wss?|turns?|stuns?):\/\/\S+|(?:https?|wss?):[^\s]+/gi, '[redacted]')
        .replace(/\b\d{5,}:[a-z0-9_-]{18,}\b/gi, '[redacted]')
        .replace(/((?:password|passphrase|credential|token|secret|private[_ -]?key|init[_ -]?data|authorization)["']?\s*[:=]\s*)(?:bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
        .replace(/\b(?:[0-9a-f]{24,}|[a-z0-9_+/-]{32,}={0,2}|(?:\d{1,3}\.){3}\d{1,3})\b/gi, '[redacted]')
        .replace(/(?:\btgWebAppData=|\buser=)[^\s]+/gi, '[redacted]');
}

const bugReports = (() => {
    if (typeof module !== 'undefined') {
        module.exports = redactReportText;
        return;
    }

    const preferenceKey = 'mafiaChess.autoReports';
    const queueKey = 'mafiaChess.pendingReports';
    let enabled = true;
    let pending = [];
    try {
        enabled = localStorage.getItem(preferenceKey) !== 'off';
        const saved = JSON.parse(localStorage.getItem(queueKey) || '[]');
        if (enabled && Array.isArray(saved)) pending = saved.slice(-8);
    } catch {}
    let lastCrash = '';
    let lastCrashAt = 0;
    let sending = false;

    const reveal = () => { document.documentElement.dataset.reportAvailable = ''; };
    const consoleLog = [];
    const rtcLog = [];
    for (const level of ['debug', 'log', 'info', 'warn', 'error']) {
        const original = console[level].bind(console);
        console[level] = (...args) => {
            original(...args);
            const message = redactReportText(args.slice(0, 8).map(value => {
                if (value instanceof Error) return (value.name + ' ' + value.message).slice(0, 512);
                if (typeof value === 'string') return value.slice(0, 512);
                if (value == null || typeof value === 'number' || typeof value === 'boolean') return String(value);
                return '[object]';
            }).join(' ')).slice(0, 300);
            if (/^RTC \S+ [a-f0-9]{12} #\d+ /.test(message)) {
                if (rtcLog.length >= 80) rtcLog.shift();
                rtcLog.push(message);
                return;
            }
            if (consoleLog.length >= 24) consoleLog.shift();
            consoleLog.push({level, message});
            if (level === 'error') reveal();
        };
    }

    const saveQueue = () => {
        try { localStorage.setItem(queueKey, JSON.stringify(pending)); } catch {}
    };
    const send = report => fetch('/api/bug-reports', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(8000)
    });
    const flush = async () => {
        if (!enabled || sending || !pending.length) return;
        sending = true;
        try {
            while (enabled && pending.length) {
                const report = pending[0];
                const response = await send(report);
                if (response.status >= 500 || response.status === 429) break;
                if (pending[0] === report) pending.shift();
                saveQueue();
            }
        } catch {
            // Keep the pending reports for the next load or connection.
        } finally {
            sending = false;
        }
    };
    const context = () => {
        const game = window.game_logic;
        const peers = [...(window.p2p_connection?.peers?.values() ?? [])];
        const platform = navigator.userAgent.match(/Android|iPhone|iPad|Windows|Macintosh|Linux/i)?.[0].toLowerCase() ?? 'other';
        return {
            environment: window.Telegram?.WebApp?.initData ? 'telegram' : 'web',
            platform: ['iphone', 'ipad'].includes(platform) ? 'ios' : platform === 'macintosh' ? 'macos' : platform,
            language: document.documentElement.lang,
            theme: document.documentElement.dataset.theme,
            match: game?.game_settings?.game_id,
            round: game?.current_round,
            stage: game?.stage_index,
            step: game?.message_index,
            peers: peers.length,
            openChannels: peers.filter(peer => peer.dataChannel?.readyState === 'open').length
        };
    };
    const crash = (source, error, location = '') => {
        reveal();
        if (!enabled) return;
        const files = /(?:^|\/)((?:main|ui|p2p|signaling|crypto|consensus|game-rules|locale|bug-reports|telegram-mini-app)\.js)(?:\?[^:\s)]*)?:(\d{1,6}:\d{1,5})\b/g;
        const frames = Array.from(String(error?.stack || location).slice(0, 4000).matchAll(files),
            match => match[1] + ':' + match[2]).slice(0, 4);
        const errorType = ['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'DOMException'].includes(error?.name)
            ? error.name : 'Error';
        const key = [source, errorType, frames[0]].join(':');
        const now = Date.now();
        if (lastCrash === key && now - lastCrashAt < 60000) return;
        lastCrash = key;
        lastCrashAt = now;
        pending.push({kind: 'automatic', source, errorType, frames, consoleLog: consoleLog.slice(), rtcLog: rtcLog.slice(), ...context()});
        if (pending.length > 8 && !sending) pending.shift();
        else if (pending.length > 8) pending.splice(1, 1);
        saveQueue();
        void flush();
    };
    window.addEventListener('error', event => crash('error', event.error, `${event.filename}:${event.lineno}:${event.colno}`));
    window.addEventListener('unhandledrejection', event => crash('unhandledrejection', event.reason));
    const lifecycle = state => console.info('Page state', new Date().toISOString(), state);
    document.addEventListener('visibilitychange', () => lifecycle(document.visibilityState === 'visible' ? 'visible' : 'hidden'));
    for (const event of ['offline', 'online', 'pagehide', 'pageshow']) {
        window.addEventListener(event, () => lifecycle(event));
    }
    window.addEventListener('online', flush);
    window.addEventListener('load', flush, {once: true});
    return {
        crash,
        lifecycle,
        connectionFailed(reason) {
            console.warn('WebRTC connection failed', new Date().toISOString(), reason);
            reveal();
        },
        get enabled() { return enabled; },
        set enabled(value) {
            enabled = value;
            try { localStorage.setItem(preferenceKey, value ? 'on' : 'off'); } catch {}
            if (!value) {
                pending = [];
                saveQueue();
            }
        },
        async submit(description) {
            const response = await send({kind: 'manual', description, consoleLog: consoleLog.slice(), rtcLog: rtcLog.slice(), ...context()});
            if (!response.ok) throw new Error('Report upload failed');
            return (await response.json()).id;
        }
    };
})();
