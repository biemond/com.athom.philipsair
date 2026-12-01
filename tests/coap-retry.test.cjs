const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const projectRequire = createRequire(path.resolve('package.json'));

function fixture() {
    let now = 0;
    let sequence = 0;
    const timers = new Map();
    const clock = {
        setTimeout(fn, delay) {
            const id = ++sequence;
            timers.set(id, { fn, at: now + delay });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
    };
    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    const advance = async (ms) => {
        now += ms;
        for (const [id, timer] of [...timers]) {
            if (timer.at <= now) {
                timers.delete(id);
                timer.fn();
            }
        }
        await flush();
    };
    const calls = { sync: 0, control: 0, observe: 0, reset: 0, stop: 0, errors: [] };
    let notification;
    const notifications = new Map();
    const logs = [];
    const coap = {
        reset() { calls.reset++; },
        stopObserving() { calls.stop++; },
        async tryToConnect() { return true; },
        async request(url) {
            if (url.endsWith('/sync')) {
                calls.sync++;
                return { payload: Buffer.from('00000001') };
            }
            calls.control++;
            return { payload: Buffer.from('ok') };
        },
        async observe(url, method, callback) {
            calls.observe++;
            notification = callback;
            notifications.set(url, callback);
        },
    };
    const common = { ...clock, Buffer, console: { log(...args) { logs.push(args.join(' ')); } } };
    const protocolModule = { exports: {} };
    const protocolContext = vm.createContext({
        ...common, module: protocolModule, exports: protocolModule.exports,
        require(name) {
            if (name === 'node-coap-client') return { CoapClient: coap };
            if (name === './coapPacketGuard') return projectRequire('./drivers/coapPacketGuard');
            if (name === './coapClientQueue') return { configureCoapClientQueue() {} };
            return projectRequire(name);
        },
    });
    vm.runInContext(fs.readFileSync('drivers/philipsairCoap.js', 'utf8'), protocolContext);
    const protocol = protocolModule.exports;
    const airModule = { exports: {} };
    const airContext = vm.createContext({
        ...common, module: airModule, Homey: { Device: class {} },
        require(name) {
            if (name === '../app.json') return projectRequire('./app.json');
            return name === './philipsairCoap.js' ? protocol : {};
        },
    });
    const airSource = fs.readFileSync('drivers/air.js', 'utf8')
        .replace("import Homey from 'homey';", '')
        .replace('export class AirDevice', 'class AirDevice');
    vm.runInContext(airSource + '\nmodule.exports = AirDevice;', airContext);
    const createDevice = (ipkey = '192.168.1.171') => {
        const device = new airModule.exports();
        const settings = { ipkey, add_delay: false };
        device.getSettings = () => settings;
        device.error = (...args) => calls.errors.push(args);
        device.log = (...args) => logs.push(args.join(' '));
        device.setAvailable = async () => { device.unavailable = null; };
        device.setUnavailable = async message => { device.unavailable = message; };
        device.handleDeviceStatus = () => {};
        return device;
    };
    const device = createDevice();
    const notify = (data, targetDevice) => {
        if (targetDevice) notifications.get('coap://' + targetDevice.getSettings().ipkey + ':5683/sys/dev/status')(data);
        else notification(data);
    };
    const handleStatus = airModule.exports.prototype.handleDeviceStatus;
    return { protocol, device, coap, calls, timers, flush, advance, notify, createDevice, logs, handleStatus };
}

function statusPayload(value = 1, status = { state: { reported: { pwr: '1' } } }, zeroPadded = false) {
    const counter = value.toString(16).toUpperCase().padStart(8, '0');
    const keyAndIv = crypto.createHash('md5').update('JiangPan' + counter).digest('hex').toUpperCase();
    const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(keyAndIv.slice(0, 16)), Buffer.from(keyAndIv.slice(16)));
    let plaintext = Buffer.from(JSON.stringify(status));
    if (zeroPadded) {
        cipher.setAutoPadding(false);
        plaintext = Buffer.concat([plaintext, Buffer.alloc(16 - plaintext.length % 16)]);
    }
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const message = counter + encrypted.toString('hex').toUpperCase();
    return Buffer.from(message + crypto.createHash('sha256').update(message).digest('hex').toUpperCase());
}

