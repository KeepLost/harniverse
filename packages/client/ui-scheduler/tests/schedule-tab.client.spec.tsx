// @vitest-environment jsdom
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ScheduleCreateRemoteInput, ScheduleRecord, ScheduleRun, ScheduleUpdate } from '@deepseek-ai/dsh-scheduler/client'
import type { SessionId, SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import {
  ScheduleTab,
  type ScheduleTabActions,
  type ScheduleTabProps,
} from '../src/client/ScheduleTab.tsx'
import type { ScheduleTickSource } from '../src/client/ScheduleListAction.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t: ScheduleTabProps['t'] = makeTranslate(zh)

type RecordOverrides = Partial<Omit<ScheduleRecord, 'nextDue'>> & { nextDue?: number | undefined }

function record(over: RecordOverrides = {}): ScheduleRecord {
  return {
    id: 'sched-1',
    prompt: 'nightly digest',
    rule: { kind: 'every', intervalMs: 30 * 60_000, anchor: '2026-09-11T00:00:00.000Z' },
    target: { kind: 'current' },
    contextMode: 'continue',
    status: 'active',
    createdBy: { kind: 'user', sessionId: 'session-a' },
    createdAt: 1,
    nextDue: 2,
    ...over,
  } as ScheduleRecord
}

function run(over: Partial<ScheduleRun> = {}): ScheduleRun {
  return {
    id: 'run-1',
    scheduleId: 'sched-1',
    ownerSessionId: 'session-a',
    targetSessionId: 'session-b',
    dueAt: 1,
    attemptedAt: 2,
    status: 'succeeded',
    ...over,
  } as ScheduleRun
}

/** One successful table read. */
interface Listing {
  ok: true
  value: ScheduleRecord[]
}

/** One refused read, as the carrier reports a failure. */
interface Refusal {
  ok: false
  error: { code: string; message: string; details: object }
}

/** Verbs over an in-memory table: the fixture the assertions read back. */
function verbs(rows: readonly ScheduleRecord[], runs: readonly ScheduleRun[] = []) {
  const table = new Map(rows.map(row => [row.id, { ...row }]))
  return {
    systemTimeZone: vi.fn(async () => ({ ok: true as const, value: 'UTC' })),
    listAll: vi.fn(async (): Promise<Listing | Refusal> => (
      { ok: true as const, value: [...table.values()] }
    )),
    runPage: vi.fn(async (id: string, _before?: string): ReturnType<ScheduleTabActions['runPage']> => ({ ok: true, value: { runs: runs.filter(item => item.scheduleId === id), hasMore: false } })),
    runNow: vi.fn(async (_id: string): ReturnType<ScheduleTabActions['runNow']> => ({ ok: true, value: run({ trigger: 'manual' }) })),
    preview: vi.fn(async () => ({ ok: true, value: [1] })),
    createGlobal: vi.fn(async (input: ScheduleCreateRemoteInput) => {
      const created = record({ ...input, id: 'copy' })
      table.set(created.id, created)
      return { ok: true as const, value: created }
    }),
    create: vi.fn(async (owner: SessionId, input: Parameters<ScheduleTabActions['create']>[1]) => {
      const created = record({ ...input, id: 'sched-new', createdBy: { kind: 'user', sessionId: owner } })
      table.set(created.id, created)
      return { ok: true as const, value: created }
    }),
    update: vi.fn(async (id: string, patch: Parameters<ScheduleTabActions['update']>[1]) => {
      const current = table.get(id)
      if (current === undefined) return { ok: true as const, value: undefined }
      const next = { ...current, ...patch }
      table.set(id, next)
      return { ok: true as const, value: next }
    }),
    remove: vi.fn(async (id: string) => { table.delete(id); return { ok: true as const, value: true } }),
  }
}

const sid = (value: string): SessionId => value as SessionId

/** Literal text as a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
const sessionsState = (): SessionListState => ({
  ids: [sid('session-a'), sid('session-b')],
  byId: {
    [sid('session-a')]: { id: sid('session-a'), displayTitle: '主会话', cwd: '/a', running: false, blank: false, updatedAt: 1 },
    [sid('session-b')]: { id: sid('session-b'), displayTitle: '任务会话', cwd: '/b', running: false, blank: false, updatedAt: 1 },
  },
  current: sid('session-a'),
  phase: 'ready',
} as SessionListState)

/** Mirror the framework's useSessions seat over a fixed snapshot value. */
function sessionsSeat(state: SessionListState) {
  return ((selector: (snapshot: SessionListState) => unknown) => selector(state)) as never
}

/** One tick source stub; `bump` moves the snapshot the tab subscribes to. */
function tickSource(): { source: ScheduleTickSource; bump(): void } {
  const listeners = new Set<() => void>()
  let value = 0
  return {
    source: {
      getSnapshot: () => value,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    bump: () => { value += 1; for (const listener of listeners) listener() },
  }
}

function mount(face: ReturnType<typeof verbs>, sessions = sessionsState(), tick = tickSource()) {
  // A minimal stand-in for the renderer-bound selector hook: it subscribes to
  // the bare source and re-renders on every published change.
  function useScheduleTick<S>(selector: (snapshot: number) => S): S {
    const [snapshot, setSnapshot] = useState(tick.source.getSnapshot())
    useEffect(() => tick.source.subscribe(() => { setSnapshot(tick.source.getSnapshot()) }), [tick.source])
    return selector(snapshot)
  }
  const props = {
    useSessions: sessionsSeat(sessions),
    useWorkspaces: ((selector: (snapshot: unknown) => unknown) => selector({})) as never,
    useScheduleTick,
    ...face,
    t,
  } as unknown as ScheduleTabProps
  const utils = render(<ScheduleTab {...props} />)
  return utils
}

describe('ScheduleTab', () => {
  it('summarizes a pinned cron job, copies model settings and reports manual failures', async () => {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const face = verbs([record({
      rule: { kind: 'cron', expression: '0 9 * * *', timeZone },
      target: { kind: 'job', model: { provider: 'p', model: 'm' } },
    }), record({ id: 'other', target: { kind: 'session', sessionId: sid('unknown') } })])
    mount(face)
    expect(await screen.findByText(`Cron · 0 9 * * * · ${timeZone}`)).toBeTruthy()
    expect(screen.getByText(/#unknown/)).toBeTruthy()
    expect(screen.getByText(/p\/m/)).toBeTruthy()
    face.runNow.mockResolvedValueOnce({ ok: false, error: { code: 'denied', message: 'denied', details: {} } } as never)
    fireEvent.click(screen.getByText(zh['action.run']))
    expect(await screen.findByText(/denied/)).toBeTruthy()
    for (const value of [run({ status: 'failed', error: 'refused' }), run({ status: 'skipped' })]) {
      face.runNow.mockResolvedValueOnce({ ok: true, value })
      fireEvent.click(screen.getByText(zh['action.run']))
      expect(await screen.findByText(new RegExp(value.error ?? value.status))).toBeTruthy()
    }
    fireEvent.click(screen.getAllByText(zh['action.copy'])[0]!)
    expect(await screen.findByDisplayValue('m')).toBeTruthy()
  })
  it('filters named jobs, copies into a global draft and runs only jobs manually', async () => {
    const face = verbs([record({ name: 'Digest', target: { kind: 'job' } }), record({ id: 'other', prompt: 'weekly', contextMode: 'fresh', status: 'paused' })])
    mount(face)
    expect(await screen.findByText('Digest')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: '立即运行' })).toHaveLength(1)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'DIG' } })
    fireEvent.change(screen.getByLabelText('筛选状态'), { target: { value: 'paused' } })
    expect(screen.getByText(zh['view.none'])).toBeTruthy()
    fireEvent.change(screen.getByLabelText('筛选状态'), { target: { value: 'active' } })
    fireEvent.click(screen.getByText('立即运行'))
    await waitFor(() => { expect(face.runNow).toHaveBeenCalledWith('sched-1') })
    fireEvent.click(screen.getByText('复制'))
    expect(await screen.findByDisplayValue('Digest')).toBeTruthy()
    fireEvent.click(screen.getByText(zh['editor.save']))
    await waitFor(() => { expect(face.createGlobal).toHaveBeenCalledWith(expect.objectContaining({ name: 'Digest', target: { kind: 'job', model: 'default' } })) })
  })
  it('reports a failed zone read without substituting the browser zone', async () => {
    const face = verbs([])
    face.systemTimeZone.mockResolvedValueOnce({ ok: false, error: { message: 'not available' } } as never)
    mount(face)
    fireEvent.click(await screen.findByRole('button', { name: zh['view.create'] }))
    expect((await screen.findByRole('alert')).textContent).toBe(zh['editor.zoneError'])
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('summarizes daily and selected weekdays with their zones and hides paused due dates', async () => {
    const rule = { kind: 'weekly', time: '09:00', timeZone: 'Asia/Shanghai', weekdays: [1, 3] } as const
    mount(verbs([record({ rule, status: 'paused' }), record({ id: 'daily', rule: { ...rule, weekdays: [1, 2, 3, 4, 5, 6, 7] } }),
      record({ id: 'once', rule: { kind: 'at', at: '2027-01-02T00:00Z', timeZone: 'UTC' } })]))
    expect(await screen.findByText('周一 周三 09:00 · Asia/Shanghai')).toBeTruthy()
    expect(screen.getByText('每日 09:00 · Asia/Shanghai')).toBeTruthy()
    expect(screen.getAllByText(/ · UTC( \/|$)/)).toHaveLength(2)
    expect(screen.getByText(`${new Date(2).toLocaleString(undefined, { timeZone: 'Asia/Shanghai' })} · Asia/Shanghai`, { exact: false })).toBeTruthy()
    expect(screen.getByText(zh['due.paused'])).toBeTruthy()
  })
  it('renders the global table with id, target, rule, without fetching run destinations', async () => {
    const rows = [record(), record({
      id: 'sched-2',
      prompt: 'bind check',
      target: { kind: 'session', sessionId: sid('session-b') },
      status: 'paused',
    })]
    const face = verbs(rows, [
      run({ id: 'run-2', scheduleId: 'sched-1', status: 'skipped', attemptedAt: 3 }),
      run({ scheduleId: 'sched-1' }),
      run({ id: 'run-0', scheduleId: 'sched-2', status: 'failed', error: 'boom' }),
    ])
    mount(face)
    await waitFor(() => { expect(screen.getByText('nightly digest')).toBeTruthy() })
    expect(face.runPage).not.toHaveBeenCalled()
    expect(screen.getByText('sched-1'.slice(0, 8))).toBeTruthy()
    // current-target row shows the creator's session; the named row the bound one.
    expect(screen.getByTitle(`本会话 · 主会话 (#${'session-a'.slice(0, 8)})`)).toBeTruthy()
    expect(screen.getByTitle(`指定会话 · 任务会话 (#${'session-b'.slice(0, 8)})`)).toBeTruthy()
    // Rule summary in minutes and the status vocabulary.
    expect(screen.getAllByText(zh['rule.every'].replace('{minutes}', '30')).length).toBe(2)
    expect(screen.getAllByText(zh['status.active']).length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['status.paused']).length).toBeGreaterThan(0)
  })

  it('renders job and at rules, missing moments, completed status, and unknown sessions', async () => {
    const rows = [record({
      id: 'sched-at',
      rule: { kind: 'at', at: '2026-09-11T01:00:00.000Z' },
      target: { kind: 'job' },
      jobSessionId: sid('unknown-session'),
      nextDue: 3,
    }), record({
      id: 'sched-job',
      rule: { kind: 'after', delayMs: 60_000 },
      target: { kind: 'job' },
      nextDue: undefined,
      status: 'done',
    }), record({
      id: 'sched-undef-2',
      target: { kind: 'job' },
      nextDue: undefined,
    })]
    mount(verbs(rows))
    await waitFor(() => { expect(screen.getByTitle('sched-job')).toBeTruthy() })
    expect(screen.getAllByTitle(zh['target.job'])).toHaveLength(3)
    expect(screen.getAllByText('—').length).toBeGreaterThan(0)
    expect(screen.getAllByText(zh['status.done'])).toHaveLength(2)
    const completedRow = screen.getByTitle('sched-job').closest('tr')
    expect(completedRow).not.toBeNull()
    expect(within(completedRow as HTMLElement).queryByRole('button', { name: zh['action.pause'] })).toBeNull()
    expect(screen.getByText(zh['rule.after'].replace('{minutes}', '1'))).toBeTruthy()
  })

  it('does not fetch history and resumes paused rows', async () => {
    const face = verbs([record({ status: 'paused' })])
    mount(face)
    await waitFor(() => { expect(screen.getByText('nightly digest')).toBeTruthy() })
    expect(screen.getByText(zh['run.none'])).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh['action.resume'] }))
    await waitFor(() => { expect(face.update).toHaveBeenCalledWith('sched-1', { status: 'active' }) })
  })

  it('pauses, resumes, and deletes through the global verbs, refreshing after each', async () => {
    const face = verbs([record()])
    mount(face)
    await waitFor(() => { expect(screen.getByText('nightly digest')).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh['action.pause'] }))
    await waitFor(() => { expect(face.update).toHaveBeenCalledWith('sched-1', { status: 'paused' }) })
    fireEvent.click(screen.getByRole('button', { name: zh['action.delete'] }))
    await waitFor(() => { expect(face.remove).toHaveBeenCalledWith('sched-1') })
    await waitFor(() => { expect(screen.getByText(zh['view.empty'])).toBeTruthy() })
  })

  it('shows the loading note first, then the error state with retry', async () => {
    const base = verbs([])
    const listAll = vi.fn(async (): Promise<Listing | Refusal> =>
      ({ ok: false, error: { code: 'denied', message: 'no capability', details: {} } }))
    const face = { ...base, listAll }
    mount(face)
    expect(screen.getByText(zh['view.loading'])).toBeTruthy()
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy() })
    expect(screen.getByText(zh['view.error'])).toBeTruthy()
    listAll.mockResolvedValue({ ok: true, value: [] })
    fireEvent.click(screen.getByRole('button', { name: zh['view.retry'] }))
    await waitFor(() => { expect(screen.getByText(zh['view.empty'])).toBeTruthy() })
  })

  it('refreshes from the header action', async () => {
    const face = verbs([])
    mount(face)
    await waitFor(() => { expect(screen.getByText(zh['view.empty'])).toBeTruthy() })
    const calls = face.listAll.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: zh['view.refresh'] }))
    await waitFor(() => { expect(face.listAll.mock.calls.length).toBe(calls + 1) })
  })

  it('creates a schedule through the drawer bound to the current session', async () => {
    const face = verbs([])
    mount(face)
    await waitFor(() => { expect(screen.getByText(zh['view.empty'])).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh['view.create'] }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText(zh['editor.prompt']), { target: { value: '每天早报' } })
    fireEvent.change(within(dialog).getByLabelText(zh['editor.rule']), { target: { value: 'every' } })
    fireEvent.change(within(dialog).getByLabelText(zh['editor.every']), { target: { value: '15' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(face.create).toHaveBeenCalledTimes(1) })
    const [owner, input] = face.create.mock.calls[0] as [SessionId, ScheduleCreateRemoteInput]
    expect(owner).toBe('session-a')
    expect(input.prompt).toBe('每天早报')
    expect(input.rule.kind).toBe('every')
    expect(input.rule.kind === 'every' && input.rule.intervalMs).toBe(15 * 60_000)
    expect(input.target).toEqual({ kind: 'current' })
    await waitFor(() => { expect(screen.getByText('每天早报')).toBeTruthy() })
  })

  it('edits prompt and rule through the drawer, surfacing run history with its destinations', async () => {
    const edited = record({
      prompt: '旧指令',
      target: { kind: 'session', sessionId: sid('session-b') },
    })
    const face = verbs([edited], [run({ attemptedAt: 5 }), run({ id: 'run-2', attemptedAt: 3, status: 'failed', error: '模型超时' })])
    mount(face)
    await waitFor(() => { expect(screen.getByText('旧指令')).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh['table.edit'] }))
    const dialog = await screen.findByRole('dialog')
    // Edit mode shows the read-only target summary and the run history with
    // each destination session.
    expect(within(dialog).getByText(`指定会话 · 任务会话 (#${'session-b'.slice(0, 8)})`)).toBeTruthy()
    expect(face.runPage).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByText(zh['editor.history']))
    expect((await within(dialog).findAllByText(`任务会话 (#${'session-b'.slice(0, 8)})`)).length).toBeGreaterThan(0)
    expect(within(dialog).getByText('模型超时')).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText(zh['editor.prompt']), { target: { value: '新指令' } })
    fireEvent.change(within(dialog).getByLabelText(zh['editor.rule']), { target: { value: 'after' } })
    fireEvent.change(within(dialog).getByLabelText(zh['editor.after']), { target: { value: '10' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(face.update).toHaveBeenCalledTimes(1) })
    const [id, patch] = face.update.mock.calls[0] as unknown as [string, ScheduleUpdate]
    expect(id).toBe('sched-1')
    expect(patch.prompt).toBe('新指令')
    expect(patch.rule?.kind).toBe('after')
    expect(patch.rule?.kind === 'after' && patch.rule.delayMs).toBe(10 * 60_000)
    await waitFor(() => { expect(screen.getByText('新指令')).toBeTruthy() })
  })

  it('distinguishes failed history reads from an empty page and allows retry', async () => {
    const face = verbs([record({ prompt: 'without history' })])
    face.runPage.mockResolvedValueOnce({ ok: false, error: { code: 'denied', message: 'history unavailable', details: {} } } as never)
    mount(face)
    await waitFor(() => { expect(screen.getByText('without history')).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh['table.edit'] }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByText(zh['editor.history']))
    expect((await within(dialog).findByRole('alert')).textContent).toContain('history unavailable')
    fireEvent.click(within(dialog).getByText(zh['editor.history']))
    expect(await within(dialog).findByText(zh['run.none'])).toBeTruthy()
  })

  it('defaults to a global job when no session is current', async () => {
    const face = verbs([])
    const sessions = { ...sessionsState(), current: undefined } as SessionListState
    mount(face, sessions)
    await waitFor(() => { expect(screen.getByText(zh['view.empty'])).toBeTruthy() })
    fireEvent.click(screen.getByRole('button', { name: zh['view.create'] }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.change(within(dialog).getByLabelText(zh['editor.prompt']), { target: { value: 'fallback owner' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(face.createGlobal).toHaveBeenCalledWith(expect.objectContaining({ target: { kind: 'job', model: 'default' } })) })
  })

  it('adds a row the Host stored elsewhere while the tab stays open, keeping the table in place', async () => {
    const tick = tickSource()
    const face = verbs([record()])
    mount(face, sessionsState(), tick)
    await waitFor(() => { expect(screen.getByText('nightly digest')).toBeTruthy() })
    type Listing = { ok: true; value: ScheduleRecord[] }
    let release: ((listing: Listing) => void) | undefined
    face.listAll.mockImplementationOnce(() => new Promise<Listing>((resolve) => { release = resolve }))
    tick.bump()
    await waitFor(() => { expect(face.listAll).toHaveBeenCalledTimes(2) })
    // A background read keeps the rendered rows and never shows the loading note.
    expect(screen.getByText('nightly digest')).toBeTruthy()
    expect(screen.queryByText(zh['view.loading'])).toBeNull()
    release?.({ ok: true as const, value: [record(), record({ id: 'sched-2', prompt: 'later addition' })] })
    await waitFor(() => { expect(screen.getByText('later addition')).toBeTruthy() })
  })

  it('marks a schedule the Host finished as done, with its latest run', async () => {
    const tick = tickSource()
    const face = verbs([record()])
    mount(face, sessionsState(), tick)
    await waitFor(() => { expect(screen.getByText(zh['run.none'])).toBeTruthy() })
    face.listAll.mockResolvedValue({ ok: true as const, value: [record({ status: 'done', nextDue: undefined, lastRunAt: 2 })] })
    tick.bump()
    await waitFor(() => { expect(screen.getAllByText(zh['status.done'])).toHaveLength(2) })
    expect(screen.getByText(new RegExp(`^${escapeRegExp(new Date(2).toLocaleString())}`))).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh['action.pause'] })).toBeNull()
  })

  it('shows no next run for a schedule marked done by hand, which keeps its stored due moment', async () => {
    mount(verbs([record({ id: 'sched-done', status: 'done', nextDue: 5 })]))
    await waitFor(() => { expect(screen.getAllByText(zh['status.done'])).toHaveLength(2) })
    const row = screen.getByTitle('sched-done').closest('tr')
    expect(row).not.toBeNull()
    expect(within(row as HTMLElement).getByText('—')).toBeTruthy()
  })

  it('drops a row the Host removed elsewhere', async () => {
    const tick = tickSource()
    const face = verbs([record(), record({ id: 'sched-2', prompt: 'removed elsewhere' })])
    mount(face, sessionsState(), tick)
    await waitFor(() => { expect(screen.getByText('removed elsewhere')).toBeTruthy() })
    face.listAll.mockResolvedValue({ ok: true as const, value: [record()] })
    tick.bump()
    await waitFor(() => { expect(screen.queryByText('removed elsewhere')).toBeNull() })
    expect(screen.getByText('nightly digest')).toBeTruthy()
  })

  it('ignores a stale read that succeeds after a newer one answered', async () => {
    const tick = tickSource()
    const face = verbs([record()])
    let releaseStale: ((listing: Listing | Refusal) => void) | undefined
    face.listAll.mockImplementationOnce(() => new Promise<Listing | Refusal>((resolve) => { releaseStale = resolve }))
    mount(face, sessionsState(), tick)
    tick.bump()
    await waitFor(() => { expect(screen.getByText('nightly digest')).toBeTruthy() })
    // The older read answers last with the table it saw; it must not replace the newer rows.
    releaseStale?.({ ok: true as const, value: [record({ id: 'sched-stale', prompt: 'stale row' })] })
    await Promise.resolve()
    expect(face.runPage).not.toHaveBeenCalled()
    expect(screen.queryByText('stale row')).toBeNull()
    expect(screen.getByText('nightly digest')).toBeTruthy()
  })

  it('ignores a stale read that fails after a newer one answered', async () => {
    const tick = tickSource()
    const face = verbs([record()])
    let failStale: ((outcome: Listing | Refusal) => void) | undefined
    face.listAll.mockImplementationOnce(() => new Promise<Listing | Refusal>((resolve) => { failStale = resolve }))
    mount(face, sessionsState(), tick)
    tick.bump()
    await waitFor(() => { expect(screen.getByText('nightly digest')).toBeTruthy() })
    // The older read answers last with a failure; neither its error nor its loading state lands.
    failStale?.({ ok: false, error: { code: 'denied', message: 'stale refusal', details: {} } })
    await waitFor(() => { expect(face.listAll).toHaveBeenCalledTimes(2) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('nightly digest')).toBeTruthy()
  })
})
