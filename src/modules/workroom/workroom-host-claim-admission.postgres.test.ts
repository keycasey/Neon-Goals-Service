import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ownerLinks } from '../mcp/project-links';
import { createWorkroomHostClaimAdmission } from './workroom-host-claim-admission';

const url=process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('host claim preflight returns only the exact live native run and independently verified owner scope',async()=>{
 const db=new PrismaClient({datasourceUrl:url});
 const ownerId=randomUUID(),issuer='fixture-host-'+randomUUID(),subject='fixture-actor';
 const discord={guildId:'123456789123456700',conversationId:'123456789123456701',parentId:'123456789123456702',
  senderId:'123456789123456703',accountId:'default'};
 const route={instance:'private-omb',boardId:'board',assigneeId:'worker',publisherId:'publisher'};
 try {
  await db.user.create({data:{id:ownerId,email:ownerId+'@example.invalid',name:'Fixture'}});
  const project=await db.workroomProject.create({data:{ownerId,title:'Host preflight',outcome:'Fixture',repositoryId:'fixture-repo'}});
  const team=await db.goalMcpTeam.create({data:{ownerId}});
  const member=await db.goalMcpMember.create({data:{teamId:team.id,issuer,subject,role:'worker'}});
  const task=await db.workroomTask.create({data:{projectId:project.id,title:'Private title',acceptance:'Private description',issueNumber:17}});
  const delivery=await db.workroomDeliveryReceipt.create({data:{claimKey:randomUUID(),taskId:task.id,repositoryId:'fixture-repo',
   issueNumber:17,ombInstance:route.instance,boardId:route.boardId,assigneeId:route.assigneeId,publisherId:route.publisherId,
   attempts:1,ombThreadId:'immutable-thread'}});
  const lookupRow=()=>({ownerId,teamId:team.id,issuer,subject,conversationId:discord.conversationId,
    validUntil:new Date(Date.now()+30*60_000)});
  let lookupOverride:(()=>ReturnType<typeof lookupRow>[])|undefined;
  let expireRunInLookup=false;
  const lookup=async()=>{
   if(expireRunInLookup)runCurrent=false;
   return lookupOverride?.()??[lookupRow()];
  };
  const links=ownerLinks(db,lookup,issuer,()=>discord.conversationId);
  const selection={projectId:project.id,memberId:member.id};
  const review=await links.review(ownerId,selection);
  const {grantId}=await links.confirm(ownerId,{reviewId:review.reviewId,action:'allow_project_reads'});
  let enabled=true,runCurrent=true;
  const genuine={...discord,runId:'trusted-run',capability:'neon-workroom' as const,assertCurrent:()=>{
   if(!runCurrent)throw Error('retired');
  }};
  let admission:typeof genuine|undefined=genuine;
  const input={taskId:task.id,expectedRevision:task.revision};
  const hostRoute={...route,hostOnlyExtra:'not-part-of-pin'};
  const preflight=createWorkroomHostClaimAdmission({
   db,lookup,readAdmission:()=>admission,enabled:()=>enabled,
   policy:{...discord,issuer,subject,projectId:project.id,ownerId,teamId:team.id,memberId:member.id,syntheticTaskId:task.id,route:hostRoute},
  });
  expect(await preflight.authorize(input)).toBeNull();
  const allow=async(id=grantId)=>{
   const p=await links.reviewClaim(ownerId,{...selection,grantId:id});
   await links.confirmClaim(ownerId,{reviewId:p.reviewId,action:'allow_project_claim'});
  };
  await allow();
  const ready=await preflight.authorize(input);
  expect(ready?.pin).toMatchObject({...discord,...route,...input,actorId:route.assigneeId,projectId:project.id,
   grantId,threadId:'immutable-thread',deliveryRef:delivery.opaqueRef,memberId:member.id,memberVersion:0,runId:'trusted-run'});
  expect(typeof ready?.pin.claimVersion).toBe('string');
  expect(JSON.stringify(ready?.pin)).not.toContain('Private');
  expect(JSON.stringify(ready?.pin)).not.toContain('not-part-of-pin');
  expect(await preflight.recheck(ready!.pin)).not.toBeNull();
  for (const key of Object.keys(discord) as (keyof typeof discord)[]) {
   admission={...genuine,[key]:'not-pinned'};
   expect(await preflight.authorize(input)).toBeNull();
  }
  admission=undefined;
  expect(await preflight.authorize(input)).toBeNull();
  admission={...genuine,runId:'another-admitted-run'};
  expect(await preflight.recheck(ready!.pin)).toBeNull();
  admission=genuine;
  expect(await preflight.authorize({...input,taskId:'not-the-synthetic-task'})).toBeNull();
  expect(await preflight.authorize({...input,expectedRevision:randomUUID()})).toBeNull();
  expect(await preflight.authorize({...input,threadId:'spoofed'})).toBeNull();
  lookupOverride=()=>[lookupRow(),{...lookupRow(),subject:'ambiguous'}];
  expect(await preflight.authorize(input)).toBeNull();
  lookupOverride=()=>[{...lookupRow(),validUntil:new Date(0)}];
  expect(await preflight.authorize(input)).toBeNull();
  lookupOverride=undefined;
  expireRunInLookup=true;
  expect(await preflight.authorize(input)).toBeNull();
  expireRunInLookup=false; runCurrent=true;
  enabled=false;
  expect(await preflight.authorize(input)).toBeNull();
  expect(()=>ready?.assertRunCurrent()).toThrow();
  enabled=true;
  await db.goalMcpMember.update({where:{id:member.id},data:{enrollmentVersion:{increment:1}}});
  expect(await preflight.recheck(ready!.pin)).toBeNull();
  expect(await preflight.authorize(input)).toBeNull();
  await links.revokeClaim(ownerId,{grantId,projectId:project.id,action:'revoke_project_claim'});
  expect(await preflight.authorize(input)).toBeNull();
  await expect(allow()).rejects.toThrow('Project review unavailable');
  await links.revoke(ownerId,{grantId,projectId:project.id,action:'revoke_and_unlink'});
  const freshRead=await links.review(ownerId,selection);
  const {grantId:freshGrantId}=await links.confirm(ownerId,{reviewId:freshRead.reviewId,action:'allow_project_reads'});
  expect(freshGrantId).not.toBe(grantId);
  await allow(freshGrantId);
  expect((await preflight.authorize(input))?.pin).toMatchObject({grantId:freshGrantId,memberVersion:1});
  expect(await preflight.recheck(ready!.pin)).toBeNull();
 } finally {
  await db.$transaction([
   db.workroomDeliveryReceipt.deleteMany({where:{task:{project:{ownerId}}}}),
   db.workroomAgentGrant.deleteMany({where:{issuer}}),
   db.workroomTask.deleteMany({where:{project:{ownerId}}}),
   db.workroomProject.deleteMany({where:{ownerId}}),
   db.user.deleteMany({where:{id:ownerId}}),
  ]).finally(()=>db.$disconnect());
 }
},15000);
