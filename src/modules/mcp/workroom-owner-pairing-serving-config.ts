import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, normalize } from 'node:path';
import { z } from 'zod/v4';
import { workroomPairingScopeSchema } from './workroom-owner-pairing-host';

const abs = z.string().min(1).max(4096).refine(s=>isAbsolute(s)&&normalize(s)===s);
const config = z.strictObject({
  enabled:z.literal(true),
  scope:workroomPairingScopeSchema,
  socketPath:abs,
  operatorPath:abs,
  directory:abs,
});
export type PairingServingConfig = Readonly<z.output<typeof config>>;

export async function readWorkroomPairingServingFile(path:string):Promise<PairingServingConfig|undefined>{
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
    const result=config.safeParse(JSON.parse(await file.readFile('utf8')));
    if(!result.success)throw new Error('Protected pairing configuration unavailable');
    return Object.freeze({...result.data,scope:Object.freeze(result.data.scope)});
  }catch{throw new Error('Protected pairing configuration unavailable');}
  finally{await file.close();}
}
