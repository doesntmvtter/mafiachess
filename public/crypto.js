
class MainCrypto {
    constructor() {
      this.stored_key = null;
      this.privateKey = null;
      this.sk_password = null;
      this.public_key = null;
      this.secp = null;
      this.bytesToHex = null;
      this.hexToBytes = null;
      this.sha256 = null;
      this.dbName = 'Game data';
    }
  
    initializeCrypto() {
        if (!window.secp || !window.bytesToHex) {
            ui_functional.showToast('Noble library not loaded', 'error');
            return false;
        }
        this.secp = window.secp;
        this.bytesToHex = window.bytesToHex;
        this.hexToBytes = window.hexToBytes;
        this.sha256 = window.sha256;
        return true;
    }

    openGameDb(name = this.dbName) {
        const open = (version) => new Promise((resolve, reject) => {
            const req = version ? indexedDB.open(name, version) : indexedDB.open(name);
            req.onupgradeneeded = () => {
                if (!req.result.objectStoreNames.contains('mc')) req.result.createObjectStore('mc');
            };
            req.onerror = () => reject(req.error);
            req.onsuccess = () => resolve(req.result);
        });
        return open().then((db) => {
            if (db.objectStoreNames.contains('mc')) return db;
            const next = db.version + 1;
            db.close();
            return open(next);
        });
    }
  
    async checkStoredKey(key, name = this.dbName) {
      try {
        const db = await this.openGameDb(name);
        return await new Promise((resolve, reject) => {
            const g = db.transaction('mc', 'readonly').objectStore('mc').get(key);
            g.onsuccess = () => { db.close(); resolve(g.result ?? null); };
            g.onerror = () => { db.close(); reject(g.error); };
        });
      } catch (e) {
        console.error('checkStoredKey', e);
        return null;
      }
    }

    async importDevicePlayer(password) {
        const source = await this.openGameDb('Game data');
        const read = source.transaction('mc').objectStore('mc');
        const keys = read.getAllKeys();
        const values = read.getAll();
        await new Promise((resolve, reject) => {
            read.transaction.oncomplete = resolve;
            read.transaction.onabort = () => reject(read.transaction.error);
        }).finally(() => source.close());
        const key = values.result[keys.result.indexOf('private_key')];
        if (!await this.loadEncryptedPrivateKey(key, password)) throw new Error('Wrong password');
        const target = await this.openGameDb();
        await new Promise((resolve, reject) => {
            const tx = target.transaction('mc', 'readwrite');
            const store = tx.objectStore('mc');
            keys.result.forEach((name, i) => store.add(values.result[i], name));
            tx.oncomplete = resolve;
            tx.onabort = () => reject(tx.error);
        }).finally(() => target.close());
        return key;
    }
  
    generateKeys() {
      const privBytes = this.secp.utils.randomSecretKey();
      const privHex = this.bytesToHex(privBytes);
      const pubBytes = this.secp.getPublicKey(privBytes, true);
      const pubHex = this.bytesToHex(pubBytes);
      return { privateKey: privHex, publicKey: pubHex };
    }
  
