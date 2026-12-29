import { HABIT_DAYS_KEPT, MAX_BODY_BYTES, MAX_FUTURE_SKEW_MS, MAX_HABIT_DAYS_AHEAD } from './config.js'
import { bearerToken, isValidKey, parseKeys } from './auth.js'
import { json, type ApiRequest, type ApiResponse } from './handler.js'
import { habitsBodySchema, type HabitDay } from './habits-schema.js'
import { dayField, type HabitStore } from './habits-store.js'

export interface HabitsHandlerDeps {
  env: Record<string, string | undefined>
  /** Null when storage is not configured. */
  getStore: () => HabitStore | null
  now: () => number
}

const ALLOW = 'GET, POST, OPTIONS'

/** GET reads the habit list and the recent days; POST merges changes and returns the same. */
export async function handleHabits(req: ApiRequest, deps: HabitsHandlerDeps): Promise<ApiResponse> {
  const keys = parseKeys(deps.env.DRIFT_SYNC_KEYS)
  if (keys.length === 0) return json(503, { error: 'sync_disabled' })

  const method = req.method.toUpperCase()
  if (method === 'OPTIONS') {
    return { status: 204, headers: { Allow: ALLOW, 'Cache-Control': 'no-store' }, body: '' }
  }

  if (!isValidKey(bearerToken(req.headers.authorization), keys)) {
    return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
  }

  if (method !== 'GET' && method !== 'POST') {
    return json(405, { error: 'method_not_allowed' }, { Allow: ALLOW })
  }

  const store = deps.getStore()
  if (!store) return json(503, { error: 'storage_unavailable' })

  const now = deps.now()
  const serverTime = new Date(now).toISOString()
  const dayFromNow = (days: number) => new Date(now + days * 86_400_000).toISOString().slice(0, 10)
  const oldest = dayFromNow(-HABIT_DAYS_KEPT)

  try {
    if (method === 'GET') return json(200, { ...(await store.merge(null, [], oldest)), serverTime })

    const raw = req.body ?? ''
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: 'payload_too_large' })

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch {
      return json(400, { error: 'invalid_json' })
    }

    const parsed = habitsBodySchema.safeParse(parsedJson)
    if (!parsed.success) {
      const issues = parsed.error.issues.slice(0, 10).map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      }))
      return json(400, { error: 'invalid_body', issues })
    }

    // As with tasks, anything dated too far ahead is skipped, not the whole batch. The
    // caller sees it is missing from the reply. A far-future day would also never be trimmed.
    const inTime = (stamp: string) => Date.parse(stamp) <= now + MAX_FUTURE_SKEW_MS
    const newest = dayFromNow(MAX_HABIT_DAYS_AHEAD)
    const habits = parsed.data.habits && inTime(parsed.data.habits.at) ? parsed.data.habits : null
    const days = new Map<string, HabitDay>()
    for (const day of parsed.data.days ?? []) {
      if (!inTime(day.updatedAt) || day.date > newest) continue
      const other = days.get(dayField(day))
      if (!other || day.updatedAt > other.updatedAt) days.set(dayField(day), day)
    }
    return json(200, { ...(await store.merge(habits, [...days.values()], oldest)), serverTime })
  } catch {
    return json(500, { error: 'storage_error' })
  }
}
