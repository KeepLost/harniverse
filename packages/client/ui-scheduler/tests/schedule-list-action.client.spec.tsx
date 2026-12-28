// @vitest-environment jsdom
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ScheduleRecord } from '@deepseek-ai/dsh-scheduler/client'
import { ScheduleListAction, type ScheduleListActionProps, type ScheduleTickSource } from '../src/client/ScheduleListAction.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t: ScheduleListActionProps['t'] = makeTranslate(zh)

/** One finished record: no due moment is left. */
function finished(id = 'done-1'): ScheduleRecord {
  const row = record({ id, status: 'done' })
  delete (row as { nextDue?: number }).nextDue
  return row
}

/** One tick source stub; `bump` moves the snapshot the action subscribes to. */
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

/** Mirror of the renderer-bound selector hook: it subscribes to the bare source and re-renders on every bump. */
function tickSeat(tick: ReturnType<typeof tickSource>): NonNullable<ScheduleListActionProps['useScheduleTick']> {
  function useScheduleTick<S>(selector: (snapshot: number) => S): S {
    const [snapshot, setSnapshot] = useState(tick.source.getSnapshot())
    useEffect(() => tick.source.subscribe(() => { setSnapshot(tick.source.getSnapshot()) }), [tick.source])
    return selector(snapshot)
  }
  return useScheduleTick
}

function record(over: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'sched-1',
    prompt: 'nightly digest',
    rule: { kind: 'after', delayMs: 60_000 },
    target: { kind: 'current' },
    contextMode: 'continue',
    status: 'active',
    createdBy: { kind: 'user', sessionId: 'session' },
    createdAt: 1,
    nextDue: 2,
    ...over,
  } as ScheduleRecord
}

interface Face {
  rows: ScheduleRecord[]
  update?: (id: string, patch: { status?: 'active' | 'paused' }) => Promise<{ ok: true; value: ScheduleRecord | undefined }>
  remove?: (id: string) => Promise<{ ok: true; value: boolean }>
}

function props(face: Face, tick = tickSource()): ScheduleListActionProps {
  const update = face.update ?? vi.fn(async (id: string, patch: { status?: 'active' | 'paused' }) => ({
    ok: true as const,
    value: face.rows.find(row => row.id === id) !== undefined
      ? { ...face.rows.find(row => row.id === id)!, ...patch }
      : undefined,
  }))
  const remove = face.remove ?? vi.fn(async () => ({ ok: true as const, value: true }))
  return {
    onRefresh: vi.fn(async () => ({ ok: true as const, value: face.rows })),
    onUpdate: update,
    onRemove: remove,
    sessionId: 'session',
    useScheduleTick: tickSeat(tick),
    t,
  } as unknown as ScheduleListActionProps
}

/** The trigger's accessible name for one count under the active label. */
function activeName(count: number): string {
  return zh[count === 1 ? 'count.active.one' : 'count.active.other'].replace('{count}', String(count))
}

