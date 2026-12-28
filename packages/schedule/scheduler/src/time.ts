/**
 * Pure due-time arithmetic for fixed and local calendar rules. The anchor of
 * an `every` rule is the first due moment, so recurrence is
 * `anchor + k·interval` for `k ≥ 0`.
 * @module @deepseek-ai/dsh-scheduler/time
 */

import { Cron, RRule, parseOffsetInstant } from '@deepseek-ai/dsh-util-time'
import { Temporal } from '@js-temporal/polyfill'
import { z } from 'zod'
import type { SchedulerRule } from './types.ts'

/** Named zones only. A fixed numeric offset cannot describe future clock changes. */
export const timeZoneSchema = z.string().max(128).regex(/^(?:UTC|[A-Za-z][\w.+-]*(?:\/[\w.+-]+)+)$/).refine((value) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}, { abort: true })

/** Monday is 1. All seven days represent a daily rule. */
export const weeklySchema = z.object({
  kind: z.literal('weekly'),
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine(days => new Set(days).size === days.length),
  time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  timeZone: timeZoneSchema,
})

type ExpressionRule = Extract<SchedulerRule, { kind: 'cron' | 'rrule' }>

/** DTSTART has second precision and resolves overlaps to the earlier instant.
 * Reject starts that would change when converted to that wall-clock format. */
function recurrence(rule: ExpressionRule): Cron | RRule | undefined {
  if (rule.kind === 'cron') {
    const result = Cron.parse(rule.expression, rule.timeZone)
    return result.kind === 'accepted' ? result.rule : undefined
  }
  const start = parseOffsetInstant(rule.start)
  if (start.kind === 'rejected' || start.epoch % 1000 !== 0) return undefined
  const local = Temporal.Instant.fromEpochMilliseconds(start.epoch).toZonedDateTimeISO(rule.timeZone).toPlainDateTime()
  if (local.toZonedDateTime(rule.timeZone).epochMilliseconds !== start.epoch) return undefined
  const basic = local.toString({ smallestUnit: 'second' }).replaceAll(/[-:]/g, '')
  const result = RRule.parse(`DTSTART;TZID=${rule.timeZone}:${basic}\nRRULE:${rule.expression}`, {
    rejectIneffectiveSetPositions: true,
  })
  return result.kind === 'accepted' ? result.rule : undefined
}

const expression = z.string().max(1024, { abort: true }).regex(/^[^\r\n]+$/, { abort: true }).trim()

/** Five numeric Vixie fields in an explicit zone. */
export const cronSchema = z.strictObject({
  kind: z.literal('cron'), expression, timeZone: timeZoneSchema,
}).refine(rule => recurrence(rule) !== undefined)

/** One bounded RFC 5545 rule body, with DTSTART supplied by start and timeZone. */
export const rruleSchema = z.strictObject({
  kind: z.literal('rrule'), expression, timeZone: timeZoneSchema, start: z.string().max(32),
}).refine(rule => recurrence(rule) !== undefined)

function expressionDue(rule: ExpressionRule, after: number): number | undefined {
  const next = recurrence(rule)?.next(after)
  return next === undefined ? undefined : Date.parse(next)
}

/** Search from the decision date, independent of downtime. Temporal chooses the
 * earlier overlap; round-trip the wall time to exclude missing occurrences. */
function weeklyDue(rule: Extract<SchedulerRule, { kind: 'weekly' }>, now: number, direction: 1 | -1): number {
  const time = Temporal.PlainTime.from(rule.time)
  let date = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(rule.timeZone).toPlainDate()
  for (;; date = date.add({ days: direction })) {
    if (!rule.weekdays.includes(date.dayOfWeek)) continue
    const local = date.toPlainDateTime(time)
    const zoned = local.toZonedDateTime(rule.timeZone)
    if (!zoned.toPlainDateTime().equals(local)) continue
    const instant = zoned.epochMilliseconds
    if (direction === 1 ? instant > now : instant <= now) return instant
  }
}

/** Minimum fixed recurrence interval. */
export const MIN_EVERY_INTERVAL_MS = 5 * 60_000

/** Maximum accepted prompt length in UTF-16 code units. */
export const MAX_PROMPT_LENGTH = 8_000

/** Maximum accepted one-shot delay in milliseconds (30 days). */
export const MAX_DELAY_MS = 30 * 24 * 60 * 60_000

/**
 * Parse one `at`/`anchor` instant.
 * @param value - RFC 3339 or naive local datetime string.
 * @returns epoch milliseconds, or `undefined` when unparseable.
 */
