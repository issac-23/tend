import { Redis } from '@upstash/redis'
import { HABITS_LIST_KEY, HABIT_DAYS_KEY } from './config.js'
import { habitDaySchema, habitListSchema, type HabitDay, type HabitList } from './habits-schema.js'
import { dayField, sortDays, type HabitStore } from './habits-store.js'
import { redisConfigFromEnv } from './redis-store.js'

/**
 * Atomic merge, trim and read in one Lua script (Upstash's REST API has no
 * WATCH/MULTI). Same rule as the tasks merge: replace only when strictly newer.
 *
 * ARGV: oldest date kept, list `at` ('' for no list), list JSON, then a field and
 * its JSON for each day. Fields must be unique (the handler sees to it). Replies
 * { { at, list }, day values }.
 */
export const HABITS_SCRIPT = `
local days, meta = KEYS[1], KEYS[2]
if ARGV[2] ~= '' then
  local at = redis.call('HGET', meta, 'at')
  if not at or ARGV[2] > at then redis.call('HSET', meta, 'at', ARGV[2], 'list', ARGV[3]) end
end
if #ARGV > 3 then
  local fields, wins = {}, {}
  for i = 4, #ARGV, 2 do fields[#fields + 1] = ARGV[i] end
  local cur = redis.call('HMGET', days, unpack(fields))
  for i, field in ipairs(fields) do
    local value = ARGV[3 + 2 * i]
    if not cur[i] or cjson.decode(value).updatedAt > cjson.decode(cur[i]).updatedAt then
      wins[#wins + 1] = field
      wins[#wins + 1] = value
    end
  end
  if #wins > 0 then redis.call('HSET', days, unpack(wins)) end
end
local old = {}
for _, field in ipairs(redis.call('HKEYS', days)) do
  if string.sub(field, 1, 10) < ARGV[1] then old[#old + 1] = field end
end
for from = 1, #old, 1000 do
  redis.call('HDEL', days, unpack(old, from, math.min(from + 999, #old)))
end
return { redis.call('HMGET', meta, 'at', 'list'), redis.call('HVALS', days) }
`

/** The call we use, so tests can pass a fake. */
export interface HabitsRedisLike {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>
}

function parseJson(raw: unknown): unknown {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return null
  }
}

export class RedisHabitStore implements HabitStore {
  private redis: HabitsRedisLike

  constructor(redis: HabitsRedisLike) {
    this.redis = redis
  }

  async merge(habits: HabitList | null, days: HabitDay[], oldest: string) {
    const reply = await this.redis.eval(
      HABITS_SCRIPT,
      [HABIT_DAYS_KEY, HABITS_LIST_KEY],
      [
        oldest,
        habits?.at ?? '',
        habits ? JSON.stringify(habits.list) : '',
        ...days.flatMap((d) => [dayField(d), JSON.stringify(d)]),
      ],
    )
    const [[at, list], values] = reply as [[unknown, unknown], unknown[]]
    return {
      habits: habitListSchema.safeParse({ at, list: parseJson(list) }).data ?? null,
      days: sortDays(values.flatMap((v) => habitDaySchema.safeParse(parseJson(v)).data ?? [])),
    }
  }
}

export function createRedisHabitStoreFromEnv(env: Record<string, string | undefined>): HabitStore | null {
  const config = redisConfigFromEnv(env)
  if (!config) return null
  const redis = new Redis({ ...config, automaticDeserialization: false })
  return new RedisHabitStore(redis as unknown as HabitsRedisLike)
}
