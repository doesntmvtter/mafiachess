class ConsensusProtocol {
    constructor() {
        this.consensus = new Map();
        this.phaseVotes = new Map();
        this.packets = new Map();
    }

    packetHash(packet) {
        return main_crypto.bytesToHex(main_crypto.messageHash(packet));
    }

    attemptHash(attempt) {
        if (attempt === undefined) return null;
        if (this.lastAttempt !== attempt) {
            this.lastAttempt = attempt;
            this.lastAttemptHash = main_crypto.bytesToHex(main_crypto.sha256(new TextEncoder().encode(attempt)));
        }
        return this.lastAttemptHash;
    }

    messageKey(message) {
        const {game_id, round, stage, step, attempt} = message.identificators;
        if (attempt !== undefined && (typeof attempt !== 'string' ||
            !/^(?:0[23][0-9a-f]{64})(?:,0[23][0-9a-f]{64}){0,13}$/.test(attempt))) return null;
        return [game_id, game_logic.phaseKey(round, stage, step, attempt ?? ''), message.message_name].join(':');
    }

    entry(message) {
        const key = this.messageKey(message);
        if (!key) return null;
        const entryKey = key + ':' + message.sender;
        const active = Object.keys(game_logic.game_settings.players).sort();
        const {attempt, stage} = message.identificators;
        const retryable = RETRYABLE_STAGES.includes(stage);
        if (!active.includes(message.sender) || attempt !== (retryable ? active.join(',') : undefined)) return null;
        if (this.consensus.has(entryKey)) return this.consensus.get(entryKey);
        const players = active;

        const entry = {
            voters: new Set(players.filter(player => player !== message.sender)),
            receipts: new Map(), counts: new Map(), accepted: null, resolve: null
        };
        this.consensus.set(entryKey, entry);
        return entry;
    }

    async waitConsensusDecision(message, timeout = 5000) {
        const entry = this.entry(message);
        if (!entry) return false;
        if (entry.accepted) return entry.accepted.data;
        if (entry.wait) return entry.wait;
        entry.wait = new Promise(resolve => {
            const timer = setTimeout(() => entry.resolve(false), timeout);
            entry.resolve = result => {
                clearTimeout(timer);
                entry.wait = entry.resolve = null;
                resolve(result);
            };
        });
        return entry.wait;
    }

    async consensusAdoption(sender, reference, hash) {
        const ids = reference?.identificators;
        const match = game_logic.game_settings;
        if (!game_logic.is_game || !ids || ids.game_id !== match?.game_id ||
            typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) ||
            !Number.isInteger(ids.round) || ids.round < 0 || Math.abs(ids.round - game_logic.current_round) > 1 ||
            !Number.isInteger(ids.stage) || !game_logic.stages?.[ids.stage] ||
            !Number.isInteger(ids.step) || ids.step < 0 || ids.step > game_logic.stages[ids.stage].messages.length ||
            !match.players[reference.sender] || (sender && !match.players[sender])) return;
        const phaseMessage = game_logic.stages[ids.stage]?.messages[ids.step]?.name;
        if (phaseMessage !== reference.message_name && !['kick_player', 'extra_time', 'leave_game'].includes(reference.message_name)) return;
        const attempt = RETRYABLE_STAGES.includes(ids.stage) ? Object.keys(match.players).sort().join(',') : undefined;
        if (Object.hasOwn(ids, 'attempt_hash') ? ids.attempt_hash !== this.attemptHash(attempt) : ids.attempt !== attempt) return;
        const scoped = {...reference, identificators: {...ids, attempt}};
        const entry = this.entry(scoped);
        if (!entry) return;
        const packet = this.packets.get(hash);
        if (packet && sender === scoped.sender && packet.sender === scoped.sender &&
            this.messageKey(packet) === this.messageKey(scoped) && entry.receipts.get(main_crypto.public_key) === hash) {
            p2p_connection.consensusMessage(packet, hash, sender).catch(console.error);
        }
        if (entry.accepted) return;
        if (entry.voters.has(sender) && !entry.receipts.has(sender)) {
            entry.receipts.set(sender, hash);
            entry.counts.set(hash, (entry.counts.get(hash) ?? 0) + 1);
        }
        const approved = (entry.counts.get(hash) ?? 0) > entry.voters.size / 2;
        if (!packet && (approved || sender === scoped.sender)) {
            if (entry.download && (!approved || entry.downloadHash === hash)) return;
            clearTimeout(entry.download);
            entry.downloadHash = hash;
            let attempts = 0;
            const request = () => {
                if (!game_logic.is_game || game_logic.game_settings !== match || this.packets.has(hash) ||
                    entry.accepted || attempts >= 10 || Math.abs(ids.round - game_logic.current_round) > 1 ||
                    (attempt !== undefined && Object.keys(match.players).sort().join(',') !== attempt)) {
                    entry.download = null;
                    return;
                }
                const sources = [...[...entry.receipts].filter(([, digest]) => digest === hash).map(([id]) => id), scoped.sender]
                    .filter(id => id !== main_crypto.public_key && p2p_connection.checkDataChannel(id));
                const peer = sources.length ? sources[attempts % sources.length] : null;
                attempts++;
                if (peer) p2p_connection.roomMessage('game_packet_request', {game_id: ids.game_id, hashes: [hash]}, peer).catch(console.error);
                entry.download = setTimeout(request, 2000);
            };
            entry.download = setTimeout(request, 600);
            return;
        }
        if (!approved || !packet || packet.sender !== scoped.sender || this.messageKey(packet) !== this.messageKey(scoped) ||
            (phaseMessage !== packet.message_name && protocolClock.now() - packet.timestamp > 30000)) return;

        entry.accepted = packet;
        clearTimeout(entry.download);
        entry.resolve?.(packet.data);
        if (phaseMessage === packet.message_name || packet.sender !== main_crypto.public_key) {
            await p2p_connection.acceptGameMessage(packet);
        }
    }

    majority(values, electorateSize, identify) {
        const counts = new Map();
        for (const value of values) {
            const key = identify(value);
            const count = (counts.get(key) ?? 0) + 1;
            if (count > electorateSize / 2) return value;
            counts.set(key, count);
        }
    }

    phaseVote(sender, vote, respond = false, proof = null) {
        const {game_id, round, stage, step, roster, hashes, failed, seen} = vote ?? {};
        const game = game_logic.game_settings;
        if (!Number.isInteger(round) || !(stage === GAME_STAGE.MOVEMENT || RETRYABLE_STAGES.includes(stage)) ||
            ![0, 1].includes(step) || typeof roster !== 'string' || roster.length > 937) return;
        const key = [game_id, round, stage, step, roster].join(':');
        const votes = this.phaseVotes.get(key);
        if (respond) {
            if (game_id !== menu_functional.room_settings?.game_id) return;
            const received = Array.isArray(seen) && seen.length <= 14 ? seen : [];
            const players = roster.split(',');
            const decision = this.phaseDecision(votes, players);
            if (decision) {
                const matching = [...votes.values()].filter(ballot => ballot.proof && ballot.resultKey === decision.resultKey);
                const missing = matching.filter(ballot => !received.includes(ballot.proof.sender));
                const needed = Math.floor(players.length / 2) + 1 - (matching.length - missing.length);
                const ballots = missing.slice(0, Math.max(0, needed));
                if (ballots.length) return p2p_connection.roomMessage('phase_vote_replay', ballots.map(ballot => ballot.proof), sender);
                return;
            }
            const own = votes?.get(main_crypto.public_key);
            if (own?.proof && !received.includes(main_crypto.public_key)) {
                return p2p_connection.roomMessage('phase_vote_replay', [own.proof], sender);
            }
            return;
        }
        if (!game_logic.is_game || game_id !== game?.game_id || Math.abs(round - game_logic.current_round) > 1) return;
        const players = Object.keys(game.players).sort();
        if (roster !== players.join(',') || !players.includes(sender) || votes?.has(sender) ||
            !Array.isArray(failed) || !Array.isArray(hashes) || hashes.length !== (failed.length ? 0 : players.length)) return;
        if (failed.some((id, i) => !players.includes(id) || (i && failed[i - 1] >= id)) ||
            hashes.some(hash => hash === null ? stage !== GAME_STAGE.MOVEMENT : typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) ||
            (failed.length && (stage === GAME_STAGE.MOVEMENT || failed.includes(sender)))) return;
        const resultKey = JSON.stringify([failed, hashes]);
        const ballot = {hashes, failed, resultKey, proof};
        if (!votes) this.phaseVotes.set(key, new Map([[sender, ballot]]));
        else votes.set(sender, ballot);
    }

    phaseDecision(votes, players) {
        return this.majority(votes?.values() ?? [], players.length, vote => vote.resultKey);
    }

    prune(gameId, earliestRound) {
        for (const [hash, packet] of this.packets) {
            const ids = packet.identificators;
            if (ids.game_id !== gameId || ids.round < earliestRound) this.packets.delete(hash);
        }
        for (const key of this.phaseVotes.keys()) {
            const [game, round] = key.split(':');
            if (game !== gameId || Number(round) < earliestRound) this.phaseVotes.delete(key);
        }
        for (const [key, entry] of this.consensus) {
            const [game, round] = key.split(':');
            if (game === gameId && Number(round) >= earliestRound) continue;
            clearTimeout(entry.download);
            entry.resolve?.(false);
            this.consensus.delete(key);
        }
    }
}
