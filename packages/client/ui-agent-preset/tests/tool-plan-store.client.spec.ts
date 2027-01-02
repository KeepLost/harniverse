/**
 * The session tool plan controller: it reads the committed plan, previews
 * each draft change through the host, commits only what was previewed, and
 * names why a session cannot be edited instead of failing silently.
 */

import { describe, expect, it, vi } from 'vitest'
import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { ToolPlanController } from '../src/client/tool-plan-store.ts'
import type { ToolPlanView } from '../src/client/tool-plan-store.ts'

const member = (id: string, mode: ToolPlanView['members'][number]['mode'], extra: Partial<ToolPlanView['members'][number]> = {}) => ({
  id, name: id, module: 'files', provider: 'builtin', mode, native: false, available: true, external: false, ...extra,
})

const VIEW: ToolPlanView = {
  revision: 1, catalog: 'read@1,write@1', template: 'development', templates: ['development', 'chat'],
  members: [member('read', 'resident'), member('write', 'demand'), member('gone', 'resident', { available: false }), member('spare', 'disabled')],
  bytes: 1200, headerChanged: false, running: false,
}

type Outcome =
  | { kind: 'plan'; plan: ToolPlanView | null }
  | { kind: 'refuse'; code: string; message: string }
  | { kind: 'throw'; error: Error }

function fakeApi(plan: Outcome, apply: Outcome = { kind: 'plan', plan: VIEW }) {
  const envelope = (outcome: Outcome) => {
    if (outcome.kind === 'throw') return Promise.reject(outcome.error)
    if (outcome.kind === 'refuse') return Promise.resolve({ result: { ok: false as const, error: { code: outcome.code, message: outcome.message } } })
    return Promise.resolve({ result: { ok: true as const, value: { sessionId: 's1', plan: outcome.plan } } })
  }
  const tools = {
    plan: vi.fn((_payload: unknown) => envelope(plan)),
    applyPlan: vi.fn((_payload: unknown) => envelope(apply)),
  }
  return { tools, api: { tools } as unknown as Pick<IApiClient, 'tools'> }
}

describe('ToolPlanController open', () => {
  it('reads the committed plan as both the committed and the previewed view', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    expect(tools.plan).toHaveBeenCalledWith({ sessionId: 's1' })
    expect(controller.store.getSnapshot()).toMatchObject({
      status: 'ready', sessionId: 's1', error: null, block: null, committed: VIEW, preview: VIEW, template: '', overrides: [],
    })
  })

  it.each([
    { outcome: { kind: 'plan', plan: null } as Outcome, block: 'no-plan' },
    { outcome: { kind: 'refuse', code: 'session-not-found', message: 'not attached' } as Outcome, block: 'not-attached' },
    { outcome: { kind: 'refuse', code: 'tools-unavailable', message: 'no registry' } as Outcome, block: 'unavailable' },
  ])('explains why nothing can change: $block', async ({ outcome, block }) => {
    const controller = new ToolPlanController(fakeApi(outcome).api)
    await controller.open('s1')
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', block, committed: null, preview: null })
  })

  it('shows any other refusal, and a dead transport, as a read failure', async () => {
    const refused = new ToolPlanController(fakeApi({ kind: 'refuse', code: 'bad-request', message: 'odd request' }).api)
    await refused.open('s1')
    expect(refused.store.getSnapshot()).toMatchObject({ status: 'error', error: 'odd request', block: null })
    const thrown = new ToolPlanController(fakeApi({ kind: 'throw', error: new Error('socket closed') }).api)
    await thrown.open('s1')
    expect(thrown.store.getSnapshot()).toMatchObject({ status: 'error', error: 'socket closed' })
  })

  it('ignores a read that lands after the editor closed or moved on', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW })
    const gate = Promise.withResolvers<{ result: { ok: true; value: { sessionId: string; plan: ToolPlanView } } }>()
    tools.plan.mockImplementationOnce(() => gate.promise)
    const controller = new ToolPlanController(api)
    const opening = controller.open('old')
    controller.close()
    gate.resolve({ result: { ok: true, value: { sessionId: 'old', plan: VIEW } } })
    await opening
    expect(controller.store.getSnapshot().status).toBe('idle')
  })

  it('re-reads the committed state and drops the draft on load, and does nothing while closed', async () => {
    const { api } = fakeApi({ kind: 'plan', plan: VIEW })
    const controller = new ToolPlanController(api)
    await controller.load()
    expect(controller.store.getSnapshot().status).toBe('idle')
    await controller.open('s1')
    await controller.setMember('spare', 'resident', false)
    expect(controller.dirty()).toBe(true)
    await controller.load()
    expect(controller.dirty()).toBe(false)
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', overrides: [], committed: VIEW })
    controller.reset()
    expect(controller.store.getSnapshot().status).toBe('idle')
  })
})

