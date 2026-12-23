import { describe, expect, it, mock } from 'bun:test';
import { GoogleAuthController } from './google-auth.controller';

function fixture({ existing = null as null | { id: string }, matching = null as null | { id: string; passwordHash?: string }, mismatch = false, verified = true } = {}) {
  const findUnique = mock(async () => existing);
  const create = mock(async (_args: unknown) => ({ id: 'new-user' }));
  const getToken = mock(async (_args: unknown) => ({ tokens: { id_token: 'test-token' } }));
  const controller = new GoogleAuthController(
    {} as never,
    { user: { findUnique, findFirst: async () => matching, create } } as never,
    { generateToken: async (user: { id: string }) => ({ access_token: user.id }) } as never,
  );
  Object.defineProperty(controller, 'options', { value: () => ({
    destination: new URL('https://example.test/auth/callback'),
    cookie: {},
    clientId: 'test-client',
    client: {
      getToken,
      verifyIdToken: async () => ({ getPayload: () => ({ sub: 'google-subject', email: 'Name@example.test', email_verified: verified }) }),
    },
  }) });
  const state = 's'.repeat(43);
  const verifier = 'v'.repeat(64);
  const redirect = mock((_status: number, url: string) => new URL(url));
  const run = () => controller.callback(
    { headers: { cookie: 'neon_google_oauth=' + state + '.' + verifier }, query: { state: mismatch ? 'other' : state, code: 'code' } } as never,
    { setHeader() {}, clearCookie() {}, redirect } as never,
  ) as unknown as Promise<URL>;
  return { run, create, getToken, findUnique, verifier };
}

describe('Google OAuth callback', () => {
  it('creates a new account and uses a fragment for the Neon session', async () => {
    const { run, create, getToken, verifier } = fixture();
    const url = await run();
    expect(getToken).toHaveBeenCalledWith({ code: 'code', codeVerifier: verifier });
    expect(create).toHaveBeenCalledWith({ data: expect.objectContaining({ googleId: 'google-subject', email: 'name@example.test' }) });
    expect(url.search).toBe('');
    expect(url.hash).toBe('#token=new-user');
  });

  it('reuses the account bound to the Google subject', async () => {
    const { run, create, findUnique } = fixture({ existing: { id: 'old-user' } });
    expect((await run()).hash).toBe('#token=old-user');
    expect(findUnique).toHaveBeenCalledWith({ where: { googleId: 'google-subject' } });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects a callback not initiated by this browser', async () => {
    const { run, getToken } = fixture({ mismatch: true });
    expect((await run()).searchParams.has('error')).toBe(true);
    expect(getToken).not.toHaveBeenCalled();
  });

  it('routes password accounts to email sign-in and other accounts to the sign-in options', async () => {
    const email = fixture({ matching: { id: 'email-user', passwordHash: 'fixture' } });
    const other = fixture({ matching: { id: 'other-user' } });
    expect((await email.run()).searchParams.get('error')).toBe('google_existing_email');
    expect((await other.run()).searchParams.get('error')).toBe('google_existing_account');
    expect(email.create).not.toHaveBeenCalled();
    expect(other.create).not.toHaveBeenCalled();
  });

  it('does not use unverified emails or silently link existing accounts', async () => {
    for (const params of [{ verified: false }, { matching: { id: 'existing-neon-user' } }]) {
      const { run, create } = fixture(params);
      expect((await run()).searchParams.has('error')).toBe(true);
      expect(create).not.toHaveBeenCalled();
    }
  });
});
