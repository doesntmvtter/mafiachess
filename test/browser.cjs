const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createHash, createHmac, randomBytes, X509Certificate} = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {openPlayerStats} = require('../player-stats');

const env = process.env;
const count = Number(env.MAFIA_TEST_PLAYERS || 4);
const scenario = env.MAFIA_TEST_SCENARIO || 'recovery';
const relayOnly = env.MAFIA_TEST_RELAY_ONLY === '1';
const turnStage = env.MAFIA_TEST_TURN_STAGE ?? '';
const turnTlsOnly = env.MAFIA_TEST_TURN_TLS_ONLY === '1';
const expectedRelayProtocol = env.MAFIA_TEST_RELAY_PROTOCOL;
const peerRelayProtocols = env.MAFIA_TEST_PEER_RELAY_PROTOCOLS?.split(',') ?? [];
const matchTimeout = Number(env.MAFIA_TEST_TIMEOUT_MS || (count > 4 ? 480000 : 120000));
const port = Number(env.MAFIA_TEST_PORT || 32880);
const remote = env.MAFIA_TEST_URL;
const telegramTestToken = '11111:browser-test-token';
const chromePath = env.MAFIA_CHROME_PATH || (process.platform === 'win32'
    ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : 'chromium');
assert.ok(count >= 4 && count <= 14 && Number.isInteger(count));
assert.ok(Number.isFinite(matchTimeout) && matchTimeout > 0);
assert.ok(!turnStage || (relayOnly && ['primary', 'fallback'].includes(turnStage)));
assert.ok(!turnTlsOnly || turnStage === 'primary');
assert.ok(!expectedRelayProtocol || (relayOnly && ['udp', 'tcp', 'tls'].includes(expectedRelayProtocol)));
assert.ok(!peerRelayProtocols.length || (relayOnly && !expectedRelayProtocol && peerRelayProtocols.length === count &&
    peerRelayProtocols.every(protocol => ['udp', 'tcp', 'tls'].includes(protocol))));
assert.ok(['recovery', 'switch', 'drop', 'handoff', 'metrics', 'loss', 'telegram', 'mafia', 'simultaneous', 'flapping', 'lobby-signaling'].includes(scenario));
assert.ok(['metrics', 'loss', 'mafia'].includes(scenario) || count === 4, 'Host and reconnect scenarios use four clients.');
assert.ok(scenario !== 'mafia' || count >= 5, 'Mafia chat needs a match beyond initial parity.');
assert.equal(typeof WebSocket, 'function', 'The browser runner requires Node.js 22 or newer.');
assert.equal(Boolean(env.MAFIA_TEST_TLS_CERT), Boolean(env.MAFIA_TEST_TLS_KEY), 'Provide both TLS files.');

const localTLS = !remote && env.MAFIA_TEST_TLS_CERT;
const url = new URL(remote || (localTLS ? 'https://127.0.0.1:' + (port + 1) : 'http://127.0.0.1:' + port));
assert.ok(!remote || url.protocol === 'https:', 'Use HTTPS when testing a deployed instance.');
assert.ok(!remote || scenario !== 'telegram', 'The Telegram scenario signs test accounts against its local server.');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mafia-browser-'));
const reportFile = path.join(profile, 'bug-reports.ndjson');
const statsFile = path.join(profile, 'player-stats.sqlite');

async function waitFor(probe, label, timeout = 45000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (await probe()) return;
        await sleep(150);
    }
    throw new Error('Timed out: ' + label);
}

let app, proxy, chrome, cdp;
let hostRelayRecovery;
const errors = [];
const tabs = [];
const retiredSamples = [];
const serverRtcLog = [];

