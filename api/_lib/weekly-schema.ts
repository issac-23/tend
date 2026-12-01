import { z } from 'zod'
import { MAX_SUMMARY_BYTES } from './config.js'

/** Same fixed-width normalisation as tasks, so string comparison is chronological. */
const isoDate = z.iso.datetime().transform((s) => new Date(s).toISOString())

/** A real calendar date that falls on a Monday (UTC day numbering, the date has no zone). */
const mondayKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00.000Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s && d.getUTCDay() === 1
  }, 'weekStart must be a Monday (YYYY-MM-DD)')

export const weeklyRecordSchema = z.strictObject({
  weekStart: mondayKey,
  summary: z
    .string()
    .min(1)
    .refine((s) => Buffer.byteLength(s) <= MAX_SUMMARY_BYTES, `summary is over ${MAX_SUMMARY_BYTES} bytes`),
  updatedAt: isoDate,
})

export type WeeklyRecord = z.output<typeof weeklyRecordSchema>

/** Used for the ?week= query. */
export const weekQuerySchema = mondayKey
