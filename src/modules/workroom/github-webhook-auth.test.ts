import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { admitSyntheticGithubDelivery, MAX_WORKROOM_WEBHOOK_BYTES } from './github-webhook-auth';

const secret = 'fixture-only-github-webhook-secret';
const binding = { installationId: 12, repositoryId: 34, reporterBotId: 56 };
const bot = { id: 56, type: 'Bot' };
const payload = {
  action: 'opened', installation: { id: 12 }, repository: { id: 34 }, sender: bot,
  issue: { id: 78, number: 3, user: bot, body: 'untrusted issue text 🧪' },
};
const raw = Buffer.from(JSON.stringify(payload, null, 2) + '\n');
const sign = (bytes: Uint8Array, key = secret) => 'sha256=' + createHmac('sha256', key).update(bytes).digest('hex');
const admit = (bytes: Uint8Array, signature256?: string, eventName = 'issues') =>
  admitSyntheticGithubDelivery(bytes, { signature256, eventName }, secret, binding);

test('verifies the exact signed UTF-8 bytes and returns only claim metadata', () => {
  expect(admit(raw, sign(raw))).toEqual({
    disposition: 'eligible',
    issue: { kind: 'synthetic-issue-opened', repositoryId: 34, issueNumber: 3, claimKey: 'github:34:issue:78:opened' },
  });
  expect(admit(Buffer.from(JSON.stringify(payload)), sign(raw))).toEqual({ disposition: 'unauthorized' });
});

test('missing, malformed and wrong signatures fail closed before JSON parsing', () => {
  const junk = Buffer.from('{');
  for (const signature of [undefined, 'sha1=' + '0'.repeat(40), 'sha256=00', sign(junk, 'wrong')]) {
    expect(admit(junk, signature)).toEqual({ disposition: 'unauthorized' });
  }
  expect(admitSyntheticGithubDelivery(raw, { signature256: sign(raw), eventName: 'issues' }, '', binding)).toEqual({
    disposition: 'unauthorized',
  });
});

test('signed malformed, oversized and out-of-scope input cannot be admitted', () => {
  for (const junk of [Buffer.from('{'), Buffer.from([0xff])]) {
    expect(admit(junk, sign(junk))).toEqual({ disposition: 'invalid-json' });
  }
  const oversized = Buffer.alloc(MAX_WORKROOM_WEBHOOK_BYTES + 1);
  expect(admit(oversized, sign(oversized))).toEqual({ disposition: 'too-large' });
  expect(admit(raw, sign(raw), 'issue_comment')).toEqual({ disposition: 'ignored' });
  const wrongRepo = Buffer.from(JSON.stringify({ ...payload, repository: { id: 99 } }));
  expect(admit(wrongRepo, sign(wrongRepo))).toEqual({ disposition: 'ignored' });
});

test('streaming adapter rejects repeated security headers before reading and caps bytes', async () => {
  const { admitSyntheticGithubRequest } = await import('./github-webhook-auth');
  const headers = ['Content-Type', 'application/json', 'X-GitHub-Event', 'issues', 'X-Hub-Signature-256', sign(raw)];
  let reads = 0;
  async function* chunks(parts: Uint8Array[]) {
    for (const part of parts) { reads++; yield part; }
  }
  const run = (rawHeaders: string[], parts: Uint8Array[]) =>
    admitSyntheticGithubRequest({ rawHeaders, body: chunks(parts) }, secret, binding);
  expect(await run([...headers, 'x-hub-signature-256', sign(raw)], [raw])).toEqual({ disposition: 'invalid-transport' });
  expect(await run([...headers, 'X-GitHub-Event', 'issues'], [raw])).toEqual({ disposition: 'invalid-transport' });
  expect(await run([...headers, 'Content-Encoding', 'gzip'], [raw])).toEqual({ disposition: 'invalid-transport' });
  expect(reads).toBe(0);
  expect((await run(headers, [raw.subarray(0, 17), raw.subarray(17)])).disposition).toBe('eligible');
  expect(await run(headers, [Buffer.alloc(MAX_WORKROOM_WEBHOOK_BYTES), Buffer.alloc(1), raw])).toEqual({ disposition: 'too-large' });
  expect(reads).toBe(4);
});
