const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const state = vm.createContext({document: {addEventListener() {}}, console});
for (const filename of ['locale.js', 'avatars.js', 'game-rules.js', 'main.js', 'consensus.js', 'ui.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public', filename), 'utf8'), state, {filename});
}
const game = vm.runInContext('new GameFunctional()', state);
const plain = value => JSON.parse(JSON.stringify(value));

test('avatar IDs stay stable and older or invalid avatars resolve to supported sprites', () => {
    const avatars = vm.runInContext('characterSprites', state);
    assert.equal(avatars.id('chibi_witch'), 'chibi_witch');
    assert.equal(avatars.id('🐸'), 'wisp');
    for (const [old, replacement] of [['pilot', 'mafioso'], ['spartan', 'doctor'], ['dead', 'death'], ['lizard', 'wisp']]) {
        assert.equal(avatars.id(old), replacement);
        assert.ok(!Object.hasOwn(avatars.characters, old));
    }
    assert.equal(avatars.id('constructor'), 'knight');
    assert.equal(avatars.id({}), 'knight');
    assert.equal(avatars.id('ca'), 'crystal_alien');
    assert.equal(avatars.id('pk'), 'phoenix_knight');
    assert.equal(avatars.id('vw'), 'knight');
    assert.equal(avatars.id('void_walker'), 'knight');
    assert.equal(avatars.id('little_devil'), 'little_devil');
    assert.equal(avatars.id('devil'), 'cyborg');
    assert.equal(avatars.id('👿'), 'cyborg');
    assert.equal(avatars.id('tiger'), 'knight');
    assert.equal(avatars.id('lumberjack'), 'knight');
    assert.equal(avatars.id('🤠'), 'knight');
    assert.match(avatars.markup('mafia_knight', true), /data-character="mafia_knight" data-idle/);
    assert.match(avatars.markup('black_mafia_knight', true), /data-character="black_mafia_knight" data-idle[^<]+mafia_knight_idle\.png/);
    assert.equal(avatars.characters.black_mafia_knight[2], avatars.characters.mafia_knight[2]);
    assert.match(avatars.markup('panther', true), /black_cat_idle\.png/);
    const singleRow = [
        'amber_robot', 'black_cat', 'burgundy_dragon', 'cyborg', 'death', 'doctor', 'field_soldier', 'king_penguin',
        'little_devil', 'mafioso', 'monkey', 'purple_witch', 'rose_princess', 'sheet_ghost', 'shiba_inu', 'wisp', 'wolf'
    ];
    for (const id of Object.keys(avatars.characters)) {
        const sheet = avatars.sheetFor(id);
        const art = motion => fs.readFileSync(path.join(__dirname, `../public/assets/${sheet}_${motion}.png`));
        const idle = art('idle');
        const walk = art('walk');
        assert.equal(idle.readUInt32BE(16), 512, id);
        assert.equal(idle.readUInt32BE(20), singleRow.includes(sheet) ? 128 : 1024, id);
        assert.equal(walk.readUInt32BE(16), sheet === 'knight' ? 1536 : 768, id);
        assert.equal(walk.readUInt32BE(20), 1024, id);
    }
    assert.match(avatars.markup('"><img onerror="alert(1)'), /data-character="knight"/);
});

test('walk sprites use the atlas row, frame count and facing for each heading', () => {
    const avatars = vm.runInContext('characterSprites', state);
    for (const [id, x, y, expectedRow, columns, frames, facing] of [
        ['alien', 1, 0, 0, 6, 6, '1'], ['ninja', -1, -1, 5, 6, 6, '-1'], ['death', -1, -1, 3, 6, 6, '1'],
        ['robot', 1, 1, 7, 6, 6, '1'], ['knight', -1, 0, 4, 12, 12, '1'], ['knight', 0, 1, 6, 12, 6, '1'],
        ['panther', -1, 1, 5, 6, 6, '1'], ['husky', 0, 1, 6, 6, 6, '1'], ['mafia_knight', 1, 1, 7, 6, 6, '1'],
        ['penguin', -1, -1, 3, 6, 6, '1'], ['shiba_inu', 0, 1, 6, 6, 6, '1']
    ]) {
        const style = new Map();
        const sprite = {dataset: {character: id}, style: {setProperty: (name, value) => style.set(name, value)}};
        const sheet = avatars.sheetFor(id);
        avatars.walkPreloads.set(sheet, {complete: true, naturalWidth: columns * 128});
        avatars.walk(sprite, x, y);
        assert.equal(style.get('--walk-row'), `${expectedRow * 100 / 7}%`);
        assert.equal(style.get('--walk-sheet'), `url(assets/${sheet}_walk.png)`);
        assert.equal(style.get('--walk-size'), `${columns * 100}%`);
        assert.equal(style.get('--walk-frames'), frames);
        assert.equal(style.get('--walk-facing'), facing);
        assert.equal(sprite.dataset.motion, 'walk');
    }
    const variantStyles = new Map();
    const variant = {dataset: {character: 'black_mafia_knight'}, style: {setProperty: (name, value) => variantStyles.set(name, value)}};
    avatars.walk(variant, -1, -1);
    assert.equal(variantStyles.get('--walk-sheet'), 'url(assets/mafia_knight_walk.png)');
    assert.equal(variantStyles.get('--walk-row'), `${3 * 100 / 7}%`);
    assert.equal(variant.dataset.motion, 'walk');
    avatars.walkPreloads.clear();
});

