// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MAX_SUMMARY_BYTES, MAX_WEEKLY_BODY_BYTES, MAX_WEEKS, WEEKLY_HASH_KEY } from './config.js'
import { handleWeekly, type WeeklyHandlerDeps } from './weekly-handler.js'
import { PUT_WEEK_SCRIPT, RedisWeeklyStore, type WeeklyRedisLike } from './weekly-redis.js'
import { MemoryWeeklyStore, type WeeklyStore } from './weekly-store.js'
import { KEY_A, KEY_B, NOW, iso } from './helpers.test-util.js'

// NOW is Mon 2026-06-01 12:00 UTC.
const MON = '2026-06-01'
const mondayOffset = (weeks: number) =>
  new Date(Date.parse(`${MON}T00:00:00Z`) + weeks * 7 * 86_400_000).toISOString().slice(0, 10)

function deps(opts: { store?: WeeklyStore | null; keys?: string } = {}): WeeklyHandlerDeps {
  const store = opts.store === undefined ? new MemoryWeeklyStore() : opts.store
  return {
    env: { DRIFT_SYNC_KEYS: 'keys' in opts ? opts.keys : `${KEY_A},${KEY_B}` },
    getStore: () => store,
    now: () => NOW,
  }
}

function call(
  d: WeeklyHandlerDeps,
  method: string,
  opts: { key?: string | null; body?: unknown; rawBody?: string; url?: string } = {},
) {
  const headers: Record<string, string> = {}
  if (opts.key !== null) headers.authorization = `Bearer ${opts.key ?? KEY_A}`
  const body = opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body))
  return handleWeekly({ method, headers, body, url: opts.url ?? '/api/weekly' }, d)
}

const put = (d: WeeklyHandlerDeps, weekStart: string, summary: string, updatedAt = iso(-1000)) =>
  call(d, 'PUT', { body: { weekStart, summary, updatedAt } })
const get = (d: WeeklyHandlerDeps, week?: string) =>
  call(d, 'GET', { url: week ? `/api/weekly?week=${week}` : '/api/weekly' })

describe('weekly auth', () => {
  it('returns 503 for every request when DRIFT_SYNC_KEYS is missing or empty', async () => {
    for (const keys of [undefined, '', ' , ,']) {
      const d = deps({ keys })
      for (const method of ['GET', 'PUT', 'OPTIONS', 'DELETE']) {
        expect((await call(d, method)).status).toBe(503)
      }
    }
  })

  it('returns 401 for a missing or bad key', async () => {
    const d = deps()
    for (const key of [null, 'wrong', '']) {
      expect((await call(d, 'GET', { key })).status).toBe(401)
      expect((await call(d, 'PUT', { key, body: {} })).status).toBe(401)
    }
  })

  it('accepts any configured key, sends no CORS headers, and refuses other methods', async () => {
    const d = deps()
    expect((await call(d, 'GET', { key: KEY_B })).status).toBe(404)
    const opt = await call(d, 'OPTIONS', { key: null })
    expect(opt.status).toBe(204)
    expect(Object.keys(opt.headers).some((h) => h.toLowerCase().startsWith('access-control'))).toBe(false)
    expect((await call(d, 'POST', { body: {} })).status).toBe(405)
    expect((await call(d, 'DELETE')).status).toBe(405)
  })

  it('returns 503 when storage is not configured', async () => {
    expect((await call(deps({ store: null }), 'GET')).status).toBe(503)
  })
})