    async passwordKey(password, salt) {
        const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
        return crypto.subtle.deriveKey({name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256'},
            base, {name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
    }

    async encryptText(value, password) {
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const key = await this.passwordKey(password, salt);
        const ct = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, new TextEncoder().encode(value));
        return {ct: Array.from(new Uint8Array(ct)), salt: Array.from(salt), iv: Array.from(iv)};
    }

    async decryptText({salt, iv, ct}, password) {
        const key = await this.passwordKey(password, new Uint8Array(salt));
        const plain = await crypto.subtle.decrypt({name: 'AES-GCM', iv: new Uint8Array(iv)}, key, new Uint8Array(ct));
        return new TextDecoder().decode(plain);
    }

    async saveKey(key, value, password = false, createOnly = false, replacePlayer = false) {
        try {
            if (password) value = await this.encryptText(value, password);

            const db = await this.openGameDb();
            return await new Promise((resolve, reject) => {
                const tx = db.transaction('mc', 'readwrite');
                const store = tx.objectStore('mc');
                if (createOnly) store.add(value, key);
                else store.put(value, key);
                if (replacePlayer) {
                    const checkpoint = store.get('game_checkpoint');
                    checkpoint.onsuccess = () => {
                        if (checkpoint.result?.game_id) store.delete('connect_key_' + checkpoint.result.game_id);
                        for (const name of ['in_game', 'game_checkpoint', 'game_outbox']) store.delete(name);
                    };
                }
                if (key === 'game_checkpoint' && value.room_id) store.put(value.room_id, 'in_game');
                tx.oncomplete = () => { db.close(); resolve(true); };
                tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
            });
        } catch (e) {
            console.error('saveKey', e);
            return false;
        }
    }
  
    async loadEncryptedPrivateKey(storedKey, password) {
      if (!storedKey || !password) return null;
      try {
        return this.hexToBytes(await this.decryptText(storedKey, password));
      } catch {
        return null;
      }
    }

    async clearGameSave(gameId, roomId) {
        const db = await this.openGameDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('mc', 'readwrite');
            const store = tx.objectStore('mc');
            const saved = store.get('game_checkpoint');
            const room = store.get('in_game');
            room.onsuccess = () => {
                if (roomId && room.result !== roomId) return;
                const id = gameId ?? saved.result?.game_id;
                if (id) store.delete('connect_key_' + id);
                if (gameId && saved.result && saved.result.game_id !== gameId) return;
                for (const key of ['in_game', 'game_checkpoint', 'game_outbox']) store.delete(key);
            };
            tx.oncomplete = () => { db.close(); resolve(true); };
            tx.onabort = () => { db.close(); reject(tx.error ?? new Error('Could not clear the saved match')); };
        });
    }

    securePermutation(n_) {
        const arr = Array.from({length: n_}, (_, i) => i);
        const random = new Uint32Array(1);
        for (let i = n_ - 1; i > 0; i--) {
            const limit = 2 ** 32 - (2 ** 32 % (i + 1));
            do { crypto.getRandomValues(random); } while (random[0] >= limit);
            const j = random[0] % (i + 1);
            [arr[i], arr[j]] = [arr[j], arr[i]];
        }

        return arr;
    }

    aggregatePublicKeys(players) {
        const {Point} = this.secp;
        const result = players.reduce((sum, key) => sum.add(Point.fromHex(key)), Point.ZERO);
        if (result.is0()) throw new Error('Invalid aggregate public key.');
        return result;
    }

    multiply(point, scalar) {
        return scalar === 0n ? this.secp.Point.ZERO : point.multiply(scalar);
    }

    messageHash({type, sender, message_name, timestamp, identificators, data}) {
        return this.sha256(new TextEncoder().encode(JSON.stringify([
            type, sender, message_name, timestamp, identificators, data
        ])));
    }

    async signMessage(message) {
        return this.bytesToHex(await this.secp.signAsync(this.messageHash(message), this.privateKey, {prehash: false}));
    }

    async verifyMessage(message) {
        try {
            return await this.secp.verifyAsync(this.hexToBytes(message.sig), this.messageHash(message),
                this.hexToBytes(message.sender), {prehash: false});
        } catch {
            return false;
        }
    }

    decryptionChallenge(PK, c1, D, A1, A2) {
        const domain = new TextEncoder().encode('mafiachess/decryption-share/v2');
        const points = [PK, c1, D, A1, A2].map(point => this.secp.Point.fromHex(point).toBytes(true));
        const hash = this.sha256(this.concat(domain, ...points));
        return this.secp.etc.bytesToNumberBE(hash) % this.secp.Point.CURVE().n;
    }

    encPoint(P) {
        return P.is0() ? new Uint8Array(33) : P.toBytes(true);
    }

    hashToCurve(label) {
        for (let ctr = 0; ctr < 1000; ctr++) {
            const idx = new Uint8Array(4); new DataView(idx.buffer).setUint32(0, ctr, false);
            const x = this.sha256(this.concat(new TextEncoder().encode('tw-gen'), new TextEncoder().encode(label), idx));
            for (const prefix of ['02', '03']) {
                try { return this.secp.Point.fromHex(prefix + this.bytesToHex(x)); } catch {}
            }
        }
        throw new Error('hashToCurve failed');
    }

