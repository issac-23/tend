import { describe, expect, it } from 'vitest'
import { generateVAPIDKeys } from 'web-push'
import { createWebPushSenderFromEnv } from './push-redis.js'

// Loads the real web-push library, which the handler tests replace with a fake.
describe('createWebPushSenderFromEnv', () => {
  it('builds a sender from real VAPID keys', () => {
    const { publicKey, privateKey } = generateVAPIDKeys()
    const sender = createWebPushSenderFromEnv({ VAPID_PUBLIC_KEY: publicKey, VAPID_PRIVATE_KEY: privateKey })
    expect(sender).not.toBeNull()
  })

  it('is null without VAPID keys', () => {
    expect(createWebPushSenderFromEnv({})).toBeNull()
  })
})
