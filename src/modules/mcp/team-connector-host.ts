import type { ConfigService } from '@nestjs/config';
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { mcpFeatureEnabled } from './mcp-oauth.service';
import { teamConnectorDelivery } from './team-connector-delivery';
import type { TeamConnectorHost } from './team-connector-reviews';

const policy = z.strictObject({
  ownerId: z.string().min(1), githubId: z.string().min(1),
  generation: z.uuid(), expires: z.number().int().positive(),
});
// One supervisor generation is consumed by exactly one inactive grant row.
// Both hosts can pin the ID before issuance without seeing a bearer.
function grantFor(generation: string) {
  return 'tg_' + createHash('sha256').update('neon-team-grant-v1:' + generation).digest('hex');
}
const principalId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const candidate = z.strictObject({
  generation: z.uuid(), ownerId: principalId, teamId: principalId,
  guildId: z.string().regex(/^[1-9][0-9]{16,19}$/), conversationId: z.string().regex(/^[0-9]{17,20}$/),
  issuer: z.string().regex(/^\S{1,256}$/), subject: principalId,
  role: z.enum(['worker', 'orchestrator']), validUntil: z.number().int().positive(),
});
const deny = (): never => { throw new Error('Team host unavailable'); };

// Only the protected supervisor can publish or replace socket names in this directory.
export function teamConnectorHost(config: ConfigService): TeamConnectorHost {
  return protectedHost(config, '/run/neon-team-connector', 0);
}

export function protectedHost(config: ConfigService, dir: string, uid: number): TeamConnectorHost {
  function check(path: string, kind: 'directory' | 'socket') {
    const s = lstatSync(path);
    if (s.uid !== uid || (s.mode & 0o007) || (kind === 'directory'
      ? !s.isDirectory() || (s.mode & 0o020) : !s.isSocket())) deny();
    return s.ino;
  }
  function current() {
    if (!mcpFeatureEnabled(config, 'MCP_ENABLED') ||
        config.get('MCP_TEAM_GRANTS_ENABLED') !== 'true' ||
        config.get('MCP_TEAM_CONNECTOR_ENABLED') !== 'true' ||
        config.get('WORKROOM_OWNER_PAIRING_ENABLED') === 'true' ||
        config.get('WORKROOM_OWNER_PILOT_SETUP_ENABLED') === 'true') deny();
    check(dir, 'directory');
    check(dir + '/reserve.sock', 'socket');
    const fd = openSync(dir + '/policy.json', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd);
      if (!s.isFile() || s.uid !== uid || (s.mode & 0o027) || s.size > 4096) deny();
      const p = policy.parse(JSON.parse(readFileSync(fd, 'utf8')));
      if (p.expires <= Date.now()) deny();
      return p;
    } finally { closeSync(fd); }
  }
  return {
    available() { try { return !!current(); } catch { return false; } },
    async candidates(ownerId, teamId) {
      const pin = current();
      if (ownerId !== pin.ownerId) deny();
      const fd = openSync(dir + '/candidate.json', constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const s = fstatSync(fd, { bigint: true });
        if (!s.isFile() || s.uid !== BigInt(uid) || s.nlink !== 1n ||
            (s.mode & 0o7777n) !== 0o640n || s.size > 4096n) deny();
        const row = candidate.parse(JSON.parse(readFileSync(fd, 'utf8')));
        const after = lstatSync(dir + '/candidate.json', { bigint: true });
        if (s.ino !== after.ino || s.dev !== after.dev || s.ctimeNs !== after.ctimeNs ||
            row.ownerId !== ownerId || row.generation !== pin.generation ||
            JSON.stringify(current()) !== JSON.stringify(pin) || row.validUntil <= Date.now()) deny();
        if (row.guildId !== config.get('MCP_TEAM_GUILD_ID')) deny();
        if (row.teamId !== teamId) return [];
        const { conversationId, issuer, subject, role } = row;
        return [{ ownerId, teamId, conversationId, issuer, subject, authorizedRole: role,
          validUntil: new Date(row.validUntil) }];
      } finally { closeSync(fd); }
    },
    reservedGrantId(ownerId) {
      const pin = current();
      if (pin.ownerId !== ownerId) deny();
      return grantFor(pin.generation);
    },
    matchesOwner(id, github) {
      try { const p = current(); return p.ownerId === id && p.githubId === github; }
      catch { return false; }
    },
    async deliver(route, token) {
      const sockets: Socket[] = [];
      let expired = false;
      const timer = setTimeout(() => { expired = true; sockets.forEach(s => s.destroy()); }, 5000);
      try {
        const pin = current();
        if (pin.ownerId !== route.ownerId || route.grantId !== grantFor(pin.generation)) deny();
        const valid = () => !expired && JSON.stringify(current()) === JSON.stringify(pin);
        const open = async (name: string) => {
          const path = dir + '/' + name;
          const inode = check(path, 'socket');
          const socket = createConnection(path);
          sockets.push(socket);
          socket.on('error', () => socket.destroy());
          await new Promise<void>((resolve, reject) => {
            socket.once('connect', resolve).once('close', () => reject(new Error()));
          });
          if (!valid() || check(path, 'socket') !== inode) deny();
          return socket;
        };
        const nonce = randomUUID();
        const request = { protocol: 'neon-team-reserve-v1', generation: pin.generation, nonce, route };
        const control = await open('reserve.sock');
        const expected = Buffer.from(JSON.stringify({ ...request, reserved: true }) + '\n');
        if (expected.length > 8192) deny();
        let offset = 0;
        control.write(JSON.stringify(request) + '\n');
        for await (const chunk of control) {
          if (!expected.subarray(offset, offset + chunk.length).equals(chunk)) deny();
          offset += chunk.length;
        }
        if (offset !== expected.length || !valid()) deny();
        const channel = await open(nonce + '.sock');
        return await teamConnectorDelivery(channel, r => r === route && valid())(route, token);
      } catch { return deny(); }
      finally { clearTimeout(timer); sockets.forEach(s => s.destroy()); }
    },
  };
}
