import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ownerLinks } from './project-links';
import { createPersistedDiscordWorkroomMcpPolicyResolver, createWorkroomMcpPolicyResolver } from '../workroom/workroom-agent-mcp-policy';

import { createWorkroomMcpTaskPort } from '../workroom/workroom-agent-mcp-read-port';
import { withWorkroomClaimPort } from '../workroom/workroom-agent-mcp-claim-port';

const url=process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('only the exact owner and Discord thread may review claim permission; revoke invalidates pending approval and preserves reads',async()=>{
 const db=new PrismaClient({datasourceUrl:url});
 const issuer='fixture-claim-'+randomUUID(), subject='fixture', conversationId='100000000000000073';
 const ownerId=randomUUID(), foreign=randomUUID();
 try {
  await db.user.createMany({data:[ownerId,foreign].map(id=>({id,email:id+'@example.invalid',name:'Fixture'}))});
  const project=await db.workroomProject.create({data:{ownerId,title:'Claim pilot fixture',outcome:'Scoped claims',repositoryId:'repo-'+ownerId}});
  const team=await db.goalMcpTeam.create({data:{ownerId}});
  const member=await db.goalMcpMember.create({data:{teamId:team.id,issuer,subject,role:'worker'}});
  const lookup=async()=>[{ownerId,teamId:team.id,issuer,subject,conversationId,validUntil:new Date(Date.now()+30*60_000)}];
  let allowedThread:string|undefined;
  const links=ownerLinks(db,lookup,issuer,()=>allowedThread);
  const selection={projectId:project.id,memberId:member.id};
  const read=await links.review(ownerId,selection);
  const {grantId}=await links.confirm(ownerId,{reviewId:read.reviewId,action:'allow_project_reads'});
  const target={...selection,grantId};
  const revoke={grantId,projectId:project.id,action:'revoke_project_claim'};
  const allowed=['list','get','claim','assign'] as const;
  const native=createPersistedDiscordWorkroomMcpPolicyResolver(db,issuer,async()=>allowed);
  const generic=createWorkroomMcpPolicyResolver(db,async id=>({conversationId:id,issuer,subject,projectId:project.id,enabledOperations:allowed}));
  expect((await native(conversationId))?.operations).toEqual(['list','get']);
  await expect(links.reviewClaim(ownerId,target)).rejects.toThrow();
  allowedThread='123456789012345678';
  await expect(links.reviewClaim(ownerId,target)).rejects.toThrow();
  allowedThread=conversationId;
  await expect(links.reviewClaim(foreign,target)).rejects.toThrow();
  const stale=await links.reviewClaim(ownerId,target);
  const pending=await links.reviewClaim(ownerId,target);
  expect(pending.operations).toEqual(['claim']);
  expect(pending.conversationId).toBe(conversationId);
  expect(pending.expiresAt.getTime()).toBeLessThanOrEqual(Date.now()+15*60_000);
  const confirm=(reviewId:string)=>({reviewId,action:'allow_project_claim'});
  await expect(links.confirmClaim(foreign,confirm(pending.reviewId))).rejects.toThrow();
  await expect(links.confirmClaim(ownerId,{reviewId:pending.reviewId,action:'allow_project_reads'})).rejects.toThrow();
  await links.confirmClaim(ownerId,confirm(pending.reviewId));
  expect((await native(conversationId))?.operations).toEqual(['list','get','claim']);
  expect((await generic(conversationId))?.operations).toEqual(['list','get']);
  expect(await native('123456789012345678')).toBeUndefined();
  const task=await db.workroomTask.create({data:{projectId:project.id,title:'Synthetic',acceptance:'Verify claim',issueNumber:5}});
  const route={instance:'omb-fixture',boardId:'board',publisherId:'publisher',assigneeId:'worker'};
  await db.workroomDeliveryReceipt.create({data:{claimKey:randomUUID(),taskId:task.id,repositoryId:project.repositoryId!,
   issueNumber:5,ombInstance:route.instance,boardId:route.boardId,publisherId:route.publisherId,assigneeId:route.assigneeId,
   attempts:1,ombThreadId:'omb-task-thread'}});
  await links.revokeClaim(ownerId,revoke);
  const beforeDispatch=await links.reviewClaim(ownerId,target);
  await links.confirmClaim(ownerId,confirm(beforeDispatch.reviewId));
  let leaseCalls=0;
  const port=withWorkroomClaimPort(createWorkroomMcpTaskPort(db),db,route,()=>undefined,{
   async acquire(_thread,check) {
    await links.revokeClaim(ownerId,revoke);
    const replacement=await links.reviewClaim(ownerId,target);
    await links.confirmClaim(ownerId,confirm(replacement.reviewId));
    await check();
    leaseCalls++;
    return true;
   },
  });
  await expect(port.claim({projectId:project.id,issuer,subject,discordConversationId:conversationId},{
   taskId:task.id,expectedRevision:task.revision,
  })).rejects.toThrow('no longer current');
  expect(leaseCalls).toBe(0);
  await expect(links.revokeClaim(foreign,revoke)).rejects.toThrow();
  allowedThread=undefined;
  await links.revokeClaim(ownerId,revoke);
  expect((await native(conversationId))?.operations).toEqual(['list','get']);
  allowedThread=conversationId;
  await expect(links.confirmClaim(ownerId,confirm(stale.reviewId))).rejects.toThrow();
  await expect(links.confirmClaim(ownerId,confirm(pending.reviewId))).rejects.toThrow();
  const fresh=await links.reviewClaim(ownerId,target);
  await links.confirmClaim(ownerId,confirm(fresh.reviewId));
  await db.$executeRaw`UPDATE "WorkroomAgentGrant" SET "ownerClaimExpiresAt"=CURRENT_TIMESTAMP - INTERVAL '1 minute' WHERE id=${grantId}`;
  expect((await native(conversationId))?.operations).toEqual(['list','get']);
  await links.revoke(ownerId,{grantId,projectId:project.id,action:'revoke_and_unlink'});
  expect(await native(conversationId)).toBeUndefined();
 } finally {
  await db.$transaction([
   db.workroomDeliveryReceipt.deleteMany({where:{task:{project:{ownerId}}}}),
   db.workroomTask.deleteMany({where:{project:{ownerId}}}),
   db.workroomAgentGrant.deleteMany({where:{issuer}}),
   db.workroomProject.deleteMany({where:{ownerId}}),
   db.user.deleteMany({where:{id:{in:[ownerId,foreign]}}}),
  ]).finally(()=>db.$disconnect());
 }
},15000);
