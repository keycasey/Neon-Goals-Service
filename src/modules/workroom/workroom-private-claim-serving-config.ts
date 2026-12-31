import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, normalize } from 'node:path';
import { z } from 'zod/v4';
import type { startWorkroomPrivateClaimServiceHost } from './workroom-private-claim-service-host';

type Policy = Omit<Parameters<typeof startWorkroomPrivateClaimServiceHost>[0]['policy'], 'ownerId' | 'teamId' | 'memberId'>;
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,160}$/);
const snowflake = z.string().regex(/^\d{17,20}$/);
const absolute = (value: string) => isAbsolute(value) && normalize(value) === value && !value.includes('\0');
const socket = z.string().refine(value => absolute(value) && Buffer.byteLength(value) <= 103);
const policy = z.strictObject({
  guildId: snowflake, parentId: snowflake, conversationId: snowflake, senderId: snowflake, accountId: id,
  issuer: z.string().min(1).max(256).refine(value => !/\s/.test(value)), subject: id, projectId: id,
  syntheticTaskId: id,
  route: z.strictObject({ instance: id, boardId: id, publisherId: id, assigneeId: id }),
}) satisfies z.ZodType<Policy>;
const schema = z.strictObject({
  version: z.literal(1), socketPath: socket, ombSocketPath: socket, lookupSocketPath: socket,
  comparisonKey: z.string().regex(/^[0-9a-f]{64}$/),
  policy,
}).refine(config => new Set([config.socketPath, config.ombSocketPath, config.lookupSocketPath]).size === 3
  && new Set([config.policy.guildId, config.policy.parentId, config.policy.conversationId]).size === 3);

const unavailable = () => new Error('Protected Workroom claim configuration unavailable');

// Called by a protected launcher only. Treat a missing file as off, but never
// downgrade unreadable, malformed or unsafe configuration to a usable policy.
export async function readWorkroomPrivateClaimServingConfig(path: string) {
  if (!absolute(path) || Buffer.byteLength(path) > 4096) throw unavailable();
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw unavailable();
  });
  if (!entry) return undefined;
  const parent = dirname(path);
  try {
    const directory = await lstat(parent);
    if (await realpath(parent) !== parent || !directory.isDirectory() || directory.uid !== process.getuid?.()
      || (directory.mode & 0o7777) !== 0o700) throw unavailable();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1
        || (info.mode & 0o7777) !== 0o600 || info.size > 4096) throw unavailable();
      // Bound the read even if the file changes after stat. The operator
      // publishes files by replacement, never by modifying them in place.
      const data = Buffer.alloc(4097);
      try {
        let length = 0;
        while (length < data.length) {
          const { bytesRead } = await file.read(data, length, data.length - length, null);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > 4096) throw unavailable();
        const parsed = schema.parse(JSON.parse(data.subarray(0, length).toString('utf8')));
        const { comparisonKey, policy: value, ...rest } = parsed;
        return Object.freeze({
          ...rest, comparisonKey: Buffer.from(comparisonKey, 'hex'),
          policy: Object.freeze({ ...value, route: Object.freeze(value.route) }),
        });
      } finally { data.fill(0); }
    } finally { await file.close(); }
  } catch { throw unavailable(); }
}
