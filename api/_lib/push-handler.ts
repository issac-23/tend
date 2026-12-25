import { MAX_PUSH_BODY_BYTES } from './config.js'
import { bearerToken, isValidKey, parseKeys } from './auth.js'
import { json, type ApiRequest, type ApiResponse } from './handler.js'
import { runReminders, subscriptionSchema, type PushSender, type PushStore } from './push.js'
import type { TaskStore } from './store.js'

type Env = Record<string, string | undefined>

export interface PushDeps {
  env: Env
  getTasks: () => TaskStore | null
  getSubs: () => PushStore | null
  /** Null when the VAPID keys are not configured. */
  getSender: () => PushSender | null
  now: () => number
}

function authorised(req: ApiRequest, env: Env): 'ok' | 'disabled' | 'denied' {
  const keys = parseKeys(env.DRIFT_SYNC_KEYS)
  if (keys.length === 0) return 'disabled'
  return isValidKey(bearerToken(req.headers.authorization), keys) ? 'ok' : 'denied'
}

const queryOf = (req: ApiRequest) => new URL(req.url ?? '/', 'http://localhost').searchParams

/**
 * GET    /api/push  public VAPID key (no auth; it is public by design)
 * POST   /api/push  { subscription }  store this device's subscription
 * DELETE /api/push  { endpoint }      remove it
 * Same device keys as /api/tasks.
 */
export async function handlePush(req: ApiRequest, deps: PushDeps): Promise<ApiResponse> {
  const method = req.method.toUpperCase()
  if (method === 'GET') return json(200, { key: deps.env.VAPID_PUBLIC_KEY || null })
  if (method !== 'POST' && method !== 'DELETE') return json(405, { error: 'method_not_allowed' }, { Allow: 'GET, POST, DELETE' })

  const auth = authorised(req, deps.env)
  if (auth === 'disabled') return json(503, { error: 'sync_disabled' })
  if (auth === 'denied') return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })

  const subs = deps.getSubs()
  if (!subs) return json(503, { error: 'storage_unavailable' })
  const raw = req.body ?? ''
  if (Buffer.byteLength(raw) > MAX_PUSH_BODY_BYTES) return json(413, { error: 'payload_too_large' })
  let body: unknown
  try {
    body = JSON.parse(raw)
  } catch {
    return json(400, { error: 'invalid_json' })
  }

  try {
    if (method === 'POST') {
      const parsed = subscriptionSchema.safeParse((body as { subscription?: unknown } | null)?.subscription)
      if (!parsed.success) return json(400, { error: 'invalid_subscription' })
      if (!(await subs.add(parsed.data))) return json(409, { error: 'too_many_subscriptions' })
      return json(200, { ok: true })
    }
    const endpoint = (body as { endpoint?: unknown } | null)?.endpoint
    if (typeof endpoint !== 'string') return json(400, { error: 'endpoint_required' })
    await subs.remove(endpoint)
    return json(200, { ok: true })
  } catch (e) {
    console.error('push storage_error', e instanceof Error ? `${e.name}: ${e.message}` : 'non-error thrown')
    return json(500, { error: 'storage_error' })
  }
}

/**
 * POST /api/push-send  called by a scheduler. Sends the open-task reminder when the local hour is
 * a reminder hour and nothing went out for it yet. `?force=1` skips the hour check and dedupe.
 */
export async function handlePushSend(req: ApiRequest, deps: PushDeps): Promise<ApiResponse> {
  const auth = authorised(req, deps.env)
  if (auth === 'disabled') return json(503, { error: 'sync_disabled' })
  if (auth === 'denied') return json(401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
  if (req.method.toUpperCase() !== 'POST') return json(405, { error: 'method_not_allowed' }, { Allow: 'POST' })

  const tasks = deps.getTasks()
  const subs = deps.getSubs()
  if (!tasks || !subs) return json(503, { error: 'storage_unavailable' })
  const send = deps.getSender()
  if (!send) return json(503, { error: 'push_not_configured' })

  try {
    const result = await runReminders({ env: deps.env, tasks, subs, send, now: deps.now }, queryOf(req).get('force') === '1')
    return json(200, result)
  } catch (e) {
    console.error('push storage_error', e instanceof Error ? `${e.name}: ${e.message}` : 'non-error thrown')
    return json(500, { error: 'storage_error' })
  }
}
