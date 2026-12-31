import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { createWorkroomOwnerPairingHost } from './workroom-owner-pairing-host';
import { createWorkroomOwnerPairingCustody } from './workroom-owner-pairing-custody';

const url = process.env.PAIRING_SETTINGS_TEST_DATABASE_URL;
test.skipIf(!url)('Gateway-requested window: Settings without DM and one winner with DM', async () => {
  const target = new URL(url!);
  expect(target.hostname).toBe('127.0.0.1');
  expect(target.pathname).toBe('/pairing_settings_fixture');
  const db = new PrismaClient({ datasourceUrl: url });
  const ownerRef = randomUUID(), other = randomUUID();
  const scope = { issuer: randomUUID(), guildId: '111111111111111111', parentId: '222222222222222222',
    conversationId: '333333333333333333', senderId: '444444444444444444', applicationId: '555555555555555555', accountId: 'fixture' };
  const expectedDiscordOwnerId = '666666666666666666';
  const proof = { ownerRef, sessionBinding: 'a'.repeat(64), assertCurrent() {} };
  const { stageVerifiedOwner } = createWorkroomOwnerPairingCustody({ db, directory: '/unused',
    readScope: () => ({ issuer: scope.issuer, conversationId: scope.conversationId }) });
  type Options = Parameters<typeof createWorkroomOwnerPairingHost>[0];
  let witness: ReturnType<NonNullable<Options['settings']>['consume']>;
  const options: Options = { db, isExpectedOwner: browser => browser.ownerRef === ownerRef, readPolicy: () => scope, stageVerifiedOwner, verifyDiscordReceipt: async () => true };
  const host = createWorkroomOwnerPairingHost({ ...options, settings: {
    expectedDiscordOwnerId,
    isExpectedOwner: browser => browser.ownerRef === ownerRef,
    consume: () => { const current = witness; witness = undefined; return current; },
  } });
  const open = async () => {
    const intent = await host.openRequestedWindow(scope, proof.assertCurrent);
    expect(intent).toBeTruthy();
    const transactionId = intent!.transactionId;
    const [row] = await db.$queryRaw<{expiresAt:Date}[]>`SELECT "expiresAt" FROM "WorkroomPrivateOwnerPairing"
      WHERE id=${transactionId}::uuid`;
    expect(row.expiresAt.getTime()).toBe(intent!.expiresAt);
    return { transactionId, ownerRef, sessionBinding: proof.sessionBinding, discordUserId: expectedDiscordOwnerId,
      applicationId: scope.applicationId, deadlineMs: row.expiresAt.getTime(), verifiedAtMs: Date.now(), validUntilMs: Date.now()+30000 };
  };
  const staged = async () => (await db.$queryRaw<{n:number}[]>`SELECT count(*)::int n FROM "WorkroomPrivateOwnerComparison"
    WHERE issuer=${scope.issuer}`)[0].n;
  try {
    await db.user.createMany({data:[ownerRef,other].map(id=>({id,name:'Fixture',email:id+'@example.invalid'}))});
    const valid = await open(), key = valid.transactionId;
    expect(await createWorkroomOwnerPairingHost(options).completeSettings(key,proof)).toBeNull();
    expect(await host.beginBrowser({...proof,ownerRef:other})).toBeNull();
    expect(await host.completeSettings(key,proof)).toBeNull();
    expect(await staged()).toBe(0);
    witness = {...valid,discordUserId:scope.senderId};
    expect(await host.completeSettings(key,proof)).toBeNull();
    expect(await staged()).toBe(0);
    witness = valid;
    expect(await host.completeSettings(key,proof)).toEqual({paired:true});
    expect(await host.completeSettings(key,proof)).toBeNull();
    expect(await staged()).toBe(1);
    expect(await host.openRequestedWindow(scope, proof.assertCurrent)).toBeNull();
    expect((await db.$queryRaw<{discordReceipt:string|null}[]>`SELECT "discordReceipt" FROM "WorkroomPrivateOwnerPairing" WHERE id=${key}::uuid`)[0].discordReceipt).toBeNull();
    // The race is a different fixture; keep the first scoped comparison intact.
    scope.conversationId = '333333333333333334';
    const next = await open(), id = next.transactionId;
    const browser = await host.beginBrowser(proof);
    expect(browser?.transactionId).toBe(id);
    expect(browser?.expiresAt.getTime()).toBe(next.deadlineMs);
    expect(await host.browserConfirmation(id,proof)).toEqual({confirmed:false});
    expect(await host.browserConfirmation(randomUUID(),proof)).toBeNull();
    expect(await host.browserConfirmation(id,{...proof,ownerRef:other})).toBeNull();
    expect(await host.browserConfirmation(id,{...proof,sessionBinding:'b'.repeat(64)})).toBeNull();
    const discord = { scope, originMessageId:'666666666666666666', interactionId:'777777777777777777',
      originPrivate:false, assertCurrent() {} };
    await host.bindLaunchControl(id,discord.originMessageId);
    const view = await host.prepareDiscord(id,discord);
    const message = '888888888888888888';
    await host.recordDiscordPrompt(id,view!.viewId,message,discord);
    expect(await host.acknowledgeDiscord(id,view!.viewId,{...discord,originPrivate:true,
      originMessageId:message,interactionId:'999999999999999999'})).toEqual({confirmed:true});
    expect(await host.browserConfirmation(id,proof)).toEqual({confirmed:true});
    expect(await host.browserConfirmation(id,proof)).toEqual({confirmed:true});
    expect(await staged()).toBe(1);
    witness = next;
    const results = await Promise.all([host.completeBrowser(id,proof),host.completeSettings(id,proof)]);
    expect(await host.browserConfirmation(id,proof)).toBeNull();
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await staged()).toBe(2);
    scope.conversationId = '333333333333333335';
    const expired = await open();
    await db.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing" SET "expiresAt"=clock_timestamp()-interval '1 second'
      WHERE id=${expired.transactionId}::uuid`;
    expect(await host.browserConfirmation(expired.transactionId,proof)).toBeNull();
    witness = expired;
    expect(await host.completeSettings(expired.transactionId,proof)).toBeNull();
    expect(await staged()).toBe(2);
    scope.conversationId = '333333333333333336';
    expect(await host.startOwner({...proof,ownerRef:other})).toBeNull();
    const started = await host.startOwner(proof);
    expect(started).toBeTruthy();
    const txid = started!.transactionId;
    expect(await host.startOwner(proof)).toBeNull();
    expect(await host.bindLaunchControl(txid,message)).toBeNull();
    expect(await host.claimOwner({...scope,senderId:message},proof.assertCurrent)).toBeNull();
    const claims = await Promise.all([host.claimOwner(scope,proof.assertCurrent),host.claimOwner(scope,proof.assertCurrent)]);
    expect(claims.filter(item=>item?.pending)).toHaveLength(1);
    const claim = claims.find(item=>item?.pending);
    if (!claim?.pending) throw new Error('Missing prompt');
    expect(claim.transactionId).toBe(txid);
    expect(claim.phrase).toBe(started!.phrase);
    expect(await host.bindOwnerPrompt(txid,randomUUID(),message,proof.assertCurrent)).toBeNull();
    expect(await host.bindOwnerPrompt(txid,claim.viewId,message,proof.assertCurrent)).toEqual({ok:true});
    expect(await host.bindOwnerPrompt(txid,claim.viewId,message,proof.assertCurrent)).toBeNull();
    const dm = {...discord,originPrivate:true,originMessageId:message};
    expect(await host.acknowledgeDiscord(txid,claim.viewId,{...dm,scope:{...scope,senderId:message}})).toBeNull();
    expect(await host.acknowledgeDiscord(undefined,claim.viewId,dm)).toEqual({confirmed:true});
    expect(await host.acknowledgeDiscord(undefined,claim.viewId,dm)).toBeNull();
    expect(await host.completeBrowser(txid,{...proof,sessionBinding:'b'.repeat(64)})).toBeNull();
    expect(await host.browserConfirmation(txid,proof)).toEqual({confirmed:true});
    expect(await host.completeBrowser(txid,proof)).toEqual({paired:true});
    expect(await host.completeBrowser(txid,proof)).toBeNull();
    expect(await staged()).toBe(3);
    expect(await db.goalMcpTeam.count({where:{ownerId:ownerRef}})).toBe(0);
  } finally {
    await db.$executeRaw`DELETE FROM "WorkroomPrivateOwnerComparison" WHERE issuer=${scope.issuer}`;
    await db.$executeRaw`DELETE FROM "WorkroomPrivateOwnerPairing" WHERE scope->>'issuer'=${scope.issuer}`;
    await db.user.deleteMany({where:{id:{in:[ownerRef,other]}}});
    await db.$disconnect();
  }
},20000);
