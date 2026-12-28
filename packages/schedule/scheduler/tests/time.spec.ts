import { describe, expect, it } from 'vitest'
import {
  MAX_DELAY_MS,
  MIN_EVERY_INTERVAL_MS,
  ScheduleRuleError,
  cronSchema,
  initialDue,
  latestMissedDue,
  parseInstant,
  resumedDue,
  rruleSchema,
  subsequentDue,
  validateRule,
} from '@deepseek-ai/dsh-scheduler/src/time.ts'
import type { SchedulerRule } from '@deepseek-ai/dsh-scheduler/src/types.ts'

const CREATED = 1_700_000_000_000

describe('expression schedules', () => {
  const cron = { kind: 'cron', expression: '*/15 9-17 * * 1-5', timeZone: 'Asia/Shanghai' } as const
  const monday = Date.parse('2027-01-04T01:00Z')
  const daily = { kind: 'rrule', expression: 'FREQ=DAILY;COUNT=2', timeZone: 'America/New_York', start: '2026-03-07T07:30:00Z' } as const

  it('selects strictly future local minutes and seeks across downtime in both directions', () => {
    const quarter = 15 * 60_000
    expect(validateRule(cron, monday).due).toBe(monday + quarter)
    expect(initialDue(cron, monday - 1)).toBe(monday)
    expect(resumedDue(cron, CREATED, monday)).toBe(monday + quarter)
    expect(latestMissedDue(cron, CREATED, monday + 1)).toBe(monday)
  })

  it('counts actual local occurrences across a spring gap and stops at exhaustion', () => {
    const first = Date.parse(daily.start)
    const last = Date.parse('2026-03-09T06:30Z')
    expect(validateRule(daily, first - 1).due).toBe(first)
    expect(initialDue(daily, first)).toBe(last)
    expect(subsequentDue(daily, last)).toBeUndefined()
    expect(resumedDue(daily, first, last)).toBeUndefined()
    expect(latestMissedDue(daily, first, monday)).toBe(last)
    expect(() => validateRule(daily, last)).toThrow(ScheduleRuleError)
  })

  it('selects the earlier overlap once and never moves behind a committed slot', () => {
    const early = Date.parse('2026-11-01T05:30Z')
    const next = Date.parse('2026-11-02T06:30Z')
    for (const rule of [
      { ...cron, expression: '30 1 * * *', timeZone: daily.timeZone },
      { ...daily, start: '2026-11-01T01:30:00-04:00' },
    ]) {
      expect(initialDue(rule, early - 1)).toBe(early)
      expect(subsequentDue(rule, early)).toBe(next)
      expect(latestMissedDue(rule, early, early)).toBe(early)
      expect(latestMissedDue(rule, early, early + 3_600_000)).toBe(early)
    }
  })

  it('skips nonexistent cron times and rejects impossible dates', () => {
    const rule = { ...cron, timeZone: daily.timeZone, expression: '30 2 * * *' }
    expect(subsequentDue(rule, Date.parse(daily.start))).toBe(Date.parse('2026-03-09T06:30Z'))
    expect(() => validateRule({ ...cron, expression: '0 0 31 2 *' }, Date.parse('9999-01-01T00:00Z'))).toThrow('future occurrence')
  })

  it('seeks from an old start, including an exact UNTIL boundary', () => {
    const rule = { ...daily, start: '1970-01-01T00:00:00.000Z', timeZone: 'UTC', expression: 'FREQ=MINUTELY;UNTIL=20270104T010000Z' }
    expect(validateRule(rule, monday - 1).due).toBe(monday)
    expect(resumedDue(rule, CREATED, monday)).toBeUndefined()
    expect(latestMissedDue(rule, CREATED, monday + 1)).toBe(monday)
  })

  it('applies the same bounded grammar to persisted and newly submitted rules', () => {
    for (const patch of [{ expression: '60 * * * *' }, { expression: '* * * * * *' }, { expression: '@daily' },
      { expression: `${'0,'.repeat(600)}0 9 * * *` }, { start: daily.start }, { timeZone: 'Unknown/Zone' }]) {
      const rule = { ...cron, ...patch }
      expect(cronSchema.safeParse(rule).success).toBe(false)
      expect(() => validateRule(rule, monday)).toThrow(ScheduleRuleError)
    }
    for (const patch of [{ start: '2026-02-30T10:00:00Z' }, { start: '2026-02-01T10:00:00' },
      { start: '2026-11-01T06:30:00Z' }, { start: '2026-11-01T05:30:00.001Z' }, { timeZone: 'Unknown/Zone' },
      { expression: 'FREQ=SECONDLY' }, { expression: 'FREQ=DAILY;COUNT=1001' }, { expression: 'FREQ=DAILY;FREQ=WEEKLY' },
      { expression: 'FREQ=DAILY\nRRULE:FREQ=WEEKLY' }, { expression: 'FREQ=DAILY;COUNT=1;UNTIL=20270104T010000Z' }]) {
      const rule = { ...daily, ...patch }
      expect(rruleSchema.safeParse(rule).success).toBe(false)
      expect(() => validateRule(rule, CREATED)).toThrow(ScheduleRuleError)
    }
  })
})

