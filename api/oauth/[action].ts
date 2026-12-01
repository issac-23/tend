import type { VercelRequest, VercelResponse } from '@vercel/node';
import { originOf, redisKV } from '../_lib/common';
import {
  createCode, DEFAULT_REDIRECT_HOSTS, getClient, passphraseAttempt, registerClient, tokenRequest,
} from '../_lib/oauth';

const hosts = () => process.env.OAUTH_REDIRECT_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean) ?? DEFAULT_REDIRECT_HOSTS;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const first = (v: unknown) => (Array.isArray(v) ? String(v[0]) : typeof v === 'string' ? v : '');

function page(res: VercelResponse, status: number, body: string) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res.status(status).send(
    `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>tend</title>` +
    `<style>body{font:16px system-ui;max-width:380px;margin:15vh auto;padding:0 16px;background:#111;color:#eee}input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin-top:10px;border-radius:10px;border:1px solid #444;background:#222;color:#eee}p{color:#aaa}</style>${body}`,
  );
}

type Q = { client_id: string; redirect_uri: string; state: string; code_challenge: string };

function form(q: Q, msg = '') {
  const hidden = Object.entries(q).map(([k, v]) => `<input type=hidden name="${k}" value="${esc(v)}">`).join('');
  return `<h2>Connect Claude to tend</h2><p>Enter your passphrase to let Claude read and add your tasks.</p>${msg ? `<p>${esc(msg)}</p>` : ''}` +
    `<form method=post>${hidden}<input type=password name=passphrase autocomplete=current-password autofocus required><button>Allow</button></form>`;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const action = first(req.query.action);
  const origin = originOf(req);
  try {
    if (action === 'pr-metadata') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.status(200).json({ resource: `${origin}/api/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'] });
    }
    if (action === 'as-metadata') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      return res.status(200).json({
        issuer: origin,
        authorization_endpoint: `${origin}/api/oauth/authorize`,
        token_endpoint: `${origin}/api/oauth/token`,
        registration_endpoint: `${origin}/api/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }

    if (action === 'register' || action === 'token') {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, authorization');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'OPTIONS') return res.status(204).end();
      if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (action === 'register') {
        const r = await registerClient(redisKV, body.redirect_uris, hosts());
        if ('error' in r) return res.status(r.error === 'rate_limited' ? 429 : 400).json({ error: r.error });
        return res.status(201).json({
          client_id: r.client_id, redirect_uris: r.redirect_uris, token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
        });
      }
      const t = await tokenRequest(redisKV, body);
      return t.ok ? res.status(200).json(t.body) : res.status(400).json({ error: t.error });
    }

    if (action === 'authorize') {
      const src = (req.method === 'POST' ? req.body : req.query) as Record<string, unknown>;
      const q: Q = {
        client_id: first(src?.client_id), redirect_uri: first(src?.redirect_uri),
        state: first(src?.state), code_challenge: first(src?.code_challenge),
      };
      const client = await getClient(redisKV, q.client_id);
      // Never redirect to an unregistered URI: show the error here instead.
      if (!client || !client.redirect_uris.includes(q.redirect_uri)) return page(res, 400, '<h2>Invalid request</h2><p>Unknown client or redirect.</p>');
      const back = (params: Record<string, string>) => {
        const u = new URL(q.redirect_uri);
        for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
        if (q.state) u.searchParams.set('state', q.state);
        return res.redirect(302, u.toString());
      };
      if (first(src?.response_type || 'code') !== 'code' || first(src?.code_challenge_method || 'S256') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)) {
        return back({ error: 'invalid_request' });
      }
      if (req.method === 'GET') return page(res, 200, form(q));
      if (req.method !== 'POST') return res.status(405).end();

      const result = await passphraseAttempt(redisKV, first(src?.passphrase), process.env.DRIFT_OAUTH_PASSPHRASE);
      if (result === 'unconfigured') return page(res, 503, '<h2>Not set up</h2><p>DRIFT_OAUTH_PASSPHRASE is missing or shorter than 12 characters.</p>');
      if (result === 'locked') return page(res, 429, '<h2>Too many attempts</h2><p>Try again in 15 minutes.</p>');
      if (result === 'bad') return page(res, 401, form(q, 'Wrong passphrase.'));
      const code = await createCode(redisKV, { clientId: q.client_id, redirectUri: q.redirect_uri, challenge: q.code_challenge });
      return back({ code });
    }
    return res.status(404).json({ error: 'not found' });
  } catch (e) {
    return res.status(500).json({ error: (e as Error).message });
  }
}
