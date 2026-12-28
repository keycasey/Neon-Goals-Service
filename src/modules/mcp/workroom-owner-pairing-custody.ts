import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, open, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod/v4';
import {
  deriveWorkroomPilotOwnerPin, deriveWorkroomPilotTeamPin, workroomPilotOwnerMatches,
  WORKROOM_PILOT_PIN_VERSION,
} from './workroom-pilot-comparison';
import type { createWorkroomOwnerPairingHost } from './workroom-owner-pairing-host';

type Stage = Parameters<typeof createWorkroomOwnerPairingHost>[0]['stageVerifiedOwner'];
type Scope = Parameters<Stage>[1]['scope'];
type Row = {
  transactionId: string; issuer: string; conversationId: string;
  ownerPin: string; teamPin: string | null; salt: string; validUntil: Date;
};
type ConfiguredComparison = Pick<Row,'issuer'|'conversationId'|'salt'|'ownerPin'>;
type OwnerWitness = Readonly<{ ownerRef: string; assertCurrent: () => void }>;
const uuid = z.string().uuid();
const scopeSchema = z.strictObject({
  issuer: z.string().regex(/^\S{1,256}$/),
  conversationId: z.string().regex(/^\d{17,20}$/),
});
const uid = () => process.getuid?.();
const privateFile = (st: Stats) =>
  st.isFile() && st.uid === uid() && (st.mode & 0o777) === 0o600 && st.nlink === 1 && st.size < 2048;

type CustodyFile = 'owner-comparison.json' | 'team-comparison.json';

async function assertProtectedDirectory(directory: string) {
  if (!isAbsolute(directory) || normalize(directory) !== directory || await realpath(directory) !== directory) {
    throw new Error('Workroom custody unavailable');
  }
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.uid !== uid() || (dir.mode & 0o777) !== 0o700) {
    throw new Error('Workroom custody unavailable');
  }
}

async function matchesProtectedFile(directory:string, file:CustodyFile, content:string) {
  await assertProtectedDirectory(directory);
  const previous = await open(join(directory,file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return privateFile(await previous.stat()) && await previous.readFile('utf8') === content; }
  finally { await previous.close(); }
}

function comparisonFile(row:Row, phase:'owner'|'team') {
  const { issuer, conversationId, salt, ownerPin, validUntil, teamPin } = row;
  if (phase === 'team' && !teamPin) throw new Error('Workroom custody unavailable');
  return JSON.stringify({ version:WORKROOM_PILOT_PIN_VERSION,issuer,conversationId,salt,ownerPin,
    validUntil:validUntil.toISOString(),...(phase==='team'?{teamPin}:{}) })+'\n';
}

async function protectedWrite(directory:string, file:CustodyFile, content:string) {
  await assertProtectedDirectory(directory);
  const target = join(directory, file);
  // The final name is created atomically and never overwritten. A retry of the
  // exact immutable record is safe; anything else requires operator review.
  const scratch = join(directory, '.comparison-' + randomBytes(16).toString('hex'));
  const tmp = await open(scratch, 'wx', 0o600);
  try {
    try {
      await tmp.writeFile(content, 'utf8');
      await tmp.sync();
    } finally {
      await tmp.close();
    }
    try {
      await link(scratch, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!await matchesProtectedFile(directory,file,content)) throw new Error('Workroom custody target differs');
    }
  } finally {
    await unlink(scratch);
  }
  const dirHandle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dirHandle.sync(); }
  finally { await dirHandle.close(); }
}

