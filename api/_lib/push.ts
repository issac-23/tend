import { z } from 'zod'
import {
  DEFAULT_REMIND_HOURS,
  DEFAULT_REMIND_TZ,
  MAX_PUSH_SUBS,
  PUSH_SLOT_TTL_SEC,
  PUSH_TITLES_SHOWN,
} from './config.js'
import type { TaskStore } from './store.js'

export const subscriptionSchema = z.strictObject({
  endpoint: z.url().refine((u) => u.startsWith('https://'), 'https only').max(1000),
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
})
export type PushSubscriptionJson = z.output<typeof subscriptionSchema>

export interface PushStore {
  list(): Promise<PushSubscriptionJson[]>
  /** Stores or replaces by endpoint. False when the cap is reached for a new endpoint. */
  add(sub: PushSubscriptionJson): Promise<boolean>
  remove(endpoint: string): Promise<void>
  /** True for exactly one caller per slot, so two overlapping runs can't both send. */
  claimSlot(slot: string, ttlSec: number): Promise<boolean>
  isClaimed(slot: string): Promise<boolean>
}

export class MemoryPushStore implements PushStore {
  subs = new Map<string, PushSubscriptionJson>()
  slots = new Set<string>()
  async list() {
    return [...this.subs.values()]
  }
  async add(sub: PushSubscriptionJson) {
    if (!this.subs.has(sub.endpoint) && this.subs.size >= MAX_PUSH_SUBS) return false
    this.subs.set(sub.endpoint, sub)
    return true
  }
  async remove(endpoint: string) {
    this.subs.delete(endpoint)
  }
  async claimSlot(slot: string) {
    if (this.slots.has(slot)) return false
    this.slots.add(slot)
    return true
  }
  async isClaimed(slot: string) {
    return this.slots.has(slot)
  }
}

/** Delivers one payload. Rejects with a statusCode (404/410 mean the subscription is gone). */
export type PushSender = (sub: PushSubscriptionJson, payload: string) => Promise<void>

type Env = Record<string, string | undefined>

export function remindHours(env: Env): number[] {
  const parsed = (env.REMIND_HOURS ?? '')
    .split(',')
    .map((h) => Number.parseInt(h.trim(), 10))
    .filter((h) => Number.isInteger(h) && h >= 0 && h <= 23)
  return parsed.length > 0 ? parsed : DEFAULT_REMIND_HOURS
}

/** The local date and hour in `tz` for a UTC time, e.g. { hour: 9, slot: '2026-06-01T09' }. */
export function localSlot(nowMs: number, tz: string): { hour: number; slot: string } {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(nowMs))
  } catch {
    return localSlot(nowMs, DEFAULT_REMIND_TZ) // a bad REMIND_TZ must not stop reminders
  }
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return { hour: Number(get('hour')), slot: `${get('year')}-${get('month')}-${get('day')}T${get('hour')}` }
}

export interface ReminderResult {
  sent: number
  open: number
  why?: 'not_a_reminder_hour' | 'already_sent' | 'no_open_tasks' | 'no_subscriptions'
}

export interface ReminderDeps {
  env: Env
  tasks: TaskStore
  subs: PushStore
  send: PushSender
  now: () => number
}

/** Sends the open-task reminder if this is a reminder hour and nothing went out for it yet. */
export async function runReminders(deps: ReminderDeps, force: boolean): Promise<ReminderResult> {
  const { hour, slot } = localSlot(deps.now(), deps.env.REMIND_TZ || DEFAULT_REMIND_TZ)
  if (!force && !remindHours(deps.env).includes(hour)) return { sent: 0, open: 0, why: 'not_a_reminder_hour' }

  // Most runs in a reminder hour come after the one that sent, so ask before reading every task.
  if (!force && (await deps.subs.isClaimed(slot))) return { sent: 0, open: 0, why: 'already_sent' }

  const open = (await deps.tasks.getAll()).filter(
    (t) => t.deletedAt === null && (t.status === 'todo' || t.status === 'pending'),
  )
  if (open.length === 0 && !force) return { sent: 0, open: 0, why: 'no_open_tasks' }

  const subs = await deps.subs.list()
  if (subs.length === 0) return { sent: 0, open: open.length, why: 'no_subscriptions' }

  // Claimed last, after the cheap checks, so a quiet run doesn't use up the hour.
  if (!force && !(await deps.subs.claimSlot(slot, PUSH_SLOT_TTL_SEC))) {
    return { sent: 0, open: open.length, why: 'already_sent' }
  }

  const shown = open.slice(0, PUSH_TITLES_SHOWN).map((t) => t.title).join(' · ')
  const payload = JSON.stringify({
    title: 'tend',
    body: open.length ? `${open.length} open: ${shown}` : 'No open tasks.',
    tag: 'tend-todo',
    url: '/todo',
  })

  let sent = 0
  // All at once, so one slow push service doesn't hold up the other devices.
  await Promise.all(
    subs.map(async (sub) => {
      try {
        await deps.send(sub, payload)
        sent++
      } catch (err) {
        const code = (err as { statusCode?: number }).statusCode
        if (code === 404 || code === 410) await deps.subs.remove(sub.endpoint)
      }
    }),
  )
  return { sent, open: open.length }
}
