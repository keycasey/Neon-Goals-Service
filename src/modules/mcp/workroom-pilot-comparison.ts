import {createHash,timingSafeEqual} from 'node:crypto';
import type {ConfigService} from '@nestjs/config';

export const WORKROOM_PILOT_PIN_VERSION='neon-workroom-pilot-v1';
const digest=/^[a-f0-9]{64}$/;
const id=/^[A-Za-z0-9_-]{1,160}$/;

type PilotComparison=Readonly<{salt:string;issuer:string;conversationId:string;ownerPin:string}>;

export function readWorkroomPilotComparison(config:ConfigService):PilotComparison|undefined{
 const salt=config.get<string>('WORKROOM_PILOT_PIN_SALT');
 const ownerPin=config.get<string>('WORKROOM_PILOT_OWNER_PIN');
 const issuer=config.get<string>('WORKROOM_AGENT_ISSUER');
 const conversationId=config.get<string>('WORKROOM_PILOT_DISCORD_THREAD_ID');
 if(config.get('WORKROOM_PILOT_OWNER_ID')!==undefined || !salt||!ownerPin||!issuer||!conversationId||
  salt.length!==43||!/^[A-Za-z0-9_-]+$/.test(salt)||Buffer.from(salt,'base64url').toString('base64url')!==salt||
  ownerPin.length!==64||!digest.test(ownerPin)||issuer.length>256||/\s/.test(issuer)||
  conversationId.length<17||conversationId.length>20||!/^[0-9]+$/.test(conversationId))return;
 return Object.freeze({salt,issuer,conversationId,ownerPin});
}

export function workroomPilotOwnerMatches(policy:PilotComparison,ownerId:string){
 return id.test(ownerId)&&compare(policy.ownerPin,derive(policy,'owner',ownerId));
}

export function workroomPilotTeamMatches(policy:PilotComparison,teamPin:string,ownerId:string,teamId:string){
 return workroomPilotOwnerMatches(policy,ownerId)&&id.test(teamId)&&compare(teamPin,derive(policy,'team',ownerId,teamId));
}

export function workroomPilotConfigured(config:ConfigService){
 // A partial pilot configuration never reverts to the raw-identifier format.
 return ['WORKROOM_PILOT_PIN_SALT','WORKROOM_PILOT_OWNER_PIN','WORKROOM_PILOT_DISCORD_THREAD_ID','WORKROOM_PILOT_OWNER_ID']
  .some(key=>config.get(key)!==undefined)||config.get('WORKROOM_OWNER_PILOT_SETUP_ENABLED')==='true';
}

function derive(policy:Pick<PilotComparison,"salt"|"issuer"|"conversationId">,purpose:'owner'|'team',...ids:string[]){
 return createHash('sha256').update(JSON.stringify([
  WORKROOM_PILOT_PIN_VERSION,purpose,policy.salt,policy.issuer,policy.conversationId,...ids,
 ]),'utf8').digest();
}

// Service-host custody only. Never serialize these values to owner clients.
export function deriveWorkroomPilotOwnerPin(
 policy:Pick<PilotComparison,"salt"|"issuer"|"conversationId">,ownerId:string){
 if(!id.test(ownerId))throw new Error('Workroom comparison unavailable');
 return derive(policy,'owner',ownerId).toString('hex');
}

export function deriveWorkroomPilotTeamPin(policy:PilotComparison,ownerId:string,teamId:string){
 if(!workroomPilotOwnerMatches(policy,ownerId)||!id.test(teamId))throw new Error('Workroom comparison unavailable');
 return derive(policy,'team',ownerId,teamId).toString('hex');
}

function compare(pin:string,expected:Buffer){
 return pin.length===64&&digest.test(pin)&&timingSafeEqual(Buffer.from(pin,'hex'),expected);
}