async function run() {
    const chromeArgs = ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run',
        '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', 'about:blank'];
    if (remote && /\.ngrok-free\.(?:app|dev)$/.test(url.hostname)) chromeArgs.unshift('--user-agent=MafiaChessBrowserTest/1.0');

    if (!remote) {
        app = spawn(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', 'server.js'], {
            env: {...env, PORT: String(port), HOST: '127.0.0.1', SERVER_SECRET_KEY: randomBytes(32).toString('hex'),
                WEBRTC_ICE_SERVERS: env.WEBRTC_ICE_SERVERS || '[]',
                WEBRTC_TURN_SERVERS: env.WEBRTC_TURN_SERVERS ?? '[]', BUG_REPORTS_FILE: reportFile,
                PLAYER_STATS_FILE: statsFile,
                TELEGRAM_BOT_TOKEN: scenario === 'telegram' ? telegramTestToken : '', AVATAR_SHOP_FILE: ':memory:',
                VPN_REFERRAL_URL: undefined,
                TELEGRAM_MINI_APP_LINK: 'https://t.me/MafiaChessTestBot/game'},
            windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']
        });
        if (scenario === 'lobby-signaling') {
            let partial = '';
            app.stdout.setEncoding('utf8').on('data', chunk => {
                const lines = (partial + chunk).split('\n');
                partial = lines.pop();
                for (const line of lines) if (line.startsWith('RTC ')) serverRtcLog.push(line.trim());
            });
        } else {
            app.stdout.resume();
        }
        await waitFor(async () => {
            try { return (await fetch('http://127.0.0.1:' + port + '/healthz')).ok; } catch { return false; }
        }, 'local HTTP server');
    }
    if (localTLS) {
        const cert = fs.readFileSync(env.MAFIA_TEST_TLS_CERT);
        const key = fs.readFileSync(env.MAFIA_TEST_TLS_KEY);
        const spki = new X509Certificate(cert).publicKey.export({type: 'spki', format: 'der'});
        chromeArgs.push('--ignore-certificate-errors-spki-list=' + createHash('sha256').update(spki).digest('base64'));
        const forward = req => ({hostname: '127.0.0.1', port, method: req.method, path: req.url,
            headers: {...req.headers, 'x-forwarded-proto': 'https'}});
        proxy = https.createServer({cert, key}, (req, res) => {
            const upstream = http.request(forward(req), reply => {
                res.writeHead(reply.statusCode, reply.headers);
                reply.pipe(res);
            });
            upstream.on('error', () => res.destroy());
            req.pipe(upstream);
        });
        proxy.on('upgrade', (req, socket, head) => {
            const upstream = http.request(forward(req));
            upstream.on('error', () => socket.destroy());
            upstream.on('response', response => { response.resume(); socket.destroy(); });
            upstream.on('upgrade', (res, target, first) => {
                const headers = res.rawHeaders.filter((_, i) => i % 2 === 0)
                    .map((name, i) => name + ': ' + res.rawHeaders[i * 2 + 1]);
                socket.write(['HTTP/1.1 101 Switching Protocols', ...headers, '', ''].join('\r\n'));
                if (first.length) socket.write(first);
                if (head.length) target.write(head);
                socket.on('error', () => target.destroy());
                target.on('error', () => socket.destroy());
                socket.on('close', () => target.destroy());
                target.on('close', () => socket.destroy());
                socket.pipe(target).pipe(socket);
            });
            upstream.end();
        });
        await new Promise((resolve, reject) => proxy.once('error', reject).listen(Number(url.port), '127.0.0.1', resolve));
        await new Promise((resolve, reject) => https.get(new URL('/healthz', url), {ca: cert}, response => {
            response.resume();
            try { assert.equal(response.statusCode, 200); resolve(); } catch (err) { reject(err); }
        }).on('error', reject));
    } else if (remote) {
        assert.ok((await fetch(new URL('/healthz', url))).ok, 'Deployed /healthz must return success.');
    }

    chrome = spawn(chromePath, chromeArgs, {windowsHide: true, stdio: 'ignore'});
    chrome.on('error', err => errors.push(err.message));
    let endpoint;
    await waitFor(() => {
        if (errors.length) throw new Error(errors.join('\n'));
        try {
            const [debugPort, browserPath] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
            endpoint = 'ws://127.0.0.1:' + debugPort + browserPath;
            return Boolean(browserPath);
        } catch { return false; }
    }, 'Chrome DevTools');

    cdp = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
        cdp.addEventListener('open', resolve, {once: true});
        cdp.addEventListener('error', reject, {once: true});
    });
    let serial = 0;
    const pending = new Map();
    cdp.addEventListener('message', ({data}) => {
        const message = JSON.parse(data);
        const reply = pending.get(message.id);
        if (reply) {
            pending.delete(message.id);
            if (message.error) reply.reject(new Error(message.error.message));
            else reply.resolve(message.result);
        }
        if (message.method === 'Runtime.exceptionThrown') {
            errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
        }
        if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
            errors.push(message.params.args.map(arg => arg.description || arg.value || '').join(' '));
        }
    });
    const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
        const id = ++serial;
        pending.set(id, {resolve, reject});
        cdp.send(JSON.stringify({id, method, params, sessionId}));
    });

    async function open(context, launch) {
        const {targetId} = await call('Target.createTarget', {url: launch ? 'about:blank' : url.href, browserContextId: context});
        const {sessionId} = await call('Target.attachToTarget', {targetId, flatten: true});
        await call('Runtime.enable', {}, sessionId);
        const evaluate = async (expression, userGesture = false) => {
            const reply = await call('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true, userGesture}, sessionId);
            if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
            return reply.result.value;
        };
        if (launch) {
            const user = {id: launch.id ?? 42, language_code: 'ru', first_name: launch.name};
            const auth_date = Math.floor(Date.now() / 1000);
            const fields = {auth_date, start_param: launch.start || '', user: JSON.stringify(user)};
            const tokenKey = createHmac('sha256', 'WebAppData').update(telegramTestToken).digest();
            const hash = createHmac('sha256', tokenKey)
                .update(Object.entries(fields).map(([key, value]) => key + '=' + value).join('\n')).digest('hex');
            const initData = new URLSearchParams({...fields, hash}).toString();
            await call('Page.enable', {}, sessionId);
            await call('Page.addScriptToEvaluateOnNewDocument', {source: `
                window.Telegram = {WebApp: {
                    initData: ${JSON.stringify(initData)},
                    initDataUnsafe: ${JSON.stringify({...fields, user})},
                    isVersionAtLeast: () => true,
                    CloudStorage: {
                        getKeys(done) { done(null, Object.keys(window.testCloud)); },
                        getItem(key, done) { done(null, window.testCloud[key] || ''); },
                        setItem(key, value, done) { window.testCloud[key] = value; done(null, true); }
                    },
                    ready() { window.telegramReady = true; },
                    enableClosingConfirmation() { window.telegramConfirmation = true; },
                    disableClosingConfirmation() { window.telegramConfirmation = false; },
                    setHeaderColor(color) { (window.telegramFrameColors ??= {}).header = color; },
                    setBackgroundColor(color) { (window.telegramFrameColors ??= {}).background = color; },
                    setBottomBarColor(color) { (window.telegramFrameColors ??= {}).bottom = color; },
                    openTelegramLink(link) { window.telegramShared = link; }
                }};
                window.testCloud = ${JSON.stringify(launch.cloud || {})};
            `}, sessionId);
            const address = new URL(url);
            if (launch.action) address.searchParams.set('tg_action', launch.action);
            await call('Page.navigate', {url: address.href}, sessionId);
        }
        await waitFor(() => evaluate('Boolean(window.main_crypto?.secp)'), 'application initialization');
        assert.ok(await evaluate('isSecureContext'), 'WebCrypto needs a secure context.');
        return {context, targetId, sessionId, evaluate};
    }
    async function addClient(launch) {
        const {browserContextId} = await call('Target.createBrowserContext');
        const tab = await open(browserContextId, launch);
        if (scenario === 'lobby-signaling' && [1, 2].includes(tabs.length)) {
            const ahead = tabs.length === 1;
            await call('Emulation.setTimezoneOverride', {timezoneId: ahead ? 'Europe/Moscow' : 'America/Los_Angeles'}, tab.sessionId);
            await tab.evaluate('const wallNow = Date.now; Date.now = () => wallNow() + ' + (ahead ? 45000 : -45000));
        }
        if (launch) {
            await waitFor(() => tab.evaluate('window.telegramReady && Boolean(main_crypto.public_key)'), 'passwordless Telegram sign-in');
        } else if (scenario === 'recovery' && !tabs.length) {
            await waitFor(() => tab.evaluate('document.getElementById("keyDialog").open'), 'automatic browser password form');
            await tab.evaluate(`(async () => {
                const dialog = document.querySelector('#keyDialog[open]');
                if (document.activeElement !== dialog.querySelector('input')) throw new Error('Password field lost focus');
                dialog.querySelector('input').value = 'browser-test';
                dialog.querySelector('form').requestSubmit();
            })()`);
            await waitFor(() => tab.evaluate('main_crypto.public_key && !document.getElementById("keyDialog").open'), 'key creation from login screen');
            assert.ok(await tab.evaluate(`(async () => {
                const dialog = document.getElementById('profile_key_dialog');
                const key = document.getElementById('profile_private_key');
                if (key.value || document.getElementById('generatedKeys')) return false;
                document.querySelector('.profile-key-button').click();
                const matches = dialog.open && key.value === main_crypto.bytesToHex(main_crypto.privateKey);
                const closed = new Promise(resolve => dialog.addEventListener('close', resolve, {once: true}));
                dialog.close();
                await closed;
                return matches && key.value === '';
            })()`), 'Private key is visible only after a deliberate action in the profile.');
        } else {
            await tab.evaluate('menu_functional.saveKeyAndLogin(' +
                JSON.stringify(randomBytes(32).toString('hex')) + ', "browser-test")');
        }
        await configure(tab);
        return tab;
    }
    async function configure(tab) {
        const relayProtocol = peerRelayProtocols[tabs.includes(tab) ? tabs.indexOf(tab) : tabs.length];
        await tab.evaluate('(' + inBrowser + ')(' + JSON.stringify({scenario, relayOnly, turnStage, turnTlsOnly, relayProtocol}) + ')');
    }
    const all = expression => Promise.all(tabs.map(tab => tab.evaluate(expression)));

    if (scenario === 'telegram') tabs.push(await addClient({action: 'create', name: 'Telegram host'}));
    else for (let i = 0; i < count; i++) tabs.push(await addClient());
    const host = tabs[0];
    if (scenario === 'lobby-signaling') {
        const guests = await Promise.all(tabs.slice(1, 3).map(tab => tab.evaluate('main_crypto.public_key')));
        await all(`window.lobbyReconnects = 0; main_signaling.socket.on('connect', () => {
            if (menu_functional.is_lobby) window.lobbyReconnects++;
        }); true`);
        await host.evaluate(`(() => {
            const guests = ${JSON.stringify(guests)};
            const forward = p2p_connection.webRTCmessages.bind(p2p_connection);
            p2p_connection.webRTCmessages = (event, data) => {
                if (event === 'webrtc_relayed' && guests.includes(data.sender) && guests.includes(data.data.target_peer_id)) {
                    window.missedLobbyOffer ||= data.data.webrtc_type === 'offer';
                    return Promise.resolve(false);
                }
                return forward(event, data);
            };
        })()`);
        const receiver = tabs[1 + guests.indexOf([...guests].sort()[1])];
        await receiver.evaluate(`(() => {
            const sender = ${JSON.stringify([...guests].sort()[0])};
            const offer = main_signaling.handlers.webrtc_offer;
            main_signaling.handlers.webrtc_offer = async data => {
                if (data.from === sender && !window.serverPairOffer) {
                    // This guest also missed the host's notification about this member.
                    delete menu_functional.room_settings.players[sender];
                    window.serverPairOffer = true;
                }
                return offer(data);
            };
        })()`);
    }
    let delayedPair;
    if (scenario === 'flapping') {
        const pair = await Promise.all(tabs.slice(1, 3).map(async tab => ({tab, id: await tab.evaluate('main_crypto.public_key')})));
        pair.sort((a, b) => a.id.localeCompare(b.id));
        const [initiator, partner] = pair;
        delayedPair = {initiator, partner};
        await initiator.tab.evaluate(`(() => {
            const id = ${JSON.stringify(partner.id)};
            const rtc = p2p_connection;
            const send = rtc.webRTCmessages.bind(rtc);
            rtc.webRTCmessages = async (name, data) => {
                if (name === 'webrtc_relay' && data.webrtc_type === 'offer' && data.target_peer_id === id && !window.firstDirectLink) {
                    window.firstDirectLink = rtc.peers.get(id);
                    window.offerHeldAt = performance.now();
                    await new Promise(resolve => { window.releaseOffer = resolve; });
                }
                return send(name, data);
            };
            const recover = rtc.recoverPeer.bind(rtc);
            rtc.recoverPeer = request => {
                if (request.player_id === id && !window.releaseRecovery) {
                    window.releaseRecovery = () => recover(request);
                    return;
                }
                return recover(request);
            };
        })()`);
    }
    if (!remote && scenario === 'recovery') {
        const localized = tabs[1];
        assert.ok(await localized.evaluate(`(async () => {
            await main_crypto.saveKey('game_checkpoint', {game_id: 'new', room_id: 'new-room'});
            await main_crypto.clearGameSave('old');
            const checkpoint = await main_crypto.checkStoredKey('game_checkpoint');
            const room = await main_crypto.checkStoredKey('in_game');
            await main_crypto.clearGameSave('new');
            return checkpoint?.game_id === 'new' && room === 'new-room' && !await main_crypto.checkStoredKey('in_game');
        })()`), 'Late cleanup of an earlier match preserves the newer room and checkpoint.');
        await localized.evaluate(`(() => {
            const select = document.getElementById('menu_language');
            select.value = 'ru';
            select.dispatchEvent(new Event('change'));
        })()`);
        await call('Page.reload', {}, localized.sessionId);
        await waitFor(() => localized.evaluate('Boolean(window.main_crypto?.secp && document.documentElement.lang === "ru")'), 'saved Russian interface');
        await localized.evaluate('menu_functional.Login("browser-test")');
        await configure(localized);
        assert.equal(await localized.evaluate('document.querySelector("#mainMenu [data-i18n=\'Create room\']").textContent'), 'Создать комнату');
        assert.ok(await localized.evaluate(`(() => {
            const button = document.querySelector('#mainMenu .rules-button');
            const rules = document.getElementById('game_rules');
            button.click();
            const visible = rules.open && rules.querySelector('h2').textContent === 'Правила игры';
            rules.querySelector('form button').click();
            return visible && !rules.open;
        })()`), 'The rules dialog opens in the selected language and closes from its button.');
        assert.equal(await localized.evaluate('getComputedStyle(document.querySelector("[data-open-bug-report]")).display'), 'none');
        assert.equal(await localized.evaluate('document.getElementById("vpn_service").href'), 'https://t.me/RaketaVPN_bot?start=9212370236');
        await localized.evaluate(`(() => {
            console.warn('RTC test warning password=example-secret https://example.test/private');
            const error = new TypeError('hidden diagnostic text');
            error.stack += '\\n at test (https://example.test/main.js?v=rtc-recovery-2:123:45)';
            window.dispatchEvent(new ErrorEvent('error', {error}));
            const button = document.querySelector('[data-open-bug-report]');
            if (getComputedStyle(button).display === 'none') throw new Error('The report button stayed hidden after an error.');
            button.click();
            document.getElementById('bug_description').value = 'Browser report ' + 'f'.repeat(64);
            document.getElementById('bug_report_form').requestSubmit();
        })()`);
        await waitFor(() => fs.existsSync(reportFile) && fs.readFileSync(reportFile, 'utf8').trim().split('\n').length === 2,
            'manual and automatic reports saved');
        const reports = fs.readFileSync(reportFile, 'utf8').trim().split('\n').map(JSON.parse);
        const manual = reports.find(report => report.kind === 'manual');
        const automatic = reports.find(report => report.kind === 'automatic');
        assert.equal(manual.description, 'Browser report [redacted]');
        assert.ok(automatic.frames.includes('main.js:123:45'));
        assert.ok(!JSON.stringify(automatic).includes('hidden diagnostic text'));
        for (const report of [manual, automatic]) {
            assert.ok(report.consoleLog.some(log => log.level === 'warn' && log.message.startsWith('RTC test warning')));
            assert.ok(!JSON.stringify(report.consoleLog).includes('example-secret'));
            assert.ok(!JSON.stringify(report.consoleLog).includes('example.test/private'));
        }
        await waitFor(() => localized.evaluate('document.querySelector(".toast-stack")?.innerText.includes("Отчёт отправлен.")'),
            'localized report confirmation');
        assert.equal(await localized.evaluate('getComputedStyle(document.querySelector("[data-open-bug-report]")).display'), 'none');
        assert.ok(await localized.evaluate(`(() => {
            const repeat = new TypeError();
            repeat.stack = 'at test (https://example.test/main.js:123:45)';
            window.dispatchEvent(new ErrorEvent('error', {error: repeat}));
            const button = document.querySelector('[data-open-bug-report]');
            button.click();
            document.getElementById('auto_reports').click();
            document.getElementById('close_bug_report').click();
            delete document.documentElement.dataset.reportAvailable;
            let requested = false;
            const saved = window.fetch;
            window.fetch = (...args) => {
                if (args[0] === '/api/bug-reports') requested = true;
                return saved(...args);
            };
            try {
                window.dispatchEvent(new ErrorEvent('error', {error: new ReferenceError('Test while disabled')}));
                return !requested && localStorage.getItem('mafiaChess.autoReports') === 'off' && getComputedStyle(button).display !== 'none';
            } finally {
                window.fetch = saved;
                delete document.documentElement.dataset.reportAvailable;
            }
        })()`), 'Disabling automatic reports prevents crash uploads.');
    }
    if (scenario === 'recovery') {
        assert.deepEqual(await host.evaluate(`(() => {
            const play = HTMLMediaElement.prototype.play;
            let count = 0;
            HTMLMediaElement.prototype.play = function () {
                if (!this.src.includes('/sounds/')) return play.call(this);
                count++;
                return Promise.resolve();
            };
            const control = document.createElement('button');
            control.onclick = () => { control.disabled = true; };
            document.body.appendChild(control);
            try {
                control.click();
                const disabledDuringClick = count;
                document.getElementById('avatarDisplay').click();
                const options = [...document.querySelectorAll('#avatar_picker [data-avatar]')];
                if (options.length !== 30 || options.some(button => ['tiger', 'lumberjack'].includes(button.dataset.avatar)) ||
                    options.filter(button => button.classList.contains('avatar-locked')).length !== 8 ||
                    ['pepe', 'clown'].some(id => !options.find(button => button.dataset.avatar === id).textContent.includes('100'))) {
                    throw new Error('Expected 22 free and eight locked avatars, with Pepe and Clown priced at 100 Stars.');
                }
                options.find(button => button.dataset.avatar === 'crystal_alien').click();
                if (characterSprites.profile() !== 'crystal_alien') throw new Error('Crystal Alien should be selectable without Telegram.');
                document.getElementById('avatarDisplay').click();
                const mascot = options.find(button => button.dataset.avatar === 'mafia_knight');
                const black = options.find(button => button.dataset.avatar === 'black_mafia_knight');
                if (!mascot || !black || [mascot, black].some(button => button.classList.contains('avatar-locked'))) {
                    throw new Error('Both MafiaChess mascots should be free.');
                }
                const whiteSprite = mascot.querySelector('.character-sprite');
                const blackSprite = black.querySelector('.character-sprite');
                if (getComputedStyle(whiteSprite).backgroundImage !== getComputedStyle(blackSprite).backgroundImage ||
                    getComputedStyle(blackSprite).filter === 'none') throw new Error('Expected a different palette on the same sprite.');
                black.click();
                if (characterSprites.profile() !== 'black_mafia_knight' || localStorage.getItem('mafiaChess.avatar') !== 'black_mafia_knight') {
                    throw new Error('Selected avatar did not persist.');
                }
                const avatarPicker = count - disabledDuringClick;
                document.getElementById('sound_button').click();
                document.getElementById('avatarDisplay').click();
                document.getElementById('avatar_picker').close();
                document.getElementById('avatarDisplay').click();
                document.getElementById('avatar_picker').close();
                const muted = count - disabledDuringClick - avatarPicker;
                document.getElementById('sound_button').click();
                return {disabledDuringClick, avatarPicker, muted};
            } finally {
                control.remove();
                HTMLMediaElement.prototype.play = play;
            }
        })()`), {disabledDuringClick: 1, avatarPicker: 4, muted: 0});
    }
    if (scenario === 'mafia') {
        const tab = tabs[3];
        const previous = await tab.evaluate('main_crypto.public_key');
        await tab.evaluate(`(async () => {
            await main_crypto.saveKey('game_checkpoint', {room_id: 'previous-room', game_id: 'previous-game'});
            await ui_functional.showScreen('existingPlayer');
            document.getElementById('generate_browser_player').click();
        })()`);
        await waitFor(() => tab.evaluate('document.getElementById("keyDialog").open'), 'new player from key recovery');
        assert.ok(await tab.evaluate(`(() => {
            document.getElementById('keyPassword').value = 'new-browser-password';
            const form = document.querySelector('#keyDialog form');
            if (form.checkValidity()) return false;
            document.getElementById('confirm_browser_player').checked = true;
            form.requestSubmit();
            return true;
        })()`), 'Creating a new player requires confirming replacement of the saved browser profile.');
        await waitFor(() => tab.evaluate('main_crypto.public_key !== ' + JSON.stringify(previous) +
            ' && !document.getElementById("keyDialog").open'), 'new key saved and authenticated profile replaced');
        assert.equal(await tab.evaluate('main_crypto.checkStoredKey("in_game")'), null);
    }
    if (scenario !== 'telegram') {
        const name = !remote && scenario === 'recovery' ? 'H'.repeat(40) : 'Test host';
        assert.ok(await host.evaluate('menu_functional.menuFunctions("create_room",{name:' + JSON.stringify(name) + ',avatar:characterSprites.profile()})'));
        assert.equal(await host.evaluate('menu_functional.room_settings.players[main_crypto.public_key].name'), name.slice(0, 32));
    } else {
        const launch = await host.evaluate(`({
            opened: Boolean(menu_functional.room_settings), active: telegramMiniApp.active,
            prepared: Boolean(telegramMiniApp.launch), url: location.search,
            toast: document.querySelector('.toast-stack')?.innerText
        })`);
        assert.ok(launch.opened, 'Telegram create launch: ' + JSON.stringify(launch));
    }
    const roomId = await host.evaluate('menu_functional.room_settings.room_id');
    const roomArg = JSON.stringify(roomId);
    const testManagedTurn = !remote && Boolean(env.WEBRTC_TURN_URLS || JSON.parse(env.WEBRTC_TURN_SERVERS || '[]').length);
    if (testManagedTurn) {
        assert.ok(await host.evaluate('window.mafiaChessConfig.turnEnabled && Boolean(' +
            'p2p_connection.turnCredentials?.primary.length || p2p_connection.turnCredentials?.fallback.length)'));
        if (relayOnly) await host.evaluate('void (p2p_connection.turnCredentials.expiresAt = 0)');
    }
    if (scenario === 'recovery') {
        await host.evaluate('ui_functional.showScreen("roomLobby", {mode: "lobby"})');
        for (const [width, height] of [[320, 568], [360, 672], [390, 800], [463, 619], [740, 390]]) {
            await call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: true}, host.sessionId);
            assert.ok(await host.evaluate(`(() => {
                const room = document.getElementById('room_space');
                const header = document.getElementById('room_header');
                const center = document.getElementById('center_panel');
                const controls = document.getElementById('btns_panel');
                const players = document.querySelector('[data-panel="left_panel"]');
                const settings = document.querySelector('[data-panel="center_panel"]');
                const chat = document.querySelector('[data-panel="right_panel"]');
                const settingsForm = document.getElementById('settings_panel');
                const content = settingsForm.querySelector('.settings-content');
                const edit = document.getElementById('update_button');
                const leave = document.getElementById('leave_button');
                const tabsOnOneRow = players.offsetTop === settings.offsetTop && settings.offsetTop === chat.offsetTop;
                const settingsFit = content.scrollWidth <= content.clientWidth + 1 && content.clientHeight > 0 &&
                    edit.closest('form') === settingsForm && edit.getBoundingClientRect().top >= content.getBoundingClientRect().bottom &&
                    edit.getBoundingClientRect().bottom <= settingsForm.getBoundingClientRect().bottom + 1;
                const root = document.documentElement;
                const originalTheme = root.dataset.theme;
                const aligned = ['frutiger', 'soft', 'terminal', 'retro'].every(theme => {
                    root.dataset.theme = theme;
                    const rect = selector => document.querySelector(selector).getBoundingClientRect();
                    const [exit, invite, start] = ['#leave_button', '#telegram_invite_button', '#start_button'].map(rect);
                    const headerBounds = header.getBoundingClientRect();
                    const startStyle = getComputedStyle(header.querySelector('#start_button'));
                    const tabStyle = getComputedStyle(players);
                    const sameTop = (a, b) => Math.abs(rect(a).top - rect(b).top) < 1;
                    return content.scrollWidth <= content.clientWidth + 1 &&
                        content.getBoundingClientRect().bottom - rect('#room_description_text').bottom <= 3 &&
                        sameTop('#choice_time', '#discussion_time') && sameTop('#discussion_time', '#round_limit') &&
                        rect('#room_description_text').width >= rect('.room-identifiers').width - 1 &&
                        rect('#room_description_text').top >= rect('.settings-grid').bottom &&
                        sameTop('#leave_button', '#telegram_invite_button') && sameTop('#telegram_invite_button', '#start_button') &&
                        Math.abs(exit.left - headerBounds.left) < 1 && Math.abs(start.right - headerBounds.right) < 1 &&
                        Math.abs(invite.left + invite.width / 2 - headerBounds.left - headerBounds.width / 2) < 1 &&
                        Math.abs(exit.width - invite.width) < 1 && Math.abs(invite.width - start.width) < 1 &&
                        Math.abs(invite.left - exit.right - (chat.getBoundingClientRect().left - settings.getBoundingClientRect().right)) < 1 &&
                        start.height === players.getBoundingClientRect().height &&
                        startStyle.backgroundImage === tabStyle.backgroundImage && startStyle.borderRadius === tabStyle.borderRadius &&
                        exit.right <= invite.left && invite.right <= start.left && !controls.querySelector('#start_button, #ready_button, #telegram_invite_button');
                });
                root.dataset.theme = originalTheme;
                const position = element => {
                    const {x, y, width, height} = element.getBoundingClientRect();
                    return [x, y, width, height].join(',');
                };
                document.scrollingElement.scrollTop = room.scrollTop = 100;
                const fixed = [room, header, center, controls].map(position).join('/');
                players.click();
                const showsPlayers = room.dataset.openPanel === 'left_panel' &&
                    getComputedStyle(center).visibility === 'hidden' && players.getAttribute('aria-pressed') === 'true';
                const avatarRow = document.querySelector('.player-item');
                const row = position(avatarRow);
                document.querySelector('.gesture-box').click();
                const picker = document.getElementById('popup-emojiPicker');
                const rect = picker.getBoundingClientRect();
                const panel = document.getElementById('left_panel').getBoundingClientRect();
                picker.querySelector('button').click();
                const reaction = position(avatarRow) === row && Boolean(avatarRow.querySelector('.emoji'));
                chat.click();
                const composer = document.getElementById('chat_message').getBoundingClientRect();
                const showsChat = room.dataset.openPanel === 'right_panel' && chat.getAttribute('aria-pressed') === 'true';
                settings.click();
                return document.scrollingElement.scrollTop === 0 && room.scrollTop === 0 &&
                    controls.getBoundingClientRect().bottom <= innerHeight + 1 &&
                    leave.parentElement.id === 'room_header' && leave.getBoundingClientRect().bottom <= center.getBoundingClientRect().top &&
                    leave.getBoundingClientRect().left <= center.getBoundingClientRect().left + 1 &&
                    tabsOnOneRow && settingsFit && aligned && showsPlayers && showsChat && room.dataset.openPanel === 'center_panel' &&
                    getComputedStyle(center).visibility === 'visible' && settings.getAttribute('aria-pressed') === 'true' &&
                    fixed === [room, header, center, controls].map(position).join('/') && reaction &&
                    rect.height > 0 && rect.top >= panel.top && rect.bottom <= panel.bottom &&
                    composer.height > 0 && composer.bottom <= innerHeight + 1;
            })()`), `Lobby and reactions stay fixed at ${width}×${height}.`);
        }
        for (const [id, width, height] of [['left_panel', 320, 568], ['right_panel', 740, 390]]) {
            await call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: true}, host.sessionId);
            assert.ok(await host.evaluate(`(async () => {
                const id = ${JSON.stringify(id)};
                const edit = document.getElementById('update_button');
                const room = document.getElementById('room_space');
                const panel = document.getElementById('settings_panel');
                document.querySelector('[data-panel="' + id + '"]').click();
                if (getComputedStyle(edit).visibility !== 'hidden') return false;
                document.querySelector('[data-panel="center_panel"]').click();
                edit.click();
                const password = document.getElementById('password');
                if (room.dataset.openPanel !== 'center_panel' || !password || !panel.contains(edit)) return false;
                const description = document.getElementById('information');
                const preview = document.getElementById('room_description_text');
                if (description.readOnly || !description.offsetHeight || preview.offsetHeight) return false;
                const time = document.getElementById('choice_time');
                const value = time.value;
                if (document.getElementById('choice_time_bounds').textContent !== '15–120') return false;
                for (const invalid of ['99999', '15.5', '']) {
                    time.value = invalid;
                    time.dispatchEvent(new Event('input', {bubbles: true}));
                    if (time.validity.valid || time.getAttribute('aria-invalid') !== 'true') return false;
                    edit.click();
                    if (menu_functional.menuResponse || !edit.classList.contains('active')) return false;
                }
                time.value = value;
                time.dispatchEvent(new Event('input', {bubbles: true}));
                time.value = String(Number(value) + 1);
                password.value = 'draft';
                ui_functional.roomSettings({...menu_functional.room_settings, password: true});
                if (password.value !== 'draft' || time.value !== String(Number(value) + 1)) return false;
                password.value = '';
                description.value = 'Room rules\\nPlay to the end.';
                edit.click();
                await menu_functional.menuResponse;
                return true;
            })()`), `Editing stays in settings, rejects invalid numbers at ${width}×${height}, and preserves the password draft.`);
            await waitFor(() => host.evaluate('!document.getElementById("update_button").classList.contains("active")'),
                'room settings save completes before the next edit');
            assert.ok(await host.evaluate(`(() => {
                const description = document.getElementById('information');
                const preview = document.getElementById('room_description_text');
                return description.readOnly && !description.offsetHeight && preview.offsetHeight &&
                    preview.textContent === 'Room rules\\nPlay to the end.';
            })()`), 'The host sees the saved plain text outside editing mode.');
        }
        assert.ok(await host.evaluate(`(async () => {
            const copied = [];
            const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
            Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: async value => copied.push(value)}});
            try {
                return ['room_id', 'host'].every((id, index) => {
                    const value = menu_functional.room_settings[id];
                    const label = document.getElementById(id);
                    document.querySelector('[data-copy-id="' + id + '"]').click();
                    return label.tagName === 'OUTPUT' && label.textContent === value.slice(0, 6) + '…' + value.slice(-6) &&
                        copied[index] === value;
                });
            } finally {
                if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
                else delete navigator.clipboard;
            }
        })()`), 'Both IDs are abbreviated while the clipboard receives their full values.');
        await call('Emulation.clearDeviceMetricsOverride', {}, host.sessionId);
        for (const field of ['move_type', 'action_type', 'danger_zone_type']) {
            assert.equal(await host.evaluate('menu_functional.menuFunctions("update_room",{' +
                JSON.stringify(field) + ':7})'), false, 'The server rejects the removed ' + field);
        }
        const shapeNames = await host.evaluate('interfaceLocale') === 'ru'
            ? ['Ромб', 'Квадрат', 'Конь', 'Слон', 'Ладья', 'Ферзь']
            : ['Diamond', 'Square', 'Knight', 'Bishop', 'Rook', 'Queen'];
        assert.deepEqual(await host.evaluate(`(() => {
            const type = document.getElementById('move_type');
            const range = document.getElementById('move_range');
            const diagram = type.closest('.range-setting').querySelector('.range-diagram');
            const set = (input, value) => {
                input.value = value;
                input.dispatchEvent(new Event('input', {bubbles: true}));
                return diagram.querySelectorAll('.in-range').length;
            };
            set(range, 2);
            const labels = Array.from(type.options, option => option.textContent);
            const shapes = Array.from(type.options, option => set(type, option.value));
            set(type, 3);
            const fixedKnight = set(range, 8);
            const fixedControl = range.disabled;
            const knightCells = [...diagram.children].flatMap((cell, index) => cell.classList.contains('in-range') ? [index] : []);
            const knightCenter = [...diagram.children].findIndex(cell => cell.classList.contains('range-origin'));
            set(range, 3);
            const largerDiamond = set(type, 1);
            ui_functional.roomSettings(menu_functional.room_settings);
            return {labels, shapes, fixedKnight, fixedControl, knightCells, knightCenter, largerDiamond};
        })()`), {labels: shapeNames,
            shapes: [13, 25, 8, 9, 9, 17], fixedKnight: 8, fixedControl: true,
            knightCells: [1, 3, 5, 9, 15, 19, 21, 23], knightCenter: 12, largerDiamond: 25});
        assert.deepEqual(await host.evaluate(`(() => {
            const board = document.createElement('div');
            const cell = document.createElement('button');
            Object.assign(cell.dataset, {x: 0, y: 0});
            board.append(cell);
            ui_functional.renderBoardResult(board, {overlay: [[220304]], votes: false, marks: []});
            return [...cell.querySelectorAll('.cell-status > span')].map(emoji => emoji.textContent);
        })()`), ['🛡️2', '⚔️2', '🚩3']);
    }
    let roomPassword;
    if (scenario === 'telegram') {
        assert.ok(await host.evaluate('window.telegramReady && window.telegramConfirmation && document.documentElement.lang === "ru"'));
        assert.ok(await host.evaluate(`(async () => {
            document.getElementById('avatarDisplay').click();
            const picker = document.getElementById('avatar_picker');
            const price = avatar => picker.querySelector('[data-avatar="' + avatar + '"] .avatar-price').textContent;
            const prices = {little_devil: 25, phoenix_knight: 50, panther: 50, robot: 25,
                penguin: 75, shiba_inu: 75, pepe: 100, clown: 100};
            const matches = Object.entries(prices).every(([avatar, amount]) => price(avatar) === t('{price} Stars', {price: amount}));
            const crystalAlien = picker.querySelector('[data-avatar="crystal_alien"]');
            const wolf = picker.querySelector('[data-avatar="husky"]');
            const names = {death: 'Смерть', mafioso: 'Мафиози', chibi_witch: 'Ведьма', wisp: 'Огонёк',
                doctor: 'Доктор', dragon: 'Дракон', ghost: 'Призрак', crystal_alien: 'Кристальный пришелец',
                phoenix_knight: 'Мартышка', little_devil: 'Маленький демон', panther: 'Чёрная кошка', husky: 'Волк', cyborg: 'Киборг'};
            const labelsMatch = Object.entries(names).every(([id, name]) =>
                picker.querySelector('[data-avatar="' + id + '"]').getAttribute('aria-label').split(' · ')[0] === name);
            const sprites = [...picker.querySelectorAll('.character-sprite')];
            const sheets = await Promise.all(sprites.flatMap(sprite => ['idle', 'walk'].map(async motion => {
                const image = new Image();
                const sheet = characterSprites.sheetFor(sprite.dataset.character);
                image.src = 'assets/' + sheet + '_' + motion + '.png';
                await image.decode();
                if (motion === 'walk') return image.naturalWidth === (sheet === 'knight' ? 1536 : 768) && image.naturalHeight === 1024;
                const portrait = sprite.parentElement.getBoundingClientRect();
                const priceBadge = sprite.closest('button').querySelector('.avatar-price:not([hidden])');
                const {left, top, right, bottom} = spriteFrameBounds(image, sprite.getBoundingClientRect());
                const [width, height = 'auto'] = getComputedStyle(sprite).backgroundSize.split(' ');
                return parseFloat(width) * 128 === image.naturalWidth * 100 &&
                    (height === 'auto' || parseFloat(height) * 128 === image.naturalHeight * 100) &&
                    Math.abs((left + right) / 2 - (portrait.left + portrait.width / 2)) < 1 &&
                    Math.abs((top + bottom) / 2 - (portrait.top + portrait.height / 2)) < 1 &&
                    Math.abs(bottom - top - Math.min(portrait.width, portrait.height) * 104 / 128) < 1 &&
                    (!priceBadge || bottom < priceBadge.getBoundingClientRect().top);
            })));
            const knight = picker.querySelector('.character-sprite[data-character="knight"]');
            characterSprites.signal(knight);
            const signalPose = knight.hasAttribute('data-arm-signal') && getComputedStyle(knight, '::after').animationName === 'character-arm';
            delete knight.dataset.armSignal;
            delete knight.dataset.motion;
            picker.close();
            return matches && labelsMatch && crystalAlien && !crystalAlien.classList.contains('avatar-locked') &&
                wolf && !wolf.classList.contains('avatar-locked') &&
                !picker.querySelector('[data-avatar="void_walker"], [data-avatar="lumberjack"], [data-avatar="devil"], ' +
                    '[data-avatar="pilot"], [data-avatar="spartan"], [data-avatar="dead"], [data-avatar="lizard"]') &&
                sheets.every(Boolean) && signalPose;
        })()`), 'The picker centers and fits all avatar silhouettes above the prices.');
        assert.deepEqual(await host.evaluate(`(() => {
            const original = document.querySelector('[data-theme-choice="' + document.documentElement.dataset.theme + '"]');
            const sound = document.getElementById('sound_button').getAttribute('aria-pressed') === 'true';
            ui_functional.setAppearance(document.querySelector('[data-theme-choice="terminal"]'), sound);
            const black = {...window.telegramFrameColors, page: getComputedStyle(document.documentElement).backgroundColor};
            ui_functional.setAppearance(original, sound);
            return {black, restored: window.telegramFrameColors};
        })()`), {black: {header: '#000000', background: '#000000', bottom: '#000000', page: 'rgb(0, 0, 0)'},
            restored: {header: 'bg_color', background: 'bg_color', bottom: 'bottom_bar_bg_color'}});
        assert.equal(await host.evaluate('menu_functional.room_settings.players[main_crypto.public_key].name'), 'Telegram host');
        roomPassword = 'browser-test-room';
        assert.ok(await host.evaluate('menu_functional.menuFunctions("update_room",' +
            JSON.stringify({password: roomPassword, language: 'ru', information: 'Private test lobby'}) + ')'));
        const share = new URL(await host.evaluate(`
            document.getElementById('telegram_invite_button').click();
            document.getElementById('share_room_link').click();
            window.telegramShared;
        `));
        const launch = new URL(share.searchParams.get('url'));
        assert.equal(launch.searchParams.get('startapp'), 'join_' + roomId);
        const {browserContextId: oldDevice} = await call('Target.createBrowserContext');
        const web = await open(oldDevice);
        const secret = randomBytes(32).toString('hex');
        await web.evaluate('menu_functional.saveKeyAndLogin(' + JSON.stringify(secret) + ', "browser-test")');
        await web.evaluate('main_crypto.saveKey("legacy_test", "device-only")');
        const legacyBackup = await web.evaluate(`(async () => {
            const secret = main_crypto.generateKeys();
            const profile = {secret: secret.privateKey, name: 'Cloud player', avatar: 'pepe', theme: 'soft', language: 'ru', sound: true};
            const box = await main_crypto.encryptText(JSON.stringify(profile), 'old-password');
            return {player: secret.publicKey, cloud: {['player_v1_' + secret.publicKey]: JSON.stringify(box)}};
        })()`);
        const {browserContextId: legacyDevice} = await call('Target.createBrowserContext');
        const legacy = await open(legacyDevice, {id: 44, name: 'Cloud player', cloud: legacyBackup.cloud});
        await waitFor(() => legacy.evaluate('document.querySelector("#keyDialog[open] input")?.value === ""'), 'legacy cloud profile asks for migration');
        const enterLegacyPassword = password => legacy.evaluate(`
            document.getElementById('keyPassword').value = ${JSON.stringify(password)};
            document.querySelector('#keyDialog form').requestSubmit();
        `);
        await enterLegacyPassword('wrong-password');
        await waitFor(() => legacy.evaluate('document.getElementById("key_status").textContent === t("Wrong password or damaged backup.")'),
            'incorrect migration password rejected');
        assert.equal(await legacy.evaluate('main_crypto.public_key'), null);
        await enterLegacyPassword('old-password');
        await waitFor(() => legacy.evaluate('Boolean(main_crypto.public_key) && !document.getElementById("keyDialog").open'),
            'old cloud profile migrated');
        assert.equal(await legacy.evaluate('main_crypto.public_key'), legacyBackup.player);
        await waitFor(() => legacy.evaluate('characterSprites.profile() === "knight"'), 'unowned premium avatar reset');
        assert.equal(await legacy.evaluate(`fetch('/api/telegram-profile', {
            method: 'POST', headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({initData: window.Telegram.WebApp.initData + '&user=%7B%7D'})
        }).then(response => response.status)`), 401);
        await waitFor(() => legacy.evaluate('Boolean(menu_functional.auth_token)'), 'migrated Telegram profile is authenticated');
        await call('Target.disposeBrowserContext', {browserContextId: legacyDevice});
        const source = await open(oldDevice, {id: 43, action: 'themes', name: 'Telegram guest'});
        await waitFor(() => source.evaluate('window.telegramReady && !document.getElementById("use_device_player").hidden'), 'device migration offered');
        await source.evaluate(`document.getElementById('use_device_player').click();
            document.getElementById('keyPassword').value = 'browser-test';
            document.querySelector('#keyDialog form').requestSubmit()`);
        await waitFor(() => source.evaluate('main_crypto.public_key && !document.getElementById("keyDialog").open'), 'legacy device player imported');
        await waitFor(() => source.evaluate('document.getElementById("theme_picker").open'), 'bot theme selector after sign-in');
        await source.evaluate(`document.querySelector('[data-theme-choice="retro"]').click()`);
        for (const width of [320, 390, 457, 1200]) {
            await call('Emulation.setDeviceMetricsOverride', {
                width, height: 593, deviceScaleFactor: 1, mobile: width < 600
            }, source.sessionId);
            const layout = await source.evaluate(`(() => {
                const menu = document.querySelector('#mainMenu .menu-container');
                const rect = selector => menu.querySelector(selector).getBoundingClientRect();
                const sameRow = (left, right) => left.width > 0 && right.width > 0 &&
                    left.right <= right.left && Math.abs(left.top - right.top) < 1 &&
                    Math.abs(left.bottom - right.bottom) < 1;
                const sameColumn = (upper, lower) => Math.abs(upper.left - lower.left) < 1 &&
                    Math.abs(upper.right - lower.right) < 1;
                const back = rect('[data-i18n="Back to bot"]');
                const vpn = rect('#vpn_service');
                const rules = rect('.rules-button');
                const language = rect('#menu_language');
                const id = rect('#playerIdInput');
                const copy = rect('#copy_player_id');
                return {
                    noOverflow: menu.scrollWidth === menu.clientWidth,
                    profile: id.right <= copy.left && id.top < copy.bottom && copy.top < id.bottom
                        && sameRow(rect('#avatarDisplay'), rect('#nameInput')),
                    settings: sameRow(language, rules) &&
                        sameColumn(rect('#theme_button'), language) && sameColumn(rect('#sound_button'), rules),
                    footer: sameRow(back, vpn) && sameColumn(language, back) &&
                        sameColumn(rules, vpn) && back.top - rules.bottom >= 16
                };
            })()`);
            assert.deepEqual(layout, {noOverflow: true, profile: true, settings: true, footer: true},
                'Main menu controls align at width ' + width);
        }
        await call('Emulation.clearDeviceMetricsOverride', {}, source.sessionId);
        assert.equal(await source.evaluate('main_crypto.checkStoredKey("legacy_test")'), 'device-only');
        const publicKey = await source.evaluate('main_crypto.public_key');
        assert.equal(await source.evaluate('document.getElementById("playerIdInput").value'), publicKey);
        await source.evaluate(`const name = document.getElementById('nameInput');
            name.value = 'Recovered guest';
            name.dispatchEvent(new Event('change'));
            document.getElementById('avatarDisplay').click();
            document.querySelector('#avatar_picker [data-avatar="wisp"]').click();
            document.getElementById('sound_button').click();
            const language = document.getElementById('menu_language');
            language.value = 'en';
            language.dispatchEvent(new Event('change'));`);
        await source.evaluate('telegramMiniApp.backupQueue');
        assert.equal(await source.evaluate('Object.keys(window.testCloud).length'), 1, 'The same player backup is overwritten automatically.');
        const backup = await source.evaluate('window.testCloud["player_v2_" + main_crypto.public_key]');
        for (const value of [secret, 'browser-test', 'Recovered guest']) assert.ok(!backup.includes(value));
        assert.ok(backup.length < 4096);
        const cloud = await source.evaluate('window.testCloud');
        await call('Target.closeTarget', {targetId: source.targetId});
        const reopened = await open(oldDevice, {id: 43, name: 'Telegram guest', cloud});
        await waitFor(() => reopened.evaluate('window.telegramReady && Boolean(main_crypto.public_key)'), 'same device signs in automatically');
        assert.equal(await reopened.evaluate('main_crypto.public_key'), publicKey);
        assert.equal(await reopened.evaluate('main_crypto.checkStoredKey("legacy_test")'), 'device-only');
        assert.equal(await reopened.evaluate('document.getElementById("keyDialog").open'), false);
        await call('Target.disposeBrowserContext', {browserContextId: oldDevice});

        const {browserContextId: newDevice} = await call('Target.createBrowserContext');
        const guest = await open(newDevice, {id: 43, start: launch.searchParams.get('startapp'), name: 'Fresh device', cloud});
        await waitFor(() => guest.evaluate('window.telegramReady && Boolean(document.getElementById("find_room_id"))'),
            'invite resumed after passwordless sign-in on a fresh device');
        assert.equal(await guest.evaluate('document.getElementById("keyDialog").open'), false);
        assert.deepEqual(await guest.evaluate(`[main_crypto.public_key, document.getElementById('nameInput').value,
            characterSprites.profile(), document.documentElement.dataset.theme,
            document.getElementById('sound_button').getAttribute('aria-pressed'), document.documentElement.lang]`),
            [publicKey, 'Recovered guest', 'wisp', 'retro', 'false', 'en']);
        assert.equal(await guest.evaluate('main_crypto.checkStoredKey("legacy_test")'), null);
        await configure(guest);
        tabs.push(guest);
        assert.equal(await guest.evaluate('document.getElementById("find_room_id").value'), roomId);
        await guest.evaluate('document.getElementById("fr_password").value = ' + JSON.stringify(roomPassword) +
            '; document.getElementById("fr_connect_btn").click()');
        await waitFor(() => guest.evaluate('menu_functional.room_settings?.room_id === ' + roomArg + ' && window.telegramConfirmation'),
            'protected Telegram invitation accepted');
        while (tabs.length < count) tabs.push(await addClient());
        if (!remote) {
            const invitee = tabs[2];
            const playerId = await invitee.evaluate('main_crypto.public_key');
            const sendInvite = async target => {
                await host.evaluate(`
                    document.getElementById('telegram_invite_button').click();
                    document.getElementById('invite_player_id').value = ${JSON.stringify(target)};
                    document.querySelector('#invite_player form').requestSubmit();
                `);
                await waitFor(() => host.evaluate('Boolean(document.getElementById("invite_send_status").textContent)'), 'invitation response');
                const status = await host.evaluate('document.getElementById("invite_send_status").textContent');
                await host.evaluate('document.getElementById("invite_player").close()');
                return status;
            };
            await waitFor(() => invitee.evaluate('Boolean(menu_functional.auth_token)'), 'idle player is authenticated without a room request');
            assert.equal(await host.evaluate('window.mafiaChessConfig.roomInvitesEnabled'), true);
            await host.evaluate(`(() => {
                delete window.mafiaChessConfig.roomInvitesEnabled;
                const emit = main_signaling.socketEmit;
                main_signaling.socketEmit = function (action, payload, replace, timeout) {
                    if (action === 'send_room_invite') {
                        return emit.call(this, 'test_unhandled_invite', payload, replace, 200);
                    }
                    return emit.call(this, action, payload, replace, timeout);
                };
                window.restoreInviteSupport = () => {
                    window.mafiaChessConfig.roomInvitesEnabled = true;
                    main_signaling.socketEmit = emit;
                };
            })()`);
            try {
                assert.equal(await sendInvite(playerId),
                    'Сервер не ответил. Перезапустите сервер с версией, которая поддерживает приглашения по ID.');
            } finally {
                await host.evaluate('window.restoreInviteSupport()');
            }
            assert.deepEqual(await guest.evaluate('main_signaling.socketEmit("send_room_invite",' +
                JSON.stringify({room_id: roomId, player_id: playerId}) + ',false,5000)'), {
                success: false, error: 'Only the lobby host can send invitations.'
            });
            await guest.evaluate('main_signaling.disconnectGuest()');
            assert.equal(await sendInvite('02' + randomBytes(32).toString('hex')), 'Игрок сейчас не в сети.');
            await invitee.evaluate(`void main_signaling.socket.on('room_invite', data => { window.lastRoomInvite = data; });`);
            assert.equal(await sendInvite(playerId), 'Приглашение отправлено.');
            await waitFor(() => invitee.evaluate('document.getElementById("room_invitation").open'), 'player ID invitation received on the main menu');
            assert.deepEqual(await invitee.evaluate(`[
                document.getElementById('invite_room_host').textContent,
                document.getElementById('invite_room_id').textContent,
                document.getElementById('invite_room_information').textContent,
                document.getElementById('invite_room_access').hidden,
                Object.hasOwn(lastRoomInvite.room, 'password')
            ]`), ['Telegram host', roomId, 'Private test lobby', false, false]);
            await invitee.evaluate('document.getElementById("invite_decline").click()');
            await waitFor(() => host.evaluate('document.getElementById("toast-stack")?.textContent.includes(t("Invitation declined."))'),
                'host is notified of a declined invitation');
            assert.equal(await invitee.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg +
                ', invite_id:lastRoomInvite.invite_id})'), false, 'Declined invite cannot be used');
            assert.equal(await invitee.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})'),
                false, 'Private room still requires a password for ordinary joins');
            await invitee.evaluate('ui_functional.showScreen("roomLobby","createRoom")');
            assert.equal(await sendInvite(playerId), 'Приглашение отправлено.');
            await waitFor(() => invitee.evaluate('document.getElementById("room_invitation").open'), 'invitation received while in another lobby');
            assert.ok(await invitee.evaluate('document.getElementById("invite_join_status").textContent.includes(t("Accepting leaves your current lobby."))'));
            await invitee.evaluate('document.getElementById("invite_accept").click()');
            await waitFor(() => invitee.evaluate('menu_functional.room_settings?.room_id === ' + roomArg +
                ' && p2p_connection.checkDataChannel(menu_functional.room_settings.host) && !menu_functional.menuResponse'),
            'player joins the password-protected lobby via a personal invitation');
            assert.equal(await invitee.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg +
                ', invite_id:lastRoomInvite.invite_id})'), false, 'Accepted invitation is one-time');
        }
    }
    const testLobbyJoin = !remote && scenario === 'recovery';
    if (testLobbyJoin) {
        const guest = tabs[1];
        const description = ['Правила комнаты', 'Д'.repeat(210), 'Конец описания'].join('\n');
        const guestId = JSON.stringify(await guest.evaluate('main_crypto.public_key'));
        const lobbyVisible = 'getComputedStyle(document.getElementById("room_space")).display !== "none"';
        const listDescription = description + '.';
        assert.ok(await host.evaluate('menu_functional.menuFunctions("update_room",' + JSON.stringify({
            information: listDescription, language: 'Русский', round_limit: 12, discussion_time: 95
        }) + ')'));
        await guest.evaluate('ui_functional.openModal("roomsListModal")');
        await call('Emulation.setDeviceMetricsOverride', {width: 320, height: 568, deviceScaleFactor: 1, mobile: true}, guest.sessionId);
        assert.ok(await guest.evaluate(`(() => {
            const card = document.querySelector('#roomsList [data-room-id="' + ${roomArg} + '"]');
            const details = card.querySelector('details');
            const summary = details.querySelector('summary');
            const closedHeight = card.getBoundingClientRect().height;
            if (details.open || card.querySelector('input') || !card.querySelector('.room-list-summary').textContent.includes('1/14')) return false;
            summary.click();
            const description = details.querySelector('.room-description');
            const expanded = details.open && card.getBoundingClientRect().height > closedHeight + 80 &&
                description.textContent === ${JSON.stringify(listDescription)} &&
                description.scrollWidth <= description.clientWidth &&
                card.querySelector('.room-list-summary').textContent.includes('Русский') &&
                card.querySelector('.room-list-summary').textContent.includes('12') &&
                [...details.querySelectorAll('dd')].some(value => value.textContent === '95');
            summary.click();
            return expanded && !details.open && Math.abs(card.getBoundingClientRect().height - closedHeight) < 1;
        })()`), 'The room list shows a compact card and expands the full description and live settings on a narrow screen.');
        await call('Emulation.clearDeviceMetricsOverride', {}, guest.sessionId);
        await guest.evaluate(`(async () => {
            window.originalWebRTCHandler = p2p_connection.webRTCfunctions;
            p2p_connection.webRTCfunctions = async () => {};
            await ui_functional.openModal('findRoomModal', {roomId: ${roomArg}});
            document.getElementById('fr_connect_btn').click();
        })()`);
        await waitFor(() => guest.evaluate('menu_functional.room_settings?.room_id === ' + roomArg),
            'signaling server accepted the guest');
        assert.equal(await guest.evaluate(lobbyVisible), false, 'Server acceptance alone must keep the lobby hidden.');
        const reportButtonVisible = 'getComputedStyle(document.querySelector("[data-open-bug-report]")).display !== "none"';
        assert.equal(await guest.evaluate(reportButtonVisible), false, 'A pending connection does not offer a report.');
        await waitFor(() => guest.evaluate(`!menu_functional.menuResponse && !menu_functional.room_settings &&
            document.querySelector('#toast-stack')?.textContent.includes(t('Could not connect to the host via WebRTC.'))`),
        'host connection timeout', await guest.evaluate('p2p_connection.lobbyLinkTimeout + 5000'));
        assert.equal(await guest.evaluate(lobbyVisible), false, 'A timed-out guest must stay outside the lobby.');
        assert.equal(await guest.evaluate(reportButtonVisible), true, 'An exhausted join offers a report.');
        const reports = () => fs.readFileSync(reportFile, 'utf8').trim().split('\n').map(JSON.parse);
        const joinFailure = entry => entry.consoleLog?.some(log => log.message.endsWith('lobby join timed out'));
        assert.ok(!reports().some(joinFailure), 'An exhausted join only offers manual reporting.');
        await guest.evaluate(`(() => {
            const button = document.querySelector('[data-open-bug-report]');
            const {left, top, width, height} = button.getBoundingClientRect();
            if (!button.contains(document.elementFromPoint(left + width / 2, top + height / 2))) {
                throw new Error('The join modal covers the report button.');
            }
            button.click();
            document.getElementById('bug_description').value = 'Could not join the room after repeated attempts';
            document.getElementById('bug_report_form').requestSubmit();
        })()`);
        await waitFor(() => reports().some(entry => entry.kind === 'manual' && joinFailure(entry)),
            'server saves the manually submitted connection report');
        await waitFor(() => guest.evaluate('!document.getElementById("bug_report").open'), 'connection report confirmation');
        await waitFor(() => host.evaluate('!menu_functional.room_settings.players[' + guestId + ']'),
            'timed-out guest removed from the room');
        await tabs[2].evaluate(`(async () => {
            await ui_functional.openModal('roomsListModal');
            document.querySelector('#roomsList [data-room-id="' + ${roomArg} + '"] form').requestSubmit();
        })()`);
        await waitFor(() => tabs[2].evaluate(lobbyVisible + ' && !menu_functional.menuResponse'), 'join an open room from its list card');
        assert.ok(await tabs[3].evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})'));
        await host.evaluate(`(() => {
            const send = main_signaling.socketEmit;
            window.lobbyOfferSockets = [];
            main_signaling.socketEmit = function (event, data, ...args) {
                if (event === 'webrtc_offer' && data.target_peer_id === ${guestId}) {
                    lobbyOfferSockets.push(data.target_socket_id);
                    if (lobbyOfferSockets.length === 1) return Promise.resolve(false);
                    main_signaling.socketEmit = send;
                }
                return send.call(this, event, data, ...args);
            };
        })()`);
        await guest.evaluate(`(async () => {
            p2p_connection.webRTCfunctions = window.originalWebRTCHandler;
            delete window.originalWebRTCHandler;
            characterSprites.setProfile('robot');
            await ui_functional.openModal('findRoomModal', {roomId: ${roomArg}});
            document.getElementById('fr_connect_btn').click();
        })()`);
        await waitFor(() => guest.evaluate('Boolean(menu_functional.pendingLobbyJoin)'), 'server accepted the lobby retry');
        await waitFor(() => host.evaluate('lobbyOfferSockets.length === 1'), 'host prepared the first offer');
        assert.ok(await host.evaluate('menu_functional.menuFunctions("update_room",' + JSON.stringify({information: description}) + ')'));
        const oldSocket = await guest.evaluate('main_signaling.socket.id');
        await guest.evaluate('void main_signaling.socket.io.engine.close()');
        await waitFor(() => host.evaluate('lobbyOfferSockets.length === 2'), 'host sent an offer after the guest socket reconnected');
        const offerSockets = await host.evaluate('lobbyOfferSockets');
        assert.equal(offerSockets[0], oldSocket);
        assert.ok(offerSockets[1] && offerSockets[1] !== oldSocket, 'The new offer targets the reconnected guest.');
        await waitFor(() => guest.evaluate(lobbyVisible +
            ' && p2p_connection.checkDataChannel(menu_functional.room_settings.host)'), 'the original join opens the lobby after reconnection');
        assert.equal(await host.evaluate('menu_functional.room_settings.players[' + guestId + '].avatar'), 'knight',
            'The server substitutes Knight when a browser profile requests an unowned premium avatar.');
        await waitFor(() => guest.evaluate('menu_functional.room_settings.information === ' + JSON.stringify(description)),
            'the guest receives room settings changed while disconnected');
        for (const [width, height] of [[320, 568], [390, 800]]) {
            await call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: true}, guest.sessionId);
            assert.ok(await guest.evaluate(`(() => {
                const preview = document.getElementById('room_description_text');
                const content = preview.closest('.settings-content');
                const ready = document.getElementById('ready_button');
                const header = document.getElementById('room_header');
                const readyBounds = ready.getBoundingClientRect();
                content.scrollTop = content.scrollHeight;
                const range = document.createRange();
                range.selectNodeContents(preview);
                const lines = [...range.getClientRects()].filter(rect => rect.width > 0);
                const bounds = preview.getBoundingClientRect();
                return preview.textContent === ${JSON.stringify(description)} && lines.length > 3 &&
                    lines.every(line => line.right <= bounds.right && line.bottom <= bounds.bottom) &&
                    lines.at(-1).bottom <= content.getBoundingClientRect().bottom &&
                    ready.parentElement === header && readyBounds.width > 0 &&
                    Math.abs(readyBounds.right - header.getBoundingClientRect().right) < 1 &&
                    ready.getBoundingClientRect().top === readyBounds.top && !document.getElementById('information').offsetHeight;
            })()`), `Guests can scroll to the entire description at ${width}×${height}, with Ready fixed at the top right.`);
        }
        await call('Emulation.clearDeviceMetricsOverride', {}, guest.sessionId);
    } else if (scenario === 'simultaneous') {
        const join = tab => tab.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})');
        await host.evaluate(`(() => {
            const sign = main_crypto.signMessage.bind(main_crypto);
            main_crypto.signMessage = async packet => {
                if (packet.message_name === 'room_roster' && Object.keys(packet.data.players).length === 2 && !window.releaseOldRoster) {
                    await new Promise(resolve => { window.releaseOldRoster = resolve; });
                }
                return sign(packet);
            };
        })()`);
        assert.ok(await join(tabs[1]));
        await waitFor(() => host.evaluate('Boolean(window.releaseOldRoster)'), 'first lobby snapshot held in transit');
        await host.evaluate('window.firstLobbyPeer = [...p2p_connection.peers.values()][0]');
        assert.ok((await Promise.all(tabs.slice(2).map(join))).every(Boolean));
    } else if (scenario === 'mafia') {
        assert.ok((await Promise.all(tabs.slice(1).map(tab =>
            tab.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})')))).every(Boolean));
    } else {
        for (const tab of tabs.slice(scenario === 'telegram' ? 2 : 1)) {
            if (await tab.evaluate('menu_functional.room_settings?.room_id === ' + roomArg)) continue;
            if (scenario === 'telegram') {
                const appearance = await tab.evaluate('({theme:document.documentElement.dataset.theme, locale:interfaceLocale})');
                await tab.evaluate(`
                    document.documentElement.dataset.theme = 'retro';
                    interfaceLocale = 'ru';
                    ui_functional.openModal('roomsListModal');
                `);
                for (const [width, height] of [[320, 568], [369, 690], [800, 740]]) {
                    await call('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: width < 600}, tab.sessionId);
                    assert.ok(await tab.evaluate(`(() => {
                        const form = document.querySelector('#roomsList [data-room-id="' + ${roomArg} + '"] form');
                        const button = form.querySelector('button');
                        const bounds = button.getBoundingClientRect();
                        const text = document.createRange();
                        text.selectNodeContents(button);
                        return button.textContent === 'Подключиться' && form.scrollWidth <= form.clientWidth &&
                            [...text.getClientRects()].every(line => line.left >= bounds.left + 1 && line.right <= bounds.right - 1) &&
                            bounds.right <= form.getBoundingClientRect().right + 1;
                    })()`), `The Russian join label stays inside the Retro button at ${width}px.`);
                }
                await call('Emulation.clearDeviceMetricsOverride', {}, tab.sessionId);
                assert.ok(await tab.evaluate(`(() => {
                    document.documentElement.dataset.theme = ${JSON.stringify(appearance.theme)};
                    interfaceLocale = ${JSON.stringify(appearance.locale)};
                    const form = document.querySelector('#roomsList [data-room-id="' + ${roomArg} + '"] form');
                    const password = form.elements.password;
                    if (!password?.required || password.type !== 'password') return false;
                    password.value = ${JSON.stringify(roomPassword)};
                    form.requestSubmit();
                    return true;
                })()`), 'A private room card asks for its password.');
                await waitFor(() => tab.evaluate('menu_functional.room_settings?.room_id === ' + roomArg +
                    ' && !menu_functional.menuResponse && p2p_connection.checkDataChannel(menu_functional.room_settings.host)'),
                'join a private room from its list card');
                continue;
            }
            assert.ok(await tab.evaluate('menu_functional.menuFunctions("connect_room",' +
                JSON.stringify({room_id: roomId, password: roomPassword}) + ')'));
        }
    }
    const mesh = () => waitFor(async () => (await all(
        '[...p2p_connection.peers.keys()].filter(id => p2p_connection.checkDataChannel(id)).length'
    )).every(n => n === tabs.length - 1), 'full WebRTC mesh', 120000);
    if (delayedPair) {
        const {initiator, partner} = delayedPair;
        await waitFor(() => initiator.tab.evaluate('Boolean(window.releaseOffer)'), 'guest offer held');
        assert.ok(await partner.tab.evaluate('p2p_connection.requestPeerRecovery(' +
            JSON.stringify(initiator.id) + ',menu_functional.room_settings)'), 'guest requests its missing link');
        await waitFor(() => initiator.tab.evaluate('Boolean(window.releaseRecovery)'), 'recovery queued for that offer');
        await initiator.tab.evaluate('new Promise(resolve => setTimeout(() => { window.releaseOffer(); resolve(); },' +
            'Math.max(0, 4800 - (performance.now() - window.offerHeldAt))))');
    }
    await mesh();
    if (scenario === 'lobby-signaling') {
        assert.ok(await host.evaluate('window.missedLobbyOffer'));
        assert.ok((await all('Boolean(window.serverPairOffer)')).some(Boolean), 'the pair negotiated through Socket.IO');
        const reconnects = await all('window.lobbyReconnects');
        assert.ok(reconnects[1] > 0 && reconnects[2] > 0, 'both affected guests temporarily connected');
        assert.equal(reconnects[3], 0, 'the unrelated guest stayed offline after joining');
        await waitFor(async () => (await all('main_signaling.socket.connected === menu_functional.is_host')).every(Boolean),
            'the pair releases the temporary sockets after the channel opens');
        const guest = tabs[1];
        const guestId = JSON.stringify(await guest.evaluate('main_crypto.public_key'));
        const offsets = await Promise.all(tabs.slice(1, 3).map(tab => tab.evaluate('Date.now() - protocolClock.now()')));
        assert.ok(Math.abs(offsets[0] - 45000) < 3000 && Math.abs(offsets[1] + 45000) < 3000);
        await host.evaluate(`(() => {
            const receive = p2p_connection.handleGameMessage.bind(p2p_connection);
            p2p_connection.handleGameMessage = (peer, message, dc) => {
                if (peer === ${guestId} && message.message_name === 'game_ready' && message.data.ready) {
                    window.droppedReady = true;
                    p2p_connection.handleGameMessage = receive;
                    return;
                }
                return receive(peer, message, dc);
            };
        })()`);
        await guest.evaluate('void (window.readyResult = menu_functional.setReady(true))');
        await waitFor(() => host.evaluate('Boolean(window.droppedReady)'), 'host missed the first ready request');
        assert.ok((await all('!menu_functional.game_ready[' + guestId + ']')).every(Boolean),
            'Local send success cannot show a guest as ready.');
        assert.ok(await guest.evaluate('window.readyResult'), 'The host confirms the retry over WebRTC.');
        await waitFor(async () => (await all('menu_functional.game_ready[' + guestId + '] === true')).every(Boolean),
            'all guests see the confirmed state despite different clocks');
        await guest.evaluate('menu_functional.setReady(false)');
        await waitFor(async () => (await all('!menu_functional.game_ready[' + guestId + ']')).every(Boolean), 'room saw cancellation');
        const oldRelay = await host.evaluate(`(() => {
            const entry = p2p_connection.peers.get(${guestId});
            const urls = entry.pc.getConfiguration().iceServers.flatMap(server => server.urls);
            return {protocol: entry.relayProtocol, tcp: urls.some(url => /^turns:[^?]+$|[?]transport=tcp$/i.test(url))};
        })()`);
        const closedAt = Date.now();
        await host.evaluate('window.oldHostLink = p2p_connection.peers.get(' + guestId + '); window.oldHostLink.pc.close()');
        await waitFor(() => host.evaluate('p2p_connection.peers.get(' + guestId + ') !== window.oldHostLink && ' +
            'p2p_connection.checkDataChannel(' + guestId + ')'), 'guest detects the lost host link and reconnects');
        const restoredAfterMs = Date.now() - closedAt;
        await mesh();
        assert.ok(await guest.evaluate('window.lobbyReconnects > ' + reconnects[1]));
        if (relayOnly && oldRelay.protocol === 'udp' && oldRelay.tcp) {
            await waitFor(() => host.evaluate('["tcp", "tls"].includes(p2p_connection.peers.get(' + guestId + ').relayProtocol)'),
                'the restored host link switches from UDP to an available TCP/TLS relay');
            hostRelayRecovery = {from: 'udp', to: await host.evaluate('p2p_connection.peers.get(' + guestId + ').relayProtocol'), restoredAfterMs};
        }
        if (!remote) {
            const reports = await Promise.all([host, guest].map(tab => tab.evaluate('bugReports.submit("RTC timeline test")')));
            const saved = fs.readFileSync(reportFile, 'utf8').trim().split('\n').map(JSON.parse);
            const traces = reports.map(id => saved.find(report => report.id === id).rtcLog);
            const opened = lines => lines.filter(line => line.endsWith('DC open')).map(line => line.split(' ')[2]);
            const commonId = opened(traces[0]).find(id => opened(traces[1]).includes(id) &&
                serverRtcLog.some(line => line.includes(id + ' socket answer forwarded')));
            assert.ok(commonId, 'The client reports and server trace correlate for the same SDP exchange');
            assert.ok(traces.flat().some(line => line.includes('applied answer socket')));
        }
    }
    if (scenario === 'flapping') {
        const {initiator, partner} = delayedPair;
        const sameLink = 'p2p_connection.peers.get(' + JSON.stringify(partner.id) + ') === window.firstDirectLink && ' +
            'window.firstDirectLink.iceStage === "direct" && window.firstDirectLink.dataChannel.readyState === "open"';
        assert.ok(await initiator.tab.evaluate(sameLink), 'late SDP still opens the original direct channel');
        await sleep(1700);
        assert.ok(await initiator.tab.evaluate('window.firstDirectLink.remoteSupportsProbe'));
        await initiator.tab.evaluate('(async () => { await window.releaseRecovery(); })()');
        assert.ok(await initiator.tab.evaluate(sameLink), 'a late recovery request keeps the responsive channel');
        const transientGuest = JSON.stringify(await tabs[1].evaluate('main_crypto.public_key'));
        await host.evaluate(`(async () => {
            const entry = p2p_connection.peers.get(${transientGuest});
            Object.defineProperty(entry.pc, 'connectionState', {configurable: true, value: 'disconnected'});
            entry.pc.onconnectionstatechange();
            await new Promise(resolve => setTimeout(resolve, 300));
            delete entry.pc.connectionState;
            entry.pc.onconnectionstatechange();
            if (p2p_connection.peers.get(${transientGuest}) !== entry ||
                p2p_connection.lobbyPeerTimers.has(${transientGuest})) throw new Error('Transient outage left a lobby removal timer');
            if (document.documentElement.hasAttribute('data-report-available')) {
                throw new Error('Transient outage offered a report.');
            }
        })()`);
        const relayStage = await host.evaluate('p2p_connection.turnCredentials?.primary.length ? "primary" : "fallback"');
        assert.ok(await host.evaluate('p2p_connection.turnCredentials?.primary.length || p2p_connection.turnCredentials?.fallback.length'),
            'Flapping scenario needs a real TURN configuration.');
        const linked = (tab, id, stage) => tab.evaluate(
            'p2p_connection.checkDataChannel(' + id + ') && p2p_connection.peers.get(' + id + ').iceStage === ' + JSON.stringify(stage));
        for (const [guest, peer] of [[tabs[1], host], [tabs[2], tabs[3]]]) {
            const guestId = JSON.stringify(await guest.evaluate('main_crypto.public_key'));
            const peerId = JSON.stringify(await peer.evaluate('main_crypto.public_key'));
            const pairReady = async stage => await linked(guest, peerId, stage) && await linked(peer, guestId, stage);
            const closeLink = () => guest.evaluate('p2p_connection.peers.get(' + peerId + ').pc.close()');
            assert.ok(await pairReady('direct'));
            assert.ok(await guest.evaluate('menu_functional.setReady(true)'));
            await waitFor(() => host.evaluate('menu_functional.game_ready[' + guestId + '] === true'), 'guest ready before loss');
            await closeLink();
            await waitFor(() => host.evaluate('menu_functional.game_ready[' + guestId + '] === false'), 'host retracts readiness on loss');
            await waitFor(() => pairReady('direct'), 'first loss recovers on a new direct connection');
            await closeLink();
            await waitFor(() => pairReady(relayStage), 'second direct loss escalates to TURN on both sides');
            for (const [tab, id] of [[guest, peerId], [peer, guestId]]) {
                const candidateType = await tab.evaluate(`(async () => {
                    const stats = await p2p_connection.peers.get(${id}).pc.getStats();
                    const transport = [...stats.values()].find(item => item.selectedCandidatePairId);
                    return stats.get(stats.get(transport?.selectedCandidatePairId)?.localCandidateId)?.candidateType;
                })()`);
                assert.equal(candidateType, 'relay');
            }
            await closeLink();
            await waitFor(() => pairReady(relayStage), 'a recovered relay does not drop back to a direct route');
        }
        await mesh();
    }
    if (scenario === 'simultaneous') {
        const first = tabs[1];
        await first.evaluate(`window.peersBeforeRoster = new Map(p2p_connection.peers)`);
        await host.evaluate('window.releaseOldRoster()');
        await waitFor(() => first.evaluate('browserMetrics.receivedOldRoster === true'), 'late lobby snapshot delivered');
        assert.ok(await first.evaluate(`Object.keys(menu_functional.room_settings.players).length === 4 &&
            [...window.peersBeforeRoster].every(([id, entry]) => p2p_connection.peers.get(id) === entry &&
                p2p_connection.checkDataChannel(id))`), 'late snapshot must preserve the full roster and the established channels');
        assert.ok(await host.evaluate('[...p2p_connection.peers.values()].includes(window.firstLobbyPeer)'),
            'the first host-to-guest connection survives simultaneous joins');
        await host.evaluate(`void main_signaling.socket.once('player_joined', () => { window.sawDuplicateJoin = true; })`);
        assert.ok(await first.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})'));
        await waitFor(() => host.evaluate('window.sawDuplicateJoin'), 'host receives a repeated join from the same guest');
        assert.ok(await host.evaluate(`(async () => {
            await main_signaling.roomEvents;
            return [...p2p_connection.peers.values()].includes(window.firstLobbyPeer);
        })()`), 'a repeated join preserves an already open connection');
        const disconnected = tabs[3];
        const disconnectedId = JSON.stringify(await disconnected.evaluate('main_crypto.public_key'));
        assert.equal(await disconnected.evaluate('main_signaling.socket.connected'), false, 'The lobby guest uses WebRTC.');
        const removalWait = await host.evaluate('p2p_connection.lobbyLinkTimeout + 15000');
        await call('Target.closeTarget', {targetId: disconnected.targetId});
        await waitFor(async () => (await Promise.all(tabs.slice(0, 3).map(tab => tab.evaluate(
            '!menu_functional.room_settings.players[' + disconnectedId + ']')))).every(Boolean),
        'fully disconnected guest is removed from every lobby roster', removalWait);
        const rooms = await host.evaluate('menu_functional.menuFunctions("rooms_list")');
        assert.ok(!Object.hasOwn(rooms.find(room => room.room_id === roomId).players, JSON.parse(disconnectedId)),
            'fully disconnected guest is removed on the signaling server');
        tabs[3] = await open(disconnected.context);
        await tabs[3].evaluate('menu_functional.Login("browser-test")');
        await configure(tabs[3]);
        assert.ok(await tabs[3].evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})'));
        await mesh();

        const guests = await Promise.all(tabs.slice(1, 3).map(async tab =>
            ({tab, id: await tab.evaluate('main_crypto.public_key')})));
        guests.sort((a, b) => a.id < b.id ? -1 : 1);
        const [initiator, requester] = guests;
        const pair = JSON.stringify(initiator.id + ':' + requester.id);
        const hostKey = JSON.stringify(await host.evaluate('main_crypto.public_key'));
        for (const {tab, id} of guests) {
            const other = JSON.stringify(id === initiator.id ? requester.id : initiator.id);
            await tab.evaluate(`(() => {
                const emit = main_signaling.socketEmit.bind(main_signaling);
                const signal = p2p_connection.webRTCmessages.bind(p2p_connection);
                window.holdHostRecovery = true;
                window.holdPairRequests = false;
                main_signaling.socketEmit = (event, data, ...args) => {
                    if (window.holdHostRecovery && (event === 'webrtc_recover' ||
                        (event === 'connect_game' && data.recover_link))) return Promise.resolve(false);
                    return emit(event, data, ...args);
                };
                p2p_connection.webRTCmessages = (event, data) => {
                    if (window.holdPairRequests && event === 'webrtc_recovery_request' && data.player_id === ${other}) {
                        return Promise.resolve(true);
                    }
                    return signal(event, data);
                };
                window.restoreHostLink = () => {
                    window.holdHostRecovery = false;
                    return p2p_connection.requestPeerRecovery(${hostKey}, menu_functional.room_settings);
                };
                window.restoreTestMethods = () => {
                    main_signaling.socketEmit = emit;
                    p2p_connection.webRTCmessages = signal;
                };
                p2p_connection.peers.get(${hostKey}).pc.close();
            })()`);
        }
        await host.evaluate(`for (const id of ${JSON.stringify(guests.map(guest => guest.id))}) p2p_connection.peers.get(id).pc.close()`);
        await Promise.all(guests.map(({tab, id}) => {
            const other = JSON.stringify(id === initiator.id ? requester.id : initiator.id);
            return tab.evaluate('p2p_connection.peers.get(' + other + ').pc.close()');
        }));
        await waitFor(async () => (await Promise.all(guests.map(({tab}) =>
            tab.evaluate('[...p2p_connection.peers.values()].some(peer => peer.waitingForHost)')))).every(Boolean),
        'both guests defer pair recovery while their host links are down', 10000);
        assert.ok(await requester.tab.evaluate('window.restoreHostLink()'));
        await waitFor(() => host.evaluate('p2p_connection.pendingPairRecoveries.has(' + pair + ')'),
            'host queues the pair while the selected initiator is still offline', 10000);
        assert.equal(await host.evaluate('p2p_connection.checkDataChannel(' + JSON.stringify(initiator.id) + ')'), false);
        await Promise.all(guests.map(({tab}) => tab.evaluate('void (window.holdPairRequests = true)')));
        assert.ok(await initiator.tab.evaluate('window.restoreHostLink()'));
        await mesh();
        assert.equal(await host.evaluate('p2p_connection.pendingPairRecoveries.has(' + pair + ')'), false,
            'The host dispatches the stored pair request without waiting for another guest request.');
        await Promise.all(guests.map(({tab}) => tab.evaluate('window.restoreTestMethods()')));
    }
    if (testManagedTurn && relayOnly) {
        assert.ok(await host.evaluate('p2p_connection.turnCredentials.expiresAt > performance.now()'),
            'Switching to TURN refreshes expired credentials.');
    } else if (testManagedTurn && scenario !== 'flapping') {
        assert.ok((await all('[...p2p_connection.peers.values()].every(entry => entry.iceStage === "direct" && ' +
            'entry.pc.getConfiguration().iceServers.every(server => server.urls.every(url => /^stuns?:/.test(url))))')).every(Boolean),
            'Successful direct connections use only STUN configuration.');
    }
    if (scenario === 'lobby-signaling' && !remote) {
        const guest = tabs[1];
        const guestId = JSON.stringify(await guest.evaluate('main_crypto.public_key'));
        const hostId = JSON.stringify(await host.evaluate('main_crypto.public_key'));
        await host.evaluate(`(() => {
            const connectPlayer = main_signaling.connectPlayer.bind(main_signaling);
            main_signaling.connectPlayer = () => {};
            window.restoreHostSocket = () => {
                main_signaling.connectPlayer = connectPlayer;
                connectPlayer(false);
            };
            main_signaling.socket.disconnect();
            p2p_connection.peers.get(${guestId}).pc.close();
        })()`);
        await guest.evaluate('p2p_connection.peers.get(' + hostId + ').pc.close()');
        await waitFor(() => guest.evaluate('main_signaling.socket.connected && Boolean(menu_functional.auth_token)'),
            'guest reauthenticates while host signaling is unavailable');
        await sleep(4500);
        assert.equal(await guest.evaluate('menu_functional.room_settings?.host'), JSON.parse(hostId),
            'The server must preserve the host after a temporary loss of signaling');
        await guest.evaluate(`(() => {
            const offer = main_signaling.handlers.webrtc_offer;
            main_signaling.handlers.webrtc_offer = data => {
                if (data.from !== ${hostId}) return offer(data);
                main_signaling.handlers.webrtc_offer = offer;
                window.missedResumeOffer = true;
            };
        })()`);
        await host.evaluate('window.restoreHostSocket()');
        await mesh();
        assert.ok(await guest.evaluate('window.missedResumeOffer'), 'Recovery still has SDP attempts after waiting for the host');
        await waitFor(async () => (await all('main_signaling.socket.connected === menu_functional.is_host')).every(Boolean),
            'the guest reconnects automatically and releases temporary signaling');
    }
    const unready = tabs[1];
    assert.equal(await unready.evaluate(`(async () => {
        const check = p2p_connection.checkDataChannel;
        const wait = menu_functional.waitForRoomLinks;
        const guest = Object.keys(menu_functional.room_settings.players).find(id =>
            id !== main_crypto.public_key && id !== menu_functional.room_settings.host);
        p2p_connection.checkDataChannel = id => id !== guest && check.call(p2p_connection, id);
        menu_functional.waitForRoomLinks = async () => false;
        try { return await menu_functional.setReady(true); }
        finally {
            p2p_connection.checkDataChannel = check;
            menu_functional.waitForRoomLinks = wait;
        }
    })()`), false, 'A guest cannot be ready with a missing guest-to-guest channel.');
    if (url.protocol === 'https:') {
        await waitFor(() => host.evaluate('main_signaling.socket.io.engine.transport.name === "websocket"'), 'WSS upgrade');
    }
    if (relayOnly) {
        const checkRoutes = '(' + (async protocol => {
            const routes = await Promise.all([...p2p_connection.peers.values()].map(async entry => {
                const stats = await entry.pc.getStats();
                const transport = [...stats.values()].find(item => item.selectedCandidatePairId);
                const pair = stats.get(transport?.selectedCandidatePairId);
                return [stats.get(pair?.localCandidateId), stats.get(pair?.remoteCandidateId)];
            }));
            return routes.length > 0 && routes.every(pair => pair.every(candidate => candidate?.candidateType === 'relay') &&
                (!protocol || pair[0].relayProtocol === protocol)) &&
                browserMetrics.icePolicies.join(',') === ['all', 'relay'].join(',');
        }) + ')';
        await waitFor(async () => (await Promise.all(tabs.map((tab, index) => tab.evaluate(checkRoutes + '(' +
            JSON.stringify(peerRelayProtocols[index] ?? expectedRelayProtocol ?? null) + ')')))).every(Boolean),
        'selected relay/relay ICE pairs');
        assert.ok((await all(`(async () => (await Promise.all([...p2p_connection.peers.values()]
            .map(entry => p2p_connection.probeChannel(entry.dataChannel)))).every(Boolean))()`)).every(Boolean),
        'Every relay channel delivers a round trip from each side');
        if (turnStage) {
            const attempts = (await all('Object.values(browserMetrics.iceAttempts)')).flat();
            const expected = turnStage === 'primary' ? ['direct', 'primary'] : ['direct', 'primary', 'fallback'];
            assert.ok(attempts.length);
            assert.ok(attempts.every(stages => stages.join(',') === expected.join(',')), JSON.stringify(attempts));
            assert.ok((await all('[...p2p_connection.peers.values()].every(entry => entry.iceStage === ' +
                JSON.stringify(turnStage) + ')')).every(Boolean));
            if (turnTlsOnly) {
                assert.ok((await all('(' + (async () => {
                    for (const {pc} of p2p_connection.peers.values()) {
                        const stats = await pc.getStats();
                        const transport = [...stats.values()].find(item => item.selectedCandidatePairId);
                        const pair = stats.get(transport?.selectedCandidatePairId);
                        if (stats.get(pair?.localCandidateId)?.relayProtocol !== 'tls') return false;
                    }
                    return true;
                }) + ')()')).every(Boolean), 'Each peer uses a selected TLS relay.');
            }
        }
    }

    if (scenario === 'mafia') {
        const first = tabs[1], second = tabs[2];
        await first.evaluate('ui_functional.showScreen("roomLobby", {mode:"lobby"})');
        const [firstPeer, secondPeer] = await Promise.all([first, second].map(tab => tab.evaluate('main_crypto.public_key')));
        await Promise.all([
            first.evaluate('p2p_connection.closePeer(' + JSON.stringify(secondPeer) + ')'),
            second.evaluate('p2p_connection.closePeer(' + JSON.stringify(firstPeer) + ')')
        ]);
        assert.equal(await first.evaluate('p2p_connection.peers.has(' + JSON.stringify(secondPeer) + ')'), false);
        await first.evaluate('document.getElementById("ready_button").click()');
        await waitFor(() => first.evaluate('menu_functional.game_ready[main_crypto.public_key] && ' +
            'p2p_connection.checkDataChannel(' + JSON.stringify(secondPeer) + ')'), 'Ready restores a missing guest link');
        await mesh();
        if (turnStage) {
            assert.equal(await first.evaluate('p2p_connection.peers.get(' + JSON.stringify(secondPeer) + ').iceStage'), turnStage);
        }
        const hostPeer = JSON.stringify(await host.evaluate('main_crypto.public_key'));
        await first.evaluate(`(() => {
            window.closedHostConnection = p2p_connection.peers.get(${hostPeer}).pc;
            window.closedHostConnection.close();
        })()`);
        await waitFor(() => first.evaluate('p2p_connection.checkDataChannel(' + hostPeer + ') && ' +
            'p2p_connection.peers.get(' + hostPeer + ').pc !== window.closedHostConnection'), 'an established host link reconnects automatically');
        if (turnStage) {
            assert.equal(await first.evaluate('p2p_connection.peers.get(' + hostPeer + ').iceStage'), turnStage);
        }
        await first.evaluate('void (window.dropMafiaProof = true)');
    }

    const start = async activeHost => {
        const hostKey = await activeHost.evaluate('main_crypto.public_key');
        const ready = await all('(async () => main_crypto.public_key === ' + JSON.stringify(hostKey) +
            ' || await menu_functional.setReady(true))()');
        assert.ok(ready.every(Boolean));
        await waitFor(() => activeHost.evaluate('Object.keys(menu_functional.room_settings.players).every(' +
            'id => id === main_crypto.public_key || menu_functional.game_ready[id])'), 'guest readiness');
        await waitFor(async () => (await all('main_signaling.socket.connected === menu_functional.is_host')).every(Boolean),
            'only the host keeps a signaling connection in the lobby');
        assert.ok(await activeHost.evaluate('menu_functional.menuFunctions("init_game_start")'));
        await waitFor(async () => (await all('menu_functional.is_host === main_signaling.socket.connected')).every(Boolean),
            'only the host keeps a signaling connection during the match');
        return activeHost.evaluate('menu_functional.room_settings.game_id');
    };
    const finish = id => waitFor(async () => {
        const states = await all('({id:game_logic.lastGameId,winner:game_logic.game_result,active:game_logic.is_game,reason:game_logic.game_end_reason})');
        const interrupted = states.find(state => state.id === id && !state.active && !state.winner && state.reason);
        if (interrupted) throw new Error('Match interrupted: ' + interrupted.reason);
        if (!states.every(state => state.id === id && state.winner && !state.active)) return false;
        assert.equal(new Set(states.map(state => state.winner)).size, 1, 'Clients agreed on the winner.');
        const cleanup = await all(`(async () => {
            const keys = ['in_game', 'game_checkpoint', 'game_outbox', 'connect_key_' + ${JSON.stringify(id)}];
            return (await Promise.all(keys.map(key => main_crypto.checkStoredKey(key)))).every(value => value === null) &&
                Boolean(await main_crypto.checkStoredKey('private_key'));
        })()`);
        return cleanup.every(Boolean) && (await all('main_signaling.socket.connected === menu_functional.is_host')).every(Boolean);
    }, 'all clients finish match', matchTimeout);
    assert.ok(await host.evaluate('menu_functional.menuFunctions("update_room",{mafia_count:' +
        (count > 4 ? 2 : 1) + ',doctor:1,round_limit:1,choice_time:15,discussion_time:45,suspicion:1' +
        (scenario === 'recovery' ? ',action_type:2,action_range:8' : '') + '})'));

    const lossTarget = tabs[2];
    const phone = scenario === 'recovery' ? tabs[1] : null;
    if (phone) await call('Emulation.setDeviceMetricsOverride', {
        width: 390, height: 740, deviceScaleFactor: 1, mobile: true
    }, phone.sessionId);
    const voiceTest = phone && !remote;
    const hostId = voiceTest && JSON.stringify(await host.evaluate('main_crypto.public_key'));
    const voiceRow = `Boolean(document.querySelector('#players_list .is-speaking[data-player-id="' + ${hostId} + '"]'))`;
    if (voiceTest) {
        await phone.evaluate('ui_functional.showScreen("roomLobby", {mode:"lobby"})');
        await host.evaluate(`(async () => {
            const context = new AudioContext();
            const tone = context.createOscillator();
            const gain = context.createGain();
            const output = context.createMediaStreamDestination();
            gain.gain.value = 0;
            tone.connect(gain).connect(output);
            tone.start();
            const resumed = context.resume();
            const media = navigator.mediaDevices;
            const getUserMedia = media.getUserMedia;
            media.getUserMedia = async () => output.stream;
            try {
                await ui_functional.toggleMicrophone();
                await resumed;
            }
            finally { media.getUserMedia = getUserMedia; }
            window.voiceFixture = {context, gain, tone};
        })()`, true);
        await waitFor(() => phone.evaluate('p2p_connection.voiceMeters.has(' + hostId + ')'), 'remote voice stream');
        await phone.evaluate('document.getElementById("room_space").click()', true);
        assert.equal(await phone.evaluate(voiceRow), false, 'An open microphone with silent audio is not highlighted.');
        await host.evaluate('void (voiceFixture.gain.gain.value = 0.16)');
        await waitFor(() => host.evaluate(voiceRow), 'local microphone activity', 8000);
        await waitFor(() => phone.evaluate(voiceRow), 'remote voice highlights the player', 8000);
        await phone.evaluate('ui_functional.muteParticipant(' + hostId + ')');
        await waitFor(() => phone.evaluate('!' + voiceRow), 'muted voice clears the indicator');
        await phone.evaluate('ui_functional.muteParticipant(' + hostId + ')');
        await waitFor(() => phone.evaluate(voiceRow), 'unmuted voice restores the indicator');
        await host.evaluate('void (voiceFixture.gain.gain.value = 0)');
        await waitFor(() => phone.evaluate('!' + voiceRow), 'indicator fades after speech ends');
    }
    if (['recovery', 'loss'].includes(scenario)) {
        const target = JSON.stringify(await lossTarget.evaluate('main_crypto.public_key'));
        for (const tab of tabs.filter(peer => peer !== lossTarget)) {
            await tab.evaluate('window.dropFinalVoteTo = ' + target);
        }
        await tabs[0].evaluate('window.dropOriginalTo = ' + target);
    }
    const verifyLossRecovery = async minVotes => {
        assert.ok((await all('Boolean(window.droppedFinalVote)')).filter(Boolean).length >= minVotes);
        assert.ok(await host.evaluate('window.droppedOriginal'));
        assert.ok(await lossTarget.evaluate('browserMetrics.traffic.game_packet_request?.sent > 0'));
        assert.ok(await lossTarget.evaluate('browserMetrics.originalRecovered'));
        assert.ok(await lossTarget.evaluate('browserMetrics.traffic.phase_vote_request?.sent > 0'));
    };
    if (scenario === 'drop') await tabs[3].evaluate('window.withholdActionShare = true');

    const firstId = await start(host);
    if (scenario === 'mafia') {
        const identity = await Promise.all(tabs.map(tab => tab.evaluate('main_crypto.public_key')));
        await waitFor(async () => {
            const roles = await all('({role: game_logic.my_role_text, allies: game_logic.mafiaAllies})');
            const mafia = roles.filter(player => player.role === 'Mafia');
            return mafia.length === 2 && mafia.every(player => player.allies?.length === 1);
        }, 'both Mafia players recognize their ally', matchTimeout);
        assert.ok(await tabs[1].evaluate('browserMetrics.droppedMafiaProof > 0'), 'An initial Mafia proof delivery was lost.');
        const roles = await all('game_logic.my_role_text');
        const mafia = tabs.filter((tab, index) => roles[index] === 'Mafia');
        const civilians = tabs.filter(tab => !mafia.includes(tab));
        const sender = identity[tabs.indexOf(mafia[0])];
        const recipient = identity[tabs.indexOf(mafia[1])];
        assert.equal(await mafia[0].evaluate('game_logic.mafiaAllies[0]'), recipient);
        assert.equal(await mafia[1].evaluate('game_logic.mafiaAllies[0]'), sender);
        assert.ok((await Promise.all(civilians.map(tab =>
            tab.evaluate('document.getElementById("chat_channels").classList.contains("hidden")')))).every(Boolean));
        await call('Emulation.setDeviceMetricsOverride', {
            width: 390, height: 740, deviceScaleFactor: 1, mobile: true
        }, mafia[1].sessionId);
        assert.ok(await mafia[1].evaluate(`(() => {
            document.querySelector('[data-panel="right_panel"]').click();
            const buttons = [...document.querySelectorAll('#chat_channels button')].map(button => button.getBoundingClientRect());
            return buttons.length === 2 && buttons.every(button => button.height >= 40 &&
                button.left >= 0 && button.right <= innerWidth) && buttons[0].right <= buttons[1].left;
        })()`), 'Both chat controls fit inside the mobile chat panel.');
        await mafia[1].evaluate('document.querySelector("[data-chat-channel=public]").click()');
        await mafia[0].evaluate(`(() => {
            document.querySelector('[data-chat-channel=mafia]').click();
            document.getElementById('mafia_chat_input').value = 'Private Mafia test';
            document.querySelector('#private_chat_panel .chat-send-btn').click();
            document.querySelector('[data-chat-channel=public]').click();
            document.getElementById('chat_input').value = 'Public chat test';
            document.querySelector('#public_chat_panel .chat-send-btn').click();
        })()`);
        await waitFor(() => mafia[1].evaluate('document.querySelector("[data-chat-channel=mafia]").hasAttribute("data-unread") && ' +
            'document.getElementById("chat_message").textContent.includes("Public chat test")'), 'public message and private unread indicator');
        assert.ok((await Promise.all(civilians.map(tab =>
            tab.evaluate('!document.getElementById("mafia_chat_message").textContent.includes("Private Mafia test")')))).every(Boolean));
        assert.ok(await mafia[1].evaluate(`(() => {
            const button = document.querySelector('[data-chat-channel=mafia]');
            button.click();
            return button.getAttribute('aria-pressed') === 'true' && !button.hasAttribute('data-unread') &&
                document.getElementById('public_chat_panel').classList.contains('hidden') &&
                document.getElementById('mafia_chat_message').textContent.includes('Private Mafia test');
        })()`));
    }
    if (scenario === 'recovery') {
        await waitFor(() => phone.evaluate('Boolean(document.querySelector("#gameBoard .cell[data-player-id]"))'), 'mobile board');
        if (voiceTest) {
            await host.evaluate('void (voiceFixture.gain.gain.value = 0.16)');
            await waitFor(() => phone.evaluate(`Boolean(document.querySelector('#gameBoard .is-speaking[data-player-id="' + ${hostId} + '"]'))`),
                'remote voice highlights the board piece');
            await host.evaluate(`voiceFixture.tone.stop(); voiceFixture.context.close();`);
        }
        assert.ok(await phone.evaluate('Boolean(document.querySelector("#gameBoard [data-character=black_mafia_knight][data-idle]"))'),
            'The black mascot selected by the host appears as an animated avatar on another client.');
        if (!remote) assert.equal(await phone.evaluate('document.getElementById("gameBoard").getAttribute("aria-label")'), 'Игровая доска');
        assert.ok(await phone.evaluate(`(() => {
            const room = document.getElementById('room_space');
            const center = document.getElementById('center_panel');
            room.scrollTop = center.scrollTop = 200;
            const board = document.getElementById('gameBoard').getBoundingClientRect();
            const timer = document.getElementById('game_timer').getBoundingClientRect();
            const player = document.querySelector('.player-item[data-player-id]');
            player.click();
            const synced = document.querySelector('.cell.player-sync')?.dataset.playerId === player.dataset.playerId;
            player.click();
            const self = document.querySelector('.cell-self .cell-avatar');
            const marker = self && getComputedStyle(self, '::before').clipPath !== 'none';
            const sprite = self?.querySelector('.character-sprite[data-idle]');
            const tile = self.closest('.cell').getBoundingClientRect();
            const art = sprite.getBoundingClientRect();
            const feet = art.top + art.height * parseFloat(getComputedStyle(sprite).getPropertyValue('--idle-ground-y')) / 100;
            const boardElement = document.getElementById('gameBoard');
            const tilted = getComputedStyle(boardElement).transform.startsWith('matrix3d(');
            window.testBoardLayout = {bounds: JSON.stringify(board), cells: [...boardElement.children]};
            ui_functional.showPlayerEmoji(main_crypto.public_key, '💪');
            const reaction = self.querySelector('.board-reaction .emoji');
            ui_functional.renderGameBoard();
            const media = document.querySelector('.board-media-dock .room-media-controls');
            return marker && art.top < tile.top && feet > tile.top + tile.height * .35 && feet < tile.top + tile.height * .65 &&
                document.getElementById('leave_button').offsetLeft < document.querySelector('[data-panel="left_panel"]').offsetLeft &&
                media?.getBoundingClientRect().top >= board.bottom && reaction?.isConnected &&
                tilted && synced && room.scrollTop === 0 && center.scrollTop === 0 && board.left >= 0 && board.right <= innerWidth &&
                board.top >= 0 && board.bottom <= innerHeight && timer.top >= 0 && timer.bottom <= innerHeight;
        })()`), 'The mobile board and timer fit without scrolling and tapping a player highlights their cell.');
        if (!remote) assert.ok(await phone.evaluate(`(async () => {
            const cell = document.querySelector('.cell-self');
            const layer = cell.querySelector('.cell-avatar');
            const shadow = cell.querySelector('.cell-avatar-shadow').getBoundingClientRect();
            const images = await Promise.all(['death', 'princess', 'husky', 'dragon', 'knight', 'robot', 'wisp'].map(async id => {
                const image = new Image();
                image.src = 'assets/' + characterSprites.sheetFor(id) + '_idle.png';
                await image.decode();
                return [id, image];
            }));
            return images.every(([id, image]) => {
                layer.insertAdjacentHTML('beforeend', characterSprites.markup(id));
                const sprite = layer.lastElementChild;
                try {
                    const {top, bottom} = spriteFrameBounds(image, sprite.getBoundingClientRect());
                    const height = layer.getBoundingClientRect().height;
                    return Math.abs(bottom - (shadow.top + shadow.height / 2)) < 1.5 &&
                        Math.abs((bottom - top) / height - 120 / 128) < .05;
                } finally {
                    sprite.remove();
                }
            });
        })()`), 'Old and new avatars use the same height and meet the shadow on the mobile board.');
        assert.ok(await phone.evaluate(`(() => {
            const board = document.getElementById('gameBoard');
            const cell = board.querySelector('.cell[data-player-id]');
            ui_functional.renderBoardResult(board, {marks: [{kind: 'voted', x: cell.dataset.x, y: cell.dataset.y}]});
            const axe = cell.querySelector('.effect-voted');
            try {
                const flight = axe?.getAnimations().find(animation => animation.animationName === 'vote-axe-rise');
                if (!flight) return false;
                flight.pause();
                flight.currentTime = 410;
                const early = axe.getBoundingClientRect();
                flight.currentTime = 1110;
                const late = axe.getBoundingClientRect();
                return axe.textContent === '🪓' && late.top < early.top &&
                    late.bottom < cell.querySelector('.cell-name').getBoundingClientRect().top &&
                    late.top >= document.getElementById('center_panel').getBoundingClientRect().top;
            } finally {
                axe?.remove();
                cell.classList.remove('is-voted');
            }
        })()`), 'The vote axe rises over the player while remaining inside the mobile board panel.');
        await call('Emulation.setEmulatedMedia', {features: [{name: 'prefers-reduced-motion', value: 'reduce'}]}, phone.sessionId);
        assert.ok(await phone.evaluate(`(() => {
            const root = document.documentElement;
            const original = root.dataset.theme;
            const board = document.getElementById('gameBoard');
            const name = board.querySelector('.cell-name');
            const cell = name.closest('.cell');
            const report = document.querySelector('[data-open-bug-report]');
            const chat = document.querySelector('[data-panel="right_panel"]');
            try {
                return (!report.offsetWidth || report.getBoundingClientRect().left >= chat.getBoundingClientRect().right) &&
                    board.children.length === 64 &&
                    ['frutiger', 'soft', 'terminal', 'retro'].every(theme => {
                        root.dataset.theme = theme;
                        const colors = new Set(Array.from(board.children, tile => getComputedStyle(tile).backgroundColor));
                        return colors.size === 1 && getComputedStyle(board).backgroundImage === 'none' &&
                            getComputedStyle(cell.querySelector('.character-sprite')).animationName === 'none' &&
                            name.getBoundingClientRect().bottom <= cell.getBoundingClientRect().bottom &&
                            name.clientHeight >= name.scrollHeight;
                    });
            } finally { root.dataset.theme = original; }
        })()`), 'All mobile themes have a solid board, legible names, stationary pieces and accessible chat controls.');
        await call('Emulation.setEmulatedMedia', {features: []}, phone.sessionId);
        const old = tabs[3];
        await waitFor(async () => (await all('game_logic.stage_index === 4 && !document.getElementById("extra_time").disabled')).every(Boolean),
            'movement before reload');
        const initialDeadline = await phone.evaluate('game_logic.phaseDeadline');
        await Promise.all(tabs.slice(0, 3).map(tab => tab.evaluate('document.getElementById("extra_time").click()')));
        await waitFor(async () => (await all('game_logic.phaseDeadline')).every(end => end >= initialDeadline + 14000), 'agreed time extension', 6000);
        await sleep(3000);
        const deadline = await phone.evaluate('game_logic.checkpoint.choiceDeadline');
        retiredSamples.push(await old.evaluate('browserMetrics'));
        await call('Target.closeTarget', {targetId: old.targetId});
        const restored = await open(old.context);
        tabs[3] = restored;
        await configure(restored);
        assert.ok(await restored.evaluate('(async()=>{await menu_functional.Login("browser-test");return menu_functional.menuFunctions("connect_game",{room_id:' + roomArg + '})})()'));
        await waitFor(() => restored.evaluate('game_logic.is_game && game_logic.lastGameId === ' + JSON.stringify(firstId)), 'reconnect via peer snapshots', 25000);
        const responses = await restored.evaluate('browserMetrics.snapshots.length');
        assert.ok(responses >= 2, 'Recovery used multiple peers.');
        await waitFor(() => restored.evaluate('game_logic.stage_index === 4 && Boolean(game_logic.phaseDeadline)'), 'recovered movement timer');
        assert.ok(Math.abs(await restored.evaluate('game_logic.phaseDeadline') - deadline) < 1500,
            'A reload preserves the deadline of the players already choosing.');
        await finish(firstId);
        assert.ok((await all('Boolean(browserMetrics.specialActionArea)')).every(Boolean),
            'Every role showed the full area and could still select and confirm an occupied target.');
        assert.ok((await all('browserMetrics.choiceTimer && browserMetrics.waitingTimer')).every(Boolean),
            'The countdown switches to the spinner when the player submits a choice.');
        assert.ok(await phone.evaluate('browserMetrics.actionResultAtVote && browserMetrics.voteDots === 4 && browserMetrics.voteDisplayMs >= 2300'),
            'The mobile board carried action results into voting and held one dot per cast vote.');
        assert.equal(await phone.evaluate('browserMetrics.actionResultAbovePlayer'), true,
            'Action markers appear above their players and leave the name badges clear.');
        assert.equal(await phone.evaluate('browserMetrics.boardStayedInPlace'), true,
            'The same cells and board bounds persist from the opening stage through voting.');
        await waitFor(() => phone.evaluate('Boolean(document.querySelector("#gameOverModal[open]"))'), 'mobile results');
        assert.ok(await phone.evaluate(`(() => {
            const button = document.querySelector('#gameOverModal button').getBoundingClientRect();
            return button.top >= 0 && button.bottom <= innerHeight + 1 && button.right <= innerWidth;
        })()`), 'The return button fits in the mobile results viewport.');
        await verifyLossRecovery(2);
        await waitFor(() => host.evaluate('window.finishResponses.some(response => response.success && !response.closed)'),
            'a single finish report leaves the match open');
        await waitFor(async () => (await all('menu_functional.is_host || Boolean(window.heldFinishReport)')).every(Boolean),
            'guests generated their finish reports');
        await all(`(() => {
            window.holdFinishReport = false;
            if (window.heldFinishReport) main_signaling.finishMatch(...window.heldFinishReport);
        })()`);
        await waitFor(() => host.evaluate('!main_signaling.pendingGameOver'), 'first match acknowledged');
        retiredSamples.push(await host.evaluate('browserMetrics'));
        await call('Target.closeTarget', {targetId: host.targetId});
        tabs.shift();
        const formerHostMenu = await open(host.context);
        await formerHostMenu.evaluate('menu_functional.Login("browser-test")');
        await waitFor(() => formerHostMenu.evaluate('Boolean(menu_functional.auth_token) && !menu_functional.room_settings'),
            'previous host signs in from a new tab and stays in the menu');
        const newHost = tabs[0];
        let promoted = false;
        for (let attempt = 0; !promoted && attempt < 5; attempt++) {
            if (attempt) await sleep(1000);
            promoted = await newHost.evaluate('menu_functional.menuFunctions("be_host")');
        }
        assert.ok(promoted, 'A guest became the new host after the previous host disconnected.');
        await call('Target.closeTarget', {targetId: formerHostMenu.targetId});
        const newcomer = await addClient();
        tabs.push(newcomer);
        assert.ok(await newcomer.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})'));
        await mesh();
        assert.ok(await newHost.evaluate('menu_functional.menuFunctions("update_room",{mafia_count:2})'));
        assert.equal(await newHost.evaluate('menu_functional.menuFunctions("init_game_start")'), false,
            'The lobby rejects two Mafia with four players.');
        const refused = await newHost.evaluate(`(async () => {
            const {room_id, game_id, players} = menu_functional.room_settings;
            const response = new Promise(resolve => main_signaling.socket.once('start_game_response', resolve));
            await main_signaling.socketEmit('start_game', {room_id, previous_game_id: game_id, roster: Object.keys(players).sort().join(',')});
            return response;
        })()`);
        assert.deepEqual(refused, {success: false, error: 'Two Mafia require at least five players.'},
            'The server also rejects two Mafia with four players.');
        const fifth = await addClient();
        tabs.push(fifth);
        assert.ok(await fifth.evaluate('menu_functional.menuFunctions("connect_room",{room_id:' + roomArg + '})'));
        await mesh();
        const secondId = await start(newHost);
        assert.notEqual(secondId, firstId);
        await finish(secondId);
        assert.ok(await fifth.evaluate('browserMetrics.phases.some(phase => phase.stage === 3)'),
            'Five players can play a full rematch with two Mafia.');
        await waitFor(() => newHost.evaluate('!main_signaling.pendingGameOver'), 'rematch acknowledged');
        const newcomerId = await newcomer.evaluate('main_crypto.public_key');
        await newHost.evaluate('main_signaling.socketEmit("player_left",' +
            JSON.stringify({room_id: roomId, player_id: newcomerId}) + ')');
        await waitFor(() => newcomer.evaluate('!menu_functional.room_settings && document.getElementById("mainMenu").offsetWidth'),
            'a server-confirmed dismissal reaches the guest via the host');
    } else if (scenario === 'switch') {
        await waitFor(async () => (await all('Boolean(ui_functional.boardPick)')).every(Boolean), 'all players choosing');
        await host.evaluate('void main_signaling.socket.disconnect()');
        assert.ok(await host.evaluate('game_logic.is_game && [...p2p_connection.peers.keys()].every(id => p2p_connection.checkDataChannel(id))'));
        await all(`(() => {
            p2p_connection.destroy();
            // Advance the quorum timeout while keeping the real choice and error handlers.
            game_logic.phaseDeadline = Date.now() - 56000;
        })()`);
        await waitFor(async () => (await all('!game_logic.matchRun && !menu_functional.room_settings')).every(Boolean), 'network interruption');
        for (const tab of tabs) {
            assert.ok(await tab.evaluate(`(async () => {
                const save = await main_crypto.checkStoredKey('game_checkpoint');
                return save?.game_id === ${JSON.stringify(firstId)} && save.room_id === menu_functional.current_room_id &&
                    !document.getElementById('resume_match').hidden && !game_logic.game_settings && !p2p_connection.peers.size;
            })()`));
        }
        assert.equal(errors.filter(message => message.includes('Match interrupted:') && message.includes('Players could not agree')).length, count);
        errors.splice(0, errors.length, ...errors.filter(message => !message.includes('Players could not agree')));
        await host.evaluate('ui_functional.showScreen("roomLobby", "createRoom")');
        const nextRoom = await host.evaluate('menu_functional.room_settings.room_id');
        assert.notEqual(nextRoom, roomId);
        for (const guest of tabs.slice(1)) {
            assert.ok(await guest.evaluate('menu_functional.menuFunctions("connect_room", {room_id:' + JSON.stringify(nextRoom) + '})'));
        }
        await mesh();
        assert.ok((await all(`(async () => !await main_crypto.checkStoredKey('game_checkpoint') &&
            !await main_crypto.checkStoredKey('in_game') && Boolean(await main_crypto.checkStoredKey('private_key')))()`)).every(Boolean));
        assert.ok(await host.evaluate('menu_functional.menuFunctions("update_room", {mafia_count:1, round_limit:1, choice_time:15})'));
        const nextMatch = await start(host);
        assert.notEqual(nextMatch, firstId);
        await finish(nextMatch);
    } else {
        if (scenario === 'handoff') {
            await waitFor(() => host.evaluate('game_logic.stage_index === 5 && game_logic.message_index === 0'), 'action before host loss');
            retiredSamples.push(await host.evaluate('browserMetrics'));
            await call('Target.closeTarget', {targetId: host.targetId});
            tabs.shift();
            const successor = tabs[0];
            await waitFor(() => successor.evaluate('browserMetrics.phases.some(p => p.stage === 5 && p.players === 3)'),
                'action retried without a host', 95000);
            assert.ok(await successor.evaluate('menu_functional.menuFunctions("be_host")'));
            const key = await successor.evaluate('main_crypto.public_key');
            await waitFor(async () => (await all('menu_functional.room_settings.host')).every(id => id === key), 'host change during match');
            await waitFor(async () => (await all('main_signaling.socket.connected === menu_functional.is_host')).every(Boolean),
                'guests close temporary signaling after host transfer');
        }
        if (scenario === 'drop') {
            const disconnected = JSON.stringify(await tabs[3].evaluate('main_crypto.public_key'));
            await waitFor(async () => (await all('browserMetrics.phases.some(p => p.stage === 5 && p.players === 3)')).slice(0, 3)
                .every(Boolean), 'action retried by the remaining players', 95000);
            const removed = await Promise.all(tabs.slice(0, 3).map(tab => tab.evaluate(
                `game_logic.out_players.some(player => player.id === ${disconnected} && player.reason === 'Left the match') &&
                !document.querySelector('#players_list').querySelector('[data-player-id="' + ${disconnected} + '"]')`)));
            assert.ok(removed.every(Boolean), 'Technically eliminated players remain in match history and disappear from the player panel.');
            retiredSamples.push(await tabs[3].evaluate('browserMetrics'));
            await call('Target.closeTarget', {targetId: tabs[3].targetId});
            tabs.pop();
        }
        await finish(firstId);
        if (scenario === 'loss') await verifyLossRecovery(Math.floor(count / 2));
    }
    if (scenario === 'telegram') {
        const stats = openPlayerStats(statsFile, {readOnly: true});
        try {
            assert.deepEqual(stats.report().totals, {telegram: 3, browser: 3},
                'Authenticated Telegram accounts and browser profiles are counted separately across reconnects.');
        } finally {
            stats.close();
        }
        assert.equal((await fetch(new URL('/data/player-stats.sqlite', url))).status, 404);
    }
    if (scenario === 'lobby-signaling' && !remote) {
        await waitFor(() => host.evaluate('!main_signaling.pendingGameOver'), 'the server closes the completed match');
        const guest = tabs[1];
        await guest.evaluate('void main_signaling.connectPlayer(false)');
        await waitFor(() => guest.evaluate('main_signaling.socket.connected && Boolean(menu_functional.auth_token)'),
            'guest listens for the lobby membership event');
        await host.evaluate('void main_signaling.socket.disconnect()');
        await waitFor(() => guest.evaluate('menu_functional.room_settings?.host === null'), 'the server expires the host lease', 20000);
        const removal = serverRtcLog.findLast(line => line.endsWith('host removed host_signaling_timeout'));
        const [, removedAt, eventId] = removal.split(' ');
        const socketLost = serverRtcLog.find(line => line.includes(eventId + ' host socket lost '));
        assert.ok(Date.parse(removedAt) - Date.parse(socketLost.split(' ')[1]) >= 15000, 'the original 15 second lease is preserved');
        const id = await guest.evaluate('bugReports.submit("Host membership timeline test")');
        const saved = fs.readFileSync(reportFile, 'utf8').trim().split('\n').map(JSON.parse);
        assert.ok(saved.find(report => report.id === id).rtcLog.some(line => line.includes('host signaling deadline event=' + eventId)),
            'the server departure is traceable to the exact client peer closure');
    }
    assert.equal(errors.length, 0, errors.join('\n'));
    reportMetrics([...retiredSamples, ...await all('browserMetrics')], true);

    // Leave external test rooms through the normal application path.
    await Promise.allSettled(tabs.map(tab => tab.evaluate('menu_functional.leaveRoom()')));
}

