// Invoked only by workroom-admission-fixture.py in a private mount namespace.
require('reflect-metadata');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const {ConfigService}=require('@nestjs/config');
const {PrismaClient}=require('@prisma/client');
const {WorkroomOwnerPairingRuntime}=require('../../dist/src/modules/mcp/workroom-owner-pairing.runtime');
const {pairingOwnerPin}=require('../../dist/src/modules/mcp/workroom-owner-pairing-serving-config');

async function main(){
  const url=new URL(process.env.PAIRING_SETTINGS_TEST_DATABASE_URL);
  assert.equal(url.hostname,'127.0.0.1');
  assert(!['32771','5432',''].includes(url.port));
  assert.equal(url.pathname,'/pairing_settings_fixture');
  const db=new PrismaClient({datasourceUrl:url.href});
  const directory=fs.mkdtempSync('/tmp/admission-');
  const file=directory+'/serving.json';
  const scope={ issuer:randomUUID(), guildId:'111111111111111111',parentId:'222222222222222222',
    conversationId:'333333333333333333',senderId:'444444444444444444',applicationId:'555555555555555555',accountId:'fixture' };
  const salt=randomBytes(32).toString('base64url');
  const data=JSON.stringify({enabled:true,directory,scope,requestAdmission:'root-broker-v1',
    expectedOwner:{salt,pin:pairingOwnerPin(scope,salt,randomUUID())},
    socketPath:directory+'/return.sock',operatorPath:directory+'/operator.sock'});
  const digest=createHash('sha256').update(data).digest('hex');
  fs.writeFileSync(file,data,{mode:0o600});
  const runtime=new WorkroomOwnerPairingRuntime(db,new ConfigService({PORT:'3001',
    WORKROOM_PAIRING_PROCESS_ROLE:'serving',WORKROOM_PAIRING_SERVING_FILE:file}));
  try{
    await runtime.onModuleInit();
    assert(!fs.existsSync(directory+'/operator.sock'));
    const relay=()=>fs.statSync(directory+'/return.sock').ino;
    const before=relay();
    console.log(JSON.stringify({scope,digest}));
    await new Promise(resolve=>process.stdin.once('data',resolve));
    assert.equal(relay(),before);
    const rows=await db.$queryRaw`SELECT id,"launchMessageId","discordReceipt" FROM "WorkroomPrivateOwnerPairing" WHERE scope->>'issuer'=${scope.issuer}`;
    assert.equal(rows.length,process.argv[2]==='valid'?1:0);
    if(rows.length){
      assert.equal(rows[0].launchMessageId,'666666666666666666');
      assert.equal(rows[0].discordReceipt,null);
    }
  }finally{
    process.stdin.pause();
    await runtime.onModuleDestroy();
    await db.$executeRaw`DELETE FROM "WorkroomPrivateOwnerPairing" WHERE scope->>'issuer'=${scope.issuer}`;
    await db.$disconnect();
    fs.rmSync(directory,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
