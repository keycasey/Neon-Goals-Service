import { z } from 'zod';

const githubId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const openedIssue = z.object({
  action: z.literal('opened'),
  installation: z.object({ id: githubId }),
  repository: z.object({ id: githubId }),
  sender: z.object({ id: githubId, type: z.literal('Bot') }),
  issue: z.object({ id: githubId, number: githubId, user: z.object({ id: githubId, type: z.literal('Bot') }) }),
});

export type SyntheticMaintenanceBinding = Readonly<{
  installationId: number;
  repositoryId: number;
  reporterBotId: number;
}>;

// Internal precondition: the transport already verified the raw GitHub delivery
// with the raw-byte webhook authenticator. This function neither verifies signatures
// nor dispatches work. Use the returned key for an atomic downstream claim.
export function eligibleSyntheticIssue(
  eventName: string,
  verifiedPayload: unknown,
  binding: SyntheticMaintenanceBinding,
) {
  if (eventName !== 'issues') return null;
  const parsed = openedIssue.safeParse(verifiedPayload);
  if (!parsed.success) return null;
  const { installation, repository, sender, issue } = parsed.data;
  if (installation.id !== binding.installationId
    || repository.id !== binding.repositoryId
    || sender.id !== binding.reporterBotId
    || issue.user.id !== binding.reporterBotId) return null;

  return {
    kind: 'synthetic-issue-opened' as const,
    repositoryId: repository.id,
    issueNumber: issue.number,
    claimKey: `github:${repository.id}:issue:${issue.id}:opened`,
  };
}