test('the board reacts only once to a verified decision in a player choice phase', async () => {
    const stage = vm.runInContext('GAME_STAGE', state);
    const oldUI = state.ui_functional;
    const reactions = [];
    state.ui_functional = {playBoardDecision: sender => reactions.push(sender)};
    try {
        for (const [index, step, message, valid, react] of [
            [stage.MOVEMENT, 0, 'commit', true, true],
            [stage.MOVEMENT, 1, 'reveal', true, false],
            [stage.ACTION, 0, 'vote_decision', true, true],
            [stage.VOTE, 0, 'vote_decision', true, true],
            [stage.VOTE, 0, 'vote_decision', false, false],
            [stage.SURVIVORS, 0, 'vote_decision', true, false]
        ]) {
            const sender = 'player';
            const data = {};
            const resolved = [];
            const rejected = [];
            const stages = {[index]: {messages: {[step]: {name: message}}}};
            const match = Object.assign(vm.runInContext('new GameLogic()', state), {
                is_game: true, current_round: 1, stage_index: index, message_index: step, stages,
                game_settings: {players: {[sender]: {}}}, processing: new Set(),
                poolResolve: {[sender]: value => resolved.push(value)},
                poolReject: {[sender]: error => rejected.push(error)},
                verifyPoolInput: async () => {
                    if (!valid) throw new Error('Invalid input');
                    return data;
                }
            });
            reactions.length = 0;
            await match.gameMessage(sender, message, data);
            await match.gameMessage(sender, message, data);
            assert.equal(resolved.length, Number(valid));
            assert.equal(rejected.length, Number(!valid));
            assert.deepEqual(reactions, react ? [sender] : []);
        }
    } finally {
        state.ui_functional = oldUI;
    }
});

test('interface locale prefers saved language, then Telegram, then the browser', () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/locale.js'), 'utf8') + '\nsetupLocale(); t("Ready")';
    for (const {saved, telegram, browser, label} of [
        {saved: 'en', telegram: 'ru-RU', browser: ['ru'], label: 'Ready'},
        {telegram: 'ru-RU', browser: ['en-US'], label: 'Готов'},
        {saved: 'auto', browser: ['ru-RU'], label: 'Готов'},
        {telegram: 'fr', browser: ['de', 'ru-KZ'], label: 'Готов'},
        {browser: ['de'], label: 'Ready'}
    ]) {
        const selector = {addEventListener() {}};
        const document = {documentElement: {}, querySelectorAll: query => query === '[data-language-select]' ? [selector] : []};
        assert.equal(vm.runInNewContext(source, {
            document, navigator: {languages: browser},
            localStorage: {getItem: () => saved},
            window: {Telegram: {WebApp: {initDataUnsafe: {user: {language_code: telegram}}}}}
        }), label);
        assert.equal(selector.value, label === 'Готов' ? 'ru' : 'en');
    }
});

test('the knight is type 3 and the removed type has no moves', () => {
    const targets = [[1, 2], [1, 4], [2, 1], [2, 5], [4, 1], [4, 5], [5, 2], [5, 4]];
    for (const range of [1, 2, 3, 8]) {
        assert.deepEqual(plain(game.buildRange({x: 3, y: 3}, range, 3)), targets);
    }
    assert.deepEqual(plain(game.buildRange({x: 0, y: 0}, 8, 3)), [[1, 2], [2, 1]]);
    assert.deepEqual(plain(game.buildRange({x: 3, y: 3}, 2, 7)), []);
});

test('the first unprotected target in board order dies and every surviving candidate at the threshold is arrested', () => {
    const sums = {protected: 110200, first: 10200, second: 10200, threshold: 200, below: 100};
    const vector = Array(64).fill(null);
    Object.assign(vector, {0: 'protected', 3: 'first', 12: 'second', 61: 'threshold', 63: 'below'});
    assert.deepEqual(plain(game.actionActivation(sums, vector, 2).results), {
        mafia_kill: {x: 0, y: 3},
        saved: [{x: 0, y: 0}],
        arrested: [{x: 0, y: 0}, {x: 1, y: 4}, {x: 7, y: 5}]
    });
    assert.deepEqual(plain(game.actionActivation(sums, vector, 0).results.arrested), []);
});

test('arrest blocks every affected player and a movement conflict follows coordinate priority', () => {
    const board = Array.from({length: 8}, () => Array(8).fill(null));
    board[0][0] = 'a';
    board[0][2] = 'b';
    board[1][0] = 'c';
    const choices = {a: {x: 0, y: 1}, b: {x: 0, y: 1}, c: {x: 1, y: 1}};
    const ranges = {a: [[0, 1]], b: [[0, 1]], c: [[1, 1]]};
    assert.equal(game.applyMoves(board, choices, ranges)[0][1], 'a');
    const moved = game.applyMoves(board, choices, ranges, ['a', 'c']);
    assert.equal(moved[0][0], 'a');
    assert.equal(moved[1][0], 'c');
    assert.equal(moved[0][1], 'b');
});

