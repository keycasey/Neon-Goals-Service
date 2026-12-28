import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ownerLinks } from './project-links';
import { createPersistedDiscordWorkroomMcpPolicyResolver } from '../workroom/workroom-agent-mcp-policy';

const url=process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('owner read unlink and fresh regrant preserve history and reject cross-instance stale reviews',async()=>{
 const db=new PrismaClient({datasourceUrl:url}), second=new PrismaClient({datasourceUrl:url});
 const ownerId=randomUUID(), foreign=randomUUID(), issuer='regrant-'+randomUUID(),subject='fixture';
 const conversationId='123456789123456789';
 try {
  await db.user.createMany({data:[ownerId,foreign].map(id=>({id,name:'Fixture',email:id+'@example.invalid'}))});
  const project=await db.workroomProject.create({data:{ownerId,title:'Fixture',outcome:'Verify regrant'}});
  const team=await db.goalMcpTeam.create({data:{ownerId}});
  const member=await db.goalMcpMember.create({data:{teamId:team.id,issuer,subject,role:'worker'}});
  const lookup=async()=>[{ownerId,teamId:team.id,issuer,subject,conversationId,validUntil:new Date(Date.now()+30*60_000)}];
  const a=ownerLinks(db,lookup,issuer,()=>conversationId),b=ownerLinks(second,lookup,issuer);
  const selection={projectId:project.id,memberId:member.id};
  const review=(links:typeof a)=>links.review(ownerId,selection);
  const confirm=(links:typeof a,reviewId:string)=>links.confirm(ownerId,{reviewId,action:'allow_project_reads'});
  const unlink=(grantId:string)=>a.revoke(ownerId,{projectId:project.id,grantId,action:'revoke_and_unlink'});
  const stale=await review(b);
  const [p,q]=await Promise.all([review(a),review(b)]);
  const outcomes=await Promise.allSettled([confirm(a,p.reviewId),confirm(b,q.reviewId)]);
  expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const win=outcomes.find(x=>x.status==='fulfilled');
  if(!win||win.status!=='fulfilled')throw new Error('Expected grant');
  const first=win.value.grantId;
  await expect(review(b)).rejects.toThrow();
  const claim=await a.reviewClaim(ownerId,{...selection,grantId:first});
  await a.confirmClaim(ownerId,{reviewId:claim.reviewId,action:'allow_project_claim'});
  await unlink(first);
  await expect(confirm(b,stale.reviewId)).rejects.toThrow();
  // The old Service expresses its grant by inserting no owner-read marker.
  // The migration must preserve its one-shot behavior, even after rollback.
  await expect(Promise.resolve(db.workroomAgentGrant.create({data:{
   projectId:project.id,issuer,subject,canUpdateTasks:true,expiresAt:new Date(Date.now()+60_000),
  }}))).rejects.toMatchObject({code:'P2002'});
  const changed=await review(a);
  await db.goalMcpMember.update({where:{id:member.id},data:{enrollmentVersion:{increment:1}}});
  await expect(confirm(a,changed.reviewId)).rejects.toThrow();
  const fresh=await review(b);
  await expect(b.confirm(foreign,{reviewId:fresh.reviewId,action:'allow_project_reads'})).rejects.toThrow();
  const {grantId}=await confirm(b,fresh.reviewId);
  expect(grantId).not.toBe(first);
  const rows=await db.$queryRaw<{id:string;revokedAt:Date|null;discordConversationId:string|null;
   ownerReadConversationId:string;ownerClaimExpiresAt:Date|null;canReadTasks:boolean;canClaimTasks:boolean;
   canUpdateTasks:boolean;canAssignTasks:boolean;canBeAssignedTasks:boolean}[]>`
   SELECT id,"revokedAt","discordConversationId","ownerReadConversationId","ownerClaimExpiresAt","canReadTasks",
    "canClaimTasks","canUpdateTasks","canAssignTasks","canBeAssignedTasks" FROM "WorkroomAgentGrant"
   WHERE "projectId"=${project.id}`;
  expect(rows).toHaveLength(2);
  expect(rows.find(g=>g.id===first)).toMatchObject({revokedAt:expect.any(Date),discordConversationId:null,
   ownerReadConversationId:conversationId,ownerClaimExpiresAt:expect.any(Date)});
  expect(rows.find(g=>g.id===grantId)).toMatchObject({revokedAt:null,discordConversationId:conversationId,
   ownerReadConversationId:conversationId,ownerClaimExpiresAt:null,canReadTasks:true,canClaimTasks:false,
   canUpdateTasks:false,canAssignTasks:false,canBeAssignedTasks:false});
  const policy=createPersistedDiscordWorkroomMcpPolicyResolver(db,issuer,async()=>['list','get','claim','assign']);
  expect((await policy(conversationId))?.operations).toEqual(['list','get']);
  await expect(confirm(b,fresh.reviewId)).rejects.toThrow();
 } finally {
  await db.$transaction([
   db.workroomAgentGrant.deleteMany({where:{issuer}}),
   db.workroomProject.deleteMany({where:{ownerId}}),
   db.user.deleteMany({where:{id:{in:[ownerId,foreign]}}}),
  ]).finally(()=>Promise.all([db.$disconnect(),second.$disconnect()]));
 }
},15000);
