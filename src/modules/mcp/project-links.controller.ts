import {Body, ConflictException, Controller, Get, Header, Inject, NotFoundException, Optional, Post, UseGuards} from '@nestjs/common';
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
    this.links = ownerLinks(db,lookup ?? (async()=>[]),this.issuer);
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
        select:{id:true,discordConversationId:true,expiresAt:true,revokedAt:true}}
    }});
    const agents:{memberId:string;conversationId:string}[]=[];
    if(this.lookup) for(const team of await this.db.goalMcpTeam.findMany({where:{ownerId},select:{id:true}})){
      const preview=await previewTeamEnrollment(this.db,this.lookup,ownerId,team.id,()=>undefined);
      if(preview.status==='ready') for(const agent of preview.agents){
        if('memberId' in agent && typeof agent.memberId==='string')agents.push({memberId:agent.memberId,conversationId:agent.conversationId});
      }
    }
    return {projects,agents};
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
  @Post('revoke')
  @Header('Cache-Control','private, no-store')
  async revoke(@CurrentUser('userId') ownerId:string,@Body() body:unknown){
    await this.check(ownerId);
    try {return (await this.links.revoke(ownerId,body)) ?? {ok:true};}
    catch {throw new ConflictException('Project access changed or is unavailable. Refresh before continuing.');}
  }
}
