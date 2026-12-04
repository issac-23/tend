import { toPushSendNodeHandler } from './_lib/node.js'
import { createRedisPushStoreFromEnv, createWebPushSenderFromEnv } from './_lib/push-redis.js'
import { createRedisStoreFromEnv } from './_lib/redis-store.js'
import type { PushSender, PushStore } from './_lib/push.js'
import type { TaskStore } from './_lib/store.js'

let tasks: TaskStore | null | undefined
let subs: PushStore | null | undefined
let sender: PushSender | null | undefined

export default toPushSendNodeHandler({
  env: process.env,
  getTasks: () => (tasks === undefined ? (tasks = createRedisStoreFromEnv(process.env)) : tasks),
  getSubs: () => (subs === undefined ? (subs = createRedisPushStoreFromEnv(process.env)) : subs),
  getSender: () => (sender === undefined ? (sender = createWebPushSenderFromEnv(process.env)) : sender),
  now: () => Date.now(),
})
