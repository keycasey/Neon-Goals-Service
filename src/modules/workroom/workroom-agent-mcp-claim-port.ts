import type { PrismaClient } from '@prisma/client';
import type { WorkroomMcpPort } from './workroom-agent-mcp';
import { resolveWorkroomClaimTarget } from './workroom-agent-mcp-claim-target';

type Route = Parameters<typeof resolveWorkroomClaimTarget>[3];
type ClaimPin = Readonly<Route & {
  projectId: string;
  taskId: string;
  expectedRevision: string;
  grantId: string;
  deliveryRef: string;
  claimVersion: string | null;
  threadId: string;
}>;

// The host binds this broker to the admitted run and exact OMB route.
// It owns single-flight, token custody and reconciliation of uncertain
// acquisition. Its last currentness check must be inside its reservation,
// before the outbound call. It must not return lease material to Workroom.
type WorkroomClaimBroker = Readonly<{
  acquire: (threadId: string, assertCurrent: () => Promise<void>, pin: ClaimPin) => Promise<boolean>;
}>;

export function withWorkroomClaimPort(
  base: WorkroomMcpPort,
  db: Pick<PrismaClient, '$queryRaw'>,
  route: Route,
  assertRunCurrent: () => void,
  broker: WorkroomClaimBroker,
): WorkroomMcpPort {
  const pinned = Object.freeze({ ...route });
  return {
    ...base,
    async claim(binding, input) {
      assertRunCurrent();
      const target = await resolveWorkroomClaimTarget(db, binding, input, pinned);
      assertRunCurrent();
      if (!target) return null;
      const pin = Object.freeze({
        ...pinned, projectId: binding.projectId, taskId: input.taskId, expectedRevision: input.expectedRevision,
        grantId: target.grantId, deliveryRef: target.deliveryRef, claimVersion: target.claimVersion, threadId: target.threadId,
      });
      const currentTarget = async () => {
        assertRunCurrent();
        const current = await resolveWorkroomClaimTarget(db, binding, input, pinned);
        assertRunCurrent();
        if (!current || current.threadId !== pin.threadId || current.grantId !== pin.grantId
          || current.deliveryRef !== pin.deliveryRef || current.claimVersion !== pin.claimVersion) throw new Error('Workroom claim target no longer current');
        return current;
      };
      if (await broker.acquire(pin.threadId, async () => { await currentTarget(); }, pin) !== true) return null;
      // A claim may have been acquired just before revocation. The host owns
      // that lease, including cleanup; no stale private task data is returned.
      return (await currentTarget()).item;
    },
  };
}
