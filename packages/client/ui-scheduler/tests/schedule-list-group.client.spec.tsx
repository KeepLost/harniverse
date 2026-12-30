// @vitest-environment jsdom
import { useEffect, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ScheduleRecord } from '@deepseek-ai/dsh-scheduler/client'
import { ScheduleListGroup, type ScheduleListGroupProps, type ScheduleTickSource } from '../src/client/ScheduleListGroup.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t: ScheduleListGroupProps['t'] = makeTranslate(zh)

/** One finished record: no due moment is left. */
function finished(id = 'done-1'): ScheduleRecord {
  const row = record({ id, status: 'done' })
  delete (row as { nextDue?: number }).nextDue
  return row
}

/** One tick source stub; `bump` moves the snapshot the group subscribes to. */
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
function tickSeat(tick: ReturnType<typeof tickSource>): NonNullable<ScheduleListGroupProps['useScheduleTick']> {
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

function props(face: Face, tick = tickSource()): ScheduleListGroupProps {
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
    groupClass: 'group',
    headingClass: 'heading',
    useScheduleTick: tickSeat(tick),
    t,
  } as unknown as ScheduleListGroupProps
}

/** The schedule list, present exactly while the group has a row to show. */
function list(): HTMLElement | null {
  return screen.queryByRole('list', { name: zh['list.aria'] })
}

