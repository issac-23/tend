import { toHabitsNodeHandler } from './_lib/node.js'
import { createRedisHabitStoreFromEnv } from './_lib/habits-redis.js'
import type { HabitStore } from './_lib/habits-store.js'

let store: HabitStore | null | undefined

export default toHabitsNodeHandler({
  env: process.env,
  getStore: () => (store === undefined ? (store = createRedisHabitStoreFromEnv(process.env)) : store),
  now: () => Date.now(),
})
