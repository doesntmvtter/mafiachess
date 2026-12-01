# MafiaChess

**MafiaChess** is a multiplayer hidden-role game with simultaneous moves on an 8×8 board. It supports 4 to 14 players. Each player controls a piece with a movement range and receives a secret role. Civilians try to identify the Mafia and survive. The danger zone is recalculated each round.

Play in a browser or as a Telegram Mini App. Players connect over WebRTC. Each client verifies the role deal, receives moves, and computes the match result under the same rules. The server manages rooms and helps establish connections.

[Play in your browser](https://46.8.127.228/) · [Open the Telegram bot](https://t.me/mafiachessbot)

[Quick start](#quick-start) · [Game rules](#game-rules) · [P2P](#network-and-p2p) · [Cryptography](#cryptographic-protocol) · [Deployment](#deployment) · [Tests](#tests)

## Quick start

Use **Node.js 24** with npm to run the game, Telegram bot, and tests. The web server also supports Node.js 20.19 and later in the 20.x series, and Node.js 22.12 or later. The frontend is served directly, and the application uses embedded SQLite.

```sh
npm ci
npm start
```

Open [http://localhost:3000](http://localhost:3000). The server exposes a health check at [`/healthz`](http://localhost:3000/healthz).

1. Set a password for the local browser profile. The game generates a player ID. To restore the profile in a different browser, use the private key available from the profile menu.
2. Create a room and share its link or room ID. The host can also invite an online player by player ID. Accepting an invitation grants access to a password-protected room without requiring the password.
3. Wait for guests to connect to every participant and select **Ready**. The host can then start the match. To test on one machine, use four browser profiles with distinct keys. Use a shared HTTPS URL to play across devices.

The interface is available in English and Russian. The game includes text chat, voice chat, reactions, animated characters, and four themes. The browser measures voice activity locally and highlights the speaker in the player list and on the board.

## Game rules

Room settings include player capacity, the number of Mafia members (1–2) and Doctors (0–2), shapes and ranges for movement, actions, and the danger zone, the arrest threshold, choice and discussion timers, and the round limit. Shapes include diamond, square, knight, bishop, rook, and queen. The knight always follows the chess knight's 2×1 pattern.

A match needs at least four players with one Mafia member, or at least five with two.

| Role | Goal and actions |
| --- | --- |
| Civilian | Plays for the civilians. Can vote to arrest a player within action range when arrests are enabled. |
| Doctor | Plays for the civilians. Can protect another player from a Mafia attack for the current round or vote to arrest. |
| Mafia | Can attack another player or vote to arrest. With two Mafia members, they identify each other and get a private chat tab. |

After the role deal, each round has three phases.

1. **Danger zone and movement.** The game highlights the danger zone. Players simultaneously choose a destination or stay in place. If several players target the same square, the closest player by Manhattan distance takes priority. Ties favor the starting square closest to column A, then to row 1. Players can swap squares. A chain of moves is blocked when it reaches a piece that stays in place. Anyone left in the danger zone after movement resolves is eliminated.
2. **Actions.** Each player chooses one available action on a target in range or skips. Doctor protection applies before Mafia attacks. If several unprotected players are attacked, only the first in board order is eliminated. The board is scanned from row 1 to row 8 and from A to H within each row. Every survivor who reaches the arrest threshold skips their next move. A threshold of zero disables arrests.
3. **Discussion and voting.** Players discuss the round and vote to eliminate one player or abstain. The player with the most votes is eliminated. A tie for first place or an empty vote leaves everyone in play.

**The Mafia wins** when its members make up at least half the survivors. **The civilians win** when every Mafia member has been eliminated, or when the round limit is reached before the Mafia wins. Set the limit to `0` to play until either side wins.

## Network and P2P

```mermaid
flowchart LR
    S["Node.js · Express · Socket.IO"]
    A["Client A · room host"]
    B["Client B"]
    C["Client C"]
    S -.- A
    S -.- B
    S -.- C
    A --- B
    A --- C
    B --- C
```

Dotted lines show which clients can reach the signaling server. Solid lines show the WebRTC game connections. Once in a room, the host keeps a persistent Socket.IO connection. Guests close their sockets as soon as the game channel to the host opens. A guest reconnects temporarily to recover that channel or fetch fresh TURN credentials. A full mesh with `n` players has `n × (n − 1) / 2` connections, up to 91 for 14 players. Each client maintains up to 13 peer connections.

- **Server.** Serves the web client, keeps rooms and sessions, validates authentication, invitations, and room settings, and signs match starts and host transfers. Socket.IO carries SDP and ICE during initial connection to the host and when that connection needs recovery. Guests can exchange SDP and ICE through the host's game channels.
- **Clients.** Exchange game packets, proofs, chat, and reactions over `RTCDataChannel`. Voice uses the WebRTC media channel. The host manages the lobby and starts the match. After the start, every participant computes the board state locally. Clients can request missing messages and recover individual peer connections. [WebRTC Data Channels, RFC 8831](https://www.rfc-editor.org/rfc/rfc8831.html)
- **TURN.** Relays traffic between peers when a direct route fails. WebRTC game channels retain DTLS protection through a relay. [WebRTC Security Architecture, RFC 8827](https://www.rfc-editor.org/rfc/rfc8827.html)

### Route selection

Clients start with the `all` ICE policy. The browser tests direct candidates, including addresses discovered through STUN. Guests exchange SDP through the host's WebRTC channels. If no answer arrives within 8 seconds in the lobby, the initiator retries the same ICE stage and asks the host to direct the pair to the signaling server. Both guests temporarily open Socket.IO. A guest closes the socket after the channel opens or its attempt times out, once the guest's other recoveries have finished. After SDP arrives, a direct channel gets another 4 seconds to open. If it stays closed, the initiator tries the primary TURN server, then any configured fallback. Those stages give the channel 6 and 8 seconds, respectively. [ICE, RFC 8445](https://www.rfc-editor.org/rfc/rfc8445.html) · [TURN, RFC 8656](https://www.rfc-editor.org/rfc/rfc8656.html)

An established channel in state `disconnected` gets up to 1.5 seconds to recover on its own. If the channel is open again when a recovery request arrives, the initiator sends a probe and waits up to 3 seconds for a response. A successful round trip keeps the existing channel in use. After two drops of a direct channel in 45 seconds, the pair starts recovery with TURN. If a relay channel drops again, recovery starts at the same relay tier.

During a regular attempt, the browser selects an ICE pair based on connectivity checks. When an established TURN/UDP path drops, the affected peer limits its next attempt at the same tier to TCP and TLS addresses when available. The other peer selects its own transport independently. The restriction persists through credential refreshes and `restartIce()`. If the restricted attempt receives SDP and the channel stays closed, the peer retries once with the full address list at the same tier, then proceeds to the next configured tier. A missing SDP answer triggers another signaling attempt. Lobby recovery with TURN has a total budget of 75 seconds. For diagnostics, `ICE route` records the selected local candidate's `relayProtocol` when the channel opens, when the ICE pair changes, and before recovery. The log shows `unknown` when the browser omits the transport. [W3C ICE candidate statistics](https://www.w3.org/TR/webrtc-stats/#dom-rtcicecandidatestats-relayprotocol)

To investigate a failure, collect reports from both browsers. `RTC` entries record a shared SDP trace ID, the local connection number, ICE and DataChannel states, the signaling path, and the probe result. The server includes the same ID when it logs SDP forwarding through Socket.IO. Error `701` indicates that the candidate server was unreachable during gathering. To narrow down the cause, check for DNS, TLS, or authentication errors and look for a relay candidate.

When an established channel to the host drops, the guest temporarily reconnects to Socket.IO and requests recovery. If the host's signaling connection is unavailable, the server reserves the host's lobby position for 15 seconds and returns `host_signaling_offline`. The guest retries within the recovery budget. If the server's deadline passes, the client logs `host signaling deadline` with the same event ID as the server. Reports also record page visibility, connectivity changes, and Telegram Mini App activity.

### Match recovery

When WebRTC drops, the client tries to reconnect to the affected peer. To recover after a page reload, the browser keeps a phase checkpoint, the player's outgoing packets, and the data needed to reveal their own move in IndexedDB. A recovering player requests state from the other clients, selects an agreed checkpoint, and verifies the available packet signatures. During choice phases, the client uses the time remaining reported by peers when enough reports agree.

If guests lose links to each other and to the host at the same time, they first restore their channels to the host. The host combines recovery requests for the same pair, chooses the later of the two requested ICE stages, and contacts the initiator once both guests are available. The request remains valid for one minute after the most recent request.

In the lobby, a guest checks two-way communication with every participant and sends a readiness request to the host. The host confirms it for the current roster and broadcasts the confirmation. The guest displays **Ready** after receiving it. The `RTC` log records requests, confirmations, roster mismatches, and timing rejections. At sign-in, clients synchronize the clock used for signed packets with the signaling server. Log timestamps use UTC with a `Z` suffix.

The server returns the signed match start to the host, who sends it to guests over WebRTC. If a lobby guest disconnects, the host allows up to 75 seconds for recovery when TURN is configured, or 20 seconds without TURN. If the channel stays closed, the host asks the server to remove the guest and distributes the update to the other players. During a match, the game protocol confirms eliminations caused by connection loss.

A single server process stores rooms and sessions in memory. Restarting it clears those rooms and sessions. Browser checkpoints can restore game state within an existing room. After the match, the server reopens the lobby when a strict majority of room members reports the same result. Guests forward their signed results through the host, and the server verifies each participant's signature.

## Cryptographic protocol

### Profiles, authentication, and signatures

A player's ID is their compressed **secp256k1** public key. For browser profiles, the private key is encrypted before it is stored in IndexedDB. The browser derives the encryption key from the password with **PBKDF2-HMAC-SHA-256**, 200,000 iterations, and a random 16-byte salt. Encryption uses **AES-256-GCM** with a random 12-byte IV. The browser handles the profile password locally.

When a client connects to Socket.IO, the server issues a random one-time challenge. The client signs it together with its player ID, client instance ID, and session replacement flag. The server verifies the ECDSA signature and issues a session token. Match starts and host changes carry signatures from the server key. For each game packet, the client signs a SHA-256 digest that covers the message type, sender, name, timestamp, context identifiers, and payload. For game phases, the context includes the match, round, phase, and step. Restartable phases also include the active roster.

### Dealing hidden roles

Browsers build the same deck from the agreed role counts. Each role is encoded as a point `mG` on secp256k1, where `G` is the generator. Civilians use `m = 100`, Mafia members `10,000`, and Doctors `100,000`.

1. The participants' public keys are added to form the joint key `P = Σ Pᵢ`. **EC ElGamal** encrypts a card as `(rG, mG + rP)` with a random `r`.
2. Participants take turns shuffling and re-encrypting the deck. To re-encrypt a card, the client adds an encryption of the identity point with fresh randomness. A shuffle proof verifies that the output deck is a permutation and re-encryption of the input deck. The implementation uses a Terelius–Wikström-style scheme with challenges derived by hashing the transcript. The client keeps its permutation private. [Terelius and Wikström, *Proofs of Restricted Shuffles*](https://www.diva-portal.org/smash/get/diva2%3A808396/FULLTEXT01.pdf)
3. The decryption share for the first ciphertext component `C₁` is `Dᵢ = xᵢC₁`, where `xᵢ` is the player's private key. A **Chaum–Pedersen** proof verifies that `Pᵢ = xᵢG` and `Dᵢ = xᵢC₁` use the same secret scalar. Each player keeps their own share for their own card and reveals the role locally after gathering the other shares.

### Mafia identification

In a match with two Mafia members, every player generates an ephemeral key pair for that match. The temporary public keys are shuffled under encryption and revealed as an anonymous list. An encrypted aggregate vote identifies which temporary keys belong to the Mafia. The Mafia members then derive a shared secret with **ECDH** and authenticate each other with **HMAC-SHA-256** tags bound to the match, the temporary key index, and the sender. The other clients send random tags. Messages from the Mafia chat tab go only to the verified ally over the existing WebRTC channel.

### Move commitments and secret voting

| Mechanism | What is verified and revealed |
| --- | --- |
| **Commit–reveal** for movement and the danger zone | A player first publishes a SHA-256 hash of their coordinates and a random 32-byte salt. After committing, players reveal the coordinates and salt, and clients check the original hash. The danger-zone center is found by adding the revealed coordinates modulo 8 on each axis. |
| **Encrypted vector** for actions and votes | The phase rules determine eligible targets. For each eligible position, an OR proof verifies that the ciphertext satisfies one of the permitted branches. A neutral entry is encoded as `1`, a regular vote as `100`, and a special action uses the player's own encrypted role card. When there are multiple eligible positions, a sum proof limits the ballot to one selected action or to neutral entries throughout. |
| **Tally per target** | EC ElGamal supports component-wise addition of ciphertexts. Participants verify the proofs and decrypt the aggregate with the active players' shares. Clients look up the resulting point in a table of valid sums. The same mechanism counts surviving Mafia members by adding their role contributions. |

### Consensus and trust model

For a game packet, the protocol collects confirmations of the same SHA-256 hash from a strict majority of **the other active players**. Results for individual phases, including movement and voting, use a strict majority of **the full active roster**. A participant can request the original packet by hash or the signed phase votes they missed. When the protocol confirms an elimination due to connection loss, restartable phases can recompute their results with the updated roster. The quorum agrees on the inputs. Aggregate decryption still requires shares for all keys included in the current joint key.

Players trust the site that delivers the client code and the server's public key. The server sees participant identities and signaling metadata. Confirmations are bound to known participants. Revealed moves, target lists, and aggregate results can indirectly disclose information about individual choices. Availability depends on who remains in the match and which links are open. This protocol is specific to MafiaChess. Independent cryptographic audit status is undocumented in this repository.

## Deployment

For public play, run Node.js behind an HTTPS reverse proxy that supports WebSocket upgrades for `/socket.io/`. Keep the data directory outside the release directory so it survives deployments. Set a persistent `SERVER_SECRET_KEY` to keep the signature verification key stable across restarts. Deploy server updates between matches.

### Telegram Mini App and avatar shop

1. Register a bot through BotFather. Set `TELEGRAM_APP_URL` to the public HTTPS address of the game for the bot process.
2. Pass the same `TELEGRAM_BOT_TOKEN` and path to a shared SQLite database to both processes on the same host. Start the web server with `npm start` and the bot with `npm run start:bot`. The bot uses long polling, which requires a token with its webhook cleared.
3. Send `/start` in a private chat with the bot. The menu provides access to the Mini App, the rules, and the standard browser version. Set `TELEGRAM_MINI_APP_LINK` if you use direct links to the Mini App. [Telegram Mini Apps documentation](https://core.telegram.org/bots/webapps)

The server verifies Telegram `initData` with HMAC and binds the profile to the Telegram account ID. A linked account can sign in without a game password. The encrypted backup is stored in Telegram CloudStorage. The key used to unlock it and the player binding are stored in SQLite, so restoring the backup requires that database.

The shop creates invoices in Telegram Stars. The bot verifies the buyer, currency, and amount during `pre_checkout_query`, then grants access after `successful_payment`. Repeated delivery of a payment event is idempotent. Access is tied to the Telegram account. When a player creates or joins a room, the server checks whether that account owns the selected premium avatar and falls back to the standard Knight whenever ownership cannot be verified. Robot and Little Demon cost 25 Stars each, Black Cat and Monkey cost 50 each, Penguin and Shiba Inu cost 75 each, and Pepe and Clown cost 100 each. Wolf and Crystal Alien are free. Use `/paysupport` for payment help. [Telegram Stars for digital goods](https://core.telegram.org/bots/payments-stars)

### Self-hosted coturn

Set `WEBRTC_TURN_URLS` to a comma-separated list of coturn listeners. If the list contains only plain UDP addresses, the application also offers TCP on the same ports. Enable TCP on the corresponding coturn listeners. Specify TLS addresses explicitly. The example includes UDP, TCP, and TLS.

```text
turn:turn.example.com:3478?transport=udp,turn:turn.example.com:3478?transport=tcp,turns:turn.example.com:443?transport=tcp
```

Enable `use-auth-secret` in coturn and set `static-auth-secret` to the same value as `WEBRTC_TURN_SECRET`. The game issues temporary credentials valid for 6 hours to authenticated clients. For `turns:`, configure a certificate and a TLS port. Open the listener ports and the UDP relay port range specified in the coturn configuration. If coturn runs behind NAT, configure the corresponding external address. [Example coturn configuration](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf)

### Environment variables

| Variable | Purpose |
| --- | --- |
| `HOST`, `PORT` | HTTP bind address and port. The default port is `3000`. With a proxy on the same host, bind to `127.0.0.1`. |
| `SERVER_SECRET_KEY` | Hex-encoded secp256k1 server private key. The process generates a temporary key when the variable is omitted. |
| `WEBRTC_ICE_SERVERS` | JSON array of `RTCIceServer` objects. STUN entries are included in the public configuration. TURN entries supplied here serve as fallbacks. |
| `WEBRTC_TURN_URLS`, `WEBRTC_TURN_SECRET` | Comma-separated primary TURN addresses and a shared secret of at least 32 characters. |
| `WEBRTC_TURN_SERVERS` | JSON array of fallback TURN servers with `urls`, `username`, and `credential`. The server uses `data/turn-servers.json` if the variable is omitted and that file exists. |
| `TELEGRAM_BOT_TOKEN` | Bot token. The web server uses it to verify Mini App sign-in, and the bot uses it for the Bot API. |
| `TELEGRAM_APP_URL` | Public HTTPS URL of the game, used by the bot. |
| `TELEGRAM_MINI_APP_LINK`, `TELEGRAM_BOT_USERNAME` | Direct Mini App link or bot username for room invitations. If both are omitted, invitation links point to the game website. |
| `AVATAR_SHOP_FILE` | Path to the shared SQLite database. Defaults to `data/avatar-shop.sqlite`. |
| `TELEGRAM_PAYMENT_SUPPORT_URL` | Optional HTTPS support URL for `/paysupport`. |
| `VPN_REFERRAL_URL` | URL of the VPN service menu item. Defaults to a RaketaVPN referral link. An empty value hides the item. |
| `BUG_REPORTS_FILE`, `BUILD_ID` | Bug report log path and build identifier. Defaults to `data/bug-reports.ndjson` and the package version. |
| `PLAYER_STATS_FILE` | SQLite database path for player activity. Defaults to `data/player-stats.sqlite`. |

### Data and diagnostics

- **IndexedDB** stores the player profile and current match checkpoint. **SQLite** stores Telegram account bindings and purchases. **Telegram CloudStorage** holds encrypted profile backups.
- **Bug reports** may contain recent console messages, the game version, and game state. Both the client and the server redact recognizable sensitive strings. Players can turn off automatic reports in the report form. The log is stored outside `public/`.
- The interactive server console supports `help`, `status`, `rooms`, and `stop`. The `/rtc-check.html` page tests a channel inside one browser using the public STUN configuration. The `ICE route` log entry shows the candidate types in the selected pair. A `relay` candidate indicates that TURN is in use. The `peer closed` entry records the time, reason, stage, and preceding connection state.

### Player statistics

On a server running Node.js 22.12 or later, `npm run stats -- 30` reports unique players since tracking began and daily counts for the selected period. Telegram Mini App users are counted by verified account ID, and browser players by their public profile key. Repeat sign-ins on the same platform are deduplicated. Daily activity is based on successful sign-ins during each Moscow calendar day and sums both platform counts.

The database stores HMAC digests of player identifiers outside `public/`. The report is available from the server console.

## Source layout

| File | Responsibility |
| --- | --- |
| [`server.js`](server.js) and [`public-config.js`](public-config.js) | HTTP, Socket.IO, sessions, rooms, game settings, `/config.js`, and TURN credentials. |
| [`public/main.js`](public/main.js) and [`public/game-rules.js`](public/game-rules.js) | Match lifecycle, phases, recovery, board geometry, collision resolution, and scoring. |
| [`public/crypto.js`](public/crypto.js) and [`public/consensus.js`](public/consensus.js) | Keys, signatures, EC ElGamal, proofs, quorums, and packet recovery. |
| [`public/p2p.js`](public/p2p.js) and [`public/signaling.js`](public/signaling.js) | WebRTC, game and voice channels, signaling, and connection recovery. |
| [`public/ui.js`](public/ui.js), [`public/locale.js`](public/locale.js), and [`public/avatars.js`](public/avatars.js) | Interface, translations, and avatar animations. |
| [`public/telegram-mini-app.js`](public/telegram-mini-app.js), [`telegram-bot.js`](telegram-bot.js), and [`avatar-shop.js`](avatar-shop.js) | Telegram sign-in, cloud profile backups, bot menu, and purchases. |
| [`public/bug-reports.js`](public/bug-reports.js) and [`bug-report-store.js`](bug-report-store.js) | Bug report collection, redaction, and storage. |
| [`player-stats.js`](player-stats.js) | Unique players, daily sign-ins, and private statistics reports. |

## Tests

```sh
npm test
npm run test:browser
```

The first command tests game rules, consensus, UI logic, bot behavior, and payment handling. The second runs a local server with isolated Chrome clients. It defaults to Google Chrome on Windows and `chromium` on other platforms. Set `MAFIA_CHROME_PATH` to override the browser path, or `MAFIA_TEST_PORT` to override the port.

| `MAFIA_TEST_SCENARIO` | Coverage |
| --- | --- |
| `recovery` (default) | Lobby, recovery after a match reload, timer restoration, host transfer, and a second match. |
| `simultaneous` | Concurrent joins, late lobby roster updates, guest removal and rejoin, and recovery when the initiator reconnects last. |
| `lobby-signaling` | Dropped SDP between guests, temporary signaling sockets for the affected pair, recovery after a lost host link, and socket cleanup. |
| `flapping` | Two direct connection drops, fallback to TURN, readiness reset, and guest recovery through the host. Requires a TURN server. |
| `telegram` | Sign-in, profile migration, and invitations through a simulated Telegram Mini App. |
| `mafia` | Connection recovery, Mafia identification, and private Mafia chat. Set `MAFIA_TEST_PLAYERS=6`. |
| `switch`, `handoff`, `drop`, `loss` | Switching rooms, host departure mid-match, missing voting data, and lost messages. |
| `metrics` | Runs a match and records traffic and phase durations. |

To test TURN in isolation, set `MAFIA_TEST_RELAY_ONLY=1` and supply TURN settings. Set `MAFIA_TEST_TURN_STAGE=primary` to test the primary relay, or `fallback` to test the transition when the primary relay is unavailable. Use `MAFIA_TEST_TURN_TLS_ONLY=1` with `primary` to test TLS relaying.

To test a network that blocks UDP, supply only TCP TURN addresses and set `MAFIA_TEST_RELAY_ONLY=1` and `MAFIA_TEST_RELAY_PROTOCOL=tcp`. The test checks the transport of each participant's selected ICE pair.

To simulate different network restrictions for different participants, use `MAFIA_TEST_RELAY_ONLY=1` and `MAFIA_TEST_PEER_RELAY_PROTOCOLS=udp,tcp,tls,tcp`. The list follows the client launch order. The test checks the selected route and two-way data delivery on each channel.

## Publishing the source

Review the files in the first commit with `git status --short --untracked-files=all`. [`.gitignore`](.gitignore) excludes `data/`, local environment files, dependencies, and common key file formats. Keep Telegram tokens, TURN credentials, private keys, and user data outside the repository. [Importing source code to GitHub](https://docs.github.com/en/migrations/importing-source-code/using-the-command-line-to-import-source-code/adding-locally-hosted-code-to-github)

## Licensing

Code and documentation are released under the [MIT License](LICENSE). Artwork in `public/assets/` and sound in `public/sounds/` are dedicated under [CC0 1.0 Universal](LICENSE-ASSETS.md) to the extent that MafiaChess contributors hold the relevant rights. Third-party assets are governed by their respective license terms.