function reportMetrics(samples, completed) {
    const traffic = {};
    for (const {traffic: sample} of samples) {
        for (const [type, value] of Object.entries(sample)) {
            const total = traffic[type] ??= {sent: 0, bytes: 0, failed: 0, peakQueue: 0};
            for (const key of ['sent', 'bytes', 'failed']) total[key] += value[key];
            total.peakQueue = Math.max(total.peakQueue, value.peakQueue);
        }
    }
    const phases = samples.flatMap(sample => sample.phases).filter(phase => phase.ms != null);
    const phaseMaxMs = Object.fromEntries([...new Set(phases.map(({stage, step}) => stage + ':' + step))].map(key =>
        [key, Math.round(Math.max(...phases.filter(({stage, step}) => stage + ':' + step === key).map(phase => phase.ms)))]));
    const phaseWorkMaxMs = {};
    for (const phase of phases) {
        const work = phaseWorkMaxMs[phase.stage + ':' + phase.step] ??= {};
        for (const key of ['proofCreateMs', 'proofVerifyMaxMs', 'sendQueueMaxMs', 'packetQuorumMaxMs', 'quorumMs']) {
            if (phase[key] != null) work[key] = Math.max(work[key] ?? 0, Math.round(phase[key]));
        }
    }
    console.log(JSON.stringify({scenario, players: count, completed, https: url.protocol === 'https:', relayOnly,
        expectedRelayProtocol: peerRelayProtocols.length ? peerRelayProtocols : expectedRelayProtocol, hostRelayRecovery,
        ...(turnStage ? {turnStage, turnTlsOnly} : {}), traffic, phaseMaxMs, phaseWorkMaxMs}, null, 2));
}