describe('weekly validation', () => {
  const body = { weekStart: MON, summary: 'hello', updatedAt: iso(-1000) }
  const bad = async (b: unknown) => (await call(deps(), 'PUT', { body: b })).status

  it('accepts a valid record', async () => {
    const res = await call(deps(), 'PUT', { body })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ weekStart: MON, updatedAt: body.updatedAt, applied: true })
  })

  it('rejects bad JSON, unknown keys, and missing fields', async () => {
    expect((await call(deps(), 'PUT', { rawBody: '{nope' })).status).toBe(400)
    expect(await bad({ ...body, extra: 1 })).toBe(400)
    expect(await bad({ weekStart: MON, summary: 'x' })).toBe(400)
    expect(await bad({ ...body, summary: '' })).toBe(400)
    expect(await bad({ ...body, updatedAt: 'yesterday' })).toBe(400)
  })

  it('rejects a weekStart that is not a Monday or not a real date', async () => {
    for (const weekStart of ['2026-06-02', '2026-05-31', '2026-02-30', '2026-6-1', '20260601']) {
      expect(await bad({ ...body, weekStart })).toBe(400)
    }
  })

  it('limits the summary to MAX_SUMMARY_BYTES, counted in bytes', async () => {
    expect(await bad({ ...body, summary: 'a'.repeat(MAX_SUMMARY_BYTES) })).toBe(200)
    expect(await bad({ ...body, summary: 'a'.repeat(MAX_SUMMARY_BYTES + 1) })).toBe(400)
    // 3 bytes each: 7000 characters is 21000 bytes
    expect(await bad({ ...body, summary: '€'.repeat(7000) })).toBe(400)
  })

  it('returns 413 for an oversized body', async () => {
    const res = await call(deps(), 'PUT', { rawBody: 'x'.repeat(MAX_WEEKLY_BODY_BYTES + 1) })
    expect(res.status).toBe(413)
  })

  it('rejects an updatedAt far ahead of the clock and a week far in the future', async () => {
    expect(await bad({ ...body, updatedAt: iso(10 * 60_000) })).toBe(400)
    expect(await bad({ ...body, updatedAt: iso(4 * 60_000) })).toBe(200)
    expect(await bad({ ...body, weekStart: mondayOffset(3) })).toBe(400)
    expect(await bad({ ...body, weekStart: mondayOffset(1) })).toBe(200)
  })

  it('normalises updatedAt to fixed-width ISO', async () => {
    const d = deps()
    await call(d, 'PUT', { body: { ...body, updatedAt: '2026-06-01T11:59:00Z' } })
    expect(JSON.parse((await get(d, MON)).body).updatedAt).toBe('2026-06-01T11:59:00.000Z')
  })
})

describe('weekly last-writer-wins', () => {
  it('replaces only on a strictly newer updatedAt', async () => {
    const d = deps()
    await put(d, MON, 'first', iso(-3000))
    const older = await put(d, MON, 'older', iso(-4000))
    expect(JSON.parse(older.body).applied).toBe(false)
    const tie = await put(d, MON, 'tie', iso(-3000))
    expect(JSON.parse(tie.body).applied).toBe(false)
    expect(JSON.parse((await get(d, MON)).body).summary).toBe('first')

    const newer = await put(d, MON, 'newer', iso(-2000))
    expect(JSON.parse(newer.body).applied).toBe(true)
    expect(JSON.parse((await get(d, MON)).body)).toEqual({ weekStart: MON, summary: 'newer', updatedAt: iso(-2000) })
  })

  it('keeps the newest of many simultaneous writes', async () => {
    const d = deps()
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => put(d, MON, `v${i}`, iso(-20_000 + i * 1000))),
    )
    expect(JSON.parse((await get(d, MON)).body).summary).toBe('v19')
  })
})

describe('weekly retention', () => {
  it('keeps only the newest 12 weeks', async () => {
    const d = deps()
    // Weeks -13 .. 0 relative to MON: 14 writes, oldest first.
    for (let w = -13; w <= 0; w++) await put(d, mondayOffset(w), `week ${w}`)
    expect((await get(d, mondayOffset(-13))).status).toBe(404)
    expect((await get(d, mondayOffset(-12))).status).toBe(404)
    for (let w = -11; w <= 0; w++) expect((await get(d, mondayOffset(w))).status).toBe(200)
    expect(MAX_WEEKS).toBe(12)
  })

  it('drops a write that is older than the 12 newest weeks', async () => {
    const d = deps()
    for (let w = -11; w <= 0; w++) await put(d, mondayOffset(w), `week ${w}`)
    const res = await put(d, mondayOffset(-20), 'ancient')
    expect(JSON.parse(res.body)).toEqual({ weekStart: mondayOffset(-20), updatedAt: null, applied: false })
    expect((await get(d, mondayOffset(-20))).status).toBe(404)
    expect((await get(d, mondayOffset(-11))).status).toBe(200)
  })
})

