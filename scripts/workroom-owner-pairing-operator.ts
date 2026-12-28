import { callWorkroomPairingOperator } from '../src/modules/mcp/workroom-owner-pairing-operator';

async function main() {
  const socket=process.env.WORKROOM_PAIRING_OPERATOR_SOCKET;
  const [op,...args]=process.argv.slice(2);
  if(!socket)throw new Error('Operator socket is not configured');
  let command:Parameters<typeof callWorkroomPairingOperator>[1];
  if(op==='open'&&args.length===1) command={op,ttlSeconds:Number(args[0])};
  else if(op==='status'&&args.length===0) command={op};
  else if(op==='bind-launch'&&args.length===2) command={op,transactionId:args[0],launchMessageId:args[1]};
  else if((op==='dispose'||op==='publish-owner')&&args.length===1) command={op,transactionId:args[0]};
  else throw new Error('Invalid operator command');
  const result=await callWorkroomPairingOperator(socket,command);
  if(!result?.ok)throw new Error('Pairing denied or outcome unknown. Check exact status before retrying.');
  // Host console only. Result contains no phrase, account data or pins.
  process.stdout.write(JSON.stringify(result)+'\n');
}
void main().catch(()=>{
  process.stderr.write('Workroom pairing operator request unavailable. Check the exact host status before retrying.\n');
  process.exitCode=1;
});
