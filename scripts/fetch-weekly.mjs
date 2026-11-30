#!/usr/bin/env node
// Fetches a week's habit summary from the private tend API and prints it as
// Markdown. Plain node, no dependencies. Never prints the key.
//
//   node scripts/fetch-weekly.mjs [--week YYYY-MM-DD] [--url URL] [--key-file FILE]
//
// url and key come from ~/.drift/sync.json ({ "url": ..., "key": ... }, the
// same file drift uses). Overrides: --key-file or DRIFT_SYNC_FILE for the file,
// --url or DRIFT_SYNC_URL for the address. Without --week it fetches last week
// (the Monday before this week's Monday, local time).
//
// Exit codes: 0 ok, 1 usage or setup problem, 2 key rejected (401),
// 3 no summary for that week (404), 4 offline or server error.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const TIMEOUT_MS = 15_000

class Exit extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// Throws instead of calling process.exit, so open sockets close normally
// (exiting with a connection still open can crash node on Windows).
function fail(code, message) {
  throw new Exit(code, message)
}

const pad = (n) => String(n).padStart(2, '0')
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/** Monday of the week before the one containing d, in local time. */
function lastWeekMonday(d = new Date()) {
  const back = (d.getDay() + 6) % 7 // days since Monday
  return dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - back - 7))
}

async function main() {
  let args
  try {
    args = parseArgs({
      options: {
        week: { type: 'string' },
        url: { type: 'string' },
        'key-file': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }).values
  } catch (err) {
    fail(1, `${err.message}. Try --help.`)
  }

  if (args.help) {
    console.log('Usage: node scripts/fetch-weekly.mjs [--week YYYY-MM-DD] [--url URL] [--key-file FILE]')
    return
  }

  const week = args.week ?? lastWeekMonday()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week)) fail(1, '--week must look like YYYY-MM-DD (a Monday)')

  const file = args['key-file'] ?? process.env.DRIFT_SYNC_FILE ?? join(homedir(), '.drift', 'sync.json')
  let settings = {}
  try {
    settings = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    fail(1, `could not read ${err.code === 'ENOENT' ? 'a file at' : 'valid JSON from'} ${file} (it needs "url" and "key")`)
  }

  const base = args.url ?? process.env.DRIFT_SYNC_URL ?? settings.url
  const key = typeof settings.key === 'string' ? settings.key.trim() : ''
  if (typeof base !== 'string' || !base) fail(1, `no url: set "url" in ${file} or pass --url`)
  if (!key) fail(1, `no key: set "key" in ${file}`)

  let endpoint
  try {
    endpoint = new URL(base)
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}/api/weekly`
    endpoint.search = new URLSearchParams({ week }).toString()
    endpoint.hash = ''
  } catch {
    fail(1, `the url in ${file} is not a valid address`)
  }
  if (endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    fail(1, 'url must be https (plain http only for this machine)')
  }

  let res
  try {
    res = await fetch(endpoint, {
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    fail(4, 'offline: could not reach the server (check the network and the url)')
  }

  if (res.status === 401) fail(2, 'the server rejected the key (401). Check "key" in sync.json against DRIFT_SYNC_KEYS.')
  if (res.status === 404) fail(3, `no summary stored for the week of ${week} (404). Was tend opened on the phone that week?`)
  if (res.status === 503) fail(4, 'sync is not configured on the server (503)')
  if (!res.ok) fail(4, `the server answered ${res.status}`)

  let record
  try {
    record = await res.json()
  } catch {
    fail(4, 'the server sent something that is not JSON')
  }
  if (!record || typeof record.summary !== 'string' || typeof record.weekStart !== 'string') {
    fail(4, 'the server reply was not a weekly record')
  }

  console.log(`# Habits, week of ${record.weekStart}`)
  console.log('')
  console.log(`Sent from tend at ${record.updatedAt}.`)
  console.log('')
  console.log(record.summary)
}

main().catch((err) => {
  if (err instanceof Exit) {
    console.error(`fetch-weekly: ${err.message}`)
    process.exitCode = err.code
  } else {
    console.error(`fetch-weekly: unexpected error: ${err.message}`)
    process.exitCode = 1
  }
})
