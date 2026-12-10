// @vitest-environment jsdom
// PTC sub-call acceptance on the REAL machinery stack (same bench as
// chat-toolview-slot.spec): a run_code call renders as one program row — a
// header titled by what its sub-calls do, open by default — above the
// program's own source row and its logged sub-dispatches, which render
// through the SAME keyed toolview hole: the bash sub-call lands in the bash
// sample plugin's registration exactly like a top-level bash row, and an
// unregistered sub-tool falls back to GenericToolCard. A file sub-row click
// opens the host path. Running parents (runningCalls) nest their so-far
// dispatches the same way.

import { Context } from '@deepseek-ai/cordis'
import type { ScopedStandardSourceBinding } from '@deepseek-ai/dsh-client-ui-slots'
import { stubSettingsScope } from '@deepseek-ai/dsh-client-test-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import {
  ConversationEventRegistry, ConversationViewRegistry, createSnapshotStore,
  EMPTY_CONVERSATION_VIEWS, SlotRegistry,
} from '@deepseek-ai/dsh-client-runtime/client'
import type {
  ConversationSnapshot, RunningToolCall, SessionId, SessionListState,
  ToolCallBlock, ToolResultNode, WorkspaceListState,
} from '@deepseek-ai/dsh-client-runtime/client'
import { createSlotRenderer } from '@deepseek-ai/dsh-client-web-react'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import { apply as applyConversation, inject as injectConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { apply as applyTool, inject as injectTool } from '../src/client/apply.ts'
import { toolChatSnapshot } from './tool-details-render.client.tsx'

const SID = 's1' as SessionId

/** jsdom has no ResizeObserver; the composer seat publishes its height through one. */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

const PROGRAM = 'const listing = await tools.bash({ command: "ls notes", description: "List notes" })\nreturn listing'
const RUN_CODE_ARGS = JSON.stringify({ code: PROGRAM, description: 'List the notes directory' })

const codeResult = (seq: number, callId: string): ToolResultNode => ({
  kind: 'tool-result', seq, time: seq * 1_000, callId,
  call: { name: 'run_code', argsRaw: RUN_CODE_ARGS },
  callTime: seq * 1_000 - 500,
  content: [{ type: 'text', text: 'demo.txt' }], isError: false, callView: null, resultView: null,
  subCalls: [],
})

const runningCode = (callId: string): RunningToolCall => ({
  callId, name: 'run_code', argsRaw: RUN_CODE_ARGS, turn: 9, step: 0, time: 9_000, callView: null,
  subCalls: [],
})

const subCall = (
  seq: number, parent: string, n: number, name: string, args: object, resultText: string, isError = false,
): ToolCallBlock => ({
  kind: 'tool-result', seq, time: seq * 1_000,
  callId: `${parent}:code:${n}`,
  call: { name, argsRaw: JSON.stringify(args) },
  callTime: seq * 1_000,
  content: [{ type: 'text', text: resultText }], isError, callView: null, resultView: null,
  subCalls: [],
})

function snapshotWith(
  nodes: ToolResultNode[],
  subCalls: readonly ToolCallBlock[],
  runningCalls: RunningToolCall[] = [],
): ConversationSnapshot {
  const nestedNodes = nodes.map(node => ({ ...node, subCalls }))
  const nestedRunningCalls = runningCalls.map(call => ({ ...call, subCalls }))
  return {
    sessionId: SID, views: EMPTY_CONVERSATION_VIEWS,
    chat: toolChatSnapshot(nestedNodes, nestedRunningCalls),
    nodes: nestedNodes, turnTimings: new Map(), turnEnds: new Map(), partial: null,
    runningCalls: nestedRunningCalls,
    pending: [], queue: [], running: runningCalls.length > 0, composerPhase: 'active', removed: false,
    openState: 'open', openError: null,
    hasMore: false, loadingOlder: false, promptError: null, blank: false, subagent: null, lastAgentError: null,
  }
}

/** Test-owned AppFrame role: declares and renders the resident conversation area. */
type AppRootProps = PropsRenderSlots<'conversation' | 'details'>
function AppRoot({ renderSlot }: AppRootProps) {
  return <>{renderSlot('conversation', {})}</>
}

/**
 * Same real-stack bench as the toolview-slot spec: SlotRegistry + renderer +
 * both owning package applies; fakes only at service boundaries.
 */
async function bench(snapshot: ConversationSnapshot) {
  const ctx = new Context()
  const slotsFiber = ctx.plugin(SlotRegistry)
  await slotsFiber.await()
  await ctx.plugin(ConversationEventRegistry).await()
  await ctx.plugin(ConversationViewRegistry).await()
  const slots = ctx.get('slots') as SlotRegistry

  const session = createSnapshotStore<ConversationSnapshot>(snapshot)
  const list = createSnapshotStore<SessionListState>({
    ids: [SID],
    byId: { [SID]: { id: SID, title: 'S', displayTitle: 'S', running: false, blank: false, updatedAt: 1 } },
    current: SID,
    phase: 'ready', subagentsByParent: {}, jobsBySession: {}, currentAddress: undefined, selectionSeq: 0,
  })
  const scoped = { send: vi.fn(async () => {}), cancel: vi.fn(async () => {}) }
  const layout = { openDetails: vi.fn(), closeDetails: vi.fn() }
  // Provide-channel contributions land in this bundle the way the runtime
  // materializes them; the renderer host serves it through provideInfo.
  const provided: { hooks: Record<string, unknown>; props: Record<string, unknown> } = { hooks: {}, props: {} }
  // Identity-stable current scope binding (uSES getSnapshot contract),
  // materialized on first render after the provide contributions landed. The
  // ctx member only needs a stable identity plus a no-op effect face for the
  // registry's store-scope bookkeeping.
  let infoCell: ScopedStandardSourceBinding | undefined
  const sessionsFake = {
    list,
    binding: (id: SessionId) => (id === SID
      ? { sessionId: SID, session, ctx: { effect: () => {}, on: () => () => {} } }
      : undefined),
    scope: () => ({ get: () => scoped }),
    scopeOf: () => SID,
    provide: (descriptor: { resolve: (binding: unknown) => { hooks?: Record<string, unknown>; props?: Record<string, unknown> } }) => {
      const contribution = descriptor.resolve(sessionsFake.binding(SID))
      Object.assign(provided.hooks, contribution.hooks ?? {})
      Object.assign(provided.props, contribution.props ?? {})
      return () => {}
    },
    currentScopeBinding: {
      getSnapshot: () => infoCell ??= {
        key: SID,
        ctx,
        hooks: { session, ...provided.hooks },
        keyedHooks: {},
        props: { sessionId: SID, ...provided.props },
      },
      subscribe: () => () => {},
    },
    create: vi.fn(),
    open: vi.fn(),
  }
  ctx.provide('sessions', sessionsFake)
  const workspaces = {
    list: createSnapshotStore<WorkspaceListState>({
      items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
      baselinesReady: true, recentWorkspaceId: undefined,
    }),
    startSession: vi.fn(),
    sendSession: vi.fn(),
    openPath: vi.fn(async () => {}),
  }
  ctx.provide('workspaces', workspaces)
  ctx.provide('layout', layout)
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  // ui-theme's Appearance row binds a durable scope through these two.
  ctx.provide('remote', { $on: () => () => {} } as never)
  ctx.provide('settingsScope', { bind: () => stubSettingsScope().scope } as never)
  const locale = new LocaleRuntime(ctx)
  ctx.provide('locale', locale)
  slots.installLocale(locale)

  slots.provideRoot({
    hooks: {
      sessions: list,
      workspaces: workspaces.list,
    },
  })
  slots.installScope('session', {
    current: sessionsFake.currentScopeBinding,
    bindingSource: () => sessionsFake.currentScopeBinding,
  })
  slots.install(createSlotRenderer())
  slots.register({
    name: 'root',
    children: {
      'conversation': { kind: 'single', scope: 'session-maybe' },
      'details': { kind: 'single', scope: 'session' },
    },
  }, AppRoot)

  const fiber = ctx.plugin({ inject: [...injectConversation], apply: applyConversation })
  await fiber.await()
  const toolFiber = ctx.plugin({ inject: [...injectTool], apply: applyTool })
  await toolFiber.await()
  return { ctx, slots, fiber, toolFiber, session, layout, workspaces, locale }
}

function mountApp(slots: SlotRegistry) {
  return render(<>{slots.renderSlot('root', {})}</>)
}

describe('run_code sub-calls through the real chat machinery', () => {
  const programOf = (view: ReturnType<typeof mountApp>) =>
    view.container.querySelector('[data-program-call="run_code"]')!
  const headerOf = (view: ReturnType<typeof mountApp>) =>
    programOf(view).querySelector('[data-disclosure-row]')!

  it('titles the program row with the activity its sub-calls share, their count, and the description', async () => {
    const parent = 'call-64'
    const subCalls = [
      subCall(11, parent, 1, 'read', { path: 'notes/demo.txt' }, 'demo'),
      subCall(12, parent, 2, 'read_image', { path: 'notes/a.png' }, 'ok'),
    ]
    const b = await bench(snapshotWith([codeResult(10, parent)], subCalls))
    b.locale.setLocale('zh')
    const view = mountApp(b.slots)

    expect(headerOf(view).textContent).toBe('读取文件×2List the notes directory')
    // The title follows the sub-calls as they stream in: a running parent with
    // one read dispatched so far names that activity, without a count.
    const live = await bench(snapshotWith([], subCalls.slice(0, 1), [runningCode(parent)]))
    live.locale.setLocale('zh')
    const liveView = mountApp(live.slots)
    expect(programOf(liveView).getAttribute('data-state')).toBe('running')
    expect(headerOf(liveView).textContent).toBe('读取文件List the notes directory')
  })

  it('keeps the generic title when the sub-calls share no activity, and counts them all the same', async () => {
    const parent = 'call-64'
    const subCalls = [
      subCall(11, parent, 1, 'bash', { command: 'ls notes', description: 'List notes' }, 'demo.txt'),
      subCall(12, parent, 2, 'mystery', { n: 1 }, 'ok'),
    ]
    const b = await bench(snapshotWith([codeResult(10, parent)], subCalls))
    b.locale.setLocale('zh')
    const view = mountApp(b.slots)

    expect(headerOf(view).textContent).toBe('工具调用×2List the notes directory')
    // Each sub-call keeps its own row: the bash sample plugin's registration
    // for bash, the generic card for the unregistered sub-tool.
    const nest = view.container.querySelector('[data-subcalls]')!
    expect(nest.querySelector('[data-sample="bash"]')).not.toBeNull()
    expect(view.getByText('List notes')).toBeTruthy()
    expect(nest.querySelector('[data-tool="mystery"]')?.textContent).toContain('Tool call')
    expect(nest.querySelector('[data-tool="mystery"]')?.textContent).toContain('mystery')
  })

  it('shows the source row and the sub-rows open, and closes and reopens them from the header', async () => {
    const parent = 'call-64'
    const subCalls = [subCall(11, parent, 1, 'bash', { command: 'ls notes', description: 'List notes' }, 'demo.txt')]
    const b = await bench(snapshotWith([codeResult(10, parent)], subCalls))
    const view = mountApp(b.slots)

    // Open without any interaction: the program's own source row sits above the
    // sub-rows inside the header's disclosure and does not repeat the description.
    expect(headerOf(view).getAttribute('aria-expanded')).toBe('true')
    const source = programOf(view).querySelector('[data-variant="code"]')!
    expect(source.textContent).toContain('Code')
    expect(source.textContent).not.toContain('List the notes directory')
    expect(programOf(view).querySelector('[data-subcalls]')).not.toBeNull()

    fireEvent.click(headerOf(view))
    expect(headerOf(view).getAttribute('aria-expanded')).toBe('false')
    expect(programOf(view).querySelector('[data-variant="code"]')).toBeNull()
    expect(programOf(view).querySelector('[data-subcalls]')).toBeNull()

    // Enter on the focused header opens it again, with the source row back in
    // its own collapsed state.
    fireEvent.keyDown(headerOf(view), { key: 'Enter' })
    expect(headerOf(view).getAttribute('aria-expanded')).toBe('true')
    expect(programOf(view).querySelector('[data-variant="code"] [data-expandable]')?.getAttribute('aria-expanded')).toBe('false')
    expect(programOf(view).querySelector('[data-subcalls]')).not.toBeNull()
  })

  it('titles a program that has no sub-call yet by its description', async () => {
    const parent = 'call-64'
    const b = await bench(snapshotWith([codeResult(10, parent)], []))
    const view = mountApp(b.slots)
    expect(headerOf(view).textContent).toBe('List the notes directory')

    // The source row still opens the program body verbatim (shiki-tokenized).
    fireEvent.click(programOf(view).querySelector('[data-variant="code"] [data-expandable]')!)
    const pre = view.container.querySelector('pre.shiki')
    expect(pre).not.toBeNull()
    expect(pre!.textContent).toContain('const listing = await tools.bash')
    expect(pre!.querySelectorAll('span[style]').length).toBeGreaterThan(3)
  })

  it('titles a program with neither a sub-call nor a description generically', async () => {
    const bare: ToolResultNode = { ...codeResult(10, 'call-bare'), call: { name: 'run_code', argsRaw: '{"code":"return 1"}' } }
    const b = await bench(snapshotWith([bare], []))
    b.locale.setLocale('zh')
    const view = mountApp(b.slots)
    expect(headerOf(view).textContent).toBe('工具调用')
  })

  it('gives a preparing program call a header with nothing to disclose', async () => {
    const parent = 'call-live'
    const preparing: RunningToolCall = {
      phase: 'preparing', callId: parent, name: 'run_code', argsRaw: '', turn: 9, step: 0, time: 9_000, callView: null, subCalls: [],
    }
    const b = await bench(snapshotWith([], [], [preparing]))
    b.locale.setLocale('zh')
    const view = mountApp(b.slots)

    const program = programOf(view)
    expect(program.getAttribute('data-state')).toBe('preparing')
    expect(program.querySelector('[data-disclosure-row]')?.hasAttribute('aria-expanded')).toBe(false)
    expect(program.textContent).toContain('工具调用')
    expect(program.querySelector('[data-variant="code"]')).toBeNull()
  })

  it('keeps what a failed program was doing on its header and the failure on its source row', async () => {
    const parent = 'call-64'
    const failed: ToolResultNode = {
      ...codeResult(10, parent), isError: true, content: [{ type: 'text', text: 'Error: program crashed' }],
    }
    const subCalls = [subCall(11, parent, 1, 'read', { path: 'notes/demo.txt' }, 'demo')]
    const b = await bench(snapshotWith([failed], subCalls))
    b.locale.setLocale('zh')
    const view = mountApp(b.slots)

    const program = programOf(view)
    expect(program.getAttribute('data-state')).toBe('error')
    expect(headerOf(view).textContent).toBe('读取文件List the notes directory')
    expect(program.textContent).toContain('失败')
    expect(program.querySelector('[data-variant="code"]')?.textContent).toContain('Error: program crashed')
  })

  it('gives a nested program its own header row', async () => {
    const child: ToolResultNode = {
      ...codeResult(11, 'call-64:code:1'),
      subCalls: [subCall(12, 'call-64:code:1', 1, 'grep', { pattern: 'todo' }, 'a.ts:1')],
    }
    const b = await bench(snapshotWith([codeResult(10, 'call-64')], [child]))
    b.locale.setLocale('zh')
    const view = mountApp(b.slots)

    const programs = view.container.querySelectorAll('[data-program-call="run_code"]')
    expect(programs).toHaveLength(2)
    expect(programs[0]!.querySelector('[data-subcalls] [data-program-call="run_code"]')).toBe(programs[1])
    // The inner program is titled by its own sub-call and keeps its own description.
    expect(programs[1]!.querySelector('[data-disclosure-row]')?.textContent).toBe('查找文本List the notes directory')
  })

  it('renders Cordis sub-calls with lifecycle titles over the generic variants', async () => {
    const parent = 'call-cordis'
    const subCalls = [
      subCall(11, parent, 1, 'cordis_runtime_inspect', { what: 'temporary' }, '## Dynamic Packages'),
      subCall(12, parent, 2, 'cordis_run', { id: 'dyn-2' }, 'Dynamic package dyn-2 is running'),
      subCall(13, parent, 3, 'cordis_undefine', { id: 'dyn-2' }, 'Dynamic package dyn-2 was discarded.'),
    ]
    const b = await bench(snapshotWith([codeResult(10, parent)], subCalls))
    const view = mountApp(b.slots)
    const nest = view.container.querySelector('[data-subcalls]')!

    // Each run-control verb names its act and shows the package id; without the
    // owned titles all three would read "Tool call · cordis_run · dyn-2".
    expect(nest.querySelector('[data-tool="cordis_runtime_inspect"]')?.textContent).toContain('Inspect')
    expect(nest.querySelector('[data-tool="cordis_run"]')?.textContent).toContain('Run Cordis Plugindyn-2')
    expect(nest.querySelector('[data-tool="cordis_undefine"]')?.textContent).toContain('Remove Cordis Plugindyn-2')
    // None of them is a code row: the program belongs to cordis_define, whose
    // own keyed card renders it (the other cases cover the code row itself).
    expect(nest.querySelector('[data-variant="code"]')).toBeNull()
  })

  it('an isError sub-call renders the error state dot exactly like a failed native row', async () => {
    const parent = 'call-64'
    const subCalls = [
      subCall(11, parent, 1, 'mystery', { n: 1 }, 'Error: boom', true),
    ]
    const b = await bench(snapshotWith([codeResult(10, parent)], subCalls))
    const view = mountApp(b.slots)
    const nested = view.container.querySelector('[data-subcalls] [data-variant][data-state="error"]')
    expect(nested).not.toBeNull()
  })

  it('a file sub-row click opens the host path; bash sub-rows do not open details', async () => {
    const parent = 'call-64'
    const subCalls = [
      subCall(11, parent, 1, 'read', { path: 'notes/demo.txt' }, 'ok'),
      subCall(12, parent, 2, 'bash', { command: 'ls notes', description: 'List notes' }, 'demo.txt'),
    ]
    const b = await bench(snapshotWith([codeResult(10, parent)], subCalls))
    const view = mountApp(b.slots)
    view.getByText('notes/demo.txt').click()
    expect(b.layout.openDetails).not.toHaveBeenCalled()
    await vi.waitFor(() => {
      expect(b.workspaces.openPath).toHaveBeenCalledWith('notes/demo.txt')
    })
    view.getByText('List notes').click()
    expect(b.layout.openDetails).not.toHaveBeenCalled()
  })

  it('a RUNNING run_code call nests its so-far dispatches under the open header', async () => {
    const parent = 'call-live'
    const subCalls = [
      subCall(21, parent, 1, 'bash', { command: 'ls notes', description: 'List notes' }, 'demo.txt'),
    ]
    const b = await bench(snapshotWith([], subCalls, [runningCode(parent)]))
    const view = mountApp(b.slots)
    const program = programOf(view)
    expect(program.getAttribute('data-state')).toBe('running')
    expect(program.querySelector('[data-variant="code"][data-state="running"]')).not.toBeNull()
    expect(headerOf(view).getAttribute('aria-expanded')).toBe('true')
    expect(program.querySelector('[data-subcalls] [data-sample="bash"]')).not.toBeNull()
  })

  it('a started-but-unsettled sub-call renders the running state exactly like a native in-flight row', async () => {
    const parent = 'call-live'
    const runningSub: ToolCallBlock = {
      callId: `${parent}:code:1`, name: 'grep', argsRaw: '{"pattern":"todo"}',
      turn: 0, step: 0, time: 21_000, callView: null, subCalls: [],
    }
    const b = await bench(snapshotWith([], [runningSub], [runningCode(parent)]))
    const view = mountApp(b.slots)
    // The nested row derives 'running' from the RunningToolCall shape — the
    // same data-state chrome (row sweep) a native in-flight row wears.
    const nested = view.container.querySelector('[data-subcalls] [data-variant][data-state="running"]')
    expect(nested).not.toBeNull()
  })

  it('an ordinary tool row renders neither a program header nor a sub-call nest', async () => {
    const parent = 'call-64'
    const plain: ToolResultNode = {
      kind: 'tool-result', seq: 10, time: 10_000, callId: parent,
      call: { name: 'mystery', argsRaw: '{"n":1}' },
      callTime: 9_500,
      content: [], isError: false, callView: null, resultView: null, subCalls: [],
    }
    const b = await bench(snapshotWith([plain], []))
    const view = mountApp(b.slots)
    expect(view.container.querySelector('[data-subcalls]')).toBeNull()
    expect(view.container.querySelector('[data-program-call]')).toBeNull()
  })
})
