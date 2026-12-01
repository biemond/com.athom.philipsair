(function () {

    const https = require('http')
    var aesjs = require('aes-js');
    var bigInt = require("big-integer");
    var pkcs7 = require('pkcs7');

    let a = bigInt('35315308132206205938053219356172167184243234521329128101814628093311586402304');
    let G = bigInt('A4D1CBD5C3FD34126765A442EFB99905F8104DD258AC507FD6406CFF14266D31266FEA1E5C41564B777E690F5504F213160217B4B01B886A5E91547F9E2749F4D7FBD7D3B9A92EE1909D0D2263F80A76A6A24C087A091F531DBF0A0169B6A28AD662A4D18E73AFA32D779D5918D08BC8858F4DCEF97C2A24855E6EEB22B3B2E5', 16)
    let P = bigInt('B10B8F96A080E01DDE92DE5EAE5D54EC52C99FBCFB06A3C69A6A9DCA52D23B616073E28675A23D189838EF1E2EE652C013ECB4AEA906112324975C3CD49B83BFACCBDD7D90C4BD7098488E9C219A73724EFFD6FAE5644738FAA31A4FF55BCCC0A151AF5F0DC8B4BD45BF37DF365C1A65E68CFDA76D4DA708DF1FB2BC2E4A4371', 16)

    var philipsair = exports;

    let key_128 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const iv = new Uint8Array(key_128);

    function aes_decrypt2(data, key) {
        var aesCbc = new aesjs.ModeOfOperation.cbc(key, iv);
        var decryptedBytes = aesCbc.decrypt(data);
        return decryptedBytes;
    }

    function aes_encrypt2(data, key) {
        var aesCbc = new aesjs.ModeOfOperation.cbc(key, iv);
        var encryptedBytes = aesCbc.encrypt(data);
        return Buffer.from(encryptedBytes).toString('base64');
    }

    function clean(data) {
        data = data.trimRight().replace(/\\n/g, "\\n")
            .replace(/\\'/g, "\\'")
            .replace(/\\"/g, '\\"')
            .replace(/\\&/g, "\\&")
            .replace(/\\r/g, "\\r")
            .replace(/\\t/g, "\\t")
            .replace(/\\b/g, "\\b")
            .replace(/\\f/g, "\\f");
        // remove non-printable and other non-valid JSON chars
        console.log("clean " + data);
        data = data.replace(/[\u0000-\u0019]+/g, "");
        return JSON.parse(data);
    }

    // active functions()  -------------------------------------  active functions()  --------------------------------------------

    philipsair.getInitData = function getInitData(settings) {
        console.log("settings " + JSON.stringify(settings));

        return new Promise((resolve, reject) => {
            getSecretData(settings, (error, jsonobj) => {
                if (jsonobj) {
                    resolve(jsonobj);
                } else {
                    reject(error);
                }
            });
        });
    }

    philipsair.getCurrentStatusData = function getCurrentStatusData(settings) {
        return getCurrentData(settings);
    }

    philipsair.setValueAirData = function setValueAirData(value, settings) {
        console.log("value " + value)
        console.log("settings " + JSON.stringify(settings));

        return new Promise((resolve, reject) => {
            setValueData(value, settings, (error, jsonobj) => {
                if (jsonobj) {
                    resolve(jsonobj);
                } else {
                    reject(error);
                }
            });
        });
    }

    function getSecretData(settings, callback) {
        console.log("getSecretData " + settings.ipkey);
        let A = G.modPow(a, P)
        let objA = { "diffie": A.toString(16) }
        let json = JSON.stringify(objA);

        const options = {
            protocol: 'http:',
            path: '/di/v1/products/0/security',
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': json.length
            }
        }

        options.hostname = settings.ipkey;

        const req = https.request(options, res => {
            console.log("exchange keys");
            console.log('-------------------')
            console.log(`statusCode: ${res.statusCode}`)

            let body = "";
            let sharedSecretText = "";
            res.on("data", data => {
                body += data;
            });
            res.on("end", () => {
                if (res.statusCode == 200) {
                    try {
                        console.log("resp: " + body.toString());
                        let respJson = JSON.parse(body.toString());
                        let key = respJson.key;
                        console.log("key: " + key);
                        console.log("hellman: " + respJson.hellman);
                        let hellman = bigInt(respJson.hellman, 16);
                        let secret = hellman.modPow(a, P);
                        let sharedSecret = aes_decrypt2(Buffer.from(key, 'hex'), Buffer.from(secret.toString(16), 'hex').slice(0, 16));
                        sharedSecret = sharedSecret.slice(0, 16);
                        sharedSecretText = aesjs.utils.hex.fromBytes(sharedSecret);
                    }
                    catch (error) {
                        sharedSecretText = "ERROR";
                    }
                    // console.log("sharedSecret: " + sharedSecretText);
                } else {
                    sharedSecretText = "ERROR";
                }
                return callback(null, sharedSecretText);
            })
        })

        req.on('error', error => {
            console.log('error ' + error.code + ' - ' + error);
            if ( error.code == "ECONNRESET") {
                getSecretData(settings, callback);
            } else {
                req.abort();
                return callback(null, "ERROR");
            }
        })
        req.on('timeout', function () {
            console.log('timeout');
            req.abort();
            return callback(null, "ERROR");
        }
        );
        req.setTimeout(6000);
        req.write(json)
        req.end()
    }

    function decodeResponse(body, sharedSecretText) {
        const encoded = body.trim().replace(/\s/g, '');
        if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1) {
            throw new Error('response is not valid base64 ciphertext');
        }
        const payload = Buffer.from(encoded, 'base64');
        if (payload.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
            throw new Error('response is not valid base64 ciphertext');
        }
        if (payload.length === 0 || payload.length % 16 !== 0) {
            throw new Error('invalid ciphertext length: ' + payload.length + ' bytes (expected a multiple of 16)');
        }
        if (typeof sharedSecretText !== 'string' || !/^[a-fA-F0-9]{32}$/.test(sharedSecretText)) {
            throw new Error('missing or invalid shared secret; pair the device again');
        }
        const data = aes_decrypt2(payload, Buffer.from(sharedSecretText, 'hex'));
        return clean(aesjs.utils.utf8.fromBytes(data.slice(2)));
    }

    function requestEncryptedResponse(options, sharedSecretText, callback, requestBody) {
        let settled = false;
        let req;
        const context = options.method + ' ' + options.hostname + options.path;
        const finish = (error, json) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            callback(error, json);
        };
        const timeout = setTimeout(() => {
            finish(new Error(context + ': HTTP request timed out'));
            if (req) req.destroy();
        }, 6000);
        try {
            req = https.request(options, res => {
                const chunks = [];
                res.on('data', chunk => {
                    if (!settled) chunks.push(Buffer.from(chunk));
                });
                res.on('error', error => finish(new Error(context + ': ' + error.message)));
                res.on('aborted', () => finish(new Error(context + ': HTTP response aborted')));
                res.on('end', () => {
                    if (settled) return;
                    let json;
                    try {
                        if (res.statusCode !== 200) throw new Error('HTTP status ' + res.statusCode);
                        if (res.complete === false) throw new Error('incomplete HTTP response');
                        json = decodeResponse(Buffer.concat(chunks).toString('utf8'), sharedSecretText);
                    } catch (error) {
                        finish(new Error(context + ': ' + error.message));
                        return;
                    }
                    finish(null, json);
                });
            });
            req.on('error', error => finish(new Error(context + ': ' + error.message)));
            req.end(requestBody);
        } catch (error) {
            finish(new Error(context + ': ' + error.message));
            if (req) req.destroy();
        }
    }

    function sendRequest(url, hostname, sharedSecretText, callback) {
        requestEncryptedResponse({
            protocol: 'http:',
            method: 'GET',
            hostname,
            path: url
        }, sharedSecretText, callback);
    }

    async function getCurrentData(settings) {
        const read = url => new Promise((resolve, reject) => {
            sendRequest(url, settings.ipkey, settings.secretkey, (error, json) => {
                if (error) reject(error);
                else resolve(json);
            });
        });
        const status = await read('/di/v1/products/1/air');
        const firmware = await read('/di/v1/products/0/firmware');
        const filter = await read('/di/v1/products/1/fltsts');
        return { status, firmware, filter, error: null };
    }

    function setValueData(value, settings, callback) {
        console.log("setValueData " + settings.ipkey);

        let jsonValues = 'AA' + value;
        console.log(jsonValues);
        let dataBytes = pkcs7.pad(aesjs.utils.utf8.toBytes(jsonValues));
        console.log(dataBytes);
        let dataBytesEncrypted = aes_encrypt2(dataBytes, Buffer.from(settings.secretkey, 'hex'));
        console.log(dataBytesEncrypted);

        const optionsPut2 = {
            protocol: 'http:',
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': dataBytesEncrypted.length
            }
        }
        optionsPut2.hostname = settings.ipkey;
        optionsPut2.path = '/di/v1/products/1/air';

        requestEncryptedResponse(optionsPut2, settings.secretkey, callback, dataBytesEncrypted);
    }
})();
