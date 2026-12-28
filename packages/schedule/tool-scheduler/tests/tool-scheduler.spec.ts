import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import SessionStore, { Session, SessionId, type Session as SessionType } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SchedulerService from '@deepseek-ai/dsh-scheduler'
import { apply, inject, name } from '../src/index.ts'

interface Harness {
  readonly ctx: Context
  readonly definitions: Record<ToolName, ToolExecute>
}

type ToolName = 'schedule_create' | 'schedule_list' | 'schedule_update' | 'schedule_delete'

interface ToolExecute {
  execute: (args: Record<string, unknown>, exec: unknown) => Promise<unknown>
  isConcurrencySafe?: (args: unknown) => boolean
}

async function harness(): Promise<{ test: Harness; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'dsh-tool-scheduler-'))
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  ctx.provide('agents', {
    get: () => undefined,
    roots: () => [],
    list: () => [],
    isOwnedBy: () => false,
    create: async () => { throw new Error('not used in this suite') },
    resume: async () => { throw new Error('not used in this suite') },
    closeIfIdle: async () => 'busy' as const,
  } as never)

  const definitions = {} as Record<ToolName, ToolExecute>
  ctx.provide('tools', {
    register: (definition: { name: string }) => {
      if ((['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete'] as const).includes(definition.name as ToolName)) {
        definitions[definition.name as ToolName] = definition as unknown as ToolExecute
      }
      return () => undefined
    },
  } as never)

  await ctx.plugin(SchedulerService)
  expect(name).toBe('tool-scheduler')
  expect(inject).toEqual(['scheduler', 'tools'])
  await ctx.plugin({ name, inject, apply })

  return {
    test: { ctx, definitions },
    cleanup: async () => {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    },
  }
}

/** A live agent handle over one session of this suite. */
function agentOf(session: SessionType): Agent {
  return {
    id: session.id,
    session,
    options: {},
    status: 'idle',
    whenIdle: () => Promise.resolve(),
    followup: () => undefined,
    runMaintenance: <T>(task: (agentSignal: AbortSignal) => Promise<T>): Promise<T> =>
      task(new AbortController().signal),
  } as unknown as Agent
}

/** Rendered block shape used by the model-facing tool tests. */
interface RenderedBlock { type: string; text: string }

/** Project the render function out of one collected tool definition. */
function renderOf(definition: ToolExecute): (args: unknown, value: unknown) => RenderedBlock[] {
  const holder = definition as unknown as { output: { render: (args: unknown, value: unknown) => RenderedBlock[] } }
  return holder.output.render
}

afterEach(() => {
  void Session
})

