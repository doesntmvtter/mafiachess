
const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const crypto = require('crypto');
const fs = require('node:fs');
const path = require('path');
const readline = require('node:readline');
const cors = require('cors');
const secp = require('@noble/secp256k1');
const createReportHandler = require('./bug-report-store');
const {openPlayerStats} = require('./player-stats');
const {vpnReferralLink, roomNumberRanges, minimumPlayersByMafia} = require('./public-config');
const {createAvatarShop, premiumAvatars} = require('./avatar-shop');
const characterSprites = require('./public/avatars');
const { isValidPublicKey } = secp.utils;
const { hexToBytes, bytesToHex } = secp.etc;
const serverKey = process.env.SERVER_SECRET_KEY
    ? hexToBytes(process.env.SERVER_SECRET_KEY)
    : secp.utils.randomSecretKey();
const serverPublicKey = bytesToHex(secp.getPublicKey(serverKey));
const configuredIceServers = process.env.WEBRTC_ICE_SERVERS
    ? JSON.parse(process.env.WEBRTC_ICE_SERVERS)
    : [{urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun.cloudflare.com:3478',
        'stun:global.stun.twilio.com:3478',
        'stun:stun.relay.metered.ca:80',
        'stun:stun.nextcloud.com:443',
        'stun:stunserver2025.stunprotocol.org:3478'
    ]}];
function selectIceServers(servers, scheme) {
    return servers.map(server => ({...server, urls: [server.urls].flat().filter(url => scheme.test(url))}))
        .filter(server => server.urls.length);
}
const iceServers = selectIceServers(configuredIceServers, /^stuns?:/i).map(({urls}) => ({urls}));
const turnFile = path.join(__dirname, 'data', 'turn-servers.json');
let providerTurnServers;
try {
    providerTurnServers = JSON.parse(process.env.WEBRTC_TURN_SERVERS ??
        (fs.existsSync(turnFile) ? fs.readFileSync(turnFile, 'utf8').replace(/^\uFEFF/, '') : '[]'));
} catch {
    throw new Error('WEBRTC_TURN_SERVERS or data/turn-servers.json must contain valid JSON.');
}
if (!Array.isArray(providerTurnServers) || providerTurnServers.some(server =>
    !server || typeof server.username !== 'string' || !server.username ||
    typeof server.credential !== 'string' || !server.credential ||
    ![server.urls].flat().length || [server.urls].flat().some(url => typeof url !== 'string' || !/^turns?:/i.test(url)))) {
    throw new Error('TURN configuration must contain server URLs, usernames and credentials.');
}
const staticTurnServers = [...providerTurnServers, ...selectIceServers(configuredIceServers, /^turns?:/i)];
const turnSecret = process.env.WEBRTC_TURN_SECRET;
const turnUrls = process.env.WEBRTC_TURN_URLS?.trim()
    ? process.env.WEBRTC_TURN_URLS.split(',').map(url => url.trim()) : null;
if ((turnSecret || turnUrls) && (!turnSecret || turnSecret.length < 32 || !turnUrls?.length ||
    turnUrls.some(url => !/^turns?:(?:\[[0-9a-f:.]+\]|[\w.-]+)(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/i.test(url)))) {
    throw new Error('Set WEBRTC_TURN_URLS to comma-separated TURN URLs and WEBRTC_TURN_SECRET to at least 32 characters.');
}
// For our coturn listener, also try TCP on the same port if only plain UDP URLs were supplied.
if (turnUrls && !turnUrls.some(url => /^turns:[^?]+$|\?transport=tcp$/i.test(url))) {
    const tcpUrls = turnUrls.filter(url => /^turn:/i.test(url)).map(url => url.split('?')[0] + '?transport=tcp');
    turnUrls.push(...new Set(tcpUrls));
}

function turnCredentials(peerId) {
    if (!turnEnabled) return null;
    const ttl = 6 * 60 * 60;
    const primaryIceServers = [];
    if (turnUrls) {
        const username = (Math.floor(Date.now() / 1000) + ttl) + ':' + peerId;
        const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
        primaryIceServers.push({urls: turnUrls, username, credential});
    }
    return {
        iceServers: [...primaryIceServers, ...staticTurnServers],
        primaryIceServers,
        fallbackIceServers: staticTurnServers,
        ttl
    };
}
const turnEnabled = Boolean(turnUrls || staticTurnServers.length);
const lobbyHostReconnectTimeout = 15000;

const telegramMiniAppLink = process.env.TELEGRAM_MINI_APP_LINK?.trim() || null;
const vpnReferralUrl = vpnReferralLink(process.env);
const avatarShop = createAvatarShop(process.env);
let playerStats;
try {
    playerStats = openPlayerStats();
} catch (error) {
    console.warn('Player statistics unavailable:', error.message);
}
const premiumAvatarPrices = Object.fromEntries(Object.entries(premiumAvatars)
    .map(([id, {stars}]) => [id, stars]));
function roomPlayer(data, session) {
    const name = typeof data.name === 'string' && data.name.trim().slice(0, 32);
    const avatar = characterSprites.id(data.avatar);
    return {name: name || 'clown', avatar: Object.hasOwn(premiumAvatars, avatar) &&
        !avatarShop?.has(session.telegramId, avatar) ? 'knight' : avatar};
}
const telegramBotUsername = process.env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || null;
if (telegramBotUsername && !/^[A-Za-z0-9_]{2,29}bot$/i.test(telegramBotUsername)) {
    throw new Error('TELEGRAM_BOT_USERNAME must be the bot username from BotFather');
}
if (telegramMiniAppLink && !/^https:\/\/t\.me\/[A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)?\/?$/.test(telegramMiniAppLink)) {
    throw new Error('TELEGRAM_MINI_APP_LINK must be a Telegram Mini App link');
}


const app = express();
const server = http.createServer(app);

const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  },
  pingInterval: 10000,
  pingTimeout: 5000 
});

app.use(cors());

const rooms = new Map();
const sessions = new Map();
const playerRooms = new Map();
const rateLimiter = new Map();
const roomInvites = new Map();
const inviteDurationMs = 60000;