test('equal top vote counts leave the players in the match', () => {
    const {results} = game.votingResults({one: 101, zero: 3}, ['one', 'zero', 'one']);
    assert.equal(results.vote_tie, true);
    assert.equal(results.vote_out, null);
});

test('the tally lookup matches scalar multiplication for every possible sum in a full room', () => {
    const {Point} = require('@noble/secp256k1');
    const source = fs.readFileSync(path.join(__dirname, '../public/game-rules.js'), 'utf8');
    const rules = vm.runInNewContext(source + '\nnew GameFunctional()', {main_crypto: {secp: {Point}}});
    const lookup = rules.calculatePossibleSum(14, 2, 2);
    assert.equal(Object.keys(lookup).length, 824);
    for (const [point, sum] of Object.entries(lookup)) {
        assert.equal(point, Point.BASE.multiply(BigInt(sum)).toHex(true));
    }
    assert.equal(rules.calculatePossibleSum(14, 2, 2), lookup);
    assert.deepEqual(Object.values(rules.calculatePossibleSum(1, 1, 0)).sort((a, b) => a - b), [1, 100, 10000]);
});

test('movement keeps swaps, blocks chains ending at a stationary player and breaks ties by column then row', () => {
    const board = Array.from({length: 8}, () => Array(8).fill(null));
    board[0][1] = 'a';
    board[1][0] = 'b';
    board[2][1] = 'c';
    const move = targets => game.applyMoves(board, targets, Object.fromEntries(
        Object.entries(targets).map(([id, {x, y}]) => [id, [[x, y]]])
    ));
    const swap = move({a: {x: 1, y: 0}, b: {x: 0, y: 1}});
    assert.equal(swap[0][1], 'b');
    assert.equal(swap[1][0], 'a');
    const blocked = move({a: {x: 1, y: 0}, b: {x: 2, y: 1}});
    assert.equal(blocked.moves.length, 0);
    const center = {x: 1, y: 1};
    assert.equal(move({c: center, a: center, b: center})[1][1], 'b');
    assert.equal(move({c: center, a: center})[1][1], 'a');
});

test('a guest shows ready only after the host confirms this request for this roster', async () => {
    const room = {room_id: 'room', host: 'host', players: {self: {}, host: {}, other: {}}};
    let request, queued;
    const firstSend = new Promise(resolve => { queued = resolve; });
    const context = vm.createContext({
        document: {addEventListener() {}}, window: {}, crypto, performance, setTimeout, clearTimeout, console,
        main_crypto: {public_key: 'self'}, ui_functional: {updatePlayersPanel() {}, showToast() {}},
        p2p_connection: {
            checkDataChannel: () => true,
            peers: new Map(),
            roomMessage: async (_name, data) => { request = data; queued(); return true; }
        }
    });
    const menu = vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/main.js'), 'utf8') +
        '\nnew MenuFunctional()', context);
    Object.assign(menu, {is_lobby: true, room_settings: room, waitForRoomLinks: async () => true});
    const pending = menu.setReady(true);
    await firstSend;
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(!menu.game_ready.self, 'Local RTCDataChannel.send succeeded, but the host has not confirmed.');
    await menu.roomMessage('other', 'game_ready', {...request, player_id: 'other'});
    assert.ok(!menu.game_ready.other, 'A guest cannot bypass the host.');
    await menu.roomMessage('host', 'game_ready', {...request, request_id: 'older'});
    assert.ok(!menu.game_ready.self);
    await menu.roomMessage('host', 'game_ready', {...request, roster: 'host,self'});
    assert.ok(!menu.game_ready.self);
    await menu.roomMessage('host', 'game_ready', request);
    assert.ok(await pending);
    assert.equal(menu.game_ready.self, true);
    const late = request;
    await menu.setReady(false);
    await menu.roomMessage('host', 'game_ready', late);
    assert.ok(!menu.game_ready.self, 'An old confirmation cannot undo cancellation.');
});

test('only an exhausted recovery deadline offers a report, even after a clock correction', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    let wall = 100000;
    let elapsed = 1000;
    const reports = [];
    const room = {players: {peer: {}}, host: 'peer'};
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        performance: {now: () => elapsed}, Date: {now: () => wall}, setTimeout: () => 1,
        menu_functional: {room_settings: room, invalidateReady() {}}, ui_functional: {updateButtons() {}},
        game_logic: {is_game: false}, main_signaling: {disconnectGuest() {}},
        bugReports: {connectionFailed: reason => reports.push(reason)}
    });
    const entry = {hasOpened: true, lossRecorded: true, pc: {connectionState: 'failed'}};
    Object.assign(rtc, {peers: new Map([['peer', entry]]), reconnectAttempts: new Map(), recoveryDeadlines: new Map(),
        lobbyLinkTimeout: 20000, requestPeerRecovery: async () => true});
    let closes = 0;
    rtc.closePeer = () => {closes++;};
    await rtc.attemptReconnect('peer', 'failed');
    wall += 120000;
    entry.retryTimer = null;
    await rtc.attemptReconnect('peer', 'failed');
    assert.equal(closes, 0);
    assert.deepEqual(reports, []);
    elapsed += 20000;
    entry.retryTimer = null;
    await rtc.attemptReconnect('peer', 'failed');
    assert.equal(closes, 1);
    assert.deepEqual(reports, ['recovery deadline: failed']);
});

