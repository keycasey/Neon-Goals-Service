// Generated from Neon Goals Service src/contracts/team.v1.ts. Do not edit.
import { z } from 'zod';

const label = z.string().trim().min(1);
const httpsUrl = z.string().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}, 'HTTPS URL without credentials required');
const worker = z.strictObject({
  id: label,
  displayName: label.refine(value => !/^discord\s+<?\d+>?$/i.test(value), 'Conversation labels are not worker names'),
  avatarUrl: httpsUrl,
});
const workers = z.array(worker).refine(rows => new Set(rows.map(row => row.id)).size === rows.length, 'Duplicate worker ID');
const unlinked = z.strictObject({ state: z.literal('unlinked') });
const unavailable = z.strictObject({ state: z.literal('unavailable') });

export const ombWorkersV1 = z.strictObject({ workers });
export const teamV1 = z.strictObject({
  discord: z.discriminatedUnion('state', [
    unlinked, unavailable, z.strictObject({ state: z.literal('connected'), displayName: label }),
  ]),
  omb: z.discriminatedUnion('state', [
    unlinked, unavailable, z.strictObject({ state: z.literal('connected'), issuer: httpsUrl, workers }),
  ]),
});
export type TeamV1 = z.infer<typeof teamV1>;

// The URL shape is not proof of provenance; the caller supplies its trusted
// asset origin from configuration, never from the response or the browser.
export function parseTeamV1(input: unknown, assetOrigin: string): TeamV1 {
  const result = teamV1.parse(input);
  if (result.omb.state === 'connected' && result.omb.workers.some(row => new URL(row.avatarUrl).origin !== assetOrigin)) {
    throw new Error('Unapproved worker avatar origin');
  }
  return result;
}

export interface TeamClient {
  readTeam(): Promise<TeamV1>;
}