// ==================== Helpers ====================

function generateHash(data) {
    return crypto.createHash('sha256').update(data).digest('hex');
}

function checkRateLimit(socketId, action, limit = 30000) {
    const key = `${socketId}_${action}`;
    const now = Date.now();
    const requests = rateLimiter.get(key) || [];
    const recentRequests = requests.filter(time => now - time < limit);
    const maxRequests = {
        authenticate: 5,
        webrtc_offer: roomNumberRanges.max_players[1] * 2,
        webrtc_answer: roomNumberRanges.max_players[1] * 2,
        webrtc_recover: roomNumberRanges.max_players[1] * 2,
        webrtc_ice_candidate: 120,
        player_left: roomNumberRanges.max_players[1] * 2,
        game_over: roomNumberRanges.max_players[1] * 2,
        turn_credentials: 3,
        send_room_invite: 5,
        avatar_invoice: 3
    }[action] ?? 10;
    if (recentRequests.length >= maxRequests) {
        return false;
    }
    recentRequests.push(now);
    rateLimiter.set(key, recentRequests);

    return true;
}


function validateInputData(data, requiredFields = []) {
    const errors = [];
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {isValid: false, errors: ['Data must be an object']};
    for (const field of requiredFields) {
        if (!Object.hasOwn(data, field)) {
            errors.push(`A required field is missing: ${field}`);
        }
    }
    if (Buffer.byteLength(JSON.stringify(data)) > 512 * 1024) {
        errors.push('The data size exceeds 512kB');
    }

    return {isValid: errors.length === 0, errors};
}


function asNumber(value) {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return NaN;
    const n = Number(value);
    return Number.isFinite(n) ? n : NaN;
}

function validateRoomData(roomData) {
    const errors = [];
    for (const [field, [min, max]] of Object.entries(roomNumberRanges)) {
        const value = asNumber(roomData[field]);
        if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
            errors.push(field + ' must be between ' + min + ' and ' + max);
        }
    }
    for (const [field, max] of [['language', 24], ['information', 256], ['password', 256]]) {
        const value = roomData[field];
        if (value != null && (typeof value !== 'string' || value.length > max)) {
            errors.push(field + ' must be text with at most ' + max + ' characters');
        }
    }
    return {isValid: errors.length === 0, errors};
}


function serializeRoom(room) {
    if (!room) return null;
    return {
        room_id: room.room_id,
        status: room.status,
        game_id: room.game_id ?? null,
        host: room.host,
        max_players: room.max_players,
        mafia_count: room.mafia_count,
        doctor: room.doctor,
        suspicion: room.suspicion,
        move_type: room.move_type,
        move_range: room.move_range,
        action_type: room.action_type,
        action_range: room.action_range,
        danger_zone_type: room.danger_zone_type,
        danger_zone_range: room.danger_zone_range,
        choice_time: room.choice_time,
        round_limit: room.round_limit,
        discussion_time: room.discussion_time,
        password: room.password ? true : null,
        language: room.language,
        information: room.information,
        players: Object.fromEntries(room.players)
    };
}

function authenticatedSession(socket, data) {
    const session = sessions.get(socket.peerId);
    return session && data?.peer_id === socket.peerId && session.socketId === socket.id &&
        session.sessionToken === data.auth_token ? session : null;
}

function socketForPeer(peerId, room) {
    const session = sessions.get(peerId);
    if (!session || (room && room.connections.get(peerId) !== session.clientId)) return null;
    return io.sockets.sockets.has(session.socketId) ? session.socketId : null;
}

function getRoomInvite(peerId) {
    const invite = roomInvites.get(peerId);
    if (!invite) return null;
    const room = rooms.get(invite.roomId);
    const host = sessions.get(invite.hostId);
    if (invite.expiresAt > Date.now() && room?.status === 'lobby' &&
        room.game_id === invite.gameId && room.host === invite.hostId &&
        room.connections.get(room.host) === invite.hostClientId && host?.clientId === invite.hostClientId &&
        sessions.get(peerId)?.clientId === invite.guestClientId) return invite;
    roomInvites.delete(peerId);
    return null;
}

function createRoom(hostId, session, data) {
    const room_id = crypto.randomBytes(32).toString('hex');
    getOutFromOthers(hostId);
    const room = {
        room_id,
        status: 'lobby',
        host: hostId,
        max_players: 14,
        mafia_count: 1,
        doctor: 1,
        suspicion: 3,
        move_type: 1,
        move_range: 3,
        action_type: 1,
        action_range: 5,
        danger_zone_type: 1,
        danger_zone_range: 3,
        choice_time: 45,
        round_limit: 30,
        discussion_time: 120,
        password: null,
        language: null,
        information: null,
        players: new Map([[hostId, roomPlayer(data, session)]]),
        connections: new Map([[hostId, session.clientId]])
    };

    rooms.set(room_id, room);

    playerRooms.set(hostId, room_id);
    console.log(`Room ${room_id} created by ${hostId}`);
    return room;
}

function connectToRoom(roomId, playerPeerId, session, data) {
    const {password = '', invite_id: inviteId} = data;
    const invite = inviteId === undefined ? null : getRoomInvite(playerPeerId);
    if (inviteId !== undefined && (!invite || invite.id !== inviteId || invite.roomId !== roomId)) {
        return {success: false, error: 'Invitation is no longer available.'};
    }
    if (invite && rooms.get(playerRooms.get(playerPeerId))?.status === 'game') {
        return {success: false, error: 'Leave your current match before joining.'};
    }
    const room = rooms.get(roomId);
    if (!room) return {success: false, error: 'Room ID not found'};
    if (room.host !== playerPeerId && !socketForPeer(room.host, room)) return {success: false, error: 'no host in room'};

    const existing = room.players.has(playerPeerId);
    if (!existing && room.status === 'game') return {success: false, error: 'The game has already begun'};
    if (room.password && !invite && (typeof password !== 'string' || room.password !== generateHash(password))) {
        return {success: false, error: 'Incorrect password'};
    }
    if (!existing && room.players.size >= room.max_players) return {success: false, error: 'The room is full'};
    if (!existing) {
        getOutFromOthers(playerPeerId);
        room.players.set(playerPeerId, roomPlayer(data, session));
    }
    const replaced = existing && room.connections.get(playerPeerId) !== session.clientId;
    room.connections.set(playerPeerId, session.clientId);
    playerRooms.set(playerPeerId, roomId);
    if (room.host === playerPeerId) delete room.host_left_at;
    if (invite) roomInvites.delete(playerPeerId);
    console.log(`Player ${playerPeerId} joined room ${roomId}`);
    return {success: true, replaced, room};
}

