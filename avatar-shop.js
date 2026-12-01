const {createHmac, randomBytes, randomUUID, timingSafeEqual} = require('node:crypto');
const {mkdirSync} = require('node:fs');
const path = require('node:path');
const characterSprites = require('./public/avatars');
const {createTelegramApi} = require('./telegram-api');

const validId = id => Number.isSafeInteger(id) && id > 0;
const orderKey = payload => /^avatar:([a-f0-9-]{36})$/.exec(payload || '')?.[1];
const orderLifetime = 30 * 60 * 1000;
const premiumAvatars = Object.freeze({
    panther: {nameRu: 'Чёрная кошка', stars: 50},
    robot: {nameRu: 'Робот', stars: 25},
    penguin: {nameRu: 'Пингвин', stars: 75},
    shiba_inu: {nameRu: 'Сиба-ину', stars: 75},
    phoenix_knight: {nameRu: 'Мартышка', stars: 50},
    little_devil: {nameRu: 'Маленький демон', stars: 25},
    pepe: {nameRu: 'Лягушонок Pepe', stars: 100},
    clown: {nameRu: 'Клоун', stars: 100}
});

function telegramUser(initData, token, now = Date.now()) {
    if (!token || typeof initData !== 'string' || initData.length > 8192) return null;
    const fields = new URLSearchParams(initData);
    if (new Set(fields.keys()).size !== [...fields].length) return null;
    const hash = fields.get('hash');
    const signedAt = Number(fields.get('auth_date')) * 1000;
    if (!/^[a-f0-9]{64}$/.test(hash || '') || !Number.isSafeInteger(signedAt) ||
        signedAt > now + 30000 || now - signedAt > 86400000) return null;
    fields.delete('hash');
    fields.sort();
    const key = createHmac('sha256', 'WebAppData').update(token).digest();
    const expected = createHmac('sha256', key).update([...fields].map(([k, v]) => `${k}=${v}`).join('\n')).digest();
    if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;
    try {
        const user = JSON.parse(fields.get('user'));
        return validId(user?.id) ? user : null;
    } catch {
        return null;
    }
}