test('sync failure rejects, cleans up, and never starts observing', async () => {
    const f = fixture();
    f.coap.request = async () => { throw new Error('Retransmit counter exceeded'); };
    await assert.rejects(f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device), /Retransmit/);
    assert.equal(f.calls.observe, 0);
    assert.equal(f.timers.size, 0);
    assert.ok(f.calls.reset >= 2);
});

test('offline retries back off, cap at five minutes, and reject duplicate starts', async () => {
    const f = fixture();
    f.coap.request = async () => { f.calls.sync++; throw new Error('offline'); };
    const first = f.device.observerAirCoapDevice();
    await f.device.observerAirCoapDevice();
    await first;
    assert.equal(f.calls.sync, 1);
    await f.device.observerAirCoapDevice();
    assert.equal(f.calls.sync, 1);
    for (const delay of [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]) {
        const before = f.calls.sync;
        await f.advance(delay - 1);
        assert.equal(f.calls.sync, before);
        await f.advance(1);
        assert.equal(f.calls.sync, before + 1);
        assert.equal(f.timers.size, 1);
    }
    f.device.stopAirCoapDevice();
    await f.advance(600000);
    assert.equal(f.timers.size, 0);
});

test('sync must finish before observation; cancellation prevents late observation', async () => {
    const f = fixture();
    let resolveSync;
    f.coap.request = () => new Promise(resolve => { resolveSync = resolve; });
    const pending = f.device.observerAirCoapDevice();
    await f.flush();
    assert.equal(f.calls.observe, 0);
    f.device.stopAirCoapDevice();
    resolveSync({ payload: Buffer.from('00000001') });
    await pending;
    await f.flush();
    assert.equal(f.calls.observe, 0);
    assert.equal(f.timers.size, 0);
});

test('successful observation resets backoff and its completion timer fires only once', async () => {
    const f = fixture();
    f.device.coapRetryCount = 5;
    const pending = f.device.observerAirCoapDevice();
    await f.flush();
    assert.equal(f.calls.observe, 1);
    f.notify({ payload: statusPayload() });
    const completion = f.device.getTimeoutId();
    completion.trigger();
    completion.trigger();
    await pending;
    assert.equal(f.device.coapRetryCount, 0);
    assert.equal(f.timers.size, 1);
    await f.advance(999);
    assert.equal(f.calls.sync, 1);
    await f.advance(1);
    assert.equal(f.calls.sync, 2);
    f.device.stopAirCoapDevice();
    await f.flush();
    assert.equal(f.timers.size, 0);
});

test('observe setup rejection cleans up its timer', async () => {
    const f = fixture();
    f.coap.observe = async () => { throw new Error('observe failed'); };
    await assert.rejects(f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device), /observe failed/);
    assert.equal(f.timers.size, 0);
});

test('malformed encrypted notifications leave the last status and observer intact', async () => {
    const f = fixture();
    const received = [];
    f.device.handleDeviceStatus = status => received.push(status.pwr);
    const pending = f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device);
    await f.flush();

    f.notify({ payload: statusPayload() });
    const next = statusPayload(2);
    const badChecksum = Buffer.from(next);
    badChecksum[badChecksum.length - 1] = badChecksum[badChecksum.length - 1] === 48 ? 49 : 48;
    const badHex = Buffer.from(next);
    badHex[10] = 'Z'.charCodeAt(0);

    for (const payload of [next.subarray(0, -2), badHex, badChecksum, statusPayload(2, { state: {} })]) {
        f.notify({ payload });
    }
    assert.deepEqual(received, ['1']);
    assert.equal(f.device.coapStatusCounter, 1);
    assert.equal(f.calls.observe, 1);
    assert.equal(f.calls.stop, 0);
    assert.equal(f.logs.filter(line => line.includes('Ignoring invalid encrypted CoAP status')).length, 1);

    f.notify({ payload: statusPayload(3, { state: { reported: { pwr: '0' } } }, true) });
    assert.deepEqual(received, ['1', '0']);
    assert.equal(f.device.coapStatusCounter, 3);
    f.device.getTimeoutId().interrupt();
    await pending;
    assert.equal(f.timers.size, 0);
});

test('invalid sync counters cannot start status observation or send a control command', async () => {
    const f = fixture();
    f.coap.request = async () => ({ payload: Buffer.from('0000001\n') });
    await assert.rejects(f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device), /Invalid CoAP counter format/);
    assert.equal(f.calls.observe, 0);
    f.coap.request = async url => {
        assert.ok(url.endsWith('/sync'));
        return { payload: Buffer.from('FFFFFFFF') };
    };
    await assert.rejects(f.device.setStateCoap('pwr', '0', f.device.getSettings()), /CoAP counter out of range/);
    assert.equal(f.timers.size, 0);
});

