import { JwtService } from '@nestjs/jwt';
import { z } from 'zod';
import type { WorkroomMcpOperation, WorkroomMcpPort } from './workroom-agent-mcp';
import { createDiscordWorkroomMcp } from './workroom-agent-mcp-host';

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

const nativeClaimScope = z.strictObject({
  conversationId: z.string().regex(/^\d{17,20}$/),
  guildId: z.string().regex(/^\d{17,20}$/),
  parentId: z.string().regex(/^\d{17,20}$/),
  senderId: z.string().regex(/^\d{17,20}$/),
  accountId: id,
  runId: z.string().uuid(),
  capability: z.literal('neon-workroom'),
});
type NativeClaimScope = z.output<typeof nativeClaimScope>;
type NativeClaimRun = Readonly<NativeClaimScope & { assertCurrent: () => void }>;
type ClaimScope = Readonly<NativeClaimScope & { issuer: string; subject: string; projectId: string; grantId: string }>;
type ClaimInput = Parameters<WorkroomMcpPort['claim']>[1];
type ClaimHost = Readonly<{
  readClaimRun: () => NativeClaimRun | undefined;
  // Host adapter only: both operations must ask the authoritative private
  // Service. Discovery is read-only; an acquired lease must not be retried.
  canClaim: (scope: ClaimScope, assertCurrent: () => void) => Promise<boolean>;
  claim: (scope: ClaimScope, input: ClaimInput, assertCurrent: () => void) => ReturnType<WorkroomMcpPort['claim']>;
}>;

function parseNativeClaimRun({ assertCurrent: _, ...scope }: NativeClaimRun): NativeClaimScope {
  return nativeClaimScope.parse(scope);
}

// Existing connector callers are always read-only, even if passed extra fields.
export function openWorkroomReads(host: Host) {
  return openWorkroomAgent(host);
}

// Host configuration only. Neither credentials nor transport parameters are MCP arguments.
export async function openWorkroomAgent(host: Host, claims?: ClaimHost) {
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
      const caching = response.headers.get('cache-control')?.split(',').map(value => value.trim().toLowerCase());
      if (response.status !== 200 || !caching?.includes('no-store')) {
        await response.body?.cancel();
        throw new Error();
      }
      const value = await response.json();
      if (await identity() !== subject) throw new Error();
      return value;
    }
    const grant = z.strictObject({ projectId: id, grantId: id }).parse(await send({ op: 'discover' }));
    // Claim scope comes from the host's admitted run and the signed discovery,
    // never MCP arguments. Losing the optional claim path must not break reads.
    const claimView = (() => {
      try {
        const run = claims?.readClaimRun();
        if (!run || !claims || run.conversationId !== conversationId) return;
        const native = parseNativeClaimRun(run);
        const scope = Object.freeze({ ...native, issuer, subject, ...grant });
        const assertClaimCurrent = () => {
          assertCurrent();
          run.assertCurrent();
          const current = claims.readClaimRun();
          if (!current) throw new Error('Workroom claim run is unavailable');
          const currentNative = parseNativeClaimRun(current);
          if (Object.keys(native).some(key => currentNative[key as keyof NativeClaimScope] !== native[key as keyof NativeClaimScope])) {
            throw new Error('Workroom claim run changed');
          }
          current.assertCurrent();
        };
        assertClaimCurrent();
        return { scope, assertClaimCurrent, claims };
      } catch { return; }
    })();
    async function canClaim() {
      if (!claimView) return false;
      try {
        const { scope, assertClaimCurrent, claims } = claimView;
        assertClaimCurrent();
        const allowed = await claims.canClaim(scope, assertClaimCurrent);
        assertClaimCurrent();
        return allowed === true;
      } catch { return false; }
    }
    const advertiseClaim = await canClaim();
    const port: WorkroomMcpPort = {
      list: (_, { limit }) => send({ op: 'list', ...grant, limit }),
      get: (_, { taskId }) => send({ op: 'get', ...grant, taskId }),
      async claim(binding, input) {
        if (!advertiseClaim || !claimView || binding.discordConversationId !== conversationId
          || binding.projectId !== grant.projectId || binding.issuer !== issuer || binding.subject !== subject
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.expectedRevision)) return null;
        const { scope, assertClaimCurrent, claims } = claimView;
        assertClaimCurrent();
        const item = await claims.claim(scope, input, assertClaimCurrent);
        assertClaimCurrent();
        return item;
      },
      async update() { return null; }, async assign() { return null; },
    };
    assertCurrent();
    return createDiscordWorkroomMcp(
      () => admission,
      async requestedConversation => {
        if (requestedConversation !== conversationId || await identity() !== subject) return null;
        const operations: WorkroomMcpOperation[] = ['list', 'get'];
        if (advertiseClaim) operations.push('claim');
        return { conversationId, issuer, subject, projectId: grant.projectId,
          persistedDiscordBinding: true, operations };
      },
      port,
      async operation => operation !== 'claim' || (advertiseClaim && await canClaim()),
    );
  } catch { return; }
}
