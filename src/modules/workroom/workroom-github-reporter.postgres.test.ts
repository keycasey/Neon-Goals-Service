import { expect, test } from 'bun:test';
import { createHmac, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { reportSyntheticGithubIssue } from './workroom-github-reporter';
import { dispatchSyntheticGithubRequest } from './workroom-github-dispatch';

const databaseUrl = process.env.WORKROOM_TEST_DATABASE_URL;
const defect = {
  kind: 'defect', eventId: '15100d76-6233-4a44-a6da-7cf1ef2a9500',
  component: 'workroom.sample', failureCode: 'sample-placeholder-rendered',
  affectedVersion: 'privateVersion', severity: 'low',
  steps: ['PRIVATE-DESCRIPTION'], expected: 'PRIVATE-EXPECTED', actual: 'PRIVATE-ACTUAL',
  diagnostics: { surface: 'ui', impact: 'incorrect-result' },
};

test.skipIf(!databaseUrl)('GitHub report reserves a unique submission and never recreates after an uncertain result', async () => {
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const ids = [0, 1, 2].map((_, i) => ((Date.now() % 1_000_000_000) * 10 + i).toString());
  const email = randomUUID() + '@example.invalid';
  try {
    const owner = await db.user.create({ data: { email, name: 'Fixture reporter owner' } });
    for (const [i, mode] of ['success', 'lost', 'wrong-repository'].entries()) {
      const repositoryId = ids[i];
      const slug = 'fixture-org/repo-' + randomUUID();
      const binding = {
        mode: 'public-synthetic-smoke', repositoryId,
        releaseCommit: 'c'.repeat(40), check: 'public-sample-render', reporterAlias: 'workroom-release-smoke',
      } as const;
      const reporterBotId = 998001;
      const project = await db.workroomProject.create({ data: {
        ownerId: owner.id, title: 'Fixture project', outcome: 'Verify reporting', repositoryId,
        tasks: { create: { title: 'Fixture task', acceptance: 'Link before dispatch' } },
      }, include: { tasks: true } });
      const task = { projectId: project.id, taskId: project.tasks[0].id };
      const secret = randomUUID();
      const auth = { installationId: 811, repositoryId: Number(repositoryId), reporterBotId };
      const bot = { id: reporterBotId, type: 'Bot' };
      let posts = 0;
      let wakes = 0;
      let durableBeforeWake = false;
      const deliveryDeps: Parameters<typeof dispatchSyntheticGithubRequest>[1] = {
        db, secret, github: auth,
        omb: { ...task, ombInstance: 'fixture-instance', boardId: 'fixture-board', publisherId: 'fixture-publisher', assigneeId: 'fixture-worker' },
        syntheticWake: {
          route: 'https://fixture-gateway.example.invalid/hooks/agent',
          async admit(reference) {
            wakes++;
            const prior = await db.workroomDeliveryReceipt.findUnique({ where: { opaqueRef: reference } });
            durableBeforeWake = prior?.ombThreadId === 'fixture-thread' && !!prior.wakeAttemptedAt;
            return { runId: 'fixture-wake-admission' };
          },
        },
        publisher: { async startThread(command) {
          posts++;
          const principal = { id: 'fixture-publisher' };
          return { instance: 'fixture-instance', result: {
            thread: { id: 'fixture-thread', board_id: command.board_id, kind: 'task', created_by: principal,
              task: { owner: principal, for: { id: command.for } } },
            message: { board_id: command.board_id, thread_id: 'fixture-thread', author: principal,
              body: command.body, deleted: false, reply_to: null },
          } };
        } },
      };
      const push = async (body: string, number = 17) => {
        const raw = Buffer.from(JSON.stringify({ action: 'opened', installation: { id: auth.installationId },
          repository: { id: auth.repositoryId }, sender: bot, issue: { id: 6232, number, user: bot, body } }));
        const signature = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
        return dispatchSyntheticGithubRequest({
          rawHeaders: ['content-type', 'application/json', 'x-github-event', 'issues', 'x-hub-signature-256', signature],
          body: (async function* () { yield raw; })(),
        }, deliveryDeps);
      };
      const calls: string[] = [];
      const github = (async (url: string, options: RequestInit) => {
        expect(options.redirect).toBe('error');
        calls.push(options.method ?? 'GET');
        if (!options.method) {
          expect(url).toBe('https://api.github.com/repos/' + slug);
          return Response.json({ id: mode === 'wrong-repository' ? 7 : Number(repositoryId),
            full_name: slug, has_issues: true, archived: false });
        }
        expect(url).toBe('https://api.github.com/repos/' + slug + '/issues');
        expect(String(options.body)).not.toContain('PRIVATE');
        if (mode === 'success') {
          const body = JSON.parse(String(options.body)).body as string;
          expect(await push('no submission reference')).toEqual({ disposition: 'review' });
          expect(await push(body.replace(/workroom-submission:[a-f0-9-]+/, 'workroom-submission:' + randomUUID())))
            .toEqual({ disposition: 'review' });
          const early = await push(body);
          expect(early).toEqual({ disposition: 'accepted', threadId: 'fixture-thread', wakeRunId: 'fixture-wake-admission' });
          expect(await push(body)).toEqual(early);
          expect(await push(body, 18)).toEqual({ disposition: 'review' });
        }
        if (mode === 'lost') throw new Error('GitHub accepted the request but response was not received');
        return Response.json({ number: 17, html_url: `https://github.com/${slug}/issues/17`,
          user: { id: reporterBotId, type: 'Bot' } }, { status: 201 });
      }) as typeof fetch;
      const deps = { db, task, repositorySlug: slug, reporterBotId, loadInstallationBearer: async () => 'ghs_' + 'a'.repeat(32) };
      const report = () => reportSyntheticGithubIssue(defect, binding, false, deps, github);
      expect(await reportSyntheticGithubIssue(defect, binding, true, deps, github)).toEqual({ disposition: 'private-review' });
      expect(calls).toHaveLength(0);
      const results = await Promise.all([report(), report()]);
      if (mode === 'success') {
        expect(results.some(result => result.disposition === 'linked')).toBe(true);
        expect(await report()).toEqual({ disposition: 'linked', issueNumber: 17 });
      } else {
        expect(results).toEqual([{ disposition: 'review' }, { disposition: 'review' }]);
        expect(await report()).toEqual({ disposition: 'review' });
      }
      expect(posts).toBe(mode === 'success' ? 1 : 0);
      expect(wakes).toBe(mode === 'success' ? 1 : 0);
      expect(durableBeforeWake).toBe(mode === 'success');
      expect((await db.workroomTask.findUniqueOrThrow({ where: { id: task.taskId } })).issueNumber).toBe(mode === 'success' ? 17 : null);
      expect(calls.filter(method => method === 'POST')).toHaveLength(mode === 'wrong-repository' ? 0 : 1);
    }
  } finally {
    await db.$transaction([
      db.workroomDeliveryReceipt.deleteMany({ where: { task: { project: { owner: { email } } } } }),
      db.workroomIssueSubmission.deleteMany({ where: { repositoryId: { in: ids } } }),
      db.workroomTask.deleteMany({ where: { project: { owner: { email } } } }),
      db.workroomProject.deleteMany({ where: { owner: { email } } }),
      db.user.deleteMany({ where: { email } }),
    ]);
    await db.$disconnect();
  }
}, 15000);
