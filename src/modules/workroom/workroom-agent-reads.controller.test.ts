import { expect, test } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { generateKeyPairSync } from 'node:crypto';
import type { Request } from 'express';
import { WorkroomAgentReadsController } from './workroom-agent-reads.controller';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const signer = new JwtService({ privateKey });
const iss = 'https://fixture.invalid', conversationId = '123456789123456780', sub = 'subject';
const settings = { WORKROOM_PROJECTS_ENABLED: 'true', WORKROOM_AGENT_READS_ENABLED: 'true',
  WORKROOM_AGENT_READ_VERIFY_KEY: publicKey, WORKROOM_AGENT_ISSUER: iss };
function signed(extra = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const token = signer.sign({ iss, sub, conversationId, aud: 'neon-workroom-agent-read', iat, exp: iat + 15,
    read: { op: 'discover' }, ...extra }, { algorithm: 'RS256' });
  return { rawHeaders: ['Authorization', 'Bearer ' + token], headers: { authorization: 'Bearer ' + token } } as Request;
}

test('reject disabled, duplicate, wrong issuer/audience, stale, overlong and write assertions before access', async () => {
  const controller = (overrides = {}) => new WorkroomAgentReadsController(
    new ConfigService({ ...settings, ...overrides }), {} as never, async () => []);
  await expect(controller({ WORKROOM_AGENT_READS_ENABLED: 'false' }).read(signed())).rejects.toThrow(NotFoundException);
  await expect(controller({ WORKROOM_AGENT_VERIFY_KEY: publicKey }).read(signed())).rejects.toThrow(NotFoundException);
  const duplicate = signed();
  duplicate.rawHeaders.push(...duplicate.rawHeaders);
  await expect(controller().read(duplicate)).rejects.toThrow(UnauthorizedException);
  const now = Math.floor(Date.now() / 1000);
  for (const claim of [{ iss: 'other' }, { aud: 'neon-workroom-agent-write' }, { iat: now - 30, exp: now - 15 },
    { iat: now, exp: now + 16 }, { read: { op: 'assign' } }, { read: { op: 'discover', projectId: 'other' } },
    { read: { op: 'list', limit: 51, projectId: 'project', grantId: 'grant' } }]) {
    await expect(controller().read(signed(claim))).rejects.toThrow(UnauthorizedException);
  }
});

test('discard projected data on grant or membership change during the broker call', async () => {
  const read = { op: 'list', projectId: 'project', grantId: 'grant', limit: 1 };
  for (const mode of ['ok', 'grant', 'member', 'principal']) {
    let checked = false;
    const db = {
      workroomAgentGrant: { findFirst: async () => ({ id: checked && mode === 'grant' ? 'replacement' : 'grant',
        projectId: 'project', project: { ownerId: 'owner' } }) },
      goalMcpMember: { findMany: async () => [{ id: 'member', teamId: 'team',
        enrollmentVersion: checked && mode === 'member' ? 2 : 1 }] },
      $queryRaw: async () => [{ items: [{ title: 'private' }] }],
    };
    const controller = new WorkroomAgentReadsController(new ConfigService(settings), db as never,
      async (ownerId, teamId) => {
        checked = true;
        return [{ ownerId, teamId, conversationId, issuer: iss, subject: mode === 'principal' ? 'foreign' : sub,
          validUntil: new Date(Date.now() + 30000) }];
      });
    const result = controller.read(signed({ read }));
    if (mode === 'ok') expect(await result).toEqual([{ title: 'private' }]);
    else await expect(result).rejects.toThrow(NotFoundException);
    expect(checked).toBe(true);
  }
});
