// Stage numbers are part of the signed protocol and saved checkpoints.
const GAME_STAGE = Object.freeze({
    ROLE_DISTRIBUTION: 0, MAFIA_CONNECT: 1, SURVIVORS: 2, DANGER_ZONE: 3, MOVEMENT: 4,
    ACTION: 5, VOTE: 6, SURVIVORS_AFTER_ZONE: 7, SURVIVORS_AFTER_ACTION: 8, SURVIVORS_AFTER_DEPARTURE: 9
});
const GAME_STAGE_ORDER = [
    GAME_STAGE.ROLE_DISTRIBUTION, GAME_STAGE.MAFIA_CONNECT, GAME_STAGE.DANGER_ZONE, GAME_STAGE.MOVEMENT,
    GAME_STAGE.SURVIVORS_AFTER_ZONE, GAME_STAGE.ACTION, GAME_STAGE.SURVIVORS_AFTER_ACTION, GAME_STAGE.VOTE,
    GAME_STAGE.SURVIVORS, GAME_STAGE.SURVIVORS_AFTER_DEPARTURE
];
const RETRYABLE_STAGES = GAME_STAGE_ORDER.slice(2).filter(stage => stage !== GAME_STAGE.MOVEMENT);
const CHOICE_STAGES = [GAME_STAGE.MOVEMENT, GAME_STAGE.ACTION, GAME_STAGE.VOTE];

// Signed packets use the same UTC clock as the signaling server, also while guests are offline.
const protocolClock = {
    sample: null,
    nextCheck: 0,
    sync(serverMs, sentAt) {
        const received = performance.now();
        if (!Number.isSafeInteger(serverMs) || serverMs <= 0 || !Number.isFinite(sentAt) ||
            sentAt > received || received - sentAt > 10000) return;
        const utc = serverMs + (received - sentAt) / 2;
        this.sample = {utc, tick: received, wall: Date.now()};
        console.info('Protocol clock synced', 'offsetSeconds=' + Math.round((utc - this.sample.wall) / 1000));
    },
    now() {
        const sample = this.sample;
        if (!sample) return Date.now();
        const tick = performance.now();
        const elapsed = tick - sample.tick;
        // On some devices the monotonic clock pauses during sleep. Recheck once on resume or a clock step.
        if (Math.abs(Date.now() - sample.wall - elapsed) > 5000 && tick >= this.nextCheck) {
            this.nextCheck = tick + 10000;
            fetch('/healthz', {method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5000)}).then(reply => {
                if (reply.ok && sample === this.sample) this.sync(Number(reply.headers.get('X-Server-Time')), tick);
            }).catch(() => {});
        }
        return Math.round(sample.utc + elapsed);
    }
};

/** @typedef {{game_id: string, round: number, stage: number, step: number, attempt?: string}} PhaseId */
/** @typedef {{sender: string, sig: string, timestamp: number, message_name: string, identificators: PhaseId, data: object}} GamePacket */
/** @typedef {{game_id: string, round: number, stage: number, attempt?: string, players: Object, game_field: Object, out_players: Array}} Snapshot */

document.addEventListener('DOMContentLoaded', function() {

    (async () => {
        ui_functional = window.ui_functional = new UIfunctional();
        ui_functional.setupBugReports();
        await telegramMiniApp.initialize();
        setupLocale();
        ui_functional.setupAppearance();
        ui_functional.setupRoomInvitations();
        ui_functional.setupHighlightSync();
        menu_functional = window.menu_functional = new MenuFunctional();
        main_crypto = window.main_crypto = new MainCrypto();
        main_signaling = window.main_signaling = new MainSignaling();
        p2p_connection = window.p2p_connection = new MainP2Pconnection();
        main_consensus = window.main_consensus = new ConsensusProtocol();
        game_logic = window.game_logic = new GameLogic();
        game_functional = window.game_functional = new GameFunctional();

        if (!main_crypto.initializeCrypto()) return;

        if (!telegramMiniApp.active) main_crypto.stored_key = await main_crypto.checkStoredKey('private_key');
        await ui_functional.showScreen('login');
        if (telegramMiniApp.active) await telegramMiniApp.signIn();
        else if (['themes', 'rules'].includes(telegramMiniApp.launch?.intent)) await telegramMiniApp.openLaunch();
        else await ui_functional.openModal(main_crypto.stored_key ? 'enterLoginPasswordModal' : 'enterSavePasswordModal');
    })().catch(async error => {
        bugReports.crash('startup', error);
        console.error('Could not initialize the game:', error);
        await window.ui_functional?.showScreen('login');
        window.ui_functional?.showToast('The game could not be initialized.', 'fail');
    }).finally(() => {
        if (telegramMiniApp.active) window.Telegram.WebApp.ready?.();
    });
});

class MenuFunctional{

    constructor() {
        this.server_key_hex = window.mafiaChessConfig?.serverPublicKey;
        this.auth_token = null;
        this.clientId = crypto.randomUUID();
        this.auth_pending = null;
        this.auth_resolve = null;
        this.room_settings = null;
        this.pendingLobbyJoin = null;
        this.removedRoomPlayers = new Set();
        this.is_lobby = false;
        this.is_host = false;
        this.game_ready = {};
    }

    async Login(password, expectedPlayer = null) {
        const privBytes = await main_crypto.loadEncryptedPrivateKey(main_crypto.stored_key, password);
        if (!privBytes) throw new Error('Wrong password');
        const peerId = main_crypto.bytesToHex(main_crypto.secp.getPublicKey(privBytes, true));
        if (expectedPlayer && expectedPlayer !== peerId) throw new Error('Could not restore this player.');
        if (main_crypto.public_key && main_crypto.public_key !== peerId) main_signaling.socket?.disconnect();
        main_crypto.privateKey = privBytes;
        main_crypto.sk_password = password;
        main_crypto.public_key = peerId;
        telegramMiniApp.backup();
        this.sessionReplaced = false;
        this.current_room_id = await main_crypto.checkStoredKey('in_game');
        await ui_functional.showScreen('mainMenu', {replaceSession: true});
        if (this.current_room_id) await ui_functional.showScreen('modal', 'connectGameModal');
        else await telegramMiniApp.openLaunch();
    }
    

