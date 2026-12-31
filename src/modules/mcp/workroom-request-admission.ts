import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, watch } from 'node:fs';
import { createConnection, type Socket } from 'node:net';

const root = '/run/neon-wr-service';
const deny = () => { throw new Error('Workroom request admission unavailable'); };

// The root broker creates ONE listener only after authenticating the SSH
// command. It must check SO_PEERCRED (exact pinned Node PID and UID) before
// sending anything. Neither endpoint is the operator or interaction relay.
export function armRequestAdmission(file:string, digest:string,
  serve:(socket:Socket, attest:()=>void)=>Promise<void>) {
  const gid = process.getegid?.();
  if (process.platform !== 'linux' || !process.geteuid?.() || !gid) deny();
  const name = process.pid + '-' + digest + '.sock';
  const path = root + '/' + name;
  function pin(p:string, kind:'directory'|'socket') {
    const s = lstatSync(p,{bigint:true});
    if (s.uid !== 0n || s.gid !== BigInt(gid) || realpathSync(p)!==p ||
        (kind==='directory' ? !s.isDirectory() || (s.mode&0o7777n)!==0o750n :
         !s.isSocket() || s.nlink!==1n || (s.mode&0o7777n)!==0o660n)) deny();
    return [s.dev,s.ino,kind==='socket'?s.ctimeNs:0n].join(':');
  }
  const parent = pin(root,'directory');
  const policy = () => {
    const s=lstatSync(file);
    if (!s.isFile() || s.uid!==process.geteuid() || s.nlink!==1 || s.size>4096 ||
      (s.mode&0o7777)!==0o600 || realpathSync(file)!==file ||
      createHash('sha256').update(readFileSync(file)).digest('hex')!==digest ||
      pin(root,'directory')!==parent) deny();
  };
  policy();
  if (lstatSync(path,{throwIfNoEntry:false})) deny();
  let closed=false, claimed=false, socket:Socket|undefined, lease:string;
  const attest=()=>{
    if (closed || socket?.destroyed || pin(path,'socket')!==lease) deny();
    policy();
  };
  // Broker atomically renames its already-listening socket into place.
  const watcher=watch(root,(_event,entry)=>{
    if (closed) return;
    try {
      if (claimed) { attest(); return; }
      policy();
      if (entry!==name) return;
      claimed=true;
      lease=pin(path,'socket');
      attest();
      const peer=socket=createConnection(path);
      peer.once('error',close);
      peer.once('close',close);
      peer.once('connect',()=>{
        try { attest(); void serve(peer,attest).catch(close); }
        catch { close(); }
      });
    } catch { close(); }
  });
  const guard=setInterval(()=>{
    try { if (claimed) attest(); else policy(); } catch { close(); }
  },250);
  function close(){
    if (closed) return;
    closed=true;
    clearInterval(guard);
    watcher.close();
    socket?.destroy();
  }
  watcher.once('error',close);
  return Object.assign(close, {
    assertAwaitingRequest() {
      if (closed || claimed) deny();
      policy();
    },
  });
}
