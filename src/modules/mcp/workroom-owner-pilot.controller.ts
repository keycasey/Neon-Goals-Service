import {Body, ConflictException, Controller, Get, Header, Inject, NotFoundException, Optional, Post, Req, UseGuards} from '@nestjs/common';
import {ConfigService} from '@nestjs/config';
import {CurrentUser} from '../../common/decorators/current-user.decorator';
import {JwtAuthGuard} from '../../common/guards/jwt-auth.guard';
import {PrismaService} from '../../config/prisma.service';
import {TEAM_CANDIDATES} from './team-access.controller';
import {previewTeamEnrollment, type CandidateLookup} from './team-enrollment-preview';
import {EnrollmentReviews} from './team-enrollment-reviews';
import {readWorkroomPilotComparison,workroomPilotOwnerMatches} from './workroom-pilot-comparison';
import {z} from 'zod';
import type {Request} from 'express';
import {openWorkroomSetupCustody} from './workroom-owner-setup-custody';

const teamIntent=z.strictObject({action:z.literal('prepare_pilot_team')});
const workerIntent=z.strictObject({action:z.literal('prepare_pilot_worker')});

@Controller('team-access/projects/pilot')
@UseGuards(JwtAuthGuard)
export class WorkroomOwnerPilotController {
 constructor(private readonly db:PrismaService, private readonly config:ConfigService,
  @Optional() @Inject(TEAM_CANDIDATES) private readonly lookup?:CandidateLookup){}

 private async policy(ownerId:string){
  const comparison=readWorkroomPilotComparison(this.config);
  if(this.config.get('WORKROOM_OWNER_PILOT_SETUP_ENABLED')!=='true'||!ownerId||!comparison||
    !workroomPilotOwnerMatches(comparison,ownerId)||
    !await this.db.user.findFirst({where:{id:ownerId,isDemo:false},select:{id:true}}))throw new NotFoundException();
  return comparison;
 }

 @Get('setup-status')
 @Header('Cache-Control','private, no-store')
 async setupStatus(@CurrentUser('userId') ownerId:string,@Req() request:Request){
  const comparison=await this.policy(ownerId);
  if(!this.config.get('WORKROOM_PAIRING_CUSTODY_DIR'))throw new NotFoundException();
  const custody=await openWorkroomSetupCustody(this.db,this.config,comparison,ownerId,request)
    .catch(()=>{throw new NotFoundException();});
  if(!custody)throw new NotFoundException();
  const teams=await this.db.goalMcpTeam.findMany({where:{ownerId},take:2,select:{id:true}});
  const teamPrepared=teams.length===1&&await custody.verifyTeam(teams[0].id);
  return {setupAvailable:true,teamPrepared};
 }

 @Post('team')
 @Header('Cache-Control','private, no-store')
 async prepareTeam(@CurrentUser('userId') ownerId:string,@Body() body:unknown,@Req() request:Request){
  const comparison=await this.policy(ownerId);
  if(!teamIntent.safeParse(body).success)throw new ConflictException('Explicit pilot setup required');
  const custody=await openWorkroomSetupCustody(this.db,this.config,comparison,ownerId,request)
    .catch(()=>{throw new NotFoundException();});
  const prepared=await this.db.$transaction(async tx=>{
   const rows=await tx.$queryRaw<{id:string}[]>`
    SELECT id FROM "User" WHERE id=${ownerId} AND NOT "isDemo" FOR UPDATE`;
   if(rows.length!==1)throw new NotFoundException();
   const teams=await tx.goalMcpTeam.findMany({where:{ownerId},take:2,select:{id:true}});
   if(teams.length>1)throw new ConflictException('Pilot team selection is ambiguous');
   if(!teams.length)await tx.goalMcpTeam.create({data:{ownerId},select:{id:true}});
   return {teamPrepared:true};
  },{isolationLevel:'ReadCommitted'});
  if(custody)await custody.stageTeam().catch(()=>{throw new ConflictException('Team prepared, but custody handoff was not verified');});
  return prepared;
 }

 @Post('worker')
 @Header('Cache-Control','private, no-store')
 async prepareWorker(@CurrentUser('userId') ownerId:string,@Body() body:unknown,@Req() request:Request){
  const comparison=await this.policy(ownerId);
  const {conversationId,issuer}=comparison;
  if(!workerIntent.safeParse(body).success||!this.lookup)throw new ConflictException('Exact pilot worker is unavailable');
  const teams=await this.db.goalMcpTeam.findMany({where:{ownerId},take:2,select:{id:true}});
  if(teams.length!==1)throw new ConflictException('Pilot team has not been selected');
  const teamId=teams[0].id;
  const custody=await openWorkroomSetupCustody(this.db,this.config,comparison,ownerId,request)
    .catch(()=>{throw new NotFoundException();});
  if(custody&&!await custody.verifyTeam(teamId))throw new ConflictException('Team custody handoff was not verified');
  const lookup:CandidateLookup=async(candidateOwner,candidateTeam)=>{
   if(candidateOwner!==ownerId||candidateTeam!==teamId)return [];
   const matches=(await this.lookup!(ownerId,teamId)).filter(row=>row.conversationId===conversationId);
   if(matches.length!==1||matches[0].issuer!==issuer||matches[0].ownerId!==ownerId||matches[0].teamId!==teamId)return [];
   return matches;
  };
  const reviews=new EnrollmentReviews();
  try{
   const preview=await previewTeamEnrollment(this.db,lookup,ownerId,teamId,reviews.open);
   if(preview.status!=='ready'||preview.agents.length!==1)throw new Error();
   const exact=preview.agents[0];
   if(exact.membership==='enrolled'){
    if(exact.currentRole!=='worker')throw new Error();
    return {workerPrepared:true};
   }
   // Only a previously absent exact identity can be prepared here. Never
   // restore an explicitly revoked membership via this bootstrap route.
   if(exact.membership!=='new'||!('reviewId' in exact)||!exact.reviewId)throw new Error();
   await reviews.confirm(this.db,lookup,ownerId,{reviewId:exact.reviewId,role:'worker',confirm:true});
   return {workerPrepared:true};
  }catch{throw new ConflictException('Exact pilot worker is unavailable');}
 }
}
