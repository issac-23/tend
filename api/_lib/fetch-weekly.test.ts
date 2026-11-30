// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { toWeeklyNodeHandler } from './node.js'
import { MemoryWeeklyStore } from './weekly-store.js'
import { KEY_A, NOW, iso } from './helpers.test-util.js'

const SCRIPT = join(process.cwd(), 'scripts', 'fetch-weekly.mjs')
const MON = '2026-06-01'

let server: Server
let base: string
let dir: string
const store = new MemoryWeeklyStore()

beforeAll(async () => {
  server = createServer(
    toWeeklyNodeHandler({ env: { DRIFT_SYNC_KEYS: KEY_A }, getStore: () => store, now: () => NOW }),
  )
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  dir = mkdtempSync(join(tmpdir(), 'fetch-weekly-'))
  writeFileSync(join(dir, 'good.json'), JSON.stringify({ url: base, key: KEY_A }))
  writeFileSync(join(dir, 'badkey.json'), JSON.stringify({ url: base, key: 'not-the-key-0123' }))
  writeFileSync(join(dir, 'offline.json'), JSON.stringify({ url: 'http://127.0.0.1:1', key: KEY_A }))
  writeFileSync(join(dir, 'nokey.json'), JSON.stringify({ url: base }))
  await store.put({ weekStart: MON, summary: 'Week: 6/1/2026\n- B bed: 3/7 days', updatedAt: iso(-1000) })
})

afterAll(async () => {
  rmSync(dir, { recursive: true, force: true })
  await new Promise<void>((r) => server.close(() => r()))
})

function run(args: string[]) {
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH } }, (error, out, err) => {
      resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out, err })
    })
  })
}

describe('scripts/fetch-weekly.mjs', () => {
  it('prints the week as Markdown', async () => {
    const r = await run(['--key-file', join(dir, 'good.json'), '--week', MON])
    expect(r.code).toBe(0)
    expect(r.out).toContain(`# Habits, week of ${MON}`)
    expect(r.out).toContain('- B bed: 3/7 days')
    expect(r.out).not.toContain(KEY_A)
  })

  it('exits 3 on 404 (this is also what last week gives when nothing is stored for it)', async () => {
    const r = await run(['--key-file', join(dir, 'good.json'), '--week', '2026-05-25'])
    expect(r.code).toBe(3)
    expect(r.err).toContain('no summary stored')
    const dflt = await run(['--key-file', join(dir, 'good.json')])
    expect(dflt.code).toBe(3)
  })

  it('exits 2 on a rejected key without printing it', async () => {
    const r = await run(['--key-file', join(dir, 'badkey.json'), '--week', MON])
    expect(r.code).toBe(2)
    expect(r.err).toContain('rejected the key')
    expect(r.err + r.out).not.toContain('not-the-key-0123')
  })

  it('exits 4 when offline', async () => {
    const r = await run(['--key-file', join(dir, 'offline.json'), '--week', MON])
    expect(r.code).toBe(4)
    expect(r.err).toContain('offline')
  })

  it('exits 1 for setup and usage problems', async () => {
    expect((await run(['--key-file', join(dir, 'nokey.json')])).code).toBe(1)
    expect((await run(['--key-file', join(dir, 'missing.json')])).code).toBe(1)
    expect((await run(['--key-file', join(dir, 'good.json'), '--week', 'soon'])).code).toBe(1)
    expect((await run(['--bogus'])).code).toBe(1)
  })

  it('takes the url from --url over the file', async () => {
    const r = await run(['--key-file', join(dir, 'offline.json'), '--url', base, '--week', MON])
    expect(r.code).toBe(0)
  })
})