    async authenticateClient(replace = true) {
        if (this.sessionReplaced) return false;
        if (this.auth_token) return true;
        if (this.auth_pending) return this.auth_pending;
        let finish;
        const pending = new Promise((resolve) => { finish = resolve; });
        this.auth_pending = pending;
        this.auth_resolve = finish;
        const timer = setTimeout(() => {
            if (this.auth_pending === pending) ui_functional.showToast('Authentication failed', 'fail');
            finish(false);
        }, 10000);
        try {
            const socket = main_signaling.socket;
            const socketId = socket.id;
            const {public_key, privateKey} = main_crypto;
            const nonce = await socket.timeout(5000).emitWithAck('auth_challenge');
            const message = JSON.stringify([public_key, nonce, this.clientId, replace]);
            const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message)));
            const signatureHex = main_crypto.bytesToHex(await main_crypto.secp.signAsync(hash, privateKey, {prehash: false}));
            if (socket.id !== socketId || this.auth_pending !== pending || this.sessionReplaced) return false;
            this.authSentAt = performance.now();
            socket.emit('authenticate', {
                nonce,
                signature: signatureHex,
                peer_id: public_key,
                client_id: this.clientId,
                telegram_init_data: telegramMiniApp.active ? window.Telegram.WebApp.initData : undefined,
                replace
            });
            return await pending;
        } catch (e) {
            if (this.auth_pending !== pending) return false;
            console.error(e);
            ui_functional.showToast('Authentication failed', 'fail');
            finish(false);
            return false;
        } finally {
            clearTimeout(timer);
            if (this.auth_pending === pending) {
                this.auth_pending = null;
                this.auth_resolve = null;
            }
        }
    }

    async saveKeyAndLogin(privateKey, password, createOnly = false, replacePlayer = false) {
        if (!password) return;
        if (!/^[0-9a-f]{64}$/i.test(privateKey) || !main_crypto.secp.utils.isValidSecretKey(main_crypto.hexToBytes(privateKey))) {
            throw new Error('Invalid private key.');
        }
        if (!await main_crypto.saveKey('private_key', privateKey, password, createOnly, replacePlayer)) {
            throw new Error('Could not save the private key.');
        }
        main_crypto.stored_key = await main_crypto.checkStoredKey('private_key');
        return this.Login(password);
    }

    menuFunctions(request, data) {
        if (this.menuResponse) return Promise.resolve(false);
        if (['create_room', 'connect_room', 'connect_game'].includes(request) && this.restoreTimer) {
            this.resetRoomData();
        }
        this.menu_request = request;
        const requestId = this.menu_request_id = crypto.randomUUID();
        this.menuResponse = new Promise((resolve, reject) => {
            this.menu_resolve = resolve;
            this.menu_reject = reject;
        });
        const reject = this.menu_reject;
        const send = (event, payload) => main_signaling.socketEmit(event, {...payload, request_id: requestId}, true)
            .then(ok => { if (!ok && !this.sessionReplaced) reject(new Error('Signaling server unavailable')); }, reject);
        const timeout = request === 'connect_room' ? p2p_connection.lobbyLinkTimeout : 12000;
        const timer = setTimeout(() => {
            const lobby = this.pendingLobbyJoin;
            if (request !== 'connect_room' || !lobby || lobby !== this.room_settings || p2p_connection.checkDataChannel(lobby.host)) {
                reject(new Error('The server did not respond'));
                return;
            }
            bugReports.connectionFailed('lobby join timed out');
            reject(new Error('Could not connect to the host via WebRTC.'));
        }, timeout);
        
        switch(request) {

            case 'rooms_list':
                send('get_rooms');
                break;

            case 'create_room':
                const cdata = {name: data.name, avatar : data.avatar};
                send('create_room', cdata);
                break;

            case 'connect_room':
                send('connect_room', {
                    room_id: data.room_id, password: data.password, invite_id: data.invite_id,
                    name: document.getElementById('nameInput').value,
                    avatar: characterSprites.profile()
                });
                break;
            
            case 'update_room':
                send('update_room', {room_id: menu_functional.room_settings.room_id, updates: data});
                break;

            case 'be_host':
                send('be_host', {room_id: this.room_settings?.room_id});
                break;
            
            case 'init_game_start': {
                const room = this.room_settings;
                const players = Object.keys(room.players);
                if (players.length < window.mafiaChessConfig.minimumPlayersByMafia[room.mafia_count]) {
                    ui_functional.showToast(room.mafia_count === 2 ?
                        'Two Mafia require at least five players.' : 'At least four players are required.');
                    this.menu_resolve(false);
                } else if (players.some(id => id !== main_crypto.public_key &&
                    (!this.game_ready[id] || !p2p_connection.checkDataChannel(id)))) {
                    ui_functional.showToast('Every guest must connect to the full room and be ready.');
                    this.menu_resolve(false);
                } else {
                    send('start_game', {room_id: room.room_id, roster: players.sort().join(','), previous_game_id: room.game_id});
                }
                break;
            }

            case 'connect_game':
                main_crypto.checkStoredKey('game_checkpoint').then(saved => {
                    if (this.menu_request_id === requestId) send('connect_game', {room_id: data.room_id,
                        game_id: saved?.room_id === data.room_id ? saved.game_id : undefined});
                }, reject);
                break;

        }

        return this.menuResponse
        .then(async (response) => {
            if ((request === 'create_room' || (request === 'connect_room' && response.status === 'lobby')) && this.current_room_id) {
                await main_crypto.clearGameSave(undefined, this.current_room_id);
                this.current_room_id = null;
            }
            switch(request) {

                case 'rooms_list':
                    return response;

                case 'create_room':
                    this.is_lobby = true;
                    this.is_host = true;
                    this.room_settings = response.room;
                    
                    return {mode: response.mode};

                case 'connect_room':
                    if (response.status === 'game') return {mode: 'reconnecting'};
                    return {mode: 'lobby'};
                
                case 'update_room':
                    if (!this.room_settings) return false;
                    await this.roomMessage(this.room_settings.host, 'update_room', response);
                    await p2p_connection.roomMessage('update_room', response);

                    return true;
                
                case 'be_host':
                    if (!this.room_settings) return false;
                    await p2p_connection.roomMessage('be_host', response);
                    return this.roomMessage(main_crypto.public_key, 'be_host', response);

                case 'connect_game':
                    return {mode: 'game'};

                case 'init_game_start': {
                    if (!response) return false;
                    main_signaling.startPacket = response;
                    await p2p_connection.roomMessage('init_game_start', response);
                    return this.roomMessage(main_crypto.public_key, 'init_game_start', response);
                }
                
            }
        }) 
        .catch(async error => {
            if (request === 'connect_game' && error?.cause === 'resume_unavailable' && !this.sessionReplaced) {
                await main_crypto.clearGameSave(undefined, data.room_id).catch(console.error);
                this.current_room_id = null;
            }
            if (error) ui_functional.showToast(errorText(error.message, 'Could not complete the request.'), 'warning');
            if (this.pendingLobbyJoin && this.pendingLobbyJoin === this.room_settings) await this.leaveRoom();
            return false;
        })
        .finally(() => {
            clearTimeout(timer);
            this.menuResponse = null;
            this.menu_request = null;
            this.menu_request_id = null;
            this.menu_resolve = this.menu_reject = null;
            this.pendingLobbyJoin = null;
        });
    }

    async leaveRoom() {
        const id = main_crypto.public_key;
        const room = this.room_settings;
        if (!room) return;
        try {
            // Every connected peer can apply a signed departure even if signaling is offline.
            await p2p_connection.roomMessage('player_left', {player_id: id});
        } catch (error) {
            console.warn('Could not notify the room:', error);
        } finally {
            if (this.room_settings === room) {
                this.resetRoomData({keepSignaling: true});
            }
            const departure = main_signaling.socketEmit('player_left', {player_id: id, room_id: room.room_id}).catch(console.error);
            if (this.pendingLobbyJoin === room) await departure;
        }
    }

    async setReady(ready) {
        const room = this.room_settings;
        const id = main_crypto.public_key;
        if (!this.is_lobby || this.is_host || !room?.host) return false;
        this.cancelReadyRequest();
        const host = room.host;
        const players = Object.keys(room.players).sort();
        const data = {player_id: id, ready, roster: players.join(','), request_id: crypto.randomUUID()};
        if (!ready) {
            this.game_ready[id] = false;
            ui_functional.updatePlayersPanel('ready');
            return this.sendReadiness(room, data, host);
        }
        let finish;
        const confirmation = new Promise(resolve => { finish = resolve; });
        const request = this.pendingReady = {id: data.request_id, finish};
        const missingPeers = () => players.filter(peer => peer !== id && !p2p_connection.checkDataChannel(peer));
        const sameRoster = () => this.pendingReady === request && this.is_lobby && this.room_settings === room &&
            room.host === host && Object.keys(room.players).sort().join(',') === data.roster;
        try {
            if (missingPeers().length) ui_functional.showToast('Restoring connections to other players…', 'info');
            if (!await this.waitForRoomLinks(room, missingPeers, sameRoster)) {
                if (sameRoster()) {
                    bugReports.connectionFailed('waiting for all player links timed out');
                    ui_functional.showToast('Waiting for connections to all players.', 'warning');
                }
                return false;
            }
            for (let attempt = 0; attempt < 2 && sameRoster() && !missingPeers().length; attempt++) {
                request.sent = true;
                this.traceReady(host, attempt ? 'retry' : 'requested');
                if (!await this.sendReadiness(room, data, host)) break;
                let timer;
                const retry = new Promise(resolve => { timer = setTimeout(() => resolve(false), 3000); });
                try {
                    if (await Promise.race([confirmation, retry])) return this.game_ready[id] === true;
                } finally {
                    clearTimeout(timer);
                }
            }
            if (sameRoster()) {
                this.traceReady(host, 'host confirmation missing');
                ui_functional.showToast('The host has not confirmed readiness.', 'warning');
                await this.setReady(false);
            }
            return false;
        } finally {
            if (this.pendingReady === request) this.cancelReadyRequest();
        }
    }

    cancelReadyRequest() {
        this.pendingReady?.finish(false);
        this.pendingReady = null;
    }

    clearReadiness() {
        this.cancelReadyRequest();
        this.game_ready = {};
    }

    traceReady(peer, event) {
        const entry = p2p_connection.peers.get(peer);
        if (entry) p2p_connection.traceRtc(entry, 'ready ' + event);
    }

    sendReadiness(room, data, recipient) {
        const host = room.host;
        const previous = this.readySend ?? Promise.resolve();
        const send = previous.then(() => {
            if (this.room_settings !== room || !this.is_lobby || room.host !== host) return false;
            if (recipient && data.ready && this.pendingReady?.id !== data.request_id) return false;
            return p2p_connection.roomMessage('game_ready', data, recipient);
        });
        this.readySend = send.catch(() => false);
        return send;
    }

    async waitForRoomLinks(room, missingPeers, sameRoster) {
        const deadline = performance.now() + p2p_connection.lobbyLinkTimeout;
        let nextRequest = 0;
        let stableSince = null;
        while (sameRoster() && performance.now() < deadline) {
            const missing = missingPeers();
            if (!missing.length) {
                stableSince ??= performance.now();
                if (performance.now() - stableSince >= 750) {
                    const peers = Object.keys(room.players).filter(peer => peer !== main_crypto.public_key);
                    const results = await Promise.all(peers.map(peer => p2p_connection.probeLobbyLink(peer, deadline)));
                    if (results.every(Boolean) && sameRoster() && !missingPeers().length && performance.now() < deadline) return true;
                    stableSince = null;
                }
            } else {
                stableSince = null;
            }
            if (missing.length && performance.now() >= nextRequest) {
                for (const peer of missing) p2p_connection.requestPeerRecovery(peer, room)?.catch(console.error);
                nextRequest = performance.now() + 4000;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        return false;
    }

    invalidateReady(peerId) {
        if (!this.is_lobby || !this.room_settings?.players[peerId]) return;
        if (!this.is_host) {
            if (this.game_ready[main_crypto.public_key] || this.pendingReady?.sent) this.setReady(false).catch(console.error);
            return;
        }
        if (!this.game_ready[peerId]) return;
        const data = {player_id: peerId, ready: false, roster: Object.keys(this.room_settings.players).sort().join(',')};
        this.roomMessage(main_crypto.public_key, 'game_ready', data).catch(console.error);
        this.sendReadiness(this.room_settings, data).catch(console.error);
    }

    resetRoomData({keepSignaling = false} = {}) {
        for (const timer of main_signaling.pairSignaling.values()) clearTimeout(timer);
        main_signaling.pairSignaling.clear();
        p2p_connection.destroy();
        if (!keepSignaling) main_signaling.socket?.disconnect();
        if (main_signaling.pendingGameOver?.room_id === this.room_settings?.room_id) main_signaling.pendingGameOver = null;
        main_signaling.startPacket = null;
        this.room_settings = null;
        this.is_lobby = false;
        this.is_host = false;
        this.clearReadiness();
        this.pendingGameState = null;
        main_consensus.prune(null, Infinity);
        this.removedRoomPlayers.clear();
        this.hostTransferTime = null;
        clearTimeout(this.restoreTimer);
        this.restoreTimer = null;
        ui_functional.clearRoom();
    }

    async roomMessage(messageSender, messageName, data = null, packet = null) {
        const room = this.room_settings;
        if (!room) return;
        switch (messageName) { 

            case "update_room": {
                if (messageSender !== room.host || room.status !== 'lobby') return;
                const {roomNumberRanges} = window.mafiaChessConfig;
                for (const key of [...Object.keys(roomNumberRanges), 'password', 'language', 'information']) {
                    if (!Object.hasOwn(data, key)) continue;
                    if (key.endsWith('_type') && (!Number.isInteger(data[key]) || data[key] < 1 || data[key] > 6)) continue;
                    room[key] = data[key];
                }
                ui_functional.roomSettings(this.room_settings);
                break;
            }

            case "player_joined":
                if (messageSender !== room.host || !data.player_id || data.player_id === main_crypto.public_key) return;
                this.removedRoomPlayers.delete(data.player_id);
                if (data.replaced && !this.is_host) p2p_connection.closePeer(data.player_id, true, 'guest joined with new session');
                room.players[data.player_id] = {name: data.name, avatar: data.avatar};
                this.clearReadiness();
                ui_functional.updatePlayersPanel('player_joined', data);
                ui_functional.updateButtons('not_host');
                break;

            case "room_roster": {
                if (messageSender !== room.host || !this.is_lobby || !data.players?.[main_crypto.public_key]) return false;
                // Unrelated joins can overtake a signed snapshot. Explicit departures remove peers.
                for (const [id, player] of Object.entries(data.players)) {
                    if (!this.removedRoomPlayers.has(id)) room.players[id] ??= player;
                }
                const players = Object.keys(room.players);
                if (players.length === Object.keys(data.players).length && players.every(id => Object.hasOwn(data.players, id))) {
                    const own = main_crypto.public_key;
                    const confirmed = this.game_ready[own];
                    this.game_ready = {...data.ready};
                    if (!confirmed) delete this.game_ready[own];
                    if (data.settings) await this.roomMessage(messageSender, 'update_room', data.settings);
                }
                ui_functional.updatePlayersPanel('room_roster');
                for (const id of players) {
                    if (id !== room.host && main_crypto.public_key < id && (!data.connected || data.connected.includes(id)) &&
                        !p2p_connection.peers.has(id)) {
                        p2p_connection.createPeerConnection(id, true).catch(console.error);
                    }
                }
                return true;
            }

            case "player_left": {
                const player = data.player_id;
                if (player !== messageSender && (game_logic.is_game || messageSender !== room.host)) return;
                const event = typeof data.event_id === 'string' && /^[a-f0-9]{12}$/.test(data.event_id) ? ' event=' + data.event_id : '';
                // A signed voluntary departure needs no decision from the room host.
                if (game_logic.encryptedVote && !game_logic.encryptedVote.failed.has(player)) {
                    if (!game_logic.received_data.has(player)) game_logic.poolReject[player]?.(new Error('Player left the match.'));
                    return;
                }
                if (player === main_crypto.public_key) {
                    if (game_logic.is_game) {
                        await game_logic.leaveGame();
                    } else {
                        if (data.reason === 'peer_connection_timeout') bugReports.connectionFailed('player link deadline' + event);
                        if (this.pendingLobbyJoin === room) this.menu_reject?.();
                        this.resetRoomData();
                        await ui_functional.showScreen('mainMenu');
                    }
                    return;
                }
                if (!room.players[player]) return;
                const hostLeft = player === room.host;
                this.removedRoomPlayers.add(player);
                delete room.players[player];
                main_signaling.finishPairSignaling(player);
                let reason = hostLeft ? 'host left lobby' : 'player left room';
                if (hostLeft && data.reason === 'host_signaling_timeout') {
                    reason = 'host signaling deadline';
                    if (!p2p_connection.checkDataChannel(player)) bugReports.connectionFailed(reason + event);
                }
                if (data.reason === 'host_transfer') reason = 'previous host removed after transfer';
                if (data.reason === 'host_removed_player') reason = 'player removed by host';
                if (data.reason === 'peer_connection_timeout') reason = 'player link deadline';
                p2p_connection.closePeer(player, true, reason + event);
                if (!hostLeft && this.is_host && messageSender === player) {
                    main_signaling.socketEmit('player_left', {player_id: player, room_id: room.room_id}).catch(console.error);
                }
                if (hostLeft) {
                    room.host = null;
                    this.is_host = false;
                    if (game_logic.game_settings) game_logic.game_settings.host = null;
                    if (this.pendingLobbyJoin === room) this.menu_reject?.(new Error('Could not connect to the host via WebRTC.'));
                }
                this.clearReadiness();
                ui_functional.roomSettings(room);
                ui_functional.updateButtons(game_logic.is_game ? 'game' : room.host ? (this.is_host ? 'is_host' : 'not_host') : 'be_host');
                ui_functional.updatePlayersPanel('player_left');
                if (game_logic.is_game && game_logic.game_settings?.players[player]) {
                    const restartRound = !game_logic.encryptedVote && game_logic.role_shares && game_logic.stage_index >= 2;
                    if (restartRound) {
                        game_logic.rosterChanged = true;
                        ui_functional.pickResolve?.(null);
                    }
                    await game_logic.playerOut(player, 'technical');
                    if (restartRound) await game_logic.phaseController('end');
                }
                break;
            }

            case "leave_lobby":
                if (this.is_host && messageSender === data.player_id && room.players[data.player_id]) {
                    await this.roomMessage(main_crypto.public_key, 'player_left', data);
                    p2p_connection.roomMessage('player_left', data).catch(console.error);
                    main_signaling.socketEmit('player_left', {...data, room_id: room.room_id}).catch(console.error);
                }
                break;

            case "be_host": {
                if (!this.server_key_hex || !Number.isFinite(data.timestamp) || Math.abs(protocolClock.now() - data.timestamp) > 15000 ||
                    (this.hostTransferTime ?? 0) >= data.timestamp) return false;
                const message = JSON.stringify([room.room_id, messageSender, data.timestamp, data.previous_host]);
                const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message)));
                const valid = await main_crypto.secp.verifyAsync(hexToBytes(data.sig), hash, hexToBytes(this.server_key_hex), {prehash: false});
                if (!valid || this.room_settings !== room || !room.players[messageSender]) return false;
                this.hostTransferTime = data.timestamp;
                const previous = data.previous_host || room.host;
                if (room.status !== 'game' && previous && previous !== messageSender && room.players[previous]) {
                    await this.roomMessage(previous, 'player_left', {player_id: previous, reason: 'host_transfer'});
                }
                room.host = messageSender;
                this.is_host = messageSender === main_crypto.public_key;
                if (game_logic.game_settings) game_logic.game_settings.host = messageSender;
                p2p_connection.resumePeerRecoveries(messageSender);
                if (!this.is_host && p2p_connection.checkDataChannel(messageSender)) main_signaling.disconnectGuest();
                if (this.is_host && this.is_lobby) {
                    for (const id of Object.keys(room.players)) {
                        if (id !== messageSender && !p2p_connection.checkDataChannel(id)) p2p_connection.watchLobbyPeer(id, room);
                    }
                }
                main_signaling.finishMatch();
                ui_functional.roomSettings(room);
                ui_functional.updateButtons(game_logic.is_game ? 'game' : this.is_host ? 'is_host' : 'not_host');
                ui_functional.updatePlayersPanel('host_changed');
                return true;
            }

            case "game_ready": {
                const {player_id: playerId, ready, roster} = data ?? {};
                if (!this.is_lobby || !room.players[playerId] || typeof ready !== 'boolean' ||
                    (messageSender !== room.host && !(this.is_host && messageSender === playerId))) return false;
                if (roster !== Object.keys(room.players).sort().join(',')) {
                    if (this.is_host && messageSender === playerId) {
                        this.traceReady(playerId, 'roster mismatch');
                        await main_signaling.sendLobbyRoster(room, playerId, true);
                    }
                    return false;
                }
                if (playerId === main_crypto.public_key && !this.is_host) {
                    if (ready) {
                        if (!this.pendingReady?.sent || data.request_id !== this.pendingReady.id) return false;
                        if (Object.keys(room.players).some(peer => peer !== playerId && !p2p_connection.checkDataChannel(peer))) {
                            await this.setReady(false);
                            return false;
                        }
                        this.traceReady(room.host, 'confirmed');
                        this.pendingReady.finish(true);
                    } else {
                        if (data.request_id) return true;
                        this.cancelReadyRequest();
                    }
                }
                this.game_ready[playerId] = ready;
                ui_functional.updatePlayersPanel('ready', {player_id: playerId});
                if (this.is_host && messageSender === playerId) {
                    this.traceReady(playerId, ready ? 'accepted' : 'cleared');
                    await this.sendReadiness(room, data);
                }
                break;
            }

            case "init_game_start": {
                const {settings, sig} = data;
                if (game_logic.is_game || messageSender !== room.host || settings?.room_id !== room.room_id ||
                    settings.host !== messageSender || !settings.game_id || game_logic.lastGameId === settings.game_id ||
                    !settings.players?.[main_crypto.public_key] || !/^[0-9a-f]{128}$/.test(sig)) return false;
                const hash = main_crypto.sha256(new TextEncoder().encode(JSON.stringify(['mafiachess/start/v2', settings])));
                if (!await main_crypto.secp.verifyAsync(hexToBytes(sig), hash, hexToBytes(this.server_key_hex), {prehash: false}) ||
                    this.room_settings !== room || messageSender !== room.host || game_logic.is_game ||
                    game_logic.lastGameId === settings.game_id) return false;
                room.status = 'game';
                room.game_id = settings.game_id;
                game_logic.lastGameId = settings.game_id;
                game_logic.game_settings = structuredClone(settings);
                game_logic.startGame().catch(console.error);
                break;
            }

            case "game_over":
                if (!this.is_host || !packet || room.game_id !== data?.game_id || room.room_id !== data.room_id) return;
                return main_signaling.socketEmit('game_over', {report: packet});

            case "match_closed":
                if (messageSender === room.host && data?.game_id === room.game_id &&
                    main_signaling.pendingGameOver?.game_id === data.game_id) main_signaling.pendingGameOver = null;
                return;

            case "room_connection_replaced":
                if (room.status === 'lobby' && messageSender === room.host && data.player_id === main_crypto.public_key) {
                    await main_signaling.handlers.session_replaced();
                }
                break;

            case "phase_vote":
            case "phase_vote_request":
                return main_consensus.phaseVote(messageSender, data, messageName === 'phase_vote_request', packet);

            case "phase_vote_replay":
                if (!game_logic.is_game || !Array.isArray(data) || data.length > 14) return;
                for (const ballot of data) {
                    if (ballot?.type !== 'room_message' || ballot.message_name !== 'phase_vote' ||
                        ballot.identificators?.room_id !== room.room_id || !await main_crypto.verifyMessage(ballot) ||
                        this.room_settings !== room) continue;
                    main_consensus.phaseVote(ballot.sender, ballot.data, false, ballot);
                }
                return;

            case "game_packet_request": {
                if (data.game_id !== room.game_id || !Array.isArray(data.hashes) || data.hashes.length > 14) return;
                const packets = [...new Set(data.hashes)]
                    .map(hash => main_consensus.packets.get(hash))
                    .filter(packet => packet?.identificators.game_id === data.game_id);
                if (packets.length) return p2p_connection.roomMessage('game_packets', {game_id: data.game_id, packets}, messageSender);
                return;
            }

            case "game_packets":
                if (!game_logic.is_game || data.game_id !== room.game_id || !Array.isArray(data.packets) || data.packets.length > 14) return;
                for (const original of data.packets) {
                    if (original?.type === 'game_message' && original.identificators?.game_id === data.game_id &&
                        await main_crypto.verifyMessage(original) && this.room_settings === room) {
                        await p2p_connection.receiveGamePacket(original);
                    }
                }
                return;

            case "player_reconnect":
                if (messageSender !== room.host || !room.players[data.player_id]) return;
                if (data.player_id !== main_crypto.public_key) {
                    if (room.status === 'lobby') p2p_connection.closePeer(data.player_id, true, 'guest reconnected in lobby');
                } else if (!game_logic.is_game && room.status === 'lobby') {
                    await ui_functional.showScreen('roomLobby', {mode: 'lobby'});
                } else if (!game_logic.is_game) {
                    main_signaling.restoreMatch().catch(console.error);
                }
                break;

            case "state_request":
                if (data.game_id === room.game_id && typeof data.request === 'string' && data.request.length === 36) {
                    const state = await game_logic.stateControl('get');
                    if (state) await p2p_connection.roomMessage('state_snapshot', {request: data.request, state}, messageSender);
                }
                break;

            case "state_snapshot": {
                const restore = this.pendingGameState;
                if (!restore || data.request !== restore.request || !restore.players.includes(messageSender) ||
                    data.state?.game_id !== room.game_id || !Array.isArray(data.state.checkpoints) ||
                    data.state.checkpoints.length > 12) return;
                const now = Date.now();
                restore.reports.set(messageSender, data.state.checkpoints.map(report => ({...report,
                    choiceDeadline: Number.isSafeInteger(report?.remainingMs) && report.remainingMs >= 0
                        ? now + report.remainingMs : null
                })));
                await game_logic.stateControl('restore', restore);
                break;
            }

            default:
                console.warn("Unknown message:", messageName);
                break;
        }

        return true;
    }
}

