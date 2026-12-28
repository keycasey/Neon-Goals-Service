import { createHmac, timingSafeEqual } from 'node:crypto';
import { readWorkroomSubmissionRef } from './workroom-issue-link';
import { eligibleSyntheticIssue, type SyntheticMaintenanceBinding } from './github-maintenance-eligibility';

export const MAX_WORKROOM_WEBHOOK_BYTES = 256 * 1024;

type Admission =
  | { disposition: 'unauthorized' | 'too-large' | 'invalid-json' | 'ignored' }
  | { disposition: 'eligible'; issue: NonNullable<ReturnType<typeof eligibleSyntheticIssue>>; submissionRef?: string };

// The transport must cap streamed bytes, reject repeated signature/event
// headers and pass the exact undecoded body. No model-accessible secret.
export function admitSyntheticGithubDelivery(
  rawBody: Uint8Array,
  headers: Readonly<{ signature256?: string; eventName?: string }>,
  secret: string,
  binding: SyntheticMaintenanceBinding,
): Admission {
  if (rawBody.byteLength > MAX_WORKROOM_WEBHOOK_BYTES) return { disposition: 'too-large' };
  if (!secret || !headers.signature256 || headers.signature256.length !== 71 || !/^sha256=[a-f0-9]{64}$/.test(headers.signature256)) {
    return { disposition: 'unauthorized' };
  }
  const actual = Buffer.from(headers.signature256.slice(7), 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  if (!timingSafeEqual(actual, expected)) return { disposition: 'unauthorized' };

  if (headers.eventName !== 'issues') return { disposition: 'ignored' };
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBody));
  } catch {
    return { disposition: 'invalid-json' };
  }

  // GitHub's body signature does not cover headers. In particular, the
  // delivery ID is deliberately not used as an authorization or claim key.
  const issue = eligibleSyntheticIssue(headers.eventName, payload, binding);
  if (!issue) return { disposition: 'ignored' };
  const submissionRef = readWorkroomSubmissionRef(payload);
  return { disposition: 'eligible', issue, ...(submissionRef ? { submissionRef } : {}) };
}

export type RawGithubRequest = Readonly<{
  rawHeaders: readonly string[];
  body: AsyncIterable<Uint8Array>;
}>;

// A caller mounting this behind HTTP must set a read deadline and close or
// drain rejected requests according to the server's transport policy.
export async function admitSyntheticGithubRequest(
  request: RawGithubRequest,
  secret: string,
  binding: SyntheticMaintenanceBinding,
): Promise<Admission | { disposition: 'invalid-transport' }> {
  const headers = new Map<string, string>();
  const relevant = new Set(['content-type', 'content-encoding', 'x-hub-signature-256', 'x-github-event']);
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index].toLowerCase();
    if (!relevant.has(name)) continue;
    const value = request.rawHeaders[index + 1];
    if (value === undefined || headers.has(name)) return { disposition: 'invalid-transport' };
    headers.set(name, value);
  }

  const mediaType = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const encoding = headers.get('content-encoding');
  if (mediaType !== 'application/json' || (encoding && encoding.toLowerCase() !== 'identity')) {
    return { disposition: 'invalid-transport' };
  }
  const body = Buffer.allocUnsafe(MAX_WORKROOM_WEBHOOK_BYTES);
  let received = 0;
  try {
    for await (const chunk of request.body) {
      if (!(chunk instanceof Uint8Array)) return { disposition: 'invalid-transport' };
      if (chunk.byteLength > MAX_WORKROOM_WEBHOOK_BYTES - received) return { disposition: 'too-large' };
      body.set(chunk, received);
      received += chunk.byteLength;
    }
  } catch {
    return { disposition: 'invalid-transport' };
  }

  return admitSyntheticGithubDelivery(body.subarray(0, received), {
    signature256: headers.get('x-hub-signature-256'),
    eventName: headers.get('x-github-event'),
  }, secret, binding);
}
