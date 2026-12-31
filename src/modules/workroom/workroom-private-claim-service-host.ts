import type { PrismaClient } from '@prisma/client';
import { withWorkroomClaimPort } from './workroom-agent-mcp-claim-port';
import { createWorkroomMcpTaskPort } from './workroom-agent-mcp-read-port';
import { createWorkroomHostClaimAdmission } from './workroom-host-claim-admission';
import {
  startWorkroomPrivateClaimListener,
  type WorkroomDispatchCheck,
  type WorkroomPrivateClaimScope,
} from './workroom-private-claim-transport';

type AdmissionOptions = Omit<Parameters<typeof createWorkroomHostClaimAdmission>[0], 'readAdmission' | 'db'>;
type Preflight = ReturnType<typeof createWorkroomHostClaimAdmission>;
type Pin = NonNullable<Awaited<ReturnType<Preflight['authorize']>>>['pin'];
type Bridge = Readonly<{
  claim: (pin: Pin, recheckServiceScope: () => Promise<void>,
    dispatch: Readonly<{ preflight: Preflight; checkAtDispatch: WorkroomDispatchCheck }>,
  ) => Promise<{ state: string }>;
}>;

// Start only as a protected host composition, never in a public controller.
// The process launcher owns the exact policy and the separate bridge/relay.
export function startWorkroomPrivateClaimServiceHost(options: AdmissionOptions & {
  socketPath: string;
  db: PrismaClient;
  bridge: Bridge;
}) {
  const { db, lookup, enabled, bridge } = options;
  const policy = Object.freeze({ ...options.policy, route: Object.freeze({ ...options.policy.route }) });
  const binding = Object.freeze({ issuer: policy.issuer, subject: policy.subject, projectId: policy.projectId,
    discordConversationId: policy.conversationId });
  const exactKeys = ['guildId', 'conversationId', 'parentId', 'senderId', 'accountId', 'issuer', 'subject', 'projectId'] as const;
  const port = createWorkroomMcpTaskPort(db);

  function makePreflight(scope: WorkroomPrivateClaimScope, assertConnected: () => void): Preflight {
    const assertScope = () => {
      assertConnected();
      if (!enabled() || !exactKeys.every(key => scope[key] === policy[key])) throw new Error('Workroom claim denied');
    };
    assertScope();
    const source = createWorkroomHostClaimAdmission({
      db, lookup, enabled, policy,
      readAdmission: () => ({ ...scope, assertCurrent: assertScope }),
    });
    // A fresh owner approval or delivery can change independently of this
    // socket. Do not promote a request for an old read grant to the new one.
    const authorize: Preflight['authorize'] = async input => {
      const proof = await source.authorize(input);
      return proof?.pin.grantId === scope.grantId ? proof : null;
    };
    const recheck: Preflight['recheck'] = async pin => {
      if (pin.runId !== scope.runId || pin.grantId !== scope.grantId) return null;
      return source.recheck(pin);
    };
    return { authorize, recheck };
  }

  return startWorkroomPrivateClaimListener({
    socketPath: options.socketPath,
    async canClaim(scope, assertConnected) {
      const preflight = makePreflight(scope, assertConnected);
      const task = await db.workroomTask.findFirst({
        where: { id: policy.syntheticTaskId, projectId: policy.projectId }, select: { revision: true },
      });
      return !!task && !!await preflight.authorize({
        taskId: policy.syntheticTaskId, expectedRevision: task.revision,
      });
    },
    async claim(scope, input, checkAtDispatch, assertConnected) {
      const preflight = makePreflight(scope, assertConnected);
      if (input.taskId !== policy.syntheticTaskId) return null;
      const approved = await preflight.authorize(input);
      if (!approved) return null;
      const { pin, assertRunCurrent } = approved;
      const claimPort = withWorkroomClaimPort(port, db, policy.route, assertRunCurrent, {
        async acquire(_thread, assertTargetCurrent, current) {
          if (current.grantId !== pin.grantId || current.claimVersion !== pin.claimVersion
            || current.deliveryRef !== pin.deliveryRef || current.threadId !== pin.threadId) return false;
          const result = await bridge.claim(pin, assertTargetCurrent, { preflight, checkAtDispatch });
          return result.state === 'new';
        },
      });
      return await claimPort.claim(binding, input);
    },
  });
}
