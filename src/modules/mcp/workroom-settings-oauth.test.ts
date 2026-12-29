import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createSettingsOAuth } from './workroom-settings-oauth';

const scope = {applicationId:'111111111111111111', expectedDiscordOwnerId:'222222222222222222'};
const proof = {ownerRef:'owner',sessionBinding:'a'.repeat(64),assertCurrent(){}};
const other = {...proof,sessionBinding:'b'.repeat(64)};
const id = 'request';
function fixture(app=scope.applicationId,user=scope.expectedDiscordOwnerId) {
  const requests: string[] = [];
  let challenge = '';
  const oauth = createSettingsOAuth(scope,p=>p.ownerRef===proof.ownerRef,async (url,options)=>{
    requests.push(url);
    if (options.body instanceof URLSearchParams) {
      challenge = createHash('sha256').update(options.body.get('code_verifier')!).digest('base64url');
      return Response.json({access_token:'fixture',scope:'identify',token_type:'Bearer'});
    }
    return Response.json({application:{id:app},user:{id:user},scopes:['identify']});
  });
  const start = () => new URL(oauth.start(id,Date.now()+120000,proof)!.url).searchParams;
  return {oauth,start,requests,challenge:()=>challenge};
}

test('PKCE is session-bound, single-use and needs a separate confirmation',async()=>{
  const {oauth,start,requests,challenge}=fixture();
  expect(oauth.start(id,Date.now()-1,proof)).toBeNull();
  expect(oauth.start(id,Date.now()+10000,{...proof,ownerRef:'wrong'})).toBeNull();
  const params=start(), state=params.get('state')!;
  expect(params.get('code_challenge_method')).toBe('S256');
  expect(params.has('code_verifier')).toBe(false);
  expect(await oauth.exchange(state,'code',other)).toBeNull();
  expect(await oauth.exchange('wrong','code',proof)).toBeNull();
  expect(requests).toHaveLength(0);
  const [result,replay]=await Promise.all([oauth.exchange(state,'code',proof),oauth.exchange(state,'code',proof)]);
  expect(replay).toBeNull();
  expect(requests).toHaveLength(2);
  expect(challenge()).toBe(params.get('code_challenge')!);
  expect(result?.transactionId).toBe(id);
  const confirmation=result!.confirmation;
  expect(oauth.consume(id,proof)).toBeUndefined();
  expect(oauth.consume(id,{...other,confirmation})).toBeUndefined();
  expect(oauth.consume('different',{...proof,confirmation})).toBeUndefined();
  expect(oauth.consume(id,{...proof,confirmation})?.discordUserId).toBe(scope.expectedDiscordOwnerId);
  expect(oauth.consume(id,{...proof,confirmation})).toBeUndefined();
});
test('Discord application and user must both match; superseded exchanges fail closed',async()=>{
  for (const f of [fixture('wrong'),fixture(undefined,'wrong')]) {
    expect(await f.oauth.exchange(f.start().get('state')!,'code',proof)).toBeNull();
  }
  const {oauth,start}=fixture();
  const exchange=oauth.exchange(start().get('state')!,'code',proof);
  start();
  expect(await exchange).toBeNull();
});