function updateRoom(roomId, playerPeerId, session, updates) {
    const room = rooms.get(roomId);
    if (!room) return {success: false, error: 'Room not found'};
    if (room.connections.get(playerPeerId) !== session.clientId) {
        return {success: false, error: 'Join the room from this client first.'};
    }
    if (room.status === 'game') return {success: false, error: 'the game has already begun'};
    if (room.host !== playerPeerId) return {success: false, error: 'Only the host can change room settings'};
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return {success: false, error: 'Invalid room settings'};
    const validation = validateRoomData(updates);
    if (!validation.isValid) return {success: false, error: 'Invalid room settings', details: validation.errors};
    if (asNumber(updates.max_players) < room.players.size) {
        return {success: false, error: 'Capacity cannot be lower than the current player count.'};
    }

    const applied = {};
    for (const [key, value] of Object.entries(updates)) {
        if (key === 'password') {
            room.password = value ? generateHash(value) : null;
            applied.password = room.password ? true : null;
        } else if (Object.hasOwn(roomNumberRanges, key)) {
            const number = asNumber(value);
            if (number !== undefined) applied[key] = room[key] = number;
        } else if (key === 'language' || key === 'information') {
            applied[key] = room[key] = value;
        }
    }
    console.log(`Room ${roomId} updated by ${playerPeerId}`);
    return {success: true, updates: applied};
}

function closeConfirmedMatch(room) {
    if (room.status !== 'game' || !room.finishVotes?.size) return false;
    const threshold = Math.floor(room.players.size / 2) + 1;
    const groups = new Map();
    for (const [id, vote] of room.finishVotes) {
        if (!room.players.has(id)) continue;
        if (!groups.has(vote.result)) groups.set(vote.result, []);
        groups.get(vote.result).push(vote);
    }
    const majority = [...groups.values()].find(group => group.length >= threshold);
    if (!majority) return false;
    const departed = [...room.players.keys()].filter(id => id !== room.host &&
        majority.filter(vote => vote.departed.has(id)).length >= threshold);
    room.status = 'lobby';
    room.finishVotes.clear();
    for (const id of departed) getOutFromOthers(id);
    io.to(room.room_id).emit('game_over_response', {
        success: true, closed: true, room_id: room.room_id, game_id: room.game_id
    });
    return true;
}

function getOutFromOthers(socket_peerId, removedByHost = false, reason = 'left_room', eventId = crypto.randomBytes(6).toString('hex')) {
    const currentRoomId = playerRooms.get(socket_peerId);
    if (!currentRoomId) return { success: true };
    const currentRoom = rooms.get(currentRoomId);
    if (!currentRoom) {
        playerRooms.delete(socket_peerId);
        return { success: true };
    }
    const wasHost = currentRoom.host === socket_peerId;
    currentRoom.players.delete(socket_peerId);
    currentRoom.connections.delete(socket_peerId);
    currentRoom.finishVotes?.delete(socket_peerId);
    playerRooms.delete(socket_peerId);
    if (currentRoom.players.size === 0) {
        io.in(currentRoomId).socketsLeave(currentRoomId);
        rooms.delete(currentRoomId);
        return { success: true };
    }
    if (wasHost) {
        currentRoom.host = null;
        currentRoom.host_left_at = Date.now();
    }
    console.info('RTC', new Date().toISOString(), eventId, wasHost ? 'host removed' : 'guest removed', reason);
    io.to(currentRoomId).emit('room_player_left', {
        room_id: currentRoomId, player_id: socket_peerId, host_left: wasHost, removed_by_host: removedByHost, reason, event_id: eventId
    });
    closeConfirmedMatch(currentRoom);
    const leavingSocket = io.sockets.sockets.get(socketForPeer(socket_peerId));
    if (leavingSocket) leavingSocket.leave(currentRoomId);
    return { success: true, room: currentRoom };
}

function getRoomsList() {
    const roomsList = [];
    for (const room of rooms.values()) {
        if (room.status === 'lobby' && room.players.size < room.max_players && socketForPeer(room.host, room)) {
            roomsList.push(serializeRoom(room));
        }
    }
    
    return roomsList;
}

function deleteRoom(roomId) {
    const room = rooms.get(roomId);
    for (const peerId of room.players.keys()) playerRooms.delete(peerId);
    io.in(roomId).socketsLeave(roomId);
    rooms.delete(roomId);
    console.log(`Room deleted: ${roomId}`);
}

// ==================== SOCKET.IO Hendlers ====================