export function parseInstant(value: string): number | undefined {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * Compute the first due moment for one rule.
 * @param rule - validated rule.
 * @param createdAt - record creation epoch ms.
 * @returns the first due epoch ms, or `undefined` for an invalid instant or exhausted expression.
 */
export function initialDue(rule: SchedulerRule, createdAt: number): number | undefined {
  switch (rule.kind) {
    case 'after': return createdAt + rule.delayMs
    case 'at': return parseInstant(rule.at)
    case 'every': return parseInstant(rule.anchor)
    case 'weekly': return weeklyDue(rule, createdAt, 1)
    case 'cron':
    case 'rrule': return expressionDue(rule, createdAt)
  }
}

/**
 * Compute the next due moment after one dispatched due slot. Anchors are
 * ISO-normalized by {@link validateRule}, so `Date.parse` is total here; a
 * corrupted anchor surfaces as a non-integer next due at the durable read.
 * @param rule - validated rule.
 * @param lastDue - the due slot that was just dispatched.
 * @returns the next due epoch ms, or `undefined` when the rule is exhausted.
 */
export function subsequentDue(rule: SchedulerRule, lastDue: number): number | undefined {
  if (rule.kind === 'cron' || rule.kind === 'rrule') return expressionDue(rule, lastDue)
  if (rule.kind === 'weekly') return weeklyDue(rule, lastDue, 1)
  if (rule.kind !== 'every') return undefined
  const anchor = Date.parse(rule.anchor)
  const steps = Math.max(0, Math.floor((lastDue - anchor) / rule.intervalMs) + 1)
  return anchor + steps * rule.intervalMs
}

/**
 * Compute the first due moment strictly after a resume: a recurrence
 * moves to its next boundary past `now`, and a one-shot keeps its pending
 * moment only while that moment still lies ahead.
 * @param rule - validated rule.
 * @param pending - due moment the record held before it was paused.
 * @param now - resume epoch ms.
 * @returns the resumed due epoch ms, or `undefined` when no occurrence remains.
 */
export function resumedDue(rule: SchedulerRule, pending: number | undefined, now: number): number | undefined {
  if (rule.kind !== 'at' && rule.kind !== 'after') return subsequentDue(rule, now)
  return pending !== undefined && pending > now ? pending : undefined
}

/**
 * Advance one overdue recurring slot to its latest missed boundary, the
 * skip-to-latest missed policy; one-shot rules keep their slot.
 * @param rule - validated rule.
 * @param due - the due slot selected for dispatch.
 * @param now - current epoch ms.
 * @returns the effective due slot to record for this dispatch.
 */
export function latestMissedDue(rule: SchedulerRule, due: number, now: number): number {
  if (rule.kind === 'cron' || rule.kind === 'rrule') {
    const parsed = recurrence(rule)
    if (parsed === undefined || now <= due) return due
    return Date.parse(parsed.resolve(new Date(due).toISOString(), now).occurrenceAt)
  }
  if (rule.kind === 'weekly') return Math.max(due, weeklyDue(rule, now, -1))
  if (rule.kind !== 'every') return due
  const anchor = Date.parse(rule.anchor)
  const skipped = Math.floor((now - anchor) / rule.intervalMs)
  const latest = anchor + skipped * rule.intervalMs
  return latest > due ? latest : due
}

/** Structured rejection of one rule candidate. */
export class ScheduleRuleError extends Error {
  override readonly name = 'ScheduleRuleError'

}

/**
 * Validate one raw rule candidate and normalize it.
 * @param candidate - unvalidated rule.
 * @param createdAt - record creation epoch ms; the anchor for anchored recurrences.
 * @returns the validated rule and its first due moment.
 * @throws {@link ScheduleRuleError} with a stable reason for invalid input.
 */
export function validateRule(
  candidate: SchedulerRule,
  createdAt: number,
): { rule: SchedulerRule; due: number } {
  switch (candidate.kind) {
    case 'cron':
    case 'rrule': {
      const schema = candidate.kind === 'cron' ? cronSchema : rruleSchema
      const result = schema.safeParse(candidate)
      if (!result.success) throw new ScheduleRuleError(`invalid ${candidate.kind} rule`)
      const rule = result.data
      const due = expressionDue(rule, createdAt)
      if (due === undefined) throw new ScheduleRuleError(`${rule.kind} must have a future occurrence`)
      return { rule, due }
    }
    case 'after':
      if (!Number.isSafeInteger(candidate.delayMs) || candidate.delayMs <= 0 || candidate.delayMs > MAX_DELAY_MS) {
        throw new ScheduleRuleError('delay must be a positive duration of at most 30 days')
      }
      return { rule: candidate, due: createdAt + candidate.delayMs }
    case 'at': {
      if (candidate.timeZone !== undefined) {
        const { timeZone, at } = candidate
        if (!timeZoneSchema.safeParse(timeZone).success) throw new ScheduleRuleError('invalid time zone')
        if (/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,3})?)?$/.test(at)) {
          const local = Temporal.PlainDateTime.from(at)
          const zoned = local.toZonedDateTime(timeZone)
          if (!zoned.toPlainDateTime().equals(local)) throw new ScheduleRuleError('local time does not exist in this time zone')
          return { rule: { kind: 'at', at: new Date(zoned.epochMilliseconds).toISOString(), timeZone }, due: zoned.epochMilliseconds }
        }
        if (!at.endsWith('Z')) throw new ScheduleRuleError('expected local time or UTC instant')
      }
      const due = parseInstant(candidate.at)
      if (due === undefined) throw new ScheduleRuleError('run_at must be a parseable datetime')
      return { rule: { ...candidate, at: new Date(due).toISOString() }, due }
    }
    case 'weekly': {
      const result = weeklySchema.safeParse(candidate)
      if (!result.success) throw new ScheduleRuleError('expected HH:mm, an IANA time zone and unique ISO weekdays (1–7)')
      const rule = result.data
      rule.weekdays.sort((a, b) => a - b)
      return { rule, due: weeklyDue(rule, createdAt, 1) }
    }
    case 'every': {
      if (!Number.isSafeInteger(candidate.intervalMs)
        || candidate.intervalMs < MIN_EVERY_INTERVAL_MS
        || candidate.intervalMs > MAX_DELAY_MS) {
        throw new ScheduleRuleError('every_minutes must be an interval of at least 5 minutes and at most 30 days')
      }
      const anchor = parseInstant(candidate.anchor)
      if (anchor === undefined) throw new ScheduleRuleError('anchor must be a parseable datetime')
      return { rule: { kind: 'every', intervalMs: candidate.intervalMs, anchor: new Date(anchor).toISOString() }, due: anchor }
    }
  }
}
