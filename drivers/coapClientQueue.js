const { MessageType } = require('node-coap-client/build/Message');

const configuredClients = new WeakSet();
const MAX_MESSAGE_ID = 0xffff;

function configureCoapClientQueue(client) {
    if (configuredClients.has(client)) return;
    configuredClients.add(client);

    const getConnection = client.getConnection;
    const doSend = client.doSend;
    const forgetRequest = client.forgetRequest;
    let lastMessageId = 0;
    const connections = new WeakSet();
    let drainScheduled = false;

    client.getConnection = async function (origin) {
        const connection = await getConnection.call(this, origin);
        if (!connections.has(connection)) {
            // v2.1.0 starts each socket at ID 0 but tracks requests by ID across all sockets.
            Object.defineProperty(connection, 'lastMsgId', {
                get() {
                    while (client.pendingRequestsByMsgID.has(lastMessageId % MAX_MESSAGE_ID + 1)) {
                        lastMessageId = lastMessageId % MAX_MESSAGE_ID + 1;
                    }
                    return lastMessageId;
                },
                set(value) { lastMessageId = value; },
            });
            connections.add(connection);
        }
        return connection;
    };

    client.doSend = function (connection, request, message) {
        // Observe notifications can keep a NON request open indefinitely. Only
        // a confirmable send can occupy the slot that is released by an ACK.
        const pending = message.type === MessageType.CON && request && request.connection === connection;
        return doSend.call(this, connection, pending ? request : null, message);
    };

    client.workOffSendQueue = function () {
        const busy = new Set();
        for (const request of client.pendingRequestsByMsgID.values()) {
            if (request.concurrency > 0) busy.add(request.connection);
        }

        // Keep one confirmable request in flight per connection. A silent
        // purifier must not consume the slot for every other purifier.
        for (let index = 0; index < client.sendQueue.length;) {
            const { connection, message } = client.sendQueue[index];
            const request = client.pendingRequestsByMsgID.get(message.messageId);
            if (!request || request.connection !== connection || request.originalMessage !== message) {
                client.sendQueue.splice(index, 1);
                continue;
            }
            if (busy.has(connection)) {
                index++;
                continue;
            }
            client.sendQueue.splice(index, 1);
            if (message.type === MessageType.CON) busy.add(connection);
            client.doSend(connection, request, message);
        }
    };

    client.forgetRequest = function (which) {
        forgetRequest.call(this, which);
        // The library removes the request before clearing its concurrency, so
        // it does not wake the queue on timeout. Drain after cleanup and reset.
        if (drainScheduled || !client.sendQueue.length) return;
        drainScheduled = true;
        queueMicrotask(() => {
            drainScheduled = false;
            client.workOffSendQueue();
        });
    };
}

module.exports = { configureCoapClientQueue };
