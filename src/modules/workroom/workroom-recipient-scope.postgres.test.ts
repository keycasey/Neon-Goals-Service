import { test, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createWorkroomAgentMcp } from './workroom-agent-mcp';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';

const url = process.env.WORKROOM_ASSIGNMENT_TEST_URL;
if (url && !/^postgresql:\/\/postgres@127\.0\.0\.1:\d+\/wr_assign_test_\d+$/.test(url)) throw Error('Disposable database only');
test.skipIf(!url)('recipient discovery checks current WI, authority, and capacity without reserving', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const ownerId = randomUUID(), issuer = randomUUID(), workerId = 'worker';
  const client = new Client({ name:'test', version:'1' });
  try {
    await db.user.create({ data: { id:ownerId, name:'Fixture', email:ownerId+'@example.invalid' } });
    const { id:projectId } = await db.workroomProject.create({ data: { ownerId, title:'Project', outcome:'Test' } });
    const binding = { issuer, projectId, subject:'caller' };
    const expiresAt = new Date(Date.now()+120000);
    const caller = await db.workroomAgentGrant.create({ data: { ...binding, expiresAt,
      canReadTasks:true, canAssignTasks:true, canHandoffOwnTasks:true } });
    const target = await db.workroomAgentGrant.create({ data: { issuer, projectId, subject:'target', expiresAt,
      canReadTasks:true, canUpdateTasks:true, canBeAssignedTasks:true } });
    await db.workroomWorkerLink.create({ data: { ownerId, issuer, subject:target.subject, workerId } });
    const task = await db.workroomTask.create({ data: { projectId, title:'Release', points:2, acceptance:'Verify' } });
    const server = createWorkroomAgentMcp(binding,new Set(['recipients','assign','handoff']),
      createWorkroomMcpTaskPort(db),async () => true);
    const [a,b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    await client.connect(a);
    const call = (args: Record<string,unknown>) => client.callTool({ name:'workroom_list_recipients', arguments:args });
    const lookup = { taskId:task.id,expectedRevision:task.revision,operation:'assign' };
    const ids = async (args=lookup) => (await call(args)).structuredContent?.assigneeIds;
    expect((await call({})).isError).toBe(true);
    expect((await call({operation:'assign',taskId:task.id})).isError).toBe(true);
    expect((await call({operation:'assign'})).structuredContent).toMatchObject({itemChecked:false});
    expect((await call(lookup)).structuredContent).toMatchObject({itemChecked:true,assigneeIds:[target.id]});
    expect(await ids({...lookup,operation:'handoff'})).toEqual([]);
    expect(await ids({...lookup,expectedRevision:randomUUID()})).toEqual([]);
    expect(await ids({...lookup,taskId:randomUUID()})).toEqual([]);
    const capacity = await db.workroomCapacity.create({data:{userId:ownerId,workerId,capacityPoints:1}});
    expect(await ids()).toEqual([]);
    const assign = await client.callTool({name:'workroom_assign_item',arguments:{
      taskId:task.id,expectedRevision:task.revision,assigneeId:target.id,
    }});
    expect(assign.isError).toBe(true);
    expect(await db.workroomTask.findUnique({where:{id:task.id}})).toEqual(task);
    await db.workroomCapacity.delete({where:{userId_workerId:{userId:capacity.userId,workerId}}});
    const active = await db.workroomTask.update({where:{id:task.id},data:{assigneeGrantId:caller.id,state:'in_progress'}});
    const handoff = {...lookup,operation:'handoff',expectedRevision:active.revision};
    expect(await ids(handoff)).toEqual([target.id]);
    expect(await ids({...handoff,operation:'assign'})).toEqual([]);
    await db.workroomAgentGrant.update({where:{id:target.id},data:{revokedAt:new Date()}});
    expect(await ids(handoff)).toEqual([]);
    expect(await db.workroomTask.findUnique({where:{id:task.id}})).toEqual(active);
  } finally {
    await client.close();
    await db.workroomTask.deleteMany({where:{project:{ownerId}}});
    await db.workroomAgentGrant.deleteMany({where:{project:{ownerId}}});
    await db.workroomProject.deleteMany({where:{ownerId}});
    await db.user.deleteMany({where:{id:ownerId}});
    await db.$disconnect();
  }
},20000);
