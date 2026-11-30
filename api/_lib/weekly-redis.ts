import { Redis } from '@upstash/redis'
import { MAX_WEEKS, WEEKLY_HASH_KEY } from './config.js'
import { redisConfigFromEnv } from './redis-store.js'
import { weeklyRecordSchema, type WeeklyRecord } from './weekly-schema.js'
import type { WeeklyStore } from './weekly-store.js'

/**
 * Atomic last-writer-wins write plus retention, in one Lua script (Upstash's
 * REST API has no WATCH/MULTI). Same rule as the tasks merge: replace only when
 * the incoming updatedAt is strictly newer. Then every week but the newest
 * MAX_WEEKS is removed (weekStart keys sort chronologically). Returns
 * {applied, stored}: applied is 1 when the incoming copy won and is still kept;
 * stored is the JSON now held for that week, or false when it was trimmed.
 */
export const PUT_WEEK_SCRIPT = `
local key = KEYS[1]
local week = ARGV[1]
local max = tonumber(ARGV[3])
local cur = redis.call('HGET', key, week)
local win = true
if cur then
  local stored = cjson.decode(cur)
  local inc = cjson.decode(ARGV[2])
  if not (inc.updatedAt > stored.updatedAt) then win = false end
end
if win then redis.call('HSET', key, week, ARGV[2]) end
local weeks = redis.call('HKEYS', key)
table.sort(weeks)
for i = 1, #weeks - max do redis.call('HDEL', key, weeks[i]) end
local now = redis.call('HGET', key, week)
local applied = 0
if win and now then applied = 1 end
return {applied, now or false}
`

/** The calls we use, so tests can pass a fake. */
export interface WeeklyRedisLike {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>
  hget(key: string, field: string): Promise<unknown>
  hkeys(key: string): Promise<unknown>
}

function parseRecord(raw: unknown): WeeklyRecord | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return null
    }
  }
  const parsed = weeklyRecordSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export class RedisWeeklyStore implements WeeklyStore {
  private redis: WeeklyRedisLike

  constructor(redis: WeeklyRedisLike) {
    this.redis = redis
  }

  async put(incoming: WeeklyRecord) {
    const out = await this.redis.eval(
      PUT_WEEK_SCRIPT,
      [WEEKLY_HASH_KEY],
      [incoming.weekStart, JSON.stringify(incoming), String(MAX_WEEKS)],
    )
    const [applied, stored] = Array.isArray(out) ? out : [0, null]
    return { record: parseRecord(stored), applied: Number(applied) === 1 }
  }

  async get(weekStart: string) {
    return parseRecord(await this.redis.hget(WEEKLY_HASH_KEY, weekStart))
  }

  async newest() {
    const keys = await this.redis.hkeys(WEEKLY_HASH_KEY)
    const latest = Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string').sort().at(-1) : undefined
    return latest === undefined ? null : this.get(latest)
  }
}

export function createRedisWeeklyStoreFromEnv(env: Record<string, string | undefined>): WeeklyStore | null {
  const config = redisConfigFromEnv(env)
  if (!config) return null
  const redis = new Redis({ ...config, automaticDeserialization: false })
  return new RedisWeeklyStore(redis as unknown as WeeklyRedisLike)
}