test('native CoAP encryption keeps the previous control bytes at counter rollover', async () => {
    const f = fixture();
    const counter = '00000001';
    const aesjs = projectRequire('aes-js');
    const pkcs7 = projectRequire('pkcs7');
    const material = crypto.createHash('md5').update('JiangPan' + counter).digest('hex').toUpperCase();
    const priorCipher = new aesjs.ModeOfOperation.cbc(Buffer.from(material.slice(0, 16)), Buffer.from(material.slice(16)));
    const plaintext = '{"state":{"desired":{"CommandType":"app","DeviceId":"","EnduserId":"1","cl":true}}}';
    const body = counter + Buffer.from(priorCipher.encrypt(pkcs7.pad(aesjs.utils.utf8.toBytes(plaintext)))).toString('hex').toUpperCase();
    const expected = body + crypto.createHash('sha256').update(body).digest('hex').toUpperCase();
    let sent;
    f.coap.request = async (url, method, payload) => {
        if (url.endsWith('/sync')) return { payload: Buffer.from('77359400') };
        sent = payload.toString();
        return { payload: Buffer.from('ok') };
    };
    const command = f.device.setStateCoap('cl', true, f.device.getSettings());
    await f.flush();
    await f.advance(2000);
    await command;
    assert.equal(sent, expected);
});

test('failed command sync propagates and never sends control', async () => {
    const f = fixture();
    f.coap.request = async url => {
        if (url.endsWith('/control')) f.calls.control++;
        throw new Error('sync failed');
    };
    const failed = assert.rejects(f.device.setStateCoap('pwr', '1', f.device.getSettings()), /sync failed/);
    await f.flush();
    await f.advance(1000);
    await f.advance(2000);
    await failed;
    assert.equal(f.calls.control, 0);
    assert.equal(f.timers.size, 0);
});

test('commands serialize and observer reconnect waits for all queued commands', async () => {
    const f = fixture();
    const first = f.device.setStateCoap('pwr', '1', f.device.getSettings());
    const second = f.device.setStateCoap('pwr', '0', f.device.getSettings());
    await f.flush();
    assert.equal(f.calls.sync, 1);
    await f.device.observerAirCoapDevice();
    await f.advance(1000);
    assert.equal(f.calls.observe, 0);
    assert.equal(f.calls.reset, 0);
    await f.advance(1000);
    await first;
    assert.equal(f.calls.control, 1);
    assert.equal(f.calls.sync, 2);
    await f.advance(2000);
    await second;
    assert.equal(f.calls.control, 2);
    await f.advance(1000);
    assert.equal(f.calls.observe, 1);
    f.device.stopAirCoapDevice();
    await f.flush();
    assert.equal(f.timers.size, 0);
});

test('cancellation clears the optional startup delay', async () => {
    const f = fixture();
    f.device.getSettings().add_delay = true;
    const pending = f.device.observerAirCoapDevice();
    f.device.stopAirCoapDevice();
    await pending;
    assert.equal(f.timers.size, 0);
    assert.equal(f.calls.sync, 0);
});

test('two purifiers keep independent counters for notifications, commands and reconnects', async () => {
    const f = fixture();
    const bedroom = f.device;
    const kitchen = f.createDevice('192.168.1.172');
    const bedroomObservation = bedroom.observerAirCoapDevice();
    const kitchenObservation = kitchen.observerAirCoapDevice();
    await f.flush();
    for (const [device, counter] of [[bedroom, 17], [kitchen, 2], [bedroom, 18], [kitchen, 3]]) {
        f.notify({ payload: statusPayload(counter) }, device);
    }
    assert.equal(bedroom.coapStatusCounter, 18);
    assert.equal(kitchen.coapStatusCounter, 3);
    const syncRequests = [];
    f.coap.request = async (url, method, payload) => {
        if (url.endsWith('/sync')) syncRequests.push([url, payload.toString()]);
        return { payload: Buffer.from('00000001') };
    };
    const command = kitchen.setStateCoap('aqil', 100, kitchen.getSettings());
    await f.flush();
    await f.advance(2000);
    await command;
    await kitchenObservation;
    assert.deepEqual(syncRequests[0], ['coap://192.168.1.172:5683/sys/dev/sync', '00000003']);
    bedroom.getTimeoutId().trigger();
    await bedroomObservation;
    await f.advance(1000);
    assert.ok(syncRequests.some(([url, payload]) => url.includes('192.168.1.171') && payload === '00000012'));
    assert.ok(syncRequests.some(([url, payload]) => url.includes('192.168.1.172') && payload === '00000003'));
    bedroom.stopAirCoapDevice();
    kitchen.stopAirCoapDevice();
    await f.flush();
    assert.equal(f.timers.size, 0);
});

