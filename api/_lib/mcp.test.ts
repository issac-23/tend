// @vitest-environment node
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { handleMcp, handleOauth, type McpDeps } from './mcp-handler.js'
import { handleRpc } from './mcp.js'
import { MemoryTaskStore } from './store.js'
import type { KV } from './oauth.js'
import type { ApiRequest } from './handler.js'
import { NOW, makeTask } from './helpers.test-util.js'

function memKV(): KV {
  const m = new Map<string, string>()
  return {
    set: async (k, v) => void m.set(k, v),
    get: async (k) => m.get(k) ?? null,
    getdel: async (k) => {
      const v = m.get(k) ?? null
      m.delete(k)
      return v
    },
    incr: async (k) => {
      const n = Number(m.get(k) ?? 0) + 1
      m.set(k, String(n))
      return n
    },
  }
}

const PASS = 'correct horse battery'
const CB = 'https://claude.ai/api/mcp/auth_callback'
const HOST = { host: 'tend.test' }

function makeDeps(over: Partial<McpDeps> = {}) {
  const store = new MemoryTaskStore()
  const kv = memKV()
  const deps: McpDeps = {
    env: { DRIFT_OAUTH_PASSPHRASE: PASS },
    getStore: () => store,
    getKV: () => kv,
    now: () => NOW,
    ...over,
  }
  return { deps, store, kv }
}

const form = (o: Record<string, string>) => new URLSearchParams(o).toString()
const FORM = { ...HOST, 'content-type': 'application/x-www-form-urlencoded' }
const JSONH = { ...HOST, 'content-type': 'application/json' }

const verifier = 'v'.repeat(60)
const challenge = createHash('sha256').update(verifier).digest('base64url')

/** Runs the whole connector handshake the way claude.ai would and returns an access token. */
async function connect(deps: McpDeps) {
  const reg = await handleOauth(
    { method: 'POST', headers: JSONH, url: '/api/oauth?action=register', body: JSON.stringify({ redirect_uris: [CB] }) },
    deps,
  )
  expect(reg.status).toBe(201)
  const clientId = JSON.parse(reg.body).client_id as string
  const q = { client_id: clientId, redirect_uri: CB, state: 'xyz', code_challenge: challenge, response_type: 'code', code_challenge_method: 'S256' }

  const page = await handleOauth({ method: 'GET', headers: HOST, url: `/api/oauth?action=authorize&${form(q)}` }, deps)
  expect(page.status).toBe(200)
  expect(page.body).toContain('type=password')

  const done = await handleOauth(
    { method: 'POST', headers: FORM, url: '/api/oauth?action=authorize', body: form({ ...q, passphrase: PASS }) },
    deps,
  )
  expect(done.status).toBe(302)
  const loc = new URL(done.headers.Location)
  expect(loc.origin + loc.pathname).toBe(CB)
  expect(loc.searchParams.get('state')).toBe('xyz')
  const code = loc.searchParams.get('code') as string

  const tok = await handleOauth(
    {
      method: 'POST',
      headers: FORM,
      url: '/api/oauth?action=token',
      body: form({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: CB, code_verifier: verifier }),
    },
    deps,
  )
  expect(tok.status).toBe(200)
  return { clientId, ...(JSON.parse(tok.body) as { access_token: string; refresh_token: string }) }
}