    shuffleGenerators(N) {
        if (!this.twGenCache) this.twGenCache = {};
        if (this.twGenCache[N]) return this.twGenCache[N];
        const h = [];
        for (let i = 0; i < N; i++) h.push(this.hashToCurve('h-' + i));
        this.twGenCache[N] = h;
        return h;
    }

    concat(...arrs) {
        let len = 0; for (const a of arrs) len += a.length;
        const out = new Uint8Array(len); let o = 0;
        for (const a of arrs) { out.set(a, o); o += a.length; }
        return out;
    }

    twSeed(mark, h, u, PK, w, wp) {
        const parts = [new TextEncoder().encode('tw-seed'), new TextEncoder().encode(mark), this.encPoint(PK)];
        for (const hi of h) parts.push(this.encPoint(hi));
        for (const ui of u) parts.push(this.encPoint(ui));
        for (const c of w) { parts.push(this.encPoint(c.c1)); parts.push(this.encPoint(c.c2)); }
        for (const c of wp) { parts.push(this.encPoint(c.c1)); parts.push(this.encPoint(c.c2)); }
        return this.sha256(this.concat(...parts));
    }

    twPrgVector(seed, N) {
        const n = this.secp.Point.CURVE().n;
        const e = [];
        for (let i = 0; i < N; i++) {
            const idx = new Uint8Array(4); new DataView(idx.buffer).setUint32(0, i, false);
            e.push(this.secp.etc.bytesToNumberBE(this.sha256(this.concat(new TextEncoder().encode('tw-prg'), seed, idx))) % n);
        }
        return e;
    }

    twChallenge(seed, tau) {
        const n = this.secp.Point.CURVE().n;
        const parts = [new TextEncoder().encode('tw-chal'), seed];
        for (const P of tau) parts.push(this.encPoint(P));
        return this.secp.etc.bytesToNumberBE(this.sha256(this.concat(...parts))) % n;
    }

    ctAddScaled(acc, ct, e) {
        const Z = this.secp.Point.ZERO;
        const add1 = e === 0n ? Z : ct.c1.multiply(e);
        const add2 = e === 0n ? Z : ct.c2.multiply(e);
        return { c1: acc.c1.add(add1), c2: acc.c2.add(add2) };
    }

    async proveShuffleTW({ inC, outC, perm, rho, PK, mark }) {
        const G = this.secp.Point.BASE, Z = this.secp.Point.ZERO, n = this.secp.Point.CURVE().n;
        const N = inC.length;
        const h = this.shuffleGenerators(N);
        const rand = () => this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey()) % n;
        const mod = (x) => ((x % n) + n) % n;

        const pinv = new Array(N);
        for (let i = 0; i < N; i++) pinv[perm[i]] = i;
        const r = Array.from({ length: N }, rand);
        const u = new Array(N);
        for (let i = 0; i < N; i++) u[i] = G.multiply(r[i]).add(h[pinv[i]]);

        const seed = this.twSeed(mark, h, u, PK, inC, outC);
        const e = this.twPrgVector(seed, N);
        const ep = perm.map((pi) => e[pi]);

        let F = { c1: Z, c2: Z };
        for (let i = 0; i < N; i++) F = this.ctAddScaled(F, inC[i], e[i]);

        const a = e.reduce((acc, ei, i) => mod(acc + ei * r[i]), 0n);
        const cWit = r.reduce((acc, ri) => mod(acc + ri), 0n);
        const RF = ep.reduce((acc, epi, i) => mod(acc + epi * rho[i]), 0n);

        const b = Array.from({ length: N }, rand);
        const B = new Array(N);
        let prev = h[0], dScalar = 0n, prevD = 0n;
        for (let i = 0; i < N; i++) {
            B[i] = G.multiply(b[i]).add(this.multiply(prev, ep[i]));
            dScalar = mod(b[i] + ep[i] * prevD);
            prevD = dScalar; prev = B[i];
        }
        const d = dScalar;

        const alpha = rand(), gamma = rand(), delta = rand(), phiF = rand();
        const eps = Array.from({ length: N }, rand);
        const beta = Array.from({ length: N }, rand);

