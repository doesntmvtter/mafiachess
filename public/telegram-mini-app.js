const telegramMiniApp = {
    active: false,
    launch: null,

    async initialize() {
        const query = new URLSearchParams(location.search);
        const fragment = new URLSearchParams(location.hash.slice(1));
        let wasOpenedInTelegram = false;
        try { wasOpenedInTelegram = sessionStorage.getItem('mafiaChess.telegram') === '1'; } catch {}
        const launched = wasOpenedInTelegram || query.has('tg_action') || query.has('tgWebAppData') || query.has('tgWebAppStartParam') ||
            fragment.has('tgWebAppData') || fragment.has('tgWebAppVersion');
        if (!window.Telegram?.WebApp && launched) {
            await new Promise(resolve => {
                const script = document.createElement('script');
                script.src = 'https://telegram.org/js/telegram-web-app.js?65';
                const finish = () => { clearTimeout(timeout); resolve(); };
                const timeout = setTimeout(finish, 5000);
                script.onload = script.onerror = finish;
                document.head.appendChild(script);
            });
        }
        const app = window.Telegram?.WebApp;
        const roomId = query.get('room');
        const intent = app?.initDataUnsafe?.start_param || fragment.get('tgWebAppStartParam') ||
            query.get('tgWebAppStartParam') || query.get('tg_action') || (roomId && 'join_' + roomId);
        if (['create', 'find', 'rooms', 'profile', 'themes', 'rules'].includes(intent) || /^join_[0-9a-f]{64}$/.test(intent || '')) {
            const data = app?.initDataUnsafe;
            const key = app?.initData && [data?.user?.id, data?.query_id || data?.auth_date, intent].join(':');
            this.launch = {intent, key};
            try { if (key && sessionStorage.getItem('mafiaChess.telegramLaunch') === key) this.launch = null; } catch {}
        }
        if (!app?.initData) return;
        this.active = true;
        app.onEvent?.('activated', () => bugReports.lifecycle('Telegram active'));
        app.onEvent?.('deactivated', () => bugReports.lifecycle('Telegram inactive'));
        const user = app.initDataUnsafe?.user;
        this.userId = Number.isSafeInteger(user?.id) && user.id > 0 ? user.id : null;
        this.cloud = app.CloudStorage && app.isVersionAtLeast?.('6.9') ? app.CloudStorage : null;
        document.documentElement.dataset.telegram = '';
        try { sessionStorage.setItem('mafiaChess.telegram', '1'); } catch {}
        app.expand?.();

        const name = document.getElementById('nameInput');
        const avatar = document.getElementById('avatarDisplay');
        const profileName = [user?.first_name, user?.last_name].filter(value => typeof value === 'string')
            .join(' ').trim().replace(/\s+/g, ' ').slice(0, 32);
        name.maxLength = 32;
        const slot = 'mafiaChess.telegramProfile.' + (this.userId || 'device');
        name.value = profileName || name.value;
        try {
            const saved = JSON.parse(localStorage.getItem(slot));
            if (saved?.name) name.value = saved.name.slice(0, 32);
            if (saved?.avatar) characterSprites.setProfile(saved.avatar);
        } catch {}
        for (const field of [name, avatar]) field.addEventListener('change', () => {
            try { localStorage.setItem(slot, JSON.stringify({name: name.value, avatar: characterSprites.profile()})); } catch {}
            this.backup();
        });
        if (this.cloud) window.addEventListener('online', () => this.backup());

    },

    syncFrameTheme(theme) {
        if (!this.active) return;
        const app = window.Telegram.WebApp;
        const terminal = theme === 'terminal';
        if (app.isVersionAtLeast?.('6.1')) {
            app.setBackgroundColor?.(terminal ? '#000000' : 'bg_color');
            app.setHeaderColor?.(terminal && app.isVersionAtLeast('6.9') ? '#000000' : 'bg_color');
        }
        if (app.isVersionAtLeast?.('7.10')) {
            app.setBottomBarColor?.(terminal ? '#000000' : 'bottom_bar_bg_color');
        }
    },

    async openLaunch() {
        if (!this.launch) return;
        const {intent, key} = this.launch;
        this.launch = null;
        if (intent === 'create') await ui_functional.showScreen('roomLobby', 'createRoom');
        else if (intent === 'rooms') await ui_functional.openModal('roomsListModal');
        else if (intent === 'find') await ui_functional.openModal('findRoomModal');
        else if (intent === 'themes') document.getElementById('theme_picker').showModal();
        else if (intent === 'rules') await ui_functional.openModal('game_rules');
        else if (intent === 'profile') document.getElementById('nameInput').focus({preventScroll: true});
        else {
            const roomId = intent.slice(5);
            const room = await menu_functional.menuFunctions('connect_room', {room_id: roomId, password: ''});
            if (room) await ui_functional.showScreen('roomLobby', room);
            else await ui_functional.openModal('findRoomModal', {roomId});
        }
        if (key) {
            try { sessionStorage.setItem('mafiaChess.telegramLaunch', key); } catch {}
        }
        const url = new URL(location.href);
        for (const parameter of ['room', 'tg_action', 'tgWebAppStartParam']) url.searchParams.delete(parameter);
        if (url.href !== location.href) history.replaceState(history.state, '', url);
    },

    setRoomOpen(open) {
        if (!this.active) return;
        const app = window.Telegram.WebApp;
        if (app.isVersionAtLeast && !app.isVersionAtLeast('6.2')) return;
        if (open) app.enableClosingConfirmation?.();
        else app.disableClosingConfirmation?.();
    },

    close() {
        if (this.active) window.Telegram.WebApp.close?.();
    },

    async avatarShop(action, body = {}) {
        const response = await fetch('/api/avatar-shop/' + action, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({...body, initData: window.Telegram.WebApp.initData}),
            signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) throw new Error('Avatar shop unavailable');
        return response.json();
    },

    openAvatarInvoice(url) {
        return new Promise((resolve, reject) => {
            try { window.Telegram.WebApp.openInvoice(url, resolve); }
            catch (error) { reject(error); }
        });
    },

    async shareInvite(roomId) {
        if (!/^[0-9a-f]{64}$/.test(roomId || '')) return;
        const {telegramMiniAppLink, telegramBotUsername} = window.mafiaChessConfig || {};
        let url;
        if (telegramMiniAppLink) {
            url = new URL(telegramMiniAppLink);
            url.searchParams.set('startapp', 'join_' + roomId);
        } else if (telegramBotUsername) {
            url = new URL('https://t.me/' + telegramBotUsername);
            url.searchParams.set('start', roomId);
        } else {
            url = new URL(location.pathname, location.origin);
            url.searchParams.set('room', roomId);
        }
        const text = t('Join my MafiaChess room');
        try {
            const app = window.Telegram?.WebApp;
            if (this.active && app?.openTelegramLink && app.isVersionAtLeast?.('7.0')) {
                const share = new URL('https://t.me/share/url');
                share.search = new URLSearchParams({url: url.href, text});
                app.openTelegramLink(share.href);
            } else if (navigator.share) {
                await navigator.share({text, url: url.href});
            } else {
                await navigator.clipboard.writeText(url.href);
                ui_functional.showToast('Room link copied', 'complete');
            }
        } catch (error) {
            if (error.name !== 'AbortError') window.prompt(t('Copy the room link'), url.href);
        }
    },

    cloudCall(method, ...args) {
        return new Promise((resolve, reject) => {
            const error = new Error('Telegram storage is unavailable. Try again.');
            const timer = setTimeout(() => reject(error), 10000);
            const done = (err, result) => {
                clearTimeout(timer);
                if (err || (method === 'setItem' && result !== true)) reject(error);
                else resolve(result);
            };
            try {
                this.cloud[method](...args, done);
            } catch { done(true); }
        });
    },

    async requestProfile(player) {
        const response = await fetch('/api/telegram-profile', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({initData: window.Telegram.WebApp.initData, player}),
            signal: AbortSignal.timeout(12000)
        });
        if (!response.ok) throw new Error('Telegram sign-in failed. Reopen the game from Telegram.');
        const account = await response.json();
        if (account.userId !== this.userId || !/^[a-f0-9]{64}$/.test(account.unlockKey) ||
            (account.player !== null && !/^0[23][a-f0-9]{64}$/.test(account.player))) {
            throw new Error('Telegram sign-in failed. Reopen the game from Telegram.');
        }
        return account;
    },

    async signIn(create = false) {
        const button = document.getElementById('telegram_continue');
        const status = document.getElementById('telegram_login_status');
        if (button.disabled) return;
        button.disabled = true;
        status.textContent = t('Signing in with Telegram…');
        try {
            this.account = await this.requestProfile();
            this.legacyDb = 'Game data Telegram ' + this.account.userId;
            if (this.account.player) return await this.openLinkedPlayer();
            if (!this.cloud) throw new Error('Telegram storage is unavailable. Try again.');
            main_crypto.dbName = this.legacyDb;
            main_crypto.stored_key = await main_crypto.checkStoredKey('private_key');
            if (main_crypto.stored_key) {
                return await ui_functional.openModal('linkTelegramModal');
            }
            const keys = await this.cloudCall('getKeys');
            const pending = keys.filter(key => /^player_v2_0[23][0-9a-f]{64}$/.test(key)).sort();
            for (const key of pending) {
                const profile = await this.readProfile(key, this.account.unlockKey).catch(() => null);
                if (!profile) continue;
                this.applyProfile(profile);
                return await this.linkPlayer(profile.secret);
            }
            const backups = keys.filter(key => /^player_v1_0[23][0-9a-f]{64}$/.test(key));
            if (backups.length) return await ui_functional.openModal('restoreTelegramModal', backups);
            if (pending.length) throw new Error('Could not restore this player.');
            const devicePlayer = document.getElementById('use_device_player');
            if (!create && await main_crypto.checkStoredKey('private_key', 'Game data')) {
                devicePlayer.hidden = false;
                return;
            }
            return await this.linkPlayer(main_crypto.generateKeys().privateKey);
        } catch (error) {
            status.textContent = errorText(error?.message, 'Telegram sign-in failed. Reopen the game from Telegram.');
        } finally {
            button.disabled = false;
            if (status.textContent === t('Signing in with Telegram…')) status.textContent = '';
        }
    },

    profileData(secret) {
        return {
            secret,
            name: document.getElementById('nameInput').value.slice(0, 32),
            avatar: characterSprites.profile(),
            theme: document.documentElement.dataset.theme,
            language: document.documentElement.lang,
            sound: document.getElementById('sound_button').getAttribute('aria-pressed') === 'true'
        };
    },

    async writeProfile(player, profile) {
        const box = await main_crypto.encryptText(JSON.stringify(profile), this.account.unlockKey);
        await this.cloudCall('setItem', 'player_v2_' + player, JSON.stringify(box));
    },

    async linkPlayer(secret, legacyPassword) {
        const player = main_crypto.bytesToHex(main_crypto.secp.getPublicKey(main_crypto.hexToBytes(secret), true));
        const profile = this.profileData(secret);
        // Save the encrypted profile before claiming its ID so concurrent launches agree on a recoverable player.
        await this.writeProfile(player, profile);
        if (legacyPassword) {
            const password = await main_crypto.encryptText(legacyPassword, this.account.unlockKey);
            if (!await main_crypto.saveKey('telegram_link', {player, password})) throw new Error('Could not save the private key.');
        }
        this.account = await this.requestProfile(player);
        return this.openLinkedPlayer(this.account.player === player ? profile : null);
    },

    async openLinkedPlayer(profile = null) {
        const {player, unlockKey} = this.account;
        const localLink = await main_crypto.checkStoredKey('telegram_link', this.legacyDb);
        if (localLink?.player === player) {
            main_crypto.dbName = this.legacyDb;
            main_crypto.stored_key = await main_crypto.checkStoredKey('private_key');
            const password = await main_crypto.decryptText(localLink.password, unlockKey);
            return menu_functional.Login(password, player);
        }

        main_crypto.dbName = this.legacyDb + ' Linked';
        main_crypto.stored_key = await main_crypto.checkStoredKey('private_key');
        if (!main_crypto.stored_key) {
            profile ??= await this.readProfile('player_v2_' + player, unlockKey);
            if (!await main_crypto.saveKey('private_key', profile.secret, unlockKey, true) &&
                !await main_crypto.checkStoredKey('private_key')) throw new Error('Could not save the private key.');
            main_crypto.stored_key = await main_crypto.checkStoredKey('private_key');
            this.applyProfile(profile);
        }
        return menu_functional.Login(unlockKey, player);
    },

    backup() {
        if (!this.cloud || !window.main_crypto?.privateKey || this.account?.player !== main_crypto.public_key) return;
        const player = main_crypto.public_key;
        const profile = this.profileData(main_crypto.bytesToHex(main_crypto.privateKey));
        // Preserve the order of local edits when CloudStorage responds slowly.
        this.backupQueue = (this.backupQueue || Promise.resolve()).then(async () => {
            await this.writeProfile(player, profile);
            this.backupFailed = false;
        }).catch(() => {
            if (!this.backupFailed) ui_functional.showToast('Could not update the Telegram backup.', 'fail');
            this.backupFailed = true;
        });
        return this.backupQueue;
    },

    async readProfile(storageKey, password) {
        const raw = await this.cloudCall('getItem', storageKey);
        if (!raw) throw new Error('No player backup in this Telegram account.');
        let profile;
        try { profile = JSON.parse(await main_crypto.decryptText(JSON.parse(raw), password)); }
        catch { throw new Error('Wrong password or damaged backup.'); }
        const key = main_crypto.hexToBytes(profile.secret);
        const theme = [...document.querySelectorAll('[data-theme-choice]')].find(button => button.dataset.themeChoice === profile.theme);
        if (main_crypto.bytesToHex(main_crypto.secp.getPublicKey(key, true)) !== storageKey.slice('player_v1_'.length) ||
            typeof profile.name !== 'string' || typeof profile.avatar !== 'string' || !theme ||
            !['en', 'ru'].includes(profile.language) || typeof profile.sound !== 'boolean') throw new Error('Could not restore this player.');
        return profile;
    },

    applyProfile(profile) {
        const theme = [...document.querySelectorAll('[data-theme-choice]')].find(button => button.dataset.themeChoice === profile.theme);
        const name = document.getElementById('nameInput');
        name.value = profile.name.slice(0, 32);
        characterSprites.setProfile(profile.avatar);
        name.dispatchEvent(new Event('change'));
        const lang = document.getElementById('menu_language');
        lang.value = profile.language;
        lang.dispatchEvent(new Event('change'));
        ui_functional.setAppearance(theme, profile.sound);
    },

    async restore(password, storageKey) {
        const profile = await this.readProfile(storageKey, password);
        this.applyProfile(profile);
        return this.linkPlayer(profile.secret);
    }
};
