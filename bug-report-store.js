const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const express = require('express');
const redactReportText = require('./public/bug-reports');

module.exports = function createReportHandler(file, build) {
    const parse = express.json({limit: '40kb'});
    const clients = new Map();
    let windowStart = 0;
    let total = 0;
    let writes = Promise.resolve();

    return (req, res) => {
        if (['cross-site', 'same-site'].includes(req.get('Sec-Fetch-Site'))) return res.sendStatus(403);
        if (!req.is('application/json')) return res.sendStatus(415);
        const now = Date.now();
        if (now - windowStart >= 60000) {
            clients.clear();
            total = 0;
            windowStart = now;
        }
        const count = clients.get(req.ip) ?? 0;
        if (count >= 30 || total >= 240) return res.sendStatus(429);
        clients.set(req.ip, count + 1);
        total++;

        parse(req, res, async error => {
            if (error) return res.sendStatus(error.status === 413 ? 413 : 400);
            const input = req.body;
            if (!['manual', 'automatic'].includes(input?.kind)) return res.sendStatus(400);
            const knownSources = ['startup', 'match', 'signaling', 'network', 'error', 'unhandledrejection'];
            if (input.kind === 'automatic' && !knownSources.includes(input.source)) return res.sendStatus(400);
            const description = typeof input.description === 'string' ? input.description.trim().slice(0, 800) : '';
            if (input.kind === 'manual' && !description) return res.sendStatus(400);

            const entry = {id: randomUUID(), time: new Date().toISOString(), build, kind: input.kind};
            if (input.kind === 'manual') {
                entry.description = redactReportText(description);
            } else {
                entry.source = input.source;
                entry.errorType = ['Error', 'TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'DOMException'].includes(input.errorType)
                    ? input.errorType : 'Error';
                entry.frames = Array.isArray(input.frames) ? input.frames.slice(0, 4).filter(frame => typeof frame === 'string' &&
                    /^(?:main|ui|p2p|signaling|crypto|consensus|game-rules|locale|bug-reports|telegram-mini-app)\.js:\d{1,6}:\d{1,5}$/.test(frame)) : [];
            }
            if (['web', 'telegram'].includes(input.environment)) entry.environment = input.environment;
            if (Array.isArray(input.consoleLog)) {
                entry.consoleLog = input.consoleLog.slice(-24).filter(item => item &&
                    ['debug', 'log', 'info', 'warn', 'error'].includes(item.level) && typeof item.message === 'string')
                    .map(({level, message}) => ({level, message: redactReportText(message.slice(0, 300))}));
            }
            if (Array.isArray(input.rtcLog)) {
                entry.rtcLog = input.rtcLog.slice(-80).filter(line => typeof line === 'string' &&
                    /^RTC \S+ [a-f0-9]{12} #\d+ /.test(line)).map(line => redactReportText(line.slice(0, 230)));
            }
            if (['android', 'ios', 'windows', 'macos', 'linux', 'other'].includes(input.platform)) entry.platform = input.platform;
            if (['en', 'ru'].includes(input.language)) entry.language = input.language;
            if (['frutiger', 'soft', 'terminal', 'retro'].includes(input.theme)) entry.theme = input.theme;
            if (typeof input.match === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.match)) entry.match = input.match;
            for (const [field, limit] of Object.entries({round: 1000000, stage: 9, step: 10, peers: 14, openChannels: 14})) {
                if (Number.isInteger(input[field]) && input[field] >= 0 && input[field] <= limit) entry[field] = input[field];
            }

            const write = writes.then(async () => {
                await fs.mkdir(path.dirname(file), {recursive: true, mode: 0o700});
                const size = await fs.stat(file).then(info => info.size, err => {
                    if (err.code === 'ENOENT') return 0;
                    throw err;
                });
                if (size >= 1024 * 1024) {
                    await fs.rm(file + '.1', {force: true});
                    await fs.rename(file, file + '.1');
                }
                await fs.appendFile(file, JSON.stringify(entry) + '\n', {mode: 0o600});
            });
            writes = write.catch(() => {});
            try {
                await write;
                res.status(201).json({id: entry.id});
            } catch (err) {
                console.error('Could not store bug report:', err.code);
                res.sendStatus(503);
            }
        });
    };
};
