import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod/v4';
import type { BrowserProof, SettingsWitness } from './workroom-owner-pairing-host';

const redirect = 'https://goals.keycasey.com/settings/workroom/discord/callback';
const nonce = () => randomBytes(32).toString('base64url');
const api = 'https://discord.com/api/v10';
type Request = Pick<SettingsWitness,'transactionId'|'deadlineMs'|'ownerRef'|'sessionBinding'>;
type Transport = (url:string, options:RequestInit) => Promise<Response>;

// One protected pilot window per process. A new challenge invalidates any
// earlier callback, including an exchange still in flight. Restart fails closed.
export function createSettingsOAuth(
  scope: { applicationId:string; expectedDiscordOwnerId:string },
  isExpectedOwner:(proof:BrowserProof)=>boolean,
  send:Transport = fetch,
) {
  let pending: (Request & { state:string; tabKey?:string; verifier:string }) | undefined;
  let verified: (SettingsWitness & { confirmation:string }) | undefined;
  let generation = 0;
  function matches(request:Request, proof:BrowserProof) {
    proof.assertCurrent();
    return isExpectedOwner(proof) && proof.ownerRef === request.ownerRef
      && proof.sessionBinding === request.sessionBinding && Date.now() < request.deadlineMs;
  }
  return {
    isExpectedOwner, expectedDiscordOwnerId:scope.expectedDiscordOwnerId,
    start(transactionId:string, deadlineMs:number, proof:BrowserProof) {
      const request = { transactionId, deadlineMs, ownerRef:proof.ownerRef, sessionBinding:proof.sessionBinding };
      if (!matches(request,proof)) return null;
      generation++;
      verified = undefined;
      const state = nonce(), verifier = nonce();
      pending = { ...request, state, tabKey:proof.tabKey, verifier };
      const params = new URLSearchParams({
        client_id:scope.applicationId, redirect_uri:redirect, response_type:'code', scope:'identify',
        state, code_challenge_method:'S256', code_challenge:createHash('sha256').update(verifier).digest('base64url'),
      });
      return { url:'https://discord.com/oauth2/authorize?' + params };
    },
    async exchange(state:string, code:string, proof:BrowserProof) {
      const request = pending;
      if (!request || request.state !== state || request.tabKey !== proof.tabKey || !matches(request,proof)) return null;
      pending = undefined;
      const attempt = generation;
      try {
        const signal = AbortSignal.timeout(Math.min(10000, request.deadlineMs-Date.now()));
        const token = await send('https://discord.com/api/oauth2/token', {
          method:'POST', signal, redirect:'error',
          body:new URLSearchParams({ grant_type:'authorization_code', code, client_id:scope.applicationId,
            redirect_uri:redirect, code_verifier:request.verifier }),
        });
        if (!token.ok) return null;
        const data = z.object({ token_type:z.literal('Bearer'), scope:z.literal('identify'),
          access_token:z.string().min(1).max(4096) }).parse(await token.json());
        const response = await send(api+'/oauth2/@me', {
          signal, redirect:'error', headers:{ Authorization:'Bearer '+data.access_token },
        });
        if (!response.ok) return null;
        const identity = z.object({ application:z.object({id:z.literal(scope.applicationId)}),
          user:z.object({id:z.literal(scope.expectedDiscordOwnerId)}), scopes:z.tuple([z.literal('identify')]) }).parse(await response.json());
        if (attempt !== generation || !matches(request,proof)) return null;
        const verifiedAtMs = Date.now(), confirmation = nonce();
        const validUntilMs = Math.min(request.deadlineMs,verifiedAtMs+60000);
        const { transactionId, deadlineMs, ownerRef, sessionBinding } = request;
        verified = { transactionId, deadlineMs, ownerRef, sessionBinding, confirmation,
          verifiedAtMs, validUntilMs, applicationId:identity.application.id, discordUserId:identity.user.id };
        return { transactionId, confirmation, validUntilMs };
      } catch { return null; }
    },
    consume(transactionId:string, proof:BrowserProof) {
      const result = verified;
      if (!result || result.transactionId !== transactionId || result.confirmation !== proof.confirmation
        || !matches(result,proof) || Date.now() >= result.validUntilMs) return;
      verified = undefined;
      return result;
    },
  };
}