describe('parseInstant', () => {
  it('parses RFC 3339 instants and rejects garbage', () => {
    expect(parseInstant('2026-09-09T01:02:03.000Z')).toBe(Date.parse('2026-09-09T01:02:03.000Z'))
    expect(parseInstant('not a date')).toBeUndefined()
  })
})

describe('validateRule', () => {
  it('resolves one-shot wall times on the Host and keeps normalized UTC instants stable', () => {
    const at = { kind: 'at', timeZone: 'America/New_York', at: '2026-11-01T01:30' } as const
    const accepted = validateRule(at, CREATED)
    expect(accepted.rule).toEqual({ ...at, at: '2026-11-01T05:30:00.000Z' })
    expect(validateRule(accepted.rule, CREATED)).toEqual(accepted)
    expect(() => validateRule({ ...at, at: '2026-03-08T02:30' }, CREATED)).toThrow('does not exist')
    expect(() => validateRule({ ...at, timeZone: 'Unknown/Zone' }, CREATED)).toThrow('invalid time zone')
    expect(() => validateRule({ ...at, at: 'invalid' }, CREATED)).toThrow('expected local time')
  })
  it('accepts a bounded one-shot delay', () => {
    const { rule, due } = validateRule({ kind: 'after', delayMs: 60_000 }, CREATED)
    expect(rule).toEqual({ kind: 'after', delayMs: 60_000 })
    expect(due).toBe(CREATED + 60_000)
  })

  it('rejects non-positive, fractional, and oversized delays', () => {
    expect(() => validateRule({ kind: 'after', delayMs: 0 }, CREATED)).toThrow(ScheduleRuleError)
    expect(() => validateRule({ kind: 'after', delayMs: -1 }, CREATED)).toThrow(ScheduleRuleError)
    expect(() => validateRule({ kind: 'after', delayMs: 1.5 }, CREATED)).toThrow(ScheduleRuleError)
    expect(() => validateRule({ kind: 'after', delayMs: MAX_DELAY_MS + 1 }, CREATED)).toThrow(ScheduleRuleError)
  })

  it('normalizes a parseable at instant and rejects unparseable ones', () => {
    const { rule, due } = validateRule({ kind: 'at', at: '2026-09-09T01:02:03Z' }, CREATED)
    expect(rule).toEqual({ kind: 'at', at: '2026-09-09T01:02:03.000Z' })
    expect(due).toBe(Date.parse('2026-09-09T01:02:03Z'))
    expect(() => validateRule({ kind: 'at', at: 'later' }, CREATED)).toThrow(ScheduleRuleError)
  })

  it('enforces the recurrence floor and cap', () => {
    const anchor = new Date(CREATED).toISOString()
    const { rule, due } = validateRule(
      { kind: 'every', intervalMs: MIN_EVERY_INTERVAL_MS, anchor },
      CREATED,
    )
    expect(rule).toEqual({ kind: 'every', intervalMs: MIN_EVERY_INTERVAL_MS, anchor })
    expect(due).toBe(CREATED)
    expect(() => validateRule({ kind: 'every', intervalMs: MIN_EVERY_INTERVAL_MS - 1, anchor }, CREATED))
      .toThrow(ScheduleRuleError)
    expect(() => validateRule({ kind: 'every', intervalMs: MAX_DELAY_MS + 1, anchor }, CREATED))
      .toThrow(ScheduleRuleError)
    expect(() => validateRule({ kind: 'every', intervalMs: MIN_EVERY_INTERVAL_MS, anchor: 'soon' }, CREATED))
      .toThrow(ScheduleRuleError)
  })
})

