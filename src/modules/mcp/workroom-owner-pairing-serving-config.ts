import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, normalize } from 'node:path';
import { z } from 'zod/v4';
import { workroomPairingScopeSchema } from './workroom-owner-pairing-host';

const abs = z.string().min(1).max(4096).refine(s=>isAbsolute(s)&&normalize(s)===s);
const comparison = z.strictObject({
  salt: z.string().regex(/^[A-Za-z0-9_-]{43}$/).refine(v=>Buffer.from(v,'base64url').toString('base64url')===v),
  pin: z.string().regex(/^[a-f0-9]{64}$/),
});
const config = z.strictObject({
  enabled:z.literal(true),
  requestAdmission:z.literal('root-broker-v1').optional(),
  // Legacy serving files remain readable but cannot open a new owner window.
  expectedOwner:comparison.optional(),
  // Pin the verified DM recipient independently of the requesting Discord user.
  // Omission leaves the DM path available but disables Settings OAuth.
  expectedDiscordOwnerId:z.string().regex(/^\d{17,20}$/).optional(),
  scope:workroomPairingScopeSchema,
  socketPath:abs,
  operatorPath:abs,
  directory:abs,
});
export type PairingServingConfig = Readonly<z.output<typeof config>>;

export async function readWorkroomPairingServingFile(path:string, capture?:(digest:string)=>void):Promise<PairingServingConfig|undefined>{
  if(!abs.safeParse(path).success)throw new Error('Invalid protected pairing path');
  const entry=await lstat(path).catch(error=>{
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
    throw new Error('Protected pairing configuration unavailable');
  });
  if(!entry)return undefined;
  const parent=dirname(path);
  if(await realpath(parent)!==parent)throw new Error('Invalid protected pairing directory');
  const directory=await lstat(parent);
  if(!directory.isDirectory()||directory.uid!==process.getuid?.()||(directory.mode&0o777)!==0o700){
    throw new Error('Invalid protected pairing directory');
  }
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(error=>{
    if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
    throw new Error('Protected pairing configuration unavailable');
  });
  if(!file)return undefined;
  try{
    const st=await file.stat();
    if(!st.isFile()||st.uid!==process.getuid?.()||st.nlink!==1||(st.mode&0o777)!==0o600||st.size>4096){
      throw new Error('Protected pairing configuration unavailable');
    }
    const raw=await file.readFile();
    const result=config.safeParse(JSON.parse(raw.toString('utf8')));
    if(!result.success)throw new Error('Protected pairing configuration unavailable');
    capture?.(createHash('sha256').update(raw).digest('hex'));
    return Object.freeze({...result.data,scope:Object.freeze(result.data.scope),
      expectedOwner:result.data.expectedOwner && Object.freeze(result.data.expectedOwner)});
  }catch{throw new Error('Protected pairing configuration unavailable');}
  finally{await file.close();}
}

// Protected Service operator only. The owner must be independently authorized
// before issuing this comparison. Never derive it from the first browser.
export function pairingOwnerPin(scope: PairingServingConfig['scope'], salt: string, ownerRef: string) {
  const {issuer,guildId,parentId,conversationId,senderId,applicationId,accountId}=scope;
  return createHash('sha256').update(JSON.stringify(['workroom-preapproved-owner-v1',salt,
    issuer,guildId,parentId,conversationId,senderId,applicationId,accountId,ownerRef])).digest('hex');
}

export function matchesPairingOwner(serving: PairingServingConfig, ownerRef: string) {
  const expected=serving.expectedOwner;
  if (!expected || !/^[A-Za-z0-9_-]{1,160}$/.test(ownerRef)) return false;
  return timingSafeEqual(Buffer.from(expected.pin,'hex'),
    Buffer.from(pairingOwnerPin(serving.scope,expected.salt,ownerRef),'hex'));
}
