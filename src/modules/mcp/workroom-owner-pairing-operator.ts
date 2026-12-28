import { chmod, lstat } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { z } from 'zod/v4';
import { assertPrivateDirectory, boundedChannel } from '../workroom/workroom-private-host-channel';

const id = z.string().uuid();
const snowflake = z.string().regex(/^\d{17,20}$/);
const commands = z.discriminatedUnion('op', [
  z.strictObject({ op:z.literal('open'), ttlSeconds:z.number().int().min(30).max(600) }),
  z.strictObject({ op:z.literal('status') }),
  z.strictObject({ op:z.literal('bind-launch'), transactionId:id, launchMessageId:snowflake }),
  z.strictObject({ op:z.literal('dispose'), transactionId:id }),
  z.strictObject({ op:z.literal('publish-owner'), transactionId:id }),
]);
const output = z.strictObject({ ok:z.boolean(), transactionId:id.optional(), launchBound:z.boolean().optional() });
type Command = z.output<typeof commands>;
type Reply = z.output<typeof output>;
type Controls = Readonly<{
  open:(seconds:number)=>Promise<{ transactionId:string } | null>;
  status:()=>Promise<{ transactionId:string; launchBound:boolean } | null>;
  bindLaunchControl:(id:string,message:string)=>Promise<{ bound:boolean } | null>;
  disposeExact:(id:string)=>Promise<{ disposed:boolean } | null>;
  publishPreparedFile:(id:string,phase:'owner')=>Promise<{ prepared:boolean }>;
}>;
const deadlineMs = 5000;

export async function startWorkroomPairingOperator(socketPath:string, controls:Controls) {
  await assertPrivateDirectory(socketPath);
  const sockets = new Set<Socket>();
  const server = createServer(socket=>{
    socket.on('error',()=>{});
    if (sockets.size >= 4) {socket.destroy(); return;}
    sockets.add(socket);
    socket.once('close',()=>sockets.delete(socket));
    const channel = boundedChannel(socket,deadlineMs);
    void (async ()=>{
      try {
        const input = await channel.read(commands);
        channel.assertNoPendingFrame();
        channel.assertOpen();
        let reply:Reply = {ok:false};
        switch(input.op){
          case 'open': {
            const active=await controls.open(input.ttlSeconds);
            if(active)reply={ok:true,transactionId:active.transactionId};
            break;
          }
          case 'status': {
            const active=await controls.status();
            reply=active?{ok:true,transactionId:active.transactionId,launchBound:active.launchBound}:{ok:true};
            break;
          }
          case 'bind-launch':
            reply={ok:(await controls.bindLaunchControl(input.transactionId,input.launchMessageId))?.bound===true};
            break;
          case 'dispose':
            reply={ok:(await controls.disposeExact(input.transactionId))?.disposed===true};
            break;
          case 'publish-owner':
            reply={ok:(await controls.publishPreparedFile(input.transactionId,'owner')).prepared===true};
            break;
        }
        await channel.write(output.parse(reply));
        socket.end();
      }catch{
        socket.destroy();
      }
    })();
  });
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(socketPath,()=>{server.removeListener('error',reject);resolve();});
  });
  try{await chmod(socketPath,0o600);}
  catch(error){await new Promise<void>(resolve=>server.close(()=>resolve()));throw error;}
  return {
    async close(){
      for(const socket of sockets)socket.destroy();
      await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    },
  };
}

// Local tool only. No retry after lost reply: inspect status and reconcile.
export async function callWorkroomPairingOperator(socketPath:string,input:Command):Promise<Reply|null>{
  const parsed=commands.safeParse(input);
  if(!parsed.success)return null;
  let socket:Socket|undefined;
  try{
    await assertPrivateDirectory(socketPath);
    const st=await lstat(socketPath);
    if(!st.isSocket()||st.uid!==process.getuid?.()||(st.mode&0o777)!==0o600)return null;
    socket=createConnection(socketPath);
    socket.on('error',()=>{});
    const channel=boundedChannel(socket,deadlineMs);
    await channel.write(parsed.data);
    const result=await channel.read(output);
    channel.assertNoPendingFrame();
    return result;
  }catch{return null;}
  finally{socket?.destroy();}
}
