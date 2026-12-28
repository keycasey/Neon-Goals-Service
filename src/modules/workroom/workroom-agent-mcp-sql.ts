import { Prisma } from '@prisma/client';
import type { WorkroomMcpBinding } from './workroom-agent-mcp';

// 'g' is the caller's WorkroomAgentGrant in every operation query.
// Other trusted compositions do not use persisted Discord bindings.
export function workroomMcpPrincipal(binding: WorkroomMcpBinding) {
  return Prisma.sql`g.issuer = ${binding.issuer} AND g.subject = ${binding.subject}
    ${binding.discordConversationId === undefined
      ? Prisma.empty
      : Prisma.sql`AND g."discordConversationId" = ${binding.discordConversationId}`}`;
}