io.on('connection', (socket) => {
    console.log(`New connection: ${socket.id}`);

    socket.on('auth_challenge', (reply) => {
        if (typeof reply !== 'function' || !checkRateLimit(socket.id, 'auth_challenge')) return;
        const challenge = {nonce: crypto.randomBytes(32).toString('hex'), expires: Date.now() + 15000};
        socket.data.authChallenge = challenge;
        reply(challenge.nonce);
    });

    socket.on('authenticate', async (data) => {
        try {
            if (!checkRateLimit(socket.id, 'authenticate')) {
                socket.emit('auth_response', {
                    success: false,
                    error: 'Too many authentication requests'
                });
                return;
            }

            const validation = validateInputData(data, ['signature', 'nonce', 'peer_id', 'client_id']);
            if (!validation.isValid) {
                socket.emit('auth_response', {
                    success: false,
                    error: 'Incorrect data',
                    details: validation.errors
                });
                return;
            }
            
            const {signature, nonce, peer_id, client_id, replace} = data;
            const challenge = socket.data.authChallenge;
            if (!challenge || nonce !== challenge.nonce || Date.now() > challenge.expires) {
                socket.emit('auth_response', {success: false, error: 'Invalid authentication challenge'});
                return;
            }
            delete socket.data.authChallenge;

            const validpk = hexToBytes(peer_id);
            if (!isValidPublicKey(validpk, true) || bytesToHex(validpk) !== peer_id ||
                typeof client_id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(client_id)) {
                socket.emit('auth_response', {
                    success: false,
                    error: `Invalid public key, peerId: ${validpk}`
                });
                return;
            }
            
            const message = JSON.stringify([peer_id, nonce, client_id, replace !== false]);
            const hash = crypto.createHash('sha256').update(message).digest();
            const valid_sig = hexToBytes(signature);
            const isValidSignature = await secp.verifyAsync(valid_sig, hash, validpk, { prehash: false });
            if (!isValidSignature) {
                socket.emit('auth_response', {
                    success: false,
                    error: 'Invalid signature'
                });
                return;
            }
  
            if (!socket.connected) return;
            if (socket.peerId && socket.peerId !== peer_id) {
                socket.emit('auth_response', {success: false, error: 'This socket already has an identity'});
                return;
            }
            const previous = sessions.get(peer_id);
            const currentRoomId = playerRooms.get(peer_id);
            const room = rooms.get(currentRoomId);
            const owner = room?.connections.get(peer_id);
            if (replace === false && ((previous && previous.clientId !== client_id) || (owner && owner !== client_id))) {
                socket.emit('auth_response', {success: false, error: 'This key is active in another client.', replaced: true});
                return;
            }
            const sessionToken = crypto.randomBytes(32).toString('hex');
            const telegramId = avatarShop?.identify(data.telegram_init_data)?.id ?? null;
            sessions.set(peer_id, {sessionToken, socketId: socket.id, clientId: client_id, telegramId});
            socket.peerId = peer_id;
            if (currentRoomId && !room) playerRooms.delete(peer_id);
            if (owner === client_id) {
                socket.join(currentRoomId);
                if (room.host === peer_id) delete room.host_left_at;
            }
            if (previous && previous.socketId !== socket.id) {
                const old = io.sockets.sockets.get(previous.socketId);
                old?.emit('session_replaced');
                old?.disconnect(true);
            }

            socket.emit('auth_response', {
                success: true,
                token: sessionToken,
                server_time: Date.now(),
                turn: turnCredentials(peer_id)
            });
            if (telegramId !== null || data.telegram_init_data === undefined) {
                try {
                    playerStats?.record(peer_id, telegramId);
                } catch (error) {
                    console.error('Could not record player statistics:', error.message);
                }
            }
            
            console.log(`Player authenticated: ${peer_id}`);
            
        } catch (error) {
            console.error('Authentication Error:', error);
            socket.emit('auth_response', {
                success: false,
                error: 'Internal Server Error'
            });
        }
    });
    
    socket.on('turn_credentials', (data, reply) => {
        if (typeof reply !== 'function') return;
        const session = authenticatedSession(socket, data);
        reply(session && checkRateLimit(socket.peerId, 'turn_credentials') ? turnCredentials(socket.peerId) : null);
    });

    socket.on('send_room_invite', (data, reply) => {
        if (typeof reply !== 'function') return;
        const session = authenticatedSession(socket, data);
        if (!session) return reply({success: false, error: 'The player is not authenticated'});
        const room = rooms.get(playerRooms.get(socket.peerId));
        if (!room || room.room_id !== data.room_id || room.host !== socket.peerId ||
            room.connections.get(room.host) !== session.clientId || room.status !== 'lobby') {
            return reply({success: false, error: 'Only the lobby host can send invitations.'});
        }
        if (!checkRateLimit(socket.peerId, 'send_room_invite')) {
            return reply({success: false, error: 'Too many invitations. Try again shortly.'});
        }
        const target = data.player_id;
        if (typeof target !== 'string' || !/^0[23][0-9a-f]{64}$/.test(target)) {
            return reply({success: false, error: 'Enter a valid player ID.'});
        }
        if (room.players.has(target)) return reply({success: false, error: 'This player is already in the room.'});
        if (room.players.size >= room.max_players) return reply({success: false, error: 'The room is full'});
        const recipient = socketForPeer(target);
        if (!recipient) return reply({success: false, error: 'This player is offline.'});
        if (getRoomInvite(target)) return reply({success: false, error: 'This player already has a pending invitation.'});

        const invite = {
            id: crypto.randomUUID(), roomId: room.room_id, gameId: room.game_id, hostId: socket.peerId,
            hostClientId: session.clientId, guestClientId: sessions.get(target).clientId,
            expiresAt: Date.now() + inviteDurationMs
        };
        roomInvites.set(target, invite);
        io.to(recipient).emit('room_invite', {
            invite_id: invite.id, expires_in_ms: inviteDurationMs,
            room: {
                room_id: room.room_id, host_name: room.players.get(room.host).name, players: room.players.size,
                max_players: room.max_players, language: room.language, information: room.information,
                password_required: Boolean(room.password)
            }
        });
        reply({success: true});
    });

    socket.on('decline_room_invite', (data) => {
        if (!authenticatedSession(socket, data)) return;
        const invite = getRoomInvite(socket.peerId);
        if (!invite || invite.id !== data.invite_id) return;
        roomInvites.delete(socket.peerId);
        io.to(socketForPeer(invite.hostId)).emit('room_invite_declined', {room_id: invite.roomId});
    });

    socket.on('create_room', data => {
        const reply = payload => socket.emit('create_room_response', {...payload, request_id: data?.request_id});
        try {
            if (!checkRateLimit(socket.id, 'create_room')) {
                reply({
                    success: false,
                    error: 'Too many room requests'
                });
                return;
            }
            
            const session = authenticatedSession(socket, data);
            if (!session) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }
            
            const room = createRoom(socket.peerId, session, data);
            socket.join(room.room_id);
            reply({success: true, room: serializeRoom(room)});
            
        } catch (error) {
            console.error('Error room create:', error);
            reply({
                success: false,
                error: 'Internal Server Error'
            });
        }
    });

    socket.on('connect_room', (data) => {
        const reply = payload => socket.emit('connect_room_response', {...payload, request_id: data?.request_id});
        try {
            if (!checkRateLimit(socket.id, 'connect_room')) {
                reply({
                    success: false,
                    error: 'Too many room requests'
                });
                return;
            }
            
            const session = authenticatedSession(socket, data);
            if (!session) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }
            
            const validation = validateInputData(data, ['room_id']);
            if (!validation.isValid) {
                reply({
                    success: false,
                    error: 'Invalid data',
                    details: validation.errors
                });
                return;
            }
            
            const {room_id} = data;
            const result = connectToRoom(room_id, socket.peerId, session, data);
            
            if (result.success) {
                socket.join(room_id);
                const {room, replaced} = result;
                reply({success: true, room: serializeRoom(room)});
                if (room.host !== socket.peerId) {
                    const event = room.status === 'game' ? 'player_reconnect' : 'player_joined';
                    io.to(socketForPeer(room.host)).emit(event, {
                        player_id: socket.peerId, room_id, replaced, ...room.players.get(socket.peerId),
                        socket_id: socket.id
                    });
                }
                return;
            }
            reply(result);
        } catch (error) {
            console.error('Room connection error:', error);
            reply({
                success: false,
                error: 'Internal Server Error'
            });
        }
    });

    socket.on('get_rooms', (data) => {
        const reply = payload => socket.emit('get_rooms_response', {...payload, request_id: data?.request_id});
        try {
            
            if (!checkRateLimit(socket.id, 'get_rooms')) {
                reply({
                    success: false,
                    error: 'Too many room list requests'
                });
                return;
            }

            if (!authenticatedSession(socket, data)) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }
            
            const roomsList = getRoomsList();
            
            reply({
                success: true,
                rooms: roomsList
            });
            
        } catch (error) {
            console.error('Could not list rooms:', error);
            reply({
                success: false,
                error: 'Internal server error'
            });
        }
    });
    
    socket.on('update_room', (data) => {
        const reply = payload => socket.emit('update_room_response', {...payload, request_id: data?.request_id});
        try {
            if (!checkRateLimit(socket.id, 'update_room')) {
                reply({
                    success: false,
                    error: 'Too many room update requests'
                });
                return;
            }
            
            const session = authenticatedSession(socket, data);
            if (!session) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }
            
            const validation = validateInputData(data, ['room_id', 'updates']);
            if (!validation.isValid) {
                reply({
                    success: false,
                    error: 'Invalid request',
                    details: validation.errors
                });
                return;
            }
            
            const result = updateRoom(data.room_id, socket.peerId, session, data.updates);
            
            reply(result);
            
        } catch (error) {
            console.error('Could not update room:', error);
            reply({
                success: false,
                error: 'Internal server error'
            });
        }
    });

    socket.on('player_left', (data, ack) => {
        const reply = payload => {
            socket.emit('player_left_response', payload);
            if (typeof ack === 'function') ack(payload);
        };
        try {
            if (!checkRateLimit(socket.id, 'player_left')) {
                reply({ success: false, error: 'Too many room requests' });
                return;
            }

            if (!authenticatedSession(socket, data)) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }

            const targetPeerId = data.player_id;
            const roomId = playerRooms.get(socket.peerId);
            if (!roomId) {
                reply({ success: false, error: 'Player is not in the room' });
                return;
            }
            const room = rooms.get(roomId);
            if (data.room_id && data.room_id !== roomId) {
                return reply({success: false, error: 'Room changed'});
            }
            if (!room) return reply({ success: false, error: 'Room not found' });
            if (room.connections.get(socket.peerId) !== sessions.get(socket.peerId)?.clientId) {
                return reply({success: false, error: 'Join the room from this client first.'});
            }
            if (targetPeerId !== socket.peerId && (room.host !== socket.peerId || room.status === 'game')) {
                return reply({success: false, error: 'Only the host can remove players from the lobby.'});
            }
            if (!room.players.has(targetPeerId)) {
                return reply({ success: false, error: 'Player is not in the room' });
            }
            const removedByHost = targetPeerId !== socket.peerId;
            const reason = removedByHost
                ? (data.reason === 'peer_connection_timeout' ? 'peer_connection_timeout' : 'host_removed_player')
                : 'left_room';
            getOutFromOthers(targetPeerId, removedByHost, reason);
            reply({ success: true, player_id: targetPeerId });
            console.log(`Player ${targetPeerId} left room ${roomId} at the request of ${socket.peerId}`);
        } catch (err) {
            console.error('Could not remove player:', err);
            reply({ success: false, error: 'Internal server error' });
        }
    });

    socket.on('be_host', async (data) => {
        const reply = payload => socket.emit('be_host_response', {...payload, request_id: data?.request_id});
        try {
            if (!checkRateLimit(socket.id, 'be_host')) {
                reply({ success: false, error: 'Too many room requests' });
                return;
            }

            if (!authenticatedSession(socket, data)) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }

            const roomId = playerRooms.get(socket.peerId);
            if (!roomId) {
                reply({ success: false, error: 'Player is not in the room' });
                return;
            }
            const room = rooms.get(roomId);
            if (!room) return reply({ success: false, error: 'Room not found' });
            if (room.connections.get(socket.peerId) !== sessions.get(socket.peerId)?.clientId) {
                return reply({success: false, error: 'Join the room from this client first.'});
            }
            if (!room.players.has(data.peer_id)) {
                return reply({ success: false, error: 'Player is not in the room '+ data.peer_id });
            }
            if (data.room_id && data.room_id !== roomId) {
                return reply({success: false, error: 'Room changed'});
            }
            const previousHost = room.host;
            if (previousHost !== socket.peerId && socketForPeer(previousHost, room)) {
                reply({success: false, error: 'The current host is still connected.'});
                return;
            }
            const timestamp = Date.now();
            const message = JSON.stringify([roomId, socket.peerId, timestamp, previousHost]);
            const hash = crypto.createHash('sha256').update(message).digest();
            const signatureHex = bytesToHex(await secp.signAsync(hash, serverKey, { prehash: false }));
            if (rooms.get(roomId) !== room || !room.players.has(socket.peerId) ||
                socketForPeer(socket.peerId) !== socket.id || room.host !== previousHost ||
                (previousHost !== socket.peerId && socketForPeer(previousHost, room))) {
                return reply({success: false, error: 'The host or room changed.'});
            }
            room.host = socket.peerId;
            if (room.status === 'lobby' && previousHost && previousHost !== socket.peerId) getOutFromOthers(previousHost, false, 'host_transfer');
            delete room.host_left_at;
            const server_approve = {timestamp, sig: signatureHex, previous_host: previousHost};
            reply({ success: true, server_approve });
            console.log(`Player ${socket.peerId} is now the host of room ${roomId}`);
        } catch (err) {
            console.error('Could not transfer host:', err);
            reply({ success: false, error: 'Internal server error' });
        }
    });

    socket.on('start_game', async (data) => {
        const reply = payload => socket.emit('start_game_response', {...payload, request_id: data?.request_id});
        try {
            if (!checkRateLimit(socket.id, 'start_game', 1000)) {
                reply({ success: false, error: 'Too many room requests' });
                return;
            }
            
            if (!authenticatedSession(socket, data)) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }

            if (!data.room_id) return reply({ success: false, error: 'Room ID is required' });

            const room = rooms.get(data.room_id);
            if (!room) return reply({ success: false, error: 'Room not found' });
            if (room.connections.get(socket.peerId) !== sessions.get(socket.peerId)?.clientId) {
                return reply({success: false, error: 'Join the room from this client first.'});
            }
            if (room.host !== socket.peerId) return reply({ success: false, error: 'Only the host can start the match' });
            if (room.status === 'game') {
                if (data.previous_game_id === room.game_id) return reply({success: false, error: 'The previous match is still closing'});
                return reply({success: true, match: await room.matchStart});
            }
            if (data.roster !== [...room.players.keys()].sort().join(',')) {
                return reply({success: false, error: 'The room roster changed. Wait for every player to be ready.'});
            }
            if (room.players.size < minimumPlayersByMafia[room.mafia_count]) {
                return reply({success: false, error: room.mafia_count === 2 ?
                    'Two Mafia require at least five players.' : 'At least four players are required.'});
            }
            if (room.players.size > room.max_players ||
                room.mafia_count + room.doctor > room.players.size) {
                return reply({success: false, error: 'Invalid player or role count'});
            }
            room.status = 'game';
            room.game_id = crypto.randomUUID();
            room.finishVotes = new Map();
            const settings = serializeRoom(room);
            const hash = crypto.createHash('sha256').update(JSON.stringify(['mafiachess/start/v2', settings])).digest();
            room.matchStart = secp.signAsync(hash, serverKey, {prehash: false})
                .then(sig => ({settings, sig: bytesToHex(sig)}));
            reply({success: true, match: await room.matchStart});
        } catch (err) {
            console.error('Could not start match:', err);
            reply({ success: false, error: 'Internal server error' });
        }
    });

    socket.on('connect_game', async (data, ack) => {
        const reply = payload => {
            socket.emit('connect_game_response', {
                ...payload, request_id: data?.request_id, room_id: data?.room_id, recover_link: data?.recover_link === true
            });
            if (typeof ack === 'function') ack({success: payload.success, code: payload.code});
        };
        try {
            if (!checkRateLimit(socket.id, 'connect_game')) {
                reply({
                    success: false,
                    error: 'Too many room requests'
                });
                return;
            }
            
            if (!authenticatedSession(socket, data)) {
                reply({
                    success: false,
                    error: 'The player is not authenticated'
                });
                return;
            }
            
            const validation = validateInputData(data, ['room_id']);
            if (!validation.isValid) {
                reply({
                    success: false,
                    error: 'Invalid data',
                    details: validation.errors
                });
                return;
            }
            
            const room_id = data.room_id;
            const room = rooms.get(room_id);
            if (!room) return reply({ success: false, error: 'room not found', code: 'resume_unavailable' });
            if (!room.players.has(data.peer_id)) return reply({ success: false, error: 'Player is not in the room', code: 'resume_unavailable' });

            if (!data.recover_link && (room.status !== 'game' || (data.game_id && room.game_id !== data.game_id))) {
                return reply({ success: false, error: 'game has ended', code: 'resume_unavailable' });
            }
            const hostId = room.host === socket.peerId ? socket.id : socketForPeer(room.host, room);
            if (!hostId) return reply({success: false, error: 'Host unavailable', code: 'host_signaling_offline'});
            const session = sessions.get(socket.peerId);
            const replaced = room.connections.get(socket.peerId) !== session.clientId;
            if (replaced && data.recover_link) {
                socket.emit('session_replaced');
                socket.disconnect(true);
                return;
            }
            room.connections.set(socket.peerId, session.clientId);
            if (room.host === socket.peerId) delete room.host_left_at;
            socket.join(room_id);
            reply({success: true, room: serializeRoom(room), recover_link: data.recover_link === true});
            if (room.host !== socket.peerId) {
                io.to(hostId).emit('player_reconnect', {
                    player_id: socket.peerId, room_id, replaced, socket_id: socket.id,
                    ice_stage: data.recover_link && ['primary', 'fallback'].includes(data.ice_stage) ? data.ice_stage : 'direct'
                });
            }
        } catch (error) {
            console.error('Game connection error:', error);
            reply({
                success: false,
                error: 'Internal Server Error'
            });
        }
    });

    socket.on('game_over', async (data) => {
        const vote = data?.report?.data ?? data;
        const reply = payload => socket.emit('game_over_response', {room_id: vote?.room_id, game_id: vote?.game_id, ...payload});
        try {
            if (!checkRateLimit(socket.id, 'game_over')) return reply({success: false, error: 'Too many room requests'});
            const session = authenticatedSession(socket, data);
            if (!session) return reply({success: false, error: 'The player is not authenticated'});

            const {room_id, game_id, winner, round, departed} = vote;
            const room = rooms.get(room_id);
            if (!room) return reply({success: false, error: 'Room not found'});
            if (room.game_id !== game_id) return reply({success: false, error: 'Match changed'});
            if (!room.players.has(socket.peerId) || room.connections.get(socket.peerId) !== session.clientId) {
                return reply({success: false, error: 'Join the room from this client first.'});
            }
            let voter = socket.peerId;
            if (data.report) {
                const {type, sender, message_name, timestamp, identificators, sig} = data.report;
                if (room.host !== socket.peerId || !room.players.has(sender) || type !== 'room_message' ||
                    message_name !== 'game_over' || identificators?.room_id !== room_id ||
                    identificators.host !== socket.peerId || !Number.isFinite(timestamp) ||
                    Math.abs(Date.now() - timestamp) > 30000 || !/^[0-9a-f]{128}$/.test(sig)) {
                    return reply({success: false, error: 'Invalid match report'});
                }
                const hash = crypto.createHash('sha256').update(JSON.stringify([
                    type, sender, message_name, timestamp, identificators, vote
                ])).digest();
                if (!await secp.verifyAsync(hexToBytes(sig), hash, hexToBytes(sender), {prehash: false}) ||
                    rooms.get(room_id) !== room || room.game_id !== game_id || room.host !== socket.peerId ||
                    authenticatedSession(socket, data) !== session || !room.players.has(sender)) {
                    return reply({success: false, error: 'Invalid match report'});
                }
                voter = sender;
            }
            if (room.status === 'lobby') return reply({success: true, closed: true});
            if (!['mafia', 'civilians'].includes(winner) || !Number.isSafeInteger(round) || round < 1 ||
                !Array.isArray(departed) || departed.length > 14) return reply({success: false, error: 'Invalid match result'});

            const result = JSON.stringify([winner, round]);
            const previous = room.finishVotes.get(voter);
            if (previous && previous.result !== result) return reply({success: false, error: 'Match result already submitted'});
            room.finishVotes.set(voter, {result, departed: new Set(departed.filter(id => room.players.has(id) && id !== voter))});
            if (!closeConfirmedMatch(room)) reply({success: true, closed: false});
        } catch (error) {
            console.error('game_over error:', error);
            reply({success: false, error: 'Internal server error'});
        }
    });

    
    function rtcRoomPeers(data) {
        const session = authenticatedSession(socket, data);
        if (!session) return null;
        const room = rooms.get(playerRooms.get(socket.peerId));
        const target = data.target_peer_id;
        const recipient = sessions.get(target);
        if (target === socket.peerId || !room || data.room_id !== room.room_id ||
            !room.players.has(socket.peerId) || !room.players.has(target) || !recipient ||
            room.connections.get(socket.peerId) !== session.clientId ||
            room.connections.get(target) !== recipient.clientId) return null;
        return {room, recipient, target};
    }

    socket.on('webrtc_recover', (data, ack) => {
        const reply = accepted => { if (typeof ack === 'function') ack(accepted); };
        const peers = rtcRoomPeers(data);
        if (!peers || !io.sockets.sockets.has(peers.recipient.socketId) || !checkRateLimit(socket.id, 'webrtc_recover', 3000)) {
            return reply(false);
        }
        const {room, recipient, target} = peers;
        const localInitiates = room.host === socket.peerId ||
            (room.host !== target && socket.peerId < target);
        const partner = localInitiates ? target : socket.peerId;
        io.to(localInitiates ? socket.id : recipient.socketId).emit('webrtc_recover', {
            room_id: room.room_id, player_id: partner,
            lobby_player: room.status === 'lobby' ? room.players.get(partner) : undefined,
            socket_id: localInitiates ? recipient.socketId : socket.id,
            ice_stage: ['primary', 'fallback'].includes(data.ice_stage) ? data.ice_stage : 'direct'
        });
        reply(true);
    });

    for (const [event, field] of [
        ['webrtc_offer', 'offer'], ['webrtc_answer', 'answer'], ['webrtc_ice_candidate', 'candidate']
    ]) {
        socket.on(event, (data, ack) => {
            const trace = field !== 'candidate' && typeof data?.[field]?.rtcTrace === 'string' &&
                /^[0-9a-f]{12}$/.test(data[field].rtcTrace) ? data[field].rtcTrace : null;
            const reply = (sent, reason) => {
                if (trace) console.info('RTC', new Date().toISOString(), trace, 'socket', field, reason);
                if (typeof ack === 'function') ack(sent);
            };
            const peers = rtcRoomPeers(data);
            if (!peers) {
                if (trace && authenticatedSession(socket, data)) return reply(false, 'no active route');
                if (typeof ack === 'function') ack(false);
                return;
            }
            if (!checkRateLimit(socket.id, event, 3000)) return reply(false, 'rate limited');
            const {room, recipient} = peers;
            if (data[field] === undefined || data.target_socket_id !== recipient.socketId ||
                !io.sockets.sockets.has(recipient.socketId)) return reply(false, 'recipient unavailable');
            io.to(recipient.socketId).emit(event, {
                from: socket.peerId, socket_id: socket.id, room_id: room.room_id, [field]: data[field],
                lobby_player: field === 'offer' && room.status === 'lobby' ? room.players.get(socket.peerId) : undefined,
                replace_peer: field === 'offer' && data.replace_peer === true
            });
            reply(true, 'forwarded');
        });
    }

    socket.on('disconnect', reason => {
        console.log(`Disconnected: ${socket.id}`);
        if (!socket.peerId) return;
        const session = sessions.get(socket.peerId);
        if (session?.socketId !== socket.id) return;
        const room = rooms.get(playerRooms.get(socket.peerId));
        sessions.delete(socket.peerId);
        if (room?.host !== socket.peerId || room.connections.get(socket.peerId) !== session.clientId) return;
        const leftAt = room.host_left_at = Date.now();
        const eventId = crypto.randomBytes(6).toString('hex');
        console.info('RTC', new Date(leftAt).toISOString(), eventId, 'host socket lost', reason);
        setTimeout(() => {
            if (room.host_left_at !== leftAt || room.host !== socket.peerId || rooms.get(room.room_id) !== room ||
                socketForPeer(socket.peerId, room)) return;
            if (room.status !== 'game') getOutFromOthers(socket.peerId, false, 'host_signaling_timeout', eventId);
        }, lobbyHostReconnectTimeout).unref();
    });
});
// ==================== Server ====================

