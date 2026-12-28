import 'reflect-metadata';
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../config/prisma.service';
import { WorkroomController } from './workroom.controller';
import { assignWorkroomItem } from './workroom-assignment';
import { createWorkroomMcpTaskPort } from '../workroom/workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) throw Error('Disposable database only');
test.skipIf(!url)('board and project compete for a single remaining point under one owner lock', async () => {
  const db = new PrismaService({ datasourceUrl: url });
  const ownerId = randomUUID(), workerId = 'worker', issuer = randomUUID();
  try {
    await db.user.create({data:{id:ownerId,name:'Test',email:ownerId+'@example.invalid'}});
    const { id: goalId } = await db.goal.create({data:{userId:ownerId,title:'Test',type:'action',description:''}});
    const { id: projectId } = await db.workroomProject.create({data:{ownerId,title:'Release',outcome:'Test'}});
    const binding = { issuer, subject:'lead', projectId };
    const grant = (subject:string,provider=issuer) => db.workroomAgentGrant.create({data:{
      projectId,issuer:provider,subject,canReadTasks:true,canAssignTasks:subject==='lead',
      canBeAssignedTasks:true,expiresAt:new Date(Date.now()+120000),
    }});
    await grant('lead');
    const target = await grant('agent'), outsider = await grant('agent',randomUUID());
    await db.workroomWorkerLink.create({data:{ownerId,workerId,issuer,subject:target.subject}});
    const make = (points:number|null) => db.workroomTask.create({data:{projectId,points,title:'Check',acceptance:'Review'}});
    const task = await make(1);
    const port = createWorkroomMcpTaskPort(db);
    const assign = (row=task,assigneeId=target.id) => port.assign(binding,{taskId:row.id,expectedRevision:row.revision,assigneeId});
    expect(await assign(await make(null))).toBeNull();
    expect(await assign(task, outsider.id)).toBeNull();
    expect(await db.workroomTask.findUnique({where:{id:task.id}})).toEqual(task);
    await db.decisionWorkItem.create({data:{goalId,title:'Ongoing',assignedWorkerId:workerId,points:19,status:'blocked'}});
    const item = await db.decisionWorkItem.create({data:{goalId,title:'Final',points:1}});
    const boardAssign = () => assignWorkroomItem(db,ownerId,{itemId:item.id,workerId,expectedVersion:0},async()=>true);
    const board = new WorkroomController(db,new ConfigService({WORKROOM_PROJECTS_ENABLED:'true'}));
    const read = () => board.board(ownerId,'1');
    const results = await Promise.all([assign(),boardAssign()]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await assign()).toBeNull();
    expect(await boardAssign()).toBeNull();
    const snapshot = await read();
    expect(snapshot.workers).toHaveLength(1);
    expect(snapshot.workers[0]).toMatchObject({workerId,assignedUnfinishedPoints:20,capacityPoints:20});
    expect(snapshot.items.filter(i=>i.assignedWorkerId===workerId)).toHaveLength(2);
    expect(await read()).toEqual(snapshot);
    if (!results[0]) {
      await db.decisionWorkItem.update({where:{id:item.id},data:{status:'completed'}});
      expect(await assign()).not.toBeNull();
    }
    expect((await read()).items.find(i=>i.id===task.id)).toMatchObject({assignedWorkerId:workerId,points:1});
    expect(await assign(await make(1))).toBeNull();
  } finally {
    await db.workroomTask.deleteMany({where:{project:{ownerId}}});
    await db.workroomAgentGrant.deleteMany({where:{project:{ownerId}}});
    await db.workroomProject.deleteMany({where:{ownerId}});
    await db.goal.deleteMany({where:{userId:ownerId}});
    await db.user.deleteMany({where:{id:ownerId}});
    await db.$disconnect();
  }
},20000);
