// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { HABITS_LIST_KEY, HABIT_DAYS_KEPT, HABIT_DAYS_KEY, MAX_BATCH, MAX_BODY_BYTES, MAX_HABITS, MAX_HABIT_VALUE } from './config.js'
import { handleHabits, type HabitsHandlerDeps } from './habits-handler.js'
import { HABITS_SCRIPT, RedisHabitStore } from './habits-redis.js'
import { MemoryHabitStore, type HabitState, type HabitStore } from './habits-store.js'
import { KEY_A, KEY_B, NOW, iso } from './helpers.test-util.js'

// NOW is 2026-06-01 12:00 UTC.
const TODAY = '2026-06-01'
const dayOffset = (days: number) => new Date(NOW + days * 86_400_000).toISOString().slice(0, 10)

function deps(opts: { store?: HabitStore | null; keys?: string; now?: number } = {}): HabitsHandlerDeps {
  const store = opts.store === undefined ? new MemoryHabitStore() : opts.store
  return {
    env: { DRIFT_SYNC_KEYS: 'keys' in opts ? opts.keys : `${KEY_A},${KEY_B}` },
    getStore: () => store,
    now: () => opts.now ?? NOW,
  }
}

function call(d: HabitsHandlerDeps, method: string, opts: { key?: string | null; body?: unknown; rawBody?: string } = {}) {
  const headers: Record<string, string> = {}
  if (opts.key !== null) headers.authorization = `Bearer ${opts.key ?? KEY_A}`
  const body = opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body))
  return handleHabits({ method, headers, body, url: '/api/habits' }, d)
}

const item = (over: object = {}) => ({ key: 'h1', name: 'water', emoji: '💧', target: 8, unit: 'glasses', order: 0, ...over })
const day = (over: object = {}) => ({ key: 'h1', date: TODAY, value: 1, updatedAt: iso(-1000), ...over })
type Reply = HabitState & { serverTime: string }
const post = async (d: HabitsHandlerDeps, body: unknown, key = KEY_A): Promise<Reply> => {
  const res = await call(d, 'POST', { body, key })
  expect(res.status).toBe(200)
  return JSON.parse(res.body)
}
const get = async (d: HabitsHandlerDeps): Promise<Reply> => JSON.parse((await call(d, 'GET')).body)

describe('habits auth', () => {
  it('returns 503 for every request without keys, and when storage is not configured', async () => {
    for (const keys of [undefined, '', ' , ,']) {
      for (const method of ['GET', 'POST', 'OPTIONS', 'DELETE']) {
        expect((await call(deps({ keys }), method)).status).toBe(503)
      }
    }
    expect((await call(deps({ store: null }), 'GET')).status).toBe(503)
  })

  it('returns 401 for a missing or bad key and accepts any configured one', async () => {
    const d = deps()
    for (const key of [null, 'wrong', '']) {
      expect((await call(d, 'GET', { key })).status).toBe(401)
      expect((await call(d, 'POST', { key, body: {} })).status).toBe(401)
    }
    expect((await call(d, 'GET', { key: KEY_B })).status).toBe(200)
  })

  it('refuses other methods and sends no CORS headers', async () => {
    const opt = await call(deps(), 'OPTIONS', { key: null })
    expect(opt.status).toBe(204)
    expect(Object.keys(opt.headers).some((h) => h.toLowerCase().startsWith('access-control'))).toBe(false)
    expect((await call(deps(), 'PUT', { body: {} })).status).toBe(405)
    expect((await call(deps(), 'DELETE')).status).toBe(405)
  })

  it('returns 500 when storage fails', async () => {
    const store: HabitStore = { merge: async () => { throw new Error('down') } }
    expect((await call(deps({ store }), 'GET')).status).toBe(500)
  })
})

describe('habits validation', () => {
  const statusOf = async (body: unknown) => (await call(deps(), 'POST', { body })).status

  it('answers an empty store and an empty POST with the full shape', async () => {
    const empty = { habits: null, days: [], serverTime: iso() }
    expect(await get(deps())).toEqual(empty)
    expect(await post(deps(), {})).toEqual(empty)
  })

  it('rejects bad JSON, unknown keys and an oversized body', async () => {
    expect((await call(deps(), 'POST', { rawBody: '{nope' })).status).toBe(400)
    expect((await call(deps(), 'POST', { rawBody: 'x'.repeat(MAX_BODY_BYTES + 1) })).status).toBe(413)
    expect(await statusOf({ extra: 1 })).toBe(400)
    expect(await statusOf({ days: [day({ note: 'x' })] })).toBe(400)
    expect(await statusOf({ habits: { at: iso(), list: [item({ createdAt: iso() })] } })).toBe(400)
  })

  it('takes only real calendar dates, sane values and bounded batches', async () => {
    for (const date of ['2026-02-30', '2026-6-1', '20260601', '2026-06-01T00:00:00Z', '']) {
      expect(await statusOf({ days: [day({ date })] })).toBe(400)
    }
    for (const value of [-1, MAX_HABIT_VALUE + 1, '1', null]) {
      expect(await statusOf({ days: [day({ value })] })).toBe(400)
    }
    expect(await statusOf({ days: [day({ value: 0 }), day({ key: 'h2', value: 2.5 })] })).toBe(200)
    expect(await statusOf({ days: [day({ key: 'a|b' })] })).toBe(400)
    expect(await statusOf({ days: [day({ updatedAt: 'yesterday' })] })).toBe(400)
    expect(await statusOf({ days: Array.from({ length: MAX_BATCH + 1 }, () => day()) })).toBe(400)
  })

  it('bounds the list', async () => {
    const list = (n: number) => ({ habits: { at: iso(), list: Array.from({ length: n }, (_, i) => item({ key: `h${i}`, order: i })) } })
    expect(await statusOf(list(MAX_HABITS))).toBe(200)
    expect(await statusOf(list(MAX_HABITS + 1))).toBe(400)
    expect(await statusOf({ habits: { at: iso(), list: [item({ name: 'x'.repeat(201) })] } })).toBe(400)
  })
})