class GameLogic {

    constructor() {
        this.is_game = false;
        this.is_out = false;
        this.game_settings = null;
        this.timer = null;

        this.received_data = new Set();
        this.extra_time = new Set();
        this.kick_player = {};
        this.queuePromise = [];
        this.queueResolve = [];
        this.queueReject = [];

        this.poolPromise = {};
        this.poolResolve = {};
        this.poolReject = {};
        this.history = {};
        this.signedInputs = {};
        this.outbox = {};
    }

    phaseKey(round = this.current_round, stage = this.stage_index, step = this.message_index, attempt = this.encryptedVote?.key) {
        return [round, stage, step].join(':') + (attempt ? ':' + attempt : '');
    }

    async phaseController(action, data = 'done') {
        if (!this.is_game && ['start', 'queue_open', 'pool_open'].includes(action)) throw new Error('The match has ended.');
        switch (action) {

            case 'start':
                if (this.stagePromise) await this.stagePromise;
                if (!this.is_game) throw new Error('The match has ended.');
                if (data?.stage_index !== undefined) this.stage_index = data.stage_index;
                else this.stage_index += 1;
                this.message_index = 0;
                const round = this.current_round;
                for (const journal of [this.history, this.signedInputs]) {
                    for (const key of Object.keys(journal)) {
                        if (Number(key.split(':')[0]) < round - 1) delete journal[key];
                    }
                }
                this.stagePromise = new Promise(resolve => { this.stageResolve = resolve; });
                if (!this.restoring) {
                    this.outbox = {};
                    this.outboxPackets = {};
                    this.pendingReveal = null;
                    this.checkpoint = {
                        game_id: this.game_settings.game_id, round, stage: this.stage_index, attempt: this.encryptedVote?.key,
                        choiceDeadline: CHOICE_STAGES.includes(this.stage_index)
                            ? Date.now() + this.stages[this.stage_index].messages[0].time : null,
                        players: this.game_settings.players, game_field: this.game_field,
                        role_distribution: this.role_distribution, role_shares: this.role_shares,
                        my_role_text: this.my_role_text, mafiaAllies: this.mafiaAllies,
                        dz_cell: this.dz_cell, arrested: this.arrested, is_out: this.is_out, out_players: this.out_players
                    };
                    this.checkpoint = structuredClone(this.checkpoint);
                    await this.saveCheckpoint();
                }
                this.restoring = false;
                /** @type {Snapshot} */
                const snapshot = Object.fromEntries([
                    'game_id', 'round', 'stage', 'attempt', 'players', 'game_field',
                    'role_distribution', 'role_shares', 'dz_cell', 'arrested', 'out_players'
                ].map(key => [key, this.checkpoint[key]]));
                this.publicCheckpoints = [...(this.publicCheckpoints ?? []).slice(-3), snapshot];
                if (!this.is_game) throw new Error('The match has ended.');
                break;

            case 'queue_open':
                if (this.queuePromise.length) await this.phaseController('queue_close');
                this.processing = new Set();
                const q_settings = this.stages[this.stage_index].messages[this.message_index];
                for (let i = 0; i < data.players.length; i++) {
                    this.queuePromise[i] = new Promise((resolve, reject) => {
                        this.queueResolve[i] = async (value) => {
                            this.received_data.add(data.players[i]);
                            if (this.received_data.size < data.players.length) this.gameTimer(q_settings.time, [data.players[i + 1]]);
                            resolve(value);
                        };
                        this.queueReject[i] = reject;
                    });
                    this.queuePromise[i].catch(() => {});
                }
                this.gameTimer(q_settings.time, [data.players[0]]);
                this.phaseController('replay').catch(console.error);
                
                break;

            case 'queue_close':
                if (this.timer) clearTimeout(this.timer);
                clearInterval(this.setupRetryTimer);
                if (ui_functional.timer_interval) clearInterval(ui_functional.timer_interval);
                for (const reject of this.queueReject) reject?.(new Error('queue closed'));
                if (this.received_data.size) this.received_data.clear();
                [this.queuePromise, this.queueResolve, this.queueReject] = [[], [], []];
                this.processing = null;
                this.message_index ++;
                
                break;

            case 'pool_open':
                this.processing = new Set();
                const p_settings = this.stages[this.stage_index].messages[this.message_index];
                this.poolVerification = data.verification_values;
                this.poolValues = {};
                for (const player of data.players) {
                    this.poolPromise[player] = new Promise((resolve, reject) => {
                        this.poolResolve[player] = (value) => {
                            if (data.verification_values) {
                                if (value?.verification_values !== data.verification_values?.[player]) {
                                    reject(new Error(`invalid ${p_settings.name} pool data ${player}`));
                                    return;
                                }
                            }
                            delete value?.verification_values;
                            this.received_data.add(player);
                            this.poolValues[player] = value;
                            resolve(value);
                        };
                        this.poolReject[player] = reject;
                    });
                    this.poolPromise[player].catch(() => {});
                }
                const deadline = this.message_index === 0 && CHOICE_STAGES.includes(this.stage_index)
                    ? this.checkpoint.choiceDeadline : null;
                this.gameTimer(Number.isFinite(deadline) ? deadline - Date.now() : p_settings.time, data.players);
                this.phaseController('replay').catch(console.error);
                
                break;

            case 'pool_close':
                if (this.timer) clearTimeout(this.timer);
                clearInterval(this.setupRetryTimer);
                if (ui_functional.timer_interval) clearInterval(ui_functional.timer_interval);
                for (const reject of Object.values(this.poolReject)) reject?.(new Error('pool closed'));
                if (this.received_data.size) this.received_data.clear();
                [this.poolPromise, this.poolResolve, this.poolReject] = [{}, {}, {}];
                this.processing = null;
                this.message_index ++;
                
                break;

            case 'replay': {
                const key = this.phaseKey();
                const message = this.stages?.[this.stage_index]?.messages[this.message_index]?.name;
                const entries = Object.entries(this.history[key] || {});
                await Promise.all(entries.filter(([sender]) => sender !== main_crypto.public_key)
                    .map(([sender, value]) => this.gameMessage(sender, message, value)));
                break;
            }

            case 'end':
                if (this.timer) clearTimeout(this.timer);
                clearInterval(this.setupRetryTimer);
                if (ui_functional.timer_interval) clearInterval(ui_functional.timer_interval);
                if (this.queuePromise.length) await this.phaseController('queue_close');
                if (Object.keys(this.poolPromise).length) await this.phaseController('pool_close');
                this.stageResolve?.('done');
                this.stageResolve = null;
                this.stagePromise = null;
                main_consensus.prune(this.game_settings?.game_id, this.current_round - 1);
                this.kick_player = {};
                this.extra_time.clear();
                
                break;
        
            default:
                console.error('unknown action', action);
                
                break;
        }
    }

