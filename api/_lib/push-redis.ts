import { Redis } from '@upstash/redis'
import * as webpush from 'web-push'
import { MAX_PUSH_SUBS, PUSH_SUBS_HASH_KEY } from './config.js'
import { redisConfigFromEnv } from './redis-store.js'
import { subscriptionSchema, type PushSender, type PushStore, type PushSubscriptionJson } from './push.js'

type Env = Record<string, string | undefined>

export function createRedisPushStoreFromEnv(env: Env): PushStore | null {
  const config = redisConfigFromEnv(env)
  if (!config) return null
  const redis = new Redis({ ...config, automaticDeserialization: false })
  return {
    async list() {
      const raw = (await redis.hvals(PUSH_SUBS_HASH_KEY)) as unknown[]
      const out: PushSubscriptionJson[] = []
      for (const item of raw) {
        try {
          const parsed = subscriptionSchema.safeParse(typeof item === 'string' ? JSON.parse(item) : item)
          if (parsed.success) out.push(parsed.data)
        } catch {
          /* skip a corrupt entry */
        }
      }
      return out
    },
    async add(sub) {
      const exists = await redis.hexists(PUSH_SUBS_HASH_KEY, sub.endpoint)
      if (!exists && (await redis.hlen(PUSH_SUBS_HASH_KEY)) >= MAX_PUSH_SUBS) return false
      await redis.hset(PUSH_SUBS_HASH_KEY, { [sub.endpoint]: JSON.stringify(sub) })
      return true
    },
    async remove(endpoint) {
      await redis.hdel(PUSH_SUBS_HASH_KEY, endpoint)
    },
    async claimSlot(slot, ttlSec) {
      return (await redis.set(`drift:push-sent:${slot}`, '1', { nx: true, ex: ttlSec })) === 'OK'
    },
    async isClaimed(slot) {
      return (await redis.exists(`drift:push-sent:${slot}`)) === 1
    },
  }
}

/** Real delivery through web-push. Null when the VAPID keys are not set. */
export function createWebPushSenderFromEnv(env: Env): PushSender | null {
  const pub = env.VAPID_PUBLIC_KEY
  const priv = env.VAPID_PRIVATE_KEY
  if (!pub || !priv) return null
  webpush.setVapidDetails(env.VAPID_SUBJECT || 'mailto:admin@example.com', pub, priv)
  return async (sub, payload) => {
    await webpush.sendNotification(sub, payload, { TTL: 60 * 60 })
  }
}
