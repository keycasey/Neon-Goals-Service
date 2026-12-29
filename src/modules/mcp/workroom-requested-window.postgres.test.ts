import { expect, test } from 'bun:test';
import { PrismaClient } from '@prisma/client';
import { createWorkroomOwnerPairingHost } from './workroom-owner-pairing-host';

const url = process.env.WORKROOM_DM_REQUEST_TEST_DATABASE_URL;
test.skipIf(!url)('request-only pairing preserves exact scope, one window, deadline and cooldown', async () => {
  const target = new URL(url!);
  expect(target.hostname).toBe('127.0.0.1');
  expect(target.pathname).toBe('/workroom_dm_request_fixture');
  const db = new PrismaClient({ datasourceUrl: url });
  const scope = { issuer: 'https://fixture.invalid', guildId: '130000000000000001',
    parentId: '130000000000000002', conversationId: '130000000000000003', senderId: '130000000000000004',
    applicationId: '130000000000000005', accountId: 'fixture' };
  const options = { db, readPolicy: () => scope, verifyDiscordReceipt: async () => false,
    stageVerifiedOwner: async () => { throw new Error('Unexpected owner stage'); } };
  const host = createWorkroomOwnerPairingHost({ ...options, isExpectedOwner: () => true });
  const current = () => {};
  try {
    expect(await createWorkroomOwnerPairingHost(options).openRequestedWindow(scope, current)).toBeNull();
    expect(await host.openRequestedWindow({ ...scope, conversationId: scope.guildId }, current)).toBeNull();
    expect(await host.openRequestedWindow(scope, () => { throw new Error('attestation lost'); })).toBeNull();
    const results = await Promise.all([host.openRequestedWindow(scope, current), host.openRequestedWindow(scope, current)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const intent = results.find(Boolean)!;
    const messageId = '130000000000000006';
    expect(await host.readRequestedLaunchBind(intent.transactionId, messageId, current)).toBeNull();
    expect(await host.bindLaunchControl(intent.transactionId, messageId)).toEqual({ bound: true });
    expect(await host.readRequestedLaunchBind(intent.transactionId, scope.senderId, current)).toBeNull();
    expect(await host.readRequestedLaunchBind(intent.transactionId, messageId, current)).toEqual({ ...intent, messageId });
    expect(await host.disposeExact(intent.transactionId)).toEqual({ disposed: true });
    expect(await host.openRequestedWindow(scope, current)).toBeNull();
  } finally {
    await db.$disconnect();
  }
});
