import { z } from 'zod/v4';
import {
  createWorkroomAgentMcp,
  type WorkroomMcpOperation,
  type WorkroomMcpPort,
} from './workroom-agent-mcp';

type DiscordRunAdmission = Readonly<{
  discordConversationId: string;
  assertCurrent: () => void;
}>;

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const policy = z.strictObject({
  conversationId: z.string().regex(/^[0-9]{17,20}$/),
  issuer: z.string().min(1).max(256).regex(/^\S+$/),
  subject: id,
  projectId: id,
  persistedDiscordBinding: z.literal(true).optional(),
  operations: z.array(z.enum(['list', 'get', 'claim', 'update', 'assign', 'handoff', 'pickup', 'recipients'])).max(8),
});

/**
 * Host-only composition seam. Both callbacks must be owned by trusted code.
 * Read admission from the verified run capability, never request metadata.
 * Resolve permissions from Workroom policy, never OMB membership or its bearer.
 * The port still authorizes the operation at the authoritative service.
 */
export async function createDiscordWorkroomMcp(
  readAdmittedRun: () => DiscordRunAdmission | undefined,
  resolveWorkroomPolicy: (conversationId: string) => Promise<unknown>,
  port: WorkroomMcpPort,
  allowOperation?: (operation: WorkroomMcpOperation) => Promise<boolean>,
) {
  try {
    const admission = readAdmittedRun();
    if (!admission || !/^[0-9]{17,20}$/.test(admission.discordConversationId)) return;
    const conversationId = admission.discordConversationId;
    const assertCurrent = admission.assertCurrent;
    async function currentPolicy() {
      assertCurrent();
      const value = policy.parse(await resolveWorkroomPolicy(conversationId));
      assertCurrent();
      if (value.conversationId !== conversationId) throw new Error('Workroom mapping mismatch');
      return value;
    }
    const initial = await currentPolicy();
    if (initial.operations.length === 0) return;
    const { issuer, subject, projectId, persistedDiscordBinding } = initial;
    return createWorkroomAgentMcp(
      { issuer, subject, projectId, ...(persistedDiscordBinding ? { discordConversationId: conversationId } : {}) },
      new Set<WorkroomMcpOperation>(initial.operations),
      port,
      async (_, operation) => {
        const current = await currentPolicy();
        return current.issuer === issuer && current.subject === subject
          && current.projectId === projectId && current.persistedDiscordBinding === persistedDiscordBinding
          && current.operations.includes(operation)
          && (!allowOperation || await allowOperation(operation) === true);
      },
    );
  } catch {
    return;
  }
}
