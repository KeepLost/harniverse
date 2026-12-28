/**
 * Preset-selected model-facing scheduler tools (`schedule_create`,
 * `schedule_list`, `schedule_update`, `schedule_delete`) over the host
 * `ctx.scheduler` service. The service stays on the host plane; what a
 * preset row chooses is whether its agent can call these tools, mirroring
 * `dsh-tool-goal`.
 * @module @deepseek-ai/dsh-tool-scheduler
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ScheduleRuleError } from '@deepseek-ai/dsh-scheduler'
import type { SchedulerRule } from '@deepseek-ai/dsh-scheduler/types'

/** Cordis plugin name. */
export const name = 'tool-scheduler'

/** Host scheduler service required before the tools can execute. */
export const inject = ['scheduler', 'tools']

/** Register the four scheduler tools on the mounting (preset agent) scope. */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'schedule_create',
    description: 'Schedule a prompt in this session or a dedicated job session. Choose run_at or after_minutes (optionally repeat with every_minutes), or local_time for daily or selected weekdays.',
    parameters: {
      prompt: { type: 'string', required: true, description: 'Prompt to deliver at the scheduled time.' },
      run_at: { type: 'string', description: 'First run as RFC 3339 with offset, or local datetime in the host system time zone.' },
      local_time: { type: 'string', description: 'Daily local clock time HH:mm. Use weekdays to select specific days.' },
      weekdays: { type: 'array', items: { type: 'integer' }, description: 'With local_time only: unique ISO weekdays, Monday 1 through Sunday 7. Omit for every day.' },
      time_zone: { type: 'string', description: 'With local_time only: IANA time zone, e.g. Asia/Shanghai. Defaults to the host system zone at creation.' },
      after_minutes: { type: 'number', description: 'Delay before the first run, in minutes.' },
      every_minutes: { type: 'number', description: 'Repeat interval in minutes (minimum 5), anchored at the first run.' },
      target: { type: 'string', enum: ['current', 'job'], description: 'Deliver into this session (current, the default) or a dedicated job session (job).' },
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
      let rule: SchedulerRule
      if (args.local_time !== undefined) {
        if (args.run_at !== undefined || args.after_minutes !== undefined || args.every_minutes !== undefined) {
          throw new ScheduleRuleError('local_time cannot be combined with instant or interval parameters')
        }
        rule = { kind: 'weekly', time: args.local_time, weekdays: args.weekdays ?? [1, 2, 3, 4, 5, 6, 7], timeZone: args.time_zone ?? ctx.scheduler.systemTimeZone() }
      } else {
        if (args.weekdays !== undefined || args.time_zone !== undefined) throw new ScheduleRuleError('weekdays and time_zone require local_time')
        if (args.run_at !== undefined && args.after_minutes !== undefined) {
          throw new ScheduleRuleError('pass exactly one of run_at or after_minutes')
        }
        const now = Date.now()
        const anchorMs = args.run_at !== undefined ? Date.parse(args.run_at)
          : args.after_minutes !== undefined ? now + args.after_minutes * 60_000 : undefined
        if (anchorMs === undefined || !Number.isFinite(anchorMs)) {
          throw new ScheduleRuleError('one valid timing parameter (run_at, after_minutes or local_time) is required')
        }
        const anchor = new Date(anchorMs).toISOString()
        rule = args.every_minutes !== undefined ? { kind: 'every', intervalMs: args.every_minutes * 60_000, anchor }
          : args.run_at !== undefined ? { kind: 'at', at: anchor } : { kind: 'after', delayMs: anchorMs - now }
      }
      const target = args.target === 'job' ? { kind: 'job' as const } : { kind: 'current' as const }
      const record = await ctx.scheduler.create({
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
        ...(rule.kind === 'weekly' ? { timeZone: rule.timeZone } : {}),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'schedule_list',
    description: 'List scheduled tasks owned by this session, earliest first.',
    parameters: {},
    // Listing reads the session's schedule snapshot; it mutates nothing and consumes no cursor.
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
        // v8 ignore next 1 -- the output schema requires schedules; the fallback only guards a malformed caller
        const rows = value.schedules
        return [{
          type: 'text',
          text: rows.length === 0
            ? 'No scheduled tasks owned by this session.'
            : rows.map(row => `${row.scheduleId} [${row.status}] next ${row.nextDue}: ${row.prompt}`).join('\n'),
        }]
      },
    },
    execute(_args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_list requires a calling agent')
      const records = ctx.scheduler.listForSession(exec.agent.session.id)
      return Promise.resolve({
        schedules: records.map(record => ({
          scheduleId: record.id,
          prompt: record.prompt,
          status: record.status,
          // v8 ignore next 1 -- an active projection always carries a due moment
          nextDue: record.status !== 'active' || record.nextDue === undefined ? 'none' : new Date(record.nextDue).toISOString(),
          // v8 ignore next 1 -- dispatched job projections are covered by the scheduler dispatch tests
          target: record.jobSessionId === undefined ? record.target.kind : 'job',
        })),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'schedule_update',
    description: 'Update one scheduled task owned by this session: replace its prompt and/or pause or resume it. At least one field is required; the schedule id comes from schedule_create or schedule_list.',
    parameters: {
      schedule_id: { type: 'string', required: true, description: 'Schedule id from schedule_create or schedule_list.' },
      prompt: { type: 'string', description: 'Replacement prompt delivered at the scheduled time.' },
      status: { type: 'string', enum: ['active', 'paused'], description: 'Pause (paused) or resume (active) the schedule.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          updated: { type: 'boolean', required: true },
          scheduleId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          nextDue: { type: 'string', required: true },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: !value.updated
          ? `No scheduled task ${args.schedule_id} owned by this session was found.`
          : value.status === 'paused'
            ? `Scheduled task ${value.scheduleId} is now paused; it will not run until it is resumed.`
            : value.status === 'done'
              ? `Scheduled task ${value.scheduleId} is done; no further run is scheduled.`
              : `Scheduled task ${value.scheduleId} is now active; the next run is at ${value.nextDue}.`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_update requires a calling agent')
      if (args.prompt === undefined && args.status === undefined) {
        throw new ScheduleRuleError('provide at least one of prompt or status')
      }
      const updated = await ctx.scheduler.update(args.schedule_id, {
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
    description: 'Cancel one scheduled task owned by this session.',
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
          : `No scheduled task ${args.schedule_id} owned by this session was found.`,
      }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('schedule_delete requires a calling agent')
      const deleted = await ctx.scheduler.remove(args.schedule_id, exec.agent.session.id)
      return { deleted }
    },
  }))
}
