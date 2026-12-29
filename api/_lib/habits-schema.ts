import { z } from 'zod'
import {
  MAX_BATCH,
  MAX_HABITS,
  MAX_HABIT_EMOJI_LENGTH,
  MAX_HABIT_NAME_LENGTH,
  MAX_HABIT_UNIT_LENGTH,
  MAX_HABIT_VALUE,
} from './config.js'

/** Same fixed-width normalisation as tasks, so string comparison is chronological. */
const isoDate = z.iso.datetime().transform((s) => new Date(s).toISOString())
const habitKey = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)
const amount = z.number().min(0).max(MAX_HABIT_VALUE)

export const habitListSchema = z.strictObject({
  at: isoDate,
  list: z
    .array(
      z.strictObject({
        key: habitKey,
        name: z.string().max(MAX_HABIT_NAME_LENGTH),
        emoji: z.string().max(MAX_HABIT_EMOJI_LENGTH),
        target: amount,
        unit: z.string().max(MAX_HABIT_UNIT_LENGTH),
        order: z.int().min(0).max(MAX_HABITS),
      }),
    )
    .max(MAX_HABITS),
})

export const habitDaySchema = z.strictObject({
  key: habitKey,
  /** z.iso.date() refuses dates that do not exist, such as 2026-02-30. */
  date: z.iso.date(),
  value: amount,
  updatedAt: isoDate,
})

export const habitsBodySchema = z.strictObject({
  habits: habitListSchema.optional(),
  days: z.array(habitDaySchema).max(MAX_BATCH).optional(),
})

export type HabitList = z.output<typeof habitListSchema>
export type HabitDay = z.output<typeof habitDaySchema>
