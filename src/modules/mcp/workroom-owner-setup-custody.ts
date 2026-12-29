import type { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { PrismaClient } from '@prisma/client';
import type { Request } from 'express';
import { isAbsolute, normalize } from 'node:path';
import { createWorkroomOwnerPairingCustody } from './workroom-owner-pairing-custody';
import { readWorkroomPilotComparison } from './workroom-pilot-comparison';

type Comparison = NonNullable<ReturnType<typeof readWorkroomPilotComparison>>;
const jwt = new JwtService();

// Optional continuation for a paired pilot. The older exact operator-pinned
// setup route is unchanged when no protected pairing custody is configured.
export async function openWorkroomSetupCustody(
  db:PrismaClient, config:ConfigService, comparison:Comparison, ownerRef:string, request:Request,
) {
  const directory = config.get<string>('WORKROOM_PAIRING_CUSTODY_DIR');
  if (directory === undefined) return undefined;
  const failure = () => new Error('Workroom setup custody unavailable');
  const token = /^Bearer ([A-Za-z0-9_.-]+)$/i.exec(request.headers.authorization ?? '')?.[1];
  const secret = config.get<string>('JWT_SECRET');
  if (!directory || !isAbsolute(directory) || normalize(directory)!==directory
      || !token || token.length>8192 || !secret) throw failure();
  const assertCurrent = () => {
    const current = readWorkroomPilotComparison(config);
    if (config.get('WORKROOM_OWNER_PILOT_SETUP_ENABLED') !== 'true'
      || config.get('WORKROOM_OWNER_PAIRING_ENABLED') === 'true'
      || config.get('WORKROOM_PAIRING_CUSTODY_DIR') !== directory
      || ['WORKROOM_GRANT_ADMIN_ENABLED','WORKROOM_PROJECTS_ENABLED','WORKROOM_AGENT_READS_ENABLED',
        'WORKROOM_AGENT_WRITES_ENABLED','WORKROOM_AGENT_CREATION_ENABLED','WORKROOM_CLAIM_GRANT_ENABLED'].some(key=>config.get(key)==='true')
      || !current || Object.keys(comparison).some(key=>current[key as keyof Comparison]!==comparison[key as keyof Comparison])) {
      throw failure();
    }
    try {
      const claims = jwt.verify<{sub:string;exp?:number}>(token,{secret,algorithms:['HS256']});
      if (claims.sub!==ownerRef || !Number.isFinite(claims.exp)) throw failure();
    } catch { throw failure(); }
  };
  assertCurrent();
  const owner={ownerRef,assertCurrent};
  const custody=createWorkroomOwnerPairingCustody({
    db,directory,readScope:()=>{
      assertCurrent();
      return {issuer:comparison.issuer,conversationId:comparison.conversationId};
    },
  });
  const paired=await custody.resolveConfiguredOwner(comparison,owner);
  if(!paired)throw failure();
  return {
    async stageTeam(){
      assertCurrent();
      if(!(await custody.stageSoleTeam(paired.transactionId,owner))?.staged)throw failure();
      assertCurrent();
      await custody.publishPreparedFile(paired.transactionId,'team');
      assertCurrent();
    },
    verifyTeam:(teamId:string)=>custody.verifyPreparedTeam(paired.transactionId,owner,teamId),
  };
}
