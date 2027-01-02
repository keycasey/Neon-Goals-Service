import 'reflect-metadata';
import { TeamAccessController } from './team-access.controller';
import { connectChild } from './team-child-connector';
import { test, expect } from 'bun:test';
import { PrismaClient } from '@prisma/client';
import { randomUUID as uuid } from 'node:crypto';
import { createChildMember, currentChildChain, readChildApproval, retireChildMember } from './team-child-approval';

const url = process.env.CHILD_TEST_DATABASE_URL;
test.skipIf(!url)('subagents share parent team and scope, not identity or orchestrator access', async () => {
  const target = new URL(url!);
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/child_fixture" || target.search)
    throw new Error("Expected disposable local child fixture");
  const db = new PrismaClient({ datasourceUrl: url });
  const ownerId = uuid(), teamId = 'guild_111111111111111111', parentSubjectId = uuid(), parentIncarnationId = uuid();
  const issuer = 'discord:111111111111111111:default';
  const expiresAt = new Date(Date.now() + 60000);
  const route = { ownerId, teamId, issuer, accountId: 'default', guildId: '111111111111111111',
    conversationId: '222222222222222222', revision: 'v1' };
  const member = async (subject: string, role: 'worker'|'orchestrator') =>
    db.goalMcpMember.create({ data: { subject, teamId, issuer, role,
      grants: { create: { tokenHash: uuid(), scopes: ['goals:write'], expiresAt } } },
      select: { id: true, grants: { select: { id: true } } } });
  try {
    await db.user.create({ data: { id: ownerId, name: 'Fixture', email: ownerId+'@example.invalid' } });
    await db.goalMcpTeam.create({ data: { id: teamId, ownerId } });
    const parent = await member(parentSubjectId, 'orchestrator');
    const parentGrantId = parent.grants[0].id;
    await db.goalMcpMember.create({data:{teamId,issuer,subject:route.conversationId,role:'orchestrator'}});
    const api = new TeamAccessController(db as never, {} as never);
    const avatarUrl = 'https://goals.keycasey.com/gang/' + 'a'.repeat(64) + '/parent.png';
    async function child(alias:string) {
      const pair = { subjectId: uuid(), incarnationId: uuid(), parentSubjectId, parentIncarnationId };
      const input = { ...route, identity: { kind: 'child', ...pair } };
      const verify = async () => ({ memberId: parent.id, enrollmentVersion:0, validUntil:+expiresAt });
      expect(await createChildMember(db, ownerId, input, async () => null)).toBeNull();
      const worker = await createChildMember(db, ownerId, input, verify);
      expect(worker).toMatchObject({role:'worker',teamId});
      expect(await createChildMember(db, ownerId, input, verify)).toEqual(worker);
      expect(await createChildMember(db, ownerId, { ...input, identity:{...input.identity,
        incarnationId:uuid()} }, verify)).toBeNull();
      const read = () => readChildApproval(db, ownerId, input);
      expect(await read()).toBeNull();
      const proof = async () => ({ event:input, parentGrantId, profile:{subjectId:pair.subjectId,alias,avatarUrl}, ...await verify() });
      let deliveries = 0;
      const ports = { consume:proof, current:proof,
        deliver: async (event, target, secret) => {
          deliveries++;
          expect(event).toEqual(input);
          expect(target.memberId).toBe(worker.id);
          expect(typeof secret === 'string' && secret.startsWith('ngteam_')).toBe(true);
          expect(await read()).toBeNull();
          return target;
        } };
      const issued = await connectChild(db,ownerId,ports);
      const grantId = issued.route.grantId;
      expect(issued.validUntil).toBe(+expiresAt);
      await expect(connectChild(db,ownerId,ports)).rejects.toThrow();
      expect(deliveries).toBe(1);
      expect((await read())?.route).toMatchObject({ teamId, role:'worker', scope:'goals:write', memberId:worker.id });
      expect(await readChildApproval(db, uuid(), input)).toBeNull();
      expect(await readChildApproval(db, ownerId, { ...input, identity:{...input.identity,parentIncarnationId:uuid()} })).toBeNull();
      return { read, worker, grantId, input };
    }
    const a = await child('One 1'), b = await child('One 2');
    const rows = await api.discordIdentities(ownerId);
    expect(rows).toHaveLength(1);
    expect(rows[0].subagents).toHaveLength(2);
    expect(rows[0].subagents).toContainEqual({displayName:'One 1',avatarUrl});
    expect(await api.discordIdentities(uuid())).toEqual([]);
    const valid = () => currentChildChain(db, ownerId, b.grantId, b.worker.id,
      b.input.identity.incarnationId, ['goals:write']);
    expect(await valid()).toBe(true);
    const nestedPair = { subjectId:uuid(), incarnationId:uuid(),
      parentSubjectId:b.input.identity.subjectId, parentIncarnationId:b.input.identity.incarnationId };
    const nested = await createChildMember(db, ownerId, { ...route, identity:{kind:'child',...nestedPair} },
      async () => ({ memberId:b.worker.id,enrollmentVersion:0,validUntil:+expiresAt }));
    const nestedProof = async () => ({event:{ ...route,identity:{kind:'child',...nestedPair} },
      parentGrantId:b.grantId,memberId:b.worker.id,enrollmentVersion:0,validUntil:+expiresAt});
    const issued = await connectChild(db,ownerId,{consume:nestedProof,current:nestedProof,
      deliver:async (_,target) => target});
    const g = {id:issued.route.grantId};
    const bad = {...a.input,identity:{...a.input.identity,subjectId:uuid(),incarnationId:uuid()}};
    const badProof = async () => ({event:bad,parentGrantId,memberId:parent.id,enrollmentVersion:0,
      validUntil:+expiresAt});
    await expect(connectChild(db,ownerId,{consume:badProof,current:badProof,
      deliver:async (_,target) => ({...target,memberId:b.worker.id})})).rejects.toThrow('secret_delivery_failed');
    expect(await readChildApproval(db,ownerId,bad)).toBeNull();
    expect(await retireChildMember(db,ownerId,bad)).toBe(true);
    const nestedValid = () => currentChildChain(db, ownerId, g.id, nested.id,
      nestedPair.incarnationId,['goals:write']);
    expect(await nestedValid()).toBe(true);
    expect(a.worker.id).not.toBe(b.worker.id);
    await expect(Promise.resolve(db.goalMcpMember.update({ where:{id:a.worker.id},data:{role:'orchestrator'} }))).rejects.toThrow(/subagent_worker_only/);
    const goal = await db.goal.create({ data: { type:'action', title:'Keep', description:'edited',
      userId:ownerId, mcpTeamId:teamId, mcpAssigneeId:a.worker.id } });
    const action = await db.actionGoalData.create({ data: { goalId: goal.id,
      tasks: { create: { title: 'Edited task', completed: true } } }, include: { tasks: true } });
    const note = await db.message.create({ data: { userId: ownerId, role:'assistant',
      content:'Keep note', source:'agent', metadata: { memberId: a.worker.id } } });
    expect(await retireChildMember(db, ownerId, { ...a.input,
      identity:{ ...a.input.identity, incarnationId:uuid() } })).toBe(false);
    expect(await a.read()).not.toBeNull();
    expect(await retireChildMember(db, ownerId, a.input)).toBe(true);
    expect(await retireChildMember(db, ownerId, a.input)).toBe(false);
    expect(await db.goal.findUnique({where:{id:goal.id}})).toMatchObject({
      mcpTeamId:teamId, mcpAssigneeId:null, mcpSharingVersion:1, description:'edited' });
    expect(await db.goalMcpMember.findUnique({where:{id:a.worker.id}})).toBeNull();
    expect(await db.task.findUnique({where:{id:action.tasks[0].id}})).toEqual(action.tasks[0]);
    expect(await db.message.findUnique({where:{id:note.id}})).toEqual(note);
    await db.goal.delete({where:{id:goal.id,userId:ownerId}});
    expect((await api.discordIdentities(ownerId))[0].subagents).toEqual([{displayName:'One 2',avatarUrl}]);
    expect(await a.read()).toBeNull();
    expect(await b.read()).not.toBeNull();
    await db.goalMcpGrant.update({ where:{id:parentGrantId},data:{scopes:['goals:read']} });
    expect(await b.read()).toBeNull();
    expect(await valid()).toBe(false);
    expect(await nestedValid()).toBe(false);
    await db.goalMcpGrant.update({ where:{id:parentGrantId},data:{scopes:['goals:write'],revokedAt:new Date()} });
    expect(await b.read()).toBeNull();
    expect(await valid()).toBe(false);
    expect(await nestedValid()).toBe(false);
  } finally {
    await db.user.deleteMany({where:{id:ownerId}});
    await db.$disconnect();
  }
});
