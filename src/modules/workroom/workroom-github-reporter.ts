import { Prisma, type PrismaClient } from '@prisma/client';
import { linkWorkroomIssueNumber, type IssueLinkDb, type IssueTaskBinding } from './workroom-issue-link';
import { z } from 'zod';
import { planWorkroomReport, type WorkroomReportBinding } from './report-publication';

const repoName = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const githubRepo = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), full_name: z.string(), archived: z.literal(false), has_issues: z.literal(true) });
const createdIssue = z.object({
  number: z.number().int().min(1).max(2147483647), html_url: z.string(),
  user: z.object({ id: z.number().int().positive(), type: z.literal('Bot') }),
});

type Publisher = Readonly<{
  db: Pick<PrismaClient, 'workroomIssueSubmission'> & IssueLinkDb;
  task: IssueTaskBinding;
  repositorySlug: string;
  reporterBotId: number;
  // Host-only: obtain a GitHub App installation credential for the pinned
  // repository, not an agent's personal access token.
  loadInstallationBearer: (signal: AbortSignal) => Promise<string>;
}>;

// No live invocation by default. Only the known synthetic output template is
// eligible; the untrusted input can't specify issue title, body or destination.
export async function reportSyntheticGithubIssue(
  input: unknown, binding: WorkroomReportBinding, confidential: boolean,
  deps: Publisher, fetcher: typeof fetch = fetch,
) {
  const report = planWorkroomReport(input, binding, confidential);
  if (report.route !== 'github-draft') return { disposition: report.route } as const;
  const unique = { repositoryId: report.repositoryId, dedupeKey: report.dedupeKey };
  const where = { repositoryId_dedupeKey: unique };
  const previous = async () => {
    const recorded = await deps.db.workroomIssueSubmission.findUnique({
      where, select: { issueNumber: true, taskId: true, task: { select: { projectId: true } } },
    });
    if (!recorded) return null;
    return recorded.issueNumber !== null && recorded.taskId === deps.task.taskId
      && recorded.task?.projectId === deps.task.projectId
      ? { disposition: 'linked', issueNumber: recorded.issueNumber } as const
      : { disposition: 'review' } as const;
  };
  const recorded = await previous();
  if (recorded) return recorded;

  const slug = deps.repositorySlug;
  if (!repoName.test(slug) || slug !== slug.trim() || slug.split('/').some(part => ['.', '..'].includes(part))) {
    return { disposition: 'review' } as const;
  }
  const signal = AbortSignal.timeout(4000);
  let token: string;
  let repo: z.infer<typeof githubRepo>;
  try {
    token = await deps.loadInstallationBearer(signal);
    if (!token || !/^ghs_[A-Za-z0-9_]{20,512}$/.test(token)) return { disposition: 'review' } as const;
    const response = await fetcher('https://api.github.com/repos/' + slug, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' }, redirect: 'error', signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { disposition: 'unavailable' } as const;
    }
    const verified = githubRepo.safeParse(await response.json());
    if (!verified.success || String(verified.data.id) !== report.repositoryId
      || verified.data.full_name.toLowerCase() !== slug.toLowerCase()) return { disposition: 'review' } as const;
    repo = verified.data;
  } catch {
    return { disposition: 'unavailable' } as const;
  }

  let opaqueRef: string;
  try {
    const reserved = await deps.db.workroomIssueSubmission.create({
      data: { ...unique, task: { connect: {
        id: deps.task.taskId, projectId: deps.task.projectId, issueNumber: null,
        project: { repositoryId: report.repositoryId, owner: { isDemo: false } },
      } } },
      select: { opaqueRef: true },
    });
    if (!reserved.opaqueRef) return { disposition: 'review' } as const;
    opaqueRef = reserved.opaqueRef;
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) throw error;
    if (error.code === 'P2002') return (await previous()) ?? { disposition: 'review' } as const;
    if (error.code === 'P2025' || error.code === 'P2018') return { disposition: 'review' } as const;
    throw error;
  }

  // GitHub issue creation has no idempotency key. After the reservation,
  // uncertainty requires querying/reconciling the existing issue, never a
  // second create. Store only the verified canonical issue number.
  try {
    const response = await fetcher('https://api.github.com/repos/' + repo.full_name + '/issues', {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: report.title, body: report.body + `\n\n<!-- workroom-submission:${opaqueRef} -->` }),
    });
    if (response.status !== 201) {
      await response.body?.cancel();
      return { disposition: 'review' } as const;
    }
    const result = createdIssue.safeParse(await response.json());
    if (!result.success || result.data.user.id !== deps.reporterBotId
      || result.data.html_url !== `https://github.com/${repo.full_name}/issues/${result.data.number}`) {
      return { disposition: 'review' } as const;
    }
    if (!await linkWorkroomIssueNumber(deps.db, deps.task, report.repositoryId, opaqueRef, result.data.number)) {
      return { disposition: 'review' } as const;
    }
    return { disposition: 'linked', issueNumber: result.data.number } as const;
  } catch {
    return { disposition: 'review' } as const;
  }
}
