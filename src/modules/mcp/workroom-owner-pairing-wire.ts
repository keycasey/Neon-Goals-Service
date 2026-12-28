import { randomUUID } from 'node:crypto';
import { chmod, lstat } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { z } from 'zod/v4';
import { assertPrivateDirectory, boundedChannel, checkDeadline } from '../workroom/workroom-private-host-channel';
import { workroomPairingScopeSchema, type createWorkroomOwnerPairingHost } from './workroom-owner-pairing-host';

const snowflake = z.string().regex(/^\d{17,20}$/);
const uuid = z.string().uuid();
const phrase = z.string().regex(/^[a-f0-9]{4}(?:-[a-f0-9]{4}){3}$/);
const evidence = z.strictObject({
  scope: workroomPairingScopeSchema, interactionId: snowflake, originMessageId: snowflake, originPrivate: z.boolean(),
});
type Evidence = Readonly<z.output<typeof evidence>>;
type Pairing = ReturnType<typeof createWorkroomOwnerPairingHost>;
const prepare = z.strictObject({ action: z.literal('prepare'), transactionId: uuid, evidence });
const record = z.strictObject({ action: z.literal('record'), transactionId: uuid, viewId: uuid, promptId: snowflake, evidence });
const confirm = z.strictObject({ action: z.literal('confirm'), viewId: uuid, evidence });
const request = z.discriminatedUnion('action', [prepare, record, confirm]);
type Request = z.output<typeof request>;
const challenge = z.strictObject({ kind: z.literal('verify-current-interaction'), nonce: uuid });
const acknowledgement = z.strictObject({ kind: z.literal('current-interaction'), nonce: uuid });
const display = z.strictObject({ phrase, viewId: uuid });
const result = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('display'), view: display }),
  z.strictObject({ kind: z.literal('accepted') }),
  z.strictObject({ kind: z.literal('unavailable') }),
]);
type Result = z.output<typeof result>;
const unavailable = { kind: 'unavailable' } as const;
const checkMs = 1500;
const maxConnections = 8;

// Use only an authenticated dedicated Gateway-to-Service pairing relay.
// This socket is independent of claim/read/OAuth and the operator's control path.
export function createWorkroomOwnerPairingClient(socketPath: string, deadlineMs = 6000) {
  checkDeadline(deadlineMs);
  async function exchange(message: Request, assertCurrent: () => void): Promise<Result> {
    let socket: Socket | undefined;
    try {
      assertCurrent();
      await assertPrivateDirectory(socketPath);
      const endpoint = await lstat(socketPath);
      if (!endpoint.isSocket() || endpoint.uid !== process.getuid?.()
          || (endpoint.mode & 0o777) !== 0o600) return unavailable;
      assertCurrent();
      socket = createConnection(socketPath);
      socket.on('error', () => {});
      const channel = boundedChannel(socket, deadlineMs);
      await channel.write(message);
      const check = await channel.read(challenge);
      channel.assertNoPendingFrame();
      assertCurrent();
      await channel.write({ kind: 'current-interaction', nonce: check.nonce });
      const response = await channel.read(result);
      channel.assertNoPendingFrame();
      assertCurrent();
      return response;
    } catch {
      return unavailable;
    } finally {
      socket?.destroy();
    }
  }
  return {
    async prepare(transactionId: string, proof: Evidence, assertCurrent: () => void) {
      const parsed = prepare.safeParse({ action: 'prepare', transactionId, evidence: proof });
      if (!parsed.success) return null;
      const value = await exchange(parsed.data, assertCurrent);
      return value.kind === 'display' ? value.view : null;
    },
    async record(transactionId: string, viewId: string, promptId: string, proof: Evidence, assertCurrent: () => void) {
      const parsed = record.safeParse({ action: 'record', transactionId, viewId, promptId, evidence: proof });
      return parsed.success && (await exchange(parsed.data, assertCurrent)).kind === 'accepted';
    },
    async confirm(viewId: string, proof: Evidence, assertCurrent: () => void) {
      const parsed = confirm.safeParse({ action: 'confirm', viewId, evidence: proof });
      return parsed.success && (await exchange(parsed.data, assertCurrent)).kind === 'accepted';
    },
  };
}

export async function startWorkroomOwnerPairingReturnPath(options: {
  socketPath: string; pairing: Pairing; deadlineMs?: number;
}) {
  const deadlineMs = options.deadlineMs ?? 6000;
  checkDeadline(deadlineMs);
  await assertPrivateDirectory(options.socketPath);
  const sockets = new Set<Socket>();
  const listener = createServer(socket => {
    socket.on('error', () => {});
    if (sockets.size >= maxConnections) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const channel = boundedChannel(socket, deadlineMs);
    void (async () => {
      try {
        const message = await channel.read(request);
        channel.assertNoPendingFrame();
        const nonce = randomUUID();
        const expires = performance.now() + checkMs;
        await channel.write({ kind: 'verify-current-interaction', nonce });
        const check = await channel.read(acknowledgement);
        channel.assertNoPendingFrame();
        if (check.nonce !== nonce) throw new Error('Invalid interaction acknowledgement');
        const assertCurrent = () => {
          channel.assertOpen();
          if (performance.now() >= expires) throw new Error('Interaction expired');
        };
        assertCurrent();
        const proof = Object.freeze({ ...message.evidence, assertCurrent });
        let reply: Result = unavailable;
        if (message.action === 'prepare') {
          const view = await options.pairing.prepareDiscord(message.transactionId, proof);
          if (view?.phrase) reply = { kind: 'display', view: { phrase: view.phrase, viewId: view.viewId } };
        } else if (message.action === 'record') {
          if ((await options.pairing.recordDiscordPrompt(message.transactionId, message.viewId, message.promptId, proof))?.recorded) {
            reply = { kind: 'accepted' };
          }
        } else if ((await options.pairing.acknowledgeDiscord(undefined, message.viewId, proof))?.confirmed) {
          reply = { kind: 'accepted' };
        }
        await channel.write(result.parse(reply));
        socket.end();
      } catch {
        socket.destroy();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(options.socketPath, () => { listener.removeListener('error', reject); resolve(); });
  });
  try { await chmod(options.socketPath, 0o600); }
  catch (error) {
    await new Promise<void>(resolve => listener.close(() => resolve()));
    throw error;
  }
  return {
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    },
  };
}
