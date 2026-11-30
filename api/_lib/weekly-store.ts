import { MAX_WEEKS } from './config.js'
import type { WeeklyRecord } from './weekly-schema.js'

export interface WeeklyStore {
  /**
   * Last-writer-wins on updatedAt (strictly newer replaces; a tie keeps the
   * stored copy), then trims to the newest MAX_WEEKS weeks, atomically.
   * Resolves with the record now stored for that week (null if the week was
   * too old to be kept) and whether the incoming copy was the one stored.
   */
  put(incoming: WeeklyRecord): Promise<{ record: WeeklyRecord | null; applied: boolean }>
  get(weekStart: string): Promise<WeeklyRecord | null>
  /** The record with the latest weekStart, or null when empty. */
  newest(): Promise<WeeklyRecord | null>
}

/** weekStart values are YYYY-MM-DD, so string order is chronological. */
export class MemoryWeeklyStore implements WeeklyStore {
  private records = new Map<string, WeeklyRecord>()

  async put(incoming: WeeklyRecord) {
    // Yield first so concurrent callers really interleave; the body below has no await.
    await Promise.resolve()
    const stored = this.records.get(incoming.weekStart)
    const applied = !stored || incoming.updatedAt > stored.updatedAt
    if (applied) this.records.set(incoming.weekStart, incoming)
    const keep = [...this.records.keys()].sort().slice(-MAX_WEEKS)
    for (const k of [...this.records.keys()]) if (!keep.includes(k)) this.records.delete(k)
    return { record: this.records.get(incoming.weekStart) ?? null, applied: applied && this.records.has(incoming.weekStart) }
  }

  async get(weekStart: string) {
    return this.records.get(weekStart) ?? null
  }

  async newest() {
    const latest = [...this.records.keys()].sort().at(-1)
    return latest === undefined ? null : (this.records.get(latest) ?? null)
  }
}
