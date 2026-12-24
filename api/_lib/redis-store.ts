import { Redis } from '@upstash/redis'
import { TASKS_HASH_KEY } from './config.js'
import { taskSchema, type Task } from './schema.js'
import { sortTasks } from './merge.js'
import type { TaskStore } from './store.js'

/**
 * Atomic merge. Upstash's REST API has no WATCH/MULTI, so the whole
 * read-compare-write runs inside one Lua script, which Redis executes without
 * interleaving any other command. Same rule as mergeTask: replace only when the
 * incoming updatedAt is strictly newer (fixed-width ISO strings compare
 * chronologically). Returns every stored value.
 *
 * Upstash bills every redis.call in a script, so a batch is one HMGET and one
 * HSET. Ids must be unique (reduceBatch sees to it), and unpack holds
 * MAX_BATCH id/value pairs well within Lua's stack limit.
 */
export const MERGE_SCRIPT = `
local key = KEYS[1]
if #ARGV > 0 then
  local ids, incoming, wins = {}, {}, {}
  for i = 1, #ARGV do
    incoming[i] = cjson.decode(ARGV[i])
    ids[i] = incoming[i].id
  end
  local cur = redis.call('HMGET', key, unpack(ids))
  for i, inc in ipairs(incoming) do
    if not cur[i] or inc.updatedAt > cjson.decode(cur[i]).updatedAt then
      wins[#wins + 1] = inc.id
      wins[#wins + 1] = ARGV[i]
    end
  end
  if #wins > 0 then redis.call('HSET', key, unpack(wins)) end
end
return redis.call('HVALS', key)
`

/** The two calls we use, so tests can pass a fake. */
export interface RedisLike {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>
  hvals(key: string): Promise<unknown>
}

/** Values may come back as strings or, if the client parsed them, as objects. */
export function parseValues(raw: unknown): Task[] {
  if (!Array.isArray(raw)) return []
  const tasks: Task[] = []
  for (const item of raw) {
    let value: unknown = item
    if (typeof item === 'string') {
      try {
        value = JSON.parse(item)
      } catch {
        continue
      }
    }
    const parsed = taskSchema.safeParse(value)
    if (parsed.success) tasks.push(parsed.data)
  }
  return sortTasks(tasks)
}

export class RedisTaskStore implements TaskStore {
  private redis: RedisLike

  constructor(redis: RedisLike) {
    this.redis = redis
  }

  async getAll(): Promise<Task[]> {
    return parseValues(await this.redis.hvals(TASKS_HASH_KEY))
  }

  async merge(incoming: Task[]): Promise<Task[]> {
    const args = incoming.map((t) => JSON.stringify(t))
    return parseValues(await this.redis.eval(MERGE_SCRIPT, [TASKS_HASH_KEY], args))
  }
}

type Env = Record<string, string | undefined>

/** Accepts the names the Vercel marketplace integration injects, either set. */
export function redisConfigFromEnv(env: Env): { url: string; token: string } | null {
  const pairs: [string | undefined, string | undefined][] = [
    [env.KV_REST_API_URL, env.KV_REST_API_TOKEN],
    [env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN],
  ]
  for (const [url, token] of pairs) if (url && token) return { url, token }
  return null
}

export function createRedisStoreFromEnv(env: Env): TaskStore | null {
  const config = redisConfigFromEnv(env)
  if (!config) return null
  // automaticDeserialization off: we store raw JSON strings and parse them ourselves.
  const redis = new Redis({ ...config, automaticDeserialization: false })
  return new RedisTaskStore(redis as unknown as RedisLike)
}