test('ICE loss starts recovery before the browser updates the peer connection state', () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)');
    const pc = {connectionState: 'connected', iceConnectionState: 'connected'};
    rtc.peers = new Map([['peer', {pc, dataChannel: {readyState: 'open'}}]]);
    rtc.sampleRoute = async () => {};
    const recoveries = [];
    rtc.attemptReconnect = async (id, state) => {recoveries.push([id, state]);};
    rtc.setupConnectionMonitor('peer', pc);
    pc.iceConnectionState = 'disconnected';
    pc.oniceconnectionstatechange();
    assert.equal(rtc.checkDataChannel('peer'), false);
    pc.connectionState = 'disconnected';
    pc.onconnectionstatechange();
    assert.deepEqual(recoveries, [['peer', 'disconnected']]);
});

test('readiness retries a silent open channel and recovers it after two unanswered probes', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {performance});
    const channel = {readyState: 'open', close() { this.readyState = 'closing'; }};
    const entry = {pc: {connectionState: 'connected'}, dataChannel: channel, remoteSupportsProbe: true};
    rtc.peers = new Map([['peer', entry]]);
    let recoveries = 0;
    rtc.attemptReconnect = async () => {recoveries++;};
    let probes = 0;
    rtc.probeChannel = async () => ++probes === 2;
    assert.equal(await rtc.probeLobbyLink('peer', performance.now() + 10000), true);
    assert.equal(recoveries, 0);
    rtc.probeChannel = async () => false;
    assert.equal(await rtc.probeLobbyLink('peer', performance.now() + 10000), false);
    assert.equal(channel.readyState, 'closing');
    assert.equal(recoveries, 1);
});

test('a game recovery request does not consume the chat allowance of the same peer', () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const connection = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {performance});
    connection.rateLimitStore = new Map();
    assert.equal(connection.checkRateLimit('peer', 4, 2000, 'game_packet_request'), true);
    assert.equal(connection.checkRateLimit('peer', 1, 5000, 'media_message'), true);
    assert.equal(connection.checkRateLimit('peer', 1, 5000, 'media_message'), false);
});

test('the survivor check declares a civilian win immediately after the last Mafia dies in the zone', async () => {
    const logic = vm.runInContext('new GameLogic()', state);
    state.game_functional = {calculatePossibleSum: () => ({'civilian-role-sum': 100})};
    Object.assign(logic, {
        is_game: true,
        game_settings: {players: {civilian: {}}, mafia_count: 1, doctor: 0, round_limit: 0},
        current_round: 1,
        out_players: [],
        dangerZoneStage: async () => {},
        moveStage: async () => { logic.out_players.push({round: 1, reason: 'Danger zone'}); },
        encryptedVoting: async stage => {
            assert.equal(stage, 7);
            return {players: ['civilian'], values: ['civilian-role-sum']};
        },
        phaseController: async () => {}
    });
    await logic.roundsLoop();
    assert.equal(logic.game_result, 'civilians');
    assert.equal(logic.is_game, false);
});

test('a recovered player can submit a decryption share after losing the link during the choice', async () => {
    const room = {players: {peer: {}}};
    const match = Object.assign(vm.runInContext('new GameLogic()', state), {
        is_game: true, game_settings: room, current_round: 1, stage_index: 5, message_index: 0,
        stages: {5: {messages: [{name: 'vote_decision'}, {name: 'decryption_shares'}]}},
        encryptedVote: {key: 'peer', failed: new Set(), disconnected: new Set()},
        processing: new Set(), verifyPoolInput: async (_sender, _name, data) => data
    });
    const entry = {hasOpened: true, pc: {connectionState: 'disconnected'}, dataChannel: {readyState: 'open'}};
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const connection = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        game_logic: match, menu_functional: {room_settings: room}, main_signaling: {socket: {connected: true}},
        setTimeout: () => 1
    });
    Object.assign(connection, {peers: new Map([['peer', entry]]), reconnectAttempts: new Map(),
        maxReconnectAttempts: 5, requestPeerRecovery: async () => true});
    await connection.attemptReconnect('peer', 'disconnected');
    match.message_index = 1;
    entry.pc.connectionState = 'connected';
    let received;
    match.poolResolve.peer = value => { received = value; };
    const share = {decryption_shares: ['verified']};
    await match.gameMessage('peer', 'decryption_shares', share);
    assert.equal(received, share);
});

