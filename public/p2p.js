
const iceStages = ['direct', 'primary', 'fallback'];
const directLossWindow = 45000;
const disconnectGrace = 1500;
const recoveryRequestLifetime = 60000;
const signalingTimeout = 8000;
const channelTimeout = {direct: 4000, primary: 6000, fallback: 8000};
const retryDelay = 3000;

function signalingIceStage(payload, legacyTurnStage = 'fallback') {
    if (payload?.turn !== true) return 'direct';
    return ['primary', 'fallback'].includes(payload.turnStage) ? payload.turnStage : legacyTurnStage;
}

function turnServersFor(servers, transport) {
    if (transport !== 'stream') return servers;
    return servers.map(server => ({...server,
        urls: [server.urls].flat().filter(url => /^turns:[^?]+$|\?transport=tcp$/i.test(url))
    })).filter(server => server.urls.length);
}

function iceFailureKind(code, browserMessage) {
    if (/host lookup|dns resolution|name not resolved/i.test(browserMessage)) return 'dns';
    if (/certificate|tls handshake|ssl handshake/i.test(browserMessage)) return 'tls';
    if ([401, 403, 441].includes(code)) return 'auth';
    if ([437, 442, 486, 508].includes(code)) return 'allocation';
    return code === 701 ? 'unreachable' : 'other';
}

class MainP2Pconnection {

    constructor() {
        this.peers = new Map();
        this.rtcSession = crypto.randomUUID();
        this.nextConnectionNumber = 0;
        this.localStream = null;

        this.audioElements = new Map();
        this.voiceMeters = new Map();
        this.mutedPeers = new Set();
        this.isAllMuted = false;

        this.iceServers = window.mafiaChessConfig?.iceServers || [{urls: [
            'stun:stun.l.google.com:19302',
            'stun:stun.cloudflare.com:3478',
            'stun:global.stun.twilio.com:3478',
            'stun:stun.relay.metered.ca:80',
            'stun:stun.nextcloud.com:443',
            'stun:stunserver2025.stunprotocol.org:3478'
        ]}];
        this.turnEnabled = window.mafiaChessConfig?.turnEnabled === true;
        // Three tiers, a same-tier transport retry and time to reconnect signaling.
        this.lobbyLinkTimeout = this.turnEnabled ? 75000 : 20000;
        this.turnCredentials = null;
        this.turnRefresh = null;
        this.rateLimitStore = new Map();
        setInterval(() => this.cleanup(), 180000);

        this.reconnectAttempts = new Map(); 
        this.directLosses = new Map();
        this.lobbyPeerTimers = new Map();
        this.maxReconnectAttempts = 5;
        this.pendingIce = new Map();
        this.remoteAttempts = new Map();
        this.recoveryDeadlines = new Map();
        this.pendingPairRecoveries = new Map();
        this.relayQueue = Promise.resolve();
        this.messageLimit = 8 * 1024 * 1024;
        this.encoder = new TextEncoder();
        this.decoder = new TextDecoder();
    }

    setTurnCredentials(data) {
        if (!data?.iceServers?.length || !Number.isFinite(data.ttl) || data.ttl <= 0) return;
        this.turnCredentials = {
            primary: data.primaryIceServers ?? [],
            fallback: data.fallbackIceServers ?? data.iceServers,
            expiresAt: performance.now() + data.ttl * 1000,
            peerId: main_crypto.public_key
        };
    }

    turnNeedsRefresh() {
        return this.turnEnabled && (!this.turnCredentials || this.turnCredentials.peerId !== main_crypto.public_key ||
            this.turnCredentials.expiresAt <= performance.now() + 60000);
    }

    async refreshTurnCredentials() {
        if (!this.turnRefresh) {
            const peerId = main_crypto.public_key;
            this.turnRefresh = main_signaling.socketEmit('turn_credentials', {}, false, 3000).then(data => {
                if (main_crypto.public_key === peerId) this.setTurnCredentials(data);
            }).catch(error => console.warn('TURN credential refresh:', error.message)).finally(() => {
                this.turnRefresh = null;
                const room = menu_functional.room_settings;
                if (room && (this.checkDataChannel(room.host) || !this.peers.has(room.host))) main_signaling.disconnectGuest();
            });
        }
        await this.turnRefresh;
    }

    async availableTurnServers() {
        if (this.turnNeedsRefresh()) await this.refreshTurnCredentials();
        const turn = this.turnCredentials;
        return turn && turn.peerId === main_crypto.public_key && turn.expiresAt > performance.now()
            ? turn : null;
    }

    async restartIce(entry) {
        const {pc} = entry;
        if (entry.iceStage !== 'direct') {
            const servers = (await this.availableTurnServers())?.[entry.iceStage];
            const iceServers = turnServersFor(servers ?? [], entry.turnTransport);
            if (pc.signalingState !== 'closed' && iceServers.length) {
                pc.setConfiguration({...pc.getConfiguration(), iceServers});
            }
        }
        if (pc.signalingState === 'closed') return;
        pc.restartIce();
    }

    async switchToTurn(peerId, entry, reason) {
        const servers = await this.availableTurnServers();
        if (this.peers.get(peerId) !== entry || this.checkDataChannel(peerId) ||
            (!entry.hasOpened && entry.retryTimer)) return false;
        if (!entry.hasOpened && !entry.turnRetryAll && (entry.turnTransport === 'stream' || entry.remoteTurnLimited) &&
            servers?.[entry.iceStage]?.length) {
            await this.replacePeer(peerId, true, entry.serverSocket,
                {stage: entry.iceStage, servers: servers[entry.iceStage], retryAll: true}, reason + ' -> all TURN transports');
            return true;
        }
        const stage = iceStages.slice(iceStages.indexOf(entry.iceStage) + 1).find(name => servers?.[name]?.length);
        if (!stage) return false;
        await this.replacePeer(peerId, true, entry.serverSocket, {stage, servers: servers[stage]}, reason + ' -> ' + stage);
        return true;
    }

    async replacePeer(peerId, initiator, serverSocket, turn, reason) {
        const previous = this.peers.get(peerId);
        // A VPN can allow a UDP allocation and then lose it. Try the configured TCP/TLS listeners on this hop.
        if (turn && !turn.retryAll && previous?.iceStage === turn.stage &&
            (previous.relayProtocol === 'udp' || previous.turnTransport === 'stream')) {
            const streamServers = turnServersFor(turn.servers, 'stream');
            if (streamServers.length) turn = {...turn, servers: streamServers, transport: 'stream'};
        }
        const muted = this.mutedPeers.has(peerId);
        const losses = this.directLosses.get(peerId);
        const attempts = this.reconnectAttempts.get(peerId);
        this.closePeer(peerId, true, reason, true);
        if (muted) this.mutedPeers.add(peerId);
        if (losses) this.directLosses.set(peerId, losses);
        if (attempts) this.reconnectAttempts.set(peerId, attempts);
        const entry = await this.createPeerConnection(peerId, initiator, serverSocket, initiator, turn);
        entry.onOpen = previous?.onOpen;
        entry.pendingRelays = previous?.pendingRelays;
        return entry;
    }

    requestPeerRecovery(peerId, room, viaServer = false) {
        if (menu_functional.room_settings !== room || !room.players[peerId] || this.checkDataChannel(peerId)) return;
        const entry = this.peers.get(peerId);
        if (entry?.hasOpened && !entry.lossRecorded && entry.pc.connectionState === 'disconnected') {
            return this.attemptReconnect(peerId, 'disconnected');
        }
        const ice_stage = this.recoveryIceStage(peerId);
        if (!menu_functional.is_host && peerId === room.host) {
            if (entry?.hostRecovery) return entry.hostRecovery;
            const pending = main_signaling.socketEmit('connect_game', {
                room_id: room.room_id, recover_link: true, ice_stage
            }, false, 2500).catch(() => null).then(reply => {
                if (entry && this.peers.get(peerId) === entry) {
                    const outcome = reply?.success ? 'host notified' : reply?.code === 'host_signaling_offline'
                        ? 'host signaling offline' : reply?.code === 'resume_unavailable' ? 'membership unavailable' : 'unconfirmed';
                    this.traceRtc(entry, 'host recovery ' + outcome, 'socket');
                }
                return reply?.success === true;
            }).finally(() => {
                if (entry) entry.hostRecovery = null;
                if (menu_functional.room_settings === room && this.checkDataChannel(room.host)) main_signaling.disconnectGuest();
            });
            if (entry) entry.hostRecovery = pending;
            return pending;
        }
        const guestPair = !menu_functional.is_host && peerId !== room.host;
        if (guestPair) {
            if (!this.checkDataChannel(room.host)) return;
            return this.webRTCmessages('webrtc_recovery_request', {target_peer_id: room.host, player_id: peerId, ice_stage,
                via_server: viaServer && room.status === 'lobby'});
        }
        return main_signaling.socketEmit('webrtc_recover', {
            room_id: room.room_id, target_peer_id: peerId, ice_stage
        }, false, 2000).catch(() => false).finally(() => {
            if (menu_functional.room_settings === room && this.checkDataChannel(room.host)) main_signaling.disconnectGuest();
        });
    }