    gameTimer(time, senders){
        if (this.timer) clearTimeout(this.timer);
        clearInterval(this.setupRetryTimer);
        if (this.stage_index <= GAME_STAGE.MAFIA_CONNECT) {
            this.setupRetryTimer = setInterval(() => {
                if (this.is_game && senders.some(peer => !this.received_data.has(peer))) {
                    p2p_connection.replaySetupInputs().catch(console.error);
                }
            }, 4000);
        }
        if (ui_functional.timer_interval) clearInterval(ui_functional.timer_interval);
        this.phaseDeadline = Date.now() + time;
        this.timer = setTimeout(() => {
            for (const sender of senders) {
                if (this.received_data.has(sender)) continue;
                const error = new Error('Timeout waiting for player ' + sender);
                this.queueReject[Object.keys(this.game_settings?.players || {}).sort().indexOf(sender)]?.(error);
                this.poolReject[sender]?.(error);
            }
        }, time + 30000);
        ui_functional.updateGameInfo({
            current_round: this.current_round, stage: this.stages[this.stage_index]?.name,
            stage_index: this.stage_index, message_index: this.message_index, my_role_text: this.my_role_text
        }, time);
    }

    async gameMessage(sender, messageName, data) {
        if (!this.game_settings?.players) return;
        const players_list = Object.keys(this.game_settings.players).sort();
        if (!players_list.includes(sender)) return;
        const stageMessage = this.stages?.[this.stage_index]?.messages[this.message_index]?.name;
        const phase = this.processing;
        if (!['kick_player', 'extra_time', 'leave_game'].includes(messageName)) {
            if (!data || messageName !== stageMessage || this.received_data.has(sender) || (!this.poolResolve[sender] && !this.queuePromise.length)) return;
            if (this.encryptedVote?.failed.size) return;
            const key = this.phaseKey();
            if (!this.processing || this.processing.has(sender)) return;
            this.processing.add(sender);
            (this.history[key] ??= {})[sender] = data;
        }

        switch (messageName) {

            case "shuffle_and_reencryption":
                if (this.received_data.has(sender)) return;
                const index = players_list.indexOf(sender);
                try {
                    const deck = index === 0 ? this.open_deck : await this.queuePromise[index - 1];
                    if (!this.is_game || this.processing !== phase) return;
                    const key = main_crypto.aggregatePublicKeys(players_list);
                    const context = `${this.game_settings.game_id}_${this.current_round}_${this.stage_index}_${sender}`;
                    const shuffleResult = await game_functional.shuffleAndReencrypt(sender, data, deck, key, context);
                    if (this.processing === phase) this.queueResolve[index]?.(shuffleResult);
                } catch (error) {
                    if (!this.is_game || this.processing !== phase) return;
                    this.queueReject[index]?.(new Error(`Invalid ${this.stages[this.stage_index].name} shuffle from ${sender}: ${error.message}`));
                    await this.phaseController('end');
                }
                break;
            
            case "decryption_shares":
            case "vote_decision":
            case "commit":
            case "reveal": {
                let value;
                try {
                    value = await this.verifyPoolInput(sender, messageName, data, players_list);
                } catch (error) {
                    if (!this.is_game || this.processing !== phase) return;
                    this.poolReject[sender]?.(error);
                    if (this.stage_index < 2) {
                        await this.playerOut(sender, 'technical');
                        await this.phaseController('end');
                    }
                    break;
                }
                if (this.processing !== phase || !this.poolResolve[sender]) break;
                this.poolResolve[sender](value);
                if (!this.restoring && this.message_index === 0 &&
                    (messageName === 'commit' && this.stage_index === GAME_STAGE.MOVEMENT ||
                     messageName === 'vote_decision' && [GAME_STAGE.ACTION, GAME_STAGE.VOTE].includes(this.stage_index))) {
                    ui_functional.playBoardDecision(sender);
                }
                break;
            }

            case "connect_pk":
                if (this.received_data.has(sender)) return;
                try {
                    const cypher_pk_data = await game_functional.cypherPKDeck(sender, data);
                    if (this.processing === phase) this.poolResolve[sender]?.(cypher_pk_data);
                } catch {
                    if (!this.is_game || this.processing !== phase) return;
                    this.playerOut(sender, 'technical');
                    this.poolReject[sender]?.(new Error(`invalid ${this.stages[this.stage_index].name} cypher pk data ${sender}`));
                    await this.phaseController('end');
                }
                break;

            case "connect_ecdh":
                if (this.received_data.has(sender)) return;
                try {
                    const {connect_ecdh} = data;
                    if (typeof connect_ecdh !== 'string' || !/^[0-9a-f]{64}$/.test(connect_ecdh)) {
                        throw new Error('Invalid Mafia recognition tag.');
                    }
                    if (this.processing === phase) this.poolResolve[sender]?.({connect_ecdh});
                } catch {
                    if (!this.is_game || this.processing !== phase) return;
                    this.playerOut(sender, 'technical');
                    this.poolReject[sender]?.(new Error(`invalid ${this.stages[this.stage_index].name} ecdh data ${sender}`));
                }
                break;

            case "kick_player":
                if (this.kick_player[data]?.has(sender)) return;
                if (players_list.includes(data)) {
                    this.kick_player[data] ??= new Set();
                    this.kick_player[data]?.add(sender);
                    if (this.kick_player[data]?.size/players_list.length*100 >= 66) await this.playerOut(data, 'technical');
                }

                break;

            case "extra_time":
                if (![4, 5, 6].includes(this.stage_index) || this.message_index !== 0 || !Object.keys(this.poolPromise).length) return;
                if (this.extra_time.has(sender)) return;
                else this.extra_time.add(sender);
                if (this.extra_time.size/players_list.length*100 >= 66) {
                    const left = Math.max(0, this.phaseDeadline - Date.now()) + 15000;
                    const senders = this.queuePromise.length
                        ? [players_list[this.received_data.size]].filter(Boolean)
                        : Object.keys(this.poolPromise).filter(p => this.poolResolve[p] && !this.received_data.has(p));
                    this.extra_time.clear();
                    if (senders.length) {
                        this.gameTimer(left, senders);
                        this.checkpoint.choiceDeadline = this.phaseDeadline;
                        await this.saveCheckpoint();
                    }
                }

                break;

            case "leave_game":
                this.playerOut(sender, 'technical');  
                break;

            default:
                console.warn("Unknown message");
                break;
        }

        return true;
    }

    async verifyPoolInput(sender, name, data, players) {
        if (name === 'commit') {
            if (!/^[0-9a-f]{64}$/.test(data.commit)) throw new Error('Invalid commitment.');
            return data;
        }
        if (name === 'reveal') return game_functional.revealsCheck(data.reveal, this.commits?.[sender]);
        if (name === 'vote_decision') {
            const expected = this.poolVerification?.[sender];
            if (expected) {
                const [range, length, ...branches] = JSON.parse(expected);
                if (!Array.isArray(data.vector) || data.vector.length !== length ||
                    JSON.stringify(data.branches) !== JSON.stringify(branches) ||
                    JSON.stringify(data.vector.flatMap((cell, i) => cell === 0 ? [] : [i])) !== JSON.stringify(range)) {
                    throw new Error('Invalid vote range or proof branches.');
                }
            }
            const context = ['vote-decision', this.game_settings.game_id, this.current_round, this.stage_index, sender];
            if (this.encryptedVote) context.push(this.encryptedVote.key);
            return game_functional.voteSum(data.vector, data.sum_proof, this.role_distribution[players.indexOf(sender)],
                main_crypto.aggregatePublicKeys(players), context.join('-'), data.branches);
        }
        const deck = this.stage_index === GAME_STAGE.ROLE_DISTRIBUTION ? this.role_distribution : this.cypher_deck;
        const shares = await game_functional.decryptionShares(deck, sender, data);
        if (this.stage_index !== GAME_STAGE.ROLE_DISTRIBUTION && deck.some((card, i) => card.c1 !== '00' && !shares.decryption_shares[i])) {
            throw new Error('Missing decryption share.');
        }
        return shares;
    }

