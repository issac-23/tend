import { toWeeklyNodeHandler } from './_lib/node.js'
import { createRedisWeeklyStoreFromEnv } from './_lib/weekly-redis.js'
import type { WeeklyStore } from './_lib/weekly-store.js'

let store: WeeklyStore | null | undefined

export default toWeeklyNodeHandler({
  env: process.env,
  getStore: () => (store === undefined ? (store = createRedisWeeklyStoreFromEnv(process.env)) : store),
  now: () => Date.now(),
})