describe('ToolPlanController drafts', () => {
  it('previews a member change with the committed revision and catalog, one override per member', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.setMember('spare', 'resident', true)
    expect(tools.plan).toHaveBeenLastCalledWith({
      sessionId: 's1',
      draft: { template: '', revision: 1, catalog: 'read@1,write@1', overrides: [{ id: 'spare', mode: 'resident', native: true }] },
    })
    await controller.setMember('spare', 'disabled', true)
    expect(controller.store.getSnapshot().overrides).toEqual([{ id: 'spare', mode: 'disabled', native: false }])
    await controller.setMember('read', 'demand', false)
    expect(controller.store.getSnapshot().overrides.map(override => override.id)).toEqual(['spare', 'read'])
  })

  it('re-imports a template and drops member changes with it', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.setMember('read', 'disabled', false)
    await controller.setTemplate('chat')
    expect(tools.plan).toHaveBeenLastCalledWith({
      sessionId: 's1', draft: { template: 'chat', revision: 1, catalog: 'read@1,write@1', overrides: [] },
    })
    expect(controller.store.getSnapshot().template).toBe('chat')
  })

  it('drops the overrides of one module, judged against the previewed members', async () => {
    const { api } = fakeApi({ kind: 'plan', plan: VIEW })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.setMember('read', 'disabled', false)
    await controller.setMember('write', 'disabled', false)
    await controller.resetModule('shell')
    expect(controller.store.getSnapshot().overrides).toHaveLength(2)
    await controller.resetModule('files')
    expect(controller.store.getSnapshot().overrides).toEqual([])
    expect(controller.dirty()).toBe(false)
  })

  it('drafts nothing against a session that cannot be edited, and an empty draft shows the committed state', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: null })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.setMember('read', 'resident', false)
    await controller.resetModule('files')
    await controller.apply()
    expect(tools.plan).toHaveBeenCalledTimes(1)
    expect(tools.applyPlan).not.toHaveBeenCalled()
    controller.close()
    const editable = new ToolPlanController(fakeApi({ kind: 'plan', plan: VIEW }).api)
    await editable.open('s1')
    await editable.resetModule('files')
    expect(editable.store.getSnapshot()).toMatchObject({ preview: VIEW, previewing: false, error: null })
  })

  it('shows a refused preview in place of a preview and keeps the committed state', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    tools.plan.mockImplementationOnce(() => Promise.resolve({ result: { ok: false as const, error: { code: 'tools-plan-invalid', message: 'no such template' } } }))
    await controller.setTemplate('nowhere')
    expect(controller.store.getSnapshot()).toMatchObject({ error: 'no such template', preview: VIEW, previewing: false, committed: VIEW })
  })

  it('lets a newer draft win when an older preview lands late', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW })
    const gate = Promise.withResolvers<{ result: { ok: true; value: { sessionId: string; plan: ToolPlanView } } }>()
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    tools.plan.mockImplementationOnce(() => gate.promise)
    const slow = controller.setMember('read', 'disabled', false)
    await controller.setMember('write', 'disabled', false)
    gate.resolve({ result: { ok: true, value: { sessionId: 's1', plan: { ...VIEW, members: [] } } } })
    await slow
    expect(controller.store.getSnapshot().preview).toBe(VIEW)
  })
})

describe('ToolPlanController apply', () => {
  const applied = { ...VIEW, revision: 2, members: [member('read', 'resident')] }

  it('commits the previewed draft under a change id derived from it, then shows the new committed state', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW }, { kind: 'plan', plan: applied })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.apply()
    expect(tools.applyPlan).not.toHaveBeenCalled()
    await controller.setMember('write', 'disabled', false)
    await controller.apply()
    const payload = tools.applyPlan.mock.calls[0]?.[0] as { sessionId: string; draft: { changeId: string; overrides: unknown[] } }
    expect(payload.sessionId).toBe('s1')
    expect(payload.draft.overrides).toEqual([{ id: 'write', mode: 'disabled', native: false }])
    expect(JSON.parse(payload.draft.changeId)).toEqual({ template: '', revision: 1, catalog: 'read@1,write@1', overrides: [{ id: 'write', mode: 'disabled', native: false }] })
    expect(controller.store.getSnapshot()).toMatchObject({
      status: 'ready', committed: applied, preview: applied, template: '', overrides: [], error: null, conflicting: false, saving: false,
    })
  })

  it('reports a stale commit as a conflict and leaves the committed state alone', async () => {
    const { api } = fakeApi({ kind: 'plan', plan: VIEW }, { kind: 'refuse', code: 'tools-plan-conflict', message: 'revision 1 was previewed, 2 is committed' })
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.setTemplate('chat')
    await controller.apply()
    expect(controller.store.getSnapshot()).toMatchObject({
      error: 'revision 1 was previewed, 2 is committed', conflicting: true, committed: VIEW, template: 'chat', saving: false,
    })
  })

  it('reports another refusal and a dead transport without calling them conflicts', async () => {
    const refused = new ToolPlanController(fakeApi({ kind: 'plan', plan: VIEW }, { kind: 'refuse', code: 'tools-plan-invalid', message: 'runs without a tool plan' }).api)
    await refused.open('s1')
    await refused.setTemplate('chat')
    await refused.apply()
    expect(refused.store.getSnapshot()).toMatchObject({ error: 'runs without a tool plan', conflicting: false })
    const thrown = new ToolPlanController(fakeApi({ kind: 'plan', plan: VIEW }, { kind: 'throw', error: new Error('offline') }).api)
    await thrown.open('s1')
    await thrown.setTemplate('chat')
    await thrown.apply()
    expect(thrown.store.getSnapshot()).toMatchObject({ error: 'offline', conflicting: false, saving: false })
  })

  it('does not commit twice, and forgets a commit whose draft changed underneath it', async () => {
    const { api, tools } = fakeApi({ kind: 'plan', plan: VIEW }, { kind: 'plan', plan: applied })
    const gate = Promise.withResolvers<{ result: { ok: true; value: { sessionId: string; plan: ToolPlanView } } }>()
    tools.applyPlan.mockImplementationOnce(() => gate.promise)
    const controller = new ToolPlanController(api)
    await controller.open('s1')
    await controller.setTemplate('chat')
    const slow = controller.apply()
    await controller.apply()
    expect(tools.applyPlan).toHaveBeenCalledTimes(1)
    await controller.setTemplate('development')
    gate.resolve({ result: { ok: true, value: { sessionId: 's1', plan: applied } } })
    await slow
    expect(controller.store.getSnapshot()).toMatchObject({ saving: false, committed: VIEW, template: 'development' })
  })
})