    async collectPool(players, strict = false) {
        const attempt = this.encryptedVote;
        const {game_id} = this.game_settings;
        const {current_round: round, stage_index: stage, message_index: step, processing} = this;
        const name = this.stages[stage].messages[step].name;
        const phase = this.phaseKey();
        const scope = {game_id, round, stage, step, roster: players.join(',')};
        const key = Object.values(scope).join(':');
        const own = main_crypto.public_key;
        const current = () => this.is_game && this.processing === processing && !attempt?.failed.size;

        let settled = false;
        Promise.allSettled(players.map(player => this.poolPromise[player])).then(() => { settled = true; });
        let retryAt = Date.now() + 2500;
        let requestIndex = Math.max(0, players.indexOf(own));
        let voted = false;

        while (current()) {
            if (settled && !voted && players.includes(own)) {
                voted = true;
                const missing = players.filter(id => !this.received_data.has(id));
                const unavailable = strict ? missing.filter(id => id !== own && !p2p_connection.checkDataChannel(id)) : [];
                const failed = strict ? (unavailable.length ? unavailable : missing) : [];
                const hashes = failed.length ? [] : players.map(id => {
                    const packet = this.signedInputs[phase]?.[id];
                    if (!packet || !this.received_data.has(id)) return null;
                    const hash = main_consensus.packetHash(packet);
                    main_consensus.packets.set(hash, packet);
                    return hash;
                });
                const vote = {...scope, failed, hashes};
                p2p_connection.roomMessage('phase_vote', vote).catch(console.error);
            }

            const votes = main_consensus.phaseVotes.get(key);
            const decision = main_consensus.phaseDecision(votes, players);
            const missingHashes = [];
            if (decision) {
                if (decision.failed.length) {
                    for (const player of decision.failed) attempt.failed.add(player);
                    return;
                }
                const packets = decision.hashes.flatMap((hash, index) => {
                    if (!hash) return [];
                    const player = players[index];
                    const local = this.signedInputs[phase]?.[player];
                    const packet = main_consensus.packets.get(hash) ?? (local && main_consensus.packetHash(local) === hash ? local : null);
                    if (!packet) missingHashes.push(hash);
                    return packet ? [[player, packet, hash]] : [];
                });
                if (!missingHashes.length) {
                    const values = await Promise.all(packets.map(async ([player, packet, hash]) => {
                        if (packet.sender !== player || packet.type !== 'game_message' || packet.message_name !== name ||
                            packet.identificators?.game_id !== game_id ||
                            this.phaseKey(packet.identificators.round, packet.identificators.stage, packet.identificators.step,
                                packet.identificators.attempt ?? '') !== phase) throw new Error('Invalid phase packet.');
                        const local = this.signedInputs[phase]?.[player];
                        if (this.received_data.has(player) && local &&
                            (local === packet || main_consensus.packetHash(local) === hash)) return this.poolValues[player];
                        const value = await this.verifyPoolInput(player, name, packet.data, players);
                        if (this.poolVerification && value.verification_values !== this.poolVerification[player]) {
                            throw new Error('Invalid phase vote.');
                        }
                        return value;
                    }));
                    if (!current()) return;
                    return Object.fromEntries(packets.map(([player, packet, hash], index) => {
                        (this.history[phase] ??= {})[player] = packet.data;
                        (this.signedInputs[phase] ??= {})[player] = packet;
                        main_consensus.packets.set(hash, packet);
                        return [player, values[index]];
                    }));
                }
            }
            if (Date.now() > this.phaseDeadline + 55000) throw new Error('Players could not agree on the phase.');
            if (Date.now() >= retryAt) {
                retryAt = Date.now() + 4000;
                const peers = players.filter(id => id !== own && p2p_connection.checkDataChannel(id));
                if (peers.length) {
                    const voters = missingHashes.length ? peers.filter(id => votes?.get(id)?.resultKey === decision.resultKey) : [];
                    const sources = voters.length ? voters : peers;
                    const peer = sources[requestIndex++ % sources.length];
                    const request = missingHashes.length
                        ? p2p_connection.roomMessage('game_packet_request', {game_id, hashes: missingHashes}, peer)
                        : p2p_connection.roomMessage('phase_vote_request', {...scope, seen: [...(votes?.keys() ?? [])]}, peer);
                    request.catch(console.error);
                }
                const packet = this.outboxPackets?.[step];
                if (packet && !this.received_data.has(own)) {
                    p2p_connection.consensusMessage(packet, main_consensus.packetHash(packet)).catch(console.error);
                }
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    async playerOut(player, type, reason = type === 'technical' ? 'Left the match' : 'Eliminated') {
        if (!player || !this.game_settings?.players) return;
        if (!this.game_settings.players[player]) return;
        const players_list = Object.keys(this.game_settings.players).sort();
        const coords = game_functional.findPlayerCoords(player, this.game_field);
        const profile = this.game_settings.players[player];

        if (type === 'technical') {
            if (this.encryptedVote) {
                const attempt = this.encryptedVote;
                attempt.failed.add(player);
                (this.history[this.phaseKey(this.current_round, attempt.stage, 'out', '')] ??= {})[player] = true;
                ui_functional.pickResolve?.(null);
                for (const reject of Object.values(this.poolReject)) reject(new Error('Encrypted vote interrupted.'));
            }
            if (player === main_crypto.public_key) {
                await this.stopMatch();
                return;
            } else {
                const entry = p2p_connection.peers.get(player);
                if (this.encryptedVote && entry) {
                    // Let the signed failure votes already queued on this channel reach the departing player.
                    setTimeout(() => {
                        if (p2p_connection.peers.get(player) === entry) p2p_connection.closePeer(player, true, 'player removed during encrypted vote');
                    }, 500);
                } else {
                    p2p_connection.closePeer(player, true, 'player removed from match');
                }
                menu_functional.removedRoomPlayers.add(player);
                if (menu_functional.room_settings) {
                    delete menu_functional.room_settings.players[player];
                    if (menu_functional.room_settings.host === player) {
                        menu_functional.room_settings.host = this.game_settings.host = null;
                        ui_functional.updateButtons('game_be_host');
                    }
                }
            }
        } else {
            if (player === main_crypto.public_key) {
                this.is_out = true;
            }
        }
        if (coords && this.game_field?.cells) this.game_field.cells[coords.x][coords.y] = null;

        const index = players_list.indexOf(player);
        if (index === -1) return;
        (this.out_players ??= []).push({id: player, name: profile.name, avatar: profile.avatar, reason, round: this.current_round});
        delete this.game_settings.players[player];
        if (this.role_distribution && this.role_shares) {
            for (let i = 0; i < players_list.length; i++) {
                if (i === index) continue;
                const sh = this.role_shares?.[index]?.[i];
                if (!sh || !this.role_distribution[i]) continue;
                this.role_distribution[i].c2 = (main_crypto.secp.Point.fromHex(this.role_distribution[i].c2)
                    .subtract(main_crypto.secp.Point.fromHex(sh))).toHex(true);
            }
            this.role_distribution?.splice(index, 1);
            if (this.role_shares?.splice(index, 1))
                for (const row of this.role_shares) row.splice(index, 1);
        }

        this.queueReject?.[index]?.(new Error(`Player out of the game: ${player}`));
        this.poolReject?.[player]?.(new Error(`Player out of the game: ${player}`));
        delete this.kick_player[player];

        if (type === 'technical') {
            ui_functional.showToast(t('{name} left the match.', {name: profile.name || t('A player')}), 'warning');
            ui_functional.updateGameBoard({remove: coords});
        }
        for (const peerId of p2p_connection.audioElements.keys()) p2p_connection.mutePeer(peerId);
        if (this.is_out) ui_functional.switchToOutMode();
        else ui_functional.updatePlayersInfo(this.game_settings.players);
    }

    async stopMatch() {
        if (!this.is_game || this.leaving) return;
        this.leaving = true;
        this.is_game = false;
        ui_functional.pickResolve?.(null);
        main_consensus.prune(null, Infinity);
        await this.phaseController('end');
    }

    async leaveGame() {
        await this.stopMatch();
        await this.matchRun;
    }

    async saveCheckpoint() {
        if (!this.is_game || !this.checkpoint) return;
        const save = {...this.checkpoint, room_id: this.game_settings.room_id, outbox: {...this.outbox},
            packets: {...this.outboxPackets}, reveal: this.pendingReveal};
        const write = (this.checkpointWrite ?? Promise.resolve()).then(() => main_crypto.saveKey('game_checkpoint', save));
        this.checkpointWrite = write;
        if (!await write) throw new Error('The match could not be saved on this device.');
    }

    async stateControl(type, data = null, preserveSave = false) {
        if (type === 'get') {
            if (!this.is_game) return null;
            const game_id = this.game_settings.game_id;
            const checkpoints = (this.publicCheckpoints ?? []).map(snapshot => {
                const prefix = [snapshot.round, snapshot.stage, ''].join(':');
                const inputs = Object.fromEntries(Object.entries(this.signedInputs).filter(([key]) => key.startsWith(prefix)));
                const current = snapshot.round === this.current_round && snapshot.stage === this.stage_index &&
                    snapshot.attempt === this.checkpoint?.attempt && this.message_index === 0;
                const remainingMs = CHOICE_STAGES.includes(snapshot.stage)
                    ? current && Number.isFinite(this.checkpoint?.choiceDeadline)
                        ? Math.max(0, this.checkpoint.choiceDeadline - Date.now()) : 0
                    : undefined;
                return {snapshot, inputs, remainingMs};
            });
            return structuredClone({game_id, checkpoints});
        }
        if (type === 'restore') {
            const room = menu_functional.room_settings;
            if (this.is_game || menu_functional.pendingGameState !== data) return;
            const groups = new Map();
            const canonical = value => JSON.stringify(value, (_key, item) =>
                item && typeof item === 'object' && !Array.isArray(item)
                    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
            for (const [sender, checkpoints] of data.reports) {
                for (const report of checkpoints) {
                    const snapshot = report?.snapshot;
                    if (!snapshot?.players || Array.isArray(snapshot.players) || typeof snapshot.players !== 'object') continue;
                    const players = Object.keys(snapshot.players).sort();
                    const cells = snapshot?.game_field?.cells;
                    if (snapshot?.game_id !== room.game_id || !Number.isInteger(snapshot.round) ||
                        snapshot.round < 0 || !GAME_STAGE_ORDER.includes(snapshot.stage) ||
                        players.length > 14 || !players.every(id => Object.hasOwn(room.players, id)) ||
                        !Array.isArray(cells) || cells.length !== 8 ||
                        cells.some(row => !Array.isArray(row) || row.length !== 8) ||
                        JSON.stringify(cells.flat().filter(Boolean).sort()) !== JSON.stringify(players) ||
                        ([2, 3, 5, 6, 7, 8, 9].includes(snapshot.stage) && snapshot.attempt !== players.join(',')) ||
                        (snapshot.stage >= 2 && (snapshot.role_distribution?.length !== players.length ||
                            snapshot.role_shares?.length !== players.length ||
                            !snapshot.role_shares.every(row => Array.isArray(row) && row.length === players.length)))) continue;
                    const key = canonical(snapshot);
                    if (!groups.has(key)) groups.set(key, new Map());
                    groups.get(key).set(sender, report);
                }
            }
            const rank = snapshot => [snapshot.round, GAME_STAGE_ORDER.indexOf(snapshot.stage), 14 - Object.keys(snapshot.players).length];
            const compare = (a, b) => {
                const [ar, as, ap] = rank(a);
                const [br, bs, bp] = rank(b);
                return ar - br || as - bs || ap - bp;
            };
            const eligible = [...groups.values()].filter(group => group.size > data.players.length / 2 &&
                (data.checkpoint?.my_role_text || group.values().next().value.snapshot.stage === GAME_STAGE.ROLE_DISTRIBUTION) &&
                (!data.checkpoint || compare(group.values().next().value.snapshot, data.checkpoint) >= 0));
            eligible.sort((a, b) => compare(b.values().next().value.snapshot, a.values().next().value.snapshot));
            if (!eligible.length) return;
            const group = eligible[0];
            const {snapshot} = group.values().next().value;
            const own = main_crypto.public_key;
            if (Object.hasOwn(snapshot.players, own) && !Object.keys(snapshot.players).every(id =>
                id === own || p2p_connection.checkDataChannel(id))) return;

            const game_id = room.game_id;
            const history = {}, inputs = {};
            const candidates = new Map();
            for (const [voter, report] of group) {
                for (const [key, packets] of Object.entries(report.inputs ?? {})) {
                    for (const [sender, packet] of Object.entries(packets ?? {})) {
                        const ids = packet?.identificators;
                        if (packet?.type !== 'game_message' || packet.sender !== sender || !snapshot.players[sender] ||
                            ids?.game_id !== game_id || ids.round !== snapshot.round || ids.stage !== snapshot.stage ||
                            (ids.attempt ?? '') !== (snapshot.attempt ?? '') ||
                            !Number.isInteger(ids.step) || ids.step < 0 || ids.step > 5 ||
                            key !== this.phaseKey(ids.round, ids.stage, ids.step, ids.attempt ?? '')) continue;
                        const slot = key + ':' + sender;
                        if (!candidates.has(slot)) candidates.set(slot, new Map());
                        candidates.get(slot).set(voter, packet);
                    }
                }
            }
            for (const [slot, reports] of candidates) {
                const packet = main_consensus.majority(reports.values(), data.players.length, canonical);
                if (packet && await main_crypto.verifyMessage(packet)) {
                    const key = slot.slice(0, slot.lastIndexOf(':'));
                    (inputs[key] ??= {})[packet.sender] = packet;
                    (history[key] ??= {})[packet.sender] = packet.data;
                }
            }
            if (this.is_game || menu_functional.pendingGameState !== data) return;
            menu_functional.pendingGameState = null;
            const deadlines = [...group.values()].map(report => report.choiceDeadline).filter(Number.isFinite).sort((a, b) => a - b);
            const choiceDeadline = deadlines.length > data.players.length / 2 ? deadlines[Math.floor((deadlines.length - 1) / 2)] : null;
            return this.stateControl('set', {game_id, snapshot, history, inputs, choiceDeadline});
        }
        if (type !== 'set') return;
        if (!data) {
            this.is_game = false;
            ui_functional.pickResolve?.(null);
            await this.phaseController('end');
            this.phaseDeadline = null;
            this.is_out = false;
            const gameId = this.game_settings?.game_id;
            this.game_settings = null;
            this.history = {};
            this.signedInputs = {};
            this.outbox = {};
            this.outboxPackets = {};
            this.checkpoint = null;
            this.publicCheckpoints = [];
            this.pendingReveal = null;
            this.encryptedVote = null;
            this.game_field = this.open_deck = this.cypher_deck = this.connect_pk = this.connect_ecdh = this.commits = null;
            this.role_distribution = this.role_shares = this.my_role_text = this.dz_cell = null;
            this.mafiaAllies = [];
            this.arrested = [];
            this.out_players = [];
            this.poolValues = this.poolVerification = null;
            const finished = this.game_result && !this.leaving;
            main_consensus.prune(finished ? gameId : null, finished ? this.current_round - 1 : Infinity);
            await this.checkpointWrite;
            this.checkpointWrite = null;
            if (preserveSave || menu_functional.sessionReplaced) return;
            if (gameId) await main_crypto.clearGameSave(gameId);
            menu_functional.current_room_id = null;
            return;
        }
        if (this.is_game) return;

        const room = menu_functional.room_settings;
        let checkpoint = await main_crypto.checkStoredKey('game_checkpoint');
        if (!room || menu_functional.room_settings !== room) return;
        if (checkpoint?.game_id !== data.game_id && data.snapshot?.stage === 0 &&
            data.snapshot.players?.[main_crypto.public_key] && room.game_id === data.game_id) {
            this.game_settings = {...structuredClone(room), players: structuredClone(data.snapshot.players)};
            this.history = data.history || {};
            this.signedInputs = data.inputs || {};
            this.lastGameId = data.game_id;
            clearTimeout(menu_functional.restoreTimer);
            menu_functional.restoreTimer = null;
            this.startGame().catch(console.error);
            return;
        }
        if (checkpoint?.game_id !== data.game_id || (room.game_id && room.game_id !== data.game_id)) {
            clearTimeout(menu_functional.restoreTimer);
            menu_functional.restoreTimer = null;
            menu_functional.resetRoomData();
            await ui_functional.showScreen('mainMenu');
            ui_functional.showToast('The saved match could not be restored on this device.');
            return;
        }
        const saved = checkpoint.outbox === undefined ? await main_crypto.checkStoredKey('game_outbox') : null;
        if (this.is_game || menu_functional.room_settings !== room) return;
        const snapshot = data.snapshot;
        const own = main_crypto.public_key;
        if (snapshot.out_players?.some(player => player.id === own && player.reason === 'Left the match')) {
            menu_functional.resetRoomData();
            await main_crypto.clearGameSave(data.game_id);
            menu_functional.current_room_id = null;
            await ui_functional.showScreen('mainMenu');
            ui_functional.showToast('You cannot return to this match with the saved state.', 'warning');
            return;
        }
        const samePhase = snapshot.round === checkpoint.round && snapshot.stage === checkpoint.stage &&
            snapshot.attempt === checkpoint.attempt;
        checkpoint = {...checkpoint, ...snapshot, is_out: !snapshot.players[own],
            choiceDeadline: data.choiceDeadline ?? (samePhase ? checkpoint.choiceDeadline : null),
            ...(samePhase ? {} : {outbox: {}, packets: {}, reveal: null})};
        this.history = data.history || {};
        this.signedInputs = data.inputs || {};
        room.game_id = data.game_id;
        this.checkpoint = checkpoint;
        this.lastGameId = data.game_id;
        const sameAttempt = saved?.game_id === data.game_id && saved.round === checkpoint.round &&
            saved.stage === checkpoint.stage && saved.attempt === checkpoint.attempt;
        this.outbox = checkpoint.outbox ?? (sameAttempt ? saved.messages : {});
        this.outboxPackets = checkpoint.packets ?? {};
        this.pendingReveal = checkpoint.reveal ?? (sameAttempt ? saved.reveal : null);
        this.game_settings = {...structuredClone(room), players: structuredClone(checkpoint.players), game_id: data.game_id};
        clearTimeout(menu_functional.restoreTimer);
        menu_functional.restoreTimer = null;
        this.startGame(checkpoint).catch(console.error);
    }

    startGame(checkpoint = null) {
        if (this.matchRun) return this.matchRun;
        this.matchRun = this.runMatch(checkpoint).finally(() => { this.matchRun = null; });
        return this.matchRun;
    }

    async runMatch(checkpoint) {
        const room = menu_functional.room_settings;
        this.leaving = false;
        this.game_result = null;
        this.game_end_reason = null;
        this.rosterChanged = false;
        this.out_players = structuredClone(checkpoint?.out_players ?? []);
        try {
            menu_functional.is_lobby = false;
            if (p2p_connection.checkDataChannel(room.host)) main_signaling.disconnectGuest();
            this.is_out = checkpoint?.is_out ?? false;
            this.is_game = true;
            this.current_round = checkpoint?.round ?? 0;
            this.stage_index = checkpoint?.stage ?? GAME_STAGE.ROLE_DISTRIBUTION;
            this.restoring = Boolean(checkpoint);
            for (const key of ['role_distribution', 'role_shares', 'my_role_text', 'dz_cell']) {
                this[key] = structuredClone(checkpoint?.[key] ?? null);
            }
            this.mafiaAllies = structuredClone(checkpoint?.mafiaAllies ?? checkpoint?.famillia ?? []);
            this.arrested = structuredClone(checkpoint?.arrested ?? []);
            const players_list = Object.keys(this.game_settings.players).sort();

            this.stages = [
                {name: 'role_distribution', label: 'Dealing roles', messages: [{name: 'shuffle_and_reencryption', time: 10000}, {name: 'decryption_shares', time: 5000}]}, 
                {name: 'mafia_connect', label: 'Linking the Mafia', messages: [{name: 'connect_pk', time: 5000}, {name: 'shuffle_and_reencryption', time: 10000 }, {name: 'decryption_shares', time: 5000}, {name: 'vote_decision', time: 5000}, {name: 'decryption_shares', time: 5000}, {name: 'connect_ecdh', time: 5000}]}, 
            
                {name: 'is_alive_voting', label: 'Checking survivors', messages: [{name: 'vote_decision', time: 5000}, {name: 'decryption_shares', time: 5000}]},

                {name: 'danger_zone', label: 'Danger zone', messages: [{name: 'commit', time: 5000}, {name: 'reveal', time: 5000}]}, 
                {name: 'movement_stage', label: 'Movement', messages: [{name: 'commit', time: this.game_settings.choice_time*1000}, {name: 'reveal', time: 5000}]}, 
                {name: 'action_voting', label: 'Actions', messages: [{name: 'vote_decision', time: this.game_settings.choice_time*1000}, {name: 'decryption_shares', time: 5000}]},
                {name: 'main_voting', label: 'Voting', messages: [{name: 'vote_decision', time: this.game_settings.discussion_time*1000}, {name: 'decryption_shares', time: 5000}]},
            ];
            for (const stage of [GAME_STAGE.SURVIVORS_AFTER_ZONE, GAME_STAGE.SURVIVORS_AFTER_ACTION, GAME_STAGE.SURVIVORS_AFTER_DEPARTURE]) {
                this.stages[stage] = this.stages[GAME_STAGE.SURVIVORS];
            }
        
            this.game_field = checkpoint ? structuredClone(checkpoint.game_field) : game_functional.initializePlayersPositions(players_list);
            const roomPlayers = Object.keys(menu_functional.room_settings.players).sort();
            for (const id of players_list) {
                const player = this.game_settings.players[id];
                if (!Number.isInteger(player.color)) player.color = Math.max(0, roomPlayers.indexOf(id));
            }

            await ui_functional.showScreen('roomLobby', {mode: 'game'});
            if (!checkpoint || checkpoint.stage === GAME_STAGE.ROLE_DISTRIBUTION) await this.roleDistribution();
            if (this.is_game && this.game_settings.mafia_count > 1 && (!checkpoint || checkpoint.stage <= GAME_STAGE.MAFIA_CONNECT)) {
                await this.mafiaConnect();
            }
            if (this.current_round === 0) {
                this.current_round = 1;
                if (!this.out_players.length && this.game_settings.mafia_count * 2 >= players_list.length) {
                    this.game_result = 'mafia';
                    this.game_end_reason = 'The Mafia reached half of the remaining players.';
                    this.is_game = false;
                }
            }
            if (checkpoint?.stage === GAME_STAGE.SURVIVORS) {
                await this.isAliveVoting();
                if (this.is_game) this.current_round++;
            } else if (checkpoint?.stage > GAME_STAGE.SURVIVORS) {
                await this.roundsLoop(checkpoint.stage);
            }
            while (this.is_game) await this.roundsLoop();
        } catch (error) {
            if (!this.leaving) {
                bugReports.crash('match', error);
                this.game_end_reason = error?.message || 'The match ended before a winner was decided.';
                console.error('Match interrupted:', error);
            }
        } finally {
            const result = this.leaving ? null : {
                winner: this.game_result, reason: this.game_end_reason,
                round: this.current_round, role: this.my_role_text,
                players: Object.values(this.game_settings?.players || {}),
                eliminated: this.out_players.slice()
            };
            const interrupted = !this.leaving && !this.game_result;
            try {
                await this.stateControl('set', null, menu_functional.sessionReplaced || interrupted);
            } catch (error) {
                console.error('Could not clear the saved match:', error);
            }
            for (const peerId of p2p_connection.audioElements.keys()) p2p_connection.mutePeer(peerId);
            if (room && menu_functional.room_settings === room && !menu_functional.sessionReplaced) {
                if (this.leaving) {
                    await menu_functional.leaveRoom();
                    await ui_functional.showScreen('mainMenu');
                    return;
                }
                if (interrupted) {
                    menu_functional.resetRoomData();
                    menu_functional.current_room_id = await main_crypto.checkStoredKey('in_game');
                    await ui_functional.showScreen('mainMenu');
                    ui_functional.showToast(errorText(result.reason, 'The match was interrupted.'), 'fail');
                    return;
                }
                menu_functional.is_lobby = true;
                room.status = 'lobby';
                menu_functional.clearReadiness();
                if (menu_functional.is_host) {
                    for (const id of Object.keys(room.players)) {
                        if (id !== main_crypto.public_key && !p2p_connection.checkDataChannel(id)) p2p_connection.watchLobbyPeer(id, room);
                    }
                }
                main_signaling.finishMatch(room, result);
                ui_functional.switchToLobbyMode();
                ui_functional.openModal('gameOverModal', result);
            }
        }
    }

    async roundsLoop(start = GAME_STAGE.DANGER_ZONE){
        try {
            if (start <= GAME_STAGE.DANGER_ZONE) await this.dangerZoneStage();
            if (!this.rosterChanged && start <= GAME_STAGE.MOVEMENT) await this.moveStage();
            if (!this.rosterChanged && (start === GAME_STAGE.SURVIVORS_AFTER_ZONE || (start <= GAME_STAGE.MOVEMENT && this.out_players.some(player =>
                player.round === this.current_round && player.reason === 'Danger zone')))) await this.isAliveVoting(GAME_STAGE.SURVIVORS_AFTER_ZONE);
            if (!this.rosterChanged && (start <= GAME_STAGE.ACTION || start === GAME_STAGE.SURVIVORS_AFTER_ZONE) &&
                Object.keys(this.game_settings?.players || {}).length > 1) await this.actionStage();
            if (!this.rosterChanged && (start === GAME_STAGE.SURVIVORS_AFTER_ACTION || ((start <= GAME_STAGE.ACTION || start === GAME_STAGE.SURVIVORS_AFTER_ZONE) && this.out_players.some(player =>
                player.round === this.current_round && player.reason === 'Mafia attack')))) await this.isAliveVoting(GAME_STAGE.SURVIVORS_AFTER_ACTION);
            if (!this.rosterChanged && start !== GAME_STAGE.SURVIVORS_AFTER_DEPARTURE && Object.keys(this.game_settings?.players || {}).length > 1) await this.voteStage();
            if (!this.rosterChanged && start !== GAME_STAGE.SURVIVORS_AFTER_DEPARTURE) await this.isAliveVoting();
        } catch (error) {
            if (!this.rosterChanged || !this.is_game) throw error;
        }
        if (this.is_game && (this.rosterChanged || start === GAME_STAGE.SURVIVORS_AFTER_DEPARTURE)) {
            await this.phaseController('end');
            this.rosterChanged = false;
            await this.isAliveVoting(GAME_STAGE.SURVIVORS_AFTER_DEPARTURE);
        }
        if (this.is_game) this.current_round++;
    }

    async roleDistribution(){
        await this.phaseController('start', { stage_index: GAME_STAGE.ROLE_DISTRIBUTION });
        const players_list = Object.keys(this.game_settings.players).sort();
        const ownIndex = players_list.indexOf(main_crypto.public_key);
        this.open_deck = await game_functional.roleOpenDeck(players_list.length, this.game_settings.mafia_count, this.game_settings.doctor);
        await this.phaseController('queue_open', { players: players_list });
        
        const shuffleProof = ownIndex === 0
            ? await main_crypto.proveShuffleFromPlain(this.open_deck, main_crypto.aggregatePublicKeys(players_list), `${this.game_settings.game_id}_${this.current_round}_${this.stage_index}_${main_crypto.public_key}`)
            : await main_crypto.proveShuffleFromEncrypted(await this.queuePromise[ownIndex - 1], main_crypto.aggregatePublicKeys(players_list), `${this.game_settings.game_id}_${this.current_round}_${this.stage_index}_${main_crypto.public_key}`);
        await p2p_connection.gameMessage("shuffle_and_reencryption", shuffleProof)
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "shuffle_and_reencryption", consensus_data));
        const shuffle_results = await Promise.all(this.queuePromise);
        this.role_distribution = shuffle_results.at(-1);
        
        await this.phaseController('queue_close');

        const required_values = {};
        players_list.forEach((player, i) => {
            required_values[player] = JSON.stringify([i]);
          });
        await this.phaseController('pool_open', { players: players_list, verification_values: required_values });

        const decryption_shares = await main_crypto.createDecryptionShares(this.role_distribution, main_crypto.privateKey, main_crypto.public_key, [ownIndex]);
        await p2p_connection.gameMessage('decryption_shares', decryption_shares)
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "decryption_shares", consensus_data));

        const results = await Promise.all(players_list.map(p => this.poolPromise[p]));

        await this.phaseController('pool_close');

        this.role_shares = results.map(r => r?.decryption_shares);
        const {Point} = main_crypto.secp;
        const ownShares = this.role_shares.reduce((sum, row) =>
            row[ownIndex] ? sum.add(Point.fromHex(row[ownIndex])) : sum, Point.ZERO);
        this.my_role_text = await game_functional.roleDefinition(this.role_distribution[ownIndex], ownShares, main_crypto.privateKey);
        
        this.open_deck = null;

        await this.phaseController('end');
    }