        let Ap = G.multiply(alpha);
        for (let i = 0; i < N; i++) Ap = Ap.add(h[i].multiply(eps[i]));
        const Cp = G.multiply(gamma), Dp = G.multiply(delta);
        const Bp = new Array(N); prev = h[0];
        for (let i = 0; i < N; i++) { Bp[i] = G.multiply(beta[i]).add(prev.multiply(eps[i])); prev = B[i]; }
        let Fp = { c1: Z, c2: Z };
        for (let i = 0; i < N; i++) Fp = this.ctAddScaled(Fp, outC[i], eps[i]);
        Fp = { c1: Fp.c1.subtract(G.multiply(phiF)), c2: Fp.c2.subtract(PK.multiply(phiF)) };

        const tau = [Ap, Cp, Dp, Fp.c1, Fp.c2, ...B, ...Bp];
        const v = this.twChallenge(seed, tau);

        const kA = mod(alpha + v * a);
        const kC = mod(gamma + v * cWit);
        const kD = mod(delta + v * d);
        const kF = mod(phiF + v * RF);
        const kE = eps.map((x, i) => mod(x + v * ep[i]));
        const kB = beta.map((x, i) => mod(x + v * b[i]));

        const ph = (P) => P.is0() ? '00' : P.toHex(true);
        return {
            u: u.map(ph),
            Ap: ph(Ap), Cp: ph(Cp), Dp: ph(Dp),
            Fp: { c1: ph(Fp.c1), c2: ph(Fp.c2) },
            B: B.map(ph), Bp: Bp.map(ph),
            kA: kA.toString(16), kC: kC.toString(16), kD: kD.toString(16), kF: kF.toString(16),
            kE: kE.map((x) => x.toString(16)), kB: kB.map((x) => x.toString(16)),
            outC: outC.map(o => ({ c1: o.c1.is0() ? '00' : o.c1.toHex(true), c2: o.c2.is0() ? '00' : o.c2.toHex(true) })),
        };
    }

    async verifyShuffleTW({ inC, PK, proof, mark }) {
        const G = this.secp.Point.BASE, Z = this.secp.Point.ZERO, n = this.secp.Point.CURVE().n;
        const N = inC.length;
        const hp = (s) => s === '00' ? Z : this.secp.Point.fromHex(s);
        try {
            if (N < 1 || ![proof.u, proof.B, proof.Bp, proof.kE, proof.kB, proof.outC]
                .every(items => Array.isArray(items) && items.length === N)) return false;
            const h = this.shuffleGenerators(N);
            const u = proof.u.map(hp);
            const B = proof.B.map(hp), Bp = proof.Bp.map(hp);
            const Ap = hp(proof.Ap), Cp = hp(proof.Cp), Dp = hp(proof.Dp);
            const Fp = { c1: hp(proof.Fp.c1), c2: hp(proof.Fp.c2) };
            const kA = BigInt('0x' + proof.kA), kC = BigInt('0x' + proof.kC), kD = BigInt('0x' + proof.kD), kF = BigInt('0x' + proof.kF);
            const kE = proof.kE.map((x) => BigInt('0x' + x)), kB = proof.kB.map((x) => BigInt('0x' + x));
            const outC = proof.outC.map(o => ({ c1: o.c1 === '00' ? Z : this.secp.Point.fromHex(o.c1), c2: o.c2 === '00' ? Z : this.secp.Point.fromHex(o.c2) }));

            const seed = this.twSeed(mark, h, u, PK, inC, outC);
            const e = this.twPrgVector(seed, N);

            let A = Z, F = { c1: Z, c2: Z };
            for (let i = 0; i < N; i++) { A = A.add(this.multiply(u[i], e[i])); F = this.ctAddScaled(F, inC[i], e[i]); }

            const tau = [Ap, Cp, Dp, Fp.c1, Fp.c2, ...B, ...Bp];
            const v = this.twChallenge(seed, tau);

            let sumU = Z, sumH = Z;
            for (let i = 0; i < N; i++) { sumU = sumU.add(u[i]); sumH = sumH.add(h[i]); }
            const C = sumU.subtract(sumH);

            let prodE = 1n; for (let i = 0; i < N; i++) prodE = (prodE * e[i]) % n;
            const D = B[N - 1].subtract(this.multiply(h[0], prodE));

            let rhsA = this.multiply(G, kA);
            for (let i = 0; i < N; i++) rhsA = rhsA.add(this.multiply(h[i], kE[i]));
            if (!this.multiply(A, v).add(Ap).equals(rhsA)) return false;

            if (!this.multiply(C, v).add(Cp).equals(this.multiply(G, kC))) return false;
            if (!this.multiply(D, v).add(Dp).equals(this.multiply(G, kD))) return false;

            let prev = h[0];
            for (let i = 0; i < N; i++) {
                const lhs = this.multiply(B[i], v).add(Bp[i]);
                const rhs = this.multiply(G, kB[i]).add(this.multiply(prev, kE[i]));
                if (!lhs.equals(rhs)) return false;
                prev = B[i];
            }

            let rhsF = { c1: Z, c2: Z };
            for (let i = 0; i < N; i++) rhsF = this.ctAddScaled(rhsF, outC[i], kE[i]);
            rhsF = { c1: rhsF.c1.subtract(this.multiply(G, kF)), c2: rhsF.c2.subtract(this.multiply(PK, kF)) };
            if (!this.multiply(F.c1, v).add(Fp.c1).equals(rhsF.c1)) return false;
            if (!this.multiply(F.c2, v).add(Fp.c2).equals(rhsF.c2)) return false;

            return true;
        } catch { return false; }
    }

    plainToTrivialCiphertexts(plainPoints) {
        const zero = this.secp.Point.ZERO;
        return plainPoints.map(M => ({ c1: zero, c2: M }));
    }

    buildOutFromPlain(plainPoints, aggregatedPublicKey) {
        const n = plainPoints.length;
        const indices = this.securePermutation(n);
        const s = Array.from({ length: n }, () => this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey()) % this.secp.Point.CURVE().n);
        const outC = indices.map((idx, i) => ({
            c1: this.secp.Point.BASE.multiply(s[i]),
            c2: plainPoints[idx].add(aggregatedPublicKey.multiply(s[i]))
        }));

        return {outC: outC, sArray: s, perm: indices};
    }

    async proveShuffleFromPlain(plainPointshex, aggregatedPublicKey, mark) {
        const plainPoints = plainPointshex.map(p => this.secp.Point.fromHex(p));
        const inC = this.plainToTrivialCiphertexts(plainPoints);
        const { outC, sArray, perm } = this.buildOutFromPlain(plainPoints, aggregatedPublicKey);
        const proof = await this.proveShuffleTW({ inC, outC, perm, rho: sArray, PK: aggregatedPublicKey, mark });
        proof.type = 0;

        return proof;
    }

    async verifyShuffleFromPlain(plainPointshex, proof, aggregatedPublicKey, mark) {
        const plainPoints = plainPointshex.map(p => this.secp.Point.fromHex(p));
        const inC = this.plainToTrivialCiphertexts(plainPoints);
        return this.verifyShuffleTW({ inC, PK: aggregatedPublicKey, proof, mark });
    }

    async proveShuffleFromEncrypted(inC, aggregatedPublicKey, mark) {
        const n = inC.length;
        const inC_points = inC.map(o => ({ c1: o.c1 === '00' ? this.secp.Point.ZERO : this.secp.Point.fromHex(o.c1), c2: o.c2 === '00' ? this.secp.Point.ZERO : this.secp.Point.fromHex(o.c2) }));
        const perm = this.securePermutation(n);
        const s = Array.from({ length: n }, () => this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey()) % this.secp.Point.CURVE().n);
        const outC = perm.map((srcIdx, i) => ({
            c1: inC_points[srcIdx].c1.add(this.secp.Point.BASE.multiply(s[i])),
            c2: inC_points[srcIdx].c2.add(aggregatedPublicKey.multiply(s[i]))
        }));
        const proof = await this.proveShuffleTW({ inC: inC_points, outC, perm, rho: s, PK: aggregatedPublicKey, mark });
        proof.type = 1;

        return proof;
    }

    async verifyShuffleFromEncrypted(inC, proof, aggregatedPublicKey, mark) {
        const inC_points = inC.map(o => ({ c1: o.c1 === '00' ? this.secp.Point.ZERO : this.secp.Point.fromHex(o.c1), c2: o.c2 === '00' ? this.secp.Point.ZERO : this.secp.Point.fromHex(o.c2) }));
        return this.verifyShuffleTW({ inC: inC_points, PK: aggregatedPublicKey, proof, mark });
    }

    async createDecryptionShares(deck, sk, pk, passIndex = []) {
        const result = [];
        const sk_bi = this.secp.etc.bytesToNumberBE(sk);
        for (let idx = 0; idx < deck.length; idx++) {
            const card = deck[idx];
            if (passIndex.includes(idx) || card.c1 === '00') {
                result.push({ D: null, proof: null });
                continue;
            }
            const c1_point = this.secp.Point.fromHex(card.c1);
            const D = c1_point.multiply(sk_bi);
            const proof = await this.cpProve(sk_bi, pk, c1_point, D);
            
            result.push({ D: D.toHex(true), proof });
        }
        return result;
    }

    async cpProve(sk, PK, c1, D) {
        const r = this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey());
        const A1 = this.secp.Point.BASE.multiply(r);
        const A2 = c1.multiply(r);
        const e = this.decryptionChallenge(PK, c1.toHex(true), D.toHex(true), A1.toHex(true), A2.toHex(true));
        const z = (r + e * sk) % this.secp.Point.CURVE().n;
        
        return { A1: A1.toHex(true) , A2: A2.toHex(true), z: z.toString(16) };
    }

    async cpVerify(PK, c1, D, proof) {
        if (!proof) return false;

        const { A1, A2 } = proof;
        if (this.secp.Point.fromHex(A1).is0() || this.secp.Point.fromHex(A2).is0()) return false;
        const z = BigInt('0x' + proof.z);
        const e = this.decryptionChallenge(PK, c1, D, A1, A2);
        const lhs1 = this.multiply(this.secp.Point.BASE, z);
        const rhs1 = this.secp.Point.fromHex(A1).add(this.multiply(this.secp.Point.fromHex(PK), e));
        const lhs2 = this.multiply(this.secp.Point.fromHex(c1), z);
        const rhs2 = this.secp.Point.fromHex(A2).add(this.multiply(this.secp.Point.fromHex(D), e));

        return lhs1.equals(rhs1) && lhs2.equals(rhs2);
    }

    async proveCell({ C, Cpubs, PK, witness, context, branches = [ '1', '100', 'M']}) {

        const n = this.secp.Point.CURVE().n;

        const A = {}, e = {}, s = {}, w = {};

        for (const b of branches) {
            const Cpub = Cpubs[b];
            if (!Cpub) throw new Error(`Missing Cpub for ${b}`);

            const X1 = C.c1.subtract(Cpub.c1);
            const X2 = C.c2.subtract(Cpub.c2);

            if (b === witness.type) {
                w[b] = this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey()) % n;

                A[b] = {
                    a1: this.secp.Point.BASE.multiply(w[b]),
                    a2: PK.multiply(w[b])
                };
            } else {
                e[b] = this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey()) % n;
                s[b] = this.secp.etc.bytesToNumberBE(this.secp.utils.randomSecretKey()) % n;

                A[b] = {
                    a1: this.multiply(this.secp.Point.BASE, s[b]).subtract(this.multiply(X1, e[b])),
                    a2: this.multiply(PK, s[b]).subtract(this.multiply(X2, e[b]))
                };
            }
        }

        const eAll = this.cellChallenge({ C, Cpubs, PK, context, branches, A });

        let sumFake = 0n;
        for (const b of branches) {
            if (b !== witness.type) sumFake = (sumFake + e[b]) % n;
        }

        e[witness.type] = (eAll - sumFake + n) % n;

        s[witness.type] = (w[witness.type] + e[witness.type] * witness.r) % n;

        const s_A = {}, s_e = {}, s_s = {};

        for (const [key, val] of Object.entries(A)) {
            s_A[key] = {
                a1: val.a1.is0() ? '00' : val.a1.toHex(true),
                a2: val.a2.is0() ? '00' : val.a2.toHex(true)
            };
        }

        for (const [key, val] of Object.entries(e)) {
            s_e[key] = val.toString(16);
        }

        for (const [key, val] of Object.entries(s)) {
            s_s[key] = val.toString(16);
        }

        return { A: s_A, e: s_e, s: s_s };
    }

    async verifyCell({ C, Cpubs, PK, proof, context, branches = [ '1', '100', 'M'] }) {
        const n = this.secp.Point.CURVE().n;

        const A = {}, e = {}, s = {}

        for (const [key, val] of Object.entries(proof.A)) {
            A[key] = {
                a1: val.a1 === '00' ? this.secp.Point.ZERO : this.secp.Point.fromHex(val.a1),
                a2: val.a2 === '00' ? this.secp.Point.ZERO : this.secp.Point.fromHex(val.a2)
            };
        }

        for (const [key, val] of Object.entries(proof.e)) {
            e[key] = BigInt('0x' + val);
        }

        for (const [key, val] of Object.entries(proof.s)) {
            s[key] = BigInt('0x' + val);
        }

        for (const b of branches) {
            const Cpub = Cpubs[b];

            const X1 = C.c1.subtract(Cpub.c1);
            const X2 = C.c2.subtract(Cpub.c2);

            const lhs1 = this.multiply(this.secp.Point.BASE, s[b]);
            const rhs1 = A[b].a1.add(this.multiply(X1, e[b]));
            if (!lhs1.equals(rhs1)) return false;

            const lhs2 = this.multiply(PK, s[b]);
            const rhs2 = A[b].a2.add(this.multiply(X2, e[b]));
            if (!lhs2.equals(rhs2)) return false;
        }

        const eAll = this.cellChallenge({ C, Cpubs, PK, context, branches, A });

        let sumE = 0n;
        for (const b of branches) {
            sumE = (sumE + e[b]) % n;
        }

        return sumE === eAll;
    }

    cellChallenge({ C, Cpubs, PK, context, branches = [ '1', '100', 'M'], A }) {
        const n = this.secp.Point.CURVE().n;
        const h = this.sha256.create();
        h.update(new TextEncoder().encode(context));
        h.update(this.encPoint(PK));
        const bc = new Uint8Array(4); new DataView(bc.buffer).setUint32(0, branches.length, false);
        h.update(bc);
        h.update(this.encPoint(C.c1));
        h.update(this.encPoint(C.c2));
        for (const b of branches) {
            const lbl = new TextEncoder().encode(String(b));
            const ll = new Uint8Array(4); new DataView(ll.buffer).setUint32(0, lbl.length, false);
            h.update(ll); h.update(lbl);
            const Cpub = Cpubs[b];
            h.update(this.encPoint(Cpub.c1));
            h.update(this.encPoint(Cpub.c2));
            h.update(this.encPoint(A[b].a1));
            h.update(this.encPoint(A[b].a2));
        }
        return this.secp.etc.bytesToNumberBE(h.digest()) % n;
    }

    async proveSum({ cells, Cpubs, PK, context, branches = [ '1', '100', 'M'] }) {
        const sumC = cells.reduce((acc, cell) => ({
            c1: acc.c1.add(cell.C.c1),
            c2: acc.c2.add(cell.C.c2)
        }), {
            c1: this.secp.Point.ZERO,
            c2: this.secp.Point.ZERO
        });

        let sumR = 0n;
        for (const cell of cells) {
            sumR = (sumR + cell.witness.r) % this.secp.Point.CURVE().n;
        }

        let claimedType = null;
        let countM = 0, count100 = 0;

        for (const cell of cells) {
            if (cell.witness.type === 'M') countM++;
            if (cell.witness.type === '100') count100++;
        }

        if (countM === 1 && count100 === 0) claimedType = 'M';
        else if (count100 === 1 && countM === 0) claimedType = '100';
        else if (countM === 0 && count100 === 0) claimedType = '1';
        else throw new Error('Invalid sum');

        return this.proveCell({
            C: sumC,
            Cpubs,
            PK,
            witness: { type: claimedType, r: sumR },
            context: context + '-sum',
            branches
        });
    }

    async verifySum({ cells, Cpubs, PK, proof, context, branches = [ '1', '100', 'M'] }) {
        const sumC = cells.reduce((acc, cell) => ({
            c1: acc.c1.add(cell.C.c1),
            c2: acc.c2.add(cell.C.c2)
        }), {
            c1: this.secp.Point.ZERO,
            c2: this.secp.Point.ZERO
        });

        return this.verifyCell({
            C: sumC,
            Cpubs,
            PK,
            proof,
            context: context + '-sum',
            branches
        });
    }
}