    flushPairRecoveries(room) {
        if (!this.pendingPairRecoveries.size) return;
        this.relayQueue = this.relayQueue.then(async () => {
            for (const [key, request] of this.pendingPairRecoveries) {
                if (menu_functional.room_settings !== room || !menu_functional.is_host) return;
                const {initiator, partner, iceStage, expiresAt} = request;
                if (request.room !== room || expiresAt <= performance.now() || !room.players[initiator] || !room.players[partner]) {
                    this.pendingPairRecoveries.delete(key);
                    continue;
                }
                if (!this.checkDataChannel(initiator) || !this.checkDataChannel(partner)) continue;
                let sent;
                if (request.viaServer && room.status === 'lobby') {
                    const notify = (target, other) => this.webRTCmessages('webrtc_rendezvous', {
                        target_peer_id: target, player_id: other, lobby_player: room.players[other], ice_stage: iceStage
                    });
                    sent = (await Promise.all([notify(initiator, partner), notify(partner, initiator)])).every(Boolean);
                } else {
                    sent = await this.webRTCmessages('webrtc_recover', {
                        target_peer_id: initiator, player_id: partner, ice_stage: iceStage
                    });
                }
                if (sent && this.pendingPairRecoveries.get(key) === request) {
                    this.pendingPairRecoveries.delete(key);
                }
            }
        }).catch(console.error);
        return this.relayQueue;
    }

    resumePeerRecoveries(peerId) {
        const room = menu_functional.room_settings;
        if (!room) return;
        if (menu_functional.is_host) {
            const entry = this.peers.get(peerId);
            const messages = entry?.pendingRelays;
            if (messages?.length) {
                this.relayQueue = this.relayQueue.then(async () => {
                    while (messages.length && menu_functional.room_settings === room && menu_functional.is_host &&
                        this.peers.get(peerId) === entry && this.checkDataChannel(peerId)) {
                        const message = messages[0];
                        if (protocolClock.now() - message.timestamp <= 30000 && !await this.webRTCmessages('webrtc_relayed', message)) break;
                        messages.shift();
                    }
                }).catch(console.error);
            }
            return this.flushPairRecoveries(room);
        }
        if (peerId !== room.host || !this.checkDataChannel(peerId)) return;
        for (const [id, entry] of this.peers) {
            if (!entry.waitingForHost) continue;
            this.recoveryDeadlines.delete(id);
            this.attemptReconnect(id, 'host connection restored').catch(console.error);
        }
    }

    recoveryIceStage(peerId, requested = 'direct') {
        if (!this.turnEnabled) return 'direct';
        const current = this.peers.get(peerId)?.iceStage ?? 'direct';
        const losses = this.directLosses.get(peerId);
        const unstable = losses?.length === 2 && performance.now() - losses[0] <= directLossWindow;
        return iceStages[Math.max(iceStages.indexOf(current), iceStages.indexOf(requested), unstable ? 1 : 0)];
    }

    async recoverPeer({room_id, player_id, socket_id = null, ice_stage}) {
        const room = menu_functional.room_settings;
        if (!room || room.room_id !== room_id || !room.players[player_id] || player_id === main_crypto.public_key) return;
        const entry = this.peers.get(player_id);
        // This initiator already has a bounded attempt using the current signaling route.
        if (entry?.isInitiator && !entry.hasOpened && entry.retryTimer && !entry.sdpTimedOut &&
            (entry.serverSocket === socket_id || (!entry.serverSocket && !main_signaling.pairSignaling?.has(player_id))) &&
            !['failed', 'closed'].includes(entry.pc.connectionState)) return;
        const preferred = this.recoveryIceStage(player_id, ice_stage);
        let turn = null;
        if (preferred !== 'direct') {
            const servers = await this.availableTurnServers();
            const stage = iceStages.slice(iceStages.indexOf(preferred)).find(name => servers?.[name]?.length);
            if (!stage) return;
            turn = {stage, servers: servers[stage]};
        }
        if (menu_functional.room_settings !== room || this.peers.get(player_id) !== entry || !room.players[player_id]) return;
        const dc = entry?.dataChannel;
        if (dc?.readyState === 'open' && !['failed', 'closed'].includes(entry.pc.connectionState)) {
            // The request may have waited at the host while this pair recovered.
            const alive = entry.remoteSupportsProbe ? await this.probeChannel(dc) : this.checkDataChannel(player_id);
            if (alive || menu_functional.room_settings !== room || !room.players[player_id] ||
                this.peers.get(player_id) !== entry || entry.dataChannel !== dc) return;
        }
        if (entry?.hasOpened) await this.sampleRoute(entry, 'before recovery');
        if (this.peers.get(player_id) !== entry || menu_functional.room_settings !== room) return;
        return this.replacePeer(player_id, true, socket_id, turn, 'peer recovery request');
    }

    probeChannel(dc, timeout = 3000) {
        const nonce = crypto.randomUUID();
        const expected = JSON.stringify({rtcPong: nonce});
        return new Promise(resolve => {
            const finish = ok => {
                clearTimeout(timer);
                dc.removeEventListener('message', received);
                dc.removeEventListener('close', closed);
                resolve(ok);
            };
            const received = event => { if (event.data === expected) finish(true); };
            const closed = () => finish(false);
            const timer = setTimeout(closed, timeout);
            dc.addEventListener('message', received);
            dc.addEventListener('close', closed, {once: true});
            try { dc.send(JSON.stringify({rtcPing: nonce})); } catch { closed(); }
        });
    }