test('two direct outages for one peer request TURN and reopening a relay keeps its tier', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const room = {room_id: 'room', host: 'peer', players: {peer: {}, other: {}}};
    let now = 1000;
    const requests = [];
    const connection = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        performance: {now: () => now}, setTimeout: () => 1, console,
        menu_functional: {room_settings: room, invalidateReady() {}}, main_crypto: {public_key: 'self'},
        main_signaling: {socket: {connected: true}, socketEmit: async (_action, payload) => {
            requests.push(payload.ice_stage);
            return true;
        }}
    });
    Object.assign(connection, {peers: new Map(), reconnectAttempts: new Map(), directLosses: new Map(),
        turnEnabled: true, maxReconnectAttempts: 5});
    const lost = iceStage => ({hasOpened: true, iceStage, pc: {connectionState: 'closed'}, dataChannel: {readyState: 'closed'}});
    const first = lost('direct');
    connection.peers.set('peer', first);
    await connection.attemptReconnect('peer', 'closed');
    first.retryTimer = null;
    await connection.attemptReconnect('peer', 'datachannel-closed');
    assert.equal(connection.directLosses.get('peer').length, 1, 'Two events for the same outage count once.');
    now += 4000;
    connection.peers.set('peer', lost('direct'));
    await connection.attemptReconnect('peer', 'closed');
    assert.deepEqual(requests, ['direct', 'direct', 'primary']);
    assert.equal(connection.recoveryIceStage('other'), 'direct');
    now += 46000;
    assert.equal(connection.recoveryIceStage('peer'), 'direct');

    connection.availableTurnServers = async () => ({primary: [], fallback: [{urls: 'turn:example.test'}]});
    connection.replacePeer = async (_id, _initiator, _socket, turn) => { connection.peers.set('peer', lost(turn.stage)); };
    await connection.recoverPeer({room_id: room.room_id, player_id: 'peer', socket_id: 'peer-socket', ice_stage: 'primary'});
    assert.equal(connection.peers.get('peer').iceStage, 'fallback');
    await connection.requestPeerRecovery('peer', room);
    assert.equal(requests.at(-1), 'fallback');
});

test('ICE restart refreshes credentials without re-enabling failed UDP on a stream-only attempt', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)');
    const urls = ['turn:example.test:3478?transport=udp', 'turn:example.test:3478?transport=tcp',
        'turns:example.test:443?transport=tcp'];
    rtc.availableTurnServers = async () => ({primary: [{urls, username: 'new'}]});
    let config, restarts = 0;
    const pc = {
        signalingState: 'stable', getConfiguration: () => ({iceTransportPolicy: 'relay'}),
        setConfiguration: value => { config = value; }, restartIce: () => { restarts++; }
    };
    await rtc.restartIce({pc, iceStage: 'primary', turnTransport: 'stream'});
    assert.equal(restarts, 1);
    assert.equal(config.iceServers[0].username, 'new');
    assert.deepEqual(Array.from(config.iceServers[0].urls), urls.slice(1));
});

test('a recovery probe only replaces the unresponsive channel it actually tested', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const room = {room_id: 'room', players: {peer: {}}};
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        menu_functional: {room_settings: room}, main_crypto: {public_key: 'self'}
    });
    const entry = {pc: {connectionState: 'connected'}, dataChannel: {readyState: 'open'}, remoteSupportsProbe: true};
    rtc.peers = new Map([['peer', entry]]);
    let finish, replacements = 0;
    rtc.probeChannel = () => new Promise(resolve => {finish = resolve;});
    rtc.replacePeer = async () => {replacements++;};
    const request = {room_id: 'room', player_id: 'peer', ice_stage: 'primary'};
    const delayed = rtc.recoverPeer(request);
    entry.dataChannel = {readyState: 'open'};
    finish(false);
    await delayed;
    assert.equal(replacements, 0);
    const silent = rtc.recoverPeer(request);
    finish(false);
    await silent;
    assert.equal(replacements, 1);
    entry.remoteSupportsProbe = false;
    await rtc.recoverPeer(request);
    assert.equal(replacements, 1, 'An open legacy channel does not need to understand probes.');
});

test('a failed TCP/TLS restriction gets one same-tier retry before switching TURN providers', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)');
    const entry = {hasOpened: false, iceStage: 'primary', turnTransport: 'all', remoteTurnLimited: true};
    rtc.peers = new Map([['peer', entry]]);
    rtc.availableTurnServers = async () => ({primary: [{urls: ['turn:primary.test']}], fallback: [{urls: ['turn:fallback.test']}]});
    const attempts = [];
    rtc.replacePeer = async (_peer, _initiator, _socket, turn) => { attempts.push([turn.stage, turn.retryAll]); };
    assert.ok(await rtc.switchToTurn('peer', entry, 'timeout'));
    entry.turnRetryAll = true;
    assert.ok(await rtc.switchToTurn('peer', entry, 'timeout'));
    assert.deepEqual(attempts, [['primary', true], ['fallback', undefined]]);
});

