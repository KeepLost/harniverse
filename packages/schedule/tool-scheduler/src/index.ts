/**
 * Preset-selected model-facing scheduler tools (`schedule_create`,
 * `schedule_list`, `schedule_update`, `schedule_delete`) over the host
 * `ctx.scheduler` service. The service stays on the host plane; what a
 * preset row chooses is whether its agent can call these tools, mirroring
 * `dsh-tool-goal`.
 * @module @deepseek-ai/dsh-tool-scheduler
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type InferArgs } from '@deepseek-ai/dsh-tools'
import { MAX_DELAY_MS, ScheduleRuleError } from '@deepseek-ai/dsh-scheduler'
import type { SchedulerRule, ScheduleTarget } from '@deepseek-ai/dsh-scheduler/types'

/** Cordis plugin name. */
export const name = 'tool-scheduler'

/** Host scheduler service required before the tools can execute. */
export const inject = ['scheduler', 'tools']

const taskName = { type: 'string', description: 'Task name (up to 120 characters).' } as const

const timing = {
  run_at: { type: 'string', description: 'First run as RFC 3339 with offset, or local datetime in the host system time zone.' },
  after_minutes: { type: 'number', description: 'Delay before the first run, in minutes.' },
  every_minutes: { type: 'number', description: 'Repeat every N minutes (minimum 5) from run_at or after_minutes.' },
  local_time: { type: 'string', description: 'Daily local clock time HH:mm. Use weekdays to select specific days.' },
  weekdays: { type: 'array', items: { type: 'integer' }, description: 'With local_time only: unique ISO weekdays, Monday 1 through Sunday 7. Omit for every day.' },
  cron: { type: 'string', description: 'Five numeric Cron fields, e.g. 0 9 * * 1-5.' },
  rrule: { type: 'string', description: 'RRULE body, e.g. FREQ=DAILY. Requires start.' },
  start: { type: 'string', description: 'RRULE only: required whole-second ISO start instant with Z or offset.' },
  time_zone: { type: 'string', description: 'IANA zone for local_time, cron or rrule. Defaults to the host system zone.' },
} as const

function ruleOf(args: InferArgs<typeof timing>, ctx: Context): SchedulerRule {
  const { run_at, after_minutes, every_minutes, local_time, cron, rrule, start, weekdays, time_zone } = args
  const count = [run_at, after_minutes, local_time, cron, rrule].filter(value => value !== undefined).length
  if (count > 1) throw new ScheduleRuleError('pass exactly one of run_at, after_minutes, local_time, cron or rrule')
  if (start !== undefined && rrule === undefined) throw new ScheduleRuleError('start requires rrule')
  if (weekdays !== undefined && local_time === undefined) throw new ScheduleRuleError('weekdays require local_time')
  if (run_at !== undefined || after_minutes !== undefined) {
    if (time_zone !== undefined) throw new ScheduleRuleError('time_zone values require local_time, cron or rrule')
    const now = Date.now()
    const delay = after_minutes === undefined ? undefined : Math.round(after_minutes * 60_000)
    if (delay !== undefined && (delay <= 0 || delay > MAX_DELAY_MS)) throw new ScheduleRuleError('delay must be positive and at most 30 days')
    const anchorMs = delay === undefined ? Date.parse(String(run_at)) : now + delay
    const instant = new Date(anchorMs)
    if (!Number.isFinite(instant.getTime())) throw new ScheduleRuleError('invalid first run time')
    if (every_minutes !== undefined) return { kind: 'every', intervalMs: every_minutes * 60_000, anchor: instant.toISOString() }
    return run_at === undefined ? { kind: 'after', delayMs: anchorMs - now } : { kind: 'at', at: instant.toISOString() }
  }
  if (every_minutes !== undefined) throw new ScheduleRuleError('every_minutes requires run_at or after_minutes')
  const timeZone = time_zone ?? ctx.scheduler.systemTimeZone()
  if (cron !== undefined) return { kind: 'cron', expression: cron, timeZone }
  if (rrule !== undefined) {
    if (start === undefined) throw new ScheduleRuleError('rrule requires start')
    return { kind: 'rrule', expression: rrule, timeZone, start }
  }
  if (local_time === undefined) throw new ScheduleRuleError('one valid timing parameter is required')
  return { kind: 'weekly', time: local_time, weekdays: weekdays ?? [1, 2, 3, 4, 5, 6, 7], timeZone }
}

