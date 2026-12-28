import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import { createWorkroomAgentMcp, type WorkroomMcpPort } from './workroom-agent-mcp';

type Admission = { discordConversationId: string; assertCurrent: () => void };
type Principal = { issuer: string; conversationId: string; subject: string };
type Host = {
  readAdmission: () => Admission | undefined;
  allowed: (conversationId: string) => Promise<boolean>;
  principal: (conversationId: string) => Promise<Principal | null>;
  issuer: string;
  endpoint: string;
  privateKey: string;
};
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);

// Host configuration only. Neither credentials nor transport parameters are MCP arguments.
export async function openWorkroomReads(host: Host) {
  try {
    const admission = host.readAdmission();
    if (!admission || !/^\d{17,20}$/.test(admission.discordConversationId)) return;
    const { discordConversationId: conversationId, assertCurrent } = admission;
    const { issuer } = host;
    const url = new URL(host.endpoint);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/api/workroom/agent/read' ||
        (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) return;
    async function identity() {
      assertCurrent();
      if (!await host.allowed(conversationId)) throw new Error();
      assertCurrent();
      const live = await host.principal(conversationId);
      assertCurrent();
      if (!live || live.issuer !== issuer || live.conversationId !== conversationId) throw new Error();
      return id.parse(live.subject);
    }
    const subject = await identity();
    const signer = new JwtService({ privateKey: host.privateKey });
    async function send(read: Record<string, unknown>) {
      if (await identity() !== subject) throw new Error();
      const token = signer.sign({ sub: subject, conversationId, read }, {
        issuer, audience: 'neon-workroom-agent-read', algorithm: 'RS256', expiresIn: 15,
      });
      assertCurrent();
      const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
        headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
      if (response.status !== 200) { await response.body?.cancel(); throw new Error(); }
      const value = await response.json();
      if (await identity() !== subject) throw new Error();
      return value;
    }
    const grant = z.strictObject({ projectId: id, grantId: id }).parse(await send({ op: 'discover' }));
    const port: WorkroomMcpPort = {
      list: (_, { limit }) => send({ op: 'list', ...grant, limit }),
      get: (_, { taskId }) => send({ op: 'get', ...grant, taskId }),
      async claim() { return null; }, async update() { return null; }, async assign() { return null; },
    };
    assertCurrent();
    return createWorkroomAgentMcp({ issuer, subject, projectId: grant.projectId, discordConversationId: conversationId },
      new Set(['list', 'get']), port, async () => { assertCurrent(); return true; });
  } catch { return; }
}
