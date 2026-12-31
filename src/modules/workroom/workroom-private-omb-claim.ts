import { createHmac, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { z } from 'zod/v4';
import { assertPrivateDirectory, boundedChannel, checkDeadline, ownPrivateSocketPath } from './workroom-private-host-channel';
import type { startWorkroomPrivateClaimServiceHost } from './workroom-private-claim-service-host';

type ServiceBridge = Parameters<typeof startWorkroomPrivateClaimServiceHost>[0]['bridge'];
type ServicePin = Parameters<ServiceBridge['claim']>[0];
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,256}$/);
const snowflake = z.string().regex(/^\d{17,20}$/);
const ref = z.string().regex(/^[a-f0-9]{64}$/);
const opaqueBinding = z.strictObject({ owner: ref, team: ref, member: ref });
const brokerPin = z.strictObject({
  instance: id, boardId: id, threadId: id, actorId: id, publisherId: id, assigneeId: id,
  guildId: snowflake, parentId: snowflake, conversationId: snowflake, accountId: id, senderId: snowflake,
  runId: z.string().uuid(), projectId: id, grantId: id, claimVersion: z.string().uuid(),
  deliveryRef: id, taskId: id, expectedRevision: z.string().uuid(), issuer: z.string().min(1).max(256).regex(/^\S+$/),
  subject: id, accountBinding: opaqueBinding, memberVersion: z.number().int().nonnegative().safe(),
});
export type WorkroomBrokerPin = Readonly<z.output<typeof brokerPin>>;
const begin = z.strictObject({ kind: z.literal('reserve-claim'), pin: brokerPin });
const check = z.strictObject({ kind: z.literal('recheck-service'), challenge: z.string().uuid() });
const confirmation = z.strictObject({ kind: z.literal('service-current'), challenge: z.string().uuid() });
const result = z.strictObject({
  kind: z.literal('claim-status'),
  state: z.enum(['new', 'recorded', 'denied', 'reserved', 'unknown']),
});
type DispatchCheck = () => Promise<() => void>;
const maxChallenges = 1;
const acknowledgementMs = 750;
const maxConnections = 16;

function toBrokerPin(pin: ServicePin, key: Buffer) {
  const { ownerId, teamId, memberId, ...rest } = pin;
  const seal = (kind: string, ...values: string[]) =>
    createHmac('sha256', key).update(JSON.stringify([
      'neon-private-workroom-omb-v1', kind, pin.issuer, pin.conversationId, ...values,
    ])).digest('hex');
  return brokerPin.parse({
    ...rest,
    accountBinding: {
      owner: seal('owner', ownerId),
      team: seal('team', ownerId, teamId),
      member: seal('member', ownerId, teamId, memberId),
    },
  });
}

export function createWorkroomPrivateOmbClient(options: {
  socketPath: string;
  // Service-owned, distinct from lookup/read/signing material and never sent.
  comparisonKey: Buffer;
  deadlineMs?: number;
}): ServiceBridge {
  const { socketPath } = options;
  const deadlineMs = options.deadlineMs ?? 8000;
  checkDeadline(deadlineMs);
  if (!Buffer.isBuffer(options.comparisonKey) || options.comparisonKey.length !== 32) {
    throw new Error('Invalid OMB comparison key');
  }
  const key = Buffer.from(options.comparisonKey);
  const unknown = { state: 'unknown' } as const;
  return {
    async claim(pin, assertTargetCurrent, dispatch) {
      let socket: Socket | undefined;
      try {
        const broker = toBrokerPin(pin, key);
        await assertPrivateDirectory(socketPath);
        const endpoint = await lstat(socketPath);
        if (!endpoint.isSocket() || endpoint.uid !== process.getuid?.() || (endpoint.mode & 0o777) !== 0o600) {
          return { state: 'denied' };
        }
        await assertTargetCurrent();
        socket = createConnection(socketPath);
        socket.on('error', () => {});
        const channel = boundedChannel(socket, deadlineMs);
        await channel.write({ kind: 'reserve-claim', pin: broker });
        const first = await channel.read(z.discriminatedUnion('kind', [check, result]));
        channel.assertNoPendingFrame();
        if (first.kind === 'claim-status') return first.state === 'new' ? unknown : { state: first.state };
        const verified = await dispatch.preflight.recheck(pin);
        if (!verified) return { state: 'denied' };
        const gatewayFence = await dispatch.checkAtDispatch();
        verified.assertRunCurrent();
        gatewayFence();
        await channel.write({ kind: 'service-current', challenge: first.challenge });
        const finish = await channel.read(result);
        channel.assertNoPendingFrame();
        return { state: finish.state };
      } catch {
        return unknown;
      } finally {
        socket?.destroy();
      }
    },
  };
}

// This listener is accessible only through its separately authenticated,
// Service-only relay. It accepts no read-signer token or Gateway connection.
export async function startWorkroomPrivateOmbListener(options: {
  socketPath: string;
  deadlineMs?: number;
  isPinned: (pin: WorkroomBrokerPin) => boolean;
  claim: (pin: WorkroomBrokerPin, dispatchCheck: DispatchCheck, assertOpen: () => void) =>
    Promise<z.output<typeof result>['state']>;
}) {
  const { socketPath } = options;
  const deadlineMs = options.deadlineMs ?? 8000;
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
        const { pin: received } = await channel.read(begin);
        channel.assertNoPendingFrame();
        const pin = Object.freeze({ ...received, accountBinding: Object.freeze(received.accountBinding) });
        if (!options.isPinned(pin) || pin.actorId !== pin.assigneeId) {
          await channel.write({ kind: 'claim-status', state: 'denied' });
          socket.end();
          return;
        }
        let challenges = 0, checked = false;
        const dispatchCheck = async () => {
          if (++challenges > maxChallenges || !options.isPinned(pin)) throw new Error('OMB scope unavailable');
          const challenge = randomUUID();
          // Database and Gateway rechecks may take longer than the final
          // dispatch window. The exchange has its own hard overall deadline.
          await channel.write({ kind: 'recheck-service', challenge });
          const response = await channel.read(confirmation);
          channel.assertNoPendingFrame();
          if (response.challenge !== challenge) throw new Error('Wrong Service acknowledgement');
          const until = performance.now() + acknowledgementMs;
          return () => {
            channel.assertOpen();
            if (checked || performance.now() >= until || !options.isPinned(pin)) throw new Error('OMB dispatch denied');
            checked = true;
          };
        };
        const state = await options.claim(pin, dispatchCheck, channel.assertOpen);
        await channel.write(result.parse({ kind: 'claim-status', state: state === 'new' && !checked ? 'unknown' : state }));
        socket.end();
      } catch {
        socket.destroy();
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.removeListener('error', reject); resolve(); });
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
      for (const sock of sockets) sock.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await cleanup();
    },
  };
}