test('control retries once on transient failure, then stops after success', async () => {
    const f = fixture();
    const payloads = [];
    f.coap.request = async (url, method, payload, options) => {
        assert.equal(options.retransmit, false);
        if (url.endsWith('/sync')) return { payload: Buffer.from('00000001') };
        payloads.push(payload.toString());
        if (payloads.length === 1) throw new Error('reply lost');
        return { payload: Buffer.from('ok') };
    };
    const command = f.device.setStateCoap('cl', true, f.device.getSettings());
    await f.flush();
    await f.advance(2000);
    assert.equal(payloads.length, 1);
    await f.advance(1000);
    await command;
    assert.equal(payloads.length, 2);
    assert.equal(payloads[0], payloads[1], 'Retry must preserve the encrypted command and counter');
    await f.advance(60000);
    assert.equal(payloads.length, 2);
    assert.equal(f.timers.size, 0);
});

test('unanswered control stops after three timed attempts and does not requeue', async () => {
    const f = fixture();
    let attempts = 0;
    f.coap.request = async url => {
        if (url.endsWith('/sync')) return { payload: Buffer.from('00000001') };
        attempts++;
        return new Promise(() => {});
    };
    const failed = assert.rejects(f.device.setStateCoap('pwr', '0', f.device.getSettings()), /timed out/);
    await f.flush();
    await f.advance(2000);
    assert.equal(attempts, 1);
    await f.advance(10000);
    await f.advance(1000);
    assert.equal(attempts, 2);
    await f.advance(10000);
    await f.advance(2000);
    assert.equal(attempts, 3);
    await f.advance(10000);
    await failed;
    await f.advance(60000);
    assert.equal(attempts, 3);
    assert.equal(f.device.coapCommands, 0);
    assert.equal(f.timers.size, 0);
});

test('unanswered command sync stops after three attempts without sending control', async () => {
    const f = fixture();
    let attempts = 0;
    f.coap.request = async url => {
        assert.ok(url.endsWith('/sync'));
        attempts++;
        return new Promise(() => {});
    };
    const failed = assert.rejects(f.device.setStateCoap('pwr', '0', f.device.getSettings()), /timed out/);
    await f.flush();
    for (const delay of [10000, 1000, 10000, 2000, 10000]) await f.advance(delay);
    await failed;
    assert.equal(attempts, 3);
    assert.equal(f.timers.size, 0);
});

test('an explicit device rejection is not retried', async () => {
    const f = fixture();
    let attempts = 0;
    f.coap.request = async () => {
        attempts++;
        return { code: { major: 4, toString: () => '4.00' }, payload: Buffer.from('bad request') };
    };
    await assert.rejects(f.device.setStateCoap('pwr', '0', f.device.getSettings()), /rejected: 4.00/);
    assert.equal(attempts, 1);
    assert.equal(f.timers.size, 0);
});

test('deleting a device during retry backoff prevents further command attempts', async () => {
    const f = fixture();
    let attempts = 0;
    f.coap.request = async () => { attempts++; throw new Error('offline'); };
    const failed = assert.rejects(f.device.setStateCoap('pwr', '0', f.device.getSettings()), /deleted/);
    await f.flush();
    f.device.stopAirCoapDevice();
    await f.advance(1000);
    await failed;
    assert.equal(attempts, 1);
    assert.equal(f.timers.size, 0);
});

