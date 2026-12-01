class GameFunctional {

    initializePlayersPositions(playersList) {
        const game_field = {
            width: 8,
            height: 8,
            cells: Array(8).fill().map(() => Array(8).fill(null))
        };
        const coords = [
            [0, 0], [0, 2], [0, 4], [0, 6],  
            [1, 7], [3, 7], [5, 7], [7, 7],  
            [7, 5], [7, 3], [7, 1],  
            [6, 0], [4, 0], [2, 0]           
        ];
        playersList.forEach((id, i) => {
            if (i < coords.length) {
                const [x, y] = coords[i];
                game_field.cells[x][y] = id;
            }
        });

        return game_field;
    }

    async roleOpenDeck(playersListLength, mafiaCount, doctorCount){
        const deck = [];
        for (const [count, value] of [[mafiaCount, 10000n], [doctorCount, 100000n], [playersListLength - mafiaCount - doctorCount, 100n]]) {
            if (count) deck.push(...Array(count).fill(main_crypto.secp.Point.BASE.multiply(value).toHex()));
        }
        return deck;
    }

    async roleDefinition(cypherDeck, aggregatedShares, privateKeyBytes){   
        const { c1, c2 } = cypherDeck;
        const D = aggregatedShares;

        const newC2 = main_crypto.secp.Point.fromHex(c2).subtract(D);
        const privateKey = main_crypto.secp.etc.bytesToNumberBE(privateKeyBytes);

        const role_d = main_crypto.secp.Point.fromHex(c1).multiply(privateKey);
        const role = newC2.subtract(role_d);

        let role_text;
        if (role.equals(main_crypto.secp.Point.BASE.multiply(10000n))) role_text = 'Mafia';
        if (role.equals(main_crypto.secp.Point.BASE.multiply(100000n))) role_text = 'Doctor';
        if (role.equals(main_crypto.secp.Point.BASE.multiply(100n))) role_text = 'Civilian';
        
        return role_text;
    }

    calculatePossibleSum(playersLength, mafiaCount, doctorCount) {
        this.possibleSums ??= new Map();
        const key = [playersLength, mafiaCount, doctorCount].join(':');
        if (this.possibleSums.has(key)) return this.possibleSums.get(key);
        const result = {};
        const {Point} = main_crypto.secp;
        for (let k = 0; k <= mafiaCount; k++) {
            for (let m = 0; m <= doctorCount; m++) {
                for (let h = 0; h + k + m <= playersLength; h++) {
                    const base = h * 100 + k * 10000 + m * 100000;
                    let point = base ? Point.BASE.multiply(BigInt(base)) : Point.ZERO;
                    for (let o = 0; o + h + k + m <= playersLength; o++) {
                        const sum = base + o;
                        if (sum) result[point.toHex(true)] = sum;
                        point = point.add(Point.BASE);
                    }
                }
            }
        }

        this.possibleSums.set(key, result);
        return result;
    }

    sumVoteVectors(results, length) {
        const deck = [];
        for (let i = 0; i < length; i++) {
            let c1 = main_crypto.secp.Point.ZERO, c2 = main_crypto.secp.Point.ZERO;
            for (const result of results) {
                const cell = result?.vector?.[i];
                if (!cell || !cell.C) continue;
                c1 = c1.add(main_crypto.secp.Point.fromHex(cell.C.c1));
                c2 = c2.add(main_crypto.secp.Point.fromHex(cell.C.c2));
            }
            deck.push({ c1: c1.is0() ? '00' : c1.toHex(true), c2: c2.is0() ? '00' : c2.toHex(true) });
        }

        return deck;
    }

    async shuffleAndReencrypt(sender, newDeck, currentDeck, aggregatePublicKeys, context) {
        if (!newDeck?.outC || newDeck.type === undefined || !Array.isArray(currentDeck)) throw new Error('invalid shuffle payload');
        const valid = newDeck.type === 0
            ? await main_crypto.verifyShuffleFromPlain(currentDeck, newDeck, aggregatePublicKeys, context)
            : await main_crypto.verifyShuffleFromEncrypted(currentDeck, newDeck, aggregatePublicKeys, context);
        if (!valid) throw new Error('invalid shuffle proof');

        return newDeck.outC;
    }

    async decryptionShares(deck, sender, data) {
        const pass_idx = [];
        const decryption_shares = [];

        if (!Array.isArray(data) || data.length !== deck.length) throw new Error('invalid decryption shares length');
        for (let i = 0; i < data.length; i++) {
            const D = data[i]?.D;
            if (!D || deck[i].c1 === '00') {
                pass_idx.push(i);
                decryption_shares[i] = null;
                continue;
            }
            if (!await main_crypto.cpVerify(sender, deck[i].c1, D, data[i].proof)) throw new Error('invalid decryption share proof');
            decryption_shares[i] = D;
        }

        return {decryption_shares, verification_values: JSON.stringify(pass_idx)};
    }

    async cypherPKDeck(sender, data) {
        const point_1 = main_crypto.secp.Point.fromHex(data.c1);
        const point_2 = main_crypto.secp.Point.fromHex(data.c2);

        if (point_1 && point_2) return data;
        else return false;
    }
    
    async voteDecision(vectorLength, specialVote, voteValues, aggregatePublicKeys, context, branches = ['1', '100', 'M']){
        const cells = [];
        const vector = Array.from({ length: vectorLength }, () => 0);
        let sum_proof = null;
        const Cpubs = { '1': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(1n)},
                        '100': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(100n)},
                        'M': {c1: main_crypto.secp.Point.fromHex(specialVote.c1), c2: main_crypto.secp.Point.fromHex(specialVote.c2)}};
        const votes_count = Object.keys(voteValues || {}).length;
        if (votes_count) { 
            for (let i = 0; i < vector.length; i++) {
                if (Object.hasOwn(voteValues, i)) {
                    const r = main_crypto.secp.etc.bytesToNumberBE(main_crypto.secp.utils.randomSecretKey());
                    const C = {c1: Cpubs[voteValues[i]].c1.add(main_crypto.secp.Point.BASE.multiply(r)), c2: Cpubs[voteValues[i]].c2.add(aggregatePublicKeys.multiply(r))};
                    const p = await main_crypto.proveCell({ C, Cpubs, PK: aggregatePublicKeys, witness: { type: voteValues[i], r }, context: context + '-cell-' + i, branches });
                    cells.push({ C, witness: { type: voteValues[i], r } });
                    vector[i] = {C: { c1: C.c1.toHex(true), c2: C.c2.toHex(true) }, proof: p};
                } 
            }
            if (votes_count > 1) {
                const Cpubs_sum = { '1': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(BigInt(votes_count))},
                                    '100': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(BigInt(votes_count + 99))},
                                    'M': {c1: main_crypto.secp.Point.fromHex(specialVote.c1), c2: main_crypto.secp.Point.fromHex(specialVote.c2).add(main_crypto.secp.Point.BASE.multiply(BigInt(votes_count - 1)))}};
                sum_proof = await main_crypto.proveSum({ cells, Cpubs: Cpubs_sum, PK: aggregatePublicKeys, context, branches});
            }
        }

        return {vector, sum_proof, branches};
    }

    async voteSum(vector, sumProof, specialVote, aggregatePublicKeys, context, branches = ['1', '100', 'M']){
        if (!vector?.length) throw new Error('empty vote vector');
        const vote_range = [];
        const Cpubs = { '1': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(1n)},
                        '100': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(100n)},
                        'M': {c1: main_crypto.secp.Point.fromHex(specialVote.c1), c2: main_crypto.secp.Point.fromHex(specialVote.c2)}};

        for (let i = 0; i < vector.length; i++) {
            if (vector[i] !== 0) {
                const C = {c1: main_crypto.secp.Point.fromHex(vector[i]?.C?.c1), c2: main_crypto.secp.Point.fromHex(vector[i]?.C?.c2)};
                if (await main_crypto.verifyCell({ C, Cpubs, PK: aggregatePublicKeys, proof: vector[i].proof, context: context + '-cell-' + i, branches})) vote_range.push(i);
                else throw new Error('invalid vote cell proof');
            }
        }
        if (vote_range.length > 1) {
            const Cpubs_sum = { '1': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(BigInt(vote_range.length))},
                                '100': {c1: main_crypto.secp.Point.ZERO, c2: main_crypto.secp.Point.BASE.multiply(BigInt(vote_range.length + 99))},
                                'M': {c1: main_crypto.secp.Point.fromHex(specialVote.c1), c2: main_crypto.secp.Point.fromHex(specialVote.c2).add(main_crypto.secp.Point.BASE.multiply(BigInt(vote_range.length - 1)))}};
            if (!await main_crypto.verifySum({ cells: vector.filter(cell => cell !== 0).map(cell => ({C: {c1: main_crypto.secp.Point.fromHex(cell.C.c1), c2: main_crypto.secp.Point.fromHex(cell.C.c2)}})), Cpubs: Cpubs_sum, PK: aggregatePublicKeys, proof: sumProof, context, branches})) throw new Error('invalid vote sum proof');
        }

        return {vector, verification_values: JSON.stringify([vote_range, vector.length].concat(branches))};
    }

    async makeCommitAndReveal(coords){
        const {x, y} = coords || {};
        if (typeof x !== 'number' || typeof y !== 'number') return {};
        const salt = [...crypto.getRandomValues(new Uint8Array(32))];
        const commit = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([x, y, ...salt])))].map(b => b.toString(16).padStart(2, '0')).join('');

        return {commit, reveal: { x, y, salt }};
    }
    
    async revealsCheck(reveal, commit) {
        const {x, y, salt} = reveal || {};
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 7 || y < 0 || y > 7) throw new Error('invalid coordinates');
        const salt_bytes = new Uint8Array(Object.values(salt || {}));
        if (salt_bytes.length !== 32) throw new Error('invalid salt');
        if (commit !== [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([x, y, ...salt_bytes])))].map(b => b.toString(16).padStart(2, '0')).join('')) throw new Error('invalid commit');

        return {x, y};
    }

    buildRange(coords, range, type = 1, size = 8) {
        if (!coords || typeof coords.x !== 'number' || typeof coords.y !== 'number') return [];
        const {x, y} = coords;
        const range_field = [];
        
        for (let x1 = 0; x1 < size; x1++) {
            for (let y1 = 0; y1 < size; y1++) {
                const dx = Math.abs(x1 - x), dy = Math.abs(y1 - y);
                const maxD = Math.max(dx, dy), minD = Math.min(dx, dy);
                const knight = maxD === 2 && minD === 1;

                if ([
                    dx + dy <= range,                                    
                    maxD <= range,                                        
                    knight,
                    dx === dy && dx <= range,                            
                    minD === 0 && dx + dy <= range,                       
                    (dx === dy || minD === 0) && maxD <= range
                ][type - 1]) {
                    range_field.push([x1, y1]);
                }
            }
        }
        return range_field;
    }

    findPlayerCoords(id, gameField) {
        if (!gameField?.cells) return null;
        const cells = gameField.cells;
        const height = gameField.height;
        const width = gameField.width;
        for (let x = 0; x < height; x++) {
            for (let y = 0; y < width; y++) {
                if (cells[x][y] === id) return { x, y };
            }
        }
        return null;
    }

    applyMoves(gameField, movesResults, moveRanges, arrested = []) {
        const result = gameField.map(row => [...row]);
        const winners = [];
        for (const [fromX, row] of gameField.entries()) {
            for (const [fromY, sender] of row.entries()) {
                const target = sender && movesResults[sender];
                if (!target || arrested.includes(sender)) continue;
                const {x: toX, y: toY} = target;
                if (!Number.isInteger(toX) || !Number.isInteger(toY) || toX < 0 || toX >= 8 || toY < 0 || toY >= 8 ||
                    !moveRanges?.[sender]?.some(([x, y]) => x === toX && y === toY)) continue;
                const cell = toX * 8 + toY;
                const previous = winners[cell];
                const distance = Math.abs(fromX - toX) + Math.abs(fromY - toY);
                if (previous) {
                    const best = Math.abs(previous.fromX - toX) + Math.abs(previous.fromY - toY);
                    if (distance > best || (distance === best && fromY >= previous.fromY)) continue;
                }
                // Rows are visited in increasing order, so an equal column keeps the earlier row.
                winners[cell] = {sender, fromX, fromY, toX, toY};
            }
        }

        const accepted = new Map(winners.filter(Boolean).map(move => [move.sender, move]));
        for (const [player, move] of accepted) {
            const checked = new Set([player]);
            let occupant = gameField[move.toX][move.toY];
            while (occupant && !checked.has(occupant) && accepted.has(occupant)) {
                checked.add(occupant);
                const next = accepted.get(occupant);
                occupant = gameField[next.toX][next.toY];
            }
            if (occupant && !checked.has(occupant)) accepted.delete(player);
        }
        for (const move of accepted.values()) result[move.fromX][move.fromY] = null;
        for (const move of accepted.values()) result[move.toX][move.toY] = move.sender;
        result.moves = [...accepted.values()].filter(m => m.fromX !== m.toX || m.fromY !== m.toY);
        return result;
    }

    dzActivation(dzRange, gameField, playersList) {
        const alive = new Set(playersList);
        const out = [];
        for (const [x, y] of dzRange) {
            if (x < 0 || x > 7 || y < 0 || y > 7) continue;
            const pid = gameField[x][y];
            if (pid != null && alive.has(pid)) out.push(pid);
        }
        return out;
    }

    actionActivation(actionPot, actionVector, suspicion) {
        const results = { mafia_kill: null, saved: [], arrested: [] };
        const action_field = Array.from({ length: 8 }, () => Array(8).fill(0));
        const suspicionNeed = suspicion * 100;
    
        for (let i = 0; i < actionVector.length; i++) {
            const sum = actionPot[actionVector[i]];
            if (!sum) continue;
    
            const x = Math.floor(i / 8), y = i % 8;
            const p = {x, y};
            action_field[x][y] = sum;
    
            if (sum >= 100000) results.saved.push(p);
            else if (!results.mafia_kill && sum >= 10000) {
                results.mafia_kill = p;
                continue;
            }

            if (suspicionNeed && sum % 10000 >= suspicionNeed) {
                results.arrested.push(p);
            }
        }
    
        return { results, action_field };
    }

    votingResults(votePot, votingVector) {
        let maxValue = -1;
        const maxIndex = [];
        const votes = Array.from({ length: votingVector.length }, () => null);
    
        for (let i = 0; i < votingVector.length; i++) {
            const point = votingVector[i];
            const vote = Math.floor((votePot[point] || 0) / 100);
            votes[i] = vote;
    
            if (vote > maxValue) {
                maxValue = vote;
                maxIndex.length = 0;
                maxIndex.push(i);
            } else if (vote === maxValue) {
                maxIndex.push(i);
            }
        }
    
        return {
            voting_values_vector: votes, 
            results: {vote_out: maxIndex.length === 1 && maxValue > 0 ? maxIndex[0] : null, vote_tie: maxIndex.length !== 1 || maxValue <= 0 }
        };
    }
}
