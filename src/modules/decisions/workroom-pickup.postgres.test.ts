import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { WorkroomController } from './workroom.controller';
import { createWorkroomMcpTaskPort } from '../workroom/workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) throw Error('Disposable database only');
test.skipIf(!url)('pickup follows the current assignment, not content changes or previous owners', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const ownerId = randomUUID(), issuer = randomUUID(), note = randomUUID();
  try {
    await db.user.create({data:{id:ownerId,name:'Fixture',email:ownerId+'@example.invalid'}});
    const { id: projectId } = await db.workroomProject.create({data:{ownerId,title:'Project',outcome:'Test'}});
    const grant = (subject:string, discordConversationId:string) => db.workroomAgentGrant.create({data:{
      issuer,subject,projectId,discordConversationId,canReadTasks:true,canUpdateTasks:true,canHandoffOwnTasks:true,
      canBeAssignedTasks:true,expiresAt:new Date(Date.now()+120000),
    }});
    const sender = await grant(randomUUID(),'12000000000000111'), target = await grant(randomUUID(),'12000000000000112');
    const task = await db.workroomTask.create({data:{projectId,title:'Check',acceptance:'Review',assigneeGrantId:sender.id}});
    const board = new WorkroomController(db,new ConfigService({WORKROOM_PROJECTS_ENABLED:'true'}));
    const read = async () => {
      const data = await board.board(ownerId,'1');
      for (const secret of [issuer,note,sender.id,target.id,target.subject]) expect(JSON.stringify(data)).not.toContain(secret);
      return data.items[0];
    };
    const port = createWorkroomMcpTaskPort(db);
    const change = (expectedRevision:string) => ({taskId:task.id,expectedRevision});
    expect(await read()).not.toHaveProperty('pickupAcknowledged');
    const moved = await port.handoff!(sender,{...change(task.revision),assigneeId:target.id,note});
    expect(moved).toBeTruthy();
    expect(await read()).toMatchObject({pickupAcknowledged:false});
    const edit = (data:{title?:string;state?:string;assigneeGrantId?:string}) => db.workroomTask.update({where:{id:task.id},data});
    const edited = await edit({title:'Revised'});
    expect(await port.receipt!(target,change(moved!.revision),true)).toBeNull();
    expect(await read()).toMatchObject({pickupAcknowledged:false});
    expect(await port.receipt!(target,change(edited.revision),true)).toMatchObject({note,acknowledged:true});
    const started = await edit({state:'in_progress'});
    expect(await read()).toMatchObject({status:'in_progress',pickupAcknowledged:true});
    expect(await port.receipt!(sender,change(started.revision),false)).toMatchObject({note,acknowledged:true});
    expect(await board.board(randomUUID(),'1')).toEqual({workers:[],items:[]});
    await edit({assigneeGrantId:sender.id});
    const returned = await edit({assigneeGrantId:target.id});
    expect(await read()).not.toHaveProperty('pickupAcknowledged');
    expect(await port.receipt!(target,change(returned.revision),true)).toBeNull();
    expect(await db.workroomHandoff.count({where:{taskId:task.id}})).toBe(1);
  } finally {
    await db.workroomHandoff.deleteMany({where:{task:{project:{ownerId}}}});
    await db.workroomTask.deleteMany({where:{project:{ownerId}}});
    await db.workroomAgentGrant.deleteMany({where:{project:{ownerId}}});
    await db.workroomProject.deleteMany({where:{ownerId}});
    await db.user.deleteMany({where:{id:ownerId}});
    await db.$disconnect();
  }
},20000);
