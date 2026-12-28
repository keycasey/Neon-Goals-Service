import { ConfigService } from '@nestjs/config';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { dirname, isAbsolute } from 'node:path';
import { z } from 'zod';
import { pinnedConversationLookup, type CandidateLookup } from './team-enrollment-preview';
import {readWorkroomPilotComparison,workroomPilotConfigured,workroomPilotTeamMatches,WORKROOM_PILOT_PIN_VERSION}
  from './workroom-pilot-comparison';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const link = z.strictObject({ conversationId: z.string().regex(/^\d{17,20}$/), subject: id });
const settings = z.strictObject({
  issuer: z.string().regex(/^\S{1,256}$/),
  bearer: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
  teams: z.array(z.strictObject({
    ownerId: id, teamId: id, validUntil: z.iso.datetime(),
    links: z.array(link).min(1).max(256),
  })).max(256),
});

const pin=z.string().length(64).regex(/^[a-f0-9]{64}$/);
const pilotSettings=z.strictObject({
  version:z.literal(WORKROOM_PILOT_PIN_VERSION),issuer:settings.shape.issuer,bearer:settings.shape.bearer,
  teams:z.array(z.strictObject({
    ownerPin:pin,teamPin:pin,validUntil:z.iso.datetime(),links:z.array(link).length(1),
  })).length(1),
});

function unavailable(): never { throw new Error('OMB lookup unavailable'); }

async function loadRaw(path:string,pilot=false):Promise<unknown>{
  if(pilot){
    const directory=await lstat(dirname(path));
    if(!directory.isDirectory()||(directory.mode&0o777)!==0o700||![0,process.getuid()].includes(directory.uid))unavailable();
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 262144 || (stat.mode & 0o077) ||
        ![0, process.getuid()].includes(stat.uid) ||
        (pilot && ((stat.mode&0o777)!==0o600 || stat.nlink!==1))) unavailable();
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

async function load(path:string) {
    const config=settings.parse(await loadRaw(path));
    const teams = new Set<string>(), conversations = new Set<string>(), subjects = new Set<string>();
    for (const team of config.teams) {
      if (teams.has(team.teamId)) unavailable();
      teams.add(team.teamId);
      for (const row of team.links) {
        if (conversations.has(row.conversationId) || subjects.has(row.subject)) unavailable();
        conversations.add(row.conversationId);
        subjects.add(row.subject);
      }
    }
    return config;
}

async function principals(socketPath: string, bearer: string, conversationIds: string[], signal: AbortSignal) {
  const single = conversationIds.length === 1;
  const body = JSON.stringify(single ? { conversationId: conversationIds[0] } : { conversationIds });
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request({
      socketPath, path: single ? '/v1/discord-conversation-principal' : '/v1/discord-conversation-principals', method: 'POST', agent: false, signal,
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body) },
    }, resolve);
    req.once('error', reject);
    req.end(body);
  });
  if (response.statusCode !== 200) { response.destroy(); unavailable(); }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > (single ? 1024 : 65536)) unavailable();
    chunks.push(chunk);
  }
  const record = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const row = z.strictObject({ conversationId: link.shape.conversationId, principalId: id });
  const rows = single ? [row.parse(record)] :
    z.strictObject({ principals: z.array(row).length(conversationIds.length) }).parse(record).principals;
  if (rows.some((r, i) => r.conversationId !== conversationIds[i])) unavailable();
  return new Map(rows.map(r => [r.conversationId, r.principalId]));
}

export function ombCandidates(config: ConfigService): CandidateLookup {
  const path = config.get<string>('WORKROOM_OMB_BINDINGS_FILE');
  const socket = config.get<string>('WORKROOM_OMB_LOOKUP_SOCKET');
  const issuer = config.get<string>('WORKROOM_AGENT_ISSUER');
  const pilot=workroomPilotConfigured(config);
  const comparison=readWorkroomPilotComparison(config);
  return async (ownerId, teamId) => {
    try {
      if (!path || !socket || !isAbsolute(path) || !isAbsolute(socket) || !issuer) unavailable();
      let bearer:string;
      let team:{ownerId:string;teamId:string;validUntil:string;links:Array<z.infer<typeof link>>};
      if(pilot){
        if(!comparison)unavailable();
        const bindings=pilotSettings.parse(await loadRaw(path,true));
        const bound=bindings.teams[0];
        if(bindings.issuer!==issuer||bound.ownerPin!==comparison.ownerPin||
          !workroomPilotTeamMatches(comparison,bound.teamPin,ownerId,teamId)||
          bound.links[0].conversationId!==comparison.conversationId)unavailable();
        bearer=bindings.bearer;
        team={ownerId,teamId,validUntil:bound.validUntil,links:bound.links};
      }else{
        const bindings=await load(path);
        const bound=bindings.teams.find(t=>t.ownerId===ownerId&&t.teamId===teamId);
        if(!bound||bindings.issuer!==issuer)unavailable();
        bearer=bindings.bearer;
        team=bound;
      }
      const validUntil = new Date(team.validUntil);
      if (!(validUntil.getTime() > Date.now())) unavailable();
      const live = await principals(socket, bearer, team.links.map(l => l.conversationId),
        AbortSignal.timeout(2500));
      return await pinnedConversationLookup({
        ...team, issuer, validUntil,
      }, async conversationId => ({
        issuer, conversationId, subject: live.get(conversationId) ?? unavailable(),
      }))(ownerId, teamId);
    } catch { return unavailable(); }
  };
}