test('a command interrupting a quiet observer does not report a false timeout', async () => {
    const f = fixture();
    const observing = f.device.observerAirCoapDevice();
    await f.flush();
    assert.equal(f.calls.observe, 1);
    const command = f.device.setStateCoap('cl', false, f.device.getSettings());
    await f.flush();
    await f.advance(2000);
    await command;
    await observing;
    assert.equal(f.calls.errors.length, 0);
    assert.equal(f.device.coapRetryCount, 0);
    await f.advance(1000);
    assert.equal(f.calls.observe, 2);
    f.device.stopAirCoapDevice();
    await f.flush();
    assert.equal(f.timers.size, 0);
});

test('reported malformed IP and MAC addresses never reach the CoAP library', async () => {
    for (const address of ['192.168.86 ', '68:79:C4:BE:77:BC', '', '   ', undefined, 123,
        '192.168.1.999', '192.168.1.1:5683', 'coap://192.168.1.1', '192.168.1.1/path',
        '192.168.1.1\nother', '[192.168.1.1]', 'purifier.local']) {
        const f = fixture();
        f.device.getSettings().ipkey = address;
        let libraryCalls = 0;
        for (const key of Object.keys(f.coap)) f.coap[key] = () => { libraryCalls++; throw new Error('Library must not be called'); };
        await assert.rejects(f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device),
            error => error.code === 'INVALID_COAP_ADDRESS');
        await assert.rejects(f.protocol.setValueAirDataCoap('pwr', '1', f.device.getSettings(), f.device),
            error => error.code === 'INVALID_COAP_ADDRESS');
        assert.equal(libraryCalls, 0);
        assert.equal(f.timers.size, 0);
    }
});

test('valid IPs are trimmed and IPv6 URLs are bracketed consistently', async () => {
    for (const [address, expected] of [
        [' 192.168.1.171\n', 'coap://192.168.1.171:5683'],
        ['2001:db8::1', 'coap://[2001:db8::1]:5683'],
        [' [2001:db8::1] ', 'coap://[2001:db8::1]:5683']
    ]) {
        const f = fixture();
        f.device.getSettings().ipkey = address;
        const urls = [];
        const originalRequest = f.coap.request;
        f.coap.request = async (url, ...args) => { urls.push(url); return originalRequest(url, ...args); };
        const observing = f.device.observerAirCoapDevice();
        await f.flush();
        assert.equal(urls[0], expected + '/sys/dev/sync');
        const command = f.device.setStateCoap('pwr', '1', f.device.getSettings());
        await f.flush();
        await f.advance(2000);
        await command;
        await observing;
        assert.equal(urls[1], expected + '/sys/dev/sync');
        assert.equal(urls[2], expected + '/sys/dev/control');
        f.device.stopAirCoapDevice();
        await f.flush();
        assert.equal(f.timers.size, 0);
    }
});

test('invalid saved address stops retries and recovers after settings are corrected', async () => {
    const f = fixture();
    f.device.getSettings().ipkey = '68:79:C4:BE:77:BC';
    await f.device.observerAirCoapDevice();
    assert.match(f.device.unavailable, /complete IP address/);
    assert.equal(f.calls.sync, 0);
    assert.equal(f.timers.size, 0);
    await f.advance(3600000);
    assert.equal(f.calls.sync, 0);
    assert.throws(() => f.device.validateCoapSettings({ ipkey: '192.168.86 ' }), /Invalid purifier IP/);
    f.device.validateCoapSettings({ ipkey: '192.168.1.171' });
    f.device.getSettings().ipkey = '192.168.1.171';
    f.device.restartAirCoapDevice();
    await f.advance(1000);
    assert.equal(f.calls.sync, 1);
    assert.equal(f.calls.observe, 1);
    assert.equal(f.device.unavailable, null);
    f.device.stopAirCoapDevice();
    await f.flush();
    assert.equal(f.timers.size, 0);
});

test('cleanup exceptions inside the observation timer reject safely and clear timers', async () => {
    const f = fixture();
    const failed = assert.rejects(f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device), /No response received/);
    await f.flush();
    f.coap.stopObserving = () => { throw new Error('cleanup URL failure'); };
    f.coap.reset = () => { throw new Error('reset URL failure'); };
    await f.advance(600000);
    await failed;
    assert.equal(f.timers.size, 0);
});

test('cancellation handles cleanup failures without throwing synchronously', async () => {
    const f = fixture();
    const failed = assert.rejects(f.protocol.getCurrentStatusDataCoap(f.device.getSettings(), f.device), /cleanup failed/);
    await f.flush();
    f.coap.stopObserving = () => { throw new Error('cleanup failed'); };
    f.coap.reset = () => { throw new Error('reset failed'); };
    assert.doesNotThrow(() => f.device.stopAirCoapDevice());
    await failed;
    assert.equal(f.timers.size, 0);
});