describe('due progression', () => {
  const anchor = new Date(CREATED).toISOString()
  const every: SchedulerRule = { kind: 'every', intervalMs: 300_000, anchor }

  it('computes the first due from the anchor', () => {
    expect(initialDue(every, CREATED + 50)).toBe(CREATED)
    expect(initialDue({ kind: 'at', at: anchor }, CREATED)).toBe(CREATED)
    expect(initialDue({ kind: 'after', delayMs: 1_000 }, CREATED)).toBe(CREATED + 1_000)
  })

  it('walks anchored recurrence slots', () => {
    expect(subsequentDue(every, CREATED)).toBe(CREATED + 300_000)
    expect(subsequentDue(every, CREATED + 300_000)).toBe(CREATED + 600_000)
    expect(subsequentDue({ kind: 'after', delayMs: 1 }, CREATED)).toBeUndefined()
    expect(subsequentDue({ kind: 'at', at: anchor }, CREATED)).toBeUndefined()
  })

  it('skips an overdue recurrence to its latest missed slot', () => {
    const now = CREATED + 950_000
    expect(latestMissedDue(every, CREATED, now)).toBe(CREATED + 900_000)
    expect(latestMissedDue(every, CREATED + 900_000, now)).toBe(CREATED + 900_000)
    expect(latestMissedDue({ kind: 'after', delayMs: 1 }, CREATED, now)).toBe(CREATED)
  })

  it('resumes at the first occurrence strictly after now', () => {
    expect(resumedDue(every, CREATED, CREATED - 7 * 86_400_000)).toBe(CREATED)
    expect(resumedDue(every, CREATED, CREATED + 950_000)).toBe(CREATED + 1_200_000)
    expect(resumedDue(every, CREATED, CREATED + 900_000)).toBe(CREATED + 1_200_000)
    expect(resumedDue(every, CREATED, CREATED - 1)).toBe(CREATED)
    expect(resumedDue({ kind: 'after', delayMs: 1 }, CREATED + 950_000, CREATED + 900_000)).toBe(CREATED + 950_000)
    expect(resumedDue({ kind: 'at', at: anchor }, CREATED + 900_000, CREATED + 950_000)).toBeUndefined()
    expect(resumedDue({ kind: 'after', delayMs: 1 }, undefined, CREATED)).toBeUndefined()
  })
})

describe('weekly wall clock', () => {
  const weekly = { kind: 'weekly', weekdays: [5, 1], time: '09:00', timeZone: 'Asia/Shanghai' } as const
  const monday = Date.parse('2027-01-04T01:00Z')
  it('normalizes weekdays and skips the exact current boundary, including on resume', () => {
    const { rule, due } = validateRule(weekly, monday)
    expect(rule).toEqual({ ...weekly, weekdays: [1, 5] })
    expect(due).toBe(Date.parse('2027-01-08T01:00Z'))
    expect(initialDue(rule, monday - 1)).toBe(monday)
    expect(latestMissedDue(rule, monday, monday)).toBe(monday)
    expect(latestMissedDue(rule, monday, Date.parse('2027-01-10T10:00Z'))).toBe(due)
    expect(resumedDue(rule, monday, due)).toBe(Date.parse('2027-01-11T01:00Z'))
  })
  it('skips spring gaps and uses the earlier occurrence once during a fall overlap', () => {
    const sunday = { ...weekly, weekdays: [7], time: '02:30', timeZone: 'America/New_York' }
    const beforeGap = Date.parse('2026-03-01T07:30Z')
    expect(subsequentDue(sunday, beforeGap)).toBe(Date.parse('2026-03-15T06:30Z'))
    expect(latestMissedDue(sunday, beforeGap, Date.parse('2026-03-08T09:00Z'))).toBe(beforeGap)
    const overlap = { ...sunday, time: '01:30' }
    const early = Date.parse('2026-11-01T05:30Z')
    expect(subsequentDue(overlap, early - 1)).toBe(early)
    expect(subsequentDue(overlap, early)).toBe(Date.parse('2026-11-08T06:30Z'))
    expect(latestMissedDue(overlap, early - 86400000, early + 3600000)).toBe(early)
  })
  it('rejects malformed calendar values', () => {
    for (const patch of [{ weekdays: [] }, { weekdays: [1, 1] }, { weekdays: [0] }, { weekdays: [8] },
      { weekdays: [1.5] }, { time: '24:00' }, { timeZone: 'Unknown/Zone' }, { timeZone: '+08:00' }]) {
      expect(() => validateRule({ ...weekly, ...patch }, monday)).toThrow(ScheduleRuleError)
    }
  })
})