describe('habits merge', () => {
  it('replaces the list only with a strictly newer one', async () => {
    const d = deps()
    const named = (name: string, at: string) => ({ habits: { at, list: [item({ name })] } })
    await post(d, named('first', iso(-3000)))
    expect((await post(d, named('older', iso(-4000)))).habits?.list[0].name).toBe('first')
    expect((await post(d, named('tie', iso(-3000)))).habits?.list[0].name).toBe('first')
    expect((await post(d, named('newer', iso(-2000)))).habits).toEqual({ at: iso(-2000), list: [item({ name: 'newer' })] })
    expect((await get(d)).habits?.list[0].name).toBe('newer')
    expect((await post(d, { habits: { at: iso(-1000), list: [] } })).habits).toEqual({ at: iso(-1000), list: [] })
  })

  it('merges days per key and date, strictly newer wins, and keeps a 0', async () => {
    const d = deps()
    await post(d, { days: [day({ updatedAt: iso(-3000) }), day({ key: 'h2', value: 5 })] })
    expect((await post(d, { days: [day({ value: 9, updatedAt: iso(-3000) })] })).days[0].value).toBe(1)
    expect((await post(d, { days: [day({ value: 9, updatedAt: iso(-4000) })] })).days[0].value).toBe(1)
    const out = await post(d, { days: [day({ value: 0, updatedAt: iso(-2000) })] })
    expect(out.days).toEqual([day({ value: 0, updatedAt: iso(-2000) }), day({ key: 'h2', value: 5 })])
    expect((await get(d)).days).toEqual(out.days)
  })

  it('keeps the newest of a day repeated in one batch', async () => {
    const out = await post(deps(), { days: [day({ value: 2 }), day({ value: 1, updatedAt: iso(-2000) })] })
    expect(out.days).toEqual([day({ value: 2 })])
  })

  it('skips a list or day dated over 5 minutes ahead and merges the rest', async () => {
    const out = await post(deps(), {
      habits: { at: iso(6 * 60_000), list: [item()] },
      days: [day({ updatedAt: iso(6 * 60_000) }), day({ key: 'h2', updatedAt: iso(4 * 60_000) }), day({ key: 'h3', date: dayOffset(2) }), day({ key: 'h4', date: dayOffset(1) })],
    })
    expect(out.habits).toBeNull()
    expect(out.days.map((x) => x.key)).toEqual(['h2', 'h4'])
  })

  it('drops days older than the kept window, on arrival and as time passes', async () => {
    const store = new MemoryHabitStore()
    const out = await post(deps({ store }), {
      days: [day({ date: dayOffset(-HABIT_DAYS_KEPT - 1) }), day({ date: dayOffset(-HABIT_DAYS_KEPT) }), day()],
    })
    expect(out.days.map((x) => x.date)).toEqual([dayOffset(-HABIT_DAYS_KEPT), TODAY])
    expect((await get(deps({ store, now: NOW + 86_400_000 }))).days.map((x) => x.date)).toEqual([TODAY])
  })

  it('loses nothing when two devices post at once', async () => {
    const d = deps()
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        post(d, { days: [day({ key: `own-${i}` }), day({ key: 'both', value: i, updatedAt: iso(-20_000 + i * 1000) })] }, i % 2 ? KEY_A : KEY_B),
      ),
    )
    const { days } = await get(d)
    expect(days).toHaveLength(21)
    expect(days.find((x) => x.key === 'both')?.value).toBe(19)
  })
})

describe('RedisHabitStore (fake client)', () => {
  it('sends one script call and parses its reply, skipping corrupt values', async () => {
    const calls: { script: string; keys: string[]; args: string[] }[] = []
    const store = new RedisHabitStore({
      eval: async (script, keys, args) => {
        calls.push({ script, keys, args })
        return [[iso(), JSON.stringify([item()])], [JSON.stringify(day()), '{broken']]
      },
    })
    const habits = { at: iso(), list: [item()] }
    expect(await store.merge(habits, [day()], '2026-04-01')).toEqual({ habits, days: [day()] })
    expect(calls).toEqual([
      {
        script: HABITS_SCRIPT,
        keys: [HABIT_DAYS_KEY, HABITS_LIST_KEY],
        args: ['2026-04-01', iso(), JSON.stringify([item()]), `${TODAY}|h1`, JSON.stringify(day())],
      },
    ])
  })

  it('reads an empty store as no list and no days', async () => {
    const calls: string[][] = []
    const store = new RedisHabitStore({ eval: async (_s, _k, args) => (calls.push(args), [[null, null], []]) })
    expect(await store.merge(null, [], '2026-04-01')).toEqual({ habits: null, days: [] })
    expect(calls).toEqual([['2026-04-01', '', '']])
  })

  it('the script compares strictly and trims in the same call', () => {
    expect(HABITS_SCRIPT).toContain('ARGV[2] > at')
    expect(HABITS_SCRIPT).toContain('cjson.decode(value).updatedAt > cjson.decode(cur[i]).updatedAt')
    expect(HABITS_SCRIPT).toContain('string.sub(field, 1, 10) < ARGV[1]')
  })
})
