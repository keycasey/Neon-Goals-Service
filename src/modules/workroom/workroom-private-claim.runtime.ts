import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { lstat } from 'node:fs/promises';
import { PrismaService } from '../../config/prisma.service';
import { TEAM_CANDIDATES } from '../mcp/team-access.controller';
import type { CandidateLookup } from '../mcp/team-enrollment-preview';
import { readWorkroomPilotComparison, workroomPilotOwnerMatches } from '../mcp/workroom-pilot-comparison';
import { startWorkroomPrivateClaimServiceHost } from './workroom-private-claim-service-host';
import { readWorkroomPrivateClaimServingConfig } from './workroom-private-claim-serving-config';
import { assertPrivateDirectory } from './workroom-private-host-channel';
import { createWorkroomPrivateOmbClient } from './workroom-private-omb-claim';

const required = ['WORKROOM_PROJECTS_ENABLED', 'WORKROOM_AGENT_READS_ENABLED', 'WORKROOM_CLAIM_GRANT_ENABLED'];
const forbidden = ['WORKROOM_AGENT_WRITES_ENABLED', 'WORKROOM_PROVISIONING_ENABLED',
  'WORKROOM_OWNER_PILOT_SETUP_ENABLED'];
const serving = (env: NodeJS.ProcessEnv) => env.PORT === '3001' && env.WORKROOM_PAIRING_PROCESS_ROLE === 'serving';
const denied = () => new Error('Protected Workroom claim startup unavailable');

export async function startProtectedWorkroomClaim(
  db: PrismaService, config: ConfigService, lookup: CandidateLookup, env: NodeJS.ProcessEnv,
) {
  const file = env.WORKROOM_CLAIM_SERVING_FILE;
  if (!serving(env) || !file) return;
  const host = await readWorkroomPrivateClaimServingConfig(file);
  if (!host) return;
  try {
    const exact = host.policy;
    const matchesScope = () => serving(env)
      && required.every(key => config.get(key) === 'true')
      && forbidden.every(key => config.get(key) !== 'true')
      && config.get('WORKROOM_OWNER_PAIRING_ENABLED') === 'false'
      && config.get('WORKROOM_CLAIM_DISCORD_THREAD_ID') === exact.conversationId
      && config.get('WORKROOM_OMB_LOOKUP_SOCKET') === host.lookupSocketPath;
    const comparison = readWorkroomPilotComparison(config);
    if (!matchesScope() || !comparison || comparison.issuer !== exact.issuer
      || comparison.conversationId !== exact.conversationId) throw denied();
    // Only the Service can resolve the selected project's owner and exact
    // worker. The operator file contains no raw owner, team or member IDs.
    const project = await db.workroomProject.findFirst({
      where: { id: exact.projectId, owner: { isDemo: false } }, select: { ownerId: true },
    });
    if (!project || !workroomPilotOwnerMatches(comparison, project.ownerId)) throw denied();
    const rows = await db.goalMcpMember.findMany({
      where: { issuer: exact.issuer, subject: exact.subject, revokedAt: null, team: { ownerId: project.ownerId } },
      select: { id: true, teamId: true }, take: 2,
    });
    const member = rows[0];
    if (rows.length !== 1 || !member) throw denied();
    const candidates = await lookup(project.ownerId, member.teamId);
    const relevant = candidates.filter(row => row.conversationId === exact.conversationId || row.subject === exact.subject);
    const hit = relevant[0];
    if (relevant.length !== 1 || !hit || hit.ownerId !== project.ownerId || hit.teamId !== member.teamId
      || hit.issuer !== exact.issuer || hit.subject !== exact.subject || hit.conversationId !== exact.conversationId
      || !(hit.validUntil.getTime() > Date.now()) || !matchesScope()) throw denied();
    await assertPrivateDirectory(host.ombSocketPath);
    const endpoint = await lstat(host.ombSocketPath);
    if (!endpoint.isSocket() || endpoint.uid !== process.getuid?.() || (endpoint.mode & 0o7777) !== 0o600) throw denied();
    const bridge = createWorkroomPrivateOmbClient({ socketPath: host.ombSocketPath, comparisonKey: host.comparisonKey });
    let stopping = false;
    const listener = await startWorkroomPrivateClaimServiceHost({
      db, lookup, bridge, socketPath: host.socketPath,
      policy: { ...exact, ownerId: project.ownerId, teamId: member.teamId, memberId: member.id },
      enabled: () => !stopping && matchesScope(),
    });
    return {
      async close() {
        if (stopping) return;
        stopping = true;
        await listener.close();
      },
    };
  } catch { throw denied(); }
  finally { host.comparisonKey.fill(0); }
}

@Injectable()
export class WorkroomPrivateClaimRuntime implements OnModuleInit, OnModuleDestroy {
  #listener?: Awaited<ReturnType<typeof startProtectedWorkroomClaim>>;

  constructor(private readonly db: PrismaService, private readonly config: ConfigService,
    @Inject(TEAM_CANDIDATES) private readonly lookup: CandidateLookup) {}

  async onModuleInit() {
    this.#listener = await startProtectedWorkroomClaim(this.db, this.config, this.lookup, process.env);
  }

  async onModuleDestroy() {
    await this.#listener?.close();
    this.#listener = undefined;
  }
}