setInterval(() => {
    const currentTime = Date.now();
    for (const peerId of roomInvites.keys()) getRoomInvite(peerId);
    for (const [roomId, room] of rooms) {
        if (socketForPeer(room.host, room)) continue;
        if (!room.host_left_at) room.host_left_at = currentTime;
        else if (currentTime - room.host_left_at > 600000) deleteRoom(roomId);
    }

    for (const [key, requests] of rateLimiter) {
        const now = Date.now();
        const recentRequests = requests.filter(time => now - time < 60000);
        if (recentRequests.length === 0) {
            rateLimiter.delete(key);
        } else {
            rateLimiter.set(key, recentRequests);
        }
    }
}, 300000);

const PORT = process.env.PORT || 3000;
const publicPath = path.join(__dirname, 'public');
const reportFile = path.resolve(process.env.BUG_REPORTS_FILE || path.join(__dirname, 'data', 'bug-reports.ndjson'));
const reportRelative = path.relative(publicPath, reportFile);
if (!path.isAbsolute(reportRelative) && !reportRelative.startsWith('..' + path.sep)) {
    throw new Error('BUG_REPORTS_FILE must be outside the public directory');
}
app.get('/healthz', (_req, res) => res.set({'X-Server-Time': String(Date.now()), 'Cache-Control': 'no-store'}).sendStatus(200));
app.post('/api/bug-reports', createReportHandler(reportFile, process.env.BUILD_ID || require('./package.json').version));
const parseShopRequest = express.json({limit: '12kb'});
app.post('/api/telegram-profile', parseShopRequest, (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!avatarShop) return res.sendStatus(503);
    const user = avatarShop.identify(req.body?.initData);
    if (!user) return res.sendStatus(401);
    const player = req.body.player;
    if (player !== undefined && (typeof player !== 'string' || !/^0[23][a-f0-9]{64}$/.test(player) ||
        !isValidPublicKey(hexToBytes(player), true))) return res.sendStatus(400);
    return res.json(avatarShop.telegramProfile(user, player));
});
app.post('/api/avatar-shop/:action', parseShopRequest, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!avatarShop) return res.sendStatus(503);
    const user = avatarShop.identify(req.body?.initData);
    if (!user) return res.sendStatus(401);
    if (req.params.action === 'owned') return res.json({owned: avatarShop.owned(user.id)});
    if (req.params.action !== 'invoice') return res.sendStatus(404);
    if (req.body.accepted !== true || typeof req.body.avatar !== 'string' || !Object.hasOwn(premiumAvatars, req.body.avatar)) {
        return res.sendStatus(400);
    }
    if (!checkRateLimit(user.id, 'avatar_invoice', 60000)) return res.sendStatus(429);
    try {
        const invoiceUrl = await avatarShop.invoice(user, req.body.avatar);
        if (!invoiceUrl) return res.sendStatus(409);
        res.json({invoiceUrl});
    } catch (error) {
        console.warn('Could not create avatar invoice:', error.message);
        res.sendStatus(503);
    }
});
app.get('/config.js', (_req, res) => {
    res.type('js').set('Cache-Control', 'no-store')
        .send('window.mafiaChessConfig = ' + JSON.stringify({
            serverPublicKey, iceServers, turnEnabled, telegramMiniAppLink, telegramBotUsername, vpnReferralUrl,
            roomNumberRanges, minimumPlayersByMafia, premiumAvatarPrices, avatarShopEnabled: Boolean(avatarShop), roomInvitesEnabled: true
        }) + ';');
});
app.use('/vendor/secp256k1', express.static(path.join(__dirname, 'node_modules/@noble/secp256k1')));
app.use('/vendor/hashes', express.static(path.join(__dirname, 'node_modules/@noble/hashes')));
const terminal = process.stdin.isTTY ? readline.createInterface({input: process.stdin}) : null;
let stopping = false;