    async mafiaConnect(){
        await this.phaseController('start', { stage_index: GAME_STAGE.MAFIA_CONNECT });
        const players_list = Object.keys(this.game_settings.players).sort();
        this.open_deck = null;
        this.cypher_deck = null;
        this.connect_pk = null;
        this.connect_ecdh = null;
        await this.phaseController('pool_open', { players: players_list});
        
        const keyName = 'connect_key_' + this.game_settings.game_id;
        const savedKey = await main_crypto.checkStoredKey(keyName);
        const keyPair = savedKey ? null : main_crypto.generateKeys();
        if (keyPair && !await main_crypto.saveKey(keyName, keyPair.privateKey, main_crypto.sk_password)) {
            throw new Error('The Mafia recognition key could not be saved.');
        }
        const connect_sk = keyPair?.privateKey || main_crypto.bytesToHex(await main_crypto.loadEncryptedPrivateKey(savedKey, main_crypto.sk_password));
        this.connect_pk = main_crypto.bytesToHex(main_crypto.secp.getPublicKey(hexToBytes(connect_sk), true)); 
        const s = main_crypto.secp.etc.bytesToNumberBE(main_crypto.secp.utils.randomSecretKey());
        const cypher_pk = this.outbox[0] || {c1: main_crypto.secp.Point.BASE.multiply(s).toHex(true), c2: (main_crypto.secp.Point.fromHex(this.connect_pk).add(main_crypto.aggregatePublicKeys(players_list).multiply(s))).toHex(true)};
        
        await p2p_connection.gameMessage('connect_pk', cypher_pk)
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "connect_pk", consensus_data));

        this.open_deck = await Promise.all(players_list.map(p => this.poolPromise[p]));

        await this.phaseController('pool_close');
        await this.phaseController('queue_open', { players: players_list });

        const shuffleProof = await main_crypto.proveShuffleFromEncrypted(
            players_list.indexOf(main_crypto.public_key) === 0 ? this.open_deck : await this.queuePromise[players_list.indexOf(main_crypto.public_key) - 1],
            main_crypto.aggregatePublicKeys(players_list), `${this.game_settings.game_id}_${this.current_round}_${this.stage_index}_${main_crypto.public_key}`);
        await p2p_connection.gameMessage("shuffle_and_reencryption", shuffleProof)
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "shuffle_and_reencryption", consensus_data));
        const shuffle_results = await Promise.all(this.queuePromise);
        this.cypher_deck = shuffle_results.at(-1);
        
        await this.phaseController('queue_close');
        await this.phaseController('pool_open', { players: players_list });

        const decryption_shares_cpk = await main_crypto.createDecryptionShares(this.cypher_deck, main_crypto.privateKey, main_crypto.public_key);
        await p2p_connection.gameMessage('decryption_shares', decryption_shares_cpk)
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "decryption_shares", consensus_data));
        
        const decryption_results_cpk = await Promise.all(Object.values(this.poolPromise));
        
        await this.phaseController('pool_close');
        
        const aggregated_shares_cpk = new Array(this.cypher_deck.length).fill(null).map(() => main_crypto.secp.Point.ZERO);
        for (let i = 0; i < this.cypher_deck.length; i++) {
            for (let j = 0; j < decryption_results_cpk.length; j++) {
                if (!decryption_results_cpk[j]?.decryption_shares?.[i]) continue;
                aggregated_shares_cpk[i] = aggregated_shares_cpk[i].add(main_crypto.secp.Point.fromHex(decryption_results_cpk[j].decryption_shares[i]));
            }
        }
        for (let i = 0; i < this.cypher_deck.length; i++) this.open_deck[i] = (main_crypto.secp.Point.fromHex(this.cypher_deck[i].c2).subtract(aggregated_shares_cpk[i])).toHex(true);

        const required_values = {};
        players_list.forEach((player) => {
            required_values[player] = JSON.stringify([Array.from({ length: players_list.length }, (_, i) => i), players_list.length].concat(['1', '100', 'M']));
          });
        await this.phaseController('pool_open', { players: players_list, verification_values: required_values });

        const vote_values = Object.fromEntries(this.open_deck.map((pk, i) => [i, this.my_role_text === 'Mafia' && pk === this.connect_pk ? 'M' : '1']));
        const connect_vote = await game_functional.voteDecision(players_list.length, this.role_distribution[players_list.indexOf(main_crypto.public_key)], vote_values, main_crypto.aggregatePublicKeys(players_list), 'vote-decision-' + this.game_settings.game_id + '-' + this.current_round + '-' + this.stage_index + '-' + main_crypto.public_key);
        await p2p_connection.gameMessage('vote_decision', {vector: connect_vote.vector, sum_proof: connect_vote.sum_proof, branches: connect_vote.branches})
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "vote_decision", consensus_data));

        const connect_voting_results = await Promise.all(Object.values(this.poolPromise));

        await this.phaseController('pool_close');

        this.cypher_deck = game_functional.sumVoteVectors(connect_voting_results, players_list.length);
        
        await this.phaseController('pool_open', { players: players_list });

        const decryption_shares_cv = await main_crypto.createDecryptionShares(this.cypher_deck, main_crypto.privateKey, main_crypto.public_key);
        await p2p_connection.gameMessage('decryption_shares', decryption_shares_cv)
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "decryption_shares", consensus_data));
        
        const decryption_results_cv = await Promise.all(Object.values(this.poolPromise));

        await this.phaseController('pool_close');

        const aggregated_shares_cv = new Array(this.cypher_deck.length).fill(null).map(() => main_crypto.secp.Point.ZERO);
        for (let i = 0; i < this.cypher_deck.length; i++) {
            for (let j = 0; j < decryption_results_cv.length; j++) {
                if (!decryption_results_cv[j]?.decryption_shares?.[i]) continue;
                aggregated_shares_cv[i] = aggregated_shares_cv[i].add(main_crypto.secp.Point.fromHex(decryption_results_cv[j].decryption_shares[i]));
            }
        }

        await this.phaseController('pool_open', { players: players_list });

        const possible_sums = game_functional.calculatePossibleSum(players_list.length, this.game_settings.mafia_count, this.game_settings.doctor);
        let connect_ecdh_hex = main_crypto.bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
        let tagKey;
        const tag = async (index, sender) => main_crypto.bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', tagKey,
            new TextEncoder().encode(JSON.stringify(['mafiachess/mafia-connect/v2', this.game_settings.game_id, index, sender])))));
        if (this.my_role_text === 'Mafia') {
            for (let i = 0; i < this.open_deck.length; i++) {
                if (this.open_deck[i] === this.connect_pk || this.cypher_deck[i].c2 === '00') continue;
                const vote = main_crypto.secp.Point.fromHex(this.cypher_deck[i].c2).subtract(aggregated_shares_cv[i]).toHex(true);
                const sum = possible_sums[vote];
                if (sum === undefined || sum % 100000 < 10000) continue;
                this.connect_ecdh = main_crypto.secp.Point.fromHex(this.open_deck[i]).multiply(main_crypto.secp.etc.bytesToNumberBE(main_crypto.secp.etc.hexToBytes(connect_sk)));
                tagKey = await crypto.subtle.importKey('raw', this.connect_ecdh.toBytes(true),
                    {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
                connect_ecdh_hex = await tag(i, main_crypto.public_key);
                break;
            }
        }
        await p2p_connection.gameMessage('connect_ecdh', {connect_ecdh: connect_ecdh_hex})
        .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "connect_ecdh", consensus_data));
        
        const connect_ecdh_results = await Promise.all(players_list.map(p => this.poolPromise[p]));
        
        await this.phaseController('pool_close');

        if (this.my_role_text === 'Mafia') {
            if (!tagKey) throw new Error('Could not confirm the Mafia ally.');
            this.mafiaAllies = [];
            const ownIndex = this.open_deck.indexOf(this.connect_pk);
            for (let i = 0; i < players_list.length; i++) {
                const sender = players_list[i];
                if (sender !== main_crypto.public_key &&
                    connect_ecdh_results[i].connect_ecdh === await tag(ownIndex, sender)) {
                    this.mafiaAllies.push(sender);
                    ui_functional.updatePlayersPanel('mafia_f', {player_id: sender});
                    break;
                }
            }
            if (!this.mafiaAllies.length) throw new Error('Could not confirm the Mafia ally.');
        }

        this.open_deck = null;
        this.cypher_deck = null;
        this.connect_pk = null;
        this.connect_ecdh = null;

        await this.phaseController('end');
    }

    async dangerZoneStage() {
        while (this.is_game) {
            const players = Object.keys(this.game_settings.players).sort();
            if (!players.length) return;
            const attempt = {stage: GAME_STAGE.DANGER_ZONE, key: players.join(','), failed: new Set()};
            this.encryptedVote = attempt;
            try {
                await this.phaseController('start', {stage_index: GAME_STAGE.DANGER_ZONE});
                this.dz_cell = this.commits = null;
                await this.phaseController('pool_open', {players});
                if (!this.is_out && !this.pendingReveal) {
                    const [x, y] = crypto.getRandomValues(new Uint8Array(2)).map(value => value % 8);
                    this.pendingReveal = await game_functional.makeCommitAndReveal({x, y});
                }
                const commitment = await p2p_connection.gameMessage('commit', {commit: this.pendingReveal?.commit});
                if (commitment) await this.gameMessage(main_crypto.public_key, 'commit', commitment);
                const commits = await this.collectPool(players, true);
                if (commits) {
                    this.commits = Object.fromEntries(Object.entries(commits).map(([id, value]) => [id, value.commit]));
                    await this.phaseController('pool_close');
                    await this.phaseController('pool_open', {players});
                    const disclosure = await p2p_connection.gameMessage('reveal', {reveal: this.pendingReveal?.reveal});
                    if (disclosure) await this.gameMessage(main_crypto.public_key, 'reveal', disclosure);
                    const reveals = await this.collectPool(players, true);
                    if (reveals) {
                        this.dz_cell = Object.values(reveals).reduce(({x, y}, cell) =>
                            ({x: (x + cell.x) % 8, y: (y + cell.y) % 8}), {x: 0, y: 0});
                        ui_functional.highlightCells(game_functional.buildRange(this.dz_cell, this.game_settings.danger_zone_range,
                            this.game_settings.danger_zone_type), 'danger_zone');
                        return;
                    }
                }
                for (const player of attempt.failed) {
                    if (!this.is_game) break;
                    await this.playerOut(player, 'technical');
                }
            } finally {
                this.commits = this.encryptedVote = null;
                await this.phaseController('end');
            }
        }
    }

    async moveStage(){
        if (!this.is_game || !this.game_settings?.players) return;
        await this.phaseController('start', { stage_index: GAME_STAGE.MOVEMENT });
        try {
            let players_list = Object.keys(this.game_settings.players).sort();
            this.commits = null;
            await this.phaseController('pool_open', { players: players_list});

            let move_choice = game_functional.findPlayerCoords(main_crypto.public_key, this.game_field);
            const moveRange = game_functional.buildRange(move_choice, this.game_settings.move_range, this.game_settings.move_type);
            if (!this.is_out && !this.pendingReveal) {
                move_choice = await ui_functional.votePick(moveRange, 'move') || move_choice;
                if (!this.is_game || this.rosterChanged) return;
            }
            const {commit: move_commit, reveal: move_reveal} = this.pendingReveal ||
                (this.is_out ? {commit: null, reveal: null} : await game_functional.makeCommitAndReveal(move_choice));
            this.pendingReveal = {commit: move_commit, reveal: move_reveal};

            await p2p_connection.gameMessage('commit', {commit: move_commit})
            .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "commit", consensus_data));
            const commits = await this.collectPool(players_list);
            if (!commits) return;
            this.commits = Object.fromEntries(Object.entries(commits).map(([player, value]) => [player, value.commit]));

            await this.phaseController('pool_close');

            players_list = Object.keys(this.game_settings.players).sort();
            await this.phaseController('pool_open', { players: players_list});

            await p2p_connection.gameMessage('reveal', {reveal: move_reveal})
            .then(async (consensus_data) => this.gameMessage(main_crypto.public_key, "reveal", consensus_data));
            const move_reveal_results = await this.collectPool(players_list);
            if (!move_reveal_results) return;

            await this.phaseController('pool_close');

            players_list = Object.keys(move_reveal_results).sort();
            const moveRanges = Object.fromEntries(
                players_list.map(p => {
                    const from = game_functional.findPlayerCoords(p, this.game_field);
                    return [p, game_functional.buildRange(from, this.game_settings.move_range, this.game_settings.move_type)];
                })
            );
            this.game_field.cells = game_functional.applyMoves(this.game_field.cells, move_reveal_results, moveRanges, this.arrested);
            await ui_functional.updateGameBoard({moves: this.game_field.cells.moves});
            const zone = game_functional.buildRange(this.dz_cell, this.game_settings.danger_zone_range, this.game_settings.danger_zone_type);
            const out_players = game_functional.dzActivation(zone, this.game_field.cells, Object.keys(this.game_settings.players));
            if (out_players.length) {
                ui_functional.updateGameInfo(null, null, {danger: out_players});
                await ui_functional.updateGameBoard({effects: {danger: out_players}});
                for (const player of out_players) await this.playerOut(player, 'gameout', 'Danger zone');
            }
            this.dz_cell = null;
            this.arrested = [];
            ui_functional.renderGameBoard();
            ui_functional.updatePlayersInfo(this.game_settings.players);
            this.commits = null;

            await this.phaseController('end');
        } catch (error) {
            await this.phaseController('end');
            throw error;
        }
    }

    async encryptedVoting(stage, branches, prepare) {
        while (this.is_game) {
            const players = Object.keys(this.game_settings.players).sort();
            if (!players.length) return {players, values: []};
            const attempt = {stage, key: players.join(','), failed: new Set()};
            this.encryptedVote = attempt;
            if (this.restoring && this.checkpoint?.attempt !== attempt.key) {
                this.outbox = {};
                this.outboxPackets = {};
            }
            try {
                await this.phaseController('start', {stage_index: stage});
                const departed = this.history[this.phaseKey(this.current_round, stage, 'out', '')];
                for (const player of players) {
                    if (departed?.[player]) await this.playerOut(player, 'technical');
                }
                if (attempt.failed.size || !this.is_game) continue;

                const {length, ranges, choose} = prepare(players);
                const required = Object.fromEntries(players.map((player, i) =>
                    [player, JSON.stringify([ranges[i], length, ...branches])]));
                for (const [step, {name}] of this.stages[stage].messages.entries()) {
                    if (attempt.failed.size || !this.is_game) break;
                    await this.phaseController('pool_open', {players, verification_values: step === 0 ? required : null});

                    if (!this.is_out && !attempt.failed.size) {
                        let data = this.outbox[step] ?? this.history[this.phaseKey()]?.[main_crypto.public_key];
                        if (!data && step === 0) {
                            const index = players.indexOf(main_crypto.public_key);
                            const choices = await choose(ranges[index]);
                            if (attempt.failed.size || !this.is_game) break;
                            const context = ['vote-decision', this.game_settings.game_id, this.current_round, stage, main_crypto.public_key, attempt.key].join('-');
                            data = await game_functional.voteDecision(length, this.role_distribution[index],
                                choices, main_crypto.aggregatePublicKeys(players), context, branches);
                        } else if (!data) {
                            data = await main_crypto.createDecryptionShares(this.cypher_deck,
                                main_crypto.privateKey, main_crypto.public_key);
                        }
                        if (!attempt.failed.size && this.is_game) {
                            const accepted = await p2p_connection.gameMessage(name, data);
                            if (accepted) await this.gameMessage(main_crypto.public_key, name, accepted);
                        }
                    }

                    const results = await this.collectPool(players, true);
                    if (!results || !this.is_game || attempt.failed.size) break;

                    await this.phaseController('pool_close');
                    if (attempt.failed.size || !this.is_game) break;
                    if (step === 0) {
                        this.cypher_deck = game_functional.sumVoteVectors(Object.values(results), length);
                        continue;
                    }
                    const {Point} = main_crypto.secp;
                    const values = this.cypher_deck.map(({c1, c2}, i) => {
                        const value = c2 === '00' ? Point.ZERO : Point.fromHex(c2);
                        if (c1 === '00') return c2;
                        const total = Object.values(results).reduce((sum, result) => sum.add(Point.fromHex(result.decryption_shares[i])), Point.ZERO);
                        const decrypted = value.subtract(total);
                        return decrypted.is0() ? '00' : decrypted.toHex(true);
                    });
                    return {players, values};
                }
                for (const player of attempt.failed) {
                    if (!this.is_game) break;
                    await this.playerOut(player, 'technical');
                }
            } finally {
                this.encryptedVote = null;
                this.cypher_deck = null;
                if (attempt.failed.size || !this.is_game) await this.phaseController('end');
            }
        }
    }

    async actionStage() {
        if (!this.is_game || !this.game_settings?.players) return;
        try {
            const vote = await this.encryptedVoting(GAME_STAGE.ACTION, ['1', '100', 'M'], players => {
                const areas = players.map(player => {
                    const from = game_functional.findPlayerCoords(player, this.game_field);
                    return game_functional.buildRange(from, this.game_settings.action_range, this.game_settings.action_type);
                });
                return {
                    length: 64,
                    ranges: areas.map((area, index) => area
                        .filter(([x, y]) => this.game_field.cells[x][y] && this.game_field.cells[x][y] !== players[index])
                        .map(([x, y]) => x * 8 + y).sort((a, b) => a - b)),
                    choose: async range => {
                        const area = areas[players.indexOf(main_crypto.public_key)];
                        const choice = await ui_functional.votePick(range.map(cell => [Math.floor(cell / 8), cell % 8]), 'action', area);
                        return Object.fromEntries(range.map(cell => [cell, choice?.sa && choice.x * 8 + choice.y === cell ? choice.sa : '1']));
                    }
                };
            });
            if (!vote) return;
            const possibleSums = game_functional.calculatePossibleSum(vote.players.length, this.game_settings.mafia_count, this.game_settings.doctor);
            const {results, action_field} = game_functional.actionActivation(possibleSums, vote.values, this.game_settings.suspicion);
            const cellPlayer = c => c ? this.game_field.cells[c.x][c.y] : null;
            const killed = cellPlayer(results.mafia_kill);
            this.arrested = results.arrested.map(cellPlayer).filter(Boolean);
            const outcomes = {arrested: this.arrested, saved: results.saved.map(cellPlayer), mafia_kill: killed};
            ui_functional.updateGameInfo(null, null, outcomes);
            await ui_functional.updateGameBoard({
                overlay: action_field,
                effects: {saved: outcomes.saved, arrested: outcomes.arrested, mafia: [killed]}
            });
            if (killed) await this.playerOut(killed, 'gameout', 'Mafia attack');
            ui_functional.renderGameBoard();
            ui_functional.updatePlayersInfo(this.game_settings.players);
        } finally {
            await this.phaseController('end');
        }
    }

    async voteStage() {
        if (!this.is_game || !this.game_settings?.players) return;
        const match = this.game_settings;
        try {
            const vote = await this.encryptedVoting(GAME_STAGE.VOTE, ['1', '100'], players => {
                const coords = players.map(player => game_functional.findPlayerCoords(player, this.game_field));
                const range = players.map((_, i) => i);
                return {
                    length: players.length,
                    ranges: players.map(() => range),
                    choose: async () => {
                        const choice = await ui_functional.votePick(coords.map(c => c ? [c.x, c.y] : [-1, -1]), 'vote');
                        return Object.fromEntries(coords.map((c, i) => [i, c && choice?.x === c.x && choice?.y === c.y ? '100' : '1']));
                    }
                };
            });
            if (!vote) return;
            const possibleSums = game_functional.calculatePossibleSum(vote.players.length, this.game_settings.mafia_count, this.game_settings.doctor);
            const {voting_values_vector, results} = game_functional.votingResults(possibleSums, vote.values);
            const vote_field = Array.from({ length: 8 }, () => Array(8).fill(0));
            for (let i = 0; i < voting_values_vector.length; i++) {
                const c = game_functional.findPlayerCoords(vote.players[i], this.game_field);
                if (c) vote_field[c.x][c.y] = voting_values_vector[i] ?? 0;
            }
            const votedOut = vote.players[results.vote_out];
            ui_functional.updateGameInfo(null, null, {vote_out: votedOut, vote_tie: results.vote_tie});
            await ui_functional.updateGameBoard({overlay: vote_field, votes: true, effects: {voted: [votedOut]}});
            if (!this.is_game || this.game_settings !== match) return;
            if (votedOut) await this.playerOut(votedOut, 'gameout', 'Vote');
            ui_functional.renderGameBoard();
        } finally {
            if (this.game_settings === match) await this.phaseController('end');
        }
    }

    async isAliveVoting(stage = GAME_STAGE.SURVIVORS) {
        if (!this.is_game || !this.game_settings?.players) return;
        try {
            const vote = await this.encryptedVoting(stage, ['M'], players => ({
                length: 1, ranges: players.map(() => [0]), choose: () => ({0: 'M'})
            }));
            if (!vote) return;
            const {players, values} = vote;
            const possibleSums = game_functional.calculatePossibleSum(players.length, this.game_settings.mafia_count, this.game_settings.doctor);
            const sum = !players.length || values[0] === '00' ? 0 : possibleSums[values[0]];
            if (sum === undefined) throw new Error('The survivor count could not be decrypted.');

            const mafia = Math.floor((sum % 100_000) / 10_000);
            const mafiaWins = mafia > 0 && mafia >= Math.ceil(players.length / 2);
            const reachedLimit = (stage === GAME_STAGE.SURVIVORS || stage === GAME_STAGE.SURVIVORS_AFTER_DEPARTURE) && this.game_settings.round_limit && this.current_round >= this.game_settings.round_limit;
            if (mafiaWins || mafia === 0 || reachedLimit) {
                this.is_game = false;
                this.game_result = mafiaWins ? 'mafia' : 'civilians';
                this.game_end_reason = mafiaWins ? 'The Mafia reached half of the remaining players.'
                    : mafia === 0 ? 'No Mafia players remain.' : 'The round limit was reached.';
                return;
            }

            ui_functional.updatePlayersInfo(this.game_settings.players);
            ui_functional.renderGameBoard();
        } finally {
            await this.phaseController('end');
        }
    }

}
