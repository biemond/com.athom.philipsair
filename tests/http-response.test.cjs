const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const path = require('node:path');
const projectRequire = createRequire(path.resolve('package.json'));
const key = '00112233445566778899aabbccddeeff';
const settings = { ipkey: '192.168.1.10', secretkey: key, id: 'test' };

function encrypt(text) {
    const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(key, 'hex'), Buffer.alloc(16));
    return Buffer.concat([cipher.update('AA' + text), cipher.final()]).toString('base64');
}

function fixture(replies) {
    const requests = [];
    const timers = new Map();
    let timerId = 0;
    const http = {
        request(options, onResponse) {
            const req = new EventEmitter();
            req.destroy = () => { req.destroyed = true; req.emit('error', new Error('socket closed')); };
            req.end = body => {
                req.body = body;
                queueMicrotask(() => {
                    const reply = replies.shift();
                    if (!reply) return;
                    if (reply.requestError) { req.emit('error', reply.requestError); return; }
                    const res = new EventEmitter();
                    res.statusCode = reply.statusCode ?? 200;
                    res.complete = reply.complete ?? true;
                    onResponse(res);
                    if (reply.aborted) { res.emit('aborted'); res.emit('error', new Error('aborted')); }
                    const chunks = reply.chunks || [reply.body || ''];
                    for (const chunk of chunks) res.emit('data', Buffer.from(chunk));
                    res.emit('end');
                });
            };
            requests.push({ options, req });
            return req;
        },
    };
    const mod = { exports: {} };
    const globals = {
        Buffer, console: { log() {}, error() {} },
        setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); },
    };
    vm.runInNewContext(fs.readFileSync('drivers/philipsair.js', 'utf8'), {
        ...globals, exports: mod.exports, module: mod,
        require(name) { return name === 'http' ? http : projectRequire(name); },
    });
    const protocol = mod.exports;
    const airModule = { exports: {} };
    const source = fs.readFileSync('drivers/air.js', 'utf8')
        .replace("import Homey from 'homey';", '')
        .replace('export class AirDevice', 'class AirDevice');
    vm.runInNewContext(source + '\nmodule.exports = AirDevice;', {
        ...globals, module: airModule, Homey: { Device: class {} },
        require(name) {
            if (name === './philipsair.js') return protocol;
            if (name === '../app.json') return projectRequire('./app.json');
            return {};
        },
    });
    const device = new airModule.exports();
    const errors = [];
    device.log = () => {};
    device.error = (...args) => errors.push(args);
    device.getSettings = () => ({ ...settings });
    device.getStoreValue = () => key;
    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    const expire = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
    return { protocol, requests, timers, device, errors, flush, expire };
}

for (const [label, body, expected] of [
    ['empty response', '', /valid base64/],
    ['plain text', '<html>Unavailable</html>', /valid base64/],
    ['invalid base64', '!!!!', /valid base64/],
    ['truncated ciphertext', Buffer.alloc(15).toString('base64'), /15 bytes/],
    ['invalid decrypted JSON', encrypt('not JSON'), /JSON|Unexpected/],
]) {
    test(label + ' rejects through the API without throwing from the response event', async () => {
        const f = fixture([{ body }]);
        await assert.rejects(f.protocol.getCurrentStatusData(settings), expected);
        assert.equal(f.requests.length, 1, 'Do not continue polling after a failed status read');
        assert.equal(f.timers.size, 0);
    });
}

test('HTTP errors are rejected before attempting to decrypt the error body', async () => {
    const f = fixture([{ statusCode: 503, body: '<html>Not available</html>' }]);
    await assert.rejects(f.protocol.getCurrentStatusData(settings), /GET 192\.168\.1\.10.*HTTP status 503/);
    assert.equal(f.timers.size, 0);
});

test('missing or malformed shared secrets reject safely', async () => {
    for (const secretkey of [undefined, 'ERROR', 'zz'.repeat(16)]) {
        const f = fixture([{ body: encrypt('{}') }]);
        await assert.rejects(f.protocol.getCurrentStatusData({ ...settings, secretkey }), /shared secret/);
    }
});

test('valid encrypted status, firmware and filters survive arbitrary HTTP chunk boundaries', async () => {
    const body = encrypt(JSON.stringify({ pwr: '1' }));
    const f = fixture([
        { chunks: [body.slice(0, 3), body.slice(3, 10), body.slice(10) + '\r\n'] },
        { body: encrypt(JSON.stringify({ version: '1.0' })) },
        { body: encrypt(JSON.stringify({ fltsts0: 100 })) },
    ]);
    const result = await f.protocol.getCurrentStatusData(settings);
    assert.equal(result.status.pwr, '1');
    assert.equal(result.firmware.version, '1.0');
    assert.equal(result.filter.fltsts0, 100);
    assert.equal(result.error, null);
    assert.equal(f.requests.length, 3);
    assert.equal(f.timers.size, 0);
});

test('incomplete and aborted responses reject exactly once', async () => {
    for (const reply of [{ complete: false }, { aborted: true }]) {
        const f = fixture([{ ...reply, body: encrypt('{}') }]);
        await assert.rejects(f.protocol.getCurrentStatusData(settings), /incomplete|aborted/);
        assert.equal(f.timers.size, 0);
    }
});

test('timeout destroys the request and a later socket error is safely ignored', async () => {
    const f = fixture([]);
    const failed = assert.rejects(f.protocol.getCurrentStatusData(settings), /timed out/);
    f.expire();
    await failed;
    assert.equal(f.requests[0].req.destroyed, true);
    assert.equal(f.timers.size, 0);
});

test('connection reset rejects without an unbounded recursive retry', async () => {
    const reset = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    const f = fixture([{ requestError: reset }]);
    await assert.rejects(f.protocol.getCurrentStatusData(settings), /connection reset/);
    assert.equal(f.requests.length, 1);
    assert.equal(f.timers.size, 0);
});

test('PUT responses use the same validation and valid writes still succeed', async () => {
    const f = fixture([{ body: Buffer.alloc(7).toString('base64') }]);
    await assert.rejects(f.protocol.setValueAirData('{"pwr":"0"}', settings), /PUT.*7 bytes/);
    assert.equal(f.requests[0].options.method, 'PUT');
    const g = fixture([{ body: encrypt('{"pwr":"0"}') }]);
    const result = await g.protocol.setValueAirData('{"pwr":"0"}', settings);
    assert.equal(result.pwr, '0');
    assert.equal(g.timers.size, 0);
});

test('polling and fire-and-forget command callers handle errors without unhandled rejections', async () => {
    const f = fixture([{ body: '' }, { body: 'invalid!' }]);
    f.device.pollAirDevice();
    f.device.setState('{"pwr":"0"}', { ...settings });
    await f.flush();
    assert.equal(f.errors.length, 2);
    assert.ok(f.errors.some(([context]) => context === 'HTTP polling failed'));
    assert.ok(f.errors.some(([context]) => context === 'HTTP command failed'));
    assert.equal(f.timers.size, 0);
});