    async probeLobbyLink(peerId, deadline) {
        if (!this.checkDataChannel(peerId)) return false;
        const entry = this.peers.get(peerId);
        if (!entry.remoteSupportsProbe) return true;
        const dc = entry.dataChannel;
        const current = () => this.peers.get(peerId) === entry && entry.dataChannel === dc && this.checkDataChannel(peerId);
        for (let attempt = 0; attempt < 2; attempt++) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) return false;
            const ok = await this.probeChannel(dc, Math.min(3000, remaining));
            if (!current()) return false;
            if (ok) return true;
        }
        if (performance.now() >= deadline) return false;
        this.traceRtc(entry, 'ready peer round trip timed out');
        // Closing this specific silent channel also wakes up recovery when ICE still reports connected.
        dc.close();
        this.attemptReconnect(peerId, 'ready probe timed out').catch(console.error);
        return false;
    }

    async createPeerConnection(peerId, isInitiator, serverSocket = null, replacement = false, turn = null) {
        if (this.peers.has(peerId)) return this.peers.get(peerId);

        const iceStage = turn?.stage ?? 'direct';
        const pc = new RTCPeerConnection({iceServers: turn?.servers ?? this.iceServers, iceTransportPolicy: turn ? 'relay' : 'all'});
        const candidates = this.pendingIce.get(peerId) || [];
        const candidateStage = candidate => signalingIceStage(candidate, turn?.stage);
        const entry = {
            pc, serverSocket, isInitiator, iceStage, isPolite: main_crypto.public_key > peerId,
            turnTransport: turn?.transport ?? 'all', turnRetryAll: turn?.retryAll === true,
            rtcTrace: crypto.randomUUID().replaceAll('-', '').slice(0, 12),
            number: ++this.nextConnectionNumber,
            makingOffer: false, ignoreOffer: false, isSettingRemoteAnswerPending: false,
            pendingIce: candidates.filter(candidate => candidateStage(candidate) === iceStage), incoming: Promise.resolve(),
            relayRecovery: replacement, replacement, queuedBytes: 0
        };
        const laterCandidates = candidates.filter(candidate => iceStages.indexOf(candidateStage(candidate)) > iceStages.indexOf(iceStage));
        if (laterCandidates.length) this.pendingIce.set(peerId, laterCandidates);
        else this.pendingIce.delete(peerId);
        this.peers.set(peerId, entry);
        if (!this.recoveryDeadlines.has(peerId)) this.recoveryDeadlines.set(peerId, performance.now() + this.lobbyLinkTimeout);
        this.traceRtc(entry, isInitiator ? 'start offer' : 'start answer', serverSocket ? 'socket' : 'host');
        let signaling = Promise.resolve();
        const signal = (type, payload) => {
            // Keep SDP and ICE candidates tied to the connection attempt that produced them.
            payload = {...payload, rtcSession: this.rtcSession, rtcNumber: entry.number};
            if (entry.remoteNumber) {
                payload.forSession = entry.remoteSession;
                payload.forNumber = entry.remoteNumber;
            }
            if (turn) payload = {...payload, turn: true, turnStage: iceStage};
            if (type !== 'ice_candidate') {
                payload.rtcTrace = entry.rtcTrace;
                payload.turnLimited = entry.turnTransport === 'stream';
                payload.turnRetryAll = entry.turnRetryAll;
            }
            signaling = signaling.then(async () => {
                if (this.peers.get(peerId) !== entry) return;
                const host = menu_functional.room_settings?.host;
                const path = entry.serverSocket ? 'socket' : !entry.relayRecovery && this.checkDataChannel(peerId)
                    ? 'peer' : host && host !== peerId && !menu_functional.is_host ? 'host' : 'unavailable';
                const isDescription = type !== 'ice_candidate';
                let sent = false;
                if (path === 'socket') {
                    sent = await main_signaling.socketEmit('webrtc_' + type, {
                        room_id: menu_functional.room_settings.room_id, target_peer_id: peerId, target_socket_id: entry.serverSocket,
                        replace_peer: entry.replacement && type === 'offer',
                        [type === 'ice_candidate' ? 'candidate' : type]: payload
                    }, false, isDescription ? 2000 : null).catch(() => false);
                } else if (path === 'peer') {
                    sent = await this.webRTCmessages('webrtc_direct', {target_peer_id: peerId, webrtc_type: type, payload});
                } else if (path === 'host') {
                    sent = await this.webRTCmessages('webrtc_relay', {
                        relayer: host, target_peer_id: peerId, webrtc_type: type, payload,
                        restart: entry.relayRecovery, replace_peer: entry.replacement && type === 'offer'
                    });
                }
                if (type === 'offer' && sent) entry.replacement = false;
                if (isDescription) this.traceRtc(entry, sent ? 'sent ' + type : 'unconfirmed ' + type, path);
            }).catch(() => this.traceRtc(entry, 'signal error'));
        };
        entry.signal = (description) => signal(description.type, {...description.toJSON(), linkProbe: true});
        pc.onicecandidate = ({candidate}) => {
            if (!candidate) return;
            if (candidate.type === 'relay' && !entry.gatheredRelay) {
                entry.gatheredRelay = true;
                this.traceRtc(entry, 'relay candidate');
            }
            signal('ice_candidate', candidate.toJSON());
        };
        pc.onicecandidateerror = ({errorCode, errorText, url}) => {
            const errors = entry.iceErrors ??= new Set();
            const scheme = /^turns?:/i.test(url) ? 'turn' : /^stuns?:/i.test(url) ? 'stun' : 'ice';
            if (!Number.isInteger(errorCode)) return;
            errors.add(errorCode);
            this.traceRtc(entry, scheme + ' error ' + errorCode + ' ' + iceFailureKind(errorCode, errorText));
        };
        pc.ontrack = ({track, streams}) => {
            if (this.peers.get(peerId) !== entry) return;
            this.setupTrackRecovery(peerId, track, entry);
            this.handleRemoteAudio(peerId, streams[0] || new MediaStream([track]));
        };
        pc.ondatachannel = ({channel}) => {
            if (this.peers.get(peerId) !== entry) { channel.close(); return; }
            if (entry.localChannel && entry.dataChannel === entry.localChannel && main_crypto.public_key < peerId) {
                channel.close();
                return;
            }
            const previous = entry.dataChannel;
            this.setupDataChannel(peerId, channel);
            if (previous) {
                this.traceRtc(entry, 'local DC replaced by incoming channel');
                previous.close();
            }
        };
        pc.onnegotiationneeded = async () => {
            try {
                entry.makingOffer = true;
                await pc.setLocalDescription();
                entry.signal(pc.localDescription);
            } catch {
                this.traceRtc(entry, 'local SDP failed');
            } finally {
                entry.makingOffer = false;
            }
        };
        this.setupConnectionMonitor(peerId, pc);
        if (isInitiator) {
            this.watchInitialConnection(peerId, entry, true);
            const audio = pc.addTransceiver('audio', { direction: 'sendrecv' });
            const track = this.localStream?.getAudioTracks()[0];
            if (track) await audio.sender.replaceTrack(track);
            if (this.peers.get(peerId) !== entry) return entry;
            entry.localChannel = pc.createDataChannel('game');
            if (!entry.dataChannel || main_crypto.public_key < peerId) this.setupDataChannel(peerId, entry.localChannel);
        }
        return entry;
    }

    traceRtc(entry, event, path = '') {
        if (!entry.rtcTrace) return;
        const {pc} = entry;
        const states = `${pc.iceConnectionState}/${pc.connectionState}/${entry.dataChannel?.readyState ?? 'none'}`;
        console.info(`RTC ${new Date().toISOString()} ${entry.rtcTrace} #${entry.number} ${entry.iceStage}/${entry.turnTransport} ${states} ${event}${path ? ' ' + path : ''}`);
    }

    async sampleRoute(entry, event) {
        const {pc} = entry;
        if (!pc.getStats) return;
        const id = entry.statsRequest = (entry.statsRequest ?? 0) + 1;
        const stats = await pc.getStats().catch(() => null);
        if (!stats || id !== entry.statsRequest) return;
        const transport = [...stats.values()].find(stat => stat.selectedCandidatePairId);
        const pair = stats.get(transport?.selectedCandidatePairId);
        if (!pair) {
            if (event !== 'pair changed') this.traceRtc(entry, event + ' selected=unknown');
            return;
        }
        const local = stats.get(pair.localCandidateId);
        const remote = stats.get(pair.remoteCandidateId);
        const protocol = local?.candidateType === 'relay' ? local.relayProtocol : local?.protocol;
        entry.relayProtocol = local?.candidateType === 'relay' ? local.relayProtocol : undefined;
        if (event !== 'pair changed' || entry.selectedPair !== pair.id) {
            this.traceRtc(entry, `ICE route ${event} ${local?.candidateType ?? 'unknown'}/${remote?.candidateType ?? 'unknown'} ${protocol ?? 'unknown'}`);
        }
        entry.selectedPair = pair.id;
    }

    watchSelectedPair(entry) {
        const sctp = entry.pc.sctp;
        const dtls = sctp?.transport;
        const ice = dtls?.iceTransport;
        if (!ice || entry.observedIce === ice) return;
        entry.observedIce = ice;
        ice.addEventListener('selectedcandidatepairchange', () => {
            if (!entry.intentionalClose) void this.sampleRoute(entry, 'pair changed');
        });
        for (const [label, transport] of [['SCTP', sctp], ['DTLS', dtls]]) {
            transport.addEventListener('statechange', () => {
                if (!entry.intentionalClose) this.traceRtc(entry, label + ' ' + transport.state);
            });
        }
    }

    watchInitialConnection(peerId, entry, waitingForAnswer) {
        entry.sdpTimedOut = false;
        clearTimeout(entry.retryTimer);
        const timeout = waitingForAnswer ? signalingTimeout : channelTimeout[entry.iceStage];
        const remaining = (this.recoveryDeadlines?.get(peerId) ?? Infinity) - performance.now();
        entry.retryTimer = setTimeout(() => {
            entry.retryTimer = null;
            if (this.peers.get(peerId) === entry && !this.checkDataChannel(peerId)) {
                const reason = waitingForAnswer ? 'SDP exchange timed out' : 'data channel open timed out';
                entry.sdpTimedOut = waitingForAnswer;
                this.traceRtc(entry, reason);
                this.attemptReconnect(peerId, reason).catch(console.error);
            }
        }, Math.max(0, Math.min(timeout, remaining)));
    }

    setupConnectionMonitor(peerId, pc) {
        const stateChanged = event => {
            const entry = this.peers.get(peerId);
            if (entry?.pc !== pc || entry.intentionalClose) return;
            this.traceRtc(entry, event);
            if (event === 'ICE state') {
                this.watchSelectedPair(entry);
                if (entry.hasOpened || ['connected', 'completed'].includes(pc.iceConnectionState)) {
                    void this.sampleRoute(entry, 'pair changed');
                }
            }
            if (this.checkDataChannel(peerId)) {
                entry.reportedFailure = null;
                this.reconnectAttempts.delete(peerId);
                this.recoveryDeadlines.delete(peerId);
                this.cancelLobbyPeerTimer(peerId);
                clearTimeout(entry.retryTimer);
                entry.retryTimer = null;
                entry.relayRecovery = false;
                entry.lossRecorded = false;
                entry.waitingForHost = false;
                if (entry.hasOpened) {
                    this.resumePeerRecoveries(peerId);
                    if (peerId === menu_functional.room_settings?.host) main_signaling.disconnectGuest();
                }
            }
            const states = [pc.connectionState, pc.iceConnectionState];
            const failure = states.find(state => state === 'failed' || state === 'closed') ||
                (states.includes('disconnected') && 'disconnected');
            if (failure && entry.reportedFailure !== failure) {
                entry.reportedFailure = failure;
                if (!entry.hasOpened && failure !== 'disconnected') {
                    clearTimeout(entry.retryTimer);
                    entry.retryTimer = null;
                }
                this.attemptReconnect(peerId, failure).catch(console.error);
            }
        };
        pc.oniceconnectionstatechange = () => stateChanged('ICE state');
        pc.onconnectionstatechange = () => stateChanged('connection state');
    }

    setupTrackRecovery(peerId, track, entry) {
        track.onended = () => {
            if (this.voiceMeters.get(peerId)?.track === track) this.removeVoiceMeter(peerId);
            if (!entry.intentionalClose && this.peers.get(peerId) === entry) console.warn(`[WebRTC] ${peerId} track ${track.kind} ended`);
        };
    }

    watchLobbyPeer(peerId, room, delay = this.lobbyLinkTimeout) {
        if (this.lobbyPeerTimers.has(peerId)) return;
        this.lobbyPeerTimers.set(peerId, setTimeout(async () => {
            this.lobbyPeerTimers.delete(peerId);
            const stillMissing = () => menu_functional.room_settings === room && menu_functional.is_host &&
                menu_functional.is_lobby && room.players[peerId] && !this.checkDataChannel(peerId);
            if (!stillMissing()) return;
            const entry = this.peers.get(peerId);
            if (entry) this.traceRtc(entry, 'lobby removal deadline');
            bugReports.connectionFailed('lobby player link timed out');
            const reply = await main_signaling.socketEmit('player_left', {
                player_id: peerId, room_id: room.room_id, reason: 'peer_connection_timeout'
            }, false, 3000).catch(() => null);
            if ((!reply?.success && reply?.error !== 'Player is not in the room') && stillMissing()) {
                this.watchLobbyPeer(peerId, room, 5000);
            }
        }, delay));
    }

    cancelLobbyPeerTimer(peerId) {
        clearTimeout(this.lobbyPeerTimers.get(peerId));
        this.lobbyPeerTimers.delete(peerId);
    }

    async attemptReconnect(peerId, reason) {
        const entry = this.peers.get(peerId);
        const room = menu_functional.room_settings;
        if (!room?.players[peerId] || !entry || entry.intentionalClose || entry.retryTimer || this.checkDataChannel(peerId)) return;
        this.traceRtc(entry, 'recover ' + reason);
        const openedHostLink = entry.hasOpened && (menu_functional.is_host || room.host === peerId);
        if (this.recoveryDeadlines && !this.recoveryDeadlines.has(peerId)) {
            this.recoveryDeadlines.set(peerId, performance.now() + this.lobbyLinkTimeout);
        }
        if (menu_functional.is_host && menu_functional.is_lobby) this.watchLobbyPeer(peerId, room);
        if (reason === 'disconnected' && entry.hasOpened) {
            entry.retryTimer = setTimeout(() => {
                entry.retryTimer = null;
                if (this.peers.get(peerId) === entry) this.attemptReconnect(peerId, 'disconnect timeout').catch(console.error);
            }, disconnectGrace);
            return;
        }
        if (entry.hasOpened && !entry.lossRecorded) {
            entry.lossRecorded = true;
            void this.sampleRoute(entry, 'before loss recovery');
            menu_functional.invalidateReady(peerId);
            if (entry.iceStage === 'direct') {
                const now = performance.now();
                const previous = this.directLosses.get(peerId)?.at(-1);
                this.directLosses.set(peerId, previous !== undefined && now - previous <= directLossWindow ? [previous, now] : [now]);
            }
        }
        if (!menu_functional.is_host && peerId !== room.host && !this.checkDataChannel(room.host)) {
            entry.waitingForHost = true;
            return;
        }
        const waitingForHost = entry.waitingForHost;
        entry.waitingForHost = false;
        const missingAnswer = entry.isInitiator && !entry.hasOpened && !entry.pc.remoteDescription;
        const expired = performance.now() >= (this.recoveryDeadlines?.get(peerId) ?? Infinity);
        if (!expired && !missingAnswer && this.turnEnabled && !entry.hasOpened && !waitingForHost) {
            if (!entry.isInitiator) return;
            if (await this.switchToTurn(peerId, entry, reason) || this.peers.get(peerId) !== entry ||
                entry.retryTimer || this.checkDataChannel(peerId)) return;
        }
        let attempts = this.reconnectAttempts.get(peerId) ?? 0;
        // Waiting for signaling on a previously open host link does not spend SDP attempts.
        if (!openedHostLink) this.reconnectAttempts.set(peerId, ++attempts);
        if (expired || attempts > this.maxReconnectAttempts) {
            const failure = (expired ? 'recovery deadline: ' : 'retry limit: ') + reason;
            this.closePeer(peerId, true, failure);
            bugReports.connectionFailed(failure);
            if (room.host === peerId) {
                // A lost link is enough to offer takeover. The server still decides who owns the room.
                ui_functional.updateButtons(game_logic.is_game ? 'game_be_host' : 'be_host');
                main_signaling.disconnectGuest();
            }
            return;
        }
        if (!entry.hasOpened && entry.isInitiator && !waitingForHost) {
            // A missing SDP answer can leave restartIce() waiting indefinitely for stable signaling.
            entry.retryTimer = setTimeout(() => {
                entry.retryTimer = null;
                if (this.peers.get(peerId) !== entry || menu_functional.room_settings !== room ||
                    !room.players[peerId] || this.checkDataChannel(peerId)) return;
                const turn = entry.iceStage === 'direct' ? null : {stage: entry.iceStage,
                    servers: entry.pc.getConfiguration().iceServers,
                    transport: entry.turnTransport, retryAll: entry.turnRetryAll};
                this.replacePeer(peerId, true, entry.serverSocket, turn, 'retry: ' + reason).catch(console.error);
            }, retryDelay);
            if (missingAnswer && room.status === 'lobby') {
                const accepted = await this.requestPeerRecovery(peerId, room, true);
                console.info('SDP answer missing', peerId, 'link=' + entry.number,
                    accepted ? 'recovery requested' : 'peer signaling unavailable');
            }
            return;
        }
        entry.retryTimer = setTimeout(() => {
            entry.retryTimer = null;
            if (this.peers.get(peerId) === entry && !this.checkDataChannel(peerId)) this.attemptReconnect(peerId, reason).catch(console.error);
        }, retryDelay);
        if (entry.hasOpened || waitingForHost) {
            if (await this.requestPeerRecovery(peerId, room)) return;
            if (this.peers.get(peerId) !== entry || menu_functional.room_settings !== room) return;
        }
        if (entry.hasOpened && entry.isInitiator && entry.iceStage === 'direct' && this.recoveryIceStage(peerId) !== 'direct' &&
            !menu_functional.is_host && room.host !== peerId && this.checkDataChannel(room.host)) {
            if (await this.switchToTurn(peerId, entry, reason) || this.peers.get(peerId) !== entry || this.checkDataChannel(peerId)) return;
        }
        if (room.host !== peerId && !menu_functional.is_host) {
            if (entry.pc.signalingState === 'closed' && menu_functional.room_settings?.host &&
                this.checkDataChannel(menu_functional.room_settings.host)) {
                this.closePeer(peerId, true, 'closed connection on retry');
                await this.createPeerConnection(peerId, true, null, true);
                return;
            }
            entry.relayRecovery = true;
            if (entry.isInitiator && entry.dataChannel?.readyState === 'closed') {
                entry.localChannel = entry.pc.createDataChannel('game');
                this.setupDataChannel(peerId, entry.localChannel);
            }
            await this.restartIce(entry);
        }
    }

    checkDataChannel(peerId) {
        const entry = this.peers.get(peerId);
        if (!entry || !entry.dataChannel) return false;
        const lost = ['disconnected', 'failed', 'closed'];
        return entry.dataChannel.readyState === 'open' && !lost.includes(entry.pc.connectionState) && !lost.includes(entry.pc.iceConnectionState);
    }

    async enableMicrophone() {
        const room = menu_functional.room_settings;
        if (!room || this.localStream) return;
        this.resumeVoiceAnalysis();
        const stream = await navigator.mediaDevices.getUserMedia({
            audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true, sampleRate: 48000}
        });
        if (menu_functional.room_settings !== room || this.localStream) {
            stream.getTracks().forEach(track => track.stop());
            return;
        }
        this.localStream = stream;
        const track = stream.getAudioTracks()[0];
        try {
            for (const {pc} of this.peers.values()) {
                if (this.localStream !== stream) return;
                if (pc.signalingState === 'closed') continue;
                const audio = pc.getTransceivers().find(t => !t.stopped && t.receiver.track.kind === 'audio');
                if (audio) {
                    audio.direction = 'sendrecv';
                    if (audio.sender.track !== track) await audio.sender.replaceTrack(track);
                } else pc.addTrack(track, stream);
            }
        } catch (error) {
            if (this.localStream !== stream) return;
            track.stop();
            this.localStream = null;
            throw error;
        }
        if (this.localStream === stream) this.watchVoice(main_crypto.public_key, stream);
    }

    handleRemoteAudio(peerId, stream) {
        this.watchVoice(peerId, stream);
        const existing = this.audioElements.get(peerId);
        if (existing) {
            existing.srcObject = stream;
            this.mutePeer(peerId);
            return;
        }

        const audio = document.createElement('audio');
        audio.autoplay = true;
        audio.playsInline = true;
        audio.srcObject = stream;
        audio.style.display = 'none';
        audio.play?.().catch(() => {});
        
        (document.getElementById('remote-audio-container') || document.body).appendChild(audio);
        this.audioElements.set(peerId, audio);
        this.mutePeer(peerId);
    }

    resumeVoiceAnalysis() {
        const AudioContext = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AudioContext) return;
        if (!this.voiceContext) {
            try {
                this.voiceContext = new AudioContext();
            } catch {
                return;
            }
            this.voiceEvents = new AbortController();
            for (const event of ['click', 'keydown']) {
                document.addEventListener(event, () => this.resumeVoiceAnalysis(), {
                    capture: true, signal: this.voiceEvents.signal
                });
            }
        }
        if (this.voiceContext.state !== 'running') this.voiceContext.resume().catch(() => {});
        return this.voiceContext;
    }

    watchVoice(peerId, stream) {
        this.removeVoiceMeter(peerId);
        const track = stream.getAudioTracks()[0];
        if (!track) return;
        const context = this.voiceContext || this.resumeVoiceAnalysis();
        if (!context) return;
        try {
            const analyser = context.createAnalyser();
            analyser.fftSize = 1024;
            const source = context.createMediaStreamSource(stream);
            source.connect(analyser);
            this.voiceMeters.set(peerId, {track, source, analyser, samples: new Uint8Array(analyser.fftSize), until: 0});
            this.voiceTimer ??= setInterval(() => this.updateVoiceActivity(), 100);
        } catch (error) {
            console.warn('Voice indicator is unavailable:', error);
        }
    }

    updateVoiceActivity() {
        if (document.hidden) return;
        const now = performance.now();
        for (const [peerId, meter] of this.voiceMeters) {
            const {track, analyser, samples} = meter;
            const audio = this.audioElements.get(peerId);
            const audible = peerId === main_crypto.public_key ? track.enabled :
                audio && !audio.muted && this.checkDataChannel(peerId);
            let level = 0;
            if (audible && track.readyState === 'live' && !track.muted && this.voiceContext.state === 'running') {
                analyser.getByteTimeDomainData(samples);
                let energy = 0;
                for (const sample of samples) energy += (sample - 128) ** 2;
                const rms = Math.sqrt(energy / samples.length) / 128;
                if (rms > .018) {
                    meter.until = now + 300;
                    level = Math.min(1, .25 + (rms - .018) * 9);
                } else if (now < meter.until) level = .25;
            } else meter.until = 0;
            if (level || meter.level) ui_functional.setVoiceLevel(peerId, level);
            meter.level = level;
        }
    }

    removeVoiceMeter(peerId) {
        const meter = this.voiceMeters.get(peerId);
        if (!meter) return;
        meter.source.disconnect();
        this.voiceMeters.delete(peerId);
        if (meter.level) ui_functional.setVoiceLevel(peerId, 0);
        if (!this.voiceMeters.size) {
            clearInterval(this.voiceTimer);
            this.voiceTimer = null;
        }
    }

    removeAudioElement(peerId) {
        this.removeVoiceMeter(peerId);
        const audio = this.audioElements.get(peerId);
        if (audio) {
            audio.srcObject = null;
            audio.remove();
            this.audioElements.delete(peerId);
        }
    }

    toggleLocalMute() {
        if (!this.localStream) return false;
        const track = this.localStream.getAudioTracks()[0];
        if (!track) return false;
        track.enabled = !track.enabled;
        return track.enabled;
    }

    isLocalMuted() {
        if (!this.localStream) return true;
        const track = this.localStream.getAudioTracks()[0];
        return track ? !track.enabled : true;
    }

    mutePeer(peerId, muted) {
        if (muted === true) this.mutedPeers.add(peerId);
        if (muted === false) this.mutedPeers.delete(peerId);
        const audio = this.audioElements.get(peerId);
        if (!audio) return;
        const separated = game_logic.is_game &&
            game_logic.is_out === Boolean(game_logic.game_settings?.players[peerId]);
        audio.muted = this.isAllMuted || this.mutedPeers.has(peerId) || separated;
    }

    muteAll() {
        this.isAllMuted = !this.isAllMuted;
        for (const peerId of this.audioElements.keys()) {
            this.mutePeer(peerId);
        }

        return this.isAllMuted;
    }

    closePeer(peerId, notify = true, reason = 'application requested close', replacing = false) {
        const entry = this.peers.get(peerId);
        if (entry) {
            entry.intentionalClose = true;
            if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
        }
        this.reconnectAttempts.delete(peerId);
        this.directLosses.delete(peerId);
        if (!replacing) {
            this.remoteAttempts?.delete(peerId);
            this.pendingIce?.delete(peerId);
            this.recoveryDeadlines?.delete(peerId);
        }
        this.removeAudioElement(peerId);
        this.mutedPeers.delete(peerId);
        if (!entry) return;
        if (notify && entry.hasOpened) menu_functional.invalidateReady(peerId);
        this.traceRtc(entry, 'peer closed ' + reason + ' iceErrors=' + (Array.from(entry.iceErrors ?? []).join(',') || 'none'));
        try { if (entry.dataChannel) entry.dataChannel.close(); } catch(e){}
        try { entry.pc.close(); } catch(e){}
        this.peers.delete(peerId);
    }

    destroy() {
        this.relayQueue = Promise.resolve();
        this.pendingPairRecoveries.clear();
        this.isAllMuted = false;
        this.pendingIce.clear();
        this.remoteAttempts.clear();
        this.recoveryDeadlines.clear();
        this.reconnectAttempts.clear();
        this.directLosses.clear();
        for (const timer of this.lobbyPeerTimers.values()) clearTimeout(timer);
        this.lobbyPeerTimers.clear();
        this.rateLimitStore.clear();
        for (const peerId of Array.from(this.peers.keys())) {
            this.closePeer(peerId, false, 'leaving room');
        }
        for (const peerId of Array.from(this.audioElements.keys())) {
            this.removeAudioElement(peerId);
        }
        this.mutedPeers.clear();
        if (this.localStream) {
            this.localStream.getTracks().forEach(t => t.stop());
            this.localStream = null;
        }
        for (const peerId of this.voiceMeters.keys()) this.removeVoiceMeter(peerId);
        this.voiceEvents?.abort();
        this.voiceEvents = null;
        this.voiceContext?.close().catch(() => {});
        this.voiceContext = null;
    }

    setupDataChannel(peerId, dc) {
        dc.onopen = () => {
            const entry = this.peers.get(peerId);
            if (!entry || entry.dataChannel !== dc) return;
            this.traceRtc(entry, 'DC open');
            this.watchSelectedPair(entry);
            void this.sampleRoute(entry, 'open');
            if (entry.remoteSupportsProbe) void this.probeChannel(dc).then(ok => {
                if (!entry.intentionalClose && entry.dataChannel === dc) {
                    this.traceRtc(entry, ok ? 'DC round trip ok' : 'DC round trip timed out');
                }
            });
            this.reconnectAttempts.delete(peerId);
            this.recoveryDeadlines.delete(peerId);
            entry.hasOpened = true;
            main_signaling.finishPairSignaling(peerId);
            this.cancelLobbyPeerTimer(peerId);
            entry.lossRecorded = false;
            entry.waitingForHost = false;
            clearTimeout(entry.retryTimer);
            entry.retryTimer = null;
            entry.serverSocket = null;
            entry.relayRecovery = false;
            const room = menu_functional.room_settings;
            if (!room) return;
            if (menu_functional.is_host && room.status === 'lobby') {
                main_signaling.sendLobbyRoster(room, peerId)?.catch(console.error);
            } else if (menu_functional.is_host && main_signaling.startPacket?.settings.game_id === room.game_id) {
                this.roomMessage('init_game_start', main_signaling.startPacket, peerId).catch(console.error);
            }
            this.replaySetupInputs(peerId).catch(console.error);
            if (peerId === room.host && !menu_functional.is_host) {
                main_signaling.disconnectGuest();
                main_signaling.finishMatch();
                if (menu_functional.pendingLobbyJoin === room) menu_functional.menu_resolve?.(room);
                ui_functional.updateButtons(game_logic.is_game || !menu_functional.is_lobby ? 'game' : 'not_host');
                if (!menu_functional.is_lobby) {
                    for (const id of Object.keys(room.players)) {
                        if (id !== peerId && id !== main_crypto.public_key && !this.peers.has(id)) {
                            this.createPeerConnection(id, true, null, !game_logic.is_game).catch(console.error);
                        }
                    }
                }
            }
            const onOpen = entry.onOpen;
            entry.onOpen = null;
            Promise.resolve(onOpen?.()).then(() => {
                if (this.peers.get(peerId) === entry) this.resumePeerRecoveries(peerId);
            }).catch(console.error);
            const restore = menu_functional.pendingGameState;
            if (restore) {
                this.roomMessage('state_request', {game_id: room.game_id, request: restore.request}, peerId).catch(console.error);
                game_logic.stateControl('restore', restore).catch(console.error);
            }
        };
        dc.onclosing = () => {
            const entry = this.peers.get(peerId);
            if (entry?.dataChannel === dc && !entry.intentionalClose) {
                this.traceRtc(entry, 'DC closing');
                void this.sampleRoute(entry, 'DC closing');
            }
        };
        dc.onclose = () => {
            const e = this.peers.get(peerId);
            if (!e || e.intentionalClose || e.dataChannel !== dc) return;
            this.traceRtc(e, 'DC close');
            this.attemptReconnect(peerId, 'datachannel-closed').catch(console.error);
        };
        dc.onerror = ({error}) => {
            const entry = this.peers.get(peerId);
            if (entry?.dataChannel !== dc || entry.intentionalClose) return;
            const code = error?.sctpCauseCode;
            this.traceRtc(entry, Number.isInteger(code) ? 'DC error sctpCode=' + code : 'DC error');
        };
        dc.onmessage = (ev) => {
            let msg;
            try {
                if (typeof ev.data !== 'string' || ev.data.length > 8192) return;
                msg = JSON.parse(ev.data);
                const entry = this.peers.get(peerId);
                if (!entry || entry.dataChannel !== dc) return;
                // Probes can arrive between two chunks of the same game packet.
                if (typeof msg?.rtcPing === 'string' && msg.rtcPing.length === 36) {
                    if (dc.readyState === 'open') dc.send(JSON.stringify({rtcPong: msg.rtcPing}));
                    return;
                }
                if (typeof msg?.rtcPong === 'string') return;
                if (typeof msg?.chunk === 'string') {
                    if (msg.index === 0) entry.transfer = {id: msg.id, parts: [], size: 0, expires: performance.now() + 30000};
                    const transfer = entry.transfer;
                    if (!transfer || transfer.id !== msg.id || transfer.parts.length !== msg.index ||
                        transfer.expires < performance.now() || msg.chunk.length > 8192) {
                        entry.transfer = null;
                        return;
                    }
                    const part = Uint8Array.from(atob(msg.chunk), ch => ch.charCodeAt(0));
                    if (!part.length || transfer.size + part.length > this.messageLimit) {
                        entry.transfer = null;
                        return;
                    }
                    transfer.parts.push(part);
                    transfer.size += part.length;
                    if (!msg.final) return;

                    entry.transfer = null;
                    const assembled = new Uint8Array(transfer.size);
                    let offset = 0;
                    for (const bytes of transfer.parts) {
                        assembled.set(bytes, offset);
                        offset += bytes.length;
                    }
                    msg = JSON.parse(this.decoder.decode(assembled));
                } else {
                    entry.transfer = null;
                }
                if (!msg || typeof msg !== 'object') return;
            } catch (e) {
                console.warn('Invalid data frame from peer', peerId);
                return;
            }
    
            if (msg.type === 'room_message' || msg.type === 'webrtc_message') {
                const entry = this.peers.get(peerId);
                entry.controlMessages = (entry.controlMessages || Promise.resolve())
                    .then(() => this.handleGameMessage(peerId, msg, dc)).catch(console.error);
            } else {
                this.handleGameMessage(peerId, msg, dc).catch(console.error);
            }
        };
    
        const entry = this.peers.get(peerId);
        if (!entry) return;
        entry.dataChannel = dc;
        entry.transfer = null;
        this.peers.set(peerId, entry);
    }

    async sendToPeer(peerId, message, encoded) {
        const entry = this.peers.get(peerId);
        const dc = entry?.dataChannel;
        if (!this.checkDataChannel(peerId)) return false;
        const json = typeof message === 'string' ? message : JSON.stringify(message);
        const bytes = encoded ?? this.encoder.encode(json);
        if (bytes.length > this.messageLimit || entry.queuedBytes + bytes.length > 2 * this.messageLimit) return false;

        entry.queuedBytes += bytes.length;
        const send = (entry.sending ?? Promise.resolve()).then(async () => {
            const sctpLimit = Math.min(entry.pc.sctp?.maxMessageSize || 8192, 8192);
            const chunkSize = Math.min(6000, Math.floor((sctpLimit - 128) * 3 / 4));
            if (chunkSize < 1) return false;
            const id = bytes.length > sctpLimit ? crypto.randomUUID() : null;
            dc.bufferedAmountLowThreshold = 128 * 1024;
            for (let start = 0, index = 0; start < bytes.length; start += chunkSize, index++) {
                if (dc.bufferedAmount > dc.bufferedAmountLowThreshold) {
                    const drained = await new Promise(resolve => {
                        const finish = ok => {
                            clearTimeout(timer);
                            dc.removeEventListener('bufferedamountlow', ready);
                            dc.removeEventListener('close', closed);
                            resolve(ok);
                        };
                        const ready = () => finish(true);
                        const closed = () => finish(false);
                        const timer = setTimeout(closed, 5000);
                        dc.addEventListener('bufferedamountlow', ready, {once: true});
                        dc.addEventListener('close', closed, {once: true});
                        if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) ready();
                    });
                    if (!drained) return false;
                }
                if (this.peers.get(peerId) !== entry || entry.dataChannel !== dc || !this.checkDataChannel(peerId)) return false;
                if (!id) {
                    dc.send(json);
                    break;
                }
                const end = start + chunkSize;
                dc.send(JSON.stringify({id, index, chunk: btoa(String.fromCharCode(...bytes.subarray(start, end))),
                    final: end >= bytes.length}));
            }
            return true;
        }).catch(error => {
            console.warn('Data channel send failed:', error.message);
            return false;
        }).finally(() => { entry.queuedBytes -= bytes.length; });
        entry.sending = send;
        return send;
    }

    broadcast(message) {
        const json = JSON.stringify(message);
        const bytes = this.encoder.encode(json);
        return Promise.all([...this.peers.keys()].map(peerId => this.sendToPeer(peerId, json, bytes)));
    }

    checkRateLimit(peerId, maxMessages = 1, windowMs = 10000, messageType) {
        const now = performance.now();
        const key = peerId + ':' + messageType;
        const history = this.rateLimitStore.get(key) || [];
        const validHistory = history.filter(timestamp => now - timestamp < windowMs);
        if (validHistory.length >= maxMessages) return false;
        validHistory.push(now);
        this.rateLimitStore.set(key, validHistory);
        return true; 
    }

    cleanup() {
        const now = performance.now();
        for (const [key, request] of this.pendingPairRecoveries) {
            if (request.expiresAt <= now) this.pendingPairRecoveries.delete(key);
        }
        for (const [peerId, history] of this.rateLimitStore.entries()) {
          const valid = history.filter(ts => now - ts < 60000);
          if (valid.length === 0) {
            this.rateLimitStore.delete(peerId);
          } else {
            this.rateLimitStore.set(peerId, valid);
          }
        }
    }

    async mediaMessage(messageName, data = null) {
        const room = menu_functional.room_settings;
        if (!room || !data) return;
        const message = {
            type: "media_message",
            timestamp: protocolClock.now(),
            sender: main_crypto.public_key,
            sig: null, 
            message_name: messageName,
            identificators: {room_id: room.room_id},
            data
        };
        
        message.sig = await main_crypto.signMessage(message);

        if (menu_functional.room_settings !== room) return;
        if (data.recipient) return this.sendToPeer(data.recipient, message);
        return this.broadcast(message);

    }

    async roomMessage(messageName, data = null, recipient = null){
        const room = menu_functional.room_settings;
        if (!room) return false;
        const message = {
            type: "room_message",
            timestamp: protocolClock.now(),
            sender: main_crypto.public_key,
            sig: null,
            message_name: messageName,
            identificators: {
                room_id: room.room_id,
                host: room.host,
            },
            data: data ?? {}
        };

        message.sig = await main_crypto.signMessage(message);

        if (menu_functional.room_settings !== room) return false;
        if (messageName === 'phase_vote') main_consensus.phaseVote(main_crypto.public_key, data, false, message);
        if (recipient) return this.sendToPeer(recipient, message);
        return (await this.broadcast(message)).every(Boolean);
    }

    async gameMessage(messageName, data = null) {
        if (game_logic.is_out || !game_logic.is_game) return;
        const {game_settings: match, current_round: round, stage_index: stage, message_index: step} = game_logic;
        const attempt = game_logic.encryptedVote;
        const current = game_logic.stages[stage]?.messages[step]?.name;
        const stageMessage = messageName === current;
        const prior = stageMessage ? game_logic.history[game_logic.phaseKey()]?.[main_crypto.public_key] : null;
        if (stageMessage) data = game_logic.outbox[step] ?? prior ?? data;
        const message = (stageMessage && (game_logic.outboxPackets?.[step] ||
            game_logic.signedInputs[game_logic.phaseKey()]?.[main_crypto.public_key])) || {
            type: 'game_message',
            timestamp: protocolClock.now(),
            sender: main_crypto.public_key,
            message_name: messageName,
            identificators: {game_id: match.game_id, round, stage, step, attempt: attempt?.key},
            data: data || {}
        };
        message.sig ??= await main_crypto.signMessage(message);
        if (stageMessage && game_logic.is_game && game_logic.game_settings === match &&
            game_logic.current_round === round && game_logic.stage_index === stage && game_logic.message_index === step &&
            game_logic.encryptedVote === attempt) {
            game_logic.outbox[step] = data;
            (game_logic.outboxPackets ??= {})[step] = message;
            (game_logic.signedInputs[game_logic.phaseKey()] ??= {})[main_crypto.public_key] = message;
            await game_logic.saveCheckpoint();
        }

        try {
            if (!game_logic.is_game || game_logic.game_settings !== match ||
                (attempt && (attempt !== game_logic.encryptedVote || attempt.failed.size))) return false;
            main_consensus.packets.set(main_consensus.packetHash(message), message);
            const players = Object.keys(match.players);
            if (players.length === 1 && players[0] === main_crypto.public_key) {
                this.broadcast(message);
                return message.data;
            }
            if (prior) {
                this.broadcast(message);
                return prior;
            }
            const decision = main_consensus.waitConsensusDecision(message);
            this.broadcast(message);
            return await decision;
        } catch (error) {
            bugReports.crash('network', error);
            console.error('Critical network error:', error);
            return false;
        }
    }

    async consensusMessage(packet, hash, recipient = null) {
        if (game_logic.is_out) return;
        const {game_id, round, stage, step, attempt} = packet.identificators;
        const identificators = {game_id, round, stage, step, attempt_hash: main_consensus.attemptHash(attempt)};
        const receipt = {author: packet.sender, name: packet.message_name, hash};
        const name = game_logic.stages?.[stage]?.messages[step]?.name;
        // Shuffle confirmations unblock the next sender, so send them immediately.
        if (recipient || name !== receipt.name || name === 'shuffle_and_reencryption') {
            return this.sendConsensusRelay(identificators, receipt, recipient);
        }
        const key = [game_id, round, stage, step, identificators.attempt_hash].join(':');
        const batches = this.consensusRelayBatches ??= new Map();
        if (!batches.has(key)) {
            const receipts = new Map();
            const room = menu_functional.room_settings;
            batches.set(key, receipts);
            setTimeout(() => {
                batches.delete(key);
                // The last ballots may still be in flight when this player reaches the lobby.
                if (menu_functional.room_settings !== room || room.game_id !== game_id) return;
                const items = [...receipts.values()];
                this.sendConsensusRelay(identificators, items.length === 1 ? items[0] : items).catch(console.error);
            }, 24);
        }
        const receipts = batches.get(key);
        if (!receipts.has(receipt.author)) receipts.set(receipt.author, receipt);
    }

    async replaySetupInputs(recipient = null) {
        const game = game_logic.game_settings;
        const own = main_crypto.public_key;
        if (!game_logic.is_game || game_logic.is_out || game_logic.current_round > 1 ||
            (!recipient && game_logic.stage_index > GAME_STAGE.MAFIA_CONNECT)) return;
        const phases = recipient ? Object.values(game_logic.signedInputs) : [game_logic.signedInputs[game_logic.phaseKey()]];
        for (const phase of phases) {
            for (const packet of Object.values(phase ?? {})) {
                const ids = packet.identificators;
                if (!game_logic.is_game || game_logic.game_settings !== game) return;
                if (ids.game_id !== game.game_id || ids.round !== 0 || ids.stage > GAME_STAGE.MAFIA_CONNECT) continue;
                if (packet.sender === own) {
                    await (recipient ? this.sendToPeer(recipient, packet) : this.broadcast(packet));
                } else {
                    const hash = main_consensus.packetHash(packet);
                    if (main_consensus.entry(packet)?.receipts.get(own) === hash) {
                        await this.consensusMessage(packet, hash, recipient);
                    }
                }
            }
        }
    }

    async sendConsensusRelay(identificators, data, recipient) {
        const room = menu_functional.room_settings;
        const message = {
            type: "consensus_message",
            timestamp: protocolClock.now(),
            sender: main_crypto.public_key,
            sig: null,
            message_name: 'consensus_relay',
            identificators,
            data
        };

        message.sig = await main_crypto.signMessage(message);
        if (menu_functional.room_settings !== room || room?.game_id !== identificators.game_id) return false;
        return recipient ? this.sendToPeer(recipient, message) : this.broadcast(message);

    }

    async webRTCmessages(messageName, data = null) {
        const room = menu_functional.room_settings;
        if (!room || !data) return false;
        const message = {
            type: "webrtc_message",
            timestamp: protocolClock.now(),
            sender: main_crypto.public_key,
            sig: null, 
            message_name: messageName,
            identificators: {room_id: room.room_id},
            data
        };
        
        message.sig = await main_crypto.signMessage(message);

        if (menu_functional.room_settings !== room) return false;
        const target = messageName === 'webrtc_relay' ? data.relayer
            : messageName === 'webrtc_relayed' ? data.data.target_peer_id : data.target_peer_id;
        return this.sendToPeer(target, message);

    }

    async handleGameMessage(peerId, msg, channel = null) {

        if (!menu_functional.room_settings) return;
        if (!msg || msg.sender !== peerId) return;
        const room = menu_functional.room_settings;
        const room_list = Object.keys(room.players).sort();
        if (!Number.isSafeInteger(msg.timestamp)) return;
        const age = protocolClock.now() - msg.timestamp;
        if (age < -30000 || (age > 30000 && msg.type !== 'game_message')) {
            if (msg.message_name === 'game_ready' && channel && this.peers.get(peerId)?.dataChannel === channel) {
                this.traceRtc(this.peers.get(peerId), 'ready timestamp rejected ageSeconds=' + Math.round(age / 1000));
            }
            return;
        }

        if (!await main_crypto.verifyMessage(msg) || menu_functional.room_settings !== room || !room.players[peerId] ||
            (channel && this.peers.get(peerId)?.dataChannel !== channel)) return;
        if (msg.data == null) return;
        const players_list = Object.keys(game_logic.game_settings?.players || {}).sort();

        switch (msg.type) {

            case "media_message":
                if (msg.identificators?.room_id !== room.room_id) return;
                if (!this.checkRateLimit(msg.sender, 1, 5000,
                    msg.message_name === 'chat_text' && msg.data.recipient ? 'mafia_chat' : msg.type)) return;
                ui_functional.mediaMessage(msg.sender, msg.message_name, msg.data);

                break;

            case "room_message":
                if (!room_list.includes(peerId)) return;
                if (!menu_functional.is_lobby && !['be_host', 'player_left', 'player_reconnect', 'leave_lobby',
                    'room_connection_replaced', 'game_over', 'match_closed', 'phase_vote', 'phase_vote_request', 'phase_vote_replay',
                    'game_packet_request', 'game_packets', 'state_request', 'state_snapshot'].includes(msg.message_name)) return;
                if (!msg.identificators) return;
                if (msg.identificators.room_id !== menu_functional.room_settings.room_id) return;
                if (msg.sender !== menu_functional.room_settings.host && menu_functional.room_settings.host !== main_crypto.public_key && !['be_host', 'leave_lobby', 'player_left',
                    'phase_vote', 'phase_vote_request', 'phase_vote_replay', 'game_packet_request', 'game_packets',
                    'state_request', 'state_snapshot'].includes(msg.message_name)) return;
                
                if (['phase_vote_request', 'game_packet_request', 'state_request'].includes(msg.message_name) &&
                    !this.checkRateLimit(msg.sender, 4, 2000, msg.message_name)) return;
                await menu_functional.roomMessage(msg.sender, msg.message_name, msg.data, msg);

                break;

            case "game_message":
                if (players_list.includes(peerId)) await this.receiveGamePacket(msg);
                break;
            
            case "consensus_message":
                if (!players_list.includes(peerId)) return;
                if (!game_logic.is_game) return;
                if (!game_logic.game_settings.players.hasOwnProperty(msg.sender)) return;
                if (!msg.identificators) return;
                if (msg.identificators.game_id !== game_logic.game_settings.game_id) return;

                if (msg.message_name === 'consensus_relay') {
                    const receipts = Array.isArray(msg.data) ? msg.data : [msg.data];
                    if (!receipts.length || receipts.length > 14) return;
                    for (const receipt of receipts) {
                        if (!receipt || typeof receipt !== 'object') continue;
                        const {author, name, hash} = receipt;
                        await main_consensus.consensusAdoption(msg.sender,
                            {sender: author, message_name: name, identificators: msg.identificators}, hash);
                    }
                }
                
                break;

            case "webrtc_message":
                if (msg.identificators?.room_id !== room.room_id) return;
                switch(msg.message_name) {
                    case "webrtc_recovery_request": {
                        const {target_peer_id, player_id, ice_stage} = msg.data;
                        if (!menu_functional.is_host || target_peer_id !== main_crypto.public_key ||
                            player_id === peerId || player_id === target_peer_id || !room_list.includes(player_id)) return;
                        const [initiator, partner] = [peerId, player_id].sort();
                        const key = `${initiator}:${partner}`;
                        const previous = this.pendingPairRecoveries.get(key);
                        const request = {room, initiator, partner};
                        const pending = previous?.room === room && previous.expiresAt > performance.now() ? previous : null;
                        request.viaServer = pending?.viaServer || (room.status === 'lobby' && msg.data.via_server === true);
                        request.iceStage = iceStages[Math.max(0, iceStages.indexOf(ice_stage), iceStages.indexOf(pending?.iceStage))];
                        request.expiresAt = performance.now() + recoveryRequestLifetime;
                        this.pendingPairRecoveries.set(key, request);
                        return this.flushPairRecoveries(room);
                    }
                    case "webrtc_recover":
                        if (peerId === room.host && msg.data.target_peer_id === main_crypto.public_key) {
                            await this.recoverPeer({room_id: room.room_id, player_id: msg.data.player_id, ice_stage: msg.data.ice_stage});
                        }
                        break;
                    case "webrtc_rendezvous":
                        if (peerId === room.host && menu_functional.is_lobby && msg.data.target_peer_id === main_crypto.public_key) {
                            await main_signaling.addSignalingPeer(room.room_id, msg.data.player_id, msg.data.lobby_player);
                            await main_signaling.signalLobbyPair(room, msg.data.player_id, msg.data.ice_stage);
                        }
                        break;
                    case "webrtc_direct": {
                        const {target_peer_id, webrtc_type, payload} = msg.data;
                        if (target_peer_id !== main_crypto.public_key) return;
                        const field = webrtc_type === 'ice_candidate' ? 'candidate' : webrtc_type;
                        await this.webRTCfunctions(webrtc_type, {from: peerId, [field]: payload});
                        break;
                    }
                    case "webrtc_relay": {
                        const { relayer, target_peer_id} = msg.data;
                        if (!menu_functional.is_host || relayer !== main_crypto.public_key || !room_list.includes(target_peer_id)) return;
                        const target = this.peers.get(target_peer_id);
                        if (this.checkDataChannel(target_peer_id)) {
                            this.relayQueue = this.relayQueue.then(() => {
                                if (menu_functional.room_settings === room) return this.webRTCmessages('webrtc_relayed', msg);
                            }).catch(console.error);
                        } else if (target) {
                            target.pendingRelays ??= [];
                            if (target.pendingRelays.length < 128) target.pendingRelays.push(msg);
                        }
                        break;
                    }
                    
                    case "webrtc_relayed": {
                        if (peerId !== menu_functional.room_settings.host) return;
                        const relay = msg.data;
                        if (!room_list.includes(relay.sender)) return;

                        if (relay.type !== 'webrtc_message' || relay.message_name !== 'webrtc_relay' ||
                            relay.identificators?.room_id !== room.room_id || !Number.isFinite(relay.timestamp) ||
                            Math.abs(protocolClock.now() - relay.timestamp) > 30000 || !await main_crypto.verifyMessage(relay)) return;

                        const {relayer, target_peer_id, webrtc_type, payload, restart, replace_peer} = relay.data;
                        if (relayer !== msg.sender) return;
                        if (target_peer_id !== main_crypto.public_key) return;

                        if (webrtc_type === 'offer') await this.webRTCfunctions('offer', {from: relay.sender, offer: payload, restart, replace_peer});
                        else if (webrtc_type === 'answer') await this.webRTCfunctions('answer', {from: relay.sender, answer: payload});
                        else if (webrtc_type === 'ice_candidate') await this.webRTCfunctions('ice_candidate', {from: relay.sender, candidate: payload});
                        break;
                    }
                }

                break;

            default:
                console.warn("Unknown message:", msg);
                break;
        }
    }

    /** @param {GamePacket} packet */
    async receiveGamePacket(packet) {
        const ids = packet.identificators;
        const game = game_logic.game_settings;
        if (!game_logic.is_game || ids?.game_id !== game?.game_id || !game.players[packet.sender] ||
            !Number.isInteger(ids.round) || ids.round < 0 || Math.abs(ids.round - game_logic.current_round) > 1 ||
            !Number.isInteger(ids.stage) || !game_logic.stages?.[ids.stage] || !Number.isInteger(ids.step) ||
            ids.step < 0 || ids.step > game_logic.stages[ids.stage].messages.length ||
            !Number.isFinite(packet.timestamp) || packet.timestamp > protocolClock.now() + 30000) return;
        const name = game_logic.stages[ids.stage].messages[ids.step]?.name;
        if (name !== packet.message_name && (protocolClock.now() - packet.timestamp > 30000 ||
            !['kick_player', 'extra_time', 'leave_game'].includes(packet.message_name))) return;
        const entry = main_consensus.entry(packet);
        if (!entry) return;
        const hash = main_consensus.packetHash(packet);
        // A different original must be backed by a packet or phase quorum.
        if (entry.originalHash && entry.originalHash !== hash && (entry.counts.get(hash) ?? 0) <= entry.voters.size / 2) {
            const players = Object.keys(game.players).sort();
            const key = [ids.game_id, ids.round, ids.stage, ids.step, players.join(',')].join(':');
            const decision = main_consensus.phaseDecision(main_consensus.phaseVotes.get(key), players);
            if (decision?.hashes[players.indexOf(packet.sender)] !== hash) return;
        }
        entry.originalHash ??= hash;
        main_consensus.packets.set(hash, packet);
        if (!entry.voters.size) return this.acceptGameMessage(packet);
        const own = main_crypto.public_key;
        const localVoter = !game_logic.is_out && entry.voters.has(own) && !entry.receipts.has(own);
        if (localVoter) this.consensusMessage(packet, hash).catch(console.error);
        await main_consensus.consensusAdoption(localVoter ? own : null, packet, hash);
    }

    async acceptGameMessage(message) {
        const {game_id, round, stage, step, attempt} = message.identificators;
        const game = game_logic.game_settings;
        if (!game_logic.is_game || game?.game_id !== game_id || !game.players[message.sender]) return;
        const phase = game_logic.phaseKey(round, stage, step, attempt ?? '');
        if (game_logic.stages[stage]?.messages[step]?.name === message.message_name) {
            (game_logic.history[phase] ??= {})[message.sender] = message.data;
            (game_logic.signedInputs[phase] ??= {})[message.sender] = message;
        }
        if (phase === game_logic.phaseKey() || ['leave_game', 'kick_player'].includes(message.message_name)) {
            await game_logic.gameMessage(message.sender, message.message_name, message.data);
        }
    }

    async webRTCfunctions(type, payload, viaServer = false) {
        const from = payload?.from;
        const room = menu_functional.room_settings;
        if (!room?.players[from] || from === main_crypto.public_key || (viaServer && payload.room_id && payload.room_id !== room.room_id)) return;
        let entry = this.peers.get(from);
        const candidate = type === 'ice_candidate' && payload.candidate;
        const description = payload[type];
        const signal = candidate || description;
        if (signal?.forNumber && (signal.forSession !== this.rtcSession || signal.forNumber !== entry?.number)) return;
        const numbered = typeof signal?.rtcSession === 'string' && Number.isSafeInteger(signal.rtcNumber) && signal.rtcNumber > 0;
        const last = this.remoteAttempts?.get(from);
        if (numbered && last?.session === signal.rtcSession &&
            (signal.rtcNumber < last.number || (signal.rtcNumber === last.number && last.localNumber !== entry?.number &&
                (!entry || signal.forNumber !== entry.number)))) return;
        const knownSession = numbered && entry?.remoteSession === signal.rtcSession;
        if (knownSession && signal.rtcNumber < entry.remoteNumber) return;
        const differentConnection = numbered && entry?.remoteNumber &&
            (!knownSession || signal.rtcNumber !== entry.remoteNumber);
        const currentStage = entry?.iceStage ?? 'direct';
        const legacyTurnStage = currentStage !== 'direct' ? currentStage
            : this.turnCredentials?.primary.length && !this.turnCredentials.fallback.length ? 'primary' : 'fallback';
        const iceStage = signalingIceStage(candidate || description, legacyTurnStage);
        const stageChanged = currentStage !== iceStage;
        const olderStage = iceStages.indexOf(iceStage) < iceStages.indexOf(currentStage);
        if (candidate && (!entry || stageChanged || differentConnection)) {
            if (olderStage && !differentConnection) return;
            const candidates = this.pendingIce.get(from) || [];
            if (candidates.length < 128) candidates.push(candidate);
            this.pendingIce.set(from, candidates);
            return;
        }
        const offer = type === 'offer' && description?.type === 'offer';
        if (differentConnection && !offer) return;
        const sameConnection = knownSession && signal.rtcNumber === entry.remoteNumber;
        const replace = offer && !sameConnection && (differentConnection || payload.replace_peer || (viaServer &&
            (entry?.replaceOnOffer || (entry?.serverSocket && entry.serverSocket !== payload.socket_id))));
        if (entry && stageChanged && (!offer || (olderStage && !(iceStage === 'direct' && replace)))) return;

        let turn = null;
        if (offer && iceStage !== 'direct' && (stageChanged || replace)) {
            const servers = (await this.availableTurnServers())?.[iceStage];
            if (!servers?.length || menu_functional.room_settings !== room || this.peers.get(from) !== entry) return;
            turn = {stage: iceStage, servers, retryAll: description.turnRetryAll === true};
        }
        if (replace && entry && this.checkDataChannel(from) && entry.remoteSupportsProbe) {
            const dc = entry.dataChannel;
            if (await this.probeChannel(dc) || this.peers.get(from) !== entry || entry.dataChannel !== dc ||
                menu_functional.room_settings !== room || !room.players[from]) return;
        }
        if (replace && entry?.hasOpened) {
            await this.sampleRoute(entry, 'before remote replacement');
            if (this.peers.get(from) !== entry || menu_functional.room_settings !== room || !room.players[from]) return;
        }
        if (replace || (offer && entry && stageChanged)) {
            entry = await this.replacePeer(from, false, viaServer ? payload.socket_id : null, turn, 'remote replacement offer -> ' + iceStage);
        } else if (!entry && offer) {
            entry = await this.createPeerConnection(from, false, viaServer ? payload.socket_id : null, false, turn);
        }
        if (!entry || this.peers.get(from) !== entry) return;
        if (viaServer && offer) entry.serverSocket = payload.socket_id;
        if (payload.restart) entry.relayRecovery = true;
        if (viaServer && entry.serverSocket && entry.serverSocket !== payload.socket_id) return;
        entry.incoming = entry.incoming.then(async () => {
            if (this.peers.get(from) !== entry) return;
            const { pc } = entry;
            if (type === 'ice_candidate') {
                if (entry.ignoreOffer) return;
                if (entry.pendingIce.length >= 128) entry.pendingIce.shift();
                const fragment = payload.candidate?.usernameFragment;
                if (!pc.remoteDescription || (fragment && !pc.remoteDescription.sdp.includes('a=ice-ufrag:' + fragment))) {
                    entry.pendingIce.push(payload.candidate);
                } else await pc.addIceCandidate(payload.candidate);
                return;
            }
            if (!description || description.type !== type || !['offer', 'answer'].includes(type)) return;
            const readyForOffer = !entry.makingOffer && (pc.signalingState === 'stable' || entry.isSettingRemoteAnswerPending);
            entry.ignoreOffer = !entry.isPolite && type === 'offer' && !readyForOffer;
            if (entry.ignoreOffer) return;
            const firstDescription = !pc.remoteDescription;
            entry.isSettingRemoteAnswerPending = type === 'answer';
            try {
                await pc.setRemoteDescription(description);
            } finally {
                entry.isSettingRemoteAnswerPending = false;
            }
            if (this.peers.get(from) !== entry) return;
            if (numbered) {
                entry.remoteSession = signal.rtcSession;
                entry.remoteNumber = signal.rtcNumber;
                this.remoteAttempts?.set(from, {session: signal.rtcSession, number: signal.rtcNumber, localNumber: entry.number});
            }
            if (type === 'offer' && typeof description.rtcTrace === 'string' && /^[0-9a-f]{12}$/.test(description.rtcTrace)) {
                entry.rtcTrace = description.rtcTrace;
            }
            entry.remoteTurnLimited = description.turnLimited === true;
            entry.sdpTimedOut = false;
            this.traceRtc(entry, 'applied ' + type, viaServer ? 'socket' : entry.hasOpened && !payload.restart ? 'peer' : 'host');
            entry.remoteSupportsProbe = description.linkProbe === true;
            if (entry.isInitiator && firstDescription && !entry.hasOpened) this.watchInitialConnection(from, entry, false);
            for (const candidate of entry.pendingIce.splice(0)) {
                if (candidate.rtcNumber && numbered &&
                    (candidate.rtcSession !== signal.rtcSession || candidate.rtcNumber !== signal.rtcNumber)) continue;
                if (!candidate?.usernameFragment || description.sdp.includes('a=ice-ufrag:' + candidate.usernameFragment)) {
                    await pc.addIceCandidate(candidate).catch(() => this.traceRtc(entry, 'queued candidate rejected'));
                }
            }
            if (type === 'offer') {
                const audio = pc.getTransceivers().find(t => t.receiver.track.kind === 'audio');
                const track = this.localStream?.getAudioTracks()[0];
                if (audio) {
                    audio.direction = 'sendrecv';
                    if (track) await audio.sender.replaceTrack(track);
                }
                await pc.setLocalDescription();
                entry.signal(pc.localDescription);
            }
        }).catch(() => this.traceRtc(entry, 'remote SDP or ICE rejected'));
        return entry.incoming;
    }

}
