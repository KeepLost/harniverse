// @vitest-environment jsdom
/**
 * The session header's tool plan button and the editor it opens: the button
 * exists exactly while the session records a plan, and the editor shows the
 * committed state beside the drafted change, commits only a previewed draft,
 * and says why a session cannot be edited instead of offering a dead control.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-web-react'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import { ToolPlanButton } from '../src/client/ToolPlanDialog.tsx'
import type { ToolPlanButtonProps } from '../src/client/ToolPlanDialog.tsx'
import { en } from '../src/client/locales.ts'
import type { ToolPlanState } from '../src/client/tool-plan-store.ts'

afterEach(cleanup)

const VIEW = {
  revision: 3, catalog: 'read@1', template: 'development', templates: ['development', 'chat'],
  members: [
    { id: 'read', name: 'read', module: 'files', provider: 'builtin', mode: 'resident', native: false, available: true, external: false },
    { id: 'bash', name: 'bash', module: 'shell', provider: 'tool-bash', mode: 'demand', native: false, available: true, external: false },
    { id: 'docs', name: 'docs_search', module: '', provider: 'mcp:docs', mode: 'disabled', native: false, available: true, external: true },
    { id: 'gone', name: 'gone', module: 'shell', provider: 'builtin', mode: 'resident', native: true, available: false, external: false },
  ] as const,
  bytes: 2048, headerChanged: false, running: false,
}

const READY: ToolPlanState = {
  status: 'ready', sessionId: 's1', error: null, block: null, committed: { ...VIEW, members: [...VIEW.members] },
  preview: { ...VIEW, members: [...VIEW.members] }, previewing: false, saving: false, template: '', overrides: [], conflicting: false,
}

function renderButton(
  projection: { template: string; revision: number } | undefined,
  state: Partial<ToolPlanState> = {},
  openSession: string | null = 's1',
) {
  const store = createSnapshotStore<ToolPlanState>(openSession === null
    ? { ...READY, ...state, status: 'idle' }
    : { ...READY, ...state, sessionId: openSession })
  const actions = {
    open: vi.fn(() => Promise.resolve()),
    close: vi.fn(),
    load: vi.fn(() => Promise.resolve()),
    setTemplate: vi.fn(() => Promise.resolve()),
    setMember: vi.fn(() => Promise.resolve()),
    resetModule: vi.fn(() => Promise.resolve()),
    apply: vi.fn(() => Promise.resolve()),
  }
  const view = render(<ToolPlanButton {...({
    ...actions,
    sessionId: 's1',
    useProjection: () => projection,
    useToolPlan: bindSnapshotSelector(store),
    t: (key: keyof typeof en, params?: Record<string, string>) => params === undefined ? en[key] : en[key].replace(/\{(\w+)\}/gu, (_, name: string) => params[name] ?? ''),
  } as unknown as ToolPlanButtonProps)} />)
  return { actions, store, view }
}

describe('the tool plan header button', () => {
  it('renders nothing for a session without a plan', () => {
    renderButton(undefined, {}, null)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('names the plan and opens the editor for this session', () => {
    const { actions } = renderButton({ template: 'investigation', revision: 1 }, {}, null)
    const button = screen.getByRole('button', { name: `${en.planHeaderHint}: ${en.toolPlanInvestigation}` })
    expect(button.getAttribute('data-tool-plan-template')).toBe('investigation')
    fireEvent.click(button)
    expect(actions.open).toHaveBeenCalledWith('s1')
  })

  it('shows a template it has no copy for by its id', () => {
    renderButton({ template: 'team-plan', revision: 2 }, {}, null)
    expect(screen.getByRole('button', { name: `${en.planHeaderHint}: team-plan` })).toBeTruthy()
  })

  it('opens no editor for another session, however that one was left', () => {
    renderButton({ template: 'development', revision: 3 }, {}, 's2')
    expect(screen.getByRole('button', { name: `${en.planHeaderHint}: ${en.toolPlanDevelopment}` })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('the tool plan editor', () => {
  const dialog = () => screen.getByRole('dialog')

  it('lists every member under its module with its reach, and marks external and unavailable ones', () => {
    renderButton({ template: 'development', revision: 3 })
    expect(dialog().getAttribute('aria-label')).toBe(en.planTitle)
    expect(screen.getByText('Revision 3')).toBeTruthy()
    expect(screen.getAllByText(en.planReach_resident).length).toBeGreaterThan(0)
    const docs = screen.getByText('docs_search')
    expect(docs.textContent).toContain(en.planExternal)
    const gone = screen.getByText('gone')
    expect(gone.textContent).toContain(en.planMemberUnavailable)
    expect(document.querySelector('[data-tool-plan-module="files"]')).not.toBeNull()
    expect(document.querySelector('[data-tool-plan-module=""]')?.textContent).toContain(en.planRootModule)
    // Nothing is drafted: Apply waits, and the committed header is what the model sees.
    expect(screen.getByRole('button', { name: en.planApply }).hasAttribute('disabled')).toBe(true)
    expect(screen.queryByText(en.planHeaderSame)).toBeNull()
  })

  it('changes a member, a template and a module through the controller face', async () => {
    const { actions } = renderButton({ template: 'development', revision: 3 })
    const bash = within(document.querySelector('[data-tool-plan-member="bash"]') as HTMLElement).getByRole('combobox')
    fireEvent.change(bash, { target: { value: 'resident-native' } })
    expect(actions.setMember).toHaveBeenCalledWith('bash', 'resident', true)
    fireEvent.change(within(document.querySelector('[data-tool-plan-member="docs"]') as HTMLElement).getByRole('combobox'), { target: { value: 'disabled' } })
    expect(actions.setMember).toHaveBeenLastCalledWith('docs', 'disabled', false)
    fireEvent.change(screen.getByRole('combobox', { name: en.toolPlanChoice }), { target: { value: 'chat' } })
    expect(actions.setTemplate).toHaveBeenCalledWith('chat')
    // Picking the committed template again is "no re-import", not a change.
    fireEvent.change(screen.getByRole('combobox', { name: en.toolPlanChoice }), { target: { value: 'development' } })
    expect(actions.setTemplate).toHaveBeenLastCalledWith('')
    expect(screen.queryByRole('button', { name: en.planResetModule })).toBeNull()
    cleanup()
    const again = renderButton({ template: 'development', revision: 3 }, { overrides: [{ id: 'read', mode: 'disabled', native: false }] })
    fireEvent.click(screen.getByRole('button', { name: en.planResetModule }))
    expect(again.actions.resetModule).toHaveBeenCalledWith('files')
  })

  it('summarizes a drafted change against the committed state and applies it', async () => {
    const preview = { ...VIEW, members: [VIEW.members[0], { ...VIEW.members[1], mode: 'disabled' as const }], bytes: 3072, headerChanged: true }
    renderButton({ template: 'development', revision: 3 }, {
      preview, overrides: [{ id: 'bash', mode: 'disabled', native: false }], committed: { ...VIEW, running: true },
    })
    const summary = document.querySelector('[data-tool-plan-summary]') as HTMLElement
    expect(summary.getAttribute('data-tool-plan-summary')).toBe('0,2,0,1')
    expect(summary.textContent).toContain(en.planHeaderChanges.replace('{kb}', '3.0'))
    expect(screen.getByText(`Revision 3 · ${en.planRunning}`)).toBeTruthy()
    const apply = await waitFor(() => screen.getByRole('button', { name: en.planApply }))
    expect(apply.hasAttribute('disabled')).toBe(false)
    fireEvent.click(apply)
    expect(screen.getByRole('button', { name: en.planApply })).toBeTruthy()
  })

  it('keeps Apply waiting while a preview or a commit is in flight, or a member is unavailable in the draft', () => {
    renderButton({ template: 'development', revision: 3 }, { overrides: [{ id: 'docs', mode: 'resident', native: false }], previewing: true })
    expect(screen.getByRole('button', { name: en.planApply }).hasAttribute('disabled')).toBe(true)
    cleanup()
    renderButton({ template: 'development', revision: 3 }, { overrides: [{ id: 'docs', mode: 'resident', native: false }], saving: true })
    expect(screen.getByRole('button', { name: en.planApplying }).hasAttribute('disabled')).toBe(true)
  })

  it('explains a session that cannot be edited and offers no change', () => {
    renderButton({ template: 'development', revision: 3 }, { block: 'not-attached', committed: null, preview: null })
    expect(document.querySelector('[data-tool-plan-block="not-attached"]')?.textContent).toBe(en.planNotAttached)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.getByRole('button', { name: en.planApply }).hasAttribute('disabled')).toBe(true)
    cleanup()
    renderButton({ template: 'development', revision: 3 }, { block: 'no-plan', committed: null, preview: null })
    expect(screen.getByText(en.planNoPlan)).toBeTruthy()
    cleanup()
    renderButton({ template: 'development', revision: 3 }, { block: 'unavailable', committed: null, preview: null })
    expect(screen.getByText(en.planUnavailable)).toBeTruthy()
  })

  it('shows a read failure with a retry, and a conflict beside the committed plan', () => {
    const failed = renderButton({ template: 'development', revision: 3 }, { status: 'error', error: 'boom', committed: null, preview: null })
    const failure = screen.getByRole('alert')
    expect(failure.textContent).toContain('boom')
    expect(screen.queryByText(en.planRevision.replace('{revision}', '3'))).toBeNull()
    fireEvent.click(within(failure).getByRole('button'))
    expect(failed.actions.load).toHaveBeenCalledTimes(1)
    cleanup()
    const { actions } = renderButton({ template: 'development', revision: 3 }, { error: 'stale', conflicting: true })
    const alert = screen.getByRole('alert')
    expect(alert.getAttribute('data-tool-plan-conflict')).toBe('true')
    expect(alert.textContent).toContain(en.planConflict)
    fireEvent.click(within(alert).getByRole('button'))
    expect(actions.load).toHaveBeenCalledTimes(1)
  })

  it('closes through Cancel and the close button', () => {
    const { actions } = renderButton({ template: 'development', revision: 3 })
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(actions.close).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: en.close }))
    expect(actions.close).toHaveBeenCalledTimes(2)
  })

  it('shows a drafted template as the selected one and counts a newly enabled member', () => {
    const preview = { ...VIEW, members: [{ ...VIEW.members[2], mode: 'resident' as const }, ...VIEW.members.filter(member => member.id !== 'docs')] }
    renderButton({ template: 'development', revision: 3 }, { template: 'chat', overrides: [], preview })
    expect(screen.getByRole('combobox', { name: en.toolPlanChoice })).toHaveProperty('value', 'chat')
    expect(document.querySelector('[data-tool-plan-summary]')?.getAttribute('data-tool-plan-summary')).toBe('1,0,1,0')
    expect(document.querySelector('[data-tool-plan-summary]')?.textContent).toContain(en.planHeaderSame)
  })

  it('shows a refused draft against the committed plan without calling it a conflict', () => {
    renderButton({ template: 'development', revision: 3 }, { error: 'no such template', conflicting: false, overrides: [{ id: 'read', mode: 'disabled', native: false }] })
    const alert = screen.getByRole('alert')
    expect(alert.getAttribute('data-tool-plan-conflict')).toBeNull()
    expect(alert.textContent).toBe('no such template')
  })

  it('shows only the loading note before the first read lands', () => {
    renderButton({ template: 'development', revision: 3 }, { status: 'loading', committed: null, preview: null })
    expect(screen.getAllByText(en.loading).length).toBeGreaterThan(0)
    expect(screen.queryByRole('combobox')).toBeNull()
  })
})
