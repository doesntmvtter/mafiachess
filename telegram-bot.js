const {setTimeout: sleep} = require('node:timers/promises');
const {createTelegramApi} = require('./telegram-api');
const {createAvatarShop} = require('./avatar-shop');
const {httpsLink, vpnReferralLink} = require('./public-config');

const menu = [['play'], ['rules'], ['browser']];
const menuActions = menu.flat();
const actions = [...menuActions, 'create', 'find', 'profile', 'themes'];
const messages = {
    en: {
        start: 'MafiaChess menu',
        play: 'Open MafiaChess',
        browser: 'Use browser version',
        themes: 'Themes',
        rules: 'Game rules',
        join: 'Join the room',
        create: 'Create room',
        find: 'Find room',
        profile: 'Profile and settings',
        vpn: 'VPN service',
        terms: 'Avatar purchase terms',
        paysupport: 'Payment support',
        purchaseTerms: 'An avatar is a one-time purchase in Telegram Stars. Access is linked to your Telegram account. Use /paysupport for payment issues or refund requests.',
        paymentSupport: 'Open the Mini App and send a bug report describing the payment issue and the avatar name. Keep the Telegram receipt for the request.',
        help: 'Help',
        info: 'Open MafiaChess to create a player or sign in. Share a room invitation from the lobby. In the Mini App, your encrypted player backup updates automatically. On a new device, choose Restore from Telegram and enter your game password.'
    },
    ru: {
        start: 'Меню MafiaChess',
        play: 'Открыть MafiaChess',
        browser: 'Использовать браузерную версию',
        themes: 'Темы',
        rules: 'Правила игры',
        join: 'Войти в комнату',
        create: 'Создать комнату',
        find: 'Найти комнату',
        profile: 'Профиль и настройки',
        vpn: 'VPN-сервис',
        terms: 'Условия покупки персонажей',
        paysupport: 'Помощь с оплатой',
        purchaseTerms: 'Персонаж покупается один раз за Telegram Stars. Доступ привязан к вашему аккаунту Telegram. При проблемах с оплатой или для запроса возврата используйте /paysupport.',
        paymentSupport: 'Откройте мини-приложение и отправьте отчёт с описанием проблемы и названием персонажа. Сохраните квитанцию Telegram для обращения.',
        help: 'Помощь',
        info: 'Откройте MafiaChess и войдите или создайте игрока. Приглашение можно отправить из лобби. В Mini App зашифрованная копия игрока обновляется автоматически. На новом устройстве выберите «Восстановить из Telegram» и введите игровой пароль.'
    }
};

async function handleUpdate(api, appUrl, update, {vpnUrl = vpnReferralLink({}), shop, supportUrl} = {}) {
    if (shop && await shop.handlePayment(update)) return;
    const callback = update.callback_query;
    const message = callback?.message || update.message;
    if (message?.chat?.type !== 'private') return;
    const user = callback?.from || message.from;
    const text = /^ru(?:[-_]|$)/i.test(user?.language_code || '') ? messages.ru : messages.en;
    const command = callback?.data === 'help' ? 'help' : /^\/([a-z]+)(?:@\w+)?(?:\s|$)/i.exec(message.text || '')?.[1].toLowerCase();
    if (callback?.data === 'help') await api('answerCallbackQuery', {callback_query_id: callback.id});
    if (shop && ['terms', 'paysupport'].includes(command)) {
        const reply = {chat_id: message.chat.id, text: command === 'terms' ? text.purchaseTerms : text.paymentSupport};
        if (command === 'paysupport' && supportUrl) {
            reply.reply_markup = {inline_keyboard: [[{text: text.paysupport, url: supportUrl}]]};
        }
        await api('sendMessage', reply);
        return;
    }
    if (command === 'vpn' && vpnUrl) {
        await api('sendMessage', {chat_id: message.chat.id, text: text.vpn,
            reply_markup: {inline_keyboard: [[{text: text.vpn, url: vpnUrl}]]}});
        return;
    }
    if (!['start', 'help', ...actions].includes(command)) return;
    const roomId = command === 'start' && /^\/start(?:@\w+)?\s+([0-9a-f]{64})\s*$/.exec(message.text)?.[1];
    const rows = roomId ? [['join']] : actions.includes(command) ? [[command]] : menu;
    const keyboard = rows.map(row => row.map(action => {
        const url = new URL(appUrl);
        if (action === 'browser') {
            for (const parameter of ['tg_action', 'tgWebAppData', 'tgWebAppStartParam', 'room']) url.searchParams.delete(parameter);
            url.hash = '';
            return {text: text.browser, url: url.href};
        }
        url.searchParams.set('tg_action', action === 'join' ? 'join_' + roomId : action);
        return {text: text[action], web_app: {url: url.href}};
    }));
    if (command === 'start' && !roomId && vpnUrl) keyboard.push([{text: text.vpn, url: vpnUrl}]);
    await api('sendMessage', {
        chat_id: message.chat.id,
        text: roomId ? text.join : command === 'help' ? text.info : text[command],
        reply_markup: {inline_keyboard: keyboard}
    });
}

async function startBot(env) {
    const token = env.TELEGRAM_BOT_TOKEN;
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token || '')) throw new Error('Set TELEGRAM_BOT_TOKEN to the token from BotFather.');
    let appUrl;
    try { appUrl = new URL(env.TELEGRAM_APP_URL); } catch {}
    if (appUrl?.protocol !== 'https:' || appUrl.username || appUrl.password || appUrl.hash) {
        throw new Error('Set TELEGRAM_APP_URL to the public HTTPS address of MafiaChess.');
    }
    const api = createTelegramApi(token);
    const vpnUrl = vpnReferralLink(env);
    const supportUrl = httpsLink(env.TELEGRAM_PAYMENT_SUPPORT_URL);
    const shop = createAvatarShop(env, api);
    const options = {vpnUrl, shop, supportUrl};

    if ((await api('getWebhookInfo')).url) throw new Error('This bot uses an active webhook. Disable it before running long polling.');
    const scope = {type: 'all_private_chats'};
    for (const [language, labels] of Object.entries(messages)) {
        const commands = ['start', ...menuActions, ...(vpnUrl ? ['vpn'] : []), ...(shop ? ['terms', 'paysupport'] : [])]
            .map(command => ({command, description: labels[command]}));
        await api('setMyCommands', {commands, scope, language_code: language === 'en' ? '' : language});
    }
    const menuUrl = new URL(appUrl);
    menuUrl.searchParams.set('tg_action', 'play');
    await api('setChatMenuButton', {menu_button: {type: 'web_app', text: 'MafiaChess', web_app: {url: menuUrl.href}}});
    console.log('MafiaChess Telegram bot is running.');

    let offset = 0;
    for (;;) {
        try {
            const updates = await api('getUpdates', {offset, timeout: 30, allowed_updates: ['message', 'callback_query', 'pre_checkout_query']});
            for (const update of updates) {
                try {
                    await handleUpdate(api, appUrl, update, options);
                } catch (error) {
                    if (![400, 403].includes(error.status)) throw error;
                    console.warn(error.message);
                }
                offset = update.update_id + 1;
            }
        } catch (error) {
            if ([401, 409].includes(error.status)) throw error;
            console.warn(error.message);
            await sleep(Math.max(2, error.retryAfter || 0) * 1000);
        }
    }
}

module.exports = {handleUpdate};
if (require.main === module) {
    startBot(process.env).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
