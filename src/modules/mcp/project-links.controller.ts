import {Body, ConflictException, Controller, Get, Header, Inject, NotFoundException, Optional, Post, UseGuards} from '@nestjs/common';
import {Prisma} from '@prisma/client';
import {ConfigService} from '@nestjs/config';
import {CurrentUser} from '../../common/decorators/current-user.decorator';
import {JwtAuthGuard} from '../../common/guards/jwt-auth.guard';
import {PrismaService} from '../../config/prisma.service';
import {TEAM_CANDIDATES} from './team-access.controller';
import {previewTeamEnrollment, type CandidateLookup} from './team-enrollment-preview';
import {ownerLinks} from './project-links';

@Controller('team-access/projects')
@UseGuards(JwtAuthGuard)
export class ProjectLinksController {
  private readonly issuer: string;
  private readonly links: ReturnType<typeof ownerLinks>;
  constructor(private readonly db: PrismaService, private readonly config: ConfigService,
    @Optional() @Inject(TEAM_CANDIDATES) private readonly lookup?: CandidateLookup) {
    this.issuer = config.get<string>('WORKROOM_AGENT_ISSUER') ?? '';
    this.links = ownerLinks(db,lookup ?? (async()=>[]),this.issuer,() => this.claimThread());
  }
  private claimThread(){
    const thread=this.config.get<string>('WORKROOM_CLAIM_DISCORD_THREAD_ID');
    return this.config.get('WORKROOM_CLAIM_GRANT_ENABLED')==='true' && thread && /^\d{17,20}$/.test(thread) ? thread : undefined;
  }
  private async check(ownerId:string){
    if(!ownerId || !/^\S{1,256}$/.test(this.issuer) ||
      this.config.get('WORKROOM_PROJECTS_ENABLED')!=='true' ||
      this.config.get('WORKROOM_GRANT_ADMIN_ENABLED')!=='true' ||
      !await this.db.user.findFirst({where:{id:ownerId,isDemo:false},select:{id:true}})) throw new NotFoundException();
  }
  @Get()
  @Header('Cache-Control','private, no-store')
  async options(@CurrentUser('userId') ownerId:string){
    await this.check(ownerId);
    const projects=await this.db.workroomProject.findMany({where:{ownerId},orderBy:{id:'asc'},select:{
      id:true,title:true,agentGrants:{where:{issuer:this.issuer,discordConversationId:{not:null},canReadTasks:true,
        canUpdateTasks:false,canClaimTasks:false,canAssignTasks:false,canBeAssignedTasks:false},
        select:{id:true,discordConversationId:true,expiresAt:true,revokedAt:true,canCreateTasks:true,ownerReadMemberId:true}}
    }});
    const agents:{memberId:string;conversationId:string}[]=[];
    if(this.lookup) for(const team of await this.db.goalMcpTeam.findMany({where:{ownerId},select:{id:true}})){
      const preview=await previewTeamEnrollment(this.db,this.lookup,ownerId,team.id,()=>undefined);
      if(preview.status==='ready') for(const agent of preview.agents){
        if('memberId' in agent && typeof agent.memberId==='string')agents.push({memberId:agent.memberId,conversationId:agent.conversationId});
      }
    }
    const liveGrants=projects.flatMap(p=>p.agentGrants.filter(g=>!g.revokedAt&&g.expiresAt.getTime()>Date.now()));
    const claims=liveGrants.length ? await this.db.$queryRaw<{id:string;ownerClaimExpiresAt:Date}[]>`
      SELECT g.id,g."ownerClaimExpiresAt" FROM "WorkroomAgentGrant" g
      JOIN "WorkroomProject" p ON p.id=g."projectId" JOIN "User" u ON u.id=p."ownerId" AND NOT u."isDemo"
      WHERE u.id=${ownerId} AND g.issuer=${this.issuer} AND g.id IN (${Prisma.join(liveGrants.map(g=>g.id))})
      AND g."revokedAt" IS NULL AND g."ownerClaimExpiresAt">(statement_timestamp() AT TIME ZONE 'UTC')` : [];
    const expiries=new Map(claims.map(g=>[g.id,g.ownerClaimExpiresAt]));
    const thread=this.claimThread();
    const member=thread ? agents.find(a=>a.conversationId===thread) : undefined;
    return {agents,projects:projects.map(p=>({...p,agentGrants:p.agentGrants.map(g=>{
      const claimExpiresAt=expiries.get(g.id);
      const canReviewClaim=!!member&&g.discordConversationId===thread&&!g.revokedAt&&g.expiresAt.getTime()>Date.now();
      const {ownerReadMemberId,canCreateTasks,...grant}=g;
      const creationMemberId=this.config.get('WORKROOM_AGENT_CREATION_ENABLED')==='true' &&
        !g.revokedAt && g.expiresAt.getTime()>Date.now() &&
        agents.find(a=>a.memberId===ownerReadMemberId && a.conversationId===g.discordConversationId)?.memberId;
      return {...grant,...(canCreateTasks ? {canCreateTasks:true} : creationMemberId ? {creationMemberId} : {}),...(claimExpiresAt ? {claimExpiresAt} : {}),...(canReviewClaim ? {claimMemberId:member.memberId} : {})};
    })}))};
  }
  @Post('review')
  @Header('Cache-Control','private, no-store')
  async review(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.review(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('confirm')
  @Header('Cache-Control','private, no-store')
  async confirm(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.confirm(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('claim/review')
  @Header('Cache-Control','private, no-store')
  async reviewClaim(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.reviewClaim(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project claim access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('claim/confirm')
  @Header('Cache-Control','private, no-store')
  async confirmClaim(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.confirmClaim(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project claim access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('claim/revoke')
  @Header('Cache-Control','private, no-store')
  async revokeClaim(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.revokeClaim(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project claim access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('creation/review')
  @Header('Cache-Control','private, no-store')
  async reviewCreation(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    if(this.config.get('WORKROOM_AGENT_CREATION_ENABLED')!=='true')throw new NotFoundException();
    try {return (await this.links.reviewCreation(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project creation access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('creation/confirm')
  @Header('Cache-Control','private, no-store')
  async confirmCreation(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    if(this.config.get('WORKROOM_AGENT_CREATION_ENABLED')!=='true')throw new NotFoundException();
    try {return (await this.links.confirmCreation(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project creation access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('creation/revoke')
  @Header('Cache-Control','private, no-store')
  async revokeCreation(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.revokeCreation(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project creation access changed or is unavailable. Refresh before continuing.');}
  }
  @Post('revoke')
  @Header('Cache-Control','private, no-store')
  async revoke(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.revoke(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project access changed or is unavailable. Refresh before continuing.');}
  }
}
