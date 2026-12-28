import { expect, test } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { createServer } from 'node:http';
import { mkdtemp, chmod, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { ombCandidates } from './omb-candidates';

test('OMB candidates reload private bindings and deny ambiguous or unavailable identities', async () => {
  const dir = await mkdtemp('/tmp/neon-omb-');
  const socket = dir + '/lookup.sock', path = dir + '/bindings';
  const bearer = randomBytes(32).toString('base64url'), issuer = 'https://fixture.invalid';
  const conversationId = '123456789123456789', subject = 'test-subject';
  const team = { ownerId: 'owner', teamId: 'team', validUntil: new Date(Date.now() + 60000),
    links: [{ conversationId, subject }] };
  const save = (teams = [team], token = bearer) =>
    writeFile(path, JSON.stringify({ issuer, bearer: token, teams }), { mode: 0o600 });
  const lookup = ombCandidates(new ConfigService({
    WORKROOM_OMB_BINDINGS_FILE: path, WORKROOM_OMB_LOOKUP_SOCKET: socket, WORKROOM_AGENT_ISSUER: issuer,
  }));
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.headers.authorization !== 'Bearer ' + bearer) res.writeHead(403).end();
    else res.end(JSON.stringify({ conversationId, principalId: subject }));
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    const denied = async () => { await expect(lookup('owner', 'team')).rejects.toThrow('OMB lookup unavailable'); };
    await denied();
    await save([team, team]); await denied();
    await save([{ ...team, validUntil: new Date(0) }]); await denied();
    await save(); await chmod(path, 0o644); await denied();
    await chmod(path, 0o600);
    await expect(lookup('other', 'team')).rejects.toThrow();
    expect(calls).toBe(0);
    expect((await lookup('owner', 'team'))[0].subject).toBe(subject);
    await save([team], randomBytes(32).toString('base64url')); await denied();
    expect(calls).toBe(2);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('one request verifies the exact team snapshot or denies the entire batch', async () => {
  const dir = await mkdtemp('/tmp/neon-team-');
  const socket = dir + '/lookup.sock', path = dir + '/bindings';
  const issuer = 'https://fixture.invalid', bearer = randomBytes(32).toString('base64url');
  const links = ['123456789123456789', '123456789123456780'].map((conversationId, i) =>
    ({ conversationId, subject: 'subject-' + i }));
  const rows = links.map(({ conversationId, subject }) => ({ conversationId, principalId: subject }));
  const team = { ownerId: 'owner', teamId: 'team', validUntil: new Date(Date.now() + 60000), links };
  await writeFile(path, JSON.stringify({ issuer, bearer, teams: [team] }), { mode: 0o600 });
  const lookup = ombCandidates(new ConfigService({
    WORKROOM_OMB_BINDINGS_FILE: path, WORKROOM_OMB_LOOKUP_SOCKET: socket, WORKROOM_AGENT_ISSUER: issuer,
  }));
  const requests: string[] = [];
  let principals = rows;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(body);
    if (req.url !== '/v1/discord-conversation-principals' || req.headers.authorization !== 'Bearer ' + bearer)
      return res.writeHead(403).end();
    res.end(JSON.stringify({ principals }));
  });
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve));
    expect((await lookup('owner', 'team')).map(r => r.subject)).toEqual(links.map(l => l.subject));
    expect(requests).toEqual([JSON.stringify({ conversationIds: links.map(l => l.conversationId) })]);
    for (principals of [rows.slice(1), [...rows].reverse(), [rows[0], rows[0]],
      [rows[0], { ...rows[1], principalId: 'changed' }], [...rows, rows[1]]]) {
      await expect(lookup('owner', 'team')).rejects.toThrow('OMB lookup unavailable');
    }
    expect(requests.length).toBe(6);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