describe('weekly GET', () => {
  it('returns the newest record, or the one asked for', async () => {
    const d = deps()
    await put(d, mondayOffset(-2), 'two ago')
    await put(d, mondayOffset(0), 'now')
    await put(d, mondayOffset(-1), 'last')
    expect(JSON.parse((await get(d)).body).summary).toBe('now')
    expect(JSON.parse((await get(d, mondayOffset(-1))).body)).toMatchObject({ weekStart: mondayOffset(-1), summary: 'last' })
  })

  it('returns 404 when there is no record, and 400 for a bad week', async () => {
    const d = deps()
    expect((await get(d)).status).toBe(404)
    expect((await get(d, MON)).status).toBe(404)
    expect((await get(d, '2026-06-02')).status).toBe(400)
    expect((await get(d, 'junk')).status).toBe(400)
  })
})

describe('RedisWeeklyStore (fake client)', () => {
  it('runs the Lua script on one hash and parses its reply', async () => {
    const calls: { script: string; keys: string[]; args: string[] }[] = []
    const rec = { weekStart: MON, summary: 's', updatedAt: iso(-1000) }
    const fake: WeeklyRedisLike = {
      eval: async (script, keys, args) => {
        calls.push({ script, keys, args })
        return [1, JSON.stringify(rec)]
      },
      hget: async () => JSON.stringify(rec),
      hkeys: async () => ['2026-05-25', MON],
    }
    const store = new RedisWeeklyStore(fake)
    expect(await store.put(rec)).toEqual({ record: rec, applied: true })
    expect(calls[0].script).toBe(PUT_WEEK_SCRIPT)
    expect(calls[0].keys).toEqual([WEEKLY_HASH_KEY])
    expect(calls[0].args).toEqual([MON, JSON.stringify(rec), String(MAX_WEEKS)])
    expect(await store.newest()).toEqual(rec)
  })

  it('the script compares updatedAt strictly and trims in the same call', () => {
    expect(PUT_WEEK_SCRIPT).toContain('inc.updatedAt > stored.updatedAt')
    expect(PUT_WEEK_SCRIPT).toContain('HDEL')
    expect(PUT_WEEK_SCRIPT).toContain('table.sort')
  })

  it('treats a corrupt stored value as missing', async () => {
    const fake: WeeklyRedisLike = {
      eval: async () => [0, false],
      hget: async () => '{broken',
      hkeys: async () => [],
    }
    const store = new RedisWeeklyStore(fake)
    expect(await store.get(MON)).toBeNull()
    expect(await store.newest()).toBeNull()
  })
})

describe('weekly node adapter', () => {
  it('round-trips a PUT then GET with a query over real HTTP', async () => {
    const { createServer } = await import('node:http')
    const { toWeeklyNodeHandler } = await import('./node.js')
    const server = createServer(toWeeklyNodeHandler(deps()))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as import('node:net').AddressInfo
    const base = `http://127.0.0.1:${port}/api/weekly`
    const auth = { Authorization: `Bearer ${KEY_A}` }
    try {
      const rec = { weekStart: MON, summary: 'over http', updatedAt: iso(-1000) }
      const res = await fetch(base, { method: 'PUT', headers: auth, body: JSON.stringify(rec) })
      expect(res.status).toBe(200)
      expect(res.headers.get('access-control-allow-origin')).toBeNull()
      expect(await (await fetch(`${base}?week=${MON}`, { headers: auth })).json()).toEqual(rec)
      expect(await (await fetch(base, { headers: auth })).json()).toEqual(rec)
      expect((await fetch(base)).status).toBe(401)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })
})
