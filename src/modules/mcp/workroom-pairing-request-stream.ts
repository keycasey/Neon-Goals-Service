import type { Socket } from 'node:net';
import { z } from 'zod/v4';
import { boundedChannel } from '../workroom/workroom-private-host-channel';
import { createWorkroomOwnerPairingHost, workroomPairingScopeSchema } from './workroom-owner-pairing-host';

const locator = { transactionId: z.string().uuid(), messageId: z.string().regex(/^\d{17,20}$/) };
const open = z.strictObject({ op: z.literal('request'), scope: workroomPairingScopeSchema });
const claim = z.strictObject({ op:z.literal('claim'), scope:workroomPairingScopeSchema });
const prompt = z.strictObject({ op:z.literal('prompt'), ...locator, viewId:z.string().uuid() });
const bind = z.strictObject({ op: z.literal('bind'), ...locator });
const check = z.strictObject({ op: z.literal('check'), ...locator });

// Only an already authenticated, separately provisioned stream may enter.
// Never attach this to the interaction return relay or the operator socket.
export async function serveWorkroomPairingRequestStream(
  socket: Socket,
  host: Pick<ReturnType<typeof createWorkroomOwnerPairingHost>,
    'openRequestedWindow' | 'bindLaunchControl' | 'readRequestedLaunchBind'> & Partial<Pick<ReturnType<typeof createWorkroomOwnerPairingHost>,
    'claimOwner' | 'bindOwnerPrompt'>>,
  assertAttested: () => void,
) {
  const wire = boundedChannel(socket, 25_000);
  const assertCurrent = () => { assertAttested(); wire.assertOpen(); };
  try {
    const request = await wire.read(z.discriminatedUnion('op',[open,claim]));
    wire.assertNoPendingFrame();
    assertCurrent();
    if (request.op === 'claim') {
      if (!host.claimOwner || !host.bindOwnerPrompt) return;
      const result = await host.claimOwner(request.scope,assertCurrent);
      if (!result) return;
      assertCurrent();
      await wire.write(result);
      if (result.pending) {
        const receipt = await wire.read(prompt);
        wire.assertNoPendingFrame();
        assertCurrent();
        if (receipt.transactionId !== result.transactionId || receipt.viewId !== result.viewId) return;
        if (!(await host.bindOwnerPrompt(receipt.transactionId,receipt.viewId,receipt.messageId,assertCurrent))?.ok) return;
        assertCurrent();
        await wire.write({ok:true});
      }
      socket.end();
      return;
    }
    const intent = await host.openRequestedWindow(request.scope, assertCurrent);
    if (!intent) return;
    assertCurrent();
    await wire.write(intent);
    const receipt = await wire.read(bind);
    wire.assertNoPendingFrame();
    assertCurrent();
    if (receipt.transactionId !== intent.transactionId) return;
    if (!(await host.bindLaunchControl(receipt.transactionId, receipt.messageId, assertCurrent))?.bound) return;
    assertCurrent();
    await wire.write({ ok: true });
    const witness = await wire.read(check);
    wire.assertNoPendingFrame();
    assertCurrent();
    if (witness.transactionId !== receipt.transactionId || witness.messageId !== receipt.messageId) return;
    const result = await host.readRequestedLaunchBind(witness.transactionId, witness.messageId, assertCurrent);
    if (!result || result.expiresAt !== intent.expiresAt) return;
    assertCurrent();
    await wire.write(result);
    socket.end();
  } catch {
    socket.destroy();
  } finally {
    if (!socket.writableEnded) socket.destroy();
  }
}