function inBrowser({scenario, relayOnly, turnStage, turnTlsOnly, relayProtocol}) {
    window.spriteFrameBounds = (image, rect) => {
        const canvas = Object.assign(document.createElement('canvas'), {width: 128, height: 128});
        const context = canvas.getContext('2d');
        context.drawImage(image, 0, 0, 128, 128, 0, 0, 128, 128);
        const pixels = context.getImageData(0, 0, 128, 128).data;
        let left = 128, top = 128, right = 0, bottom = 0;
        for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
            if (pixels[(y * 128 + x) * 4 + 3] < 128) continue;
            left = Math.min(left, x);
            right = Math.max(right, x + 1);
            top = Math.min(top, y);
            bottom = y + 1;
        }
        return {
            left: rect.left + rect.width * left / 128, right: rect.left + rect.width * right / 128,
            top: rect.top + rect.height * top / 128, bottom: rect.top + rect.height * bottom / 128
        };
    };
    window.browserMetrics = {traffic: {}, snapshots: [], phases: [], finalVotes: []};
    let phase;
    if (scenario === 'recovery') {
        window.holdFinishReport = true;
        window.finishResponses = [];
        const finish = main_signaling.finishMatch.bind(main_signaling);
        main_signaling.finishMatch = (...args) => {
            if (args.length && window.holdFinishReport && !menu_functional.is_host) window.heldFinishReport = args;
            else finish(...args);
        };
        main_signaling.socket.on('game_over_response', response => window.finishResponses.push(response));
    }
    if (relayOnly) {
        browserMetrics.icePolicies = [];
        browserMetrics.iceAttempts = Object.create(null);
        const createPeer = p2p_connection.createPeerConnection.bind(p2p_connection);
        p2p_connection.createPeerConnection = (peerId, initiator, socket, replace, turn) => {
            if (!p2p_connection.peers.has(peerId) && initiator) {
                (browserMetrics.iceAttempts[peerId] ??= []).push(turn?.stage ?? 'direct');
            }
            if (turn?.stage === 'primary' && turnStage === 'fallback') {
                turn = {...turn, servers: [{urls: ['turn:127.0.0.1:1?transport=udp'], username: 'test', credential: 'test'}]};
            }
            if (turn?.stage === 'primary' && turnTlsOnly) {
                turn = {...turn, servers: turn.servers.map(server => ({...server, urls: server.urls.filter(url => url.startsWith('turns:'))}))};
            }
            if (turn && relayProtocol) {
                const matches = url => relayProtocol === 'tls' ? url.startsWith('turns:')
                    : url.startsWith('turn:') && url.endsWith('transport=' + relayProtocol);
                const servers = turn.servers.map(server => ({...server, urls: server.urls.filter(matches)}))
                    .filter(server => server.urls.length);
                turn = {...turn, servers};
            }
            return createPeer(peerId, initiator, socket, replace, turn);
        };
        window.RTCPeerConnection = class extends window.RTCPeerConnection {
            constructor(options) {
                super(options);
                if (!browserMetrics.icePolicies.includes(options.iceTransportPolicy)) {
                    browserMetrics.icePolicies.push(options.iceTransportPolicy);
                }
                this.directAttempt = options.iceTransportPolicy !== 'relay';
            }
            set onicecandidate(handler) {
                super.onicecandidate = event => { if (!this.directAttempt) handler(event); };
            }
            get localDescription() {
                const description = super.localDescription;
                if (!description || !this.directAttempt) return description;
                const sdp = description.sdp.split('\r\n').filter(line => !line.startsWith('a=candidate:')).join('\r\n');
                return new RTCSessionDescription({type: description.type, sdp});
            }
        };
    }

    const send = p2p_connection.sendToPeer.bind(p2p_connection);
    p2p_connection.sendToPeer = async (id, message, encoded) => {
        const json = typeof message === 'string' ? message : JSON.stringify(message);
        const packet = typeof message === 'string' ? JSON.parse(json) : message;
        const kind = ['game_message', 'consensus_message'].includes(packet.type) ||
            ['phase_vote', 'phase_vote_request', 'phase_vote_replay', 'game_packet_request', 'game_packets'].includes(packet.message_name)
            ? packet.message_name : 'other';
        const stat = browserMetrics.traffic[kind] ??= {sent: 0, bytes: 0, failed: 0, peakQueue: 0};
        if (window.dropMafiaProof && packet.type === 'game_message' && packet.message_name === 'connect_pk') {
            const dropped = window.mafiaProofPeers ??= new Set();
            if (!dropped.has(id)) {
                dropped.add(id);
                browserMetrics.droppedMafiaProof = dropped.size;
                stat.failed++;
                return false;
            }
        }
        if (id === window.dropOriginalTo && packet.type === 'game_message' &&
            packet.message_name === 'shuffle_and_reencryption' && packet.identificators.stage === 0 && !window.droppedOriginal) {
            window.droppedOriginal = true;
            stat.failed++;
            return false;
        }
        if (id === window.dropFinalVoteTo && packet.message_name === 'phase_vote' &&
            packet.data.stage === 2 && packet.data.step === 1 && !window.droppedFinalVote) {
            window.droppedFinalVote = true;
            stat.failed++;
            return false;
        }
        const work = phase;
        const started = performance.now();
        const delivery = send(id, message, encoded);
        stat.peakQueue = Math.max(stat.peakQueue, p2p_connection.peers.get(id)?.queuedBytes ?? 0);
        const sent = await delivery;
        if (work && kind !== 'other') work.sendQueueMaxMs = Math.max(work.sendQueueMaxMs ?? 0, performance.now() - started);
        if (sent) {
            stat.sent++;
            stat.bytes += (encoded ?? p2p_connection.encoder.encode(json)).length;
            return true;
        }
        stat.failed++;
        return false;
    };

    const originalRoomMessage = menu_functional.roomMessage.bind(menu_functional);
    menu_functional.roomMessage = async (sender, name, data, packet) => {
        if (name === 'state_snapshot' && !browserMetrics.snapshots.includes(sender)) browserMetrics.snapshots.push(sender);
        if (name === 'game_packets' && data.packets.some(original => original.message_name === 'shuffle_and_reencryption' &&
            original.identificators.stage === 0)) browserMetrics.originalRecovered = true;
        if (name === 'phase_vote' && data.stage === 2 && data.step === 1 && browserMetrics.finalVotes.length < 32) {
            browserMetrics.finalVotes.push({sender: sender.slice(0, 8), roster: data.roster.split(',').length,
                failed: data.failed.length, hashes: data.hashes.filter(Boolean).length});
        }
        const result = await originalRoomMessage(sender, name, data, packet);
        if (name === 'room_roster' && Object.keys(data.players).length === 2) browserMetrics.receivedOldRoster = true;
        return result;
    };

    for (const [method, key] of [['voteDecision', 'proofCreateMs'], ['voteSum', 'proofVerifyMaxMs']]) {
        const original = game_functional[method].bind(game_functional);
        game_functional[method] = async (...args) => {
            const work = phase;
            const started = performance.now();
            try { return await original(...args); }
            finally { if (work) work[key] = Math.max(work[key] ?? 0, performance.now() - started); }
        };
    }
    const vote = main_consensus.phaseVote.bind(main_consensus);
    main_consensus.phaseVote = (sender, data, respond, proof) => {
        if (phase && proof && !respond && sender === main_crypto.public_key && phase.stage === data.stage && phase.step === data.step) {
            phase.ballotAt = performance.now();
            phase.ballotKey = [data.game_id, data.round, data.stage, data.step, data.roster].join(':');
        }
        return vote(sender, data, respond, proof);
    };
    const decide = main_consensus.phaseDecision.bind(main_consensus);
    main_consensus.phaseDecision = (votes, players) => {
        const result = decide(votes, players);
        if (result && phase?.ballotAt && phase.quorumMs == null && votes === main_consensus.phaseVotes.get(phase.ballotKey)) {
            phase.quorumMs = performance.now() - phase.ballotAt;
        }
        return result;
    };
    const waitConsensus = main_consensus.waitConsensusDecision.bind(main_consensus);
    main_consensus.waitConsensusDecision = async (...args) => {
        const work = phase;
        const started = performance.now();
        try { return await waitConsensus(...args); }
        finally { if (work) work.packetQuorumMaxMs = Math.max(work.packetQuorumMaxMs ?? 0, performance.now() - started); }
    };
    const control = game_logic.phaseController.bind(game_logic);
    game_logic.phaseController = async (action, data) => {
        if (action === 'pool_open' || action === 'queue_open') {
            phase = {stage: game_logic.stage_index, step: game_logic.message_index, players: data.players.length, start: performance.now()};
            browserMetrics.phases.push(phase);
        } else if (phase && (action === 'pool_close' || action === 'queue_close')) {
            phase.ms = performance.now() - phase.start;
            phase = null;
        }
        return control(action, data);
    };

    const gameMessage = p2p_connection.gameMessage.bind(p2p_connection);
    p2p_connection.gameMessage = (name, data) => window.withholdActionShare && game_logic.stage_index === 5 && name === 'decryption_shares'
        ? Promise.resolve(false) : gameMessage(name, data);

    const updateBoard = ui_functional.updateGameBoard.bind(ui_functional);
    if (scenario === 'recovery') {
        ui_functional.updateGameBoard = async data => {
            const started = performance.now();
            const update = updateBoard(data);
            if (data?.votes) browserMetrics.voteDots = document.querySelectorAll('#gameBoard .cell-votes > span').length;
            await update;
            if (data?.votes) browserMetrics.voteDisplayMs = performance.now() - started;
        };
    }

    // Use predictable choices while leaving the real protocol, proofs and timers in use.
    const pick = ui_functional.votePick.bind(ui_functional);
    ui_functional.votePick = async (coordinates, stage, area) => {
        if (scenario === 'switch' && stage === 'move') {
            browserMetrics.interruptedMatch ??= game_logic.lastGameId;
            if (game_logic.lastGameId === browserMetrics.interruptedMatch) return pick(coordinates, stage, area);
        }
        if (scenario === 'recovery' && stage === 'move') await new Promise(resolve => setTimeout(resolve, 8500));
        if (scenario === 'handoff' && stage === 'action') await new Promise(resolve => setTimeout(resolve, 4000));
        if (stage === 'action' && coordinates.length) {
            const index = Object.keys(game_logic.game_settings.players).sort().indexOf(main_crypto.public_key);
            const [x, y] = coordinates[index % coordinates.length];
            if (scenario === 'recovery') {
                const pending = pick(coordinates, stage, area);
                browserMetrics.choiceTimer = !document.getElementById('game_timer').classList.contains('is-waiting') &&
                    Boolean(document.getElementById('game_timer').textContent.trim());
                const empty = document.querySelector('#gameBoard .hl-action-area:not([data-player-id])');
                const target = document.querySelector(`#gameBoard .hl-action[data-x="${x}"][data-y="${y}"]`);
                const nonTarget = empty && !empty.hasAttribute('aria-pressed');
                const status = document.getElementById('game_buttons_status');
                const expectedHint = {
                    Doctor: 'Choose a player to protect from the Mafia or vote to arrest.',
                    Mafia: 'Choose a player to attack or vote to arrest.',
                    Civilian: 'Choose a player to vote to arrest.'
                }[game_logic.my_role_text];
                const roleHint = status.textContent === t(expectedHint);
                const root = document.documentElement;
                const activeTheme = root.dataset.theme;
                const clearRange = nonTarget && target && ['frutiger', 'soft', 'terminal', 'retro'].every(theme => {
                    root.dataset.theme = theme;
                    const pieceLayer = Number(getComputedStyle(target.querySelector('.cell-content')).zIndex);
                    return getComputedStyle(empty, '::before').borderTopStyle === 'dashed' &&
                        pieceLayer > Number(getComputedStyle(target, '::before').zIndex) &&
                        getComputedStyle(target, '::before').borderTopWidth === '2px';
                });
                root.dataset.theme = activeTheme;
                ui_functional.renderGameBoard();
                const restoredTarget = document.querySelector(`#gameBoard .hl-action[data-x="${x}"][data-y="${y}"]`);
                restoredTarget?.click();
                ui_functional.renderGameBoard();
                const selected = document.querySelector('#gameBoard .cell[aria-pressed="true"]');
                const confirmHint = selected && status.textContent.includes(selected.dataset.label) &&
                    status.textContent.includes(t({Mafia: 'Attack', Doctor: 'Protect'}[game_logic.my_role_text] || 'Vote to arrest'));
                if (selected) document.querySelector('#suspicion_choice button').click();
                else ui_functional.pickResolve(null);
                const choice = await pending;
                browserMetrics.waitingTimer = document.getElementById('game_timer').classList.contains('is-waiting');
                browserMetrics.specialActionArea = Boolean(roleHint && confirmHint && clearRange && choice?.sa === '100' && choice.x === x && choice.y === y &&
                    !document.querySelector('#gameBoard .hl-action-area'));
                return choice;
            }
            return {x, y, sa: '100'};
        }
        if (scenario === 'recovery' && stage === 'vote') {
            const statuses = [...document.querySelectorAll('#gameBoard .cell-status')];
            browserMetrics.actionResultAtVote = statuses.length > 0;
            browserMetrics.actionResultAbovePlayer = statuses.length > 0 && statuses.every(status => {
                const cell = status.closest('.cell');
                const name = cell.querySelector('.cell-name');
                return !name || status.getBoundingClientRect().bottom < cell.getBoundingClientRect().top;
            });
            if (window.testBoardLayout) {
                const board = document.getElementById('gameBoard');
                browserMetrics.boardStayedInPlace = JSON.stringify(board.getBoundingClientRect()) === window.testBoardLayout.bounds &&
                    window.testBoardLayout.cells.every((cell, i) => cell === board.children[i]);
            }
            const index = Object.keys(game_logic.game_settings.players).sort().indexOf(main_crypto.public_key);
            const [x, y] = coordinates[index % 2];
            return {x, y};
        }
        return null;
    };
    game_functional.dzActivation = () => [];
    return true;
}

