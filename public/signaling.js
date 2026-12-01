class MainSignaling {
  constructor() {
    this.socket = null;
    this.pairSignaling = new Map();
    this.roomEvents = Promise.resolve();
    this.handlers = this.createHandlers();
    this.initializeSocket();
  }

  initializeSocket() {
    if (!window || typeof window.io !== 'function') {
      console.error('Socket.io client (window.io) not found');
      return;
    }

    this.socket = window.io({reconnection: true, autoConnect: false});

    this.socket.on('connect', () => {
      console.info('Connected to server', new Date().toISOString());
      const replace = this.replaceOnConnect === true;
      this.replaceOnConnect = false;
      const room = menu_functional.pendingLobbyJoin;
      if (room && room === menu_functional.room_settings) {
        this.recoverLobbyJoin(room).catch(console.error);
      } else if (main_crypto.privateKey) {
        menu_functional.authenticateClient(replace).catch(console.error);
      }
      if (this.pendingGameOver) this.finishMatch();
    });
    this.socket.on('disconnect', (reason) => {
      menu_functional.auth_token = null;
      menu_functional.auth_resolve?.(false);
      menu_functional.auth_pending = menu_functional.auth_resolve = null;
      console.info('Disconnected from server', reason, new Date().toISOString());
    });
    this.socket.on('connect_error', (err) => {
      console.error('Socket connect_error:', err)
    });

    this.socket.onAny((event, data) => {
      const handler = this.handlers[event];
      if (['create_room_response', 'connect_room_response', 'get_rooms_response', 'update_room_response',
        'be_host_response', 'start_game_response', 'connect_game_response'].includes(event) &&
        data?.request_id !== menu_functional.menu_request_id &&
        !(event === 'connect_game_response' && data?.recover_link === true)) return;
      if (typeof handler === 'function') {
        const failed = error => {
          bugReports.crash('signaling', error);
          console.error(`Handler "${event}" failed:`, error);
        };
        try {
          if (['player_joined', 'room_player_left', 'player_reconnect', 'webrtc_recover'].includes(event)) {
            this.roomEvents = this.roomEvents.then(() => handler(data)).catch(failed);
          } else {
            Promise.resolve(handler(data)).catch(failed);
          }
        } catch (err) {
          failed(err);
        }
      } else {
        console.warn('Unknown socket event:', event, data);
      }
    });
  }

  createHandlers() {
    return {
      session_replaced: async () => {
        if (menu_functional.sessionReplaced) return;
        menu_functional.sessionReplaced = true;
        menu_functional.auth_token = null;
        menu_functional.auth_resolve?.(false);
        menu_functional.menu_reject?.();
        this.pendingGameOver = null;
        await game_logic.stopMatch();
        menu_functional.resetRoomData();
        await game_logic.matchRun;
        main_crypto.privateKey?.fill(0);
        main_crypto.privateKey = main_crypto.sk_password = null;
        await ui_functional.showScreen('login');
        ui_functional.showToast('This key is now in use in another client.', 'warning');
      },

      auth_response: (data) => {
        if (data && data.success) {
          protocolClock.sync(data.server_time, menu_functional.authSentAt);
          menu_functional.auth_token = data.token;
          p2p_connection.setTurnCredentials(data.turn);
          console.log('Authentication successful');
          menu_functional.auth_resolve?.(true);
        } else {
          if (data?.replaced) return this.handlers.session_replaced();
          const error = data?.error || 'unknown';
          console.log('Authentication failed: ' + error);
          ui_functional.showToast(errorText(error, 'Authentication failed'), 'fail');
          menu_functional.auth_resolve?.(false);
        }
      },

      room_invite: (data) => ui_functional.showRoomInvitation(data),

      room_invite_declined: (data) => {
        if (menu_functional.is_host && menu_functional.room_settings?.room_id === data?.room_id) {
          ui_functional.showToast('Invitation declined.', 'info');
        }
      },

      create_room_response: (data) => {
        if (menu_functional.menu_request !== 'create_room') return;
        if (data && data.success) {
            menu_functional.menu_resolve({mode:'lobby', room: data.room});
            ui_functional.showToast('Room created.', 'complete');
            console.info('Room created:', data.room?.room_id ?? data.room, { ...data.room.players });
        } else {
          menu_functional.menu_reject();
          ui_functional.showToast(errorText(data?.error, 'Could not create the room.'), 'fail');
        }
      },

      update_room_response: (data) => {
        if (menu_functional.menu_request !== 'update_room') return;
        if (data && data.success) {
          menu_functional.menu_resolve(data.updates);
          ui_functional.showToast('Room settings updated', 'complete');
          console.info('Room settings updated:', data.room);
        } else {
          menu_functional.menu_reject();
          ui_functional.showToast(errorText(data?.error, 'Could not update room settings.'), 'fail');
          console.warn('Could not update room settings:', data && data.error ? data.error : 'unknown');
          if (data && data.details) console.warn('Details:', data.details);
        }
      },

      get_rooms_response: (data) => {
        if (menu_functional.menu_request !== 'rooms_list') return;
        if (data && data.success) {
          menu_functional.menu_resolve(data.rooms);
          console.info('Room list:', Array.isArray(data.rooms) ? data.rooms.length + ' items' : data.rooms);
        } else {
          menu_functional.menu_reject();
          ui_functional.showToast('rooms list error', 'fail');
        }
      },

      connect_room_response: (data) => {
        if (menu_functional.menu_request !== 'connect_room') return;
        if (!data?.success) {
          menu_functional.menu_reject?.();
          ui_functional.showToast(errorText(data?.error, 'Error joining room'));
          if (p2p_connection.checkDataChannel(menu_functional.room_settings?.host)) this.disconnectGuest();
          return;
        }
        if (menu_functional.room_settings && menu_functional.room_settings.room_id !== data.room.room_id) {
          menu_functional.resetRoomData({keepSignaling: true});
        }
        menu_functional.removedRoomPlayers.clear();
        menu_functional.room_settings = data.room;
        menu_functional.is_lobby = data.room.status === 'lobby';
        menu_functional.is_host = data.room.host === main_crypto.public_key;
        if (menu_functional.is_lobby && !menu_functional.is_host && !p2p_connection.checkDataChannel(data.room.host)) {
          menu_functional.pendingLobbyJoin = data.room;
          ui_functional.showToast('Connecting to the host…', 'info');
          return;
        }
        menu_functional.menu_resolve?.(data.room);
        if (!menu_functional.is_host && p2p_connection.checkDataChannel(data.room.host)) this.disconnectGuest();
        if (menu_functional.is_host && !menu_functional.is_lobby) this.restoreMatch().catch(console.error);
      },

      player_joined: async (data) => {
        const room = menu_functional.room_settings;
        if (room?.room_id !== data.room_id || !menu_functional.is_host || !data.player_id || data.player_id === main_crypto.public_key) return;
        const entry = p2p_connection.peers.get(data.player_id);
        if (entry && !data.replaced && (entry.serverSocket === data.socket_id || p2p_connection.checkDataChannel(data.player_id))) return;
        if (data.replaced && p2p_connection.checkDataChannel(data.player_id)) {
          await p2p_connection.roomMessage('room_connection_replaced', {player_id: data.player_id}, data.player_id);
        }
        if (menu_functional.room_settings !== room) return;
        p2p_connection.closePeer(data.player_id, true, data.replaced ? 'guest session replaced' : 'guest joined again');
        menu_functional.removedRoomPlayers.delete(data.player_id);
        room.players[data.player_id] = {name: data.name, avatar: data.avatar};
        p2p_connection.cancelLobbyPeerTimer(data.player_id);
        if (menu_functional.is_lobby) p2p_connection.watchLobbyPeer(data.player_id, room);
        menu_functional.clearReadiness();
        ui_functional.updatePlayersPanel('player_joined', data);
        await p2p_connection.roomMessage('player_joined', {
          player_id: data.player_id, name: data.name, avatar: data.avatar, replaced: data.replaced
        });
        if (menu_functional.room_settings !== room || !room.players[data.player_id]) return;
        await p2p_connection.createPeerConnection(data.player_id, true, data.socket_id);
      },

      room_player_left: async ({room_id, player_id, host_left, removed_by_host, reason, event_id}) => {
        const room = menu_functional.room_settings;
        if (room?.room_id !== room_id) return;
        if (!room.players[player_id]) {
          menu_functional.removedRoomPlayers.add(player_id);
          return;
        }
        const departure = {player_id, reason, event_id};
        if (player_id === main_crypto.public_key) {
          if (removed_by_host && room.status === 'lobby') await menu_functional.roomMessage(player_id, 'player_left', departure);
          return;
        }
        if (host_left && (game_logic.is_game || room.host !== player_id)) return;
        const local = main_crypto.public_key;
        const sender = menu_functional.is_host ? local : player_id;
        if (menu_functional.is_host && removed_by_host && p2p_connection.checkDataChannel(player_id)) {
          await p2p_connection.roomMessage('player_left', departure, player_id);
        }
        await menu_functional.roomMessage(sender, 'player_left', departure);
        if (menu_functional.is_host && menu_functional.room_settings === room) {
          await p2p_connection.roomMessage('player_left', departure);
        }
      },

      player_left_response: (data) => {
        if (data && data.success) {
          console.info('Player left the room:', data.player_id);
        } else {
          console.warn('Could not remove player:', data && data.error ? data.error : 'unknown');
        }
      },

      be_host_response: (data) => {
        if (menu_functional.menu_request !== 'be_host') return;
        if (data?.success) {
          menu_functional.menu_resolve?.(data.server_approve);
          ui_functional.showToast('You are the new host.', 'complete');
        } else {
          menu_functional.menu_reject?.(new Error(data?.error || 'Could not transfer host.'));
        }
      },

      start_game_response: (data) => {
        if (menu_functional.menu_request !== 'init_game_start') return;
        if (data && data.success) {
          menu_functional.menu_resolve?.(data.match);
        } else {
          menu_functional.menu_reject?.();
          ui_functional.showToast(errorText(data?.error, 'Error starting game'));
        }
      },

      connect_game_response: (data) => {
        const manual = menu_functional.menu_request === 'connect_game' && data?.request_id === menu_functional.menu_request_id;
        const current = menu_functional.room_settings;
        if (!data?.success) {
          if (manual) menu_functional.menu_reject?.(new Error(data?.error || 'Could not reconnect to the match.', {cause: data?.code}));
          else if (data?.recover_link && data.code === 'resume_unavailable' && current?.room_id === data.room_id && menu_functional.is_lobby) {
            if (current.host && !p2p_connection.checkDataChannel(current.host)) {
              bugReports.connectionFailed('room no longer available during host link recovery');
            }
            const id = main_crypto.public_key;
            return menu_functional.roomMessage(id, 'player_left', {player_id: id});
          }
          return;
        }
        const snapshot = data.room;
        if (!manual && (data.recover_link !== true || current?.room_id !== snapshot.room_id)) return;
        if (game_logic.is_game && snapshot.game_id !== game_logic.game_settings?.game_id) return;
        if (current) {
          const host = current.host;
          if (host && host !== snapshot.host) {
            if (!game_logic.is_game) p2p_connection.closePeer(host, true, 'host changed in recovery snapshot');
          } else if (host && !p2p_connection.checkDataChannel(host)) {
            const entry = p2p_connection.peers.get(host);
            if (entry) entry.replaceOnOffer = true;
          }
          current.host = snapshot.host;
          current.game_id = snapshot.game_id;
          if (!game_logic.is_game && (manual || !menu_functional.is_lobby || snapshot.status === 'lobby')) {
            current.status = snapshot.status;
            menu_functional.is_lobby = snapshot.status === 'lobby';
          }
          for (const id of Object.keys(current.players)) {
            if (!snapshot.players[id] && !game_logic.is_game) p2p_connection.closePeer(id, true, 'peer absent from recovery snapshot');
          }
        } else {
          menu_functional.room_settings = snapshot;
          menu_functional.is_lobby = snapshot.status === 'lobby';
        }
        menu_functional.is_host = snapshot.host === main_crypto.public_key;
        if (!manual && !menu_functional.is_host && p2p_connection.checkDataChannel(snapshot.host)) this.disconnectGuest();
        if (manual) {
          menu_functional.menu_resolve?.(snapshot);
          this.restoreMatch().catch(console.error);
        }
      },

      player_reconnect: async ({player_id, room_id, replaced, socket_id, ice_stage}) => {
        const room = menu_functional.room_settings;
        if (room?.room_id !== room_id || !menu_functional.is_host || !room.players[player_id] || player_id === main_crypto.public_key) return;
        if (replaced && room.status === 'lobby' && p2p_connection.checkDataChannel(player_id)) {
          await p2p_connection.roomMessage('room_connection_replaced', {player_id}, player_id);
        }
        if (menu_functional.room_settings !== room) return;
        if (replaced) {
          p2p_connection.closePeer(player_id, true, 'reconnecting guest replaced session');
          if (room.status === 'lobby') await p2p_connection.roomMessage('player_reconnect', {player_id});
        }
        if (menu_functional.room_settings !== room) return;
        const entry = await p2p_connection.recoverPeer({room_id, player_id, socket_id, ice_stage});
        if (!entry) return;
        entry.onOpen = async () => {
          if (menu_functional.room_settings === room && room.players[player_id]) {
            await p2p_connection.roomMessage('player_reconnect', {player_id}, player_id);
          }
        };
      },

      game_over_response: (data) => {
        if (data?.game_id && data.game_id === this.pendingGameOver?.game_id &&
            (data.closed || data.error === 'Match changed' || data.error === 'Room not found')) {
          this.pendingGameOver = null;
        }
        const room = menu_functional.room_settings;
        if (data?.closed && menu_functional.is_host && room?.room_id === data.room_id && room.game_id === data.game_id) {
          return p2p_connection.roomMessage('match_closed', {game_id: data.game_id});
        }
        if (!data?.success) console.warn('Could not close the match on the server:', data?.error);
      },

      webrtc_offer: async payload => {
          await this.addSignalingPeer(payload.room_id, payload.from, payload.lobby_player);
          return p2p_connection.webRTCfunctions('offer', payload, true);
      },
      webrtc_answer: payload => p2p_connection.webRTCfunctions('answer', payload, true),
      webrtc_ice_candidate: payload => p2p_connection.webRTCfunctions('ice_candidate', payload, true),
      webrtc_recover: async data => {
          await this.addSignalingPeer(data.room_id, data.player_id, data.lobby_player);
          return p2p_connection.recoverPeer(data);
      },

      webrtc_error: (data) => {
          console.warn('webrtc_error:', data?.error || data);
      }

    };
  }

  async addSignalingPeer(roomId, playerId, profile) {
    const room = menu_functional.room_settings;
    if (!profile || !room || room.room_id !== roomId || room.status !== 'lobby' || menu_functional.is_host ||
        room.players[playerId] || menu_functional.removedRoomPlayers.has(playerId)) return;
    // A recovery invitation or an offer can arrive before the host's roster.
    await menu_functional.roomMessage(room.host, 'player_joined', {player_id: playerId, name: profile.name, avatar: profile.avatar});
  }

  sendLobbyRoster(room, playerId, onlyRecipient = false) {
    if (menu_functional.room_settings !== room || !room.players[playerId]) return;
    const {players, ...settings} = room;
    return p2p_connection.roomMessage('room_roster', {
      players: {...players}, ready: {...menu_functional.game_ready}, settings,
      connected: Object.keys(players).filter(id => p2p_connection.checkDataChannel(id))
    }, onlyRecipient ? playerId : null);
  }

  async recoverLobbyJoin(room) {
    const socketId = this.socket.id;
    if (!await menu_functional.authenticateClient(false)) return;
    if (this.socket.id !== socketId || menu_functional.pendingLobbyJoin !== room ||
        menu_functional.room_settings !== room || p2p_connection.checkDataChannel(room.host)) return;
    // The original offer targets the socket ID from before the interruption.
    await this.socketEmit('connect_game', {room_id: room.room_id, recover_link: true});
  }

  finishMatch(room, result) {
    if (room && result) {
      this.pendingGameOver = {room_id: room.room_id, game_id: room.game_id, winner: result.winner,
        round: result.round, departed: [...menu_functional.removedRoomPlayers].sort()};
    }
    const current = menu_functional.room_settings;
    const vote = this.pendingGameOver;
    if (!vote || this.postingGameOver || current?.room_id !== vote.room_id || current.game_id !== vote.game_id || !current.host) return;
    const sent = menu_functional.is_host ? this.socketEmit('game_over', vote) :
      p2p_connection.roomMessage('game_over', vote, current.host);
    this.postingGameOver = sent.catch(console.error)
      .finally(() => { this.postingGameOver = null; });
  }

  async restoreMatch() {
    const room = menu_functional.room_settings;
    if (room?.status !== 'game' || game_logic.is_game || menu_functional.restoreTimer) return;
    const timeout = setTimeout(async () => {
      if (game_logic.is_game || menu_functional.room_settings !== room) return;
      if (Object.keys(room.players).some(id => id !== main_crypto.public_key && !p2p_connection.checkDataChannel(id))) {
        bugReports.connectionFailed('match restore timed out with missing player links');
      }
      menu_functional.resetRoomData();
      await ui_functional.showScreen('mainMenu');
      ui_functional.showToast('Could not restore the match from the other players.', 'warning');
    }, 20000);
    menu_functional.restoreTimer = timeout;
    const checkpoint = await main_crypto.checkStoredKey('game_checkpoint');
    if (menu_functional.room_settings !== room || menu_functional.restoreTimer !== timeout || game_logic.is_game) return;
    const saved = checkpoint?.game_id === room.game_id ? checkpoint : null;
    const roster = saved?.players ?? room.players;
    const restore = {request: crypto.randomUUID(), checkpoint: saved,
      players: Object.keys(roster).filter(id => id !== main_crypto.public_key), reports: new Map()};
    menu_functional.pendingGameState = restore;
    while (menu_functional.pendingGameState === restore && menu_functional.room_settings === room) {
      await p2p_connection.roomMessage('state_request', {game_id: room.game_id, request: restore.request});
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  connectPlayer(replace = false) {
    if (!this.socket || !main_crypto.privateKey || menu_functional.sessionReplaced) return;
    if (this.socket.connected) {
      menu_functional.authenticateClient(replace).catch(console.error);
    } else {
      if (replace) this.replaceOnConnect = true;
      if (!this.socket.active) this.socket.connect();
    }
  }

  disconnectGuest() {
    if (menu_functional.room_settings && !menu_functional.is_host && !this.pairSignaling.size &&
        !p2p_connection.turnRefresh) this.socket?.disconnect();
  }

  async signalLobbyPair(room, peerId, iceStage) {
    if (menu_functional.room_settings !== room || !menu_functional.is_lobby || menu_functional.is_host ||
        !room.players[peerId] || peerId === room.host || peerId === main_crypto.public_key) return;
    const entry = p2p_connection.peers.get(peerId);
    if (p2p_connection.checkDataChannel(peerId)) {
      if (!entry.remoteSupportsProbe || await p2p_connection.probeChannel(entry.dataChannel)) return;
      if (menu_functional.room_settings !== room || !menu_functional.is_lobby || menu_functional.is_host ||
          !room.players[peerId] || p2p_connection.peers.get(peerId) !== entry) return;
    }
    // The other guest may still be authenticating. Both request recovery, so the later one reaches both sockets.
    if (!this.pairSignaling.has(peerId)) {
      const timer = setTimeout(() => this.finishPairSignaling(peerId), p2p_connection.lobbyLinkTimeout);
      this.pairSignaling.set(peerId, timer);
    }
    await this.socketEmit('webrtc_recover', {room_id: room.room_id, target_peer_id: peerId, ice_stage: iceStage}, false, 2000)
      .catch(() => false);
  }

  finishPairSignaling(peerId) {
    if (!this.pairSignaling.has(peerId)) return;
    clearTimeout(this.pairSignaling.get(peerId));
    this.pairSignaling.delete(peerId);
    const host = menu_functional.room_settings?.host;
    if (p2p_connection.checkDataChannel(host) || !p2p_connection.peers.has(host)) this.disconnectGuest();
  }

  async socketEmit(action, payload = {}, replace = false, ackTimeout = null) {
    if (!this.socket || menu_functional.sessionReplaced) return false;
    if (!this.socket.connected) {
      const connected = await new Promise(resolve => {
        const finish = (ok) => {
          clearTimeout(timer);
          this.socket.off('connect', onConnect);
          resolve(ok);
        };
        const onConnect = () => finish(true);
        const timer = setTimeout(() => finish(false), 5000);
        this.socket.once('connect', onConnect);
        this.connectPlayer(replace);
      });
      if (!connected) return false;
    }
    if (action !== 'authenticate' && !menu_functional.auth_token && !await menu_functional.authenticateClient(replace)) return false;
    if (!this.socket.connected || menu_functional.sessionReplaced) return false;
    const message = {...payload, peer_id: main_crypto.public_key, auth_token: menu_functional.auth_token};
    if (ackTimeout) return this.socket.timeout(ackTimeout).emitWithAck(action, message);
    this.socket.emit(action, message);
    return true;
  }

}