function timingOf(rule: SchedulerRule): InferArgs<typeof timing> {
  switch (rule.kind) {
    case 'after': return { after_minutes: rule.delayMs / 60_000 }
    case 'at': return { run_at: rule.at }
    case 'every': return { run_at: rule.anchor, every_minutes: rule.intervalMs / 60_000 }
    case 'weekly': return { local_time: rule.time, weekdays: [...rule.weekdays], time_zone: rule.timeZone }
    case 'cron': return { cron: rule.expression, time_zone: rule.timeZone }
    case 'rrule': return { rrule: rule.expression, start: rule.start, time_zone: rule.timeZone }
  }
}

function jobSettings({ kind: _kind, ...settings }: Extract<ScheduleTarget, { kind: 'job' }>) {
  return settings
}

/** Register the four scheduler tools on the mounting (preset agent) scope.
 * @param ctx - preset context with the host scheduler and scoped tool registry.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'schedule_create',
    sdk: {
      module: 'schedule', name: 'create',
      guide: 'Schedule a prompt and return its ID and first run. Choose exactly one of run_at, after_minutes, local_time, cron or rrule.',
      overview: 'For reminders or repeated work, schedule a prompt for a future time or recurrence and get its schedule ID.',
    },
    description: 'Schedule a prompt. Choose exactly one of run_at, after_minutes, local_time, cron or rrule. To copy a task, supply its settings from schedule_list. Returns a new id and first run.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Prompt to deliver at the scheduled time.' },
      name: taskName,
      ...timing,
      target: { type: 'string', enum: ['current', 'job'], description: 'Deliver here (current, default) or start a new session on every run (job).' },
      cwd: { type: 'string', description: 'Absolute job working directory. Defaults to this session’s directory.' },
      preset: { type: 'string', description: 'Job preset. Defaults to this session’s preset.' },
      model: {
        description: 'Job model. Omit to inherit this session’s model, specify provider and model to pin one, or use "default" to follow the deployment default.',
        oneOf: [
          { type: 'string', const: 'default' },
          { type: 'object', additionalProperties: false, properties: {
            provider: { type: 'string', required: true }, model: { type: 'string', required: true },
          } },
        ],
      },
      context: { type: 'string', enum: ['continue', 'fresh'], description: 'Continue the existing context (continue, the default) or reset it before each run (fresh).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scheduleId: { type: 'string', required: true },
          nextDue: { type: 'string', required: true },
          target: { type: 'string', required: true },
          timeZone: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: `Scheduled task ${value.scheduleId} created; the first run is at ${value.nextDue} in the ${value.target} session${args.every_minutes === undefined ? '' : `, repeating every ${String(args.every_minutes)} minutes`}.${value.timeZone === undefined ? '' : ` Calendar time zone: ${value.timeZone}.`}`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_create requires a calling agent')
      const rule = ruleOf(args, ctx)
      const { cwd, preset, model } = args
      if (args.target !== 'job' && (cwd !== undefined || preset !== undefined || model !== undefined)) {
        throw new ScheduleRuleError('cwd, preset and model require target job')
      }
      const target = args.target === 'job' ? {
        kind: 'job' as const,
        ...(cwd === undefined ? {} : { cwd }),
        ...(preset === undefined ? {} : { preset }),
        ...(model === undefined ? {} : { model }),
      } : { kind: 'current' as const }
      const record = await ctx.scheduler.create({
        ...(args.name === undefined ? {} : { name: args.name }),
        prompt: args.prompt,
        rule,
        target,
        contextMode: args.context === 'fresh' ? 'fresh' : 'continue',
        createdBy: { kind: 'model', sessionId: exec.agent.session.id },
      })
      return {
        scheduleId: record.id,
        // v8 ignore next 1 -- create always stores the first due moment
        nextDue: new Date(record.nextDue ?? record.createdAt).toISOString(),
        target: target.kind,
        ...('timeZone' in rule ? { timeZone: rule.timeZone } : {}),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'schedule_list',
    sdk: { module: 'schedule', name: 'list' },
    description: 'List tasks across sessions, earliest first, with ids and settings. Optionally filter by name.',
    parameters: { name: { type: 'string', description: 'Case-insensitive substring of the task name.' } },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          schedules: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                scheduleId: { type: 'string', required: true },
                name: { type: 'string' },
                settings: { type: 'object', additionalProperties: true, required: true },
                sessionId: { type: 'string' },
                prompt: { type: 'string', required: true },
                status: { type: 'string', required: true },
                nextDue: { type: 'string', required: true },
                target: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const rows = value.schedules
        return [{
          type: 'text',
          text: rows.length === 0
            ? 'No scheduled tasks.'
            : rows.map((row) => {
              const label = row.name === undefined ? row.scheduleId : `${row.scheduleId} ${row.name}`
              const destination = row.sessionId === undefined ? '' : ` session ${row.sessionId}`
              return `${label} [${row.status}] next ${row.nextDue}${destination} ${JSON.stringify(row.settings)}: ${row.prompt}`
            }).join('\n'),
        }]
      },
    },
    execute(args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_list requires a calling agent')
      const query = args.name?.toLowerCase()
      const records = ctx.scheduler.list().filter(record => query === undefined || record.name?.toLowerCase().includes(query))
      return Promise.resolve({
        schedules: records.map(record => ({
          scheduleId: record.id,
          ...(record.name === undefined ? {} : { name: record.name }),
          ...record.target.kind === 'job' ? {} : {
            sessionId: record.target.kind === 'current' ? record.createdBy.sessionId : record.target.sessionId,
          },
          settings: {
            ...timingOf(record.rule),
            target: record.target.kind,
            context: record.contextMode,
            ...record.target.kind === 'job' ? jobSettings(record.target) : {},
          },
          prompt: record.prompt,
          status: record.status,
          // v8 ignore next 1 -- an active projection always carries a due moment
          nextDue: record.status !== 'active' || record.nextDue === undefined ? 'none' : new Date(record.nextDue).toISOString(),
          target: record.target.kind,
        })),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'schedule_update',
    sdk: { module: 'schedule', name: 'update', parameters: { schedule_id: 'Existing schedule ID.' } },
    description: 'Edit a task across sessions, retaining its id and history. Change name, prompt, status or replace timing with one of run_at, after_minutes, local_time, cron or rrule. Target and context are fixed. Alternatively run a job immediately and get its delivery status.',
    parameters: {
      schedule_id: { type: 'string', required: true, description: 'Schedule id from schedule_create or schedule_list.' },
      name: taskName,
      ...timing,
      run_now: { type: 'boolean', const: true, description: 'Run a job once in a new session. Pass only schedule_id and run_now: true. Never available for existing sessions, even with fresh context.' },
      prompt: { type: 'string', description: 'Replacement prompt delivered at the scheduled time.' },
      status: { type: 'string', enum: ['active', 'paused'], description: 'Pause (paused) or resume (active) the schedule.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          updated: { type: 'boolean', required: true },
          runId: { type: 'string' },
          scheduleId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          nextDue: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.runId !== undefined
          ? `Manual delivery for ${value.scheduleId}: ${value.status} (${value.runId}).`
          : !value.updated
            ? `No scheduled task ${args.schedule_id} was found.`
            : value.status === 'paused'
              ? `Scheduled task ${value.scheduleId} is now paused; it will not run until it is resumed.`
              : value.status === 'done'
                ? `Scheduled task ${value.scheduleId} is done; no further run is scheduled.`
                : `Scheduled task ${value.scheduleId} is now active; the next run is at ${value.nextDue}.`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_update requires a calling agent')
      if (['target', 'context', 'cwd', 'preset', 'model'].some(key => Object.hasOwn(args, key))) {
        throw new ScheduleRuleError('target, context and job settings are immutable')
      }
      if (args.run_now === true) {
        if (Object.keys(args).length !== 2) throw new ScheduleRuleError('run_now cannot be combined with edits')
        const run = await ctx.scheduler.runNow(args.schedule_id)
        return { updated: false, scheduleId: run.scheduleId, runId: run.id, status: run.status }
      }
      const hasTiming = Object.keys(timing).some(key => Object.hasOwn(args, key))
      if (!hasTiming && args.name === undefined && args.prompt === undefined && args.status === undefined) {
        throw new ScheduleRuleError('provide at least one of name, prompt, status, timing or run_now')
      }
      const updated = await ctx.scheduler.update(args.schedule_id, {
        ...(hasTiming ? { rule: ruleOf(args, ctx) } : {}),
        ...(args.name === undefined ? {} : { name: args.name }),
        ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
        ...(args.status === undefined ? {} : { status: args.status }),
      }, exec.agent.session.id)
      return {
        updated: updated !== undefined,
        scheduleId: args.schedule_id,
        status: updated?.status ?? 'unknown',
        nextDue: updated?.status === 'active' && updated.nextDue !== undefined
          ? new Date(updated.nextDue).toISOString()
          : 'none',
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'schedule_delete',
    sdk: { module: 'schedule', name: 'delete', parameters: { schedule_id: 'Existing schedule ID.' } },
    description: 'Cancel a scheduled task by id across sessions. Returns whether it was removed.',
    parameters: {
      schedule_id: { type: 'string', required: true, description: 'Schedule id from schedule_create or schedule_list.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          deleted: { type: 'boolean', required: true },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.deleted
          ? `Scheduled task ${args.schedule_id} was cancelled.`
          : `No scheduled task ${args.schedule_id} was found.`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_delete requires a calling agent')
      const deleted = await ctx.scheduler.remove(args.schedule_id, exec.agent.session.id)
      return { deleted }
    },
  }))
}
