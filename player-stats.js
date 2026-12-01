const {createHmac, randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const statsFile = process.env.PLAYER_STATS_FILE || path.join(__dirname, 'data', 'player-stats.sqlite');
const moscowDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit'
});

function openPlayerStats(file = statsFile, {readOnly = false, now = Date.now()} = {}) {
    const {DatabaseSync} = require('node:sqlite');
    if (file !== ':memory:') {
        file = path.resolve(file);
        const relative = path.relative(path.join(__dirname, 'public'), file);
        if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
            throw new Error('PLAYER_STATS_FILE must be outside the public directory.');
        }
        if (!readOnly) {
            fs.mkdirSync(path.dirname(file), {recursive: true});
            fs.closeSync(fs.openSync(file, 'a', 0o600));
        }
    }
    const db = new DatabaseSync(file, {readOnly});
    try {
        db.exec('PRAGMA busy_timeout = 3000');
        if (!readOnly) {
            db.exec(`
                PRAGMA journal_mode = WAL;
                CREATE TABLE IF NOT EXISTS stats_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    key BLOB NOT NULL,
                    started TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS player_visits (
                    day TEXT NOT NULL,
                    platform TEXT NOT NULL CHECK (platform IN ('telegram', 'browser')),
                    visitor TEXT NOT NULL,
                    PRIMARY KEY (day, platform, visitor)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS player_visits_by_visitor ON player_visits (platform, visitor);
            `);
            db.prepare('INSERT OR IGNORE INTO stats_config VALUES (1, ?, ?)').run(randomBytes(32), moscowDate.format(now));
        }
        const {key, started} = db.prepare('SELECT key, started FROM stats_config WHERE id = 1').get();
        const visit = readOnly ? null : db.prepare('INSERT OR IGNORE INTO player_visits VALUES (?, ?, ?)');
        const count = db.prepare('SELECT COUNT(DISTINCT visitor) AS total FROM player_visits WHERE platform = ?');
        const active = db.prepare(`SELECT day, SUM(platform = 'telegram') AS telegram, SUM(platform = 'browser') AS browser
            FROM player_visits WHERE day BETWEEN ? AND ? GROUP BY day`);

        return {
            record(playerId, telegramId, time = Date.now()) {
                const platform = telegramId === null ? 'browser' : 'telegram';
                const visitor = createHmac('sha256', key).update(JSON.stringify([platform, telegramId ?? playerId])).digest('hex');
                visit.run(moscowDate.format(time), platform, visitor);
            },
            report(days = 30, time = Date.now()) {
                const today = moscowDate.format(time);
                const midnight = Date.parse(today);
                const dates = Array.from({length: days}, (_, index) =>
                    new Date(midnight - index * 86400000).toISOString().slice(0, 10)).filter(day => day >= started);
                db.exec('BEGIN');
                try {
                    const rows = dates.length ? active.all(dates.at(-1), today) : [];
                    const byDay = new Map(rows.map(row => [row.day, row]));
                    const daily = dates.map(day => {
                        const {telegram, browser} = byDay.get(day) || {telegram: 0, browser: 0};
                        return {day, telegram, browser, total: telegram + browser};
                    });
                    const totals = {telegram: count.get('telegram').total, browser: count.get('browser').total};
                    return {started, totals, daily};
                } finally {
                    db.exec('ROLLBACK');
                }
            },
            close: () => db.close()
        };
    } catch (error) {
        db.close();
        throw error;
    }
}

if (require.main === module) {
    try {
        const days = Number(process.argv[2] ?? 30);
        if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error('Enter a number of days from 1 to 365.');
        const stats = openPlayerStats(undefined, {readOnly: true});
        try {
            const {started, totals, daily} = stats.report(days);
            console.log(`Unique players since ${started} (Moscow time)`);
            console.table([{Telegram: totals.telegram, Browser: totals.browser}]);
            console.log('Daily unique players (Moscow time)');
            console.table(daily.map(({day, telegram, browser, total}) =>
                ({Date: day, Telegram: telegram, Browser: browser, Total: total})));
        } finally {
            stats.close();
        }
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = {openPlayerStats};