test('selected relay transport updates from pair stats and never falls back to the candidate protocol', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)');
    const lines = [];
    rtc.traceRtc = (_entry, line) => { lines.push(line); };
    let relayProtocol = 'udp';
    let pair = 0;
    const entry = {pc: {getStats: async () => new Map([
        ['transport', {selectedCandidatePairId: String(pair)}],
        [String(pair), {id: String(pair), localCandidateId: 'local', remoteCandidateId: 'remote'}],
        ['local', {candidateType: 'relay', protocol: 'udp', relayProtocol}],
        ['remote', {candidateType: 'relay'}]
    ])}};
    await rtc.sampleRoute(entry, 'open');
    assert.equal(entry.relayProtocol, 'udp');
    pair++;
    relayProtocol = 'tcp';
    await rtc.sampleRoute(entry, 'pair changed');
    assert.equal(entry.relayProtocol, 'tcp');
    pair++;
    relayProtocol = undefined;
    await rtc.sampleRoute(entry, 'before recovery');
    assert.equal(entry.relayProtocol, undefined);
    assert.match(lines.at(-1), /relay\/relay unknown$/);
});

test('late SDP and ICE from a retired connection cannot overwrite an attempt at the same tier', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const room = {room_id: 'room', players: {peer: {}}};
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        menu_functional: {room_settings: room}, main_crypto: {public_key: 'self'}
    });
    const applied = [];
    const entry = {number: 5, iceStage: 'direct', remoteSession: 'them', remoteNumber: 8, incoming: Promise.resolve(),
        pendingIce: [], pc: {signalingState: 'stable', remoteDescription: {sdp: ''},
            addIceCandidate: async candidate => applied.push(candidate.candidate),
            setRemoteDescription: async desc => applied.push(desc.type)}};
    rtc.rtcSession = 'us';
    rtc.peers = new Map([['peer', entry]]);
    const retired = {rtcSession: 'them', rtcNumber: 7};
    await rtc.webRTCfunctions('offer', {from: 'peer', replace_peer: true, offer: {...retired, type: 'offer'}});
    await rtc.webRTCfunctions('answer', {from: 'peer', answer: {type: 'answer', rtcSession: 'them', rtcNumber: 8,
        forSession: 'us', forNumber: 4}});
    await rtc.webRTCfunctions('ice_candidate', {from: 'peer', candidate: {...retired, candidate: 'old'}});
    await rtc.webRTCfunctions('ice_candidate', {from: 'peer', candidate: {rtcSession: 'them', rtcNumber: 8,
        forSession: 'us', forNumber: 5, candidate: 'current'}});
    assert.deepEqual(applied, ['current']);
    rtc.remoteAttempts = new Map([['peer', {session: 'them', number: 8, localNumber: 5}]]);
    rtc.peers.set('peer', {...entry, number: 6, remoteSession: null, remoteNumber: null});
    let replacements = 0;
    rtc.replacePeer = async () => { replacements++; };
    await rtc.webRTCfunctions('offer', {from: 'peer', replace_peer: true, offer: {rtcSession: 'them', rtcNumber: 8, type: 'offer'}});
    assert.equal(replacements, 0, 'A restart must retain the previous remote generation for stale-offer detection.');
});

test('a lost initial answer retries the last tier and offers a report only at the retry limit', async () => {
    const room = {room_id: 'room', players: {peer: {}}};
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    let retry, failure;
    const rtc = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        menu_functional: {room_settings: room, is_host: true}, performance, setTimeout: fn => {retry = fn; return 1;}, console,
        bugReports: {connectionFailed: reason => {failure = reason;}}
    });
    const iceServers = [{urls: ['turn:relay.test']}];
    const entry = {isInitiator: true, iceStage: 'fallback', serverSocket: 'socket',
        pc: {signalingState: 'have-local-offer', connectionState: 'new', getConfiguration: () => ({iceServers})}};
    rtc.peers = new Map([['peer', entry]]);
    rtc.maxReconnectAttempts = 5;
    rtc.reconnectAttempts = new Map();
    let replacement;
    rtc.replacePeer = async (...args) => {replacement = args;};
    await rtc.attemptReconnect('peer', 'SDP exchange timed out');
    retry();
    assert.deepEqual(plain(replacement.slice(0, 4)), ['peer', true, 'socket', {stage: 'fallback', servers: iceServers}]);
    assert.equal(failure, undefined);
    rtc.reconnectAttempts.set('peer', rtc.maxReconnectAttempts);
    rtc.closePeer = peer => rtc.peers.delete(peer);
    await rtc.attemptReconnect('peer', 'SDP exchange timed out');
    assert.equal(failure, 'retry limit: SDP exchange timed out');
});

test('leaving the room while microphone permission is pending stops the newly granted stream', async () => {
    const menu = {room_settings: {room_id: 'old'}};
    let grant, stopped = false;
    const track = {stop: () => { stopped = true; }};
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const connection = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        menu_functional: menu, navigator: {mediaDevices: {getUserMedia: () => new Promise(resolve => { grant = resolve; })}}
    });
    connection.peers = new Map();
    const pending = connection.enableMicrophone();
    menu.room_settings = {room_id: 'new'};
    grant({getTracks: () => [track], getAudioTracks: () => [track]});
    await pending;
    assert.ok(stopped);
    assert.ok(!connection.localStream);
});

