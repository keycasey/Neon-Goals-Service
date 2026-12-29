import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { ownerLinks } from './project-links';
const url=process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('only the exact owner and Discord thread may review creation; revoke invalidates pending approval and preserves reads',async()=>{
 const db=new PrismaClient({datasourceUrl:url});
 const issuer='fixture-create-'+randomUUID(), subject='fixture', conversationId='100000000000000073';
 const ownerId=randomUUID(), foreign=randomUUID();
 try {
  await db.user.createMany({data:[ownerId,foreign].map(id=>({id,email:id+'@example.invalid',name:'Fixture'}))});
  const project=await db.workroomProject.create({data:{ownerId,title:'Claim pilot fixture',outcome:'Scoped claims',repositoryId:'repo-'+ownerId}});
  const team=await db.goalMcpTeam.create({data:{ownerId}});
  const member=await db.goalMcpMember.create({data:{teamId:team.id,issuer,subject,role:'worker'}});
  const lookup=async()=>[{ownerId,teamId:team.id,issuer,subject,conversationId,validUntil:new Date(Date.now()+30*60_000)}];
  const links=ownerLinks(db,lookup,issuer);
  const selection={projectId:project.id,memberId:member.id};
  const read=await links.review(ownerId,selection);
  const {grantId}=await links.confirm(ownerId,{reviewId:read.reviewId,action:'allow_project_reads'});
  const target={...selection,grantId};
  const revoke={grantId,projectId:project.id,action:'revoke_project_creation'};
  const confirm=(reviewId:string)=>links.confirmCreation(ownerId,{reviewId,action:'allow_project_creation'});
  await expect(links.reviewCreation(foreign,target)).rejects.toThrow();
  const stale=await links.reviewCreation(ownerId,target);
  await links.revokeCreation(ownerId,revoke);
  await expect(confirm(stale.reviewId)).rejects.toThrow();
  const a=await links.reviewCreation(ownerId,target), b=await links.reviewCreation(ownerId,target);
  expect(a.operations).toEqual(['epic','create']);
  await expect(links.confirmCreation(foreign,{reviewId:a.reviewId,action:'allow_project_creation'})).rejects.toThrow();
  await expect(links.confirmCreation(ownerId,{reviewId:a.reviewId,action:'allow_project_reads'})).rejects.toThrow();
  const results=await Promise.allSettled([confirm(a.reviewId),confirm(b.reviewId)]);
  expect(results.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  await expect(links.revokeCreation(foreign,revoke)).rejects.toThrow();
  const grant=()=>db.workroomAgentGrant.findUniqueOrThrow({where:{id:grantId}});
  expect(await grant()).toMatchObject({canReadTasks:true,canCreateTasks:true,canClaimTasks:false,
   canAssignTasks:false,canUpdateTasks:false,canBeAssignedTasks:false,ownerClaimExpiresAt:null,expiresAt:read.expiresAt});
  await links.revokeCreation(ownerId,revoke);
  expect(await grant()).toMatchObject({canReadTasks:true,canCreateTasks:false,revokedAt:null});
  const pending=await links.reviewCreation(ownerId,target);
  await db.goalMcpMember.update({where:{id:member.id},data:{revokedAt:new Date()}});
  await expect(confirm(pending.reviewId)).rejects.toThrow();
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
