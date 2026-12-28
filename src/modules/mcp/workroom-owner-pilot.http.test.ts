import 'reflect-metadata';
import {expect,test} from 'bun:test';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {Module} from '@nestjs/common';
import {ConfigService} from '@nestjs/config';
import {NestFactory} from '@nestjs/core';
import {JwtService} from '@nestjs/jwt';
import {PrismaClient} from '@prisma/client';
import {PrismaService} from '../../config/prisma.service';
import {JwtStrategy} from '../auth/strategies/jwt.strategy';
import {TEAM_CANDIDATES} from './team-access.controller';
import {WorkroomOwnerPilotController} from './workroom-owner-pilot.controller';
import type {CandidateLookup} from './team-enrollment-preview';

const url=process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('owner-authenticated pilot bootstrap prepares only one exact worker and creates zero grants',async()=>{
 const db=new PrismaClient({datasourceUrl:url});
 const ownerId=randomUUID(),foreign=randomUUID(),issuer='pilot-'+randomUUID(),secret=randomUUID();
 const exact='100000000000000073';
 const salt=randomBytes(32).toString('base64url');
 const ownerPin=createHash('sha256').update(JSON.stringify(['neon-workroom-pilot-v1','owner',salt,issuer,exact,ownerId])).digest('hex');
 const settings={
  JWT_SECRET:secret,WORKROOM_PILOT_PIN_SALT:salt,WORKROOM_PILOT_OWNER_PIN:ownerPin,
  WORKROOM_PILOT_DISCORD_THREAD_ID:exact,WORKROOM_AGENT_ISSUER:issuer,WORKROOM_OWNER_PILOT_SETUP_ENABLED:'false',
 };
 const config=new ConfigService(settings);
 let mapped='123456789123456789';
 const lookup:CandidateLookup=async(ownerId,teamId)=>[{
  ownerId,teamId,issuer,subject:'omb-worker',conversationId:mapped,validUntil:new Date(Date.now()+60000),
 }];
 const strategy=new JwtStrategy(config,{
  validateUser:(id:string)=>db.user.findUniqueOrThrow({where:{id}}),
 } as never);
 @Module({
  controllers:[WorkroomOwnerPilotController],
  providers:[
   {provide:PrismaService,useValue:db},{provide:ConfigService,useValue:config},
   {provide:JwtStrategy,useValue:strategy},{provide:TEAM_CANDIDATES,useValue:lookup},
  ],
 })
 class FixtureModule{}
 const app=await NestFactory.create(FixtureModule,{logger:false,abortOnError:false});
 try{
  await db.user.createMany({data:[ownerId,foreign].map(id=>({id,name:'Fixture',email:id+'@example.invalid'}))});
  await app.listen(0,'127.0.0.1');
  const base=await app.getUrl();
  const jwt=new JwtService({secret});
  const post=async(action:'team'|'worker',id:string|undefined,body:object={action:'prepare_pilot_'+action})=>{
   const reply=await fetch(base+'/team-access/projects/pilot/'+action,{
    method:'POST',headers:{'Content-Type':'application/json',...(id?{
     Authorization:'Bearer '+jwt.sign({sub:id},{expiresIn:60}),
    }:{})},body:JSON.stringify(body),
   });
   return {status:reply.status,cache:reply.headers.get('cache-control'),body:await reply.json()};
  };
  expect((await post('team',undefined)).status).toBe(401);
  expect((await post('team',ownerId)).status).toBe(404);
  settings.WORKROOM_OWNER_PILOT_SETUP_ENABLED='true';
  expect((await post('team',foreign)).status).toBe(404);
  expect((await post('worker',ownerId)).status).toBe(409);
  expect((await post('team',ownerId,{action:'prepare_pilot_team',ownerId:foreign})).status).toBe(409);
  const prepared=await Promise.all([post('team',ownerId),post('team',ownerId)]);
  expect(prepared).toEqual([0,1].map(()=>({status:201,cache:'private, no-store',body:{teamPrepared:true}})));
  expect(await db.goalMcpTeam.count({where:{ownerId}})).toBe(1);
  expect((await post('worker',ownerId)).status).toBe(409);
  mapped=exact;
  expect((await post('worker',ownerId,{action:'prepare_pilot_worker',role:'orchestrator'})).status).toBe(409);
  expect((await post('worker',ownerId)).body).toEqual({workerPrepared:true});
  expect((await post('worker',ownerId)).body).toEqual({workerPrepared:true});
  const members=await db.goalMcpMember.findMany({where:{team:{ownerId}},select:{id:true,role:true}});
  expect(members).toHaveLength(1);
  expect(members[0].role).toBe('worker');
  expect(await db.goalMcpGrant.count({where:{member:{team:{ownerId}}}})).toBe(0);
  expect(await db.workroomAgentGrant.count({where:{issuer}})).toBe(0);
  await db.goalMcpMember.update({where:{id:members[0].id},data:{revokedAt:new Date()}});
  expect((await post('worker',ownerId)).status).toBe(409);
 }finally{
  await app.close();
  await db.user.deleteMany({where:{id:{in:[ownerId,foreign]}}}).finally(()=>db.$disconnect());
 }
},15000);