// Host-only, not a controller. Gate stays closed unless the operator supplied
// the same exact issuer/thread and a protected directory to the process.
export function createWorkroomOwnerPairingCustody(options: {
  db: Pick<PrismaClient, '$transaction'>;
  directory: string;
  readScope: () => Pick<Scope, 'issuer' | 'conversationId'> | undefined;
}) {
  function currentScope(expected: Pick<Scope, 'issuer' | 'conversationId'>) {
    const current = scopeSchema.safeParse(options.readScope());
    if (!current.success || current.data.issuer !== expected.issuer
      || current.data.conversationId !== expected.conversationId) throw new Error('Workroom custody unavailable');
    return current.data;
  }
  const stageVerifiedOwner: Stage = async (tx, paired) => {
    const scope = currentScope(paired.scope);
    const salt = randomBytes(32).toString('base64url');
    const ownerPin = deriveWorkroomPilotOwnerPin({ ...scope, salt }, paired.ownerRef);
    await tx.$executeRaw`INSERT INTO "WorkroomPrivateOwnerComparison"
      ("transactionId", "issuer", "conversationId", "salt", "ownerPin", "validUntil")
      VALUES (${paired.transactionId}::uuid, ${scope.issuer}, ${scope.conversationId}, ${salt}, ${ownerPin},
        clock_timestamp() + INTERVAL '1 day')`;
  };
  const read = async (tx: Pick<PrismaClient, '$queryRaw'>, transactionId: string, locked: boolean) => {
    if (!uuid.safeParse(transactionId).success) throw new Error('Workroom custody unavailable');
    const row = locked
      ? (await tx.$queryRaw<Row[]>`SELECT * FROM "WorkroomPrivateOwnerComparison"
          WHERE "transactionId" = ${transactionId}::uuid AND "validUntil" > clock_timestamp() FOR UPDATE`)[0]
      : (await tx.$queryRaw<Row[]>`SELECT * FROM "WorkroomPrivateOwnerComparison"
          WHERE "transactionId" = ${transactionId}::uuid AND "validUntil" > clock_timestamp()`)[0];
    if (!row) throw new Error('Workroom custody unavailable');
    currentScope(row);
    return row;
  };
  return {
    stageVerifiedOwner,
    // Re-enter protected custody after the pairing process has stopped.
    // The operator-installed comparison locates one unexpired durable pairing;
    // no transaction ID or pin is accepted from the owner's browser.
    async resolveConfiguredOwner(comparison: ConfiguredComparison, owner: OwnerWitness) {
      try {
        return await options.db.$transaction(async tx => {
          owner.assertCurrent();
          currentScope(comparison);
          if (!workroomPilotOwnerMatches(comparison,owner.ownerRef)) return null;
          const rows = await tx.$queryRaw<Row[]>`SELECT * FROM "WorkroomPrivateOwnerComparison"
            WHERE "issuer" = ${comparison.issuer} AND "conversationId" = ${comparison.conversationId}
            AND "salt" = ${comparison.salt} AND "ownerPin" = ${comparison.ownerPin}
            AND "validUntil" > clock_timestamp() LIMIT 2`;
          owner.assertCurrent();
          currentScope(comparison);
          return rows.length === 1 ? { transactionId:rows[0].transactionId } : null;
        });
      } catch { return null; }
    },
    async verifyPreparedTeam(transactionId:string, owner:OwnerWitness, teamId:string) {
      try {
        return await options.db.$transaction(async tx => {
          owner.assertCurrent();
          const row = await read(tx,transactionId,false);
          const teams = await tx.goalMcpTeam.findMany({
            where:{ownerId:owner.ownerRef},take:2,select:{id:true},
          });
          owner.assertCurrent();
          currentScope(row);
          if (teams.length!==1 || teams[0].id!==teamId || !row.teamPin
            || deriveWorkroomPilotTeamPin(row,owner.ownerRef,teamId)!==row.teamPin) return false;
          const published=await matchesProtectedFile(options.directory,'team-comparison.json',comparisonFile(row,'team'));
          owner.assertCurrent();
          currentScope(row);
          return published && row.validUntil.getTime()>Date.now();
        });
      } catch { return false; }
    },
    async stageSoleTeam(transactionId: string, owner: OwnerWitness) {
      try {
        return await options.db.$transaction(async tx => {
          owner.assertCurrent();
          const row = await read(tx, transactionId, true);
          if (!workroomPilotOwnerMatches(row, owner.ownerRef)
            || !await tx.user.findFirst({ where: { id: owner.ownerRef, isDemo: false }, select: { id: true } })) {
            throw new Error('Workroom custody unavailable');
          }
          const teams = await tx.goalMcpTeam.findMany({ where: { ownerId: owner.ownerRef }, take: 2, select: { id: true } });
          owner.assertCurrent();
          currentScope(row);
          if (teams.length !== 1) throw new Error('Workroom custody unavailable');
          const teamPin = deriveWorkroomPilotTeamPin(row, owner.ownerRef, teams[0].id);
          if (row.teamPin && row.teamPin !== teamPin) throw new Error('Workroom custody unavailable');
          const updated = await tx.$executeRaw`UPDATE "WorkroomPrivateOwnerComparison" SET "teamPin" = ${teamPin}
            WHERE "transactionId" = ${transactionId}::uuid AND "validUntil" > clock_timestamp()`;
          owner.assertCurrent();
          if (updated !== 1) throw new Error('Workroom custody unavailable');
          return { staged: true };
        });
      } catch { return null; }
    },
    async publishPreparedFile(transactionId: string, phase: 'owner' | 'team') {
      if (phase !== 'owner' && phase !== 'team') throw new Error('Workroom custody unavailable');
      const row = await options.db.$transaction(tx => read(tx, transactionId, false));
      await protectedWrite(options.directory,phase==='owner'?'owner-comparison.json':'team-comparison.json',
        comparisonFile(row,phase));
      return { prepared: true };
    },
  };
}