test('reported heater swing values are declared and status updates them as enum strings', async () => {
    const f = fixture();
    const declared = projectRequire('./.homeycompose/capabilities/swing.json');
    const generated = projectRequire('./app.json').capabilities.swing;
    assert.deepEqual(generated.values, declared.values);
    const accepted = new Set(declared.values.map(option => option.id));
    for (const value of ['70', '75', '85', '165']) assert.ok(accepted.has(value));
    const updates = [];
    f.device.hasCapability = id => id === 'swing';
    f.device.getCapabilityValue = () => null;
    f.device.setCapabilityValue = async (id, value) => {
        if (id === 'swing') {
            assert.ok(accepted.has(value), 'Homey rejects values absent from the enum');
            updates.push(value);
        }
    };
    for (const value of [70, '70', 75, '75', 85, '85', 165, '165', 0, 17920, 30, 45, 60, 120]) {
        f.handleStatus.call(f.device, { D0320F: value }, f.device.getSettings());
    }
    await f.flush();
    assert.deepEqual(updates, ['70', '70', '75', '75', '85', '85', '165', '165', '0', '17920', '30', '45', '60', '120']);
    assert.equal(f.calls.control, 0);
    assert.equal(f.calls.errors.length, 0);
});

test('unknown and unchanged swing values do not send invalid Homey updates', async () => {
    const f = fixture();
    f.device.hasCapability = id => id === 'swing';
    f.device.getCapabilityValue = () => '75';
    let swingUpdates = 0;
    f.device.setCapabilityValue = async id => { if (id === 'swing') swingUpdates++; };
    for (const value of [75, 999, 999, null, undefined]) {
        f.handleStatus.call(f.device, { D0320F: value }, f.device.getSettings());
    }
    await f.flush();
    assert.equal(swingUpdates, 0);
    assert.equal(f.calls.errors.length, 0);
    assert.equal(f.calls.control, 0);
});

test('a rejected Homey swing update is handled while observation continues', async () => {
    const f = fixture();
    f.device.hasCapability = id => id === 'swing';
    f.device.getCapabilityValue = () => null;
    f.device.setCapabilityValue = async id => {
        if (id === 'swing') throw new Error('Homey capability update rejected');
    };
    f.handleStatus.call(f.device, { D0320F: 75 }, f.device.getSettings());
    await f.flush();
    assert.equal(f.calls.errors.length, 1);
    assert.match(f.calls.errors[0][1].message, /Homey capability update rejected/);
    f.handleStatus.call(f.device, {}, f.device.getSettings());
    await f.flush();
    assert.equal(f.calls.errors.length, 1);
});

test('an empty successful control reply acknowledges the command without a repeat write', async () => {
    const f = fixture();
    let writes = 0;
    f.coap.request = async url => {
        if (url.endsWith('/sync')) return { payload: Buffer.from('00000001') };
        writes++;
        return { code: { major: 2, minor: 4 } };
    };
    const command = f.device.setStateCoap('aqil', 100, f.device.getSettings());
    await f.flush();
    await f.advance(2000);
    assert.equal(await command, 100);
    assert.equal(writes, 1);
    assert.equal(f.timers.size, 0);
});

test('a command interrupts startup sync before sending its own sync', async () => {
    const f = fixture();
    let lateStatusSync;
    let syncs = 0;
    f.coap.request = async url => {
        if (url.endsWith('/control')) return { payload: Buffer.from('ok') };
        syncs++;
        if (syncs === 1) return new Promise(resolve => { lateStatusSync = resolve; });
        return { payload: Buffer.from('00000001') };
    };
    const observing = f.device.observerAirCoapDevice();
    await f.flush();
    const command = f.device.setStateCoap('aqil', 100, f.device.getSettings());
    await observing;
    assert.equal(f.calls.reset, 2);
    lateStatusSync({ payload: Buffer.from('00000001') });
    await f.flush();
    assert.equal(f.calls.observe, 0);
    await f.advance(2000);
    await command;
    await f.advance(1000);
    assert.equal(f.calls.observe, 1);
    assert.equal(f.calls.errors.length, 0);
    f.device.stopAirCoapDevice();
    await f.flush();
});
