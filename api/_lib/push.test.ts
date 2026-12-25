// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { handlePush, handlePushSend, type PushDeps } from './push-handler.js'
import { localSlot, MemoryPushStore, remindHours, type PushSubscriptionJson } from './push.js'
import { MemoryTaskStore } from './store.js'
import { KEY_A, NOW, makeTask } from './helpers.test-util.js'

// 2026-06-01T12:00Z is 08:00 in New York (EDT); 13:00Z is 09:00.
const NINE_NY = Date.parse('2026-06-01T13:00:00.000Z')

const sub = (n = 1): PushSubscriptionJson => ({
  endpoint: `https://push.example/send/${n}`,
  keys: { p256dh: 'p'.repeat(20), auth: 'a'.repeat(10) },
})

function setup(over: { env?: Record<string, string | undefined>; now?: number; send?: PushDeps['getSender'] } = {}) {
  const tasks = new MemoryTaskStore()
  const subs = new MemoryPushStore()
  const sent: { endpoint: string; payload: string }[] = []
  const deps: PushDeps = {
    env: { DRIFT_SYNC_KEYS: KEY_A, VAPID_PUBLIC_KEY: 'pub-key', ...over.env },
    getTasks: () => tasks,
    getSubs: () => subs,
    getSender: over.send ?? (() => async (s, payload) => void sent.push({ endpoint: s.endpoint, payload })),
    now: () => over.now ?? NINE_NY,
  }
  return { deps, tasks, subs, sent }
}

const req = (method: string, opts: { key?: string | null; body?: unknown; url?: string } = {}) => ({
  method,
  headers: opts.key === null ? {} : { authorization: `Bearer ${opts.key ?? KEY_A}` },
  url: opts.url ?? '/api/push',
  body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
})

describe('time slots', () => {
  it('converts to the reminder timezone and builds a per-hour slot', () => {
    expect(localSlot(NINE_NY, 'America/New_York')).toEqual({ hour: 9, slot: '2026-06-01T09' })
    expect(localSlot(NOW, 'America/New_York').hour).toBe(8)
    expect(localSlot(NINE_NY, 'Not/AZone').hour).toBe(9) // bad tz falls back instead of throwing
  })
  it('parses REMIND_HOURS and ignores junk', () => {
    expect(remindHours({ REMIND_HOURS: '7, 20,99,x' })).toEqual([7, 20])
    expect(remindHours({})).toEqual([9, 13, 18])
    expect(remindHours({ REMIND_HOURS: 'x' })).toEqual([9, 13, 18])
  })
})

describe('subscribe', () => {
  it('serves the public key without auth', async () => {
    const { deps } = setup()
    const res = await handlePush(req('GET', { key: null }), deps)
    expect(JSON.parse(res.body)).toEqual({ key: 'pub-key' })
  })
  it('needs a device key to subscribe or unsubscribe', async () => {
    const { deps, subs } = setup()
    expect((await handlePush(req('POST', { key: 'wrong', body: { subscription: sub() } }), deps)).status).toBe(401)
    expect((await handlePush(req('POST', { key: null, body: { subscription: sub() } }), deps)).status).toBe(401)
    expect((await handlePush(req('POST', { body: { subscription: sub() } }), setup({ env: { DRIFT_SYNC_KEYS: '' } }).deps)).status).toBe(503)
    expect(await subs.list()).toHaveLength(0)
  })
  it('stores, replaces and removes by endpoint', async () => {
    const { deps, subs } = setup()
    expect((await handlePush(req('POST', { body: { subscription: sub(1) } }), deps)).status).toBe(200)
    expect((await handlePush(req('POST', { body: { subscription: sub(1) } }), deps)).status).toBe(200)
    expect(await subs.list()).toHaveLength(1)
    expect((await handlePush(req('DELETE', { body: { endpoint: sub(1).endpoint } }), deps)).status).toBe(200)
    expect(await subs.list()).toHaveLength(0)
  })
  it('rejects non-https endpoints, junk, and extra keys', async () => {
    const { deps } = setup()
    const bad = [{ ...sub(), endpoint: 'http://push.example/x' }, { endpoint: 'x' }, { ...sub(), extra: 1 }, null]
    for (const subscription of bad) {
      expect((await handlePush(req('POST', { body: { subscription } }), deps)).status).toBe(400)
    }
  })
  it('caps how many devices can subscribe', async () => {
    const { deps } = setup()
    for (let i = 0; i < 20; i++) await handlePush(req('POST', { body: { subscription: sub(i) } }), deps)
    expect((await handlePush(req('POST', { body: { subscription: sub(99) } }), deps)).status).toBe(409)
  })
})

