(function () {

    let philipsairCoap = exports;

    const coapclass = require("node-coap-client");
    const { installCoapPacketGuard } = require('./coapPacketGuard');
    const { configureCoapClientQueue } = require('./coapClientQueue');
    installCoapPacketGuard(coapclass.CoapClient);
    configureCoapClientQueue(coapclass.CoapClient);
    const origin = require('node-coap-client/build/lib/Origin');
    const crypto = require('crypto');
    const { isIP } = require('net');
    const { URL } = require('url');
    const { TextDecoder } = require('util');

    const SHARED_KEY = 'JiangPan';
    const MAX_COUNTER = 2000000000;
    const COUNTER_LENGTH = 8;
    const HASH_LENGTH = 64;
    const AES_BLOCK_SIZE = 16;
    const NON_HEX = /[^0-9a-f]/i;
    const utf8 = new TextDecoder('utf-8', { fatal: true });

    philipsairCoap.validateCoapAddress = function validateCoapAddress(address) {
        let host = typeof address === 'string' ? address.trim() : '';
        if (host.startsWith('[') && host.endsWith(']')) {
            host = host.slice(1, -1);
            if (isIP(host) !== 6) host = '';
        }
        if (!isIP(host)) {
            const error = new Error('Invalid purifier IP address. Enter its complete IP address, not a MAC address or URL.');
            error.code = 'INVALID_COAP_ADDRESS';
            throw error;
        }
        const target = new origin.Origin('coap:', host, 5683);
        const targetString = target.toString();
        // Validate synchronously before node-coap-client queues any asynchronous work.
        new URL(targetString);
        return { target, targetString };
    };

    function resetClientSafely(coap, target) {
        try {
            coap.reset(target);
        } catch (error) {
            return error;
        }
        return null;
    }

    function decodeCounter(encodedCounter) {
        if (encodedCounter.length !== COUNTER_LENGTH || NON_HEX.test(encodedCounter)) {
            throw new Error('Invalid CoAP counter format');
        }
        const counter = Number.parseInt(encodedCounter, 16);
        if (counter > MAX_COUNTER) throw new Error('CoAP counter out of range');
        return counter;
    }

    function encodeCounter(counter) {
        return counter.toString(16).toUpperCase().padStart(COUNTER_LENGTH, '0');
    }

    function nextCounter(counter) {
        return counter === MAX_COUNTER ? 1 : counter + 1;
    }

    function decodeSyncCounter(response) {
        if (response && response.code && response.code.major !== 2) {
            throw new Error('CoAP sync rejected: ' + response.code.toString());
        }
        if (!response || !Buffer.isBuffer(response.payload) || response.payload.length === 0) {
            throw new Error('No response payload for CoAP sync');
        }
        return decodeCounter(response.payload.toString('latin1'));
    }

    function keyAndIv(encodedCounter) {
        // Philips uses the ASCII characters of the uppercase MD5 digest as key and IV.
        const material = crypto.createHash('md5').update(SHARED_KEY + encodedCounter).digest('hex').toUpperCase();
        const bytes = Buffer.from(material, 'ascii');
        return [bytes.subarray(0, AES_BLOCK_SIZE), bytes.subarray(AES_BLOCK_SIZE)];
    }

    function encodeControlPayload(message, counter) {
        const encodedCounter = encodeCounter(counter);
        const cipher = crypto.createCipheriv('aes-128-cbc', ...keyAndIv(encodedCounter));
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(message), 'utf8'), cipher.final()]);
        const body = encodedCounter + ciphertext.toString('hex').toUpperCase();
        const checksum = crypto.createHash('sha256').update(body).digest('hex').toUpperCase();
        return Buffer.from(body + checksum, 'ascii');
    }

    function stripStatusPadding(plaintext) {
        // Older status parsing tolerated trailing NUL bytes. Keep that compatibility.
        let end = plaintext.length;
        while (end > 0 && plaintext[end - 1] === 0) end--;
        if (end < plaintext.length) return plaintext.subarray(0, end);

        const paddingSize = plaintext[end - 1];
        if (paddingSize >= 1 && paddingSize <= AES_BLOCK_SIZE) {
            const tail = plaintext.subarray(end - paddingSize);
            if (tail.every(byte => byte === paddingSize)) return plaintext.subarray(0, end - paddingSize);
        }
        return plaintext;
    }

    function decodeStatusPayload(payload) {
        if (!Buffer.isBuffer(payload)) throw new Error('Missing CoAP status payload');
        const ciphertextLength = payload.length - COUNTER_LENGTH - HASH_LENGTH;
        if (ciphertextLength <= 0 || ciphertextLength % (AES_BLOCK_SIZE * 2) !== 0) {
            throw new Error('Invalid CoAP ciphertext length');
        }
        const frame = payload.toString('latin1');
        if (NON_HEX.test(frame)) throw new Error('Non-hex CoAP status payload');

        const body = frame.slice(0, -HASH_LENGTH);
        const encodedCounter = body.slice(0, COUNTER_LENGTH);
        const counter = decodeCounter(encodedCounter);
        if (counter === 0) throw new Error('CoAP status counter out of range');
        const checksum = Buffer.from(frame.slice(-HASH_LENGTH), 'hex');
        const expected = crypto.createHash('sha256').update(body, 'ascii').digest();
        if (!checksum.equals(expected)) throw new Error('Invalid CoAP status checksum');

        const ciphertext = Buffer.from(body.slice(COUNTER_LENGTH), 'hex');
        const decipher = crypto.createDecipheriv('aes-128-cbc', ...keyAndIv(encodedCounter));
        decipher.setAutoPadding(false);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        const { state } = JSON.parse(utf8.decode(stripStatusPadding(plaintext))) || {};
        const reported = state && state.reported;
        if (!reported || typeof reported !== 'object' || Array.isArray(reported)) {
            throw new Error('Missing reported state in CoAP status');
        }
        return { counter, reported };
    }

    // active functions()  -------------------------------------  active functions()  --------------------------------------------

    philipsairCoap.getCurrentStatusDataCoap = function getCurrentStatusDataCoap(settings, device) {
        return new Promise((resolve, reject) => {
            getCurrentDataCoap(settings, device, (error, jsonobj) => {
                if (error) reject(error);
                else resolve(jsonobj);
            }).catch(reject);
        });
    }

    philipsairCoap.setValueAirDataCoap = function setValueAirDataCoap(key, value, settings, device) {
        return setValueDataCoap(key, value, settings, device);
    }

    // sleep time expects milliseconds
    function sleep(time) {
        return new Promise((resolve) => setTimeout(resolve, time));
    }

    // Bound command traffic here; disable the library's separate retransmission loop.
    async function requestCommandWithRetries(coap, target, url, payload, device, allowEmptySuccess = false) {
        const maxAttempts = 3;
        const timeoutMs = 10000;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (device.coapStopped) throw new Error('Device has been deleted');
            try {
                const response = await new Promise((resolve, reject) => {
                    const timeout = setTimeout(() => {
                        reject(new Error('CoAP command request timed out: ' + url));
                        resetClientSafely(coap, target);
                    }, timeoutMs);
                    Promise.resolve().then(() => coap.request(url, 'post', payload, {
                        keepAlive: true,
                        retransmit: false
                    })).then(resolve, reject).finally(() => clearTimeout(timeout));
                });
                if (device.coapStopped) throw new Error('Device has been deleted');
                if (response && response.code && response.code.major !== 2) {
                    const error = new Error('CoAP command rejected: ' + response.code.toString());
                    error.retryable = false;
                    throw error;
                }
                const acceptedWithoutPayload = allowEmptySuccess && response && response.code && response.code.major === 2;
                if (!acceptedWithoutPayload && (!response || !response.payload || !response.payload.length)) {
                    throw new Error('No response payload for command request: ' + url);
                }
                return response;
            } catch (error) {
                if (device.coapStopped || error.retryable === false || attempt === maxAttempts) throw error;
                resetClientSafely(coap, target);
                device.log('CoAP command request failed; retry ' + (attempt + 1) + '/' + maxAttempts + ': ' + url);
                await sleep(attempt * 1000);
            }
        }
    }

    let newTimeout = (handler, delay) => {
        let active = true;
        let id;
        const clear = () => {
            active = false;
            clearTimeout(id);
        };
        const trigger = () => {
            if (!active) return;
            clear();
            handler();
        };
        id = setTimeout(trigger, delay);
        return { id, clear, trigger };
    };

    async function getCurrentDataCoap(settings, device, callback) {
        let statusCounter = device.coapStatusCounter || 0;
        const { target, targetString } = philipsairCoap.validateCoapAddress(settings.ipkey);
        const coap = device.getClient() || coapclass.CoapClient;
        device.setClient(coap);
        let jsonStatus = null;
        let finished = false;
        let setupPending = false;
        let delayId;
        let resumeDelay;
        const finish = (error, reset = false) => {
            if (finished) return;
            finished = true;
            timeoutId.clear();
            clearTimeout(delayId);
            if (resumeDelay) resumeDelay();
            try {
                coap.stopObserving(targetString + '/sys/dev/status');
            } catch (cleanupError) {
                error = error || cleanupError;
            }
            // Always settle the observation, even if cleanup fails inside a timer.
            if (error || reset) {
                const resetError = resetClientSafely(coap, target);
                error = error || resetError;
            }
            callback(error, error ? null : { status: jsonStatus });
        };
        const timeoutId = newTimeout(() => {
            finish(jsonStatus === null ? new Error('No response received') : null);
        }, 600000);
        timeoutId.interrupt = () => finish(null, setupPending);
        timeoutId.cancel = () => finish(null, true);
        device.setTimeoutId(timeoutId);

        try {
            if (settings.add_delay === true) {
                await new Promise(resolve => {
                    resumeDelay = resolve;
                    delayId = setTimeout(resolve, 60000);
                });
            }
            if (finished) return;
            setupPending = true;
            coap.reset(target);
            const connectResult = await coap.tryToConnect(target);
            if (finished) return;
            if (connectResult !== true) throw new Error('CoAP connection failed: ' + connectResult);
            const response = await coap.request(targetString + '/sys/dev/sync', 'post',
                Buffer.from(encodeCounter(statusCounter)), { keepAlive: true });
            if (finished) return;
            decodeSyncCounter(response);

            await device.setAvailable();
            if (finished) return;
            let loggedInvalidStatus = false;
            await coap.observe(targetString + '/sys/dev/status', 'get', resp => {
                if (finished) return;
                let status;
                try {
                    status = decodeStatusPayload(resp && resp.payload);
                } catch {
                    if (!loggedInvalidStatus) {
                        device.log('Ignoring invalid encrypted CoAP status update');
                        loggedInvalidStatus = true;
                    }
                    return;
                }

                statusCounter = status.counter === MAX_COUNTER ? 1 : status.counter;
                device.coapStatusCounter = statusCounter;
                jsonStatus = status.reported;
                try {
                    device.handleDeviceStatus(jsonStatus, settings);
                } catch (error) {
                    device.error('Could not apply CoAP status update', error);
                }
            }, undefined, {
                confirmable: false, // we expect no answer here in the typical coap way.
                retransmit: false
            });
            setupPending = false;
        } catch (error) {
            finish(error);
        }
    }

    async function setValueDataCoap(key, value, settings, device) {
        const { target, targetString } = philipsairCoap.validateCoapAddress(settings.ipkey);
        const coap = device.getClient() || coapclass.CoapClient;
        const observation = device.getTimeoutId();
        try {
            // Pause the observer before sending another request to the same sync URL.
            if (observation) observation.interrupt();
            const syncResponse = await requestCommandWithRetries(coap, target, targetString + '/sys/dev/sync',
                Buffer.from(encodeCounter(device.coapStatusCounter || 0)), device);
            const controlCounter = nextCounter(decodeSyncCounter(syncResponse));
            await sleep(2000);
            if (device.coapStopped) throw new Error('Device has been deleted');

            let message = {
                state: {
                    desired: {
                        CommandType: 'app',
                        DeviceId: '',
                        EnduserId: '1'
                    }
                }
            };

            (message.state.desired)[key] = value;
            const payload = encodeControlPayload(message, controlCounter);
            const response = await requestCommandWithRetries(coap, target, targetString + '/sys/dev/control',
                payload, device, true);
            device.log('CoAP control acknowledged: ' + key);
            return { status: response.payload ? response.payload.toString('utf-8') : '' };
        } catch (error) {
            resetClientSafely(coap, target);
            throw error;
        }
    }
})();