describe('tool-scheduler unit composition', () => {
  it('uses the same exclusive timing selectors for creation and edits', async () => {
    const { test, cleanup } = await harness()
    try {
      const exec = { agent: agentOf(test.ctx.sessions.create(SessionId('rules'))) }
      const { schedule_create: create, schedule_update: update } = test.definitions
      const cron = { cron: '0 9 * * *', time_zone: 'UTC' }
      const start = '2099-01-01T09:00:00.000Z'
      const rrule = { rrule: 'FREQ=DAILY', start }
      const { scheduleId } = await create.execute({ prompt: 'daily', ...cron }, exec) as { scheduleId: string }
      const list = test.definitions.schedule_list
      const cronRows = await list.execute({}, exec)
      expect(renderOf(list)({}, cronRows)[0]?.text).toContain('"cron":"0 9 * * *"')
      expect(test.ctx.scheduler.list()[0]?.rule).toEqual({ kind: 'cron', expression: cron.cron, timeZone: 'UTC' })
      const id = { schedule_id: scheduleId }
      await update.execute({ ...id, ...rrule }, exec)
      expect(await list.execute({}, exec)).toMatchObject({ schedules: [{ settings: rrule }] })
      expect(test.ctx.scheduler.list()[0]?.rule).toEqual({ kind: 'rrule', expression: rrule.rrule, start, timeZone: test.ctx.scheduler.systemTimeZone() })
      for (const patch of [
        { ...cron, ...rrule }, { ...cron, local_time: '09:00' }, { ...rrule, after_minutes: 1 },
        { ...cron, every_minutes: 5 }, { ...rrule, weekdays: [1] }, { ...cron, start },
        { rrule: 'FREQ=DAILY' }, { ...rrule, start: 'bad' }, { ...cron, cron: 'bad' },
        { ...rrule, rrule: 'bad' }, { every_minutes: 10 }, { run_at: 'bad' },
      ]) {
        await expect(create.execute({ prompt: 'bad', ...patch }, exec)).rejects.toThrow()
        await expect(update.execute({ ...id, prompt: 'bad', ...patch }, exec)).rejects.toThrow()
      }
      expect(test.ctx.scheduler.list()).toMatchObject([{ id: scheduleId, prompt: 'daily', rule: { kind: 'rrule' } }])
    } finally {
      await cleanup()
    }
  })

  it('passes only explicit job options and keeps manual delivery separate from edits', async () => {
    const { test, cleanup } = await harness()
    try {
      const exec = { agent: agentOf(test.ctx.sessions.create(SessionId('jobs'))) }
      const { schedule_create: create, schedule_update: update } = test.definitions
      const options = { cwd: '/work', preset: 'general', model: { provider: 'example', model: 'code' } }
      const args = { prompt: 'job', after_minutes: 5 }
      for (const patch of [{ cwd: '/work' }, { preset: 'general' }, { model: 'default' }]) {
        await expect(create.execute({ ...args, ...patch }, exec)).rejects.toThrow('job')
      }
      const submit = vi.spyOn(test.ctx.scheduler, 'create').mockImplementation(async input => ({
        ...input, id: 'job-task', status: 'active', createdAt: 1, nextDue: 300001,
      }))
      for (const patch of [{}, { model: 'default' }, options]) {
        await create.execute({ ...args, target: 'job', ...patch }, exec)
        expect(submit.mock.calls.at(-1)?.[0].target).toEqual({ kind: 'job', ...patch })
      }
      const schedule_id = 'job-task'
      const record = {
        ...submit.mock.calls[2]![0], id: schedule_id, status: 'active' as const, createdAt: 1, nextDue: 300001,
      }
      vi.spyOn(test.ctx.scheduler, 'list').mockReturnValue([
        record,
        { ...record, id: 'bound', target: { kind: 'session', sessionId: SessionId('bound-session') } },
      ])
      const list = test.definitions.schedule_list
      const listed = await list.execute({}, exec)
      expect(listed).toMatchObject({ schedules: [
        { settings: { ...options, target: 'job' } },
        { sessionId: 'bound-session', target: 'session' },
      ] })
      expect(renderOf(list)({}, listed)[0]?.text).toContain('session bound-session')
      const manual = { schedule_id, run_now: true }
      for (const patch of [{ prompt: 'edit' }, { name: 'edit' }, { status: 'paused' }, { after_minutes: 5 }]) {
        await expect(update.execute({ ...manual, ...patch }, exec)).rejects.toThrow('run_now')
      }
      const run = vi.spyOn(test.ctx.scheduler, 'runNow').mockResolvedValue({
        id: 'run-1', scheduleId: schedule_id, ownerSessionId: exec.agent.session.id,
        targetSessionId: SessionId('new-job'), dueAt: 1, attemptedAt: 1, status: 'succeeded',
      })
      const outcome = await update.execute(manual, exec)
      expect(run).toHaveBeenCalledExactlyOnceWith(schedule_id)
      expect(renderOf(update)(manual, outcome)[0]?.text).toBe(`Manual delivery for ${schedule_id}: succeeded (run-1).`)
    } finally {
      await cleanup()
    }
  })
  it('creates daily and weekly tasks without mixing calendar and interval selectors', async () => {
    const { test, cleanup } = await harness()
    try {
      const exec = { agent: agentOf(test.ctx.sessions.create(SessionId('calendar-owner'))) }
      const create = test.definitions.schedule_create
      const daily = { prompt: 'digest', local_time: '09:00' }
      const result = await create.execute(daily, exec)
      expect(await test.definitions.schedule_list.execute({}, exec)).toMatchObject({ schedules: [{ settings: { local_time: '09:00' } }] })
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
      expect(renderOf(create)(daily, result)[0]?.text).toContain(`Calendar time zone: ${zone}`)
      expect(test.ctx.scheduler.list()[0]?.rule).toEqual({ kind: 'weekly', time: '09:00', timeZone: zone, weekdays: [1, 2, 3, 4, 5, 6, 7] })
      const selected = { ...daily, weekdays: [5, 1], time_zone: 'Asia/Shanghai' }
      await create.execute(selected, exec)
      expect(test.ctx.scheduler.list().map(row => row.rule)).toContainEqual({ kind: 'weekly', time: '09:00', timeZone: 'Asia/Shanghai', weekdays: [1, 5] })
      for (const patch of [{ run_at: '2030-01-01T00:00Z' }, { after_minutes: 1 }, { every_minutes: 10 }, { weekdays: [] }, { time_zone: 'Mars/Base' }]) {
        await expect(create.execute({ ...daily, ...patch }, exec)).rejects.toThrow()
      }
      for (const patch of [{ weekdays: [1] }, { time_zone: 'UTC' }]) {
        await expect(create.execute({ ...patch, prompt: 'bad', after_minutes: 1 }, exec)).rejects.toThrow('require local_time')
      }
      expect(test.ctx.scheduler.list()).toHaveLength(2)
    } finally {
      await cleanup()
    }
  })
  it('declares schedule_list concurrency-safe; the mutating tools stay exclusive', async () => {
    const { test, cleanup } = await harness()
    try {
      expect(test.definitions.schedule_list.isConcurrencySafe?.({})).toBe(true)
      expect(test.definitions.schedule_create.isConcurrencySafe).toBeUndefined()
      expect(test.definitions.schedule_update.isConcurrencySafe).toBeUndefined()
      expect(test.definitions.schedule_delete.isConcurrencySafe).toBeUndefined()
    } finally {
      await cleanup()
    }
  })

  it('schedule_create anchors recurrence and rejects ambiguous timing', async () => {
    const { test, cleanup } = await harness()
    try {
      const definitions = test.definitions
      expect(Object.keys(definitions)).toEqual(['schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete'])
      const create = definitions.schedule_create
      const list = definitions.schedule_list
      const remove = definitions.schedule_delete

      const session = test.ctx.sessions.create(SessionId('tool-owner'))
      const exec = { agent: agentOf(session), signal: new AbortController().signal }
      interface CreateOutcome { scheduleId: string; target: string }
      interface ListRow { prompt: string; status: string }
      interface ListOutcome { schedules: ListRow[] }
      const created = await create.execute({
        prompt: 'weekly digest',
        after_minutes: 10,
        every_minutes: 5,
      }, exec) as CreateOutcome
      expect(created.scheduleId).toBeTypeOf('string')
      expect(created.target).toBe('current')

      const listed = await list.execute({}, exec) as ListOutcome
      expect(listed.schedules).toHaveLength(1)
      expect(listed.schedules[0]).toMatchObject({ prompt: 'weekly digest', status: 'active' })
      expect(listed.schedules[0]).toMatchObject({ settings: { every_minutes: 5 } })

      await expect(create.execute({
        prompt: 'both',
        run_at: '2026-09-09T00:00:00Z',
        after_minutes: 5,
      }, exec)).rejects.toThrow('exactly one')
      await expect(create.execute({ prompt: 'none' }, exec)).rejects.toThrow('one valid timing')
      for (const after_minutes of [-1, 0, 43_201]) {
        await expect(create.execute({ prompt: 'bad anchor', after_minutes, every_minutes: 10 }, exec)).rejects.toThrow(/delay/)
      }

      const deleted = await remove.execute({ schedule_id: created.scheduleId }, exec) as { deleted: boolean }
      expect(deleted).toEqual({ deleted: true })
    } finally {
      await cleanup()
    }
  })

  it('requires a calling agent and renders model-facing output', async () => {
    const { test, cleanup } = await harness()
    try {
      const definitions = test.definitions
      await expect(definitions.schedule_create.execute({ prompt: 'x', after_minutes: 1 }, { signal: new AbortController().signal }))
        .rejects.toThrow('requires a calling agent')
      await expect(definitions.schedule_list.execute({}, { signal: new AbortController().signal }))
        .rejects.toThrow('requires a calling agent')
      await expect(definitions.schedule_delete.execute({ schedule_id: 'x' }, { signal: new AbortController().signal }))
        .rejects.toThrow('requires a calling agent')
      await expect(definitions.schedule_update.execute({ schedule_id: 'x' }, { signal: new AbortController().signal }))
        .rejects.toThrow('requires a calling agent')

      const session = test.ctx.sessions.create(SessionId('render-owner'))
      const exec = { agent: agentOf(session), signal: new AbortController().signal }
      const current = await definitions.schedule_create.execute({
        prompt: 'absolute run',
        run_at: '2099-01-01T00:00:00Z',
        context: 'fresh',
      }, exec) as { scheduleId: string }
      expect(await definitions.schedule_list.execute({}, exec)).toMatchObject({
        schedules: [{ settings: { run_at: '2099-01-01T00:00:00.000Z' } }],
      })
      await expect(definitions.schedule_update.execute({ schedule_id: current.scheduleId, run_now: true }, exec)).rejects.toThrow('job')
      const created = await definitions.schedule_create.execute({
        prompt: 'rendered',
        after_minutes: 10,
      }, exec) as { scheduleId: string; nextDue: string; target: string }
      const createRender = renderOf(definitions.schedule_create)
      expect(createRender({ after_minutes: 10 }, created)[0]).toMatchObject({ type: 'text' })
      expect(createRender({ every_minutes: 5 }, created)[0]).toMatchObject({ type: 'text' })
      const listRender = renderOf(definitions.schedule_list)
      expect(listRender({}, { schedules: [] })[0]).toMatchObject({
        type: 'text',
        text: 'No scheduled tasks.',
      })
      expect(listRender({}, {
        schedules: [{ scheduleId: created.scheduleId, prompt: 'rendered', status: 'active', nextDue: 'soon', target: 'current' }],
      })[0]).toMatchObject({ type: 'text' })
      const deleteRender = renderOf(definitions.schedule_delete)
      expect(deleteRender({ schedule_id: created.scheduleId }, { deleted: true })[0]).toMatchObject({ type: 'text' })
      expect(deleteRender({ schedule_id: 'missing' }, { deleted: false })[0]).toMatchObject({ type: 'text' })
      const updateRender = renderOf(definitions.schedule_update)
      expect(updateRender({ schedule_id: created.scheduleId }, {
        updated: true, scheduleId: created.scheduleId, status: 'paused', nextDue: '2099-01-01T00:00:00.000Z',
      })[0]).toMatchObject({ type: 'text' })
      expect(updateRender({ schedule_id: 'missing' }, {
        updated: false, scheduleId: 'missing', status: 'unknown', nextDue: 'none',
      })[0]).toMatchObject({ type: 'text' })
    } finally {
      await cleanup()
    }
  })

  it('lists, reschedules, renames and removes across sessions without changing delivery settings', async () => {
    const { test, cleanup } = await harness()
    try {
      const update = test.definitions.schedule_update
      const owner = test.ctx.sessions.create(SessionId('update-owner'))
      const foreign = test.ctx.sessions.create(SessionId('update-foreign'))
      const ownerExec = { agent: agentOf(owner), signal: new AbortController().signal }
      const foreignExec = { agent: agentOf(foreign), signal: new AbortController().signal }
      const created = await test.definitions.schedule_create.execute({
        prompt: 'before edit',
        name: 'initial',
        after_minutes: 10,
      }, ownerExec) as { scheduleId: string }

      await expect(update.execute({ schedule_id: created.scheduleId }, ownerExec))
        .rejects.toThrow('at least one')

      const paused = await update.execute({ schedule_id: created.scheduleId, status: 'paused' }, ownerExec) as {
        updated: boolean
        status: string
      }
      expect(paused).toMatchObject({ updated: true, status: 'paused' })

      const rewritten = await update.execute({
        schedule_id: created.scheduleId,
        prompt: 'after edit',
        status: 'active',
      }, ownerExec) as {
        updated: boolean
        status: string
      }
      expect(rewritten).toMatchObject({ updated: true, status: 'active' })
      const listed = await test.definitions.schedule_list.execute({}, ownerExec) as {
        schedules: { prompt: string; status: string }[]
      }
      expect(listed.schedules[0]).toMatchObject({ prompt: 'after edit', status: 'active' })

      const promptOnly = await update.execute({
        schedule_id: created.scheduleId,
        prompt: 'prompt only',
      }, ownerExec) as { updated: boolean; status: string }
      expect(promptOnly).toMatchObject({ updated: true, status: 'active' })

      const list = test.definitions.schedule_list
      const rows = await list.execute({}, foreignExec)
      expect(rows).toMatchObject({ schedules: [{ settings: { after_minutes: 10, context: 'continue', target: 'current' } }] })
      expect(renderOf(list)({}, rows)[0]?.text).toContain('initial')
      expect(await list.execute({ name: 'NIT' }, foreignExec)).toEqual(rows)
      expect(await list.execute({ name: 'missing' }, foreignExec)).toEqual({ schedules: [] })
      const id = { schedule_id: created.scheduleId }
      const long = 'a'.repeat(121)
      await expect(test.definitions.schedule_create.execute({ name: long, prompt: 'bad', after_minutes: 1 }, ownerExec)).rejects.toThrow('120')
      await expect(update.execute({ ...id, name: long }, foreignExec)).rejects.toThrow('120')
      for (const patch of [{ target: 'job' }, { context: 'fresh' }, { cwd: '/tmp' }, { preset: 'x' }, { model: 'default' }]) {
        await expect(update.execute({ ...id, prompt: 'bad', ...patch }, foreignExec)).rejects.toThrow('immutable')
      }
      const nextDue = '2099-03-01T00:00:00.000Z'
      expect(await update.execute({ ...id, name: 'edited', run_at: nextDue, every_minutes: 10 }, foreignExec))
        .toMatchObject({ updated: true, scheduleId: created.scheduleId, nextDue })
      expect(test.ctx.scheduler.list()).toMatchObject([{ id: created.scheduleId, name: 'edited', prompt: 'prompt only', rule: { kind: 'every', intervalMs: 600000, anchor: nextDue } }])
      expect(await test.definitions.schedule_delete.execute(id, foreignExec)).toEqual({ deleted: true })
      expect(await update.execute({ ...id, name: 'gone' }, foreignExec)).toMatchObject({ updated: false })
    } finally {
      await cleanup()
    }
  })

  it('schedule_update reports a pause without a next run and a resume with its first future run', async () => {
    const { test, cleanup } = await harness()
    try {
      const definitions = test.definitions
      const render = renderOf(definitions.schedule_update)
      const session = test.ctx.sessions.create(SessionId('pause-owner'))
      const exec = { agent: agentOf(session), signal: new AbortController().signal }
      const before = Date.now()
      const created = await definitions.schedule_create.execute({ prompt: 'on hold', after_minutes: 10 }, exec) as {
        scheduleId: string
      }
      const due = Date.now() + 10 * 60_000
      const updateArgs = { schedule_id: created.scheduleId }

      const paused = await definitions.schedule_update.execute({ ...updateArgs, status: 'paused' }, exec) as {
        status: string
        nextDue: string
      }
      expect(paused).toEqual({ updated: true, scheduleId: created.scheduleId, status: 'paused', nextDue: 'none' })
      expect(render({ ...updateArgs, status: 'paused' }, paused)[0]).toMatchObject({
        text: `Scheduled task ${created.scheduleId} is now paused; it will not run until it is resumed.`,
      })
      const listed = await definitions.schedule_list.execute({}, exec) as { schedules: { status: string; nextDue: string }[] }
      expect(listed.schedules[0]).toMatchObject({ status: 'paused', nextDue: 'none' })

      const resumed = await definitions.schedule_update.execute({ ...updateArgs, status: 'active' }, exec) as {
        updated: boolean
        scheduleId: string
        status: string
        nextDue: string
      }
      expect(resumed).toMatchObject({ updated: true, scheduleId: created.scheduleId, status: 'active' })
      expect(Date.parse(resumed.nextDue)).toBeGreaterThanOrEqual(before + 10 * 60_000)
      expect(Date.parse(resumed.nextDue)).toBeLessThanOrEqual(due)
      expect(render({ ...updateArgs, status: 'active' }, resumed)[0]).toMatchObject({
        text: `Scheduled task ${created.scheduleId} is now active; the next run is at ${resumed.nextDue}.`,
      })
      expect(render(updateArgs, {
        updated: true, scheduleId: created.scheduleId, status: 'done', nextDue: 'none',
      })[0]).toMatchObject({
        text: `Scheduled task ${created.scheduleId} is done; no further run is scheduled.`,
      })
    } finally {
      await cleanup()
    }
  })
})
