// Single-user OAuth 2.1 for the MCP connector: dynamic client registration, authorization code
// with PKCE (S256 only), short-lived access tokens, rotating refresh tokens. Secrets are stored
// only as SHA-256 hashes. No Vercel or Redis imports, so it is unit-testable with an in-memory KV.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export interface KV {
  set(key: string, value: string, exSec: number): Promise<void>;
  get(key: string): Promise<string | null>;
  getdel(key: string): Promise<string | null>;
  incr(key: string, exSec: number): Promise<number>;
}

export const ACCESS_TTL = 60 * 60;
export const REFRESH_TTL = 60 * 60 * 24 * 60;
export const CODE_TTL = 5 * 60;
export const CLIENT_TTL = 60 * 60 * 24 * 90;
export const MAX_PASSPHRASE_FAILS = 5;
export const FAIL_WINDOW = 15 * 60;
export const MAX_REGISTRATIONS_PER_HOUR = 20;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const rand = () => randomBytes(32).toString('base64url');

/** Only these callback hosts (and loopback) may register, so a stranger's DCR can't phish you. */
export const DEFAULT_REDIRECT_HOSTS = ['claude.ai', 'claude.com'];

export function allowedRedirect(uri: unknown, hosts: string[] = DEFAULT_REDIRECT_HOSTS): boolean {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === 'https:') return hosts.includes(u.hostname);
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

export function pkceMatches(verifier: unknown, challenge: string): boolean {
  if (typeof verifier !== 'string' || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const want = createHash('sha256').update(verifier).digest('base64url');
  return want.length === challenge.length && timingSafeEqual(Buffer.from(want), Buffer.from(challenge));
}

export async function registerClient(kv: KV, redirectUris: unknown, hosts?: string[]) {
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 5 || !redirectUris.every((r) => allowedRedirect(r, hosts))) {
    return { error: 'invalid_redirect_uri' as const };
  }
  if ((await kv.incr('oauth:reg-rate', 3600)) > MAX_REGISTRATIONS_PER_HOUR) return { error: 'rate_limited' as const };
  const client_id = rand();
  await kv.set(`oauth:client:${client_id}`, JSON.stringify({ redirect_uris: redirectUris }), CLIENT_TTL);
  return { client_id, redirect_uris: redirectUris as string[] };
}

export async function getClient(kv: KV, id: unknown): Promise<{ redirect_uris: string[] } | null> {
  if (typeof id !== 'string' || id.length > 100) return null;
  const raw = await kv.get(`oauth:client:${id}`);
  return raw ? JSON.parse(raw) : null;
}

/** Constant-time passphrase check with a global lockout after repeated failures. */
export async function passphraseAttempt(kv: KV, input: unknown, want: string | undefined): Promise<'ok' | 'bad' | 'locked' | 'unconfigured'> {
  if (!want || want.length < 12) return 'unconfigured';
  const fails = Number((await kv.get('oauth:fails')) ?? 0);
  if (fails >= MAX_PASSPHRASE_FAILS) return 'locked';
  const a = createHash('sha256').update(String(input ?? '')).digest();
  const b = createHash('sha256').update(want).digest();
  if (timingSafeEqual(a, b)) return 'ok';
  await kv.incr('oauth:fails', FAIL_WINDOW);
  return 'bad';
}

export async function createCode(kv: KV, p: { clientId: string; redirectUri: string; challenge: string }) {
  const code = rand();
  await kv.set(`oauth:code:${sha(code)}`, JSON.stringify(p), CODE_TTL);
  return code;
}

async function issue(kv: KV, clientId: string) {
  const access = rand();
  const refresh = rand();
  await kv.set(`oauth:at:${sha(access)}`, clientId, ACCESS_TTL);
  await kv.set(`oauth:rt:${sha(refresh)}`, clientId, REFRESH_TTL);
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token: refresh };
}

type Params = Record<string, unknown>;
export type TokenResult =
  | { ok: true; body: Awaited<ReturnType<typeof issue>> }
  | { ok: false; error: 'invalid_grant' | 'invalid_request' | 'unsupported_grant_type' };

export async function tokenRequest(kv: KV, p: Params): Promise<TokenResult> {
  const clientId = typeof p.client_id === 'string' ? p.client_id : '';
  if (p.grant_type === 'authorization_code') {
    if (typeof p.code !== 'string' || !clientId) return { ok: false, error: 'invalid_request' };
    const raw = await kv.getdel(`oauth:code:${sha(p.code)}`); // single use, even on failure
    if (!raw) return { ok: false, error: 'invalid_grant' };
    const c = JSON.parse(raw) as { clientId: string; redirectUri: string; challenge: string };
    if (c.clientId !== clientId || c.redirectUri !== p.redirect_uri || !pkceMatches(p.code_verifier, c.challenge)) {
      return { ok: false, error: 'invalid_grant' };
    }
    return { ok: true, body: await issue(kv, clientId) };
  }
  if (p.grant_type === 'refresh_token') {
    if (typeof p.refresh_token !== 'string' || !clientId) return { ok: false, error: 'invalid_request' };
    const owner = await kv.getdel(`oauth:rt:${sha(p.refresh_token)}`); // rotation: old one dies
    if (!owner || owner !== clientId) return { ok: false, error: 'invalid_grant' };
    return { ok: true, body: await issue(kv, clientId) };
  }
  return { ok: false, error: 'unsupported_grant_type' };
}

export async function verifyAccess(kv: KV, token: unknown): Promise<boolean> {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return false;
  return (await kv.get(`oauth:at:${sha(token)}`)) !== null;
}
