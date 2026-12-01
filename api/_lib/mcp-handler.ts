import { json, type ApiRequest, type ApiResponse } from './handler.js'
import { handleRpc, type RpcMessage } from './mcp.js'
import {
  createCode,
  DEFAULT_REDIRECT_HOSTS,
  getClient,
  passphraseAttempt,
  registerClient,
  tokenRequest,
  verifyAccess,
  type KV,
} from './oauth.js'
import type { TaskStore } from './store.js'

type Env = Record<string, string | undefined>

export interface McpDeps {
  env: Env
  /** Null when storage is not configured. */
  getStore: () => TaskStore | null
  getKV: () => KV | null
  now: () => number
}

function originOf(req: ApiRequest, env: Env): string {
  if (env.PUBLIC_URL) return env.PUBLIC_URL.replace(/\/+$/, '')
  const host = req.headers['x-forwarded-host'] ?? req.headers.host
  return `https://${Array.isArray(host) ? host[0] : host}`
}

function redirectHosts(env: Env): string[] {
  const list = env.OAUTH_REDIRECT_HOSTS?.split(',').map((h) => h.trim()).filter(Boolean)
  return list && list.length > 0 ? list : DEFAULT_REDIRECT_HOSTS
}

// ---- MCP endpoint -------------------------------------------------------------------------

export async function handleMcp(req: ApiRequest, deps: McpDeps): Promise<ApiResponse> {
  const kv = deps.getKV()
  const store = deps.getStore()
  if (!kv || !store) return json(503, { error: 'storage_unavailable' })

  const header = req.headers.authorization
  const token = typeof header === 'string' ? /^Bearer +(\S+)$/i.exec(header.trim())?.[1] : undefined
  if (!(await verifyAccess(kv, token))) {
    return json(
      401,
      { error: 'unauthorized' },
      { 'WWW-Authenticate': `Bearer resource_metadata="${originOf(req, deps.env)}/.well-known/oauth-protected-resource"` },
    )
  }
  if (req.method.toUpperCase() !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST' })

  let body: unknown
  try {
    body = JSON.parse(req.body ?? '')
  } catch {
    return json(400, { error: 'invalid_json' })
  }
  const batch = Array.isArray(body) ? body : [body]
  if (batch.length > 20) return json(400, { error: 'batch_too_large' })
  const replies: Record<string, unknown>[] = []
  for (const m of batch) {
    if (typeof m !== 'object' || m === null) continue
    const r = await handleRpc(m as RpcMessage, store, deps.now)
    if (r) replies.push(r)
  }
  if (replies.length === 0) return { status: 202, headers: { 'Cache-Control': 'no-store' }, body: '' }
  return json(200, Array.isArray(body) ? replies : replies[0])
}

// ---- OAuth endpoints ----------------------------------------------------------------------

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function html(status: number, body: string): ApiResponse {
  return {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
    body:
      '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>tend</title>' +
      '<style>body{font:16px system-ui;max-width:380px;margin:15vh auto;padding:0 16px;background:#111;color:#eee}' +
      'input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin-top:10px;border-radius:10px;border:1px solid #444;background:#222;color:#eee}p{color:#aaa}</style>' +
      body,
  }
}

interface AuthParams {
  client_id: string
  redirect_uri: string
  state: string
  code_challenge: string
}

function loginForm(q: AuthParams, message = ''): string {
  const hidden = Object.entries(q)
    .map(([k, v]) => `<input type=hidden name="${k}" value="${esc(v)}">`)
    .join('')
  return (
    '<h2>Connect Claude to tend</h2><p>Enter your passphrase to let Claude read and add your tasks.</p>' +
    (message ? `<p>${esc(message)}</p>` : '') +
    `<form method=post>${hidden}<input type=password name=passphrase autocomplete=current-password autofocus required><button>Allow</button></form>`
  )
}

const CORS = { 'Access-Control-Allow-Origin': '*' }

function parseParams(req: ApiRequest): Record<string, string> {
  const out: Record<string, string> = {}
  const url = new URL(req.url ?? '/', 'http://localhost')
  for (const [k, v] of url.searchParams) out[k] = v
  const type = String(req.headers['content-type'] ?? '')
  if (req.body) {
    if (type.includes('application/json')) {
      try {
        const parsed: unknown = JSON.parse(req.body)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) if (typeof v === 'string') out[k] = v
        }
      } catch {
        /* treated as no body */
      }
    } else {
      for (const [k, v] of new URLSearchParams(req.body)) out[k] = v
    }
  }
  return out
}