run().catch(async error => {
    console.error(error.stack, ...errors.slice(0, 10));
    const samples = await Promise.allSettled(tabs.map(tab =>
        Promise.race([tab.evaluate('browserMetrics'), sleep(3000)])));
    reportMetrics([...retiredSamples, ...samples.filter(sample => sample.status === 'fulfilled' && sample.value)
        .map(sample => sample.value)], false);
    for (const tab of tabs.slice(0, 4)) {
        try {
            console.error(await Promise.race([tab.evaluate('({stage:game_logic.stage_index,step:game_logic.message_index,' +
                'game:game_logic.is_game,reason:game_logic.game_end_reason,roomStatus:menu_functional.room_settings?.status,' +
                'channels:[...p2p_connection.peers.values()].filter(peer=>peer.dataChannel?.readyState==="open").length,' +
                'snapshots:browserMetrics.snapshots.length,finalVotes:browserMetrics.finalVotes,' +
                'phaseTraffic:browserMetrics.traffic.phase_vote,requests:browserMetrics.traffic.phase_vote_request})'), sleep(500)]));
        } catch {}
    }
    process.exitCode = 1;
}).finally(async () => {
    if (cdp?.readyState === WebSocket.OPEN) {
        cdp.send(JSON.stringify({id: 0, method: 'Browser.close'}));
    }
    proxy?.close();
    app?.kill();
    if (chrome?.pid) {
        const exited = chrome.exitCode !== null ? Promise.resolve() : new Promise(resolve => chrome.once('exit', resolve));
        await Promise.race([exited, sleep(3000)]);
        if (chrome.exitCode === null) chrome.kill();
        await Promise.race([exited, sleep(2000)]);
    }
    cdp?.close();
    const resolved = fs.realpathSync(profile);
    assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('mafia-browser-'));
    await fs.promises.rm(resolved, {recursive: true, force: true, maxRetries: 10, retryDelay: 250});
});