function createAvatarShop(env, api = createTelegramApi(env.TELEGRAM_BOT_TOKEN)) {
    const token = env.TELEGRAM_BOT_TOKEN;
    if (!token) return null;
    let DatabaseSync;
    try { ({DatabaseSync} = require('node:sqlite')); }
    catch (error) {
        if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
        console.warn('Telegram Stars requires a Node.js version with node:sqlite.');
        return null;
    }
    const file = env.AVATAR_SHOP_FILE === ':memory:' ? ':memory:' :
        path.resolve(env.AVATAR_SHOP_FILE || path.join(__dirname, 'data', 'avatar-shop.sqlite'));
    if (file !== ':memory:') {
        const relative = path.relative(path.join(__dirname, 'public'), file);
        if (!path.isAbsolute(relative) && (relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep)))) {
            throw new Error('AVATAR_SHOP_FILE must be outside the public directory.');
        }
        mkdirSync(path.dirname(file), {recursive: true});
    }
    const db = new DatabaseSync(file);
    db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS avatar_orders (
            id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, avatar TEXT NOT NULL, amount INTEGER NOT NULL,
            created_at INTEGER NOT NULL, checkout_id TEXT, approved_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS avatar_orders_user ON avatar_orders(user_id, avatar, approved_at);
        CREATE TABLE IF NOT EXISTS avatar_receipts (
            charge_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, avatar TEXT NOT NULL, amount INTEGER NOT NULL,
            fulfilled INTEGER NOT NULL, refunded INTEGER NOT NULL DEFAULT 0
        );
        CREATE UNIQUE INDEX IF NOT EXISTS avatar_active_purchase ON avatar_receipts(user_id, avatar)
            WHERE fulfilled = 1 AND refunded = 0;
        CREATE TABLE IF NOT EXISTS telegram_profiles (
            user_id INTEGER PRIMARY KEY, unlock_key TEXT NOT NULL, player_id TEXT
        );
    `);
    const orderById = db.prepare('SELECT * FROM avatar_orders WHERE id = ?');
    const active = db.prepare('SELECT charge_id FROM avatar_receipts WHERE user_id = ? AND avatar = ? AND fulfilled = 1 AND refunded = 0');
    const receiptById = db.prepare('SELECT * FROM avatar_receipts WHERE charge_id = ?');
    const owned = db.prepare('SELECT avatar FROM avatar_receipts WHERE user_id = ? AND fulfilled = 1 AND refunded = 0');
    const refund = db.prepare('UPDATE avatar_receipts SET refunded = 1 WHERE charge_id = ?');
    const busy = db.prepare('SELECT 1 FROM avatar_orders WHERE user_id = ? AND avatar = ? AND approved_at >= ? AND id <> ?');
    const approve = db.prepare('UPDATE avatar_orders SET checkout_id = ?, approved_at = ? WHERE id = ?');
    const release = db.prepare('UPDATE avatar_orders SET approved_at = NULL WHERE id = ?');
    const saveReceipt = db.prepare('INSERT INTO avatar_receipts (charge_id, user_id, avatar, amount, fulfilled) VALUES (?, ?, ?, ?, ?)');
    const profileById = db.prepare('SELECT unlock_key, player_id FROM telegram_profiles WHERE user_id = ?');
    const bindProfile = db.prepare(`
        INSERT INTO telegram_profiles (user_id, unlock_key, player_id) VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET player_id = excluded.player_id
        WHERE telegram_profiles.player_id IS NULL AND excluded.player_id IS NOT NULL
    `);
    const transact = operation => {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = operation();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    };
    const matches = (order, id, payment) => order && order.user_id === id &&
        payment.currency === 'XTR' && payment.total_amount === order.amount;
    return {
        identify: initData => telegramUser(initData, token),
        telegramProfile(user, player = null) {
            bindProfile.run(user.id, randomBytes(32).toString('hex'), player);
            const row = profileById.get(user.id);
            return {userId: user.id, unlockKey: row.unlock_key, player: row.player_id};
        },
        owned: id => validId(id) ? owned.all(id).map(item => item.avatar).filter(avatar => Object.hasOwn(premiumAvatars, avatar)) : [],
        has: (id, avatar) => validId(id) && Object.hasOwn(premiumAvatars, avatar) && Boolean(active.get(id, avatar)),
        async invoice(user, avatar) {
            if (!Object.hasOwn(premiumAvatars, avatar) || active.get(user.id, avatar)) return null;
            db.prepare('DELETE FROM avatar_orders WHERE checkout_id IS NULL AND created_at < ?').run(Date.now() - orderLifetime);
            const id = randomUUID();
            const russian = /^ru(?:[-_]|$)/i.test(user.language_code || '');
            const {nameRu, stars: amount} = premiumAvatars[avatar];
            const title = russian ? nameRu : characterSprites.characters[avatar][0];
            db.prepare('INSERT INTO avatar_orders (id, user_id, avatar, amount, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(id, user.id, avatar, amount, Date.now());
            return api('createInvoiceLink', {title, description: russian ? 'Персонаж MafiaChess для вашего аккаунта Telegram.' :
                'A MafiaChess avatar for your Telegram account.', payload: 'avatar:' + id, currency: 'XTR',
                provider_token: '', prices: [{label: title, amount}]});
        },
        async handlePayment(update) {
            const query = update.pre_checkout_query;
            const message = update.message;
            if (query) {
                const id = orderKey(query.invoice_payload);
                const ok = Boolean(id && transact(() => {
                    const order = orderById.get(id);
                    const now = Date.now();
                    if (!matches(order, query.from?.id, query) || !Object.hasOwn(premiumAvatars, order.avatar) ||
                        active.get(order.user_id, order.avatar)) return false;
                    if (order.checkout_id === query.id) return true;
                    if (order.checkout_id || order.amount !== premiumAvatars[order.avatar].stars ||
                        now - order.created_at > orderLifetime ||
                        busy.get(order.user_id, order.avatar, now - orderLifetime, id)) return false;
                    approve.run(query.id, now, id);
                    return true;
                }));
                const error_message = /^ru(?:[-_]|$)/i.test(query.from?.language_code || '')
                    ? 'Этот счёт недоступен. Откройте актуальный счёт в игре.'
                    : 'This invoice is unavailable. Open a new invoice in the game.';
                await api('answerPreCheckoutQuery', {pre_checkout_query_id: query.id, ok, ...(ok ? {} : {error_message})});
                return true;
            }
            if (message?.refunded_payment) {
                refund.run(message.refunded_payment.telegram_payment_charge_id);
                return true;
            }
            const payment = message?.successful_payment;
            if (!payment) return false;
            const id = orderKey(payment.invoice_payload);
            const buyer = message.from?.id;
            const charge = payment.telegram_payment_charge_id;
            if (!id || !validId(buyer) || typeof charge !== 'string' || !charge) return true;
            const shouldRefund = transact(() => {
                const stored = receiptById.get(charge);
                if (stored) return !stored.fulfilled && !stored.refunded;
                const order = orderById.get(id);
                if (!matches(order, buyer, payment) || !order.checkout_id) return false;
                const unavailable = !Object.hasOwn(premiumAvatars, order.avatar) || Boolean(active.get(buyer, order.avatar));
                saveReceipt.run(charge, buyer, order.avatar, order.amount, unavailable ? 0 : 1);
                release.run(id);
                return unavailable;
            });
            if (shouldRefund) {
                try { await api('refundStarPayment', {user_id: buyer, telegram_payment_charge_id: charge}); }
                catch (error) { if (!error.alreadyRefunded) throw error; }
                refund.run(charge);
            }
            return true;
        },
        close: () => db.close()
    };
}

module.exports = {createAvatarShop, telegramUser, premiumAvatars};