describe('reminders', () => {
  const send = (deps: PushDeps, url = '/api/push-send') => handlePushSend(req('POST', { url }), deps)

  it('refuses without a device key', async () => {
    const { deps } = setup()
    expect((await handlePushSend(req('POST', { key: 'wrong', url: '/api/push-send' }), deps)).status).toBe(401)
  })

  it('sends once in a reminder hour with a count and titles, then not again', async () => {
    const { deps, tasks, subs, sent } = setup()
    await subs.add(sub())
    await tasks.merge([makeTask({ title: 'put milk away' }), makeTask({ title: 'clean up gift', status: 'pending' }), makeTask({ status: 'completed' })])
    const first = JSON.parse((await send(deps)).body)
    expect(first).toEqual({ sent: 1, open: 2 })
    const payload = JSON.parse(sent[0].payload)
    expect(payload.body).toContain('2 open')
    expect(payload.body).toContain('put milk away')
    expect(payload.url).toBe('/todo')
    expect(JSON.parse((await send(deps)).body)).toMatchObject({ sent: 0, why: 'already_sent' })
    expect(sent).toHaveLength(1)
  })

  it('reads the task list only until the reminder of the hour is out', async () => {
    const { deps, tasks, subs } = setup()
    await subs.add(sub())
    await tasks.merge([makeTask()])
    let reads = 0
    const getAll = tasks.getAll.bind(tasks)
    tasks.getAll = () => (reads++, getAll())
    for (let run = 0; run < 4; run++) await send(deps) // the scheduler's four runs in one hour
    expect(reads).toBe(1)
  })

  it('does not let a slow push service hold up the other devices', async () => {
    let release = () => {}
    const slow = new Promise<void>((resolve) => (release = resolve))
    const done: string[] = []
    const { deps, tasks, subs } = setup({
      send: () => async (s) => {
        if (s.endpoint.endsWith('/1')) await slow
        done.push(s.endpoint.slice(-1))
        if (done.length === 2) release()
      },
    })
    for (const n of [1, 2, 3]) await subs.add(sub(n))
    await tasks.merge([makeTask()])
    expect(JSON.parse((await send(deps)).body).sent).toBe(3)
    expect(done).toEqual(['2', '3', '1'])
  })

  it('stays quiet outside reminder hours, with nothing open, or with no devices', async () => {
    const off = setup({ now: NOW })
    await off.subs.add(sub())
    await off.tasks.merge([makeTask()])
    expect(JSON.parse((await send(off.deps)).body).why).toBe('not_a_reminder_hour')

    const none = setup()
    await none.subs.add(sub())
    await none.tasks.merge([makeTask({ status: 'completed' }), makeTask({ deletedAt: new Date(NOW).toISOString() })])
    expect(JSON.parse((await send(none.deps)).body).why).toBe('no_open_tasks')

    const nobody = setup()
    await nobody.tasks.merge([makeTask()])
    expect(JSON.parse((await send(nobody.deps)).body).why).toBe('no_subscriptions')
    expect(off.sent.length + none.sent.length + nobody.sent.length).toBe(0)
  })

  it('logs the error name and message, not the secret, when storage throws', async () => {
    const { deps } = setup()
    deps.getTasks = () => ({ getAll: async () => { throw new Error('redis down') } }) as never
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await send(deps)
    expect(res.status).toBe(500)
    expect(JSON.parse(res.body)).toEqual({ error: 'storage_error' })
    expect(spy).toHaveBeenCalledWith('push storage_error', 'Error: redis down')
    spy.mockRestore()
  })

  it('does not burn the hour when nothing was sent', async () => {
    const { deps, tasks, subs, sent } = setup()
    await subs.add(sub())
    await send(deps) // nothing open yet
    await tasks.merge([makeTask()])
    expect(JSON.parse((await send(deps)).body).sent).toBe(1)
    expect(sent).toHaveLength(1)
  })

  it('force skips the hour check and the dedupe', async () => {
    const { deps, tasks, subs, sent } = setup({ now: NOW })
    await subs.add(sub())
    await tasks.merge([makeTask()])
    await send(deps, '/api/push-send?force=1')
    await send(deps, '/api/push-send?force=1')
    expect(sent).toHaveLength(2)
  })

  it('drops gone subscriptions and survives other failures', async () => {
    const calls: string[] = []
    const { deps, tasks, subs } = setup({
      send: () => async (s) => {
        calls.push(s.endpoint)
        if (s.endpoint.endsWith('/1')) throw Object.assign(new Error('gone'), { statusCode: 410 })
        if (s.endpoint.endsWith('/2')) throw new Error('network')
      },
    })
    for (const n of [1, 2, 3]) await subs.add(sub(n))
    await tasks.merge([makeTask()])
    expect(JSON.parse((await send(deps)).body)).toEqual({ sent: 1, open: 1 })
    expect(calls).toHaveLength(3)
    expect((await subs.list()).map((s) => s.endpoint.slice(-1))).toEqual(['2', '3'])
  })

  it('503 when VAPID keys are missing', async () => {
    const { deps } = setup({ send: () => null })
    expect((await send(deps)).status).toBe(503)
  })
})
