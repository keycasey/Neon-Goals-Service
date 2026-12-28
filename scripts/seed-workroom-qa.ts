import { PrismaClient } from '@prisma/client';
import { hash } from 'bcrypt';
import { pendingWebsiteDecision as fixture } from '../docs/workroom/decision-fixtures';

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/neon_board_qa') {
    throw new Error('QA seed requires disposable loopback neon_board_qa database');
  }
  const password = process.env.NEON_QA_PASSWORD;
  if (!password || password.length < 16) throw new Error('Set local NEON_QA_PASSWORD');
  const prisma = new PrismaClient();
  try {
    const passwordHash = await hash(password, 12);
    await prisma.$transaction(async tx => {
      for (const [id, name] of [['neon-qa-owner', 'Neon QA Owner'], ['neon-qa-other', 'Neon QA Other']]) {
        const data = { name, email: id + '@example.test', passwordHash, emailVerified: new Date() };
        await tx.user.upsert({ where: { id }, create: { id, ...data }, update: data });
        await tx.goal.deleteMany({ where: { userId: id, id: { in: [fixture.goalId, 'qa-other-goal'] } } });
      }
      const goalId = fixture.goalId;
      const userId = 'neon-qa-owner';
      await tx.goal.create({ data: { id: goalId, userId, title: 'Launch a website', type: 'action', description: 'Choose a homepage direction and ship the launch.' } });
      await tx.goal.create({ data: { id: 'qa-other-goal', userId: 'neon-qa-other', title: 'Other owner private goal', type: 'action', description: 'Isolation proof' } });
      await tx.workroomCapacity.upsert({ where: { userId_workerId: { userId, workerId: 'neon-design' } },
        update: { capacityPoints: 16 }, create: { userId, workerId: 'neon-design', capacityPoints: 16 } });
      await tx.decisionWorkItem.createMany({ data: [
        { id: 'design-homepage', goalId, title: 'Design homepage', points: 5, assignedWorkerId: 'neon-design' },
        { id: 'build-homepage', goalId, title: 'Build homepage', points: 8, assignedWorkerId: 'neon-build' },
        { id: 'check-analytics', goalId, title: 'Check analytics', points: 3, assignedWorkerId: 'neon-design', status: 'in_progress' },
        { id: 'domain-research', goalId, title: 'Research domains', points: 2, assignedWorkerId: 'neon-design', status: 'completed' },
        { id: 'write-launch-note', goalId, title: 'Write launch note', points: 4 },
        { id: 'qa-peer-wait', goalId, title: 'Wait for design assets', points: 2, assignedWorkerId: 'neon-build', status: 'blocked' },
        { id: 'qa-other-work', goalId: 'qa-other-goal', title: 'Private work', points: 99, assignedWorkerId: 'neon-design' },
      ] });
      const decision = { userId, goalId, ...fixture.requester, prompt: fixture.prompt, reason: fixture.reason,
        options: fixture.options, work: { create: fixture.affectedWork.map(item => ({ itemId: item.id })) } };
      await tx.decisionRequest.create({ data: { ...decision, id: fixture.id } });
      await tx.decisionRequest.create({ data: { ...decision, id: 'website-homepage-obsolete', version: 2, status: 'superseded',
        supersededById: fixture.id, prompt: 'Obsolete: choose a splash page' } });
    });
  } finally {
    await prisma.$disconnect();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
