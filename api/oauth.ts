import { createRedisKVFromEnv } from './_lib/oauth-redis.js'
import { toOauthNodeHandler } from './_lib/node.js'
import { createRedisStoreFromEnv } from './_lib/redis-store.js'
import type { KV } from './_lib/oauth.js'
import type { TaskStore } from './_lib/store.js'

let store: TaskStore | null | undefined
let kv: KV | null | undefined

export default toOauthNodeHandler({
  env: process.env,
  getStore: () => (store === undefined ? (store = createRedisStoreFromEnv(process.env)) : store),
  getKV: () => (kv === undefined ? (kv = createRedisKVFromEnv(process.env)) : kv),
  now: () => Date.now(),
})
