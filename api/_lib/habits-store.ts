import type { HabitDay, HabitList } from './habits-schema.js'

export interface HabitState {
  habits: HabitList | null
  days: HabitDay[]
}

export interface HabitStore {
  /**
   * Last-writer-wins, atomically: the list on `at`, each day on `updatedAt`, strictly
   * newer replaces and a tie keeps the stored copy. Then removes the days before
   * `oldest` and returns everything kept. With nothing to merge it is a plain read.
   */
  merge(habits: HabitList | null, days: HabitDay[], oldest: string): Promise<HabitState>
}

/** One stored day. The date comes first so the oldest days can be found from the field name. */
export const dayField = (d: HabitDay) => `${d.date}|${d.key}`

export const sortDays = (days: HabitDay[]) =>
  [...days].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key))

export class MemoryHabitStore implements HabitStore {
  private habits: HabitList | null = null
  private days = new Map<string, HabitDay>()

  async merge(habits: HabitList | null, days: HabitDay[], oldest: string) {
    // Yield first so concurrent callers really interleave; the body below has no await.
    await Promise.resolve()
    if (habits && (!this.habits || habits.at > this.habits.at)) this.habits = habits
    for (const day of days) {
      const stored = this.days.get(dayField(day))
      if (!stored || day.updatedAt > stored.updatedAt) this.days.set(dayField(day), day)
    }
    for (const [field, day] of this.days) if (day.date < oldest) this.days.delete(field)
    return { habits: this.habits, days: sortDays([...this.days.values()]) }
  }
}
