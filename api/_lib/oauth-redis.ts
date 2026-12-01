import { Redis } from '@upstash/redis'
import { redisConfigFromEnv } from './redis-store.js'
import type { KV } from './oauth.js'

/** INCR and the first EXPIRE in one script, so a failure between them can't leave a counter that never expires. */
const INCR_SCRIPT = `
local n = redis.call('INCR', KEYS[1])
if n == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return n
`

type Env = Record<string, string | undefined>

/** The OAuth state (clients, codes, tokens) lives in the same Redis as the tasks, under `oauth:` keys. */
export function createRedisKVFromEnv(env: Env): KV | null {
  const config = redisConfigFromEnv(env)
  if (!config) return null
  const redis = new Redis({ ...config, automaticDeserialization: false })
  return {
    async set(key, value, exSec) {
      await redis.set(key, value, { ex: exSec })
    },
    async get(key) {
      return ((await redis.get(key)) as string | null) ?? null
    },
    async getdel(key) {
      return ((await redis.getdel(key)) as string | null) ?? null
    },
    async incr(key, exSec) {
      return Number(await redis.eval(INCR_SCRIPT, [key], [String(exSec)]))
    },
  }
}