describe('ScheduleListAction', () => {
  it('renders nothing while the first refresh is pending and when the session owns none', async () => {
    const face: Face = { rows: [] }
    const { container } = render(<ScheduleListAction {...props(face)} />)
    expect(container.firstChild).toBeNull()
    await waitFor(() => { expect(screen.queryByRole('button')).toBeNull() })
  })

  it('stays hidden when the refresh fails', async () => {
    const rendered = props({ rows: [] })
    vi.mocked(rendered.onRefresh).mockResolvedValue({ ok: false, error: { code: 'internal', message: 'unreachable', details: {} } })
    const { container } = render(<ScheduleListAction {...rendered} />)
    await waitFor(() => { expect(rendered.onRefresh).toHaveBeenCalled() })
    expect(container.firstChild).toBeNull()
  })

  it('closes on outside pointerdown and on Escape, staying open for inside clicks and other keys', async () => {
    const face: Face = { rows: [record()] }
    render(<ScheduleListAction {...props(face)} />)
    const trigger = await screen.findByRole('button', { name: zh['count.active.one'].replace('{count}', '1') })
    fireEvent.click(trigger)
    const list = screen.getByRole('list', { name: zh['list.aria'] })
    expect(list).toBeDefined()
    fireEvent.pointerDown(list.firstChild ?? list)
    expect(screen.getByRole('list', { name: zh['list.aria'] })).toBeDefined()
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(screen.getByRole('list', { name: zh['list.aria'] })).toBeDefined()
    fireEvent.pointerDown(window)
    expect(screen.getByRole('list', { name: zh['list.aria'] })).toBeDefined()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('list', { name: zh['list.aria'] })).toBeNull()
    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByRole('list', { name: zh['list.aria'] }), { key: 'Escape' })
    expect(screen.queryByRole('list', { name: zh['list.aria'] })).toBeNull()
  })

  it('closes itself when a mutation refresh empties the list while open', async () => {
    const face: Face = { rows: [record()] }
    const rendered = props(face)
    render(<ScheduleListAction {...rendered} />)
    const trigger = await screen.findByRole('button')
    fireEvent.click(trigger)
    expect(screen.getByRole('list', { name: zh['list.aria'] })).toBeDefined()
    const emptyFace: Face = { rows: [] }
    const emptied = props(emptyFace)
    vi.mocked(rendered.onRefresh).mockImplementation(emptied.onRefresh)
    fireEvent.click(screen.getByRole('button', { name: zh['action.pause'] }))
    await waitFor(() => { expect(screen.queryByRole('list', { name: zh['list.aria'] })).toBeNull() })
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('uses plural labels for multiple rows', async () => {
    const face: Face = { rows: [record(), record({ id: 'sched-2' })] }
    render(<ScheduleListAction {...props(face)} />)
    await screen.findByRole('button', { name: zh['count.active.other'].replace('{count}', '2') })
    const pausedFace: Face = { rows: [record({ status: 'paused' }), record({ id: 'p2', status: 'paused' })] }
    render(<ScheduleListAction {...props(pausedFace)} />)
    await screen.findAllByRole('button', { name: zh['count.paused.other'].replace('{count}', '2') })
  })

  it('shows the trigger after rows arrive and lists them with due moments', async () => {
    const face: Face = { rows: [record()] }
    render(<ScheduleListAction {...props(face)} />)
    const trigger = await screen.findByRole('button', { name: zh['count.active.one'].replace('{count}', '1') })
    fireEvent.click(trigger)
    const list = await screen.findByRole('list', { name: zh['list.aria'] })
    const row = within(list).getByRole('listitem')
    expect(row.textContent).toContain('nightly digest')
    expect(within(list).getAllByRole('button', { name: zh['action.pause'] })).toHaveLength(1)
    expect(within(list).getAllByRole('button', { name: zh['action.delete'] })).toHaveLength(1)
  })

  it('counts paused rows under the paused label', async () => {
    const face: Face = { rows: [record({ status: 'paused' })] }
    render(<ScheduleListAction {...props(face)} />)
    fireEvent.click(await screen.findByRole('button', { name: zh['count.paused.one'].replace('{count}', '1') }))
    expect(screen.getByText(zh['due.paused'])).toBeTruthy()
  })

  it('pause and delete go through the verbs and refresh afterwards', async () => {
    const face: Face = { rows: [record(), record({ id: 'sched-2', status: 'paused' })] }
    const rendered = props(face)
    render(<ScheduleListAction {...rendered} />)
    const trigger = await screen.findByRole('button', { name: zh['count.active.one'].replace('{count}', '1') })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('button', { name: zh['action.pause'] }))
    await waitFor(() => { expect(rendered.onUpdate).toHaveBeenCalledWith('sched-1', { status: 'paused' }) })
    const resumes = await screen.findAllByRole('button', { name: zh['action.resume'] })
    fireEvent.click(resumes[0]!)
    await waitFor(() => { expect(rendered.onUpdate).toHaveBeenCalledWith('sched-2', { status: 'active' }) })
    const deletes = await screen.findAllByRole('button', { name: zh['action.delete'] })
    fireEvent.click(deletes[1]!)
    await waitFor(() => { expect(rendered.onRemove).toHaveBeenCalledWith('sched-2') })
  })

  it('settled rows render without action buttons', async () => {
    const face: Face = { rows: [finished()] }
    render(<ScheduleListAction {...props(face)} />)
    const trigger = await screen.findByRole('button')
    fireEvent.click(trigger)
    const list = await screen.findByRole('list', { name: zh['list.aria'] })
    expect(within(list).queryByRole('button', { name: zh['action.pause'] })).toBeNull()
    expect(within(list).queryByRole('button', { name: zh['action.delete'] })).toBeNull()
    expect(within(list).getByText(zh['due.none'])).toBeDefined()
  })

  it('appears once a schedule is stored for the session after mount, without a reload', async () => {
    const tick = tickSource()
    const face: Face = { rows: [] }
    const rendered = props(face, tick)
    const { container } = render(<ScheduleListAction {...rendered} />)
    await waitFor(() => { expect(rendered.onRefresh).toHaveBeenCalledTimes(1) })
    expect(container.firstChild).toBeNull()
    // The Host stored a schedule for this session from elsewhere.
    vi.mocked(rendered.onRefresh).mockImplementation(async () => ({ ok: true as const, value: [record()] }))
    tick.bump()
    await screen.findByRole('button', { name: activeName(1) })
    expect(rendered.onRefresh).toHaveBeenCalledTimes(2)
  })

  it('names a finished schedule as finished instead of running or paused', async () => {
    const tick = tickSource()
    const rendered = props({ rows: [record()] }, tick)
    render(<ScheduleListAction {...rendered} />)
    await screen.findByRole('button', { name: activeName(1) })
    // Marked finished without a dispatch, the stored due moment is kept.
    vi.mocked(rendered.onRefresh).mockImplementation(async () => ({ ok: true as const, value: [record({ status: 'done' })] }))
    tick.bump()
    const trigger = await screen.findByRole('button', { name: zh['count.done.one'].replace('{count}', '1') })
    fireEvent.click(trigger)
    const list = await screen.findByRole('list', { name: zh['list.aria'] })
    expect(within(list).queryByRole('button')).toBeNull()
    expect(within(list).getByText(zh['due.none'])).toBeDefined()
  })

  it('counts paused schedules ahead of finished ones when none is running', async () => {
    const face: Face = { rows: [record({ id: 'p1', status: 'paused' }), finished()] }
    render(<ScheduleListAction {...props(face)} />)
    await screen.findByRole('button', { name: zh['count.paused.one'].replace('{count}', '1') })
    render(<ScheduleListAction {...props({ rows: [finished('done-1'), finished('done-2')] })} />)
    await screen.findAllByRole('button', { name: zh['count.done.other'].replace('{count}', '2') })
  })

  it('drops the entry once the Host removes the last schedule', async () => {
    const tick = tickSource()
    const rendered = props({ rows: [record()] }, tick)
    render(<ScheduleListAction {...rendered} />)
    await screen.findByRole('button', { name: activeName(1) })
    vi.mocked(rendered.onRefresh).mockImplementation(async () => ({ ok: true as const, value: [] }))
    tick.bump()
    await waitFor(() => { expect(screen.queryByRole('button')).toBeNull() })
  })

  it('keeps the newest listing when two refreshes overlap', async () => {
    const tick = tickSource()
    let releaseStale: ((value: { ok: true; value: ScheduleRecord[] }) => void) | undefined
    const rendered = props({ rows: [] }, tick)
    vi.mocked(rendered.onRefresh).mockImplementationOnce(() => new Promise((resolve) => { releaseStale = resolve }))
      .mockImplementation(async () => ({ ok: true as const, value: [record()] }))
    render(<ScheduleListAction {...rendered} />)
    tick.bump()
    await screen.findByRole('button', { name: activeName(1) })
    // The older read answers last with the empty set it saw; it must not land.
    releaseStale?.({ ok: true as const, value: [] })
    await waitFor(() => { expect(rendered.onRefresh).toHaveBeenCalledTimes(2) })
    expect(screen.getByRole('button', { name: activeName(1) })).toBeDefined()
  })
})
