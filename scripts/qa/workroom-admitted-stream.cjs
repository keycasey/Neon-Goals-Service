// Fixture sockets only. No SSH, public listener, real identity or Discord call.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer, createConnection } = require('node:net');
const { createInterface } = require('node:readline');

module.exports = async function verifyStream({ runtime, directory, scope, db, proof }) {
  const path = directory + '/fixture.sock';
  const listener = createServer();
  listener.listen(path);
  await once(listener, 'listening');
  const clients = [];
  async function attach(attest) {
    const accepted = once(listener, 'connection');
    const socket = createConnection(path);
    clients.push(socket);
    socket.setTimeout(5000, () => socket.destroy());
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const [server] = await accepted;
    const done = runtime.serveAdmittedRequest(server, attest);
    return {
      send(frame) { socket.write(JSON.stringify(frame) + '\n'); },
      async read() { return JSON.parse((await lines.next()).value); },
      async closed() { await done; assert.equal((await lines.next()).done, true); },
    };
  }
  const rows = () => db.$queryRaw`SELECT id, "launchMessageId", "discordReceipt", "expiresAt"
    FROM "WorkroomPrivateOwnerPairing" WHERE scope->>'issuer'=${scope.issuer}`;
  try {
    const denied = await attach(() => { throw Error('not admitted'); });
    await denied.closed();
    let current = true;
    const stale = await attach(() => assert(current));
    const overlap = await attach(() => {});
    await overlap.closed();
    current = false;
    stale.send({ op: 'request', scope });
    await stale.closed();
    assert.deepEqual(await rows(), []);
    const active = await attach(() => {});
    active.send({ op: 'request', scope });
    const intent = await active.read();
    assert.deepEqual(intent.scope, scope);
    const locator = { transactionId: intent.transactionId, messageId: '666666666666666666' };
    active.send({ op: 'bind', ...locator });
    assert.deepEqual(await active.read(), { ok: true });
    active.send({ op: 'check', ...locator });
    assert.deepEqual(await active.read(), { ...intent, messageId: locator.messageId });
    await active.closed();
    const retry = await attach(() => {});
    retry.send({ op: 'request', scope });
    await retry.closed();
    const saved = await rows();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, intent.transactionId);
    assert.equal(saved[0].launchMessageId, locator.messageId);
    assert.equal(saved[0].expiresAt.getTime(), intent.expiresAt);
    assert.equal(saved[0].discordReceipt, null);
    const view = await runtime.beginBrowser(proof);
    assert.equal(view.transactionId, intent.transactionId);
    assert.equal(view.expiresAt.getTime(), intent.expiresAt);
    assert.equal(await runtime.completeBrowser(intent.transactionId, proof), null);
    console.log('PASS admitted stream: denial, overlap, withdrawal, exact bind, same browser window, replay and missing receipt');
  } finally {
    for (const socket of clients) socket.destroy();
    listener.close();
  }
};