describe('ScheduleListGroup', () => {
  it('renders nothing while the first refresh is pending and when nothing delivers into the session', async () => {
    const face: Face = { rows: [] }
    const { container } = render(<ScheduleListGroup {...props(face)} />)
    expect(container.firstChild).toBeNull()
    await waitFor(() => { expect(screen.queryByRole('heading')).toBeNull() })
    expect(list()).toBeNull()
  })

  it('stays hidden when the refresh fails', async () => {
    const rendered = props({ rows: [] })
    vi.mocked(rendered.onRefresh).mockResolvedValue({ ok: false, error: { code: 'internal', message: 'unreachable', details: {} } })
    const { container } = render(<ScheduleListGroup {...rendered} />)
    await waitFor(() => { expect(rendered.onRefresh).toHaveBeenCalled() })
    expect(container.firstChild).toBeNull()
  })

  it('lists rows with due moments and their verbs under the heading chrome the surface hands it', async () => {
    const face: Face = { rows: [record()] }
    render(<ScheduleListGroup {...props(face)} />)
    const heading = await screen.findByRole('heading', { name: zh['group.schedules'] })
    expect(heading.className).toBe('heading')
    const group = heading.parentElement!
    expect(group.className).toBe('group')
    const rows = within(group).getByRole('list', { name: zh['list.aria'] })
    const row = within(rows).getByRole('listitem')
    expect(row.textContent).toContain('nightly digest')
    expect(within(rows).getAllByRole('button', { name: zh['action.pause'] })).toHaveLength(1)
    expect(within(rows).getAllByRole('button', { name: zh['action.delete'] })).toHaveLength(1)
  })

  it('shows a paused row as recalculated on resume with a resume verb', async () => {
    const face: Face = { rows: [record({ status: 'paused' })] }
    render(<ScheduleListGroup {...props(face)} />)
    const rows = await screen.findByRole('list', { name: zh['list.aria'] })
    expect(within(rows).getByText(zh['due.paused'])).toBeTruthy()
    expect(within(rows).getAllByRole('button', { name: zh['action.resume'] })).toHaveLength(1)
  })

  it('pause and delete go through the verbs and refresh afterwards', async () => {
    const face: Face = { rows: [record(), record({ id: 'sched-2', status: 'paused' })] }
    const rendered = props(face)
    render(<ScheduleListGroup {...rendered} />)
    fireEvent.click(await screen.findByRole('button', { name: zh['action.pause'] }))
    await waitFor(() => { expect(rendered.onUpdate).toHaveBeenCalledWith('sched-1', { status: 'paused' }) })
    const resumes = await screen.findAllByRole('button', { name: zh['action.resume'] })
    fireEvent.click(resumes[0]!)
    await waitFor(() => { expect(rendered.onUpdate).toHaveBeenCalledWith('sched-2', { status: 'active' }) })
    const deletes = await screen.findAllByRole('button', { name: zh['action.delete'] })
    fireEvent.click(deletes[1]!)
    await waitFor(() => { expect(rendered.onRemove).toHaveBeenCalledWith('sched-2') })
  })

  it('disables both verbs of the row a mutation is busy on, then re-enables them once the re-read lands', async () => {
    let release: ((value: { ok: true; value: ScheduleRecord | undefined }) => void) | undefined
    const rendered = props({
      rows: [record()],
      update: () => new Promise((resolve) => { release = resolve }),
    })
    render(<ScheduleListGroup {...rendered} />)
    fireEvent.click(await screen.findByRole('button', { name: zh['action.pause'] }))
    await waitFor(() => { expect(screen.getByRole('button', { name: zh['action.pause'] }).hasAttribute('disabled')).toBe(true) })
    expect(screen.getByRole('button', { name: zh['action.delete'] }).hasAttribute('disabled')).toBe(true)
    release?.({ ok: true, value: record({ status: 'paused' }) })
    await waitFor(() => { expect(screen.getByRole('button', { name: zh['action.pause'] }).hasAttribute('disabled')).toBe(false) })
    expect(screen.getByRole('button', { name: zh['action.delete'] }).hasAttribute('disabled')).toBe(false)
  })

  it('settled rows render without action buttons and name themselves finished', async () => {
    const face: Face = { rows: [finished()] }
    render(<ScheduleListGroup {...props(face)} />)
    const rows = await screen.findByRole('list', { name: zh['list.aria'] })
    expect(within(rows).queryByRole('button', { name: zh['action.pause'] })).toBeNull()
    expect(within(rows).queryByRole('button', { name: zh['action.delete'] })).toBeNull()
    expect(within(rows).getByText(zh['due.none'])).toBeDefined()
  })

  it('appears once a schedule is stored for the session after mount, without a reload', async () => {
    const tick = tickSource()
    const face: Face = { rows: [] }
    const rendered = props(face, tick)
    const { container } = render(<ScheduleListGroup {...rendered} />)
    await waitFor(() => { expect(rendered.onRefresh).toHaveBeenCalledTimes(1) })
    expect(container.firstChild).toBeNull()
    // The Host stored a schedule delivering into this session from elsewhere.
    vi.mocked(rendered.onRefresh).mockImplementation(async () => ({ ok: true as const, value: [record()] }))
    tick.bump()
    await screen.findByRole('heading', { name: zh['group.schedules'] })
    expect(rendered.onRefresh).toHaveBeenCalledTimes(2)
  })

  it('withdraws once the Host removes the last schedule', async () => {
    const tick = tickSource()
    const rendered = props({ rows: [record()] }, tick)
    render(<ScheduleListGroup {...rendered} />)
    await screen.findByRole('heading', { name: zh['group.schedules'] })
    vi.mocked(rendered.onRefresh).mockImplementation(async () => ({ ok: true as const, value: [] }))
    tick.bump()
    await waitFor(() => { expect(screen.queryByRole('heading')).toBeNull() })
    expect(list()).toBeNull()
  })

  it('keeps the newest listing when two refreshes overlap', async () => {
    const tick = tickSource()
    let releaseStale: ((value: { ok: true; value: ScheduleRecord[] }) => void) | undefined
    const rendered = props({ rows: [] }, tick)
    vi.mocked(rendered.onRefresh).mockImplementationOnce(() => new Promise((resolve) => { releaseStale = resolve }))
      .mockImplementation(async () => ({ ok: true as const, value: [record()] }))
    render(<ScheduleListGroup {...rendered} />)
    tick.bump()
    await screen.findByRole('heading', { name: zh['group.schedules'] })
    // The older read answers last with the empty set it saw; it must not land.
    releaseStale?.({ ok: true as const, value: [] })
    await waitFor(() => { expect(rendered.onRefresh).toHaveBeenCalledTimes(2) })
    expect(screen.getByRole('list', { name: zh['list.aria'] })).toBeDefined()
  })
})
