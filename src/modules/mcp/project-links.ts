import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PrismaClient} from '@prisma/client';
import type {CandidateLookup} from './team-enrollment-preview';

// Internal integration candidate. ownerId must come from the authenticated user, not body.
const id=z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const selection=z.strictObject({projectId:id,memberId:id});
const approval=z.strictObject({reviewId:z.string().uuid(),action:z.literal('allow_project_reads')});
const unlink=z.strictObject({grantId:id,projectId:id,action:z.literal('revoke_and_unlink')});
function stale(): never {throw new Error('Project review unavailable');}
export function ownerLinks(db:PrismaClient,lookup:CandidateLookup,issuer:string){
 async function resolve(ownerId:string, input:z.infer<typeof selection>){
  if(!ownerId||!/^\S{1,256}$/.test(issuer))return stale();
  const project=await db.workroomProject.findFirst({where:{id:input.projectId,ownerId,owner:{isDemo:false}},select:{title:true}});
  const member=await db.goalMcpMember.findFirst({where:{id:input.memberId,issuer,team:{ownerId},revokedAt:null},select:{teamId:true,subject:true,enrollmentVersion:true}});
  if(!project||!member||!id.safeParse(member.subject).success)return stale();
  const rows=await lookup(ownerId,member.teamId);
  const hits=rows.filter(r=>r.subject===member.subject);
  const row=hits[0];
  if(hits.length!==1||!row||row.ownerId!==ownerId||row.teamId!==member.teamId||row.issuer!==issuer||
    !/^\d{17,20}$/.test(row.conversationId)||rows.filter(r=>r.conversationId===row.conversationId).length!==1||
    !(row.validUntil.getTime()>Date.now()))return stale();
  return {...input,...member,ownerId,title:project.title,conversationId:row.conversationId,until:row.validUntil.getTime()};
 }
 const pending=new Map<string,Awaited<ReturnType<typeof resolve>> & {expires:number;deadline:number}>();
 return {
  async review(ownerId:string,body:unknown){
   const r=await resolve(ownerId,selection.parse(body));
   const now=Date.now();
   for(const [key,p] of pending)if(p.deadline<=now)pending.delete(key);
   if(pending.size>=512)return stale();
   const reviewId=randomUUID(),expires=Math.min(now+3600000,r.until);
   pending.set(reviewId,{...r,expires,deadline:Math.min(now+120000,expires)});
   return {reviewId,projectId:r.projectId,title:r.title,conversationId:r.conversationId,expiresAt:new Date(expires),operations:['list','get']};
  },
  async confirm(ownerId:string,body:unknown){
   const {reviewId}=approval.parse(body);
   const p=pending.get(reviewId);
   if(!p||p.ownerId!==ownerId)return stale();
   pending.delete(reviewId);
   if(p.deadline<=Date.now())return stale();
   const fresh=await resolve(ownerId,{projectId:p.projectId,memberId:p.memberId});
   if(fresh.teamId!==p.teamId||fresh.subject!==p.subject||fresh.enrollmentVersion!==p.enrollmentVersion||
     fresh.title!==p.title||fresh.conversationId!==p.conversationId||fresh.until<p.expires)return stale();
   const rows=await db.$queryRaw<{id:string}[]>`
    INSERT INTO "WorkroomAgentGrant" (id,"projectId",issuer,subject,"discordConversationId","canReadTasks","expiresAt")
    SELECT ${randomUUID()},p.id,m.issuer,m.subject,${p.conversationId},true,${new Date(p.expires)}
    FROM "WorkroomProject" p JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
    JOIN "GoalMcpTeam" t ON t."ownerId"=u.id JOIN "GoalMcpMember" m ON m."teamId"=t.id
    WHERE p.id=${p.projectId} AND p.title=${p.title} AND u.id=${ownerId} AND t.id=${p.teamId}
    AND m.id=${p.memberId} AND m.issuer=${issuer} AND m.subject=${p.subject}
    AND m."revokedAt" IS NULL AND m."enrollmentVersion"=${p.enrollmentVersion}
    AND (statement_timestamp() AT TIME ZONE 'UTC')<${new Date(p.deadline)}
    ON CONFLICT DO NOTHING RETURNING id`;
   if(rows.length!==1)return stale();
   return {grantId:rows[0].id};
  },
  async revoke(ownerId:string,body:unknown){
   const {grantId,projectId}=unlink.parse(body);
   const result=await db.workroomAgentGrant.updateMany({where:{id:grantId,projectId,issuer,project:{ownerId,owner:{isDemo:false}},
     discordConversationId:{not:null},canReadTasks:true,canUpdateTasks:false,canAssignTasks:false,canBeAssignedTasks:false,canClaimTasks:false},
     data:{revokedAt:new Date(),discordConversationId:null}});
   if(result.count!==1)return stale();
  }
 };
}
