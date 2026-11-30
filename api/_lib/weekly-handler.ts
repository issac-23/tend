import { MAX_FUTURE_SKEW_MS, MAX_WEEKLY_BODY_BYTES, MAX_WEEK_AHEAD_DAYS } from './config.js'
import { bearerToken, isValidKey, parseKeys } from './auth.js'
import { json, type ApiRequest, type ApiResponse } from './handler.js'
import { weekQuerySchema, weeklyRecordSchema } from './weekly-schema.js'
import type { WeeklyStore } from './weekly-store.js'

export interface WeeklyHandlerDeps {
  env: Record<string, string | undefined>
  /** Null when storage is not configured. */
  getStore: () => WeeklyStore | null
  now: () => number
}

const ALLOW = 'GET, PUT, OPTIONS'

/** PUT stores one week's summary; GET reads one week (?week=) or the newest. */
export async function handleWeekly(req: ApiRequest, deps: WeeklyHandlerDeps): Promise<ApiResponse> {
  const keys = parseKeys(deps.env.DRIFT_SYNC_KEYS)
  if (keys.length === 0) return json(503, { error: 'sync_disabled' })

  const method = req.method.toUpperCase()
  if (method === 'OPTIONS') {
    return { status: 204, headers: { Allow: ALLOW, 'Cache-Control': 'no-store' }, body: '' }
  }

  if (!isValidKey(bearerToken(req.headers.authorization), keys)) {
    return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
  }

  if (method !== 'GET' && method !== 'PUT') {
    return json(405, { error: 'method_not_allowed' }, { Allow: ALLOW })
  }

  const store = deps.getStore()
  if (!store) return json(503, { error: 'storage_unavailable' })

  try {
    if (method === 'GET') {
      const week = new URL(req.url ?? '/', 'http://localhost').searchParams.get('week')
      let record
      if (week === null) {
        record = await store.newest()
      } else {
        const parsedWeek = weekQuerySchema.safeParse(week)
        if (!parsedWeek.success) return json(400, { error: 'invalid_week' })
        record = await store.get(parsedWeek.data)
      }
      return record ? json(200, record) : json(404, { error: 'not_found' })
    }

    const raw = req.body ?? ''
    if (Buffer.byteLength(raw) > MAX_WEEKLY_BODY_BYTES) return json(413, { error: 'payload_too_large' })

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch {
      return json(400, { error: 'invalid_json' })
    }

    const parsed = weeklyRecordSchema.safeParse(parsedJson)
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 10).map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }))
      return json(400, { error: 'invalid_body', issues })
    }
    const incoming = parsed.data

    // Same guards as tasks: a clock far ahead must not win every later write,
    // and a bogus far-future week must not push real weeks out of retention.
    if (Date.parse(incoming.updatedAt) > deps.now() + MAX_FUTURE_SKEW_MS) {
      return json(400, { error: 'updated_at_in_future' })
    }
    const lastWeek = new Date(deps.now() + MAX_WEEK_AHEAD_DAYS * 86_400_000).toISOString().slice(0, 10)
    if (incoming.weekStart > lastWeek) return json(400, { error: 'week_in_future' })

    const { record, applied } = await store.put(incoming)
    return json(200, { weekStart: incoming.weekStart, updatedAt: record?.updatedAt ?? null, applied })
  } catch {
    return json(500, { error: 'storage_error' })
  }
}
