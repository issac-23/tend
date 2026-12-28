import { Redis } from '@upstash/redis'
import { TASKS_HASH_KEY, TASKS_INDEX_KEY, TASKS_PAGE_SIZE, TASKS_REV_KEY } from './config.js'
import { taskSchema, type Task } from './schema.js'
import { sortTasks } from './merge.js'
import type { SyncPage, TaskStore } from './store.js'

/**
 * Atomic merge and read. Upstash's REST API has no WATCH/MULTI, so the whole
 * read-compare-write runs inside one Lua script, which Redis executes without
 * interleaving any other command. Same rule as mergeTask: replace only when the
 * incoming updatedAt is strictly newer (fixed-width ISO strings compare
 * chronologically).
 *
 * Every write gives each changed task its own revision in the index, so
 * `since` can ask for only what changed. Revisions come from the server, not
 * from updatedAt: a device that was offline pushes old stamps, and a time
 * cursor would miss them. They start at the clock in ms, so a wiped Redis
 * begins above any revision handed out before.
 *
 * ARGV: since ('' for every task), now in ms, page size, JSON array of extra
 * ids to return, then the tasks. Replies { revision, more, values }. Posted and
 * extra ids are always in the reply, but only the page moves the revision.
 *
 * Upstash bills every redis.call in a script, so a batch is one HMGET and one
 * HSET. Ids must be unique (reduceBatch sees to it), and unpack holds
 * MAX_BATCH id/value pairs well within Lua's stack limit.
 */
export const MERGE_SCRIPT = `
local key, index, revKey = KEYS[1], KEYS[2], KEYS[3]
local since, now, page = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local function int(n) return string.format('%.0f', n) end

-- Index every stored task again, with fresh revisions.
local function reindex(base)
  local ids = redis.call('HKEYS', key)
  redis.call('DEL', index)
  for from = 1, #ids, 1000 do
    local args = {}
    for i = from, math.min(from + 999, #ids) do
      args[#args + 1] = int(base + i)
      args[#args + 1] = ids[i]
    end
    redis.call('ZADD', index, unpack(args))
  end
  redis.call('SET', revKey, int(base + #ids))
  return base + #ids
end

-- The index key was evicted but the tasks survived: rebuild it before any
-- write or read, or a client with a since cursor would get empty pages.
if redis.call('EXISTS', index) == 0 and redis.call('HLEN', key) > 0 then
  reindex(math.max(now, tonumber(redis.call('GET', revKey) or 0)))
end

local posted, rev, previous = {}, nil, nil
if #ARGV > 4 then
  local ids, incoming, wins, changed = {}, {}, {}, {}
  for i = 5, #ARGV do
    local inc = cjson.decode(ARGV[i])
    ids[#ids + 1] = inc.id
    incoming[#incoming + 1] = inc
  end
  local cur = redis.call('HMGET', key, unpack(ids))
  for i, inc in ipairs(incoming) do
    posted[inc.id] = cur[i]
    if not cur[i] or inc.updatedAt > cjson.decode(cur[i]).updatedAt then
      posted[inc.id] = ARGV[i + 4]
      wins[#wins + 1] = inc.id
      wins[#wins + 1] = ARGV[i + 4]
      changed[#changed + 1] = inc.id
    end
  end
  if #changed > 0 then
    redis.call('HSET', key, unpack(wins))
    rev = tonumber(redis.call('INCRBY', revKey, int(#changed)))
    previous = rev - #changed
    if previous == 0 then
      rev = reindex(now) -- the first write since the index exists
    else
      local args = {}
      for i, id in ipairs(changed) do
        args[#args + 1] = int(previous + i)
        args[#args + 1] = id
      end
      redis.call('ZADD', index, unpack(args))
    end
  end
end

if not since then return { '', 0, redis.call('HVALS', key) } end

if since > 0 then
  rev = rev or tonumber(redis.call('GET', revKey) or 0)
  if since > rev then since = 0 end -- Redis was wiped or restored: start over
end
if since == 0 and redis.call('HLEN', key) ~= redis.call('ZCARD', index) then
  -- Tasks written before the index existed.
  reindex(math.max(now, tonumber(redis.call('GET', revKey) or 0)))
end

local ids, extra, more, last = {}, cjson.decode(ARGV[4]), 0, since
if since > 0 and since == previous then
  last = rev -- nothing but this batch changed, and it is returned below
else
  local rows = redis.call('ZRANGEBYSCORE', index, '(' .. int(since), '+inf', 'WITHSCORES', 'LIMIT', 0, page)
  for i = 1, #rows, 2 do
    ids[#ids + 1] = rows[i]
    posted[rows[i]] = nil
    last = tonumber(rows[i + 1])
  end
  if #ids == page then more = 1 end
end
local seen = {}
for _, id in ipairs(ids) do seen[id] = true end
for _, id in ipairs(extra) do if not seen[id] then ids[#ids + 1] = id end end
local values = {}
if #ids > 0 then values = redis.call('HMGET', key, unpack(ids)) end
for _, value in pairs(posted) do values[#values + 1] = value end
return { int(last), more, values }
`

/** The calls we use, so tests can pass a fake. */
export interface RedisLike {
  eval(script: string, keys: string[], args: string[]): Promise<unknown>
  hvals(key: string): Promise<unknown>
  get(key: string): Promise<unknown>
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
    return (await this.run(incoming, '', [])).tasks
  }

  async sync(incoming: Task[], since: number, extraIds: string[]): Promise<SyncPage> {
    // The common case, an idle device asking again: one GET instead of the script.
    if (since > 0 && incoming.length === 0 && extraIds.length === 0) {
      if (Number(await this.redis.get(TASKS_REV_KEY)) === since) return { tasks: [], rev: since, more: false }
    }
    return this.run(incoming, String(since), extraIds)
  }

  private async run(incoming: Task[], since: string, extraIds: string[]): Promise<SyncPage> {
    const reply = await this.redis.eval(
      MERGE_SCRIPT,
      [TASKS_HASH_KEY, TASKS_INDEX_KEY, TASKS_REV_KEY],
      [since, String(Date.now()), String(TASKS_PAGE_SIZE), JSON.stringify(extraIds), ...incoming.map((t) => JSON.stringify(t))],
    )
    const [rev, more, values] = reply as [unknown, unknown, unknown]
    return { tasks: parseValues(values), rev: Number(rev), more: Number(more) === 1 }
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
