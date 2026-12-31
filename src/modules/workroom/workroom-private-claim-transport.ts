import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { z } from 'zod/v4';
import { assertPrivateDirectory, boundedChannel, checkDeadline, ownPrivateSocketPath } from './workroom-private-host-channel';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const discordId = z.string().regex(/^\d{17,20}$/);
const scopeSchema = z.strictObject({
  guildId: discordId, parentId: discordId, conversationId: discordId, senderId: discordId,
  accountId: id, runId: z.string().uuid(), capability: z.literal('neon-workroom'),
  issuer: z.string().min(1).max(256).regex(/^\S+$/), subject: id, projectId: id, grantId: id,
});
const inputSchema = z.strictObject({ taskId: id, expectedRevision: z.string().uuid() });
const itemSchema = z.object({
  projectId: id, id, title: z.string().min(1).max(500),
  state: z.enum(['pending', 'in_progress', 'blocked', 'completed']), assigneeId: id.nullable(), revision: id,
});
const probe = z.strictObject({ kind: z.literal('probe'), scope: scopeSchema });
const claim = z.strictObject({ kind: z.literal('claim'), scope: scopeSchema, input: inputSchema });
const request = z.discriminatedUnion('kind', [probe, claim]);
const challenge = z.strictObject({ kind: z.literal('check'), nonce: z.string().uuid() });
const response = z.strictObject({ kind: z.literal('checked'), nonce: z.string().uuid() });
const probeResult = z.strictObject({ kind: z.literal('ready'), allowed: z.boolean() });
const claimResult = z.strictObject({ kind: z.literal('result'), item: itemSchema.strict().nullable() });
export type WorkroomPrivateClaimScope = Readonly<z.output<typeof scopeSchema>>;
type Input = Readonly<z.output<typeof inputSchema>>;
type Item = z.output<typeof itemSchema>;
type Assert = () => void;
export type WorkroomDispatchCheck = () => Promise<Assert>;
type Scope = WorkroomPrivateClaimScope;

const maxConnections = 16;
const dispatchCheckMs = 750;

// The ops layer supplies a dedicated local socket relayed by an authenticated
// forced-command transport. This connects to no URL, lookup socket or public API.
export function createWorkroomPrivateClaimClient(socketPath: string, deadlineMs = 10_000) {
  checkDeadline(deadlineMs);
  async function exchange(frame: z.output<typeof request>, assertCurrent: Assert): Promise<boolean | Item | null> {
    let socket: Socket | undefined;
    try {
      assertCurrent();
      await assertPrivateDirectory(socketPath);
      const endpoint = await lstat(socketPath);
      if (!endpoint.isSocket() || endpoint.uid !== process.getuid?.() || (endpoint.mode & 0o777) !== 0o600) return null;
      assertCurrent();
      socket = createConnection(socketPath);
      const channel = boundedChannel(socket, deadlineMs);
      // Own this error even if connection failure occurs before the first read.
      socket.on('error', () => {});
      await channel.write(frame);
      if (frame.kind === 'probe') {
        const ready = await channel.read(probeResult);
        channel.assertNoPendingFrame();
        assertCurrent();
        return ready.allowed;
      }
      const first = await channel.read(z.discriminatedUnion('kind', [challenge, claimResult]));
      if (first.kind === 'result') {
        channel.assertNoPendingFrame();
        return null; // No success may arrive without a currentness challenge.
      }
      channel.assertNoPendingFrame();
      assertCurrent();
      await channel.write({ kind: 'checked', nonce: first.nonce });
      const result = await channel.read(claimResult);
      channel.assertNoPendingFrame();
      assertCurrent();
      return result.item?.id === frame.input.taskId && result.item.projectId === frame.scope.projectId ? result.item : null;
    } catch {
      return null;
    } finally {
      socket?.destroy();
    }
  }
  return {
    async canClaim(scope: Scope, assertCurrent: Assert): Promise<boolean> {
      const parsed = probe.safeParse({ kind: 'probe', scope });
      return parsed.success && await exchange(parsed.data, assertCurrent) === true;
    },
    async claim(scope: Scope, input: Input, assertCurrent: Assert): Promise<Item | null> {
      const parsed = claim.safeParse({ kind: 'claim', scope, input });
      if (!parsed.success) return null;
      const result = await exchange(parsed.data, assertCurrent);
      return typeof result === 'boolean' ? null : result;
    },
  };
}

// Authoritative claim handler must call checkAtDispatch from inside the
// journal-fenced authorization path, after the final Service scope queries.
// Use the returned synchronous fence just before acquisition. It is not a
// standalone remote proof and must never be retained or reused on another call.
export async function startWorkroomPrivateClaimListener(options: {
  socketPath: string;
  deadlineMs?: number;
  canClaim: (scope: Scope, assertConnected: Assert) => Promise<boolean>;
  claim: (scope: Scope, input: Input, checkAtDispatch: WorkroomDispatchCheck, assertConnected: Assert) => Promise<Item | null>;
}) {
  const { socketPath } = options;
  const deadlineMs = options.deadlineMs ?? 10_000;
  checkDeadline(deadlineMs);
  await assertPrivateDirectory(socketPath);
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    socket.on('error', () => {});
    if (sockets.size >= maxConnections) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const channel = boundedChannel(socket, deadlineMs);
    void (async () => {
      try {
        const message = await channel.read(request);
        channel.assertNoPendingFrame();
        const scope = Object.freeze(message.scope);
        if (message.kind === 'probe') {
          const allowed = await options.canClaim(scope, channel.assertOpen);
          await channel.write({ kind: 'ready', allowed: allowed === true });
          socket.end();
          return;
        }
        let requestedCheck = false, usedFence = false;
        const checkAtDispatch = async () => {
          if (requestedCheck) throw new Error('Repeated Workroom dispatch check');
          requestedCheck = true;
          const nonce = randomUUID();
          const until = performance.now() + dispatchCheckMs;
          await channel.write({ kind: 'check', nonce });
          const check = await channel.read(response);
          channel.assertNoPendingFrame();
          if (check.nonce !== nonce || performance.now() >= until) {
            throw new Error('Expired or mismatched Workroom dispatch check');
          }
          return () => {
            channel.assertOpen();
            if (usedFence || performance.now() >= until) throw new Error('Expired Workroom dispatch fence');
            usedFence = true;
          };
        };
        const item = await options.claim(scope, Object.freeze(message.input), checkAtDispatch, channel.assertOpen);
        const safeItem = usedFence && item?.id === message.input.taskId && item.projectId === scope.projectId
          ? itemSchema.parse(item) : null;
        await channel.write({ kind: 'result', item: safeItem });
        socket.end();
      } catch {
        socket.destroy();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  let owned: Awaited<ReturnType<typeof ownPrivateSocketPath>> | undefined;
  try {
    owned = await ownPrivateSocketPath(socketPath);
    await owned.restrict();
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await owned?.remove();
    throw error;
  }
  const cleanup = owned.remove;
  return {
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await cleanup();
    },
  };
}
