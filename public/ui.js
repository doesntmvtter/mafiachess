class UIfunctional {
    constructor(){
        this.timer_interval = null;
    }

    setupAppearance() {
        const root = document.documentElement;
        document.getElementById('copy_player_id').addEventListener('click', event => {
            this.copyIdentifier(event.currentTarget, document.getElementById('playerIdInput').value);
        });
        document.getElementById('copy_profile_key').addEventListener('click', async event => {
            const button = event.currentTarget;
            const key = document.getElementById('profile_private_key');
            try {
                await navigator.clipboard.writeText(key.value);
                button.textContent = t('Copied');
            } catch {
                key.select();
            }
        });
        const vpn = document.getElementById('vpn_service');
        if (window.mafiaChessConfig?.vpnReferralUrl) {
            vpn.href = window.mafiaChessConfig.vpnReferralUrl;
            vpn.hidden = false;
            vpn.addEventListener('click', event => {
                const app = window.Telegram?.WebApp;
                if (!telegramMiniApp.active) return;
                const open = new URL(vpn.href).hostname === 't.me' ? app?.openTelegramLink : app?.openLink;
                if (typeof open === 'function') {
                    event.preventDefault();
                    open.call(app, vpn.href);
                }
            });
        }
        const viewport = window.visualViewport;
        viewport?.addEventListener('resize', () => {
            if (viewport.scale === 1) root.style.setProperty('--visible-height', `${viewport.height}px`);
        });
        const picker = document.getElementById('theme_picker');
        const themeButton = document.getElementById('theme_button');
        const soundButton = document.getElementById('sound_button');
        const choices = [...picker.querySelectorAll('[data-theme-choice]')];
        const clickSound = new Audio();
        clickSound.preload = 'auto';
        let themeChoice = choices.find(choice => choice.dataset.themeChoice === root.dataset.theme);
        let soundsEnabled = true;
        try {
            soundsEnabled = localStorage.getItem('mafiaChess.buttonSounds') !== 'off';
            const storedTheme = localStorage.getItem('mafiaChess.theme');
            const savedChoice = choices.find(choice =>
                choice.dataset.themeChoice === storedTheme || choice.dataset.previousTheme === storedTheme);
            if (savedChoice) {
                themeChoice = savedChoice;
                if (storedTheme !== savedChoice.dataset.themeChoice) localStorage.setItem('mafiaChess.theme', savedChoice.dataset.themeChoice);
            }
        } catch {
            // Preferences are still available for the current page.
        }

        const applyTheme = choice => {
            themeChoice = choice;
            root.dataset.theme = choice.dataset.themeChoice;
            telegramMiniApp.syncFrameTheme(choice.dataset.themeChoice);
            themeButton.lastElementChild.textContent = choice.textContent;
            clickSound.src = `sounds/${choice.dataset.clickSound}`;
            for (const option of choices) option.setAttribute('aria-pressed', option === choice);
        };
        const showSoundState = () => {
            const label = soundButton.lastElementChild;
            label.dataset.i18n = soundsEnabled ? 'On' : 'Off';
            label.textContent = t(label.dataset.i18n);
            soundButton.setAttribute('aria-pressed', soundsEnabled);
        };
        const playClick = () => {
            if (!soundsEnabled) return;
            clickSound.currentTime = 0;
            clickSound.play().catch(() => {});
        };
        this.setAppearance = (choice, sound) => {
            soundsEnabled = sound;
            if (choice !== themeChoice) applyTheme(choice);
            showSoundState();
            try {
                localStorage.setItem('mafiaChess.theme', root.dataset.theme);
                localStorage.setItem('mafiaChess.buttonSounds', sound ? 'on' : 'off');
            } catch {}
        };
        applyTheme(themeChoice);
        showSoundState();

        themeButton.addEventListener('click', () => picker.showModal());
        for (const choice of choices) {
            choice.addEventListener('click', () => {
                this.setAppearance(choice, soundsEnabled);
                telegramMiniApp.backup();
                playClick();
                picker.close();
            });
        }
        soundButton.addEventListener('click', () => {
            this.setAppearance(themeChoice, !soundsEnabled);
            telegramMiniApp.backup();
            if (soundsEnabled) playClick();
            else clickSound.pause();
        });
        document.addEventListener('click', event => {
            const button = event.target.closest?.('button:not(:disabled)');
            if (!button || button === soundButton || button.hasAttribute('data-theme-choice') ||
                (button.matches('.cell') && !button.hasAttribute('aria-pressed'))) return;
            playClick();
        }, {capture: true});
    }

    setupRoomInvitations() {
        const dialog = document.getElementById('invite_player');
        const form = dialog.querySelector('form');
        const status = document.getElementById('invite_send_status');
        const send = form.querySelector('[type="submit"]');
        form.addEventListener('submit', async event => {
            event.preventDefault();
            const player_id = document.getElementById('invite_player_id').value.trim().toLowerCase();
            if (!/^0[23][0-9a-f]{64}$/.test(player_id)) {
                status.textContent = t('Enter a valid player ID.');
                return;
            }
            const room_id = menu_functional.room_settings?.room_id;
            status.textContent = '';
            send.disabled = true;
            try {
                const result = await main_signaling.socketEmit('send_room_invite', {room_id, player_id}, false, 5000);
                if (result?.success) {
                    status.textContent = t('Invitation sent.');
                    form.reset();
                } else {
                    status.textContent = result ? errorText(result.error, 'Could not send the invitation.') : t('Signaling server unavailable');
                }
            } catch {
                if (!main_signaling.socket?.connected) {
                    status.textContent = t('Signaling server unavailable');
                } else {
                    status.textContent = t(window.mafiaChessConfig?.roomInvitesEnabled
                        ? 'The server did not confirm the invitation. Try again.'
                        : 'The server did not respond. Restart it with the version that supports player ID invitations.');
                }
            } finally {
                send.disabled = false;
            }
        });
        document.getElementById('share_room_link').addEventListener('click', () => {
            dialog.close();
            telegramMiniApp.shareInvite(menu_functional.room_settings?.room_id);
        });
    }

    showRoomInvitation({invite_id, expires_in_ms, room}) {
        if (!main_crypto.privateKey || menu_functional.sessionReplaced || menu_functional.room_settings?.room_id === room.room_id) return;
        const dialog = document.getElementById('room_invitation');
        const status = document.getElementById('invite_join_status');
        const decline = document.getElementById('invite_decline');
        const accept = document.getElementById('invite_accept');
        document.getElementById('invite_room_host').textContent = room.host_name || '—';
        document.getElementById('invite_room_players').textContent = `${room.players}/${room.max_players}`;
        document.getElementById('invite_room_id').textContent = room.room_id;
        document.getElementById('invite_room_language').textContent = room.language || '—';
        document.getElementById('invite_room_information').textContent = room.information || '—';
        document.getElementById('invite_room_access').hidden = !room.password_required;
        const inMatch = () => Boolean(game_logic.matchRun || (menu_functional.room_settings && !menu_functional.is_lobby));
        status.textContent = inMatch() ? t('Leave your current match before joining.')
            : menu_functional.is_lobby ? t('Accepting leaves your current lobby.') : '';

        clearTimeout(this.invitationExpiry);
        this.invitationExpiry = setTimeout(() => {
            dialog.close();
            this.showToast('Invitation is no longer available.', 'info');
        }, expires_in_ms);
        dialog.onclose = () => {
            if (!dialog.open) clearTimeout(this.invitationExpiry);
        };
        dialog.oncancel = event => {
            event.preventDefault();
            decline.click();
        };
        decline.onclick = () => {
            dialog.close();
            main_signaling.socketEmit('decline_room_invite', {invite_id}).catch(console.error);
        };
        accept.onclick = async () => {
            if (inMatch() || menu_functional.menuResponse) {
                status.textContent = t(inMatch() ? 'Leave your current match before joining.' : 'Please wait for the current request.');
                return;
            }
            const previousRoom = menu_functional.room_settings;
            dialog.close();
            const info = await menu_functional.menuFunctions('connect_room', {room_id: room.room_id, invite_id});
            if (info) await this.showScreen('roomLobby', info);
            else if (previousRoom && !menu_functional.room_settings && !menu_functional.sessionReplaced) await this.showScreen('mainMenu');
        };
        if (!dialog.open) dialog.showModal();
    }

    setupBugReports() {
        const dialog = document.getElementById('bug_report');
        const form = document.getElementById('bug_report_form');
        const description = document.getElementById('bug_description');
        const status = document.getElementById('bug_report_status');
        const automatic = document.getElementById('auto_reports');
        const send = form.querySelector('button[type="submit"]');
        automatic.checked = bugReports.enabled;
        automatic.addEventListener('change', () => { bugReports.enabled = automatic.checked; });
        this.reportButton = document.querySelector('[data-open-bug-report]');
        this.reportButton.addEventListener('click', () => {
            status.textContent = '';
            dialog.showModal();
        });
        document.getElementById('close_bug_report').addEventListener('click', () => dialog.close());
        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (send.disabled) return;
            const text = description.value.trim();
            if (!text) {
                status.textContent = t('Describe what happened');
                return;
            }
            send.disabled = true;
            status.textContent = '';
            try {
                const id = await bugReports.submit(text);
                description.value = '';
                delete document.documentElement.dataset.reportAvailable;
                dialog.close();
                this.showToast(t('Report sent. ID: {id}', {id}), 'complete', 9000);
            } catch {
                status.textContent = t('Could not send the report. Please try again.');
            } finally {
                send.disabled = false;
            }
        });
    }

    async showScreen(target, info = null) {
        const sections = ['loginScreen', 'mainMenu', 'room_space'];
        const forms = ['loginChoice', 'existingPlayerForm'];
        if (target === 'login' || target === 'mainMenu') document.body.append(this.reportButton);
    
        switch (target) {
            case 'login':
            case 'existingPlayer': {
                telegramMiniApp.setRoomOpen(false);
                this.closeModals();
                const activeForm = target === 'login' ? 'loginChoice' : 'existingPlayerForm';
                for (const id of sections) document.getElementById(id).style.display = id === 'loginScreen' ? 'flex' : 'none';
                for (const id of forms) document.getElementById(id).style.display = id === activeForm ? 'block' : 'none';
                document.getElementById('privateKeyInput').value = '';
                break;
            }
    
            case 'mainMenu': {
                telegramMiniApp.setRoomOpen(false);
                this.closeModals();
                document.getElementById('privateKeyInput').value = '';
                sections.forEach(id => {
                    document.getElementById(id).style.display = 'none';
                });
    
                document.getElementById('mainMenu').style.display = 'flex';
                document.getElementById('resume_match').hidden = !menu_functional.current_room_id;
    
                document.getElementById('playerIdInput').value = main_crypto.public_key;
                this.avatarPicker();
                main_signaling.connectPlayer(info?.replaceSession === true);

                break;
            }
    
            case 'roomLobby': {
                if (info === 'createRoom') info = await menu_functional.menuFunctions('create_room', {
                    name: document.getElementById('nameInput').value, avatar: characterSprites.profile()
                });
                if (!info) return;
                if (info.mode === 'lobby' && !menu_functional.is_host &&
                    !p2p_connection.checkDataChannel(menu_functional.room_settings?.host)) return;
                telegramMiniApp.setRoomOpen(true);
                if (info.mode === 'reconnecting') {
                    this.closeModals();
                    main_signaling.restoreMatch().catch(console.error);
                    this.showToast('Connecting to the match…', 'info');
                    return;
                }
                else {
                    this.closeModals();
                    sections.forEach(id => { document.getElementById(id).style.display = 'none'; });
                    document.getElementById('room_space').style.display = 'flex';
                    
                    if (this.chatRoomId !== menu_functional.room_settings.room_id || !document.getElementById('chat_message')) this.chatPanel();
                    if (info.mode === 'game') this.switchToGameMode();
                    else this.switchToLobbyMode();
                }
                break;
            }
    
            case 'modal': {
                await this.openModal(info);
                break;
            }
    
            case 'closeModals': {
                this.closeModals();
                break;
            }
    
            default: {
                if (typeof target === 'string' && target.endsWith('Modal')) {
                    this.openModal(target);
                } else {
                    console.warn(`Unknown screen: ${target}`);
                }
            }
        }
    }
    
    async openModal(modalId, result = null) {
        this.closeModals();

        switch (modalId) {
            case 'game_rules':
                document.getElementById(modalId).showModal();
                break;

            case 'profileKeyModal': {
                if (!main_crypto.privateKey) return;
                document.getElementById('profile_private_key').value = main_crypto.bytesToHex(main_crypto.privateKey);
                document.getElementById('copy_profile_key').textContent = t('Copy');
                document.getElementById('profile_key_dialog').showModal();
                break;
            }

            case 'enterLoginPasswordModal':
            case 'linkTelegramModal':
            case 'restoreTelegramModal':
            case 'devicePlayerModal':
            case 'enterSavePasswordModal':
            case 'createBrowserPlayerModal':
            case 'enterExistPasswordModal': {
                const dialog = document.getElementById('keyDialog');
                const restore = modalId === 'restoreTelegramModal';
                const migrate = modalId === 'devicePlayerModal';
                const link = modalId === 'linkTelegramModal';
                const login = modalId === 'enterLoginPasswordModal' || restore || migrate || link;
                const input = dialog.querySelector('input');
                document.getElementById('keyPrompt').textContent = t(restore || link || migrate
                    ? 'Enter your old password once to link this player to Telegram'
                    : login ? 'Enter password for login' : 'Choose a password to save your player');
                input.autocomplete = login ? 'current-password' : 'new-password';
                input.value = '';
                const status = document.getElementById('key_status');
                status.textContent = '';
                const submit = dialog.querySelector('[type="submit"]');
                const close = dialog.querySelector('[type="button"]');
                close.disabled = false;
                dialog.oncancel = event => { if (close.disabled) event.preventDefault(); };
                const picker = document.getElementById('backup_picker');
                const players = document.getElementById('backup_player');
                const create = ['enterSavePasswordModal', 'createBrowserPlayerModal'].includes(modalId);
                const replace = modalId === 'createBrowserPlayerModal' && Boolean(await main_crypto.checkStoredKey('private_key'));
                const confirmation = document.getElementById('confirm_browser_player');
                document.getElementById('replace_browser_player').hidden = !replace;
                confirmation.checked = false;
                confirmation.required = replace;
                picker.hidden = true;
                players.replaceChildren();
                const form = dialog.querySelector('form');
                submit.disabled = restore;
                const onsubmit = async event => {
                    event.preventDefault();
                    const password = input.value.trim();
                    if (!password || submit.disabled || (replace && !confirmation.checked)) return;
                    submit.disabled = true;
                    close.disabled = true;
                    status.textContent = '';
                    try {
                        if (restore) await telegramMiniApp.restore(password, players.value);
                        else if (migrate || link) {
                            if (migrate) main_crypto.stored_key = await main_crypto.importDevicePlayer(password);
                            const secret = await main_crypto.loadEncryptedPrivateKey(main_crypto.stored_key, password);
                            if (!secret) throw new Error('Wrong password');
                            await telegramMiniApp.linkPlayer(main_crypto.bytesToHex(secret), password);
                        } else if (login) await menu_functional.Login(password);
                        else {
                            const secret = create ? main_crypto.generateKeys().privateKey : document.getElementById('privateKeyInput').value.trim();
                            await menu_functional.saveKeyAndLogin(secret, password, create && !replace, replace);
                        }
                    } catch (error) {
                        status.textContent = errorText(error?.message, 'Could not restore this player.');
                    } finally {
                        if (form.onsubmit === onsubmit) close.disabled = submit.disabled = false;
                    }
                };
                form.onsubmit = onsubmit;
                dialog.showModal();
                if (restore) {
                    status.textContent = t('Looking for backups…');
                    try {
                        const keys = result ?? await telegramMiniApp.cloudCall('getKeys');
                        if (!dialog.open || form.onsubmit !== onsubmit) return;
                        for (const key of keys.filter(k => /^player_v1_0[23][0-9a-f]{64}$/.test(k)).sort()) {
                            const id = key.slice('player_v1_'.length);
                            players.add(new Option(id.slice(0, 12) + '…' + id.slice(-8), key));
                        }
                        picker.hidden = players.length < 2;
                        submit.disabled = !players.length;
                        status.textContent = players.length ? '' : t('No player backup in this Telegram account.');
                    } catch {
                        if (form.onsubmit === onsubmit) status.textContent = t('Telegram storage is unavailable. Try again.');
                    }
                }
                break;
            }

            case 'findRoomModal':
                document.body.insertAdjacentHTML('beforeend', 
                `
                    <div id="findRoomModal" class="modal" style="display: block;">
                        <div class="modal-content">
                            <h3>${t("find room")}</h3>
                            <input type="text" id="find_room_id" placeholder="${t("enter room id")}">
                            <input type="password" id="fr_password" placeholder="${t("password (if available)")}">
                            <button id = "fr_connect_btn">${t("connect")}</button>
                            <button onclick="ui_functional.showScreen('closeModals')">${t("close")}</button>
                        </div>
                    </div>
                `);
                document.getElementById('find_room_id').value = result?.roomId ?? '';
                document.getElementById('fr_connect_btn').addEventListener('click', async function() {
                    const room_id = document.getElementById('find_room_id').value.trim();
                    const password = document.getElementById('fr_password').value;
                    await ui_functional.showScreen('roomLobby', await menu_functional.menuFunctions('connect_room', {room_id, password}));
                });
                
                break;

            case 'roomsListModal': {
                const rooms = await menu_functional.menuFunctions('rooms_list');
                if (!Array.isArray(rooms)) break;
                const cards = rooms.map(room => {
                    const id = room.room_id;
                    const description = room.information?.trim() ? this.escapeHtml(room.information) : '';
                    const settings = [
                        ['Host', room.players?.[room.host]?.name || room.host?.slice(0, 8) || '—'],
                        ['Mafia', room.mafia_count], ['Doctors', room.doctor],
                        ['Votes to arrest', room.suspicion || t('Disabled')],
                        ['Choice time (s)', room.choice_time], ['Discussion time (s)', room.discussion_time]
                    ];
                    return `
                        <article class="room-item" data-room-id="${id}">
                            <div class="room-list-heading">
                                <h4 title="${id}">ID ${id.slice(0, 6)}…${id.slice(-6)}</h4>
                                <span>${t(room.password ? 'Password required' : 'open room')}</span>
                            </div>
                            <div class="room-list-summary">
                                <span>${t('Players')}: ${Object.keys(room.players || {}).length}/${room.max_players}</span>
                                <span>${t('Round limit')}: ${room.round_limit || t('No limit')}</span>
                                ${room.language?.trim() ? `<span>${t('Language')}: ${this.escapeHtml(room.language)}</span>` : ''}
                            </div>
                            <details class="room-list-details" name="room-list-details">
                                <summary>${t(description ? 'Description and rules' : 'Room settings')}</summary>
                                ${description ? `<p class="room-description">${description}</p>` : ''}
                                <dl>${settings.map(([label, value]) =>
                                    `<div><dt>${t(label)}</dt><dd>${this.escapeHtml(String(value))}</dd></div>`).join('')}</dl>
                            </details>
                            <form class="room-list-join">
                                ${room.password ? `<input type="password" name="password" aria-label="${t('password')}"
                                    placeholder="${t('enter password')}" autocomplete="off" required>` : ''}
                                <button class="menu-btn primary" type="submit">${t('connect')}</button>
                            </form>
                        </article>`;
                });
                document.body.insertAdjacentHTML('beforeend', `
                    <div id="roomsListModal" class="modal" style="display: block;">
                        <div class="modal-content">
                            <h3>${t('rooms list')}</h3>
                            <div id="roomsList">${cards.join('') || `<p>${t('No rooms available')}</p>`}</div>
                            <button type="button" onclick="ui_functional.showScreen('closeModals')">${t('close')}</button>
                        </div>
                    </div>`);
                document.getElementById('roomsListModal').addEventListener('submit', async event => {
                    event.preventDefault();
                    const form = event.target;
                    const room_id = form.closest('.room-item').dataset.roomId;
                    const password = form.elements.password?.value || '';
                    const button = form.querySelector('button');
                    button.disabled = true;
                    try {
                        const joined = await menu_functional.menuFunctions('connect_room', {room_id, password});
                        if (joined) await this.showScreen('roomLobby', joined);
                    } finally {
                        button.disabled = false;
                    }
                });
                break;
            }

            case 'gameOverModal': {
                if (!result) return;
                const {winner, reason, round, role, players, eliminated} = result;
                const timeline = [...eliminated].sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
                const title = ({civilians: 'Civilians win', mafia: 'Mafia wins'})[winner] || 'Match interrupted';
                const playerRow = ({name, avatar}, detail = '') => `
                    <li><span class="result-avatar">${characterSprites.markup(avatar)}</span>
                        <strong>${this.escapeHtml(name || t('Player'))}</strong>${detail && `<small>${this.escapeHtml(detail)}</small>`}</li>`;
                const emptyList = `<li>${t('None')}</li>`;
                document.body.insertAdjacentHTML('beforeend', `
                    <dialog id="gameOverModal" class="modal-content match-result" aria-labelledby="result-title">
                        <header><h2 id="result-title">${t(title)}</h2><p>${this.escapeHtml(t(reason))}</p></header>
                        <dl class="result-stats"><div><dt>${t("Round reached")}</dt><dd>${round || t('Setup')}</dd></div>
                             <div><dt>${t("Your role")}</dt><dd>${this.escapeHtml(t(role || 'Unassigned'))}</dd></div></dl>
                        <div class="result-rosters">
                            <section><h3>${t('Still in play')} · ${players.length}</h3><ul>${players.map(player => playerRow(player)).join('') || emptyList}</ul></section>
                            <section><h3>${t('Eliminated')} · ${timeline.length}</h3><ul>${timeline.map(player =>
                                playerRow(player, [player.round ? t('Round') + ' ' + player.round : t('Setup'), t(player.reason)].filter(Boolean).join(' · '))).join('') || emptyList}</ul></section>
                        </div>
                        <form method="dialog"><button class="menu-btn primary" autofocus>${t("Back to lobby")}</button></form>
                    </dialog>`);
                const dialog = document.getElementById('gameOverModal');
                dialog.addEventListener('close', () => dialog.remove(), {once: true});
                dialog.showModal();
                break;
            }

            case 'connectGameModal':
                if (document.getElementById('connectGameModal')) return;
                document.body.insertAdjacentHTML('beforeend', 
                    `
                        <div id="connectGameModal" class="modal" style="display: block;">
                            <div class="modal-content">
                                <h3>${t("reconnect to game?")}</h3>
                                <button id = "connect_game_btn">${t("reconnect")}</button>
                                <button id="skip_reconnect_btn">${t("close")}</button>
                            </div>
                        </div>
                    `);
                document.getElementById('connect_game_btn').addEventListener('click', async function() {
                    this.disabled = true;
                    document.getElementById('skip_reconnect_btn').disabled = true;
                    const connected = await menu_functional.menuFunctions('connect_game', {room_id: menu_functional.current_room_id});
                    document.getElementById('connectGameModal')?.remove();
                    document.getElementById('resume_match').hidden = !menu_functional.current_room_id;
                    if (connected && !game_logic.is_game) ui_functional.showToast('Connecting to the host…', 'info');
                });
                document.getElementById('skip_reconnect_btn').addEventListener('click', async () => {
                    this.closeModals();
                    await telegramMiniApp.openLaunch();
                });

                break;

            default:
                console.warn(`modal not find: ${modalId}`);
                
                return;
        }
    }
    
    closeModals() {
        document.getElementById('keyDialog')?.close();
        document.getElementById('profile_key_dialog').close();
        document.getElementById('profile_private_key').value = '';
        document.getElementById('theme_picker')?.close();
        document.getElementById('avatar_picker')?.close();
        document.getElementById('bug_report')?.close();
        document.getElementById('game_rules')?.close();
        document.getElementById('invite_player')?.close();
        document.getElementById('room_invitation')?.close();
        document.querySelectorAll('.modal, .match-result').forEach(modal => {
            modal.remove();
        });
    }

    clearRoom() {
        this.pickResolve?.(null);
        clearInterval(this.timer_interval);
        this.gestureEvents?.abort();
        this.chatRoomId = this.boardResultRound = this.roomMedia = null;
        const room = document.getElementById('room_space');
        delete room.dataset.highlightedPlayer;
        room.classList.remove('spectating');
        document.body.append(this.reportButton);
        for (const panel of room.querySelectorAll('#room_header, #left_panel, #center_panel, #right_panel, #btns_panel')) panel.replaceChildren();
    }

    switchToLobbyMode() {
        document.querySelector('.rooms-panels')?.classList.remove('game-mode');
        this.positionRoomMedia();
        document.getElementById('room_space').classList.remove('spectating');
        this.updateChatChannels();
        document.getElementById('mafia_chat_message')?.replaceChildren();
        const mafiaInput = document.getElementById('mafia_chat_input');
        if (mafiaInput) mafiaInput.value = '';
        menu_functional.is_host = menu_functional.room_settings?.host === main_crypto.public_key;
        this.settingsPanel();
        this.roomSettings(menu_functional.room_settings);
        this.playersPanel(menu_functional.room_settings?.players || {});
        if (!document.getElementById('chat_message')) this.chatPanel();
        this.lobbyButtonsPanel();
    }
    
    switchToGameMode() {
        document.getElementById('room_space').classList.remove('spectating');
        document.querySelector('.rooms-panels')?.classList.add('game-mode');
        this.lobbyButtonsPanel();
        this.updateButtons('game');
        this.gameInfoPanel();
        this.renderGameBoard(game_logic.game_field, game_logic.game_settings?.players);
        this.gameButtons();
        this.playersPanel(game_logic.game_settings?.players || {});
        this.updateGameInfo({current_round: game_logic.current_round, stage: game_logic.stages[game_logic.stage_index]?.name,
            stage_index: game_logic.stage_index, my_role_text: game_logic.my_role_text});
        this.updateChatChannels();
        if (game_logic.is_out) this.switchToOutMode();
    }

    switchToOutMode() {
        this.pickResolve?.(null);
        this.updateChatChannels();
        document.getElementById('room_space').classList.add('spectating');
        document.getElementById('game_buttons_status').textContent = t("Spectating · You can still follow the match");
        document.getElementById('extra_time').disabled = true;
        this.playersPanel(game_logic.game_settings?.players || {});
    }

    updatePlayersInfo(players) {
        this.playersPanel(players || {});
        this.updateChatChannels();
    }

    escapeHtml(str) {
        if (!str) return '';
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }
    
    showToast(message, type = 'error', duration = 3000) {
        const MAX = 5;
        let stack = document.getElementById('toast-stack');
        if (!stack) {
            stack = document.createElement('div');
            stack.id = 'toast-stack';
            stack.className = 'toast-stack';
            stack.setAttribute('aria-live', 'polite');
            document.body.appendChild(stack);
        }

        while (stack.children.length >= MAX) stack.lastElementChild.remove();

        const toast = document.createElement('div');
        toast.className = `toast ${type}`;
        const content = document.createElement('p');
        content.textContent = t(message);
        toast.appendChild(content);
        stack.insertBefore(toast, stack.firstChild);

        [...stack.children].slice(1).forEach((el, i) => {
            el.style.opacity = Math.max(0.35, 1 - i * 0.2);
            if (i >= MAX - 2) {
                clearTimeout(el._hide);
                el._hide = setTimeout(() => el.remove(), 600);
            }
        });
        console.log(message, type);
        requestAnimationFrame(() => toast.classList.add('show'));
        toast._hide = setTimeout(() => {
            toast.classList.remove('show');
            setTimeout(() => toast.remove(), 300);
        }, duration);
    }

    avatarPicker() {
        const avatar = document.getElementById('avatarDisplay');
        if (avatar.dataset.picker) return;
        avatar.dataset.picker = '1';
        const {premiumAvatarPrices, avatarShopEnabled} = window.mafiaChessConfig;
        let saved = avatar.dataset.avatar;
        if (!telegramMiniApp.active) {
            try { saved = localStorage.getItem('mafiaChess.avatar') || saved; } catch {}
        }
        characterSprites.setProfile(!telegramMiniApp.active && Object.hasOwn(premiumAvatarPrices, saved) ? 'knight' : saved);
        const picker = document.getElementById('avatar_picker');
        const options = picker.querySelector('.character-options');
        const terms = document.getElementById('avatar_shop_terms');
        const accepted = document.getElementById('avatar_accept_terms');
        const status = document.getElementById('avatar_purchase_status');
        const canBuy = avatarShopEnabled && telegramMiniApp.active && typeof window.Telegram?.WebApp?.openInvoice === 'function';
        const owned = new Set();
        let busy = false;
        const showStatus = text => {
            status.hidden = !text;
            status.textContent = text ? t(text) : '';
        };
        const updateOptions = () => {
            for (const button of options.children) {
                const id = button.dataset.avatar;
                const name = t(characterSprites.characters[id][0]);
                const locked = Object.hasOwn(premiumAvatarPrices, id) && !owned.has(id);
                const amount = premiumAvatarPrices[id];
                const caption = locked ? (amount ? t('{price} Stars', {price: amount}) : t('Locked')) : '';
                button.setAttribute('aria-label', caption ? name + ' · ' + caption : name);
                button.title = button.getAttribute('aria-label');
                button.setAttribute('aria-pressed', !locked && id === characterSprites.profile());
                button.classList.toggle('avatar-locked', locked);
                const label = button.querySelector('.avatar-price');
                if (label) {
                    label.hidden = !locked;
                    label.textContent = caption;
                }
            }
        };
        const refresh = async () => {
            const result = await telegramMiniApp.avatarShop('owned');
            owned.clear();
            for (const id of result.owned) owned.add(id);
            const selected = characterSprites.profile();
            if (Object.hasOwn(premiumAvatarPrices, selected) && !owned.has(selected)) characterSprites.setProfile('knight');
            updateOptions();
        };
        avatar.addEventListener('click', () => {
            showStatus('');
            updateOptions();
            terms.hidden = !canBuy;
            picker.showModal();
            if (telegramMiniApp.active && avatarShopEnabled) refresh().catch(() => showStatus('Avatar shop unavailable'));
        });
        options.innerHTML = Object.keys(characterSprites.characters).map(id => `
            <button type="button" class="menu-btn" data-avatar="${id}"><span class="avatar-portrait">${characterSprites.markup(id)}</span>
                ${Object.hasOwn(premiumAvatarPrices, id) ? '<span class="avatar-price" hidden></span>' : ''}</button>`).join('');
        options.addEventListener('click', async event => {
            const choice = event.target.closest('button[data-avatar]');
            if (!choice || busy) return;
            const id = choice.dataset.avatar;
            if (Object.hasOwn(premiumAvatarPrices, id) && !owned.has(id)) {
                if (!telegramMiniApp.active) return showStatus('Open the game in Telegram to buy avatars.');
                if (!canBuy) return showStatus('Avatar shop unavailable');
                if (!accepted.checked) return showStatus('Accept the purchase terms first.');
                busy = true;
                choice.disabled = true;
                showStatus('Opening invoice…');
                try {
                    await refresh();
                    if (!owned.has(id)) {
                        const {invoiceUrl} = await telegramMiniApp.avatarShop('invoice', {avatar: id, accepted: true});
                        const state = await telegramMiniApp.openAvatarInvoice(invoiceUrl);
                        if (state === 'cancelled') return showStatus('');
                        if (state === 'failed') return showStatus('Payment failed');
                        showStatus('Waiting for payment confirmation…');
                        for (let attempt = 0; attempt < 12 && !owned.has(id); attempt++) {
                            if (attempt) await new Promise(resolve => setTimeout(resolve, 1000));
                            await refresh();
                        }
                        if (!owned.has(id)) return showStatus('Payment confirmation is pending. Reopen the avatar picker to check.');
                    }
                    if (!picker.open) return;
                } catch {
                    return showStatus('Avatar shop unavailable');
                } finally {
                    busy = false;
                    choice.disabled = false;
                }
            }
            characterSprites.setProfile(id);
            if (!telegramMiniApp.active) {
                try { localStorage.setItem('mafiaChess.avatar', id); } catch {}
            }
            avatar.dispatchEvent(new Event('change'));
            picker.close();
        });
        if (telegramMiniApp.active && avatarShopEnabled) refresh().catch(console.warn);
    }

    roomSettings(settings = {}){
        if (!settings) return;
        const panel = document.getElementById('settings_panel');
        if (!panel) return;
        for (const button of panel.querySelectorAll('[data-copy-id]')) {
            const field = button.dataset.copyId;
            const value = settings[field] || '';
            const output = document.getElementById(field);
            output.textContent = value.length > 13 ? value.slice(0, 6) + '…' + value.slice(-6) : value || '—';
            button.dataset.copyValue = value;
            button.disabled = !value;
        }
        if (menu_functional.is_host && panel.querySelector('#update_button.active')) return;
        for (const el of panel.querySelectorAll('[data-room-setting]')) {
            el.value = settings[el.id] ?? '';
            if (el.type === 'number') this.validateRoomNumber(el);
        }
        const description = panel.querySelector('#information').value;
        panel.querySelector('#room_description_text').textContent = description.trim() ? description : '—';
        this.updateRangePreviews(panel.querySelectorAll('.range-setting'));
    }

    updateRangePreviews(settings = document.querySelectorAll('.range-setting')) {
        for (const setting of settings) {
            const type = setting.querySelector('select');
            const range = setting.querySelector('input');
            const preview = setting.querySelector('.range-diagram');
            const kind = Number(type.value);
            const shape = type.selectedOptions[0]?.textContent;
            const distance = range.valueAsNumber;
            const knight = kind === 3;
            range.disabled = knight;
            document.getElementById(range.id + '_bounds').textContent = knight ? t('Fixed') : `${range.min}–${range.max}`;
            this.validateRoomNumber(range);
            const valid = shape && (knight ||
                (Number.isInteger(distance) && distance >= Number(range.min) && distance <= Number(range.max)));
            const radius = valid && !knight ? Math.max(2, distance) : 2;
            const size = radius * 2 + 1;
            const cells = valid ? game_functional.buildRange({x: radius, y: radius}, distance, kind, size) : [];
            const highlighted = new Set(cells.map(([x, y]) => x * size + y));
            preview.style.setProperty('--range-grid', size);
            preview.innerHTML = Array.from({length: size * size}, (_, i) =>
                `<span class="${highlighted.has(i) ? 'in-range' : ''}${i === radius * (size + 1) ? ' range-origin' : ''}"></span>`).join('');
            preview.setAttribute('aria-label', valid ? t('{shape}. Highlighted cells show the range from the marked center.', {shape}) : t('No range preview'));
        }
    }

    validateRoomNumber(input) {
        input.setCustomValidity('');
        const invalid = input.willValidate && !input.validity.valid;
        if (invalid) input.setCustomValidity(t('Enter a whole number from {min} to {max}.', {min: input.min, max: input.max}));
        if (invalid) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
    }

    async editRoomSettings(panel) {
        if (!menu_functional.is_host || !menu_functional.is_lobby) return;
        const button = panel.querySelector('#update_button');
        if (button.disabled) return;
        const fields = panel.querySelectorAll('[data-room-setting]');
        const editing = button.classList.contains('active');
        if (editing) {
            const room = menu_functional.room_settings;
            const updates = {};
            for (const field of fields) {
                if (!field.disabled && field.value !== String(room[field.id] ?? '')) updates[field.id] = field.value;
            }
            if (panel.querySelector('#clear_password').checked) updates.password = '';
            else if (panel.querySelector('#password').value) updates.password = panel.querySelector('#password').value;
            button.disabled = true;
            try {
                if (Object.keys(updates).length && !await menu_functional.menuFunctions('update_room', updates)) return;
                if (!panel.isConnected) return;
            } finally {
                button.disabled = false;
            }
            panel.querySelector('.room-password').remove();
        } else {
            const passwordRow = document.createElement('div');
            passwordRow.className = 'room-password';
            passwordRow.innerHTML = `<div class="setting-item">
                <label for="password">${t('New password')}</label>
                <input id="password" class="setting-value" type="password" maxlength="256" autocomplete="new-password"></div>
                <label><input id="clear_password" type="checkbox"> ${t('Remove password')}</label>`;
            passwordRow.querySelector('#clear_password').disabled = !menu_functional.room_settings.password;
            panel.querySelector('.settings-grid').appendChild(passwordRow);
        }
        for (const field of fields) {
            if (field.tagName === 'SELECT') field.disabled = editing;
            else field.readOnly = editing;
            if (field.type === 'number') this.validateRoomNumber(field);
        }
        button.classList.toggle('active', !editing);
        button.textContent = t(editing ? 'Edit settings' : 'Save settings');
        if (editing) this.roomSettings(menu_functional.room_settings);
    }

    settingsPanel(){
        const center_panel = document.getElementById('center_panel');
        if (!center_panel) return;
        const {roomNumberRanges} = window.mafiaChessConfig;
        const number = (id, label, accessibleLabel = label) => {
            const [min, max] = roomNumberRanges[id];
            return `
                <div class="setting-item">
                    <label for="${id}">${t(label)}</label>
                    <input type="number" id="${id}" inputmode="numeric" min="${min}" max="${max}" step="1" required readonly
                        aria-label="${t(accessibleLabel)}" aria-describedby="${id}_bounds" data-room-setting>
                    <small class="setting-bounds" id="${id}_bounds">${min}–${max}</small>
                </div>`;
        };
        const shapeOptions = ['Diamond', 'Square', 'Knight', 'Bishop', 'Rook', 'Queen'].map((shape, index) =>
            `<option value="${index + 1}">${shape === 'Knight' && interfaceLocale === 'ru' ? t('Chess knight') : t(shape)}</option>`).join('');

        const rangeSettings = [
            ['danger_zone', 'Danger zone', 'Danger zone shape', 'Danger zone range'],
            ['move', 'Movement', 'Movement type', 'Move range'],
            ['action', 'Actions', 'Action type', 'Action range']
        ].map(([id, title, typeLabel, rangeLabel]) => `
            <div class="range-setting" data-range="${id}" role="group" aria-labelledby="${id}_label">
                <h4 id="${id}_label">${t(title)}</h4>
                <div class="range-fields">
                    <div class="setting-item"><label for="${id}_type">${t('Shape')}</label>
                        <select id="${id}_type" aria-label="${t(typeLabel)}" required disabled data-room-setting>${shapeOptions}</select>
                    </div>
                    ${number(id + '_range', 'Range', rangeLabel)}
                </div>
                <div class="range-preview">
                    <div class="range-diagram" role="img"></div>
                </div>
            </div>`).join('');
        const identifiers = [
            ['room_id', 'Room ID', 'Copy room ID'], ['host', 'Host', 'Copy host ID']
        ].map(([id, label, copy]) => `
            <div class="room-identifier setting-item">
                <label for="${id}">${t(label)}</label>
                <div class="identifier-value">
                    <output id="${id}">—</output>
                    <button type="button" class="menu-btn copy-identifier" data-copy-id="${id}"
                        aria-label="${t(copy)}" title="${t(copy)}" disabled></button>
                </div>
            </div>`).join('');
        center_panel.innerHTML = `
            <form id="settings_panel" class="settings-compact">
                <div class="settings-content">
                    <h3>${t('Room settings')}</h3>
                    <div class="room-identifiers">${identifiers}</div>
                    <div class="settings-grid">
                        ${number('max_players', 'Players')}
                        ${number('mafia_count', 'Mafia')}
                        ${number('doctor', 'Doctors')}
                        ${number('suspicion', 'Votes to arrest')}
                        <div class="range-settings">${rangeSettings}</div>
                        <div class="room-timing">
                            ${number('choice_time', 'Choice (s)', 'Choice time (s)')}
                            ${number('discussion_time', 'Discussion (s)', 'Discussion time (s)')}
                            ${number('round_limit', 'Round limit')}
                        </div>
                        <div class="setting-item room-language"><label for="language">${t('Language')}</label><textarea id="language" class="setting-value" maxlength="24" rows="1" readonly data-room-setting></textarea></div>
                    </div>
                    <div class="setting-item room-information">
                        <h4 id="room_description_label">${t('Information')}</h4>
                        <textarea id="information" class="setting-value" aria-labelledby="room_description_label"
                            maxlength="256" rows="4" autocomplete="off" readonly data-room-setting></textarea>
                        <p id="room_description_text" class="setting-value room-description">—</p>
                    </div>
                </div>
                <div class="settings-actions" hidden>
                    <button class="menu-btn" id="update_button" type="submit">${t('Edit settings')}</button>
                </div>
            </form>`;
        center_panel.querySelector('.room-identifiers').addEventListener('click', event => {
            const button = event.target.closest('[data-copy-id]');
            if (button) this.copyIdentifier(button, button.dataset.copyValue);
        });
        const panel = center_panel.querySelector('#settings_panel');
        panel.addEventListener('input', event => {
            const setting = event.target.closest('.range-setting');
            if (setting) this.updateRangePreviews([setting]);
            else if (event.target.type === 'number') this.validateRoomNumber(event.target);
        });
        panel.addEventListener('submit', event => {
            event.preventDefault();
            this.editRoomSettings(panel).catch(console.error);
        });
    }

    async copyIdentifier(button, value) {
        if (!value) return;
        try {
            await navigator.clipboard.writeText(value);
            this.showToast('Identifier copied', 'complete');
        } catch {
            window.prompt(button.getAttribute('aria-label'), value);
        }
    }

    lobbyButtonsPanel(){
        const btns_panel = document.getElementById('btns_panel');
        if (!btns_panel) return;

        const host = menu_functional.room_settings?.host === main_crypto.public_key;
        menu_functional.is_host = host;
        const room = document.getElementById('room_space');
        const header = document.getElementById('room_header');
        const inGame = room.querySelector('.rooms-panels').classList.contains('game-mode');
        const selection = inGame ? 'aria-expanded' : 'aria-pressed';
        const views = [
            ['left_panel', 'Players'],
            ...(!inGame ? [['center_panel', 'Room settings']] : []),
            ['right_panel', 'Chat']
        ].map(([panel, label]) => `<button class="menu-btn game-panel-toggle" type="button" data-panel="${panel}"
            aria-controls="${panel}" ${selection}="false">${t(label)}</button>`).join('');
        btns_panel.classList.toggle('lobby-controls', !inGame);
        const leave = `<button class="menu-btn" id="leave_button" type="button"
            aria-label="${t('Leave room')}" title="${t('Leave room')}">${t('Exit')}</button>`;
        const becomeHost = `<button class="menu-btn" id="be_host_button" type="button">${t('Become host')}</button>`;
        header.hidden = inGame;
        header.innerHTML = inGame ? '' : `${leave}
            <button class="menu-btn" id="telegram_invite_button" type="button">${t('Invite')}</button>
            <button class="menu-btn" id="ready_button" type="button" aria-pressed="false">${t('Ready')}</button>
            ${becomeHost}
            <button class="menu-btn" id="start_button" type="button">${t('Start match')}</button>`;
        btns_panel.innerHTML = inGame ? leave + views + becomeHost :
            `<div class="room-views" role="group" aria-label="${t('Room panels')}">${views}</div>`;
        btns_panel.append(this.reportButton);
        const panelButtons = btns_panel.querySelectorAll('.game-panel-toggle');
        const selectPanel = (id, focus = true) => {
            room.dataset.openPanel = id;
            for (const button of panelButtons) button.setAttribute(selection, button.dataset.panel === id);
            if (focus) document.getElementById(id).focus({preventScroll: true});
        };
        selectPanel('center_panel', false);
        for (const button of panelButtons) {
            button.addEventListener('click', () => {
                const id = button.dataset.panel;
                selectPanel(inGame && room.dataset.openPanel === id ? 'center_panel' : id);
            });
        }
        document.getElementById('telegram_invite_button')?.addEventListener('click', () => {
            if (!menu_functional.is_host) return telegramMiniApp.shareInvite(menu_functional.room_settings?.room_id);
            const dialog = document.getElementById('invite_player');
            if (dialog.open) return;
            dialog.querySelector('form').reset();
            document.getElementById('invite_send_status').textContent = '';
            dialog.showModal();
        });
        document.getElementById('start_button')?.addEventListener('click', async function() {
            this.disabled = true;
            try {
                await menu_functional.menuFunctions('init_game_start');
            } finally {
                this.disabled = false;
            }
        });
        if (menu_functional.is_host) this.updateButtons('is_host');
        else this.updateButtons(menu_functional.room_settings?.host ? 'not_host' : 'be_host');

        document.getElementById('be_host_button').addEventListener('click', async function() {
            this.disabled = true;
            try {
                if (await menu_functional.menuFunctions('be_host', {room_id: menu_functional.room_settings?.room_id})) {
                    ui_functional.updateButtons(game_logic.is_game ? 'game' : 'is_host');
                }
            } finally {
                this.disabled = false;
            }
        });

        document.getElementById('ready_button')?.addEventListener('click', async function() {
            const id = main_crypto.public_key;
            const ready = !menu_functional.game_ready?.[id];
            this.disabled = true;
            try {
                await menu_functional.setReady(ready);
            } finally {
                this.disabled = false;
            }
        });

        document.getElementById('leave_button').addEventListener('click', async function() {
            this.disabled = true;
            if (game_logic.matchRun) await game_logic.leaveGame();
            else if (menu_functional.room_settings) await menu_functional.leaveRoom();
            ui_functional.showScreen('mainMenu');
        });
    }

    updateButtons(btn) {
        const show = (id, on) => {
            const el = document.getElementById(id);
            if (el) el.style.display = on ? 'block' : 'none';
        };
        const settingsActions = document.querySelector('#settings_panel .settings-actions');
        if (settingsActions) settingsActions.hidden = btn !== 'is_host';
        show('telegram_invite_button', menu_functional.is_lobby && !game_logic.is_game);
        const invite = document.getElementById('telegram_invite_button');
        if (invite) {
            invite.setAttribute('aria-label', t(menu_functional.is_host ? 'Invite'
                : telegramMiniApp.active ? 'Invite in Telegram' : 'Share room link'));
            if (menu_functional.is_host) {
                invite.setAttribute('aria-haspopup', 'dialog');
                invite.setAttribute('aria-controls', 'invite_player');
            } else {
                invite.removeAttribute('aria-haspopup');
                invite.removeAttribute('aria-controls');
            }
        }
        if (btn === 'is_host') {
            show('be_host_button', false);
            show('ready_button', false);
            show('start_button', true);
        } else if (btn === 'not_host'){
            show('be_host_button', false);
            show('ready_button', true);
            show('start_button', false);
        } else if (btn === 'be_host') {
            show('be_host_button', true);
            show('ready_button', false);
            show('start_button', false);
        } else if (btn === 'game') {
            show('be_host_button', !menu_functional.room_settings?.host);
            show('ready_button', false);
            show('start_button', false);
        } else if (btn === 'game_be_host') {
            show('be_host_button', true);
        }
    }

    playersPanel(playersList) {
        const left_panel = document.getElementById('left_panel');
        if (!left_panel) return;
        
        const players_panel =  `<h3 class="panel-heading">${t('Players')} <span id="players_count"></span></h3>
                                <div id="players_list" class="players-list"></div>
                                <div class="room-media-controls">
                                <div class="voice-controls">
                                    <button id="mic-btn" class="voice-btn muted" onclick="ui_functional.toggleMicrophone()">
                                        ${t('Mic off')}
                                    </button>
                                    <button id="mute-all-btn" class="voice-btn muted" onclick="ui_functional.toggleMuteAll()">
                                        ${t('Mute all')}
                                    </button>
                                </div>
                                
                                <div class="gesture-section" id="gestureSection">
                                    <span>${t("Reaction")}</span>
                                    <button type="button" class="avatar-box gesture-box" aria-label="${t("Choose reaction")}">✊</button>
                                </div></div>`
        if (!document.getElementById('players_list')) {
            left_panel.innerHTML = players_panel;
            this.roomMedia = left_panel.querySelector('.room-media-controls');
            document.getElementById('players_list').addEventListener('click', async (event) => {
                const button = event.target.closest('button');
                const player = button?.closest('.player-item')?.dataset.playerId;
                if (!player) return;
                if (button.matches('.mute-btn')) this.muteParticipant(player);
                if (!button.matches('.kick-btn')) return;
                if (menu_functional.is_lobby && menu_functional.is_host) {
                    const roomId = menu_functional.room_settings.room_id;
                    await p2p_connection.roomMessage('player_left', {player_id: player}, player);
                    await menu_functional.roomMessage(main_crypto.public_key, 'player_left', {player_id: player});
                    await p2p_connection.roomMessage('player_left', {player_id: player});
                    await main_signaling.socketEmit('player_left', {player_id: player, room_id: roomId});
                } else if (game_logic.is_game && !game_logic.is_out) {
                    const result = await p2p_connection.gameMessage('kick_player', player);
                    if (result) await game_logic.gameMessage(main_crypto.public_key, 'kick_player', result);
                }
            });
            this.gesturePicker();
        }
        this.positionRoomMedia();
        const list = playersList || {};
        const active = Object.entries(list);
        const eliminated = game_logic.is_game ? (game_logic.out_players || []).filter(info => info.reason !== 'Left the match') : [];
        const max = menu_functional.room_settings?.max_players ?? 14;
        document.getElementById('players_count').textContent = game_logic.is_game
            ? t('{count} active', {count: active.length}) : `${active.length} / ${max}`;
        const listEl = document.getElementById('players_list');
        const focused = document.activeElement.closest('.player-item')?.dataset.playerId;
        const synced = listEl.querySelector('.player-sync')?.dataset.playerId;
        const focusClass = document.activeElement.classList.contains('mute-btn') ? '.mute-btn'
            : document.activeElement.classList.contains('kick-btn') ? '.kick-btn' : '';
        const colors = Object.keys(list).sort();
        const rows = active.concat(eliminated.map(info => [info.id, {...info, out: true}]));
        listEl.replaceChildren(...rows.map(([id, info]) => this.createPlayerElement(id,
            {...info, color: info.color ?? colors.indexOf(id)})));
        if (synced) listEl.querySelector(`[data-player-id="${CSS.escape(synced)}"]`)?.classList.add('player-sync');
        if (focused) {
            const row = listEl.querySelector(`[data-player-id="${CSS.escape(focused)}"]`);
            (focusClass ? row?.querySelector(focusClass) || row : row)?.focus({preventScroll: true});
        }
        this.updateVoiceButtons(!p2p_connection.isLocalMuted());
        const muteAll = document.getElementById('mute-all-btn');
        muteAll.textContent = p2p_connection.isAllMuted ? t("Unmute all") : t("Mute all");
        muteAll.setAttribute('aria-pressed', p2p_connection.isAllMuted);
    }

    createPlayerElement(player, info = {}) {
        const {name = t('Player'), avatar, out, reason} = info;
        const me = player === main_crypto.public_key;
        const row = document.createElement('div');
        row.className = out ? 'player-item out' : 'player-item';
        row.dataset.playerId = player;
        row.tabIndex = 0;
        row.title = player;
        row.innerHTML = `
            <span class="player-avatar" aria-hidden="true">${characterSprites.markup(avatar)}</span>
            <div class="player-main">
                <span class="player-name">${this.escapeHtml(name)}${me ? ` <small>${t('(you)')}</small>` : ''}</span>
                <span class="player-game-status"></span>
                <span class="emoji-span" aria-hidden="true"></span>
            </div>
            <div class="player-controls"></div>`;
        if (Number.isInteger(info.color) && info.color >= 0) row.style.setProperty('--player-accent', `var(--player-${info.color % 14})`);
        const status = row.querySelector('.player-game-status');
        if (out) status.textContent = t(reason || 'Eliminated');
        else if (game_logic.is_game) {
            status.textContent = t(game_logic.arrested?.includes(player) ? 'Arrested'
                : game_logic.mafiaAllies?.includes(player) ? 'Mafia ally' : '');
        } else {
            status.textContent = t(player === menu_functional.room_settings?.host ? 'Host'
                : menu_functional.game_ready[player] ? 'Ready' : 'Not ready');
        }
        if (!me && (!out || p2p_connection.checkDataChannel(player))) {
            const muted = p2p_connection.mutedPeers.has(player);
            const kick = !out && (menu_functional.is_host && menu_functional.is_lobby || game_logic.is_game && !game_logic.is_out);
            row.querySelector('.player-controls').innerHTML = `
                <button class="mute-btn" type="button" aria-label="${t("Mute player")}" aria-pressed="${muted}" title="${t("Toggle player audio")}">${muted ? '🔇' : '🔊'}</button>
                ${kick ? `<button class="kick-btn" type="button" aria-label="${t('Remove player')}" title="${t('Remove player')}">🥾</button>` : ''}`;
        }
        return row;
    }

    updatePlayersPanel(action) {
        const room = menu_functional.room_settings;
        if (!room) return;
        this.playersPanel(game_logic.is_game ? game_logic.game_settings?.players : room.players);
        const ready = document.getElementById('ready_button');
        if (ready) {
            const active = Boolean(menu_functional.game_ready[main_crypto.public_key]);
            ready.classList.toggle('active', active);
            ready.setAttribute('aria-pressed', active);
            ready.textContent = active ? t("Cancel ready") : t("Ready");
        }
        this.updateChatChannels(action === 'mafia_f');
    }

    positionRoomMedia() {
        if (!this.roomMedia) return;
        const dock = this.compactRoom?.matches && document.querySelector('.game-mode .board-media-dock');
        const destination = dock || document.getElementById('left_panel');
        if (destination && this.roomMedia.parentElement !== destination) {
            const trigger = this.roomMedia.querySelector('.gesture-box[aria-expanded="true"]');
            trigger?.setAttribute('aria-expanded', 'false');
            this.roomMedia.querySelector('.emoji-picker')?.classList.add('hidden');
            destination.appendChild(this.roomMedia);
        }
    }

    gesturePicker() {
        const gestureSection = document.getElementById('gestureSection');
        if (!gestureSection) return;
    
        const trigger = gestureSection.querySelector('.gesture-box');
        trigger.setAttribute('aria-expanded', 'false');
        if (!trigger) return;
    
        const picker = document.createElement('div');
        picker.className = 'emoji-picker hidden';
        picker.id = 'popup-emojiPicker';
    
        const emojis = ['✊', '💪', '🤙', '🧠', '👌', '👅', '❤', '💦', '💔', '💨', '🖤', '💥'];
        
        picker.innerHTML = `
            <div class="emoji-grid">
                ${emojis.map(e => `<button type="button">${e}</button>`).join('')}
            </div>
        `;
    
        gestureSection.appendChild(picker);
    
        const showPicker = open => {
            picker.classList.toggle('hidden', !open);
            trigger.setAttribute('aria-expanded', String(open));
        };
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            showPicker(picker.classList.contains('hidden'));
        });

        picker.addEventListener('click', (e) => {
            if (e.target.tagName === 'BUTTON') {
                const selectedEmoji = e.target.textContent;
                p2p_connection.mediaMessage('popup_emoji', selectedEmoji).catch(console.error);
                ui_functional.showPlayerEmoji(main_crypto.public_key, selectedEmoji);
                trigger.textContent = selectedEmoji;
                showPicker(false);
                trigger.focus({preventScroll: true});
            }
        });
    
        this.gestureEvents?.abort();
        this.gestureEvents = new AbortController();
        document.addEventListener('click', (e) => {
            if (!gestureSection.contains(e.target)) {
                showPicker(false);
            }
        }, {signal: this.gestureEvents.signal});
    }

    showPlayerEmoji(playerId, emoji) {
        if (typeof emoji !== 'string') return;
        const player = `[data-player-id="${CSS.escape(playerId)}"]`;
        const reaction = document.querySelector(game_logic.is_game
            ? `#gameBoard ${player} .board-reaction`
            : `.player-item${player} .emoji-span`);
        if (!reaction) return;
        const emojiEl = document.createElement('span');
        emojiEl.className = 'emoji';
        emojiEl.textContent = emoji.trim().replace(/^["']|["']$/g, '');
        reaction.replaceChildren(emojiEl);
        setTimeout(() => emojiEl.remove(), 4200);
    }

    setupHighlightSync() {
        const room = document.getElementById('room_space');
        this.compactRoom = matchMedia('(max-width: 1050px)');
        this.compactRoom.addEventListener('change', () => this.positionRoomMedia());
        const selector = '.player-item[data-player-id], .cell[data-player-id]';
        const sync = (event) => {
            const entering = event.type === 'pointerover' || event.type === 'focusin';
            const row = (entering ? event.target : event.relatedTarget)?.closest?.(selector);
            const playerId = row?.dataset.playerId ?? room.dataset.highlightedPlayer;
            for (const el of room.querySelectorAll(selector + ', .player-sync')) {
                el.classList.toggle('player-sync', Boolean(playerId && el.dataset.playerId === playerId));
            }
        };
        for (const event of ['pointerover', 'pointerout', 'focusin', 'focusout']) room.addEventListener(event, sync);
        room.addEventListener('click', event => {
            const playerId = event.target.closest('.player-item[data-player-id]')?.dataset.playerId;
            if (event.target.closest('.player-controls, .game-panel-toggle')) return;
            if (playerId && room.dataset.highlightedPlayer !== playerId) room.dataset.highlightedPlayer = playerId;
            else delete room.dataset.highlightedPlayer;
            sync(event);
        });
        room.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            const active = room.querySelector('.game-panel-toggle:is([aria-expanded="true"], [aria-pressed="true"]):not([data-panel="center_panel"])');
            if (!active?.getClientRects().length) return;
            const button = room.querySelector('[data-panel="center_panel"]') || active;
            button.click();
            button.focus({preventScroll: true});
        });
    }

    chatPanel() {
        const rightPanel = document.getElementById('right_panel');
        if (!rightPanel) return;
    
        this.chatRoomId = menu_functional.room_settings.room_id;
        this.chatChannel = 'public';
        this.displayedChatChannel = null;
        rightPanel.innerHTML = `
            <h3 id="public_chat_title">${t("Chat")}</h3>
            <div id="chat_channels" class="chat-channels hidden" role="group" aria-label="${t("Chat")}">
                <button type="button" class="menu-btn" data-chat-channel="public" aria-controls="public_chat_panel">${t("Room chat")}</button>
                <button type="button" class="menu-btn" data-chat-channel="mafia" aria-controls="private_chat_panel">${t("Mafia chat")}</button>
            </div>
            <div class="chat-panel" id="public_chat_panel">
                <div id="chat_message" class="chat-scroll"></div>
                <div class="chat-input-area">
                    <textarea id="chat_input" aria-label="${t("Message")}" placeholder="${t("Write a message…")}" maxlength="128"></textarea>
                    <button class="chat-send-btn" type="button" aria-label="${t("Send message")}" onclick="ui_functional.sendChatText()">➤</button>
                </div>
            </div>
            <div class="mafia-chat-panel hidden" id="private_chat_panel">
                <div id="mafia_chat_message" class="chat-scroll"></div>
                <div class="mafia-chat-input-area">
                    <textarea id="mafia_chat_input" aria-label="${t("Message")}" placeholder="${t("Write a message…")}" maxlength="128"></textarea>
                    <button class="chat-send-btn" type="button" aria-label="${t("Send message")}" onclick="ui_functional.sendChatText('mafia_chat_message')">➤</button>
                </div>
            </div>
        `;
        for (const button of rightPanel.querySelectorAll('[data-chat-channel]')) {
            button.addEventListener('click', () => {
                this.chatChannel = button.dataset.chatChannel;
                this.updateChatChannels();
            });
        }
        this.updateChatChannels();
        for (const [input, channel] of [['chat_input', 'chat_message'], ['mafia_chat_input', 'mafia_chat_message']]) {
            document.getElementById(input).addEventListener('keydown', event => {
                if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
                event.preventDefault();
                this.sendChatText(channel);
            });
        }
    }

    mafiaChatPeers() {
        if (!game_logic.is_game || game_logic.is_out || game_logic.my_role_text !== 'Mafia') return [];
        return (game_logic.mafiaAllies ?? []).filter(id => game_logic.game_settings?.players[id]);
    }

    updateChatChannels(openMafia = false) {
        const controls = document.getElementById('chat_channels');
        if (!controls) return;
        const available = this.mafiaChatPeers().length > 0;
        if (!available) this.chatChannel = 'public';
        else if (openMafia) this.chatChannel = 'mafia';
        const mafia = this.chatChannel === 'mafia';
        controls.classList.toggle('hidden', !available);
        document.getElementById('public_chat_title').classList.toggle('hidden', available);
        document.getElementById('public_chat_panel').classList.toggle('hidden', mafia);
        document.getElementById('private_chat_panel').classList.toggle('hidden', !mafia);
        for (const button of controls.children) {
            const selected = button.dataset.chatChannel === this.chatChannel;
            button.setAttribute('aria-pressed', selected);
            if (selected || !available) button.removeAttribute('data-unread');
        }
        if (this.displayedChatChannel !== this.chatChannel) {
            this.displayedChatChannel = this.chatChannel;
            const log = document.getElementById(mafia ? 'mafia_chat_message' : 'chat_message');
            log.scrollTop = log.scrollHeight;
        }
    }

    async mediaMessage(sender, messageName, data){
        switch (messageName) {   
            case "chat_text":
                let text = typeof data === 'string' ? data : data?.text;
                if (typeof text !== 'string') return;
                if (text.length > 128) text = text.substring(0, 128);
                if (data?.recipient) {
                    if (data.recipient === main_crypto.public_key && data.game_id === game_logic.game_settings?.game_id &&
                        this.mafiaChatPeers().includes(sender)) this.addMessage(text, sender, 'mafia_chat_message');
                }
                else if (game_logic.is_game && !game_logic.is_out && !Object.hasOwn(game_logic.game_settings?.players || {}, sender)) return;
                else this.addMessage(text, sender);
                break;

            case "popup_emoji":
                const emoji = typeof data === 'string' ? data : data?.emoji;
                if (emoji) this.showPlayerEmoji(sender, emoji);
                break;
            
            default:
                console.warn("Unknown message:", messageName);
                break;
        }
    }

    sendChatText(cId = 'chat_message') {
        const inputId = cId === 'mafia_chat_message' ? 'mafia_chat_input' : 'chat_input';
        const textarea = document.getElementById(inputId);
        if (!textarea) return;
    
        const text = textarea.value.trim();
        if (!text || text.length > 128) return;
        const mafia = cId === 'mafia_chat_message';
        const allies = mafia ? this.mafiaChatPeers() : [];
        if (mafia && !allies.length) return;
        if (!p2p_connection.checkRateLimit(main_crypto.public_key, 1, 5000, mafia ? 'mafia_chat' : 'media_message')) {
            return this.showToast('Please wait before sending another message.', 'info');
        }
    
        const baseData = { text };
    
        if (mafia) {
            for (const recipient of allies) {
                p2p_connection.mediaMessage('chat_text', {...baseData, recipient, game_id: game_logic.game_settings.game_id}).catch(console.error);
            }
        } else p2p_connection.mediaMessage('chat_text', baseData).catch(console.error);

        this.addMessage(text, t("me"), cId);
        textarea.value = '';
    }

    addMessage(text, sender = t("me"), chatId = 'chat_message') {
        const container = document.getElementById(chatId);
        if (!container) return;
    
        const msg = document.createElement('div');
        msg.className = `chat-message ${sender === t("me") ? 'own' : 'other'}`;
    
        const senderDiv = document.createElement('div');
        senderDiv.className = 'sender';

        if (game_logic.is_game && !Object.hasOwn(game_logic.game_settings?.players || {}, sender === t("me") ? main_crypto.public_key : sender)) {
            msg.className += ' out';
            senderDiv.className += ' out';
        }
    
        if (sender !== t("me")) {
            const players = menu_functional.room_settings?.players || game_logic?.game_settings?.players || {};
            const player = players[sender] || {};

            if (player.avatar) {
                senderDiv.insertAdjacentHTML('beforeend', `<span class="avatar">${characterSprites.markup(player.avatar)}</span>`);
            }
    
            const nameEl = document.createElement('span');
            nameEl.className = 'name';
            nameEl.textContent = player.name || t('Player');
            senderDiv.appendChild(nameEl);
    
            const timeEl = document.createElement('span');
            timeEl.className = 'time';
            timeEl.textContent = new Date(Date.now()).toLocaleTimeString(interfaceLocale, { hour: '2-digit', minute: '2-digit' });
            senderDiv.appendChild(timeEl);
        } else senderDiv.textContent = t("me");
    
        const textDiv = document.createElement('div');
        textDiv.className = 'text';
        textDiv.textContent = text;
    
        msg.append(senderDiv, textDiv);
        container.append(msg);
        if (sender !== t('me') && this.mafiaChatPeers().length) {
            const channel = chatId === 'mafia_chat_message' ? 'mafia' : 'public';
            if (this.chatChannel !== channel) {
                document.querySelector(`[data-chat-channel="${channel}"]`)?.setAttribute('data-unread', '');
            }
        }
        
        container.scrollTop = container.scrollHeight;
    }

    async startVoiceChat() {
        const room = menu_functional.room_settings;
        try {
            await p2p_connection.enableMicrophone();
        } catch (err) {
            if (menu_functional.room_settings !== room) return;
            console.error('Failed to start voice chat:', err);
            this.showToast('Microphone access failed.', 'fail');
        }
        this.updateVoiceButtons(!p2p_connection.isLocalMuted());
    }

    updateVoiceButtons(active) {
        const micBtn = document.getElementById('mic-btn');
        if (micBtn) {
            micBtn.textContent = active ? t("Mic on") : t("Mic off");
            micBtn.setAttribute('aria-pressed', active);
            micBtn.classList.toggle('active', active);
            micBtn.classList.toggle('muted', !active);
        }
    }

    setVoiceLevel(peerId, level) {
        const player = `[data-player-id="${CSS.escape(peerId)}"]`;
        for (const row of document.querySelectorAll(`#players_list .player-item${player}, #gameBoard .cell${player}`)) {
            row.classList.toggle('is-speaking', level > 0);
            if (level) row.style.setProperty('--voice-level', level.toFixed(2));
            else row.style.removeProperty('--voice-level');
        }
    }

    async toggleMicrophone() {
        if (!p2p_connection.localStream) return this.startVoiceChat();
        this.updateVoiceButtons(p2p_connection.toggleLocalMute());
    }

    muteParticipant(peerId) {
        if (!p2p_connection?.mutedPeers) {
            console.warn('Peer audio is unavailable.');
            return;
        }
    
        const newMuted = !p2p_connection.mutedPeers.has(peerId);
        p2p_connection.mutePeer(peerId, newMuted);
        
        const btn = document.querySelector(`[data-player-id="${CSS.escape(peerId)}"] .mute-btn`);
        
        if (btn) {
            btn.textContent = newMuted ? '🔇' : '🔊';
            btn.classList.toggle('muted', newMuted);
            btn.setAttribute('aria-pressed', newMuted);
        }
        
        console.log(`Peer ${peerId} muted: ${newMuted}`);
    }

    toggleMuteAll() {
        const newState = p2p_connection.muteAll();
        
        const btn = document.getElementById('mute-all-btn');
        if (btn) {
            btn.textContent = newState ? t("Unmute all") : t("Mute all");
            btn.setAttribute('aria-pressed', newState);
        }
    }

    stopVoiceChat() {
        if (p2p_connection.localStream) {
            p2p_connection.localStream.getTracks().forEach(track => track.stop());
            p2p_connection.localStream = null;
        }
        p2p_connection.removeVoiceMeter(main_crypto.public_key);
        for (const peerId of Array.from(p2p_connection.audioElements.keys())) {
            p2p_connection.removeAudioElement(peerId);
        }
        p2p_connection.mutedPeers.clear();
        this.updateVoiceButtons(false);
        console.log('🔚 Voice chat stopped');
    }

    gameInfoPanel() {
        this.boardResultRound = null;
        const center = document.getElementById('center_panel');
        center.innerHTML = `
            <header class="match-header" id="info_panel">
                <div class="match-phase">
                    <span class="stat-label">${t('Round')} <span id="current_round">0</span></span>
                    <h2 id="current_phase">${t("Dealing roles")}</h2>
                </div>
                <div class="match-indicators">
                    <div><span class="stat-label">${t("Your role")}</span><strong id="game_role">${t("Pending")}</strong></div>
                    <div><span class="stat-label" id="timer_label">${t("Processing")}</span><strong id="game_timer" class="is-waiting"></strong></div>
                    <button type="button" class="menu-btn" id="extra_time" disabled>${t("+15s")}</button>
                </div>
            </header>
            <div class="board-viewport"></div>
            <div class="board-media-dock"></div>
            <p id="players_actions" class="match-summary" aria-live="polite" tabindex="0"></p>`;
        document.getElementById('extra_time').addEventListener('click', async function() {
            this.disabled = true;
            const result = await p2p_connection.gameMessage('extra_time');
            if (result) await game_logic.gameMessage(main_crypto.public_key, 'extra_time', result);
            if (this.isConnected && game_logic.message_index === 0 && !game_logic.is_out) {
                this.disabled = game_logic.extra_time.has(main_crypto.public_key) ||
                    ![GAME_STAGE.MOVEMENT, GAME_STAGE.ACTION, GAME_STAGE.VOTE].includes(game_logic.stage_index) || !Object.keys(game_logic.poolPromise).length;
                this.textContent = game_logic.extra_time.has(main_crypto.public_key) ? t("Requested") : t("+15s");
            }
        });
    }

    updateGameInfo(info, time, results) {
        const round = document.getElementById('current_round');
        if (!round) return;
        if (info) {
            if (this.boardResultRound != null && this.boardResultRound !== info.current_round) {
                this.boardResultRound = null;
                document.getElementById('players_actions').textContent = '';
                const board = document.getElementById('gameBoard');
                if (board) {
                    this.renderBoardResult(board, {overlay: []});
                    board.querySelectorAll('.cell-effect').forEach(mark => mark.remove());
                }
            }
            round.textContent = info.current_round || '—';
            document.getElementById('current_phase').textContent = t(game_logic.stages?.[info.stage_index]?.label ?? 'Setting up');
            document.getElementById('game_role').textContent = t(info.my_role_text || 'Pending');
            const extra = document.getElementById('extra_time');
            const requested = game_logic.extra_time.has(main_crypto.public_key);
            extra.textContent = requested ? t("Requested") : t("+15s");
            extra.disabled = game_logic.is_out || info.message_index !== 0 ||
                ![GAME_STAGE.MOVEMENT, GAME_STAGE.ACTION, GAME_STAGE.VOTE].includes(info.stage_index) || requested;
        }
        if (results) {
            const name = (id) => menu_functional.room_settings?.players?.[id]?.name || t('A player');
            const events = [
                ...(results.danger || []).map(id => t('{name} was caught in the danger zone.', {name: name(id)})),
                results.mafia_kill && t('{name} was eliminated by the Mafia.', {name: name(results.mafia_kill)}),
                ...(results.saved || []).filter(Boolean).map(id => t('{name} was saved.', {name: name(id)})),
                ...(results.arrested || []).map(id => t('{name} was arrested.', {name: name(id)})),
                results.vote_out && t('{name} was voted out.', {name: name(results.vote_out)}),
                results.vote_tie && t('No player was voted out.')
            ].filter(Boolean);
            document.getElementById('players_actions').textContent = events.join(' ') || t('No actions took effect.');
        }
        if (Number.isFinite(time)) this.updateTimer();
    }

    updateTimer() {
        clearInterval(this.timer_interval);
        const timer = document.getElementById('game_timer');
        if (!timer) return;
        const choosing = Boolean(this.boardPick) && Number.isFinite(game_logic.phaseDeadline);
        document.getElementById('timer_label').textContent = t(choosing ? 'Time left' : 'Processing');
        timer.classList.toggle('is-waiting', !choosing);
        timer.classList.remove('urgent');
        if (!choosing) {
            timer.textContent = '';
            return;
        }
        const tick = () => {
            if (!timer.isConnected) return clearInterval(this.timer_interval);
            const seconds = Math.max(0, Math.ceil((game_logic.phaseDeadline - Date.now()) / 1000));
            timer.textContent = t('{seconds}s', {seconds});
            timer.classList.toggle('urgent', seconds > 0 && seconds <= 5);
            if (!seconds) clearInterval(this.timer_interval);
        };
        this.timer_interval = setInterval(tick, 200);
        tick();
    }

    renderGameBoard() {
        const center = document.getElementById('center_panel');
        const field = game_logic.game_field;
        if (!center || !field?.cells) return;
        const roster = game_logic.game_settings?.players || {};
        let board = document.getElementById('gameBoard');
        if (!board) {
            board = document.createElement('div');
            board.className = 'game-board';
            board.id = 'gameBoard';
            board.setAttribute('role', 'group');
            board.setAttribute('aria-label', t('Game board'));
            const viewport = center.querySelector('.board-viewport');
            if (viewport) viewport.appendChild(board);
            else center.insertBefore(board, document.getElementById('players_actions'));
        }
        const focused = board.contains(document.activeElement) ? document.activeElement.closest('.cell') : null;
        const focusedPlayer = focused?.dataset.playerId;
        const synced = board.querySelector('.player-sync')?.dataset.playerId;
        const tokens = new Map(Array.from(board.querySelectorAll('[data-player-id]'), cell =>
            [cell.dataset.playerId, cell.querySelector('.cell-content')]));
        if (board.children.length !== field.height * field.width) {
            const cells = document.createDocumentFragment();
            for (let x = 0; x < field.height; x++) {
                for (let y = 0; y < field.width; y++) {
                    const cell = document.createElement('button');
                    cell.type = 'button';
                    cell.className = 'cell';
                    cell.dataset.x = x;
                    cell.dataset.y = y;
                    cell.style.setProperty('--board-row', x + 1);
                    if (x === 0 || y === 0) {
                        const axis = document.createElement('span');
                        axis.className = 'cell-coords';
                        axis.setAttribute('aria-hidden', 'true');
                        axis.textContent = x === 0 ? String.fromCharCode(65 + y) + (y === 0 ? '1' : '') : x + 1;
                        cell.appendChild(axis);
                    }
                    cells.appendChild(cell);
                }
            }
            board.replaceChildren(cells);
        }
        for (let x = 0; x < field.height; x++) {
            for (let y = 0; y < field.width; y++) {
                const cell = board.children[x * field.width + y];
                const playerId = field.cells[x][y];
                const player = roster[playerId];
                const label = String.fromCharCode(65 + y) + (x + 1);
                const arrested = Boolean(player && game_logic.arrested?.includes(playerId));
                const self = Boolean(player && playerId === main_crypto.public_key);
                const playerName = player?.name || t('Player');
                const occupant = player ? playerName + (self ? ' ' + t('(you)') : '') + (arrested ? t(', arrested') : '') : t('empty');
                if (cell.dataset.playerId !== (player ? playerId : undefined)) {
                    cell.querySelector('.cell-content')?.remove();
                    cell.classList.remove('is-dead', 'is-shot', 'is-voted', 'arrest-enter', 'moving', 'signalling');
                    cell.style.removeProperty('--player-accent');
                }
                cell.dataset.label = `${label}: ${occupant}`;
                cell.setAttribute('aria-label', cell.dataset.label);
                cell.classList.toggle('cell-self', self);
                cell.classList.toggle('is-arrested', arrested);
                cell.classList.toggle('player-sync', Boolean(player && playerId === synced));
                cell.tabIndex = player ? 0 : -1;
                if (!player) {
                    delete cell.dataset.playerId;
                    cell.removeAttribute('title');
                    continue;
                }
                cell.dataset.playerId = playerId;
                cell.title = cell.dataset.label;
                if (Number.isInteger(player.color)) cell.style.setProperty('--player-accent', `var(--player-${player.color % 14})`);
                let token = tokens.get(playerId);
                if (!token) {
                    characterSprites.preloadWalk(player.avatar);
                    cell.insertAdjacentHTML('beforeend', `<span class="cell-content" aria-hidden="true">
                        <span class="cell-piece">
                            <span class="cell-avatar-shadow"></span>
                            <span class="cell-avatar">${characterSprites.markup(player.avatar, true)}<span class="emoji-span board-reaction"></span></span>
                        </span>
                        <span class="cell-name"></span>
                    </span>`);
                    token = cell.querySelector('.cell-content');
                }
                if (token.parentElement !== cell) cell.appendChild(token);
                const name = token.querySelector('.cell-name');
                const caption = self ? t('You') : playerName;
                if (name.textContent !== caption) name.textContent = caption;
            }
        }
        if (focusedPlayer && focused.dataset.playerId !== focusedPlayer) {
            board.querySelector(`[data-player-id="${CSS.escape(focusedPlayer)}"]`)?.focus({preventScroll: true});
        }
        const settings = game_logic.game_settings;
        this.highlightCells([], 'danger_zone', false);
        if (game_logic.dz_cell) {
            this.highlightCells(game_functional.buildRange(game_logic.dz_cell, settings.danger_zone_range, settings.danger_zone_type), 'danger_zone');
        }
        if (this.boardPick) this.renderBoardPick(board);
    }

    playBoardDecision(playerId) {
        if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        const cell = document.querySelector(`#gameBoard [data-player-id="${CSS.escape(playerId)}"]`);
        const sprite = cell?.querySelector('.character-sprite');
        if (!sprite || sprite.dataset.motion) return;
        const finish = event => {
            if (event.animationName !== 'character-hop') return;
            sprite.removeEventListener('animationend', finish);
            sprite.removeEventListener('animationcancel', finish);
            if (sprite.dataset.motion === 'signal') delete sprite.dataset.motion;
            cell.classList.remove('signalling');
        };
        sprite.addEventListener('animationend', finish);
        sprite.addEventListener('animationcancel', finish);
        cell.classList.add('signalling');
        characterSprites.signal(sprite);
    }

    async updateGameBoard({moves, overlay, votes = false, effects = {}, remove} = {}) {
        const board = document.getElementById('gameBoard');
        if (!board) return;
        const at = (x, y) => board.querySelector(`[data-x="${x}"][data-y="${y}"]`);
        if (remove) {
            this.renderGameBoard();
            return;
        }
        const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden;
        const animations = [];
        if (moves) {
            // Board-local offsets keep the travel path aligned with the perspective transform.
            const positions = reduced ? [] : moves.flatMap(move => {
                const cell = at(move.fromX, move.fromY);
                return cell ? [[move, cell.offsetLeft, cell.offsetTop]] : [];
            });
            this.renderGameBoard();
            for (const [move, left, top] of positions) {
                const cell = at(move.toX, move.toY);
                const token = cell?.querySelector('.cell-content');
                if (!token?.animate) continue;
                cell.classList.add('moving');
                const sprite = token.querySelector('.character-sprite');
                characterSprites.walk(sprite, move.toX - move.fromX, move.toY - move.fromY);
                const timing = {duration: 1450, easing: 'cubic-bezier(.28, .23, .68, .87)'};
                animations.push(token.animate([
                    {transform: `translate(${left - cell.offsetLeft}px, ${top - cell.offsetTop}px)`},
                    {transform: 'translate(0, 0)'}
                ], timing).finished.catch(() => {}).finally(() => {
                    delete sprite.dataset.motion;
                    cell.classList.remove('moving');
                }));
            }
        }
        const marks = Object.entries(effects).flatMap(([kind, ids]) => ids.filter(Boolean).flatMap(id => {
            const cell = board.querySelector(`[data-player-id="${CSS.escape(id)}"]`);
            return cell ? [{kind, x: cell.dataset.x, y: cell.dataset.y}] : [];
        }));
        if (overlay || marks.length) {
            this.boardResultRound = game_logic.current_round;
            this.renderBoardResult(board, {overlay, votes, marks});
        }

        // Keep the vote outcome visible before the next phase, including when all players abstain.
        if (votes) animations.push(new Promise(resolve => setTimeout(resolve, 2400)));
        else if (!document.hidden && (marks.length || (overlay && board.querySelector('.cell-status')))) {
            const duration = marks.some(({kind}) => kind === 'mafia' || kind === 'danger') ? 1750 : 1500;
            animations.push(new Promise(resolve => setTimeout(resolve, reduced ? 350 : duration)));
        }
        await Promise.all(animations);
        board.querySelectorAll('.cell-fx').forEach(effect => effect.remove());
        board.querySelectorAll('.arrest-enter, .is-saved').forEach(cell => cell.classList.remove('arrest-enter', 'is-saved'));
    }

    renderBoardResult(board, {overlay, votes, marks = []}) {
        if (overlay) {
            board.querySelectorAll('.cell-status, .cell-votes, .effect-voted').forEach(badge => badge.remove());
            for (const cell of board.children) {
                cell.classList.remove('is-voted');
                cell.removeAttribute('aria-description');
                const sum = overlay[cell.dataset.x]?.[cell.dataset.y] || 0;
                if (!sum) continue;
                const badge = document.createElement('span');
                if (votes) {
                    badge.className = 'cell-votes';
                    badge.setAttribute('aria-hidden', 'true');
                    badge.style.setProperty('--vote-columns', Math.min(sum, 7));
                    for (let i = 0; i < sum; i++) badge.appendChild(document.createElement('span'));
                    cell.setAttribute('aria-description', t(sum === 1 ? '1 vote' : 'Votes: {count}', {count: sum}));
                } else {
                    const actions = [
                        [Math.floor(sum / 100000), '🛡️', 'Protections: {count}'],
                        [Math.floor(sum % 100000 / 10000), '⚔️', 'Attacks: {count}'],
                        [Math.floor(sum % 10000 / 100), '🚩', 'Arrest votes: {count}']
                    ].filter(([count]) => count > 0);
                    if (!actions.length) continue;
                    badge.className = 'cell-status';
                    badge.setAttribute('aria-hidden', 'true');
                    for (const [count, icon] of actions) {
                        const status = document.createElement('span');
                        status.textContent = count > 1 ? icon + count : icon;
                        badge.appendChild(status);
                    }
                    cell.setAttribute('aria-description', actions.map(([count, , label]) => t(label, {count})).join('. '));
                }
                badge.classList.add('result-enter');
                cell.appendChild(badge);
            }
        }
        for (const {kind, x, y} of marks) {
            const cell = board.querySelector(`[data-x="${x}"][data-y="${y}"]`);
            if (!cell) continue;
            if (kind === 'arrested') {
                cell.classList.add('is-arrested', 'arrest-enter');
                continue;
            }
            const fatal = kind === 'mafia' || kind === 'danger';
            if (fatal || kind === 'voted') {
                const sprite = cell.querySelector('.character-sprite');
                if (sprite) delete sprite.dataset.motion;
                cell.classList.add(fatal ? 'is-dead' : 'is-voted');
                if (kind === 'mafia') cell.classList.add('is-shot');
            }
            const badge = document.createElement('span');
            badge.className = `cell-effect cell-fx effect-${kind}`;
            badge.setAttribute('aria-hidden', 'true');
            if (kind === 'voted') badge.textContent = '🪓';
            if (kind === 'saved') cell.classList.add('is-saved');
            if (fatal) {
                const skull = document.createElement('span');
                skull.className = 'cell-effect effect-dead result-enter';
                skull.setAttribute('aria-hidden', 'true');
                skull.textContent = '☠️';
                cell.appendChild(skull);
            }
            cell.appendChild(badge);
        }
    }

    gameButtons() {
        document.getElementById('players_actions').insertAdjacentHTML('beforebegin', `
            <div class="board-controls" id="game_btns_panel">
                <p id="game_buttons_status" role="status">${t("Waiting for players…")}</p>
                <div id="move_legend" hidden>
                    <span class="mark-move">${t('Available move')}</span>
                    <span class="mark-danger">${t('Danger zone')}</span>
                    <span class="mark-selected">${t('Selected cell')}</span>
                </div>
                <div class="game-btns-panel">
                    <div class="pick-action hidden" id="action_choice"><button type="button" class="pick-btn pick-btn-confirm"></button></div>
                    <div class="pick-action hidden" id="suspicion_choice"><button type="button" class="pick-btn">${t("Vote to arrest")}</button></div>
                    <div class="pick-action hidden" id="pass_choice"><button type="button" class="pick-btn pick-btn-pass"></button></div>
                </div>
            </div>`);
    }

    votePick(coordinates, mode, actionArea) {
        this.pickResolve?.(null);
        const status = document.getElementById('game_buttons_status');
        if (mode === 'move' && game_logic.arrested?.includes(main_crypto.public_key)) {
            status.textContent = t("You are arrested and cannot move this round.");
            return Promise.resolve(null);
        }
        const controller = new AbortController();
        const {signal} = controller;
        const pass = document.getElementById('pass_choice');
        const confirm = document.getElementById('action_choice');
        const arrest = document.getElementById('suspicion_choice');
        const role = game_logic.my_role_text;
        const arrestThreshold = game_logic.game_settings.suspicion;
        const canArrest = mode === 'action' && arrestThreshold > 0;
        const primary = {move: 'Move', vote: 'Vote to eliminate', action: {Mafia: 'Attack', Doctor: 'Protect'}[role]}[mode];
        const hint = {
            Move: 'Choose the square you want to move to.',
            'Vote to eliminate': 'Choose who you want to vote out of the match.',
            Attack: canArrest ? 'Choose a player to attack or vote to arrest.' : 'Choose a player to attack.',
            Protect: canArrest ? 'Choose a player to protect from the Mafia or vote to arrest.' : 'Choose a player to protect from the Mafia.'
        }[primary] || 'Choose a player to vote to arrest.';
        const emptyHint = {
            move: 'No moves available. Choose Stay.',
            vote: 'No players to vote for. Choose Abstain.',
            action: primary || canArrest ? 'No other players in range. Choose Pass.' : 'Arrests are disabled. Choose Pass.'
        }[mode];
        arrest.firstElementChild.textContent = t('Vote to arrest ({count} required)', {count: arrestThreshold});
        confirm.firstElementChild.textContent = primary ? t(primary) : '';
        pass.firstElementChild.textContent = t({move: 'Stay', action: 'Pass', vote: 'Abstain'}[mode]);
        pass.classList.remove('hidden');
        const pick = {
            mode, primary, canArrest, hint, emptyHint,
            coordinates: new Set(primary || canArrest ? coordinates.map(([x, y]) => `${x},${y}`) : []),
            area: primary || canArrest ? actionArea : null,
            selected: null
        };
        this.boardPick = pick;
        this.updateTimer();
        this.renderBoardPick(document.getElementById('gameBoard'));
        const pickTimer = setInterval(() => {
            if (Date.now() >= game_logic.phaseDeadline) this.pickResolve?.(null);
        }, 100);
        const finish = (value) => this.pickResolve?.(value);
        this.pickPromise = new Promise(resolve => {
            this.pickResolve = (value) => {
                clearInterval(pickTimer);
                controller.abort();
                this.pickResolve = null;
                this.boardPick = null;
                this.updateTimer();
                this.renderBoardPick(document.getElementById('gameBoard'));
                for (const control of [pass, confirm, arrest]) control.classList.add('hidden');
                status.textContent = t("Waiting for players…");
                resolve(value);
            };
        });
        pass.addEventListener('click', () => finish(null), {signal});
        const finishPicked = sa => {
            const cell = document.querySelector('#gameBoard .cell[aria-pressed="true"]');
            if (cell) finish({x: Number(cell.dataset.x), y: Number(cell.dataset.y), sa});
        };
        confirm.addEventListener('click', () => finishPicked(mode === 'vote' ? '100' : mode === 'action' ? 'M' : undefined), {signal});
        arrest.addEventListener('click', () => finishPicked('100'), {signal});
        document.getElementById('center_panel').addEventListener('click', event => {
            const cell = event.target.closest('#gameBoard .cell[aria-pressed]');
            if (!cell) return;
            pick.selected = `${cell.dataset.x},${cell.dataset.y}`;
            this.renderBoardPick(cell.parentElement);
        }, {signal});
        return this.pickPromise;
    }

    renderBoardPick(board) {
        if (!board) return;
        const pick = this.boardPick;
        const legend = document.getElementById('move_legend');
        if (legend) legend.hidden = pick?.mode !== 'move' || !pick.coordinates.size;
        this.highlightCells([], 'action-area', false);
        if (pick?.area) this.highlightCells(pick.area, 'action-area');
        for (const cell of board.children) {
            const coordinate = `${cell.dataset.x},${cell.dataset.y}`;
            const available = pick?.coordinates.has(coordinate) && (pick.mode === 'move' || Boolean(cell.dataset.playerId));
            const selected = Boolean(available && pick.selected === coordinate);
            for (const mode of ['move', 'action', 'vote']) {
                cell.classList.toggle(`hl-${mode}`, Boolean(available && pick.mode === mode));
            }
            cell.classList.toggle('hl-selected', selected);
            cell.tabIndex = available || cell.dataset.playerId ? 0 : -1;
            if (available) cell.setAttribute('aria-pressed', selected);
            else cell.removeAttribute('aria-pressed');
        }
        if (!pick) return;
        const selected = board.querySelector('.cell[aria-pressed="true"]');
        const status = document.getElementById('game_buttons_status');
        document.getElementById('action_choice').classList.toggle('hidden', !selected || !pick.primary);
        document.getElementById('suspicion_choice').classList.toggle('hidden', !selected || !pick.canArrest);
        if (!selected) {
            pick.selected = null;
            status.textContent = t(board.querySelector('.cell[aria-pressed]') ? pick.hint : pick.emptyHint);
            return;
        }
        if (pick.mode === 'move') {
            const square = String.fromCharCode(65 + Number(selected.dataset.y)) + (Number(selected.dataset.x) + 1);
            status.textContent = t(selected.classList.contains('hl-danger_zone')
                ? 'Move to {square}? This square is in the danger zone.' : 'Move to {square}?', {square});
        } else {
            const options = {target: selected.dataset.label, action: t(pick.primary || 'Vote to arrest')};
            status.textContent = t(pick.primary && pick.canArrest
                ? '{target} — choose “{action}” or vote to arrest.'
                : '{target} — confirm with “{action}”.', options);
        }
    }

    highlightCells(coordinates, type, on = true) {
        const board = document.getElementById('gameBoard');
        if (!board || !type) return;
        const cls = `hl-${type}`;
        const cells = coordinates?.length
            ? coordinates.map(([x, y]) => board.querySelector(`.cell[data-x="${x}"][data-y="${y}"]`))
            : (on ? [] : board.querySelectorAll(`.${cls}`));
        for (const cell of cells) {
            if (!cell) continue;
            cell.classList.toggle(cls, on);
            if (type === 'danger_zone') cell.setAttribute('aria-label', cell.dataset.label + (on ? ` · ${t('Danger zone')}` : ''));
        }
    }
}
