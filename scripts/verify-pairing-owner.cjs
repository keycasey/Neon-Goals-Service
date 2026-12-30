// Isolated, migrated PG only. No Discord, production config or external network.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { mkdtemp, writeFile, rm, readdir } = require('node:fs/promises');
const { ConfigService } = require('@nestjs/config');
const { PrismaClient } = require('@prisma/client');
const { WorkroomOwnerPairingRuntime } = require('../dist/src/modules/mcp/workroom-owner-pairing.runtime');
const { pairingOwnerPin, matchesPairingOwner, readWorkroomPairingServingFile } =
  require('../dist/src/modules/mcp/workroom-owner-pairing-serving-config');

async function main(stream = false) {
  const url = new URL(process.env.PAIRING_SETTINGS_TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert.notEqual(url.port,'32771');
  assert.equal(url.pathname,'/pairing_settings_fixture');
  const db = new PrismaClient({ datasourceUrl: url.href });
  const directory = await mkdtemp('/tmp/neon-owner-');
  const file = directory + '/serving.json';
  const config = new ConfigService({ PORT:'3001', WORKROOM_PAIRING_PROCESS_ROLE:'serving',
    WORKROOM_PAIRING_SERVING_FILE:file });
  const scope = { issuer:randomUUID(), guildId:'111111111111111111', parentId:'222222222222222222',
    conversationId:'333333333333333333', senderId:'444444444444444444', applicationId:'555555555555555555',
    accountId:'fixture' };
  const paths = { enabled:true, directory, scope, socketPath:directory+'/return.sock', operatorPath:directory+'/op.sock' };
  const ownerRef=randomUUID(), other=randomUUID(), salt=randomBytes(32).toString('base64url');
  const pin=pairingOwnerPin(scope,salt,ownerRef);
  const write = data => writeFile(file,JSON.stringify(data),{ mode:0o600 });
  const proof = { ownerRef, sessionBinding:'a'.repeat(64), assertCurrent() {} };
  const legacy = new WorkroomOwnerPairingRuntime(db,config);
  const runtime = new WorkroomOwnerPairingRuntime(db,config);
  try {
    await write(paths);
    await legacy.onModuleInit();
    assert.equal(legacy.isPairingActive(),false);
    assert.equal(legacy.hostControls(),undefined);
    assert.deepEqual(await readdir(directory),['serving.json']);
    await write({...paths,expectedOwner:{salt,pin,ownerRef}});
    await assert.rejects(readWorkroomPairingServingFile(file));
    await write({...paths,expectedOwner:{salt,pin}});
    const serving=await readWorkroomPairingServingFile(file);
    assert(matchesPairingOwner(serving,ownerRef));
    for(const key of Object.keys(scope)) {
      const changed={...scope,[key]:key==='issuer'||key==='accountId'?'changed':'999999999999999999'};
      assert(!matchesPairingOwner({...serving,scope:changed},ownerRef));
    }
    await db.user.createMany({ data:[ownerRef,other].map(id=>({id,name:'Fixture',email:id+'@example.invalid'})) });
    await runtime.onModuleInit();
    assert(runtime.isPairingActive());
    if (stream) {
      await require('./qa/workroom-admitted-stream.cjs')({ runtime, directory, scope, db, proof });
      return;
    }
    const controls=runtime.hostControls();
    const {transactionId}=await controls.open(60);
    assert.equal(await runtime.beginBrowser({...proof,ownerRef:other}),null);
    const [row]=await db.$queryRaw`SELECT "ownerRef" IS NULL AND "browserBinding" IS NULL AND phrase IS NULL AS untouched
      FROM "WorkroomPrivateOwnerPairing" WHERE id=${transactionId}::uuid`;
    assert(row.untouched);
    const view=await runtime.beginBrowser(proof);
    assert.equal(view.transactionId,transactionId);
    assert.equal(await runtime.startSettings(transactionId,{...proof,tabKey:"a".repeat(43)}),null);
    assert.equal(await runtime.beginBrowser({...proof,sessionBinding:'b'.repeat(64)}),null);
    assert.equal(await runtime.completeBrowser(transactionId,proof),null);
    assert.equal((await controls.disposeExact(transactionId)).disposed,true);
    console.log('PASS: legacy inactive, raw ID refused, exact scope, wrong first browser untouched, owner bound, other session and missing receipt denied');
  } finally {
    await runtime.onModuleDestroy();
    await legacy.onModuleDestroy();
    await db.$executeRaw`DELETE FROM "WorkroomPrivateOwnerPairing" WHERE scope->>'issuer'=${scope.issuer}`;
    await db.user.deleteMany({where:{id:{in:[ownerRef,other]}}});
    await db.$disconnect();
    await rm(directory,{recursive:true,force:true});
  }
}
main().then(()=>main(true)).catch(error=>{ console.error(error.name,error.code||'check failed',error.stack?.split('\n').find(line=>line.includes('verify-pairing-owner.cjs'))); process.exitCode=1; });
