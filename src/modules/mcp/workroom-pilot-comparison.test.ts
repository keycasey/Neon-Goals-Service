import {expect,test} from 'bun:test';
import {ConfigService} from '@nestjs/config';
import {randomBytes} from 'node:crypto';
import {createServer} from 'node:http';
import {chmod,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {ombCandidates} from './omb-candidates';

test('pilot lookup accepts canonical browser pins only for the exact owner, team, issuer and thread',async()=>{
 const pathDir=await mkdtemp('/tmp/workroom-pin-fixture-');
 const path=pathDir+'/binding.json',socket=pathDir+'/lookup.sock';
 const issuer='fixture-issuer',thread='100000000000000073',subject='fixture-worker';
 const salt=randomBytes(32).toString('base64url'),bearer=randomBytes(32).toString('base64url');
 // Same canonical encoding as browser Web Crypto, only synthetic inputs.
 const pin=async(purpose:string,...ids:string[])=>Buffer.from(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(JSON.stringify(['neon-workroom-pilot-v1',purpose,salt,issuer,thread,...ids])))).toString('hex');
 const ownerPin=await pin('owner','owner'),teamPin=await pin('team','owner','team');
 const team={ownerPin,teamPin,validUntil:new Date(Date.now()+60000).toISOString(),links:[{conversationId:thread,subject}]};
 const binding={version:'neon-workroom-pilot-v1',issuer,bearer,teams:[team]};
 const env={
  WORKROOM_AGENT_ISSUER:issuer,WORKROOM_PILOT_DISCORD_THREAD_ID:thread,WORKROOM_PILOT_PIN_SALT:salt,
  WORKROOM_PILOT_OWNER_PIN:ownerPin,WORKROOM_OMB_BINDINGS_FILE:path,WORKROOM_OMB_LOOKUP_SOCKET:socket,
 };
 const lookup=ombCandidates(new ConfigService(env));
 const save=(value:object)=>writeFile(path,JSON.stringify(value),{mode:0o600});
 let calls=0;
 const server=createServer((req,res)=>{
  calls++;
  if(req.headers.authorization!=='Bearer '+bearer)res.writeHead(403).end();
  else res.end(JSON.stringify({conversationId:thread,principalId:subject}));
 });
 try{
  await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(socket,resolve));
  const deny=(f=lookup)=>expect(f('owner','team')).rejects.toThrow('OMB lookup unavailable');
  await deny();
  for(const wrong of [
   {...binding,version:undefined,teams:[{ownerId:'owner',teamId:'team',validUntil:team.validUntil,links:team.links}]},
   {...binding,issuer:'other'},
   {...binding,teams:[{...team,teamPin:ownerPin}]},
   {...binding,teams:[{...team,links:[{conversationId:'123456789123456789',subject}]}]},
   {...binding,teams:[{...team,validUntil:new Date(0).toISOString()}]},
   {...binding,teams:[team,team]},
  ]){
   await save(wrong);
   await deny();
  }
  await save(binding);
  await expect(lookup('other','team')).rejects.toThrow();
  await expect(lookup('owner','other')).rejects.toThrow();
  await deny(ombCandidates(new ConfigService({...env,WORKROOM_PILOT_OWNER_ID:'owner'})));
  await deny(ombCandidates(new ConfigService({...env,WORKROOM_PILOT_PIN_SALT:undefined})));
  await chmod(path,0o644);await deny();await chmod(path,0o600);
  expect(calls).toBe(0);
  expect(await lookup('owner','team')).toMatchObject([{ownerId:'owner',teamId:'team',issuer,conversationId:thread,subject}]);
  expect(calls).toBe(1);
 }finally{
  server.close();
  await rm(pathDir,{recursive:true,force:true});
 }
});
