const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { CoapClient } = require('node-coap-client');
const { Message } = require('node-coap-client/build/Message');
const { configureCoapClientQueue } = require('../drivers/coapClientQueue');

test('idle observations on two purifiers leave the CoAP command queue free', async (t) => {
    const sent = [];
    t.mock.method(CoapClient, 'getSocket', async () => {
        const socket = new EventEmitter();
        socket.send = (packet, origin) => sent.push({ packet: Message.parse(packet), origin: origin.toString() });
        socket.close = () => {};
        return socket;
    });
    configureCoapClientQueue(CoapClient);
    const kitchen = 'coap://192.0.2.1:5683';
    const bedroom = 'coap://192.0.2.2:5683';
    try {
        for (const endpoint of [kitchen, bedroom]) {
            await CoapClient.observe(endpoint + '/sys/dev/status', 'get', () => {}, undefined, {
                confirmable: false, retransmit: false,
            });
        }
        assert.equal(sent.length, 2);
        assert.notEqual(sent[0].packet.messageId, sent[1].packet.messageId);
        CoapClient.reset('192.0.2.1');
        assert.equal(CoapClient.pendingRequestsByMsgID.size, 1);
        const pending = CoapClient.request(kitchen + '/sys/dev/sync', 'post', Buffer.from('00000000'), {
            retransmit: false,
        });
        const cancelled = assert.rejects(pending, /CoapClient was reset/);
        // Waiting for the connection alone would hide a command stuck in the library's send queue.
        await CoapClient.tryToConnect(kitchen);
        assert.equal(sent.length, 3);
        assert.equal(sent[2].origin, kitchen);
        assert.equal(new Set(sent.map(({ packet }) => packet.messageId)).size, 3);
        CoapClient.reset('192.0.2.1');
        await cancelled;
    } finally {
        CoapClient.reset();
    }
});

test('an unanswered sync on one device leaves another device free to sync and observe', async (t) => {
    const sent = [];
    t.mock.method(CoapClient, 'getSocket', async () => {
        const socket = new EventEmitter();
        socket.send = (packet, origin) => sent.push({ packet: Message.parse(packet), origin: origin.toString(), socket });
        socket.close = () => {};
        return socket;
    });
    configureCoapClientQueue(CoapClient);
    const bedroom = 'coap://192.0.2.1:5683';
    const kitchen = 'coap://192.0.2.2:5683';
    const sync = '/sys/dev/sync';
    try {
        const silent = CoapClient.request(bedroom + sync, 'post', Buffer.from('00000000'), { retransmit: false });
        const silentCancelled = assert.rejects(silent, /CoapClient was reset/);
        await CoapClient.tryToConnect(bedroom);
        assert.equal(sent.length, 1);

        const kitchenSync = CoapClient.request(kitchen + sync, 'post', Buffer.from('00000000'), { retransmit: false });
        kitchenSync.catch(() => {});
        await CoapClient.tryToConnect(kitchen);
        assert.deepEqual(sent.map(entry => entry.origin), [bedroom, kitchen]);
        const { packet, socket } = sent[1];
        const { MessageType, MessageCodes } = require('node-coap-client/build/Message');
        socket.emit('message', new Message(1, MessageType.ACK, MessageCodes.success.content,
            packet.messageId, packet.token, [], Buffer.from('00000001')).serialize());
        assert.equal((await kitchenSync).payload.toString(), '00000001');
        await CoapClient.observe(kitchen + '/sys/dev/status', 'get', () => {}, undefined, {
            confirmable: false, retransmit: false,
        });
        assert.equal(sent.length, 3);

        // Cancel a request still queued on the silent endpoint. Cleanup must not send it.
        const queued = CoapClient.request(bedroom + '/sys/dev/control', 'post', Buffer.from('command'), { retransmit: false });
        const queuedCancelled = assert.rejects(queued, /CoapClient was reset/);
        await CoapClient.tryToConnect(bedroom);
        assert.equal(sent.length, 3);
        CoapClient.reset('192.0.2.1');
        await Promise.all([silentCancelled, queuedCancelled]);
        assert.equal(sent.length, 3);
        assert.equal(CoapClient.sendQueue.length, 0);
        assert.equal(CoapClient.pendingRequestsByMsgID.size, 1);
    } finally {
        CoapClient.reset();
    }
});