/** Routes by `?action=` (vercel.json rewrites the public paths onto it). */
export async function handleOauth(req: ApiRequest, deps: McpDeps): Promise<ApiResponse> {
  const params = parseParams(req)
  // Only the URL decides the route; a body field must not be able to pick one.
  const action = new URL(req.url ?? '/', 'http://localhost').searchParams.get('action')
  const origin = originOf(req, deps.env)
  const method = req.method.toUpperCase()

  if (action === 'pr-metadata') {
    return json(200, { resource: `${origin}/api/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'] }, CORS)
  }
  if (action === 'as-metadata') {
    return json(
      200,
      {
        issuer: origin,
        authorization_endpoint: `${origin}/api/oauth/authorize`,
        token_endpoint: `${origin}/api/oauth/token`,
        registration_endpoint: `${origin}/api/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      },
      CORS,
    )
  }

  const kv = deps.getKV()
  if (!kv) return json(503, { error: 'storage_unavailable' })

  try {
    if (action === 'register' || action === 'token') {
      const cors = { ...CORS, 'Access-Control-Allow-Headers': 'content-type, authorization' }
      if (method === 'OPTIONS') return { status: 204, headers: { ...cors, 'Cache-Control': 'no-store' }, body: '' }
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST, OPTIONS' })
      if (action === 'register') {
        let uris: unknown
        try {
          uris = (JSON.parse(req.body ?? '{}') as { redirect_uris?: unknown }).redirect_uris
        } catch {
          return json(400, { error: 'invalid_client_metadata' }, cors)
        }
        const r = await registerClient(kv, uris, redirectHosts(deps.env))
        if ('error' in r) return json(r.error === 'rate_limited' ? 429 : 400, { error: r.error }, cors)
        return json(
          201,
          {
            client_id: r.client_id,
            redirect_uris: r.redirect_uris,
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
          },
          cors,
        )
      }
      const t = await tokenRequest(kv, params)
      return t.ok ? json(200, t.body, cors) : json(400, { error: t.error }, cors)
    }

    if (action === 'authorize') {
      const q: AuthParams = {
        client_id: params.client_id ?? '',
        redirect_uri: params.redirect_uri ?? '',
        state: params.state ?? '',
        code_challenge: params.code_challenge ?? '',
      }
      const client = await getClient(kv, q.client_id)
      // Never redirect to an unregistered URI: show the error here instead.
      if (!client || !client.redirect_uris.includes(q.redirect_uri)) {
        return html(400, '<h2>Invalid request</h2><p>Unknown client or redirect.</p>')
      }
      const back = (extra: Record<string, string>): ApiResponse => {
        const u = new URL(q.redirect_uri)
        for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v)
        if (q.state) u.searchParams.set('state', q.state)
        return { status: 302, headers: { Location: u.toString(), 'Cache-Control': 'no-store' }, body: '' }
      }
      if (
        (params.response_type ?? 'code') !== 'code' ||
        (params.code_challenge_method ?? 'S256') !== 'S256' ||
        !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge)
      ) {
        return back({ error: 'invalid_request' })
      }
      if (method === 'GET') return html(200, loginForm(q))
      if (method !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST' })

      const result = await passphraseAttempt(kv, params.passphrase, deps.env.DRIFT_OAUTH_PASSPHRASE)
      if (result === 'unconfigured') {
        return html(503, '<h2>Not set up</h2><p>DRIFT_OAUTH_PASSPHRASE is missing or shorter than 12 characters.</p>')
      }
      if (result === 'locked') return html(429, '<h2>Too many attempts</h2><p>Try again in 15 minutes.</p>')
      if (result === 'bad') return html(401, loginForm(q, 'Wrong passphrase.'))
      const code = await createCode(kv, { clientId: q.client_id, redirectUri: q.redirect_uri, challenge: q.code_challenge })
      return back({ code })
    }
    return json(404, { error: 'not_found' })
  } catch {
    return json(500, { error: 'storage_error' })
  }
}
