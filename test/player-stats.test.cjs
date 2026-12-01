const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {openPlayerStats} = require('../player-stats');

test('statistics deduplicate across sign-ins and restarts and split activity at Moscow midnight', {
    skip: !process.getBuiltinModule('node:sqlite')
}, () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'mafia-player-stats-'));
    const file = path.join(directory, 'player-stats.sqlite');
    const beforeMidnight = Date.parse('2026-11-26T20:59:00Z');
    const midnight = Date.parse('2026-11-26T21:00:00Z');
    let writer;
    let reader;
    try {
        writer = openPlayerStats(file, {now: beforeMidnight});
        writer.record('telegram-key-one', 42, beforeMidnight);
        writer.record('telegram-key-two', 42, beforeMidnight);
        writer.record('browser-key-one', null, beforeMidnight);
        writer.record('browser-key-one', null, beforeMidnight);
        writer.close();
        writer = null;

        writer = openPlayerStats(file, {now: midnight});
        writer.record('browser-key-one', null, beforeMidnight);
        writer.record('browser-key-one', null, midnight);
        writer.record('browser-key-two', null, midnight);
        writer.record('telegram-key-two', 42, midnight);
        reader = openPlayerStats(file, {readOnly: true});
        assert.deepEqual(reader.report(30, Date.parse('2026-11-28T10:00:00Z')), {
            started: '2026-11-26',
            totals: {telegram: 1, browser: 2},
            daily: [
                {day: '2026-11-28', telegram: 0, browser: 0, total: 0},
                {day: '2026-11-27', telegram: 1, browser: 2, total: 3},
                {day: '2026-11-26', telegram: 1, browser: 1, total: 2}
            ]
        });
    } finally {
        reader?.close();
        writer?.close();
        rmSync(directory, {recursive: true, force: true});
    }
});