test('a guest releases temporary signaling after the last pair opens or times out', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/signaling.js'), 'utf8');
    const room = {room_id: 'room', host: 'host', players: {host: {}, a: {}, b: {}}};
    const timers = new Set();
    const signaling = vm.runInNewContext(source + '\nObject.create(MainSignaling.prototype)', {
        menu_functional: {room_settings: room, is_lobby: true}, main_crypto: {public_key: 'guest'},
        p2p_connection: {peers: new Map(), checkDataChannel: id => id === room.host, lobbyLinkTimeout: 20000},
        setTimeout: callback => { timers.add(callback); return callback; },
        clearTimeout: callback => timers.delete(callback)
    });
    let disconnects = 0;
    signaling.socket = {disconnect() { disconnects++; }};
    signaling.socketEmit = async () => false;
    signaling.pairSignaling = new Map();
    await signaling.signalLobbyPair(room, 'a', 'direct');
    await signaling.signalLobbyPair(room, 'a', 'direct');
    await signaling.signalLobbyPair(room, 'b', 'direct');
    assert.equal(timers.size, 2);
    signaling.finishPairSignaling('a');
    assert.equal(disconnects, 0);
    for (const expire of timers) expire();
    assert.equal(disconnects, 1);
    assert.equal(signaling.pairSignaling.size, 0);
});

test('reconnecting starts fresh authentication while the old socket still awaits its challenge', async () => {
    const handlers = {};
    let release, challenges = 0;
    const emitted = [];
    const socket = {id: 'first', on: (event, fn) => { handlers[event] = fn; }, onAny() {}, timeout() { return this; },
        emitWithAck() { return ++challenges === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve('fresh'); },
        emit(event, data) {
            emitted.push([event, data.nonce]);
            context.main_signaling.handlers.auth_response({success: true, token: 'new-token'});
        }};
    const context = vm.createContext({window: {io: () => socket}, document: {addEventListener() {}}, console,
        crypto: require('node:crypto').webcrypto, TextEncoder, performance, setTimeout, clearTimeout,
        main_crypto: {public_key: 'player', privateKey: {}, secp: {signAsync: async () => []}, bytesToHex: () => ''},
        telegramMiniApp: {active: false}, p2p_connection: {setTurnCredentials() {}}});
    for (const name of ['main', 'signaling']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/' + name + '.js'), 'utf8'), context);
    context.menu_functional = vm.runInContext('new MenuFunctional()', context);
    context.main_signaling = vm.runInContext('new MainSignaling()', context);
    const old = context.menu_functional.authenticateClient(false);
    handlers.disconnect('transport close');
    socket.id = 'second';
    handlers.connect();
    release('expired');
    assert.equal(await old, false);
    assert.equal(challenges, 2);
    assert.ok(await context.menu_functional.authenticateClient(false));
    assert.deepEqual(emitted, [['authenticate', 'fresh']]);
    assert.equal(context.menu_functional.auth_token, 'new-token');
});

test('a partial microphone setup failure stops capture on the peers already connected', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../public/p2p.js'), 'utf8');
    const track = {stopped: false, stop() { this.stopped = true; }};
    const stream = {getAudioTracks: () => [track]};
    const connection = vm.runInNewContext(source + '\nObject.create(MainP2Pconnection.prototype)', {
        menu_functional: {room_settings: {}}, navigator: {mediaDevices: {getUserMedia: async () => stream}}
    });
    const sender = {replaceTrack(value) { this.track = value; }};
    const receiver = {track: {kind: 'audio'}};
    connection.peers = new Map([
        ['first', {pc: {getTransceivers: () => [{sender, receiver}]}}],
        ['second', {pc: {getTransceivers: () => [], addTrack() { throw new Error('peer closed'); }}}]
    ]);
    await assert.rejects(connection.enableMicrophone(), /peer closed/);
    assert.equal(sender.track, track);
    assert.ok(track.stopped);
    assert.equal(connection.localStream, null);
});

test('consensus binds confirmations to the whole active roster and counts a strict majority', () => {
    const ids = [1, 2, 3, 4].map(value => '02' + String(value).padStart(64, '0'));
    const protocol = vm.runInContext('new ConsensusProtocol()', state);
    state.game_logic = Object.assign(vm.runInContext('new GameLogic()', state), {
        game_settings: {players: Object.fromEntries(ids.map(id => [id, {}]))}
    });
    const packet = {
        sender: ids[0], message_name: 'vote_decision',
        identificators: {game_id: 'match', round: 1, stage: 5, step: 0, attempt: ids.slice(0, 2).join(',')}
    };
    assert.equal(protocol.entry(packet), null);
    packet.identificators.attempt = ids.join(',');
    assert.equal(protocol.entry(packet).voters.size, 3);
    assert.equal(protocol.majority(['a', 'a', 'b', 'b'], 4, value => value), undefined);
    assert.equal(protocol.majority(['a', 'b', 'a', 'a'], 4, value => value), 'a');
});

