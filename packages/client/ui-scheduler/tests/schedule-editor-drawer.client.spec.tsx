// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { ScheduleCreateRemoteInput, ScheduleRecord } from '@deepseek-ai/dsh-scheduler/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import {
  ScheduleEditorDrawer,
  type ScheduleEditorDrawerProps,
} from '../src/client/ScheduleEditorDrawer.tsx'
import { zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const t: ScheduleEditorDrawerProps['t'] = makeTranslate(zh)

const sessionLabel = (id: SessionId): string => `session:${id}`

function record(over: Partial<ScheduleRecord> = {}): ScheduleRecord {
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

type RemoteOk<T> = { ok: true; value: T }
type RemoteErr = { ok: false; error: { code: string; message: string; details: object } }

function verbs() {
  return {
    preview: vi.fn(async (): Promise<RemoteOk<number[]> | RemoteErr> => ({ ok: true, value: [1, 2, 3] })),
    runPage: vi.fn(async (): ReturnType<ScheduleEditorDrawerProps['verbs']['runPage']> => ({ ok: true, value: { runs: [], hasMore: false } })),
    createGlobal: vi.fn(async (_input: ScheduleCreateRemoteInput) => ({ ok: true as const, value: record() })),
    create: vi.fn(async (): Promise<RemoteOk<ScheduleRecord> | RemoteErr> => ({ ok: true, value: record() })),
    update: vi.fn(async (): Promise<RemoteOk<ScheduleRecord | undefined> | RemoteErr> => ({ ok: true, value: record() })),
    remove: vi.fn(async (): Promise<RemoteOk<boolean> | RemoteErr> => ({ ok: true, value: true })),
  }
}

function mount(props: Partial<ScheduleEditorDrawerProps> & { record?: ScheduleRecord } = {}) {
  const face = verbs()
  const onClose = vi.fn()
  const onSaved = vi.fn(async () => {})
  const sessionIds = props.sessionIds ?? ['session-a', 'session-b'] as SessionId[]
  render(
    <ScheduleEditorDrawer
      systemZone={props.systemZone ?? 'UTC'}
      record={props.record}
      ownerSessionId={'ownerSessionId' in props ? props.ownerSessionId : ('session-a' as SessionId)}
      sessionIds={sessionIds}
      sessionLabel={sessionLabel}
      copy={props.copy}
      verbs={face}
      onClose={onClose}
      onSaved={onSaved}
      t={t}
    />,
  )
  return { face, onClose, onSaved }
}

describe('ScheduleEditorDrawer', () => {
  it('copies a different creator’s current target as a named session without rounding its instant', async () => {
    const rule = { kind: 'at', at: '2099-01-02T03:04:55.000Z', timeZone: 'UTC' } as const
    const { face } = mount({ copy: record({ rule }), ownerSessionId: 'session-b' as SessionId })
    expect(screen.getByDisplayValue('session:session-a')).toBeTruthy()
    fireEvent.click(screen.getByText(zh['editor.save']))
    expect(face.createGlobal).toHaveBeenCalledWith(expect.objectContaining({ rule, target: { kind: 'session', sessionId: 'session-a' } }))
  })
  const change = (label: keyof typeof zh, value: string): void => {
    fireEvent.change(screen.getByLabelText(zh[label]), { target: { value } })
  }

  it('edits the name and cron expression without sending other rule fields', async () => {
    const { face } = mount({ record: record({ name: 'old', rule: { kind: 'cron', expression: '0 9 * * *', timeZone: 'UTC' } }) })
    expect(screen.getByDisplayValue('old').getAttribute('maxlength')).toBe('120')
    change('editor.name', 'x'.repeat(121))
    expect(screen.getByText(zh['editor.save']).hasAttribute('disabled')).toBe(true)
    change('editor.name', 'x'.repeat(120))
    change('kind.cron', '0 7 * * *')
    fireEvent.click(screen.getByText(zh['editor.save']))
    expect(face.update).toHaveBeenCalledWith('sched-1', {
      name: 'x'.repeat(120), rule: { kind: 'cron', expression: '0 7 * * *', timeZone: 'UTC' },
    })
  })

  it('uses the stored RRULE instant for preview and handles invalid and exhausted rules', async () => {
    const rule = { kind: 'rrule', expression: 'FREQ=DAILY', timeZone: 'UTC', start: '2099-01-02T03:04:45.000Z' } as const
    const { face } = mount({ record: record({ rule }) })
    face.preview.mockResolvedValueOnce({ ok: false, error: { code: 'bad', message: 'invalid rule', details: {} } })
    fireEvent.click(screen.getByText(zh['editor.preview']))
    expect((await screen.findByRole('alert')).textContent).toContain('invalid rule')
    expect(face.preview).toHaveBeenCalledWith(rule)
    face.preview.mockResolvedValueOnce({ ok: true, value: [] })
    fireEvent.click(screen.getByText(zh['editor.preview']))
    expect(await screen.findByText(zh['editor.noRuns'])).toBeTruthy()
    change('kind.rrule', 'FREQ=WEEKLY')
    expect(screen.queryByText(zh['editor.noRuns'])).toBeNull()
    fireEvent.click(screen.getByText(zh['editor.save']))
    expect(face.update).toHaveBeenCalledWith('sched-1', { rule: { ...rule, expression: 'FREQ=WEEKLY' } })
  })

  it('rejects a spring gap and resolves a fall overlap to the earlier instant', async () => {
    const { face } = mount({ systemZone: 'America/New_York' })
    change('editor.rule', 'every')
    change('editor.first', 'at')
    change('editor.start', '2030-03-10T02:30')
    fireEvent.click(screen.getByText(zh['editor.preview']))
    expect((await screen.findByRole('alert')).textContent).toContain(zh['editor.invalid'])
    expect(face.preview).not.toHaveBeenCalled()
    change('editor.start', '2030-11-03T01:30')
    fireEvent.click(screen.getByText(zh['editor.preview']))
    expect(await screen.findAllByRole('listitem')).toHaveLength(3)
    expect(face.preview).toHaveBeenCalledWith({ kind: 'every', intervalMs: 300000, anchor: '2030-11-03T05:30:00.000Z' })
  })

  it('allows a fractional initial delay independent of the interval', async () => {
    const { face } = mount({ record: record() })
    vi.spyOn(Date, 'now').mockReturnValue(1000)
    change('editor.first', 'delay')
    change('editor.firstDelay', '0')
    expect(screen.getByText(zh['editor.save']).hasAttribute('disabled')).toBe(true)
    change('editor.firstDelay', '0.25')
    fireEvent.click(screen.getByText(zh['editor.save']))
    expect(face.update).toHaveBeenCalledWith('sched-1', { rule: { kind: 'every', intervalMs: 1800000, anchor: new Date(16000).toISOString() } })
  })

  it('sets job parameters and requires both parts of an explicit model', async () => {
    const { face } = mount()
    change('editor.prompt', 'job')
    change('editor.target', 'job')
    change('editor.cwd', '/work')
    change('editor.preset', 'review')
    change('editor.modelMode', 'fixed')
    change('editor.provider', 'provider')
    expect(screen.getByText(zh['editor.save']).hasAttribute('disabled')).toBe(true)
    change('editor.model', 'model')
    fireEvent.click(screen.getByText(zh['editor.save']))
    expect(face.createGlobal).toHaveBeenCalledWith(expect.objectContaining({
      target: { kind: 'job', cwd: '/work', preset: 'review', model: { provider: 'provider', model: 'model' } },
    }))
  })

  it('can explicitly inherit the creating session defaults', async () => {
    const { face } = mount()
    change('editor.prompt', 'job')
    change('editor.target', 'job')
    change('editor.modelMode', 'inherit')
    fireEvent.click(screen.getByText(zh['editor.save']))
    expect(face.create).toHaveBeenCalledWith('session-a', expect.objectContaining({ target: { kind: 'job' } }))
  })
  it('previews a zoned RRULE through the Host and saves its UTC start', async () => {
    const { face } = mount({ systemZone: 'Asia/Shanghai' })
    fireEvent.change(screen.getByLabelText(zh['editor.rule']), { target: { value: 'rrule' } })
    fireEvent.change(screen.getByLabelText('RRULE'), { target: { value: 'FREQ=DAILY' } })
    fireEvent.change(screen.getByLabelText('首次时间'), { target: { value: '2099-01-02T09:00' } })
    fireEvent.click(screen.getByText('预览未来三次'))
    expect(await screen.findByRole('list')).toBeTruthy()
    const rule = { kind: 'rrule', expression: 'FREQ=DAILY', timeZone: 'Asia/Shanghai', start: '2099-01-02T01:00:00.000Z' }
    expect(face.preview).toHaveBeenCalledWith(rule)
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'daily' } })
    fireEvent.click(screen.getByText(zh['editor.save']))
    await waitFor(() => { expect(face.create).toHaveBeenCalledWith('session-a', expect.objectContaining({ rule })) })
  })
  it('pins the host zone by default and offers the browser and named zones explicitly', async () => {
    const { face } = mount({ systemZone: 'Asia/Shanghai' })
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'calendar' } })
    const kind = screen.getByLabelText(zh['editor.rule'])
    fireEvent.change(kind, { target: { value: 'daily' } })
    const zone = screen.getByLabelText(zh['editor.zone']) as HTMLSelectElement
    expect(zone.value).toBe('system')
    expect(zone.selectedOptions[0]?.text).toContain('Asia/Shanghai')
    fireEvent.change(zone, { target: { value: 'browser' } })
    expect(zone.selectedOptions[0]?.text).toContain(Intl.DateTimeFormat().resolvedOptions().timeZone)
    fireEvent.change(zone, { target: { value: 'UTC' } })
    fireEvent.change(zone, { target: { value: 'system' } })
    fireEvent.change(kind, { target: { value: 'weekly' } })
    for (const label of [zh['editor.weekend'], '周六', '周日']) fireEvent.click(screen.getByRole('button', { name: label }))
    const save = screen.getByRole('button', { name: zh['editor.save'] })
    expect(save.hasAttribute('disabled')).toBe(true)
    for (const label of [zh['editor.workweek'], '周日', '周二']) fireEvent.click(screen.getByRole('button', { name: label }))
    fireEvent.click(save)
    await waitFor(() => {
      expect(face.create).toHaveBeenCalledWith('session-a', expect.objectContaining({
        rule: { kind: 'weekly', time: '09:00', weekdays: [1, 3, 4, 5, 7], timeZone: 'Asia/Shanghai' },
      }))
    })
  })

  it('edits a weekly rule to daily in a named zone', async () => {
    const { face } = mount({ record: record({ rule: { kind: 'weekly', time: '17:15', weekdays: [2, 6], timeZone: 'America/New_York' } }) })
    expect(screen.getByDisplayValue('America/New_York')).toBeTruthy()
    fireEvent.change(screen.getByLabelText(zh['editor.rule']), { target: { value: 'daily' } })
    fireEvent.change(screen.getByLabelText(zh['editor.zone']), { target: { value: 'Asia/Shanghai' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => {
      expect(face.update).toHaveBeenCalledWith('sched-1', {
        rule: { kind: 'weekly', time: '17:15', weekdays: [1, 2, 3, 4, 5, 6, 7], timeZone: 'Asia/Shanghai' },
      })
    })
  })
  it('retains the saved zone and daily selection when reopening all seven days', () => {
    mount({ record: record({ rule: { kind: 'weekly', time: '17:15', weekdays: [1, 2, 3, 4, 5, 6, 7], timeZone: 'UTC' } }) })
    expect(screen.getByDisplayValue(zh['kind.daily'])).toBeTruthy()
    const kind = screen.getByLabelText(zh['editor.rule'])
    fireEvent.change(kind, { target: { value: 'every' } })
    fireEvent.change(kind, { target: { value: 'daily' } })
    expect(screen.getByDisplayValue('17:15')).toBeTruthy()
  })
  it('preserves the exact instant when only the instruction changes', async () => {
    const { face } = mount({ systemZone: 'Asia/Shanghai', record: record({ rule: { kind: 'at', at: '2099-01-02T03:04:45.123Z' } }) })
    expect(screen.getByDisplayValue('2099-01-02T11:04')).toBeTruthy()
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'only prompt' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(face.update).toHaveBeenCalledWith('sched-1', { prompt: 'only prompt' }) })
  })
  it('blocks fixed intervals outside five minutes to thirty days', () => {
    mount({ record: record() })
    const save = screen.getByRole('button', { name: zh['editor.save'] })
    for (const value of ['1', '43201', '4.99']) {
      fireEvent.change(screen.getByLabelText(zh['editor.every']), { target: { value } })
      expect(save.hasAttribute('disabled')).toBe(true)
    }
  })
  it('creates with a named-session target selected from the session list', async () => {
    const { face, onClose } = mount()
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: '周报' } })
    fireEvent.change(screen.getByLabelText(zh['editor.target']), { target: { value: 'session' } })
    fireEvent.change(screen.getByLabelText(zh['editor.targetSession']), { target: { value: 'session-b' } })
    change('editor.context', 'fresh')
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => {
      expect(face.createGlobal).toHaveBeenCalledWith({
        prompt: '周报',
        rule: { kind: 'after', delayMs: 5 * 60_000 },
        target: { kind: 'session', sessionId: 'session-b' },
        contextMode: 'fresh',
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('creates a fresh job schedule at an explicit time', async () => {
    const { face } = mount()
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: '新鲜任务' } })
    fireEvent.change(screen.getByLabelText(zh['editor.target']), { target: { value: 'job' } })
    fireEvent.change(screen.getByLabelText(zh['editor.rule']), { target: { value: 'at' } })
    fireEvent.change(screen.getByLabelText(zh['editor.at']), { target: { value: '2099-01-02T03:04' } })
    expect(screen.queryByLabelText(zh['editor.context'])).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(face.createGlobal).toHaveBeenCalledTimes(1) })
    const input = face.createGlobal.mock.calls[0]?.[0]
    expect(input?.target).toEqual({ kind: 'job', model: 'default' })
    expect(input?.contextMode).toBe('fresh')
    expect(input?.rule.kind).toBe('at')
  })

  it('renders a skipped run with its archived-target label', async () => {
    const run = {
      id: 'run-1', scheduleId: 'sched-1', ownerSessionId: 'session-a' as SessionId, targetSessionId: 'session-b' as SessionId,
      dueAt: 1, attemptedAt: 2, status: 'skipped' as const,
    }
    const { face } = mount({ record: record() })
    face.runPage.mockResolvedValueOnce({ ok: true, value: { runs: [run], hasMore: true, cursor: 'older' } })
    face.runPage.mockResolvedValueOnce({ ok: true, value: { runs: [{ ...run, id: 'old', turn: 4, trigger: 'manual' }], hasMore: false } })
    fireEvent.click(screen.getByText(zh['editor.history']))
    fireEvent.click(await screen.findByText(zh['editor.older']))
    expect(await screen.findByText('第 4 轮')).toBeTruthy()
    expect(screen.getAllByText(/已跳过（目标会话已归档）/)).toHaveLength(2)
    expect(face.runPage).toHaveBeenLastCalledWith('sched-1', 'older')
    expect(screen.queryByText(zh['editor.older'])).toBeNull()
  })

  it('falls back to an empty target session when creation has no owner or sessions', () => {
    mount({ ownerSessionId: undefined, sessionIds: [] })
    fireEvent.change(screen.getByLabelText(zh['editor.target']), { target: { value: 'session' } })
    const targetSession = screen.getByLabelText(zh['editor.targetSession']) as unknown as { value: string }
    expect(targetSession.value).toBe('')
  })

  it('keeps save disabled until the prompt is non-empty', () => {
    mount()
    const save = screen.getByRole('button', { name: zh['editor.save'] })
    expect(save.getAttribute('disabled')).not.toBeNull()
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'x' } })
    expect(save.getAttribute('disabled')).toBeNull()
  })

  it('ignores a submit while the draft is invalid', () => {
    mount()
    fireEvent.submit(screen.getByRole('dialog').querySelector('form') as HTMLFormElement)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('closes without verbs when nothing changed in edit mode', async () => {
    const { face, onClose } = mount({ record: record() })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    expect(face.update).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('surfaces a failed save as an alert and stays open', async () => {
    const { face } = mount({ record: record() })
    face.update.mockResolvedValue({ ok: false, error: { code: 'denied', message: 'capability missing', details: {} } })
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'next' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy() })
    expect(screen.getByText(zh['editor.failure'].replace('{error}', 'capability missing'))).toBeTruthy()
  })

  it('surfaces a non-Error create rejection as text', async () => {
    const { face } = mount()
    face.create.mockRejectedValue('create failed')
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'next' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(screen.getByText(zh['editor.failure'].replace('{error}', 'create failed'))).toBeTruthy() })
  })

  it('surfaces a failed create result as an alert', async () => {
    const { face } = mount()
    face.create.mockResolvedValue({ ok: false, error: { code: 'denied', message: 'create denied', details: {} } })
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'next' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(screen.getByText(zh['editor.failure'].replace('{error}', 'create denied'))).toBeTruthy() })
  })

  it('surfaces a failed delete as an alert and stays open', async () => {
    const { face, onClose } = mount({ record: record() })
    face.remove.mockResolvedValue({ ok: false, error: { code: 'denied', message: 'cannot delete', details: {} } })
    fireEvent.click(screen.getByRole('button', { name: zh['action.delete'] }))
    await waitFor(() => { expect(screen.getByRole('alert')).toBeTruthy() })
    expect(screen.getByText(zh['editor.failure'].replace('{error}', 'cannot delete'))).toBeTruthy()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('surfaces a non-Error delete rejection as text', async () => {
    const { face } = mount({ record: record() })
    face.remove.mockRejectedValue('delete failed')
    fireEvent.click(screen.getByRole('button', { name: zh['action.delete'] }))
    await waitFor(() => { expect(screen.getByText(zh['editor.failure'].replace('{error}', 'delete failed'))).toBeTruthy() })
  })

  it('locks rule editing for finished schedules', () => {
    mount({ record: record({ status: 'done' }) })
    expect(screen.getByText(zh['editor.ruleLocked'])).toBeTruthy()
    expect(screen.queryByLabelText(zh['editor.every'])).toBeNull()
  })

  it('shows the fixed fresh context of an existing session', () => {
    mount({ record: record({ contextMode: 'fresh' }) })
    expect(screen.getByText(zh['editor.context.fresh'])).toBeTruthy()
  })

  it('ignores the legacy job binding and saves a status-only change', async () => {
    const edited = record({
      rule: { kind: 'at', at: '2099-01-02T03:04:00.000Z' },
      contextMode: 'fresh',
      target: { kind: 'job' },
      jobSessionId: 'session-b' as SessionId,
    })
    const { face } = mount({ record: edited })
    expect(screen.getByText(zh['target.job'])).toBeTruthy()
    expect(screen.getByDisplayValue('2099-01-02T03:04')).toBeTruthy()
    expect(screen.queryByText(zh['editor.context.fresh'])).toBeNull()
    fireEvent.change(screen.getByLabelText(zh['editor.status']), { target: { value: 'paused' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => {
      const [id, patch] = face.update.mock.calls[0] as unknown as [string, { status: string }]
      expect(id).toBe('sched-1')
      expect(patch.status).toBe('paused')
    })
  })

  it('builds an after rule patch and handles non-Escape keys', async () => {
    const edited = record({ rule: { kind: 'after', delayMs: 5 * 60_000 }, target: { kind: 'job' } })
    const { face, onClose } = mount({ record: edited })
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Enter' })
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText(zh['target.job'])).toBeTruthy()
    fireEvent.change(screen.getByLabelText(zh['editor.after']), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.save'] }))
    await waitFor(() => { expect(face.update).toHaveBeenCalledWith('sched-1', expect.objectContaining({ rule: { kind: 'after', delayMs: 10 * 60_000 } })) })
  })

  it('deletes the edited record through the drawer and closes', async () => {
    const { face, onClose, onSaved } = mount({ record: record() })
    fireEvent.click(screen.getByRole('button', { name: zh['action.delete'] }))
    await waitFor(() => { expect(face.remove).toHaveBeenCalledWith('sched-1') })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onSaved).toHaveBeenCalledTimes(1)
  })

  it('closes on cancel and on Escape without saving', () => {
    const { face, onClose } = mount({ record: record() })
    fireEvent.click(screen.getByRole('button', { name: zh['editor.cancel'] }))
    expect(onClose).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(face.update).not.toHaveBeenCalled()
    expect(face.remove).not.toHaveBeenCalled()
  })

  it('offers a global job without an owner', () => {
    mount({ ownerSessionId: undefined })
    expect(screen.getByDisplayValue(zh['target.job'])).toBeTruthy()
    fireEvent.change(screen.getByLabelText(zh['editor.prompt']), { target: { value: 'x' } })
    expect(screen.getByRole('button', { name: zh['editor.save'] }).getAttribute('disabled')).toBeNull()
  })

  it('shows an empty named-session choice when no sessions are available', () => {
    mount({ sessionIds: [] })
    fireEvent.change(screen.getByLabelText(zh['editor.target']), { target: { value: 'session' } })
    expect(screen.getByText(zh['editor.noSession'])).toBeTruthy()
    expect(screen.getByLabelText(zh['editor.targetSession']).getAttribute('disabled')).not.toBeNull()
  })
})
