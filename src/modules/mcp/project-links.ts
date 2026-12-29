import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {PrismaClient} from '@prisma/client';
import type {CandidateLookup} from './team-enrollment-preview';

// Internal integration candidate. ownerId must come from the authenticated user, not body.
const id=z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const selection=z.strictObject({projectId:id,memberId:id});
const approval=z.strictObject({reviewId:z.string().uuid(),action:z.literal('allow_project_reads')});
const grantSelection=selection.extend({grantId:id}).strict();
const claimApproval=z.strictObject({reviewId:z.string().uuid(),action:z.literal('allow_project_claim')});
const claimRevoke=z.strictObject({grantId:id,projectId:id,action:z.literal('revoke_project_claim')});
const unlink=z.strictObject({grantId:id,projectId:id,action:z.literal('revoke_and_unlink')});
function stale(): never {throw new Error('Project review unavailable');}
export function ownerLinks(db:PrismaClient,lookup:CandidateLookup,issuer:string, claimThread:()=>string|undefined=()=>undefined){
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
 // Legacy historical rows from before the migration are still counted for the
 // same principal/project, even if their original thread was already cleared.
 type ReviewIdentity=Awaited<ReturnType<typeof resolve>>;
 async function readHistory(tx:Pick<PrismaClient,'$queryRaw'>,r:ReviewIdentity){
  const [history]=await tx.$queryRaw<{size:number;active:boolean}[]>`
    SELECT COUNT(*)::integer AS size,COALESCE(bool_or("revokedAt" IS NULL),false) AS active
    FROM "WorkroomAgentGrant" WHERE issuer=${issuer}
    AND (("projectId"=${r.projectId} AND subject=${r.subject}) OR "ownerReadConversationId"=${r.conversationId})`;
  return history;
 }
 const creationPending=new Map<string,ReviewIdentity & {
  grantId:string;version:string|null;expiresAt:Date;deadline:number;
 }>();
 function creationScope(r:ReviewIdentity,grantId:string){
  return {id:grantId,projectId:r.projectId,issuer,subject:r.subject,
   discordConversationId:r.conversationId,ownerReadConversationId:r.conversationId,
   ownerReadMemberId:r.memberId,ownerReadEnrollmentVersion:r.enrollmentVersion,
   canReadTasks:true,canCreateTasks:false,revokedAt:null,
   project:{ownerId:r.ownerId,title:r.title,owner:{isDemo:false}}};
 }
 const claimPending=new Map<string,Awaited<ReturnType<typeof resolve>> & {
  grantId:string;version:string|null;expires:number;deadline:number;
 }>();
 const pending=new Map<string,Awaited<ReturnType<typeof resolve>> & {expires:number;deadline:number;historySize:number}>();
 return {
  async review(ownerId:string,body:unknown){
   const r=await resolve(ownerId,selection.parse(body));
   const history=await readHistory(db,r);
   if(history.active)return stale();
   const now=Date.now();
   for(const [key,p] of pending)if(p.deadline<=now)pending.delete(key);
   if(pending.size>=512)return stale();
   const reviewId=randomUUID(),expires=Math.min(now+3600000,r.until);
   pending.set(reviewId,{...r,expires,deadline:Math.min(now+120000,expires),historySize:history.size});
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
   return db.$transaction(async tx=>{
    // Serialize owner approvals across processes. Read history in a separate
    // statement after locks, so a concurrent issuance becomes visible.
    const lockKey=JSON.stringify(['workroom-owner-read',issuer,p.conversationId]);
    await tx.$queryRaw`SELECT 1::integer FROM (SELECT pg_advisory_xact_lock(hashtextextended(${lockKey},0))) AS gate`;
    const projects=await tx.$queryRaw<{id:string}[]>`
     SELECT id FROM "WorkroomProject" WHERE id=${p.projectId} AND "ownerId"=${ownerId} FOR UPDATE`;
    if(projects.length!==1)return stale();
    // Keep the reviewed membership active through commit. Removal either
    // wins first (stale) or sees this grant in its next READ COMMITTED statement.
    const locked=await tx.$queryRaw<{id:string}[]>`
     SELECT id FROM "GoalMcpMember" WHERE id=${p.memberId} AND "teamId"=${p.teamId}
     AND "enrollmentVersion"=${p.enrollmentVersion} AND "revokedAt" IS NULL FOR SHARE`;
    if(locked.length!==1)return stale();
    const history=await readHistory(tx,p);
    if(history.active||history.size!==p.historySize)return stale();
    const rows=await tx.$queryRaw<{id:string}[]>`
     INSERT INTO "WorkroomAgentGrant" (id,"projectId",issuer,subject,"discordConversationId","ownerReadConversationId","ownerReadMemberId","ownerReadEnrollmentVersion","canReadTasks","expiresAt")
     SELECT ${randomUUID()},p.id,m.issuer,m.subject,${p.conversationId},${p.conversationId},m.id,m."enrollmentVersion",true,${new Date(p.expires)}
     FROM "WorkroomProject" p JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
     JOIN "GoalMcpTeam" t ON t."ownerId"=u.id JOIN "GoalMcpMember" m ON m."teamId"=t.id
     WHERE p.id=${p.projectId} AND p.title=${p.title} AND u.id=${ownerId} AND t.id=${p.teamId}
     AND m.id=${p.memberId} AND m.issuer=${issuer} AND m.subject=${p.subject}
     AND m."revokedAt" IS NULL AND m."enrollmentVersion"=${p.enrollmentVersion}
     AND (statement_timestamp() AT TIME ZONE 'UTC')<${new Date(p.deadline)}
     ON CONFLICT DO NOTHING RETURNING id`;
    if(rows.length!==1)return stale();
    return {grantId:rows[0].id};
   },{isolationLevel:"ReadCommitted"});
  },
  async reviewCreation(ownerId:string,body:unknown){
   const {grantId,...selection}=grantSelection.parse(body);
   const r=await resolve(ownerId,selection);
   const g=await db.workroomAgentGrant.findFirstOrThrow({
    where:{...creationScope(r,grantId),expiresAt:{gt:new Date()}},
    select:{ownerCreationVersion:true,expiresAt:true}
   });
   const now=Date.now();
   for(const [key,p] of creationPending)if(p.deadline<=now)creationPending.delete(key);
   if(creationPending.size>=512)return stale();
   const reviewId=randomUUID(), deadline=Math.min(now+120000,r.until,g.expiresAt.getTime());
   creationPending.set(reviewId,{...r,grantId,version:g.ownerCreationVersion,expiresAt:g.expiresAt,deadline});
   return {reviewId,grantId,projectId:r.projectId,title:r.title,conversationId:r.conversationId,
    expiresAt:g.expiresAt,operations:['epic','create']};
  },
  async confirmCreation(ownerId:string,body:unknown){
   const {reviewId}=approval.extend({action:z.literal('allow_project_creation')}).parse(body);
   const p=creationPending.get(reviewId);
   if(!p||p.ownerId!==ownerId)return stale();
   creationPending.delete(reviewId);
   if(p.deadline<=Date.now())return stale();
   const r=await resolve(ownerId,{projectId:p.projectId,memberId:p.memberId});
   if(r.teamId!==p.teamId||r.subject!==p.subject||r.enrollmentVersion!==p.enrollmentVersion||
     r.title!==p.title||r.conversationId!==p.conversationId)return stale();
   return db.$transaction(async tx=>{
    const locked=await tx.$queryRaw<{id:string}[]>`
     SELECT id FROM "GoalMcpMember" WHERE id=${p.memberId} AND "teamId"=${p.teamId}
     AND issuer=${issuer} AND subject=${p.subject}
     AND "enrollmentVersion"=${p.enrollmentVersion} AND "revokedAt" IS NULL FOR SHARE`;
    if(locked.length!==1)return stale();
    const result=await tx.workroomAgentGrant.updateMany({
     where:{...creationScope(p,p.grantId),ownerCreationVersion:p.version,expiresAt:p.expiresAt},
     data:{canCreateTasks:true,ownerCreationVersion:randomUUID()}
    });
    if(result.count!==1||Date.now()>=Math.min(p.deadline,r.until))return stale();
    return {grantId:p.grantId,expiresAt:p.expiresAt};
   });
  },
  async revokeCreation(ownerId:string,body:unknown){
   const {grantId,projectId}=claimRevoke.extend({action:z.literal('revoke_project_creation')}).parse(body);
   const result=await db.workroomAgentGrant.updateMany({
    where:{id:grantId,projectId,issuer,project:{ownerId,owner:{isDemo:false}},ownerReadMemberId:{not:null}},
    data:{canCreateTasks:false,ownerCreationVersion:randomUUID()}
   });
   if(result.count!==1)return stale();
  },
  async reviewClaim(ownerId:string,body:unknown){
   const {grantId,...input}=grantSelection.parse(body);
   const r=await resolve(ownerId,input);
   if(claimThread()!==r.conversationId)return stale();
   const [g]=await db.$queryRaw<{expiresAt:Date;ownerClaimVersion:string|null;ownerClaimExpiresAt:Date|null}[]>`
    SELECT "expiresAt","ownerClaimVersion","ownerClaimExpiresAt" FROM "WorkroomAgentGrant"
    WHERE id=${grantId} AND "projectId"=${r.projectId} AND issuer=${issuer} AND subject=${r.subject}
    AND "ownerReadMemberId"=${r.memberId} AND "ownerReadEnrollmentVersion"=${r.enrollmentVersion}
    AND "discordConversationId"=${r.conversationId} AND "canReadTasks" AND NOT "canClaimTasks"
    AND NOT "canUpdateTasks" AND NOT "canAssignTasks" AND NOT "canBeAssignedTasks" AND "revokedAt" IS NULL
    AND "expiresAt" > (statement_timestamp() AT TIME ZONE 'UTC')`;
   const now=Date.now();
   if(!g||(g.ownerClaimExpiresAt?.getTime()??0)>now)return stale();
   for(const [key,p] of claimPending)if(p.deadline<=now)claimPending.delete(key);
   if(claimPending.size>=512)return stale();
   const reviewId=randomUUID(),expires=Math.min(now+15*60_000,r.until,g.expiresAt.getTime());
   claimPending.set(reviewId,{...r,grantId,version:g.ownerClaimVersion,expires,deadline:Math.min(now+120000,expires)});
   return {reviewId,grantId,projectId:r.projectId,title:r.title,conversationId:r.conversationId,
    expiresAt:new Date(expires),operations:['claim']};
  },
  async confirmClaim(ownerId:string,body:unknown){
   const {reviewId}=claimApproval.parse(body);
   const p=claimPending.get(reviewId);
   if(!p||p.ownerId!==ownerId)return stale();
   claimPending.delete(reviewId);
   if(p.deadline<=Date.now()||claimThread()!==p.conversationId)return stale();
   const r=await resolve(ownerId,{projectId:p.projectId,memberId:p.memberId});
   if(r.teamId!==p.teamId||r.subject!==p.subject||r.enrollmentVersion!==p.enrollmentVersion||
     r.title!==p.title||r.conversationId!==p.conversationId||r.until<p.expires||claimThread()!==r.conversationId)return stale();
   const updated=await db.$executeRaw`
    UPDATE "WorkroomAgentGrant" g SET "ownerClaimExpiresAt"=${new Date(p.expires)}, "ownerClaimVersion"=${randomUUID()}::uuid
    FROM "WorkroomProject" p JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
    JOIN "GoalMcpTeam" t ON t."ownerId"=u.id JOIN "GoalMcpMember" m ON m."teamId"=t.id
    WHERE p.id=${p.projectId} AND p.title=${p.title} AND u.id=${ownerId} AND t.id=${p.teamId}
    AND m.id=${p.memberId} AND m.issuer=${issuer} AND m.subject=${p.subject}
    AND m."revokedAt" IS NULL AND m."enrollmentVersion"=${p.enrollmentVersion}
    AND g.id=${p.grantId} AND g."projectId"=p.id AND g.issuer=m.issuer AND g.subject=m.subject
    AND g."ownerReadMemberId"=m.id AND g."ownerReadEnrollmentVersion"=m."enrollmentVersion"
    AND g."discordConversationId"=${p.conversationId} AND g."canReadTasks" AND NOT g."canClaimTasks"
    AND NOT g."canUpdateTasks" AND NOT g."canAssignTasks" AND NOT g."canBeAssignedTasks" AND g."revokedAt" IS NULL
    AND g."ownerClaimVersion" IS NOT DISTINCT FROM ${p.version}::uuid
    AND (g."ownerClaimExpiresAt" IS NULL OR g."ownerClaimExpiresAt"<=(statement_timestamp() AT TIME ZONE 'UTC'))
    AND g."expiresAt">=${new Date(p.expires)}
    AND (statement_timestamp() AT TIME ZONE 'UTC')<${new Date(p.deadline)}`;
   if(updated!==1)return stale();
   return {grantId:p.grantId,expiresAt:new Date(p.expires)};
  },
  async revokeClaim(ownerId:string,body:unknown){
   const {grantId,projectId}=claimRevoke.parse(body);
   const updated=await db.$executeRaw`
    UPDATE "WorkroomAgentGrant" g SET "ownerClaimExpiresAt"=NULL, "ownerClaimVersion"=${randomUUID()}::uuid
    FROM "WorkroomProject" p JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
    WHERE p.id=${projectId} AND u.id=${ownerId} AND g.id=${grantId} AND g."projectId"=p.id
    AND g.issuer=${issuer} AND g."discordConversationId" IS NOT NULL AND g."canReadTasks"
    AND NOT g."canClaimTasks" AND NOT g."canUpdateTasks" AND NOT g."canAssignTasks"
    AND NOT g."canBeAssignedTasks" AND g."revokedAt" IS NULL`;
   if(updated!==1)return stale();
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