test('a peer can replay the missing signed ballots after it has finished the match', async () => {
    const ids = [1, 2, 3, 4].map(value => '02' + String(value).padStart(64, '0'));
    const protocol = vm.runInContext('new ConsensusProtocol()', state);
    state.game_logic = {is_game: true, current_round: 1,
        game_settings: {game_id: 'match', players: Object.fromEntries(ids.map(id => [id, {}]))}};
    state.menu_functional = {room_settings: {game_id: 'match'}};
    state.main_crypto = {public_key: ids[0]};
    const scope = {game_id: 'match', round: 1, stage: 2, step: 1, roster: ids.join(',')};
    const vote = {...scope, failed: [], hashes: ids.map(id => id.slice(2))};
    for (const id of ids.slice(0, 3)) protocol.phaseVote(id, vote, false, {sender: id});
    state.game_logic.is_game = false;
    state.p2p_connection = {
        roomMessage(name, proofs, recipient) {
            assert.equal(name, 'phase_vote_replay');
            assert.equal(recipient, ids[3]);
            assert.deepEqual(plain(proofs), [{sender: ids[1]}, {sender: ids[2]}]);
            return true;
        }
    };
    assert.equal(await protocol.phaseVote(ids[3], {...scope, seen: [ids[0]]}, true), true);
});

test('a quorum of hashes fetches a missing original and accepts only the matching packet', async () => {
    const ids = [1, 2, 3, 4].map(value => '02' + String(value).padStart(64, '0'));
    const protocol = vm.runInContext('new ConsensusProtocol()', state);
    state.game_logic = Object.assign(vm.runInContext('new GameLogic()', state), {
        is_game: true, current_round: 1, game_settings: {game_id: 'match',
            players: Object.fromEntries(ids.map(id => [id, {}]))},
        stages: {5: {messages: [{name: 'vote_decision'}]}}
    });
    let accepted;
    let retry;
    const requests = [];
    state.setTimeout = fn => { retry = fn; return 1; };
    state.clearTimeout = () => {};
    state.main_crypto = {public_key: ids[3]};
    state.p2p_connection = {
        checkDataChannel: () => true,
        roomMessage: async (...args) => { requests.push(plain(args)); },
        acceptGameMessage: async message => { accepted = message; }
    };
    const message = {
        type: 'game_message', message_name: 'vote_decision', sender: ids[0], timestamp: Date.now(), sig: 'signature',
        identificators: {game_id: 'match', round: 1, stage: 5, step: 0, attempt: ids.join(',')}, data: {value: 1}
    };
    const hash = 'a'.repeat(64);
    await protocol.consensusAdoption(ids[1], message, hash);
    await protocol.consensusAdoption(ids[1], message, hash);
    assert.equal(retry, undefined);
    await protocol.consensusAdoption(ids[2], message, hash);
    assert.equal(accepted, undefined);
    retry();
    assert.deepEqual(requests, [['game_packet_request', {game_id: 'match', hashes: [hash]}, ids[1]]]);
    const other = 'b'.repeat(64);
    protocol.packets.set(other, {...message, data: {value: 2}});
    await protocol.consensusAdoption(null, message, other);
    assert.equal(accepted, undefined);
    protocol.packets.set(hash, message);
    await protocol.consensusAdoption(null, message, hash);
    assert.equal(accepted, message);
});

test('compact confirmations cannot carry over to the next roster', async () => {
    const {createHash} = require('node:crypto');
    const ids = [1, 2, 3, 4].map(value => '02' + String(value).padStart(64, '0'));
    const protocol = vm.runInContext('new ConsensusProtocol()', state);
    state.game_logic = Object.assign(vm.runInContext('new GameLogic()', state), {
        is_game: true, current_round: 1, game_settings: {game_id: 'match',
            players: Object.fromEntries(ids.map(id => [id, {}]))},
        stages: {5: {messages: [{name: 'vote_decision'}]}}
    });
    state.TextEncoder = TextEncoder;
    state.main_crypto = {sha256: bytes => createHash('sha256').update(bytes).digest(),
        bytesToHex: bytes => bytes.toString('hex')};
    const reference = {sender: ids[0], message_name: 'vote_decision',
        identificators: {game_id: 'match', round: 1, stage: 5, step: 0, attempt_hash: protocol.attemptHash(ids.join(','))}};
    delete state.game_logic.game_settings.players[ids[3]];
    await protocol.consensusAdoption(ids[1], reference, 'a'.repeat(64));
    const entry = protocol.entry({...reference, identificators: {...reference.identificators, attempt: ids.slice(0, 3).join(',')}});
    assert.equal(entry.receipts.size, 0);
});

test('the results panel shows a separate arrest for each player', () => {
    const element = {textContent: ''};
    state.document.getElementById = () => element;
    state.menu_functional = {room_settings: {players: {a: {name: 'Alice'}, b: {name: 'Bob'}}}};
    const ui = vm.runInContext('new UIfunctional()', state);
    ui.updateGameInfo(null, null, {arrested: ['a', 'b']});
    assert.equal(element.textContent, 'Alice was arrested. Bob was arrested.');
});

test('the movement controls explain an arrest and do not open a choice', async () => {
    const status = {textContent: ''};
    state.document.getElementById = id => id === 'game_buttons_status' ? status : null;
    state.main_crypto = {public_key: 'alice'};
    state.game_logic = {arrested: ['alice', 'bob']};
    const ui = vm.runInContext('new UIfunctional()', state);
    assert.equal(await ui.votePick([[0, 1]], 'move'), null);
    assert.equal(status.textContent, 'You are arrested and cannot move this round.');
});
