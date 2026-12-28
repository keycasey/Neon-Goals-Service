// Run with node after build:deploy. No external database, identity or credentials.
const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { JwtService } = require('@nestjs/jwt');
const { ConfigService } = require('@nestjs/config');
const { Module } = require('@nestjs/common');
const { NestFactory, APP_GUARD } = require('@nestjs/core');
const { ThrottlerModule, ThrottlerGuard } = require('@nestjs/throttler');
const { WorkroomAgentReadsController, WorkroomThrottleGuard } = require('../dist/src/modules/workroom/workroom-agent-reads.controller');
const { PrismaService } = require('../dist/src/config/prisma.service');
const { TEAM_CANDIDATES } = require('../dist/src/modules/mcp/team-access.controller');
const keys = () => generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type:'pkcs8',format:'pem' },
  publicKeyEncoding:{ type:'spki',format:'pem' } });
const { privateKey, publicKey } = keys();
const issuer = 'https://fixture.invalid';
const config = new ConfigService({ WORKROOM_PROJECTS_ENABLED:'true', WORKROOM_AGENT_READS_ENABLED:'true',
  WORKROOM_AGENT_READ_VERIFY_KEY:publicKey, WORKROOM_AGENT_ISSUER:issuer });
const signed = new JwtService({ privateKey });
const fake = new JwtService({ privateKey:keys().privateKey });
const conversations = ['123456789123456780','123456789123456781'];
const pins = conversations.map((conversationId,i) => ({ conversationId, subject:'agent'+i, issuer,
  ownerId:'owner', teamId:'team', validUntil:new Date(Date.now()+60000) }));
const db = {
  workroomAgentGrant:{findFirst: async ({where})=>pins.some(p=>p.subject===where.subject && p.conversationId===where.discordConversationId)
    ? { id:'grant',projectId:'project',project:{ownerId:'owner'} } : null },
  goalMcpMember:{findMany:async()=>[{id:'member',teamId:'team',enrollmentVersion:0}]},
};
class Fixture {}
Module({ imports:[ThrottlerModule.forRoot([{ttl:60000,limit:10}])], controllers:[WorkroomAgentReadsController],
  providers:[{provide:ConfigService,useValue:config},{provide:PrismaService,useValue:db},
    {provide:TEAM_CANDIDATES,useValue:async()=>pins},{provide:APP_GUARD,useClass:WorkroomThrottleGuard || ThrottlerGuard}] })(Fixture);
(async()=>{
 const app=await NestFactory.create(Fixture,{logger:false,abortOnError:false});
 try {
   await app.listen(0,'127.0.0.1');
   const url=await app.getUrl()+'/workroom/agent/read';
   const send=async (i, signer=signed, conversationId=conversations[i])=>{
     const token=signer.sign({sub:'agent'+i,conversationId,read:{op:'discover'}},
       {issuer,algorithm:'RS256',audience:'neon-workroom-agent-read',expiresIn:15});
     const res=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+token}});
     await res.text();return res.status;
   };
   for(let i=0;i<10;i++) assert.equal(await send(0),200);
   assert.equal(await send(0),429);
   const second=await send(1);
   console.log('after A hits 429, B first request:',second);
   assert.equal(second,200);
   for(let i=0;i<10;i++) assert.equal(await send(i,fake,conversations[i%2]),401);
   assert.equal(await send(27,fake,conversations[1]),429);
   assert.equal(await send(1),200);
   assert.equal(await send(0,signed,conversations[1]),429);
   console.log('PASS one IP, independent signed agents; forged subjects share IP limit, changing route cannot reset subject limit');
 } finally { await app.close(); }
})().catch(e=>{console.error(e);process.exitCode=1});