server.listen(PORT, process.env.HOST, () => {
    console.log(`Signaling server listening on port ${PORT}`);
    console.log(`WebSocket available at ws://localhost:${PORT}`);
    if (terminal) console.log('Type help for server commands.');
});

terminal?.on('line', line => {
    switch (line.trim().toLowerCase()) {
        case 'help':
            console.log('help   List commands\nstatus Show server status\nrooms  List rooms\nstop   Stop the server');
            break;
        case 'status': {
            const matches = [...rooms.values()].filter(room => room.status === 'game').length;
            console.log(`Uptime: ${Math.floor(process.uptime())}s | Connections: ${io.engine.clientsCount} | Sessions: ${sessions.size} | Lobbies: ${rooms.size - matches} | Matches: ${matches}`);
            break;
        }
        case 'rooms':
            if (!rooms.size) console.log('No rooms.');
            else console.table([...rooms.values()].map(room => ({
                id: room.room_id,
                status: room.status,
                players: `${room.players.size}/${room.max_players}`
            })));
            break;
        case 'stop':
            shutdown();
            break;
        case '':
            break;
        default:
            console.log('Unknown command. Type help for server commands.');
    }
});

function shutdown() {
    if (stopping) return;
    stopping = true;
    terminal?.close();
    setTimeout(() => process.exit(1), 5000).unref();
    io.close(() => {
        playerStats?.close();
        process.exit(0);
    });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);

app.use(express.static(publicPath));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
