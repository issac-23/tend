import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  allowedRedirect, createCode, getClient, passphraseAttempt, pkceMatches, registerClient, tokenRequest, verifyAccess, type KV,
} from '../../api/_lib/oauth';

function memKV(): KV & { m: Map<string, string> } {
  const m = new Map<string, string>();
  return {
    m,
    set: async (k, v) => void m.set(k, v),
    get: async (k) => m.get(k) ?? null,
    getdel: async (k) => { const v = m.get(k) ?? null; m.delete(k); return v; },
    incr: async (k) => { const n = Number(m.get(k) ?? 0) + 1; m.set(k, String(n)); return n; },
  };
}

const CB = 'https://claude.ai/api/mcp/auth_callback';
const verifier = 'a'.repeat(50);
const challenge = createHash('sha256').update(verifier).digest('base64url');

async function authorize(kv: KV) {
  const reg = await registerClient(kv, [CB]);
  if ('error' in reg) throw new Error(reg.error);
  const code = await createCode(kv, { clientId: reg.client_id, redirectUri: CB, challenge });
  return { clientId: reg.client_id, code };
}

describe('redirects and registration', () => {
  it('allows claude hosts and loopback only', () => {
    expect(allowedRedirect(CB)).toBe(true);
    expect(allowedRedirect('http://localhost:3000/cb')).toBe(true);
    expect(allowedRedirect('https://evil.example/cb')).toBe(false);
    expect(allowedRedirect('http://claude.ai/cb')).toBe(false);
    expect(allowedRedirect('https://claude.ai/cb#x')).toBe(false);
    expect(allowedRedirect('javascript:alert(1)')).toBe(false);
  });
  it('rejects bad registrations and stores good ones', async () => {
    const kv = memKV();
    expect(await registerClient(kv, ['https://evil.example/cb'])).toEqual({ error: 'invalid_redirect_uri' });
    const r = await registerClient(kv, [CB]);
    expect('client_id' in r && (await getClient(kv, r.client_id))?.redirect_uris).toEqual([CB]);
  });
  it('rate limits registration', async () => {
    const kv = memKV();
    let last: unknown;
    for (let i = 0; i < 21; i++) last = await registerClient(kv, [CB]);
    expect(last).toEqual({ error: 'rate_limited' });
  });
});

describe('PKCE', () => {
  it('matches only the right verifier', () => {
    expect(pkceMatches(verifier, challenge)).toBe(true);
    expect(pkceMatches('b'.repeat(50), challenge)).toBe(false);
    expect(pkceMatches('short', challenge)).toBe(false);
  });
});

describe('token flow', () => {
  it('exchanges a code once, then the access token works', async () => {
    const kv = memKV();
    const { clientId, code } = await authorize(kv);
    const p = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: CB, code_verifier: verifier };
    const t = await tokenRequest(kv, p);
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(await verifyAccess(kv, t.body.access_token)).toBe(true);
    expect(await verifyAccess(kv, 'x'.repeat(43))).toBe(false);
    expect(await tokenRequest(kv, p)).toEqual({ ok: false, error: 'invalid_grant' }); // replay
    for (const v of kv.m.values()) expect(v).not.toContain(t.body.access_token); // only hashes stored
    expect([...kv.m.keys()].some((k) => k.includes(t.body.access_token))).toBe(false);
  });

  it('rejects wrong verifier, client or redirect, and burns the code', async () => {
    for (const bad of [{ code_verifier: 'c'.repeat(50) }, { client_id: 'other' }, { redirect_uri: 'https://claude.ai/other' }]) {
      const kv = memKV();
      const { clientId, code } = await authorize(kv);
      const base = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: CB, code_verifier: verifier };
      expect(await tokenRequest(kv, { ...base, ...bad })).toMatchObject({ ok: false });
      expect(await tokenRequest(kv, base)).toEqual({ ok: false, error: 'invalid_grant' });
    }
  });

  it('rotates refresh tokens and refuses a reused or foreign one', async () => {
    const kv = memKV();
    const { clientId, code } = await authorize(kv);
    const t = await tokenRequest(kv, { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: CB, code_verifier: verifier });
    if (!t.ok) throw new Error('setup');
    const r1 = await tokenRequest(kv, { grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: clientId });
    expect(r1.ok).toBe(true);
    expect(await tokenRequest(kv, { grant_type: 'refresh_token', refresh_token: t.body.refresh_token, client_id: clientId })).toEqual({ ok: false, error: 'invalid_grant' });
    if (!r1.ok) return;
    expect(await tokenRequest(kv, { grant_type: 'refresh_token', refresh_token: r1.body.refresh_token, client_id: 'someone-else' })).toEqual({ ok: false, error: 'invalid_grant' });
  });

  it('rejects unknown grant types', async () => {
    expect(await tokenRequest(memKV(), { grant_type: 'password', client_id: 'x' })).toEqual({ ok: false, error: 'unsupported_grant_type' });
  });
});

describe('passphrase', () => {
  const want = 'correct horse battery';
  it('accepts the right one, counts failures, then locks', async () => {
    const kv = memKV();
    expect(await passphraseAttempt(kv, want, want)).toBe('ok');
    for (let i = 0; i < 5; i++) expect(await passphraseAttempt(kv, 'nope', want)).toBe('bad');
    expect(await passphraseAttempt(kv, want, want)).toBe('locked'); // even the right one
  });
  it('refuses to run with a missing or short passphrase', async () => {
    expect(await passphraseAttempt(memKV(), 'x', undefined)).toBe('unconfigured');
    expect(await passphraseAttempt(memKV(), 'short', 'short')).toBe('unconfigured');
  });
});