const rpc = (deps: McpDeps, token: string | null, msg: object): Promise<{ status: number; body: string; headers: Record<string, string> }> =>
  handleMcp(
    {
      method: 'POST',
      headers: { ...JSONH, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      url: '/api/mcp',
      body: JSON.stringify(msg),
    } satisfies ApiRequest,
    deps,
  )
const call = (deps: McpDeps, token: string, name: string, args: object) =>
  rpc(deps, token, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
const textOf = (res: { body: string }) => JSON.parse(res.body).result.content[0].text as string

describe('connector end to end', () => {
  it('handshake, then add two life tasks, list, and complete one', async () => {
    const { deps, store } = makeDeps()
    const { access_token: token } = await connect(deps)

    const init = await rpc(deps, token, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    expect(JSON.parse(init.body).result.protocolVersion).toBe('2025-06-18')
    expect((await rpc(deps, token, { jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202)
    const list = await rpc(deps, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(JSON.parse(list.body).result.tools.map((t: { name: string }) => t.name)).toEqual(['add_task', 'list_tasks', 'set_task_status'])

    await call(deps, token, 'add_task', { title: '  putting milk ' })
    await call(deps, token, 'add_task', { title: 'cleaning up gift', category: 'life' })
    const rows = textOf(await call(deps, token, 'list_tasks', { category: 'life' })).split('\n')
    expect(rows).toHaveLength(2)
    expect(rows.some((r) => r.endsWith('| life | todo | putting milk'))).toBe(true)

    const id = rows[0].split(' | ')[0]
    expect(textOf(await call(deps, token, 'set_task_status', { id, status: 'completed' }))).toContain('Updated')
    expect(textOf(await call(deps, token, 'list_tasks', {})).split('\n')).toHaveLength(1)
    expect((await store.getAll()).find((t) => t.id === id)?.status).toBe('completed')
  })

  it('completing a task whose stored updatedAt is in the future still wins', async () => {
    const { deps, store } = makeDeps()
    const { access_token: token } = await connect(deps)
    const ahead = makeTask({ updatedAt: new Date(NOW + 60_000).toISOString() })
    await store.merge([ahead])
    await call(deps, token, 'set_task_status', { id: ahead.id, status: 'completed' })
    expect((await store.getAll())[0].status).toBe('completed')
  })

  it('refresh rotates the token and the old access token still works until it expires', async () => {
    const { deps } = makeDeps()
    const first = await connect(deps)
    const res = await handleOauth(
      { method: 'POST', headers: FORM, url: '/api/oauth?action=token', body: form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: first.clientId }) },
      deps,
    )
    expect(res.status).toBe(200)
    const next = JSON.parse(res.body) as { access_token: string; refresh_token: string }
    expect(next.refresh_token).not.toBe(first.refresh_token)
    expect((await rpc(deps, next.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200)
    const replay = await handleOauth(
      { method: 'POST', headers: FORM, url: '/api/oauth?action=token', body: form({ grant_type: 'refresh_token', refresh_token: first.refresh_token, client_id: first.clientId }) },
      deps,
    )
    expect(replay.status).toBe(400)
  })
})

describe('access control', () => {
  it('401 with a discovery hint when there is no valid token', async () => {
    const { deps } = makeDeps()
    for (const token of [null, 'x'.repeat(43), 'short']) {
      const res = await rpc(deps, token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      expect(res.status).toBe(401)
      expect(res.headers['WWW-Authenticate']).toBe('Bearer resource_metadata="https://tend.test/.well-known/oauth-protected-resource"')
    }
  })

  it('503 when storage is not configured', async () => {
    const { deps } = makeDeps({ getKV: () => null })
    expect((await rpc(deps, 'x'.repeat(43), { id: 1, method: 'ping' })).status).toBe(503)
    expect((await handleOauth({ method: 'GET', headers: HOST, url: '/api/oauth?action=authorize' }, deps)).status).toBe(503)
  })

  it('rejects a wrong passphrase, and a login for an unregistered redirect', async () => {
    const { deps } = makeDeps()
    const reg = await handleOauth({ method: 'POST', headers: JSONH, url: '/api/oauth?action=register', body: JSON.stringify({ redirect_uris: [CB] }) }, deps)
    const clientId = JSON.parse(reg.body).client_id as string
    const q = { client_id: clientId, redirect_uri: CB, code_challenge: challenge }
    const bad = await handleOauth({ method: 'POST', headers: FORM, url: '/api/oauth?action=authorize', body: form({ ...q, passphrase: 'nope' }) }, deps)
    expect(bad.status).toBe(401)
    expect(bad.headers.Location).toBeUndefined()
    const elsewhere = await handleOauth(
      { method: 'POST', headers: FORM, url: '/api/oauth?action=authorize', body: form({ ...q, redirect_uri: 'https://evil.example/cb', passphrase: PASS }) },
      deps,
    )
    expect(elsewhere.status).toBe(400)
    expect(elsewhere.headers.Location).toBeUndefined()
  })

  it('a body field cannot choose the route', async () => {
    const { deps } = makeDeps()
    const res = await handleOauth({ method: 'POST', headers: FORM, url: '/api/oauth?action=nope', body: form({ action: 'register' }) }, deps)
    expect(res.status).toBe(404)
  })

  it('serves discovery metadata pointing at this origin', async () => {
    const { deps } = makeDeps()
    const as = JSON.parse((await handleOauth({ method: 'GET', headers: HOST, url: '/api/oauth?action=as-metadata' }, deps)).body)
    expect(as.token_endpoint).toBe('https://tend.test/api/oauth/token')
    expect(as.code_challenge_methods_supported).toEqual(['S256'])
    const pr = JSON.parse((await handleOauth({ method: 'GET', headers: HOST, url: '/api/oauth?action=pr-metadata' }, deps)).body)
    expect(pr.resource).toBe('https://tend.test/api/mcp')
  })
})

describe('tools', () => {
  it('reject bad input without writing, and have no delete', async () => {
    const store = new MemoryTaskStore()
    const run = (name: string, args: object) =>
      handleRpc({ id: 1, method: 'tools/call', params: { name, arguments: args } }, store, () => NOW) as Promise<{ result: { isError?: boolean } }>
    for (const args of [{ title: '' }, { title: 'x', category: 'nope' }, { title: 'x'.repeat(501) }, { title: 'x', status: 'gone' }]) {
      expect((await run('add_task', args)).result.isError).toBe(true)
    }
    expect((await run('set_task_status', { id: 'missing', status: 'completed' })).result.isError).toBe(true)
    expect((await run('delete_task', { id: 'x' })).result.isError).toBe(true)
    expect(await store.getAll()).toHaveLength(0)
  })

  it('does not show or change soft-deleted tasks', async () => {
    const store = new MemoryTaskStore()
    const gone = makeTask({ deletedAt: new Date(NOW - 1000).toISOString() })
    await store.merge([gone])
    const list = (await handleRpc({ id: 1, method: 'tools/call', params: { name: 'list_tasks', arguments: {} } }, store, () => NOW)) as { result: { content: { text: string }[] } }
    expect(list.result.content[0].text).toBe('No matching tasks.')
    const set = (await handleRpc({ id: 2, method: 'tools/call', params: { name: 'set_task_status', arguments: { id: gone.id, status: 'completed' } } }, store, () => NOW)) as { result: { isError?: boolean } }
    expect(set.result.isError).toBe(true)
  })

  it('unknown method is a JSON-RPC error', async () => {
    const r = (await handleRpc({ id: 3, method: 'nope' }, new MemoryTaskStore(), () => NOW)) as { error: { code: number } }
    expect(r.error.code).toBe(-32601)
  })
})
