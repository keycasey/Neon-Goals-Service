import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConnection, createServer, type Socket } from 'node:net';
import { pathToFileURL } from 'node:url';
import { serveWorkroomPairingRequestStream } from '../../src/modules/mcp/workroom-pairing-request-stream';

const clientPath = process.env.WORKROOM_DM_GATEWAY_STREAM_CLIENT;
test('matched Gateway/Service stream uses one ordered exchange and rejects replay', { skip: !clientPath }, async () => {
  const { createWorkroomDmService } = await import(pathToFileURL(clientPath!).href);
  const scope = { issuer: 'https://fixture.invalid', guildId: '130000000000000001',
    parentId: '130000000000000002', conversationId: '130000000000000003', senderId: '130000000000000004',
    applicationId: '130000000000000005', accountId: 'fixture' };
  const transactionId = '10000000-0000-4000-8000-000000000001';
  const messageId = '130000000000000006';
  const intent = { scope, transactionId, expiresAt: Date.now() + 120_000 } as const;
  let serverSocket: Socket | undefined;
  let client: Socket | undefined;
  const steps: string[] = [];
  const server = createServer(socket => {
    serverSocket = socket;
    void serveWorkroomPairingRequestStream(socket, {
      openRequestedWindow: async (actual, current) => {
        current(); assert.deepEqual(actual, scope); steps.push('request'); return intent;
      },
      bindLaunchControl: async (tx, message) => {
        assert.deepEqual([tx, message], [transactionId, messageId]);
        steps.push('bind'); return { bound: true };
      },
      readRequestedLaunchBind: async (tx, message, current) => {
        current(); assert.deepEqual([tx, message], [transactionId, messageId]);
        steps.push('check'); return { ...intent, messageId };
      },
    }, () => {});
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Fixture listener failed');
    client = createConnection({ host: '127.0.0.1', port: address.port });
    await new Promise<void>((resolve, reject) => client!.once('connect', resolve).once('error', reject));
    const bridge = createWorkroomDmService(client, () => {});
    assert.deepEqual(await bridge.openWindow(scope), intent);
    await bridge.bindPosted({ transactionId, messageId });
    assert.deepEqual(await bridge.readExactBind({ transactionId, messageId }), { ...intent, messageId });
    await assert.rejects(bridge.openWindow(scope));
    assert.deepEqual(steps, ['request', 'bind', 'check']);
  } finally {
    client?.destroy();
    serverSocket?.destroy();
    server.close();
  }
});
