import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PrismaClient } from '@prisma/client';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';
import { createPersistedDiscordWorkroomMcpPolicyResolver } from './workroom-agent-mcp-policy';

const url = process.env.WORKROOM_TEST_DATABASE_URL;
test.skipIf(!url)('delegate, personally hand off in progress, independently acknowledge, and enforce isolation', async () => {
  const db = new PrismaClient({ datasourceUrl: url });
  const rollback = new Error('rollback');
  try {
    await db.$transaction(async tx => {
      const owner = await tx.user.create({ data: { name: 'Fixture', email: randomUUID()+'@example.invalid' } });
      const project = () => tx.workroomProject.create({ data: { ownerId: owner.id, title: 'Fixture', outcome: 'QA' } });
      const { id: projectId } = await project();
      const issuer = randomUUID();
      const member = (n: number, options = {}, project = projectId) => tx.workroomAgentGrant.create({ data: {
        issuer, subject: randomUUID(), projectId: project, discordConversationId: '12000000000000000'+n,
        canReadTasks: true, canUpdateTasks: true, canBeAssignedTasks: true, expiresAt: new Date(Date.now()+120000), ...options,
      } });
      const lead = await member(1,{canAssignTasks:true,canBeAssignedTasks:false});
      const sender = await member(2,{canHandoffOwnTasks:true});
      const target = await member(3);
      const peer = await member(4);
      const foreign = await member(5,{},(await project()).id);
      const retired = await member(6,{revokedAt:new Date()});
      const expired = await member(7,{expiresAt:new Date(0)});
      const make = (assigneeGrantId: string|null, state='pending') => tx.workroomTask.create({ data: {
        projectId, title:'Prepare release', acceptance:'Verify', assigneeGrantId, state,
      } });
      const task = await make(null);
      const resolve = createPersistedDiscordWorkroomMcpPolicyResolver(tx,issuer,
        async () => ['get','assign','update','handoff','recipients','pickup']);
      const port = createWorkroomMcpTaskPort(tx);
      const connections: Client[] = [];
      const connect = async (worker: typeof lead) => {
        const server = await createDiscordWorkroomMcp(() => ({
          discordConversationId:worker.discordConversationId!, assertCurrent() {},
        }),resolve,port);
        if (!server) throw new Error('no mounted server');
        const client = new Client({name:'fixture',version:'1'});
        const [a,b]=InMemoryTransport.createLinkedPair();
        await server.connect(b); await client.connect(a); connections.push(client);
        return client;
      };
      const manager = await connect(lead), worker = await connect(sender), next = await connect(target), outsider = await connect(peer);
      const names = async (client:Client) => (await client.listTools()).tools.map(t=>t.name);
      expect(await names(manager)).toContain('workroom_assign_item');
      expect(await names(worker)).not.toContain('workroom_assign_item');
      expect(await names(next)).not.toContain('workroom_handoff_item');
      const call = (client:Client, op:string, args:Record<string,unknown>) => client.callTool({name:'workroom_'+op, arguments:args});
      const recipients = (await call(worker,'list_recipients',{})).structuredContent as {assigneeIds:string[]};
      expect(recipients.assigneeIds.sort()).toEqual([target.id,peer.id].sort());
      const change = (row:typeof task) => ({taskId:row.id,expectedRevision:row.revision});
      const read = () => tx.workroomTask.findUniqueOrThrow({where:{id:task.id}});
      const send = (row:typeof task,assigneeId=target.id) =>
        call(worker,'handoff_item',{...change(row),assigneeId,note:'Build passed. Check the preview.'});
      for(const invalid of [task,await make(peer.id),await make(sender.id,'completed')]) {
        expect((await send(invalid)).isError).toBe(true);
      }
      const linked=await make(sender.id);
      await tx.workroomDeliveryReceipt.create({data:{claimKey:randomUUID(),taskId:linked.id,repositoryId:'1',
        issueNumber:7,ombInstance:'fixture',boardId:'fixture',publisherId:'fixture',assigneeId:'fixture',ombThreadId:'fixture'}});
      expect((await send(linked)).isError).toBe(true);
      expect((await call(manager,"assign_item",{...change(linked),assigneeId:target.id})).isError).toBe(true);
      expect(await tx.workroomTask.findUniqueOrThrow({where:{id:linked.id}})).toEqual(linked);
      expect((await call(manager,'assign_item',{...change(task),assigneeId:sender.id})).isError).not.toBe(true);
      expect((await call(worker,'update_item',{...change(await read()),state:'in_progress'})).isError).not.toBe(true);
      const running=await read();
      expect(running.state).toBe('in_progress');
      for(const invalid of [foreign,retired,expired,sender]) expect((await send(running,invalid.id)).isError).toBe(true);
      expect(await read()).toEqual(running);
      expect((await send(running)).isError).not.toBe(true);
      const moved=await read();
      expect(moved).toMatchObject({assigneeGrantId:target.id,state:'in_progress'});
      expect((await send(running)).isError).toBe(true);
      const receipt = (client:Client) => call(client,'get_handoff',change(moved));
      expect((await receipt(worker)).structuredContent).toMatchObject({handoff:{acknowledged:false}});
      expect((await receipt(next)).structuredContent).toMatchObject({handoff:{note:'Build passed. Check the preview.'}});
      expect((await receipt(outsider)).isError).toBe(true);
      for(const wrong of [worker,outsider]) expect((await call(wrong,'acknowledge_handoff',change(moved))).isError).toBe(true);
      expect((await call(next,'acknowledge_handoff',change(running))).isError).toBe(true);
      for(let i=0;i<2;i++) expect((await call(next,'acknowledge_handoff',change(moved))).structuredContent)
        .toMatchObject({handoff:{acknowledged:true}});
      expect((await receipt(worker)).structuredContent).toMatchObject({handoff:{acknowledged:true}});
      expect(await tx.workroomHandoff.count({where:{taskId:task.id}})).toBe(1);
      expect(await read()).toEqual(moved);
      await tx.workroomAgentGrant.update({where:{id:target.id},data:{revokedAt:new Date()}});
      expect((await receipt(next)).isError).toBe(true);
      for(const c of connections) await c.close();
      throw rollback;
    },{timeout:20000});
  } catch(e) { if(e!==rollback) throw e; } finally {await db.$disconnect()}
});
