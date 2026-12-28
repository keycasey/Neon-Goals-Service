import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { evaluateWorkroomClosure } from './workroom-closure-gate';
import { readWorkroomSubmissionRef } from './workroom-issue-link';

const repo = z.object({ id: z.number().int().positive(), full_name: z.string(), archived: z.literal(false) });
const openIssue = z.object({
  number: z.number().int().positive(), state: z.literal('open'), html_url: z.string(), body: z.string(),
  user: z.object({ id: z.number().int().positive(), type: z.literal('Bot') }),
  pull_request: z.undefined().optional(),
});

type Options = Readonly<{
  db: Pick<PrismaClient, 'workroomIssueSubmission'>;
  taskId: string;
  repositorySlug: string;
  reporterBotId: number;
  loadInstallationBearer: (signal: AbortSignal) => Promise<string>;
}>;

// Read-only synthetic gate. It deliberately contains no PATCH, credentials
// issuance, deployment, or issue state changes. Evidence must come from the
// host-approved adapters required by evaluateWorkroomClosure.
export async function preflightSyntheticGithubClosure(
  evidence: Parameters<typeof evaluateWorkroomClosure>[0],
  options: Options,
  fetcher: typeof fetch = fetch,
) {
  const initial = evaluateWorkroomClosure(evidence);
  if (initial.disposition !== 'eligible') return initial;
  const slug = options.repositorySlug;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(slug) || slug !== slug.trim()
    || slug.split('/').some(part => part === '.' || part === '..')) return { disposition: 'review' } as const;

  const submission = await options.db.workroomIssueSubmission.findFirst({
    where: { repositoryId: initial.repositoryId, issueNumber: initial.issueNumber, taskId: options.taskId,
      task: { projectId: evidence.target.projectId, issueNumber: initial.issueNumber,
        project: { repositoryId: initial.repositoryId, owner: { isDemo: false } } },
    },
    select: { opaqueRef: true },
  });
  if (!submission?.opaqueRef) return { disposition: 'review' } as const;

  try {
    const signal = AbortSignal.timeout(4000);
    const token = await options.loadInstallationBearer(signal);
    if (!token || !/^ghs_[A-Za-z0-9_]{20,512}$/.test(token) || token !== token.trim()) return { disposition: 'review' } as const;
    const read = async (path: string) => {
      const response = await fetcher('https://api.github.com/repos/' + path, {
        method: 'GET', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' },
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return response.json();
    };
    const remoteRepo = repo.safeParse(await read(slug));
    if (!remoteRepo.success || String(remoteRepo.data.id) !== initial.repositoryId
      || remoteRepo.data.full_name.toLowerCase() !== slug.toLowerCase()) return { disposition: 'review' } as const;
    const canonical = remoteRepo.data.full_name;
    const current = openIssue.safeParse(await read(canonical + '/issues/' + initial.issueNumber));
    if (!current.success || current.data.number !== initial.issueNumber || current.data.user.id !== options.reporterBotId
      || current.data.html_url !== `https://github.com/${canonical}/issues/${initial.issueNumber}`
      || readWorkroomSubmissionRef({ issue: current.data }) !== submission.opaqueRef) return { disposition: 'review' } as const;

    // A slow request must not lend fresh authority to stale deployment evidence.
    const latest = evaluateWorkroomClosure(evidence);
    return latest.disposition === 'eligible' ? {
      disposition: 'ready-for-authorized-closure-review',
      repositoryId: latest.repositoryId, issueNumber: latest.issueNumber, deploymentId: latest.deploymentId,
    } as const : latest;
  } catch {
    return { disposition: 'review' } as const;
  }
}
