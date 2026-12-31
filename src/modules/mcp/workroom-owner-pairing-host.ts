import { randomBytes, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod/v4';

const snowflake = z.string().regex(/^\d{17,20}$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const binding = z.string().regex(/^[a-f0-9]{64}$/);
const windowId = z.string().uuid();
export const workroomPairingScopeSchema = z.strictObject({
  issuer: z.string().min(1).max(256).regex(/^\S+$/),
  guildId: snowflake, parentId: snowflake, conversationId: snowflake,
  senderId: snowflake, applicationId: snowflake, accountId: id,
});
type Scope = Readonly<z.output<typeof workroomPairingScopeSchema>>;
export type BrowserProof = Readonly<{ tabKey?: string; confirmation?: string; ownerRef: string; sessionBinding: string; assertCurrent: () => void }>;
// Internal verifier output only. Never deserialize this from a request or relay.
export type SettingsWitness = Readonly<{
  ownerRef: string; sessionBinding: string; discordUserId: string; applicationId: string;
  transactionId: string; deadlineMs: number; verifiedAtMs: number; validUntilMs: number;
}>;
type DiscordProof = Readonly<{
  scope: Scope; interactionId: string; originMessageId: string; originPrivate: boolean; assertCurrent: () => void;
}>;
type Row = {
  id: string; scope: Scope; expiresAt: Date; ownerRef: string | null; browserBinding: string | null;
  phrase: string | null; viewId: string | null; discordReceipt: string | null; confirmedAt: Date | null;
  launchMessageId: string | null; prepareInteractionId: string | null; privateMessageId: string | null;
};
type Tx = Pick<PrismaClient, '$queryRaw' | '$executeRaw' | 'user'>;
const scopeKeys = Object.keys(workroomPairingScopeSchema.shape) as Array<keyof Scope>;
const sameScope = (a: Scope, b: Scope) => scopeKeys.every(k => a[k] === b[k]);

// Only trusted application code may construct witness callbacks. Scope comes
// from host configuration, session binding from authenticated server state, and
// Discord actor/application/prompt from verified native interaction evidence.
// No JWT, OAuth token, owner/team comparison pin or phrase is a request proof.
export function createWorkroomOwnerPairingHost(options: {
  db: Pick<PrismaClient, '$transaction'>;
  readPolicy: () => Scope | undefined;
  // This recheck is for a privately delivered, transaction-bound Discord
  // receipt, not a service that considers receipt existence as approval.
  verifyDiscordReceipt: (context: Readonly<{
    transactionId: string; viewId: string; interactionId: string; privateMessageId: string; scope: Scope; confirmedAt: Date;
  }>) => Promise<boolean>;
  // Applied to both DM and Settings flows, independently of provider availability.
  isExpectedOwner?: (proof: BrowserProof) => boolean;
  // Optional trusted, local, one-use verifier. It must independently establish
  // the expected Neon owner and a fresh Discord identity before this call.
  // No network I/O while holding the pairing row lock.
  settings?: {
    readonly expectedDiscordOwnerId: string;
    isExpectedOwner: (proof: BrowserProof) => boolean;
    consume: (transactionId: string, proof: BrowserProof) => SettingsWitness | undefined;
  };
  // Produce a host-private outbox record in the same database transaction.
  // This must not publish a pin, create a grant/team/worker or perform outbound I/O.
  stageVerifiedOwner: (tx: Tx, binding: Readonly<{ transactionId: string; ownerRef: string; scope: Scope }>) => Promise<void>;
}) {
  const policy = () => {
    const current = workroomPairingScopeSchema.safeParse(options.readPolicy());
    if (!current.success) throw new Error('Pairing unavailable');
    return Object.freeze(current.data);
  };
  const assertPolicyCurrent = (scope: Scope) => {
    if (!sameScope(policy(), scope)) throw new Error('Pairing unavailable');
  };
  const active = async (tx: Tx, expected?: string) => {
    if (expected !== undefined && !windowId.safeParse(expected).success) throw new Error('Pairing unavailable');
    const [row] = await tx.$queryRaw<Row[]>`
      SELECT * FROM "WorkroomPrivateOwnerPairing"
      WHERE "endedAt" IS NULL AND "expiresAt" > clock_timestamp()
      FOR UPDATE
    `;
    if (!row || (expected && expected !== row.id)) throw new Error('Pairing unavailable');
    assertPolicyCurrent(row.scope);
    return row;
  };
  const assertTime = async (tx: Tx, row: Row) => {
    const [value] = await tx.$queryRaw<{ live: boolean }[]>`SELECT ${row.expiresAt}::timestamptz > clock_timestamp() AS live`;
    if (!value?.live) throw new Error('Pairing unavailable');
  };
  const safe = async <T>(work: (tx: Tx) => Promise<T>) => {
    try { return await options.db.$transaction(work); }
    catch { return null; }
  };
  async function assertBrowser(tx: Tx, proof: BrowserProof, row?: Row) {
    proof.assertCurrent();
    if ((options.isExpectedOwner && options.isExpectedOwner(proof) !== true)
      || (options.settings && options.settings.isExpectedOwner(proof) !== true)
      || !id.safeParse(proof.ownerRef).success || !binding.safeParse(proof.sessionBinding).success
      || (row && (row.ownerRef !== proof.ownerRef || row.browserBinding !== proof.sessionBinding))
      || !await tx.user.findFirst({ where: { id: proof.ownerRef, isDemo: false }, select: { id: true } })) {
      throw new Error('Pairing unavailable');
    }
    proof.assertCurrent();
  }
  function assertDiscord(proof: DiscordProof, scope: Scope) {
    proof.assertCurrent();
    if (!snowflake.safeParse(proof.interactionId).success || !snowflake.safeParse(proof.originMessageId).success || !sameScope(proof.scope, scope)) {
      throw new Error('Pairing unavailable');
    }
  }
  async function stageAndEnd(tx: Tx, row: Row, proof: BrowserProof, recheck: () => void) {
    await assertTime(tx, row);
    assertPolicyCurrent(row.scope);
    proof.assertCurrent();
    recheck();
    await options.stageVerifiedOwner(tx, { transactionId: row.id, ownerRef: proof.ownerRef, scope: row.scope });
    await assertTime(tx, row);
    assertPolicyCurrent(row.scope);
    proof.assertCurrent();
    recheck();
    const ended = await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
      SET "endedAt" = clock_timestamp(), "phrase" = NULL, "browserBinding" = NULL, "ownerRef" = NULL
      WHERE "id" = ${row.id}::uuid AND "endedAt" IS NULL AND "expiresAt" > clock_timestamp()`;
    if (ended !== 1) throw new Error('Pairing unavailable');
    return { paired: true };
  }
  const display = (row: Row) => ({
    transactionId: row.id, phrase: row.phrase, scopeLabel: 'Private Workroom pilot', expiresAt: row.expiresAt,
  });

  const insertWindow = async (tx: Tx, scope: Scope, ttlSeconds: number) => {
    await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
      SET "endedAt" = clock_timestamp(), "phrase" = NULL, "browserBinding" = NULL, "ownerRef" = NULL
      WHERE "endedAt" IS NULL AND "expiresAt" <= clock_timestamp()`;
    const id = randomUUID();
    const [row] = await tx.$queryRaw<{ expiresAt: Date }[]>`INSERT INTO "WorkroomPrivateOwnerPairing"
      ("id", "scope", "expiresAt")
      VALUES (${id}::uuid, ${JSON.stringify(scope)}::jsonb, clock_timestamp() + make_interval(secs => ${ttlSeconds}::int))
      RETURNING "expiresAt"`;
    if (!row) throw new Error('Pairing unavailable');
    return { transactionId: id, scope, expiresAt: row.expiresAt.getTime() };
  };
  return {
    open(ttlSeconds: number) {
      return safe(async tx => {
        const scope = policy();
        if (!Number.isInteger(ttlSeconds) || ttlSeconds < 30 || ttlSeconds > 600) throw new Error('Pairing unavailable');
        const { transactionId } = await insertWindow(tx, scope, ttlSeconds);
        return { transactionId };
      });
    },
    // Protected request stream only. No model-controlled TTL, general operator
    // command, or bootstrap/grant access. Keep the original deadline even if
    // an operator disposes a prior request before it expires.
    openRequestedWindow(rawScope: Scope, assertCurrent: () => void) {
      return safe(async tx => {
        if (!options.isExpectedOwner) throw new Error('Pairing unavailable');
        const scope = workroomPairingScopeSchema.parse(rawScope);
        assertPolicyCurrent(scope);
        assertCurrent();
        const [prior] = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "WorkroomPrivateOwnerPairing"
          WHERE "scope" = ${JSON.stringify(scope)}::jsonb AND "expiresAt" > clock_timestamp()
          LIMIT 1 FOR UPDATE`;
        if (prior) throw new Error('Pairing unavailable');
        const window = await insertWindow(tx, scope, 120);
        assertCurrent();
        assertPolicyCurrent(scope);
        return window;
      });
    },
    readRequestedLaunchBind(transactionId: string, messageId: string, assertCurrent: () => void) {
      return safe(async tx => {
        assertCurrent();
        const row = await active(tx, transactionId);
        if (row.launchMessageId !== messageId || !snowflake.safeParse(messageId).success) {
          throw new Error('Pairing unavailable');
        }
        assertCurrent();
        return { transactionId, messageId, scope: row.scope, expiresAt: row.expiresAt.getTime() };
      });
    },
    // Operator-only readback after uncertain launch/receipt delivery.
    status() {
      return safe(async tx => {
        const row = await active(tx);
        return { transactionId:row.id, launchBound:row.launchMessageId !== null };
      });
    },
    settingsDeadline(transactionId: string, proof: BrowserProof) {
      return safe(async tx => {
        const row = await active(tx, transactionId);
        await assertBrowser(tx, proof, row);
        await assertTime(tx, row);
        return row.expiresAt.getTime();
      });
    },
    // A reserved view equal to the transaction ID identifies an unclaimed
    // browser start. It is never accepted as a DM view. Legacy views require
    // a launch message and prepare interaction, neither of which we synthesize.
    startOwner(proof: BrowserProof) {
      return safe(async tx => {
        const scope = policy();
        if (!options.isExpectedOwner) throw new Error('Pairing unavailable');
        await assertBrowser(tx, proof);
        const [prior] = await tx.$queryRaw<{id:string}[]>`
          SELECT id FROM "WorkroomPrivateOwnerPairing"
          WHERE "scope" = ${JSON.stringify(scope)}::jsonb AND "expiresAt" > clock_timestamp()
          LIMIT 1 FOR UPDATE`;
        if (prior) throw new Error('Pairing unavailable');
        const {transactionId} = await insertWindow(tx, scope, 120);
        const phrase = randomBytes(8).toString('hex').match(/.{4}/g)!.join('-');
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
          SET "ownerRef"=${proof.ownerRef}, "browserBinding"=${proof.sessionBinding},
              "phrase"=${phrase}, "viewId"=id WHERE id=${transactionId}::uuid`;
        const row = await active(tx, transactionId);
        proof.assertCurrent();
        return display(row);
      });
    },
    claimOwner(scope: Scope, current: () => void) {
      return safe(async tx => {
        current();
        assertPolicyCurrent(scope);
        const [row] = await tx.$queryRaw<Row[]>`SELECT * FROM "WorkroomPrivateOwnerPairing"
          WHERE "endedAt" IS NULL AND "expiresAt" > clock_timestamp() AND "viewId"=id
          AND "launchMessageId" IS NULL AND "prepareInteractionId" IS NULL AND "privateMessageId" IS NULL
          FOR UPDATE`;
        current();
        assertPolicyCurrent(scope);
        if (!row) return {pending:false} as const;
        if (!row.ownerRef || !row.browserBinding || !row.phrase || !options.isExpectedOwner
          || !sameScope(scope,row.scope) || !options.isExpectedOwner({ownerRef:row.ownerRef,
            sessionBinding:row.browserBinding,assertCurrent:current})) throw new Error('Pairing unavailable');
        const viewId = randomUUID();
        if (viewId === row.id) throw new Error('Pairing unavailable');
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing" SET "viewId"=${viewId}::uuid WHERE id=${row.id}::uuid`;
        await assertTime(tx,row);
        current();
        assertPolicyCurrent(scope);
        return {pending:true, transactionId:row.id, viewId, phrase:row.phrase, expiresAt:row.expiresAt.getTime()} as const;
      });
    },
    bindOwnerPrompt(transactionId:string, viewId:string, messageId:string, current:()=>void) {
      return safe(async tx => {
        current();
        const row = await active(tx,transactionId);
        if (!row.ownerRef || !row.phrase || row.viewId !== viewId || viewId === transactionId ||
          row.launchMessageId || row.prepareInteractionId || row.privateMessageId ||
          !snowflake.safeParse(messageId).success) throw new Error('Pairing unavailable');
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing" SET "privateMessageId"=${messageId}
          WHERE id=${transactionId}::uuid`;
        await assertTime(tx,row);
        assertPolicyCurrent(row.scope);
        current();
        return {ok:true};
      });
    },
    beginBrowser(proof: BrowserProof) {
      return safe(async tx => {
        const row = await active(tx);
        await assertBrowser(tx, proof, row.ownerRef === null ? undefined : row);
        await assertTime(tx, row);
        assertPolicyCurrent(row.scope);
        proof.assertCurrent();
        if (row.ownerRef !== null) return display(row);
        const phrase = randomBytes(8).toString('hex').match(/.{4}/g)!.join('-');
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
          SET "ownerRef" = ${proof.ownerRef}, "browserBinding" = ${proof.sessionBinding}, "phrase" = ${phrase}
          WHERE "id" = ${row.id}::uuid`;
        return display({ ...row, phrase });
      });
    },
    // The launch control is posted by the host, never by a pairing participant.
    bindLaunchControl(transactionId: string, launchMessageId: string, assertCurrent?: () => void) {
      return safe(async tx => {
        assertCurrent?.();
        const row = await active(tx, transactionId);
        if (!snowflake.safeParse(launchMessageId).success || row.launchMessageId || row.viewId) throw new Error('Pairing unavailable');
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing" SET "launchMessageId" = ${launchMessageId}
          WHERE "id" = ${row.id}::uuid`;
        if (assertCurrent) {
          await assertTime(tx, row);
          assertPolicyCurrent(row.scope);
          assertCurrent();
        }
        return { bound: true };
      });
    },
    prepareDiscord(transactionId: string, proof: DiscordProof) {
      return safe(async tx => {
        const row = await active(tx, transactionId);
        assertDiscord(proof, row.scope);
        if (!row.phrase || row.viewId || proof.originPrivate || row.launchMessageId !== proof.originMessageId) throw new Error('Pairing unavailable');
        const viewId = randomUUID();
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing" SET "viewId" = ${viewId}::uuid, "prepareInteractionId" = ${proof.interactionId} WHERE "id" = ${row.id}::uuid`;
        await assertTime(tx, row);
        assertPolicyCurrent(row.scope);
        proof.assertCurrent();
        return { ...display(row), scope: row.scope, viewId };
      });
    },
    recordDiscordPrompt(transactionId: string, viewId: string, privateMessageId: string, proof: DiscordProof) {
      return safe(async tx => {
        const row = await active(tx, transactionId);
        assertDiscord(proof, row.scope);
        if (row.viewId !== viewId || row.prepareInteractionId !== proof.interactionId || row.privateMessageId
          || row.launchMessageId !== proof.originMessageId || proof.originPrivate
          || !snowflake.safeParse(privateMessageId).success || privateMessageId === row.launchMessageId) {
          throw new Error('Pairing unavailable');
        }
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing" SET "privateMessageId" = ${privateMessageId}
          WHERE "id" = ${row.id}::uuid`;
        await assertTime(tx, row);
        assertPolicyCurrent(row.scope);
        proof.assertCurrent();
        return { recorded: true };
      });
    },
    acknowledgeDiscord(transactionId: string | undefined, viewId: string, proof: DiscordProof) {
      return safe(async tx => {
        const row = await active(tx, transactionId);
        assertDiscord(proof, row.scope);
        if (!row.viewId || row.viewId !== viewId || row.confirmedAt || !row.privateMessageId || !proof.originPrivate
          || row.privateMessageId !== proof.originMessageId || proof.interactionId === row.prepareInteractionId) throw new Error('Pairing unavailable');
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
          SET "discordReceipt" = ${proof.interactionId}, "confirmedAt" = clock_timestamp()
          WHERE "id" = ${row.id}::uuid`;
        await assertTime(tx, row);
        assertPolicyCurrent(row.scope);
        proof.assertCurrent();
        return { confirmed: true };
      });
    },
    browserConfirmation(transactionId: string, proof: BrowserProof) {
      return safe(async tx => {
        if (!windowId.safeParse(transactionId).success) throw new Error('Pairing unavailable');
        const [row] = await tx.$queryRaw<Row[]>`
          SELECT * FROM "WorkroomPrivateOwnerPairing"
          WHERE "id" = ${transactionId}::uuid AND "endedAt" IS NULL AND "expiresAt" > clock_timestamp()`;
        if (!row || !row.ownerRef || !row.phrase) throw new Error('Pairing unavailable');
        await assertBrowser(tx, proof, row);
        assertPolicyCurrent(row.scope);
        const confirmed = !!(row.viewId && row.privateMessageId && row.discordReceipt && row.confirmedAt
          && await options.verifyDiscordReceipt({
            transactionId: row.id, viewId: row.viewId, scope: row.scope, privateMessageId: row.privateMessageId,
            interactionId: row.discordReceipt, confirmedAt: row.confirmedAt,
          }));
        await assertTime(tx, row);
        assertPolicyCurrent(row.scope);
        proof.assertCurrent();
        return { confirmed };
      });
    },
    completeBrowser(transactionId: string, proof: BrowserProof) {
      return safe(async tx => {
        const row = await active(tx, transactionId);
        await assertBrowser(tx, proof, row);
        if (!row.ownerRef || !row.viewId || !row.privateMessageId || !row.discordReceipt || !row.confirmedAt
          || !await options.verifyDiscordReceipt({
            transactionId: row.id, viewId: row.viewId, scope: row.scope, privateMessageId: row.privateMessageId,
            interactionId: row.discordReceipt, confirmedAt: row.confirmedAt,
          })) throw new Error('Pairing unavailable');
        await assertBrowser(tx, proof, row);
        return stageAndEnd(tx, row, proof, () => {});
      });
    },
    // No view, launch message or fabricated Discord receipt. The trusted
    // verifier names the original request; this method cannot discover one.
    completeSettings(transactionId: string, proof: BrowserProof) {
      return safe(async tx => {
        if (!options.settings || !windowId.safeParse(transactionId).success)
          throw new Error('Pairing unavailable');
        const row = await active(tx, transactionId);
        await assertBrowser(tx, proof, row.ownerRef === null ? undefined : row);
        const witness = options.settings.consume(transactionId, proof);
        if (!witness || witness.transactionId !== row.id || witness.ownerRef !== proof.ownerRef
          || witness.sessionBinding !== proof.sessionBinding || !snowflake.safeParse(options.settings.expectedDiscordOwnerId).success
          || witness.discordUserId !== options.settings.expectedDiscordOwnerId
          || witness.applicationId !== row.scope.applicationId || witness.deadlineMs !== row.expiresAt.getTime()
          || !Number.isSafeInteger(witness.verifiedAtMs) || !Number.isSafeInteger(witness.validUntilMs)
          || witness.validUntilMs > witness.deadlineMs || witness.validUntilMs - witness.verifiedAtMs > 60_000)
          throw new Error('Pairing unavailable');
        return stageAndEnd(tx, row, proof, () => {
          const now = Date.now();
          if (now < witness.verifiedAtMs || now >= witness.validUntilMs) throw new Error('Pairing unavailable');
        });
      });
    },
    // Operator custody only. Exact ID required; works on a disabled or expired
    // window, but does not reopen any finished or different transaction.
    disposeExact(transactionId: string) {
      return safe(async tx => {
        if (!windowId.safeParse(transactionId).success) throw new Error('Pairing unavailable');
        const changed = await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
          SET "endedAt" = clock_timestamp(), "phrase" = NULL, "browserBinding" = NULL, "ownerRef" = NULL
          WHERE "id" = ${transactionId}::uuid AND "endedAt" IS NULL`;
        return { disposed: changed === 1 };
      });
    },
    // Call from the private host's lifecycle, not a browser/API request.
    clearExpired() {
      return safe(async tx => {
        const count = await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
          SET "endedAt" = clock_timestamp(), "phrase" = NULL, "browserBinding" = NULL, "ownerRef" = NULL
          WHERE "endedAt" IS NULL AND "expiresAt" <= clock_timestamp()`;
        return { expired: count };
      });
    },
    cancel(transactionId: string) {
      return safe(async tx => {
        const row = await active(tx, transactionId);
        await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerPairing"
          SET "endedAt" = clock_timestamp(), "phrase" = NULL, "browserBinding" = NULL, "ownerRef" = NULL
          WHERE "id" = ${row.id}::uuid`;
        return { cancelled: true };
      });
    },
  };
}
