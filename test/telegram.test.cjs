const assert = require('node:assert/strict');
const test = require('node:test');
const {readFileSync, mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {createHmac} = require('node:crypto');
const vm = require('node:vm');
const {handleUpdate} = require('../telegram-bot');
const {createAvatarShop, telegramUser} = require('../avatar-shop');

test('the private bot menu opens the website in browser mode and reserves room entry for explicit invitations', async () => {
    const calls = [];
    const api = async (method, data) => { calls.push({method, data}); };
    const url = 'https://game.example.test/?source=bot&tg_action=play';
    const chat = {id: 42, type: 'private'};
    const from = {language_code: 'ru-RU'};
    await handleUpdate(api, url, {message: {chat, from, text: '/start'}});
    const [menu] = calls.splice(0);
    assert.equal(menu.method, 'sendMessage');
    assert.equal(menu.data.chat_id, 42);
    assert.equal(menu.data.text, 'Меню MafiaChess');
    const buttons = menu.data.reply_markup.inline_keyboard.flat();
    assert.deepEqual(buttons.map(button => button.text),
        ['Открыть MafiaChess', 'Правила игры', 'Использовать браузерную версию', 'VPN-сервис']);
    assert.deepEqual(menu.data.reply_markup.inline_keyboard[1].map(button => button.text), ['Правила игры']);
    assert.deepEqual(buttons.filter(button => button.web_app).map(button => new URL(button.web_app.url).searchParams.get('tg_action')),
        ['play', 'rules']);
    assert.equal(new URL(buttons[0].web_app.url).searchParams.get('source'), 'bot');
    assert.deepEqual(buttons[2], {
        text: 'Использовать браузерную версию', url: 'https://game.example.test/?source=bot'
    });
    assert.deepEqual(buttons.at(-1), {
        text: 'VPN-сервис', url: 'https://t.me/RaketaVPN_bot?start=9212370236'
    });
    await handleUpdate(api, url, {message: {chat, from: {language_code: 'en'}, text: '/browser@GameBot'}});
    assert.deepEqual(calls.pop().data.reply_markup.inline_keyboard, [[{
        text: 'Use browser version', url: 'https://game.example.test/?source=bot'
    }]]);
    const room = 'ab'.repeat(32);
    await handleUpdate(api, url, {message: {chat, from, text: '/start ' + room}});
    const link = calls.pop().data.reply_markup.inline_keyboard.flat();
    assert.equal(link.length, 1);
    assert.equal(new URL(link[0].web_app.url).searchParams.get('tg_action'), 'join_' + room);
    for (const action of ['themes', 'rules', 'profile']) {
        await handleUpdate(api, url, {message: {chat, from, text: '/' + action + '@GameBot'}});
        assert.equal(new URL(calls.pop().data.reply_markup.inline_keyboard[0][0].web_app.url).searchParams.get('tg_action'), action);
    }

    await handleUpdate(api, url, {callback_query: {id: 'test', data: 'help', from, message: {chat}}});
    assert.deepEqual(calls.splice(0).map(call => call.method), ['answerCallbackQuery', 'sendMessage']);
    await handleUpdate(api, url, {message: {chat, from, text: '/rooms'}});
    assert.equal(calls.length, 0);
    await handleUpdate(api, url, {message: {chat: {...chat, type: 'group'}, from, text: '/start'}});
    assert.equal(calls.length, 0);
});

test('Stars checkout verifies buyer and amount and records each confirmed avatar once across restarts', async () => {
    const temp = mkdtempSync(path.join(tmpdir(), 'mafia-avatar-test-'));
    const config = {TELEGRAM_BOT_TOKEN: '00001:test-token', AVATAR_SHOP_FILE: path.join(temp, 'shop.sqlite')};
    const calls = [];
    const api = async (method, data) => {
        calls.push({method, data});
        return 'https://t.me/$mock-test-invoice';
    };
    let shop = createAvatarShop(config, api);
    try {
        const user = {id: 123, language_code: 'ru'};
        const now = Math.floor(Date.now() / 1000);
        const data = 'auth_date=' + now + '\nuser=' + JSON.stringify(user);
        const secret = createHmac('sha256', 'WebAppData').update(config.TELEGRAM_BOT_TOKEN).digest();
        const hash = createHmac('sha256', secret).update(data).digest('hex');
        const initData = new URLSearchParams({user: JSON.stringify(user), auth_date: now, hash}).toString();
        assert.deepEqual(telegramUser(initData, config.TELEGRAM_BOT_TOKEN), user);
        assert.equal(telegramUser(initData + '&user=%7B%7D', config.TELEGRAM_BOT_TOKEN), null);
        assert.equal(telegramUser(initData, config.TELEGRAM_BOT_TOKEN, Date.now() + 86401000), null);
        assert.equal(telegramUser(initData, 'different-bot-token'), null);
        const unlinked = shop.telegramProfile(user);
        assert.match(unlinked.unlockKey, /^[a-f0-9]{64}$/);
        assert.equal(unlinked.player, null);
        const firstPlayer = '02' + '1'.repeat(64);
        const linked = {...unlinked, player: firstPlayer};
        assert.deepEqual(shop.telegramProfile(user, firstPlayer), linked);
        assert.deepEqual(shop.telegramProfile(user, '03' + '2'.repeat(64)), linked);
        assert.notEqual(shop.telegramProfile({id: 124}).unlockKey, unlinked.unlockKey);
        assert.equal(await shop.invoice(user, 'knight'), null);
        assert.equal(await shop.invoice(user, 'husky'), null);
        assert.equal(await shop.invoice(user, 'crystal_alien'), null);
        assert.equal(await shop.invoice(user, 'void_walker'), null);
        assert.equal(await shop.invoice(user, 'tiger'), null);
        {
            const {DatabaseSync} = require('node:sqlite');
            const legacy = new DatabaseSync(config.AVATAR_SHOP_FILE);
            const oldOrder = '84940116-16ce-4132-9044-8cb14af44ee1';
            try {
                legacy.prepare('INSERT INTO avatar_orders (id, user_id, avatar, amount, created_at) VALUES (?, ?, ?, ?, ?)')
                    .run(oldOrder, user.id, 'tiger', 25, Date.now());
                await handleUpdate(api, 'https://game.example.test', {pre_checkout_query: {
                    id: 'retired-order', from: user, currency: 'XTR', total_amount: 25, invoice_payload: 'avatar:' + oldOrder
                }}, {shop});
                assert.equal(calls.at(-1).data.ok, false);
                legacy.prepare('INSERT INTO avatar_receipts (charge_id, user_id, avatar, amount, fulfilled) VALUES (?, ?, ?, ?, ?)')
                    .run('old-tiger-purchase', user.id, 'tiger', 25, 1);
                assert.equal(shop.has(user.id, 'tiger'), false);
                assert.deepEqual(shop.owned(user.id), []);

                const voidOrder = '7dd4930a-393c-4a5f-b705-2fce83c7ad30';
                const now = Date.now();
                legacy.prepare(`INSERT INTO avatar_orders (id, user_id, avatar, amount, created_at, checkout_id, approved_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(voidOrder, user.id, 'void_walker', 25, now, 'void-query', now);
                const latePayment = {message: {from: user, successful_payment: {
                    invoice_payload: 'avatar:' + voidOrder, currency: 'XTR', total_amount: 25, telegram_payment_charge_id: 'void-charge'
                }}};
                await shop.handlePayment(latePayment);
                assert.deepEqual(calls.at(-1), {method: 'refundStarPayment', data: {user_id: user.id, telegram_payment_charge_id: 'void-charge'}});
                const callCount = calls.length;
                await shop.handlePayment(latePayment);
                assert.equal(calls.length, callCount);
                assert.deepEqual(shop.owned(user.id), []);
                for (const [id, avatar] of [
                    ['85521cc6-8a3c-4012-9ec7-ad631da04eba', 'husky'],
                    ['6c3e88b5-e916-4c0f-b128-3703733a238f', 'phoenix_knight']
                ]) {
                    legacy.prepare('INSERT INTO avatar_orders (id, user_id, avatar, amount, created_at) VALUES (?, ?, ?, ?, ?)')
                        .run(id, user.id, avatar, 25, now);
                    await shop.handlePayment({pre_checkout_query: {
                        id: 'old-checkout-' + avatar, from: user, currency: 'XTR', total_amount: 25, invoice_payload: 'avatar:' + id
                    }});
                    assert.equal(calls.at(-1).data.ok, false);
                }

                const approvedMonkeyOrder = '923e4ca3-13ea-4714-a8f7-e176b5818f80';
                legacy.prepare(`INSERT INTO avatar_orders (id, user_id, avatar, amount, created_at, checkout_id, approved_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(approvedMonkeyOrder, 43, 'phoenix_knight', 25, now, 'approved-monkey', now);
                await shop.handlePayment({message: {from: {id: 43}, successful_payment: {
                    invoice_payload: 'avatar:' + approvedMonkeyOrder, currency: 'XTR', total_amount: 25,
                    telegram_payment_charge_id: 'approved-monkey-charge'
                }}});
                assert.equal(shop.has(43, 'phoenix_knight'), true);

                legacy.prepare('INSERT INTO avatar_receipts (charge_id, user_id, avatar, amount, fulfilled) VALUES (?, ?, ?, ?, ?)')
                    .run('existing-void-walker', 42, 'void_walker', 25, 1);
                assert.equal(shop.has(42, 'little_devil'), false);
                for (const [id, titleRu, titleEn] of [
                    ['panther', 'Чёрная кошка', 'Black Cat'], ['robot', 'Робот', 'Robot'],
                    ['little_devil', 'Маленький демон', 'Little Demon'], ['phoenix_knight', 'Мартышка', 'Monkey']
                ]) {
                    await shop.invoice(user, id);
                    assert.equal(calls.at(-1).data.title, titleRu);
                    await shop.invoice({...user, language_code: 'en'}, id);
                    assert.equal(calls.at(-1).data.title, titleEn);
                    legacy.prepare('INSERT INTO avatar_receipts (charge_id, user_id, avatar, amount, fulfilled) VALUES (?, ?, ?, ?, ?)')
                        .run('existing-' + id, 42, id, 25, 1);
                    assert.equal(shop.has(42, id), true);
                    assert.equal(await shop.invoice({id: 42}, id), null);
                }
            } finally {
                legacy.close();
            }
        }
        assert.equal(await shop.invoice(user, 'panther'), 'https://t.me/$mock-test-invoice');
        const invoice = calls.at(-1);
        assert.equal(invoice.data.currency, 'XTR');
        assert.equal(invoice.data.prices[0].amount, 50);
        assert.deepEqual(shop.owned(user.id), []);
        const base = {invoice_payload: invoice.data.payload, currency: 'XTR', total_amount: 50};
        const preCheckout = (from, payment = base, id = 'query-one') =>
            handleUpdate(api, 'https://game.example.test', {pre_checkout_query: {...payment, from, id}}, {shop});
        await preCheckout({id: 124});
        assert.equal(calls.at(-1).data.ok, false);
        await preCheckout(user, {...base, total_amount: 1});
        assert.equal(calls.at(-1).data.ok, false);
        await preCheckout(user);
        assert.equal(calls.at(-1).data.ok, true);
        await shop.invoice(user, 'panther');
        await preCheckout(user, {...base, invoice_payload: calls.at(-1).data.payload}, 'query-two');
        assert.equal(calls.at(-1).data.ok, false);
        assert.deepEqual(shop.owned(user.id), []);
        const charge = {...base, telegram_payment_charge_id: 'charge-1'};
        const successful = payment => handleUpdate(api, 'https://game.example.test', {
            message: {from: user, successful_payment: payment}
        }, {shop});
        await successful(charge);
        shop.close();
        shop = createAvatarShop(config, api);
        assert.deepEqual(shop.telegramProfile(user), linked);
        await successful(charge);
        assert.deepEqual(shop.owned(user.id), ['panther']);
        assert.deepEqual(shop.owned(124), []);
        assert.equal(await shop.invoice(user, 'panther'), null);
        await successful({...charge, telegram_payment_charge_id: 'charge-2'});
        assert.equal(calls.at(-1).method, 'refundStarPayment');
        assert.equal(calls.at(-1).data.telegram_payment_charge_id, 'charge-2');
        await shop.handlePayment({message: {refunded_payment: charge}});
        assert.deepEqual(shop.owned(user.id), []);
        await shop.invoice(user, 'panther');
        await preCheckout(user, {...base, invoice_payload: calls.at(-1).data.payload}, 'query-after-refund');
        assert.equal(calls.at(-1).data.ok, true);
        for (const [avatar, amount] of Object.entries({
            little_devil: 25, robot: 25, phoenix_knight: 50, penguin: 75, shiba_inu: 75, pepe: 100, clown: 100
        })) {
            await shop.invoice(user, avatar);
            const invoice = calls.at(-1).data;
            assert.equal(invoice.prices[0].amount, amount);
            const newPayment = {...base, invoice_payload: invoice.payload, total_amount: amount};
            await preCheckout(user, {...newPayment, total_amount: amount + 1}, 'wrong-amount-' + avatar);
            assert.equal(calls.at(-1).data.ok, false);
            await preCheckout(user, newPayment, 'buy-' + avatar);
            assert.equal(calls.at(-1).data.ok, true);
            await successful({...newPayment, telegram_payment_charge_id: 'charge-' + avatar});
            assert.ok(shop.has(user.id, avatar));
        }
    } finally {
        shop.close();
        rmSync(temp, {recursive: true, force: true});
    }
});

test('room links support a named Mini App, a bot start payload, and the public web lobby', async () => {
    const room = 'fa'.repeat(32);
    const location = new URL('https://game.example.test/?source=old#tgWebAppData=private');
    const config = {};
    let shared;
    const context = {URL, URLSearchParams, location, t: text => text, window: {mafiaChessConfig: config},
        navigator: {share: async data => { shared = new URL(data.url); }}};
    const mini = vm.runInNewContext(readFileSync(require.resolve('../public/telegram-mini-app.js'), 'utf8') + '\ntelegramMiniApp', context);
    await mini.shareInvite(room);
    assert.equal(shared.href, location.origin + '/?room=' + room);
    config.telegramBotUsername = 'MafiaChessBot';
    await mini.shareInvite(room);
    assert.equal(shared.href, 'https://t.me/MafiaChessBot?start=' + room);
    config.telegramMiniAppLink = 'https://t.me/MafiaChessBot/game';
    await mini.shareInvite(room);
    assert.equal(shared.href, config.telegramMiniAppLink + '?startapp=join_' + room);
    shared = null;
    await mini.shareInvite('invalid');
    assert.equal(shared, null);
});
