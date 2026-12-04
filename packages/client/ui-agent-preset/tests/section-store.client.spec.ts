/**
 * The agent-preset management controller: a copy dialog is the only way a
 * preset is created, the shipped compositions open in a read-only viewer, and
 * the way into a custom preset's files is the location action — opened on a
 * desktop, revealed as a path where the host has none. Every mutation
 * re-reads the roster because a copy changes more than the row it targeted.
 */

import { describe, expect, it, vi } from 'vitest'
import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { AgentPresetSectionController, draftBlocker } from '../src/client/section-store.ts'
import type { CopyDraft, PresetRow } from '../src/client/section-store.ts'
import type { AgentPresetChoiceOption } from '../src/client/settings-store.ts'

const DESCRIBE_FACE = {
  writeFence: () => 0,
  isCurrent: () => true,
  acceptResponse: () => true,
  acceptView: () => true,
} as never

interface FakePreset { trust: 'system' | 'user'; content: string; name?: string }
interface Recorded { method: string; payload: unknown }

interface FakeOptions {
  /** Every call the controller made, in order. */
  calls?: Recorded[]
  /** Reject `list` with this message. */
  failList?: string
  /** Reject `read` with this message. */
  failRead?: string
  /** Reject `copy` with this message. */
  failCopy?: string
  /** Reject `openDocument` with this message. */
  failOpen?: string
  /** Reject `remove` with this message. */
  failRemove?: string
  /** Reject `settings.update` with this message. */
  failSettings?: string
  /** Throw from `list` rather than answering, as a dead transport does. */
  throwList?: boolean
  /** Throw from `read`, as a dead transport does. */
  throwRead?: boolean
  /** Throw from `copy`, as a dead transport does. */
  throwCopy?: boolean
  /** Throw from `openDocument`, as a dead transport does. */
  throwOpen?: boolean
  /** Whether the deployment configures a writable root. */
  authorable?: boolean
  /** Whether the host can open a preset directory on a desktop. */
  hasDocument?: boolean
  /** Hold `remove` until this resolves, to observe the in-flight state. */
  holdRemove?: Promise<void>
  /** What one preset asks before a session starts, by preset id. */
  choices?: Readonly<Record<string, readonly AgentPresetChoiceOption[]>>
  /** Reject `agentPreset.choices` with this message. */
  failChoices?: string
  /** Throw from `agentPreset.choices`, as a dead transport does. */
  throwChoices?: boolean
}

const ok = (value: unknown) => Promise.resolve({ rpcId: 'r', result: { ok: true as const, value } })
const fail = (message: string) =>
  Promise.resolve({ rpcId: 'r', result: { ok: false as const, error: { code: 'internal', message, details: {} } } })

/**
 * A wire face over an in-memory preset store: copies land, so the roster the
 * controller re-reads after a copy is the one the copy produced.
 * @param presets - the starting compositions by id.
 * @param defaultId - the preset a session with no choice gets.
 * @param options - failure injection and call recording.
 * @returns the fake client.
 */
function fakeApi(
  presets: Map<string, FakePreset>,
  defaultId: { id: string },
  options: FakeOptions = {},
): Pick<IApiClient, 'agentPresets' | 'settings'> {
  const record = (method: string, payload: unknown): void => { options.calls?.push({ method, payload }) }
  return {
    agentPresets: {
      choices: (payload: { agentPreset: string }) => {
        record('choices', payload)
        if (options.throwChoices === true) return Promise.reject(new Error('socket closed'))
        if (options.failChoices !== undefined) return fail(options.failChoices)
        return ok({ agentPreset: payload.agentPreset, trust: 'system' as const, choices: options.choices?.[payload.agentPreset] ?? [] })
      },
      list: () => {
        record('list', {})
        if (options.throwList === true) return Promise.reject(new Error('socket closed'))
        if (options.failList !== undefined) return fail(options.failList)
        return ok({
          presets: [...presets].map(([id, preset]) => ({
            id, trust: preset.trust, isDefault: id === defaultId.id,
            ...preset.name === undefined ? {} : { name: preset.name },
          })),
          authorable: options.authorable ?? true,
          hasDocument: options.hasDocument ?? true,
        })
      },
      read: (payload: { agentPreset: string }) => {
        record('read', payload)
        if (options.throwRead === true) return Promise.reject(new Error('socket closed'))
        if (options.failRead !== undefined) return fail(options.failRead)
        const preset = presets.get(payload.agentPreset)
        /* v8 ignore next -- every test reads an id the fake store holds */
        if (preset === undefined) return fail(`unknown preset ${payload.agentPreset}`)
        return ok({
          agentPreset: payload.agentPreset,
          trust: preset.trust,
          content: preset.content,
          ...preset.name === undefined ? {} : { name: preset.name },
        })
      },
      copy: (payload: { from: string; agentPreset: string; name?: string }) => {
        record('copy', payload)
        if (options.throwCopy === true) return Promise.reject(new Error('socket closed'))
        if (options.failCopy !== undefined) return fail(options.failCopy)
        const source = presets.get(payload.from)
        /* v8 ignore next -- every test copies a source the fake store holds */
        if (source === undefined) return fail(`unknown preset ${payload.from}`)
        presets.set(payload.agentPreset, {
          trust: 'user',
          content: source.content,
          ...payload.name === undefined ? {} : { name: payload.name },
        })
        return ok({ agentPreset: payload.agentPreset })
      },
      openDocument: (payload: { agentPreset: string }) => {
        record('openDocument', payload)
        if (options.throwOpen === true) return Promise.reject(new Error('socket closed'))
        if (options.failOpen !== undefined) return fail(options.failOpen)
        return (options.hasDocument ?? true)
          ? ok({ opened: true })
          : ok({ opened: false, path: `/presets/${payload.agentPreset}` })
      },
      remove: async (payload: { agentPreset: string }) => {
        record('remove', payload)
        await options.holdRemove
        if (options.failRemove !== undefined) return await fail(options.failRemove)
        presets.delete(payload.agentPreset)
        return await ok({})
      },
    },
    settings: {
      update: (payload: { ns: string; patch: { default?: string } }) => {
        record('settings.update', payload)
        if (options.failSettings !== undefined) return fail(options.failSettings)
        /* v8 ignore next -- the controller only ever patches `default` */
        defaultId.id = payload.patch.default ?? defaultId.id
        return ok({})
      },
    },
  } as unknown as Pick<IApiClient, 'agentPresets' | 'settings'>
}

function seed(): Map<string, FakePreset> {
  return new Map<string, FakePreset>([
    ['standard', { trust: 'system', content: '- id: tool-bash\n', name: '标准模式' }],
    ['mine', { trust: 'user', content: '- id: tool-read\n' }],
  ])
}

function harness(options: FakeOptions = {}, describeFace = DESCRIBE_FACE) {
  const presets = seed()
  const defaultId = { id: 'standard' }
  const calls: Recorded[] = []
  const controller = new AgentPresetSectionController(
    fakeApi(presets, defaultId, { ...options, calls: options.calls ?? calls }),
    describeFace,
  )
  return { controller, presets, defaultId, calls }
}

function copyOf(controller: AgentPresetSectionController): CopyDraft {
  const { copy } = controller.store.getSnapshot()
  if (copy === null) throw new Error('expected an open copy dialog')
  return copy
}

describe('loading the roster', () => {
  it('clears every prior-principal roster and dialog field synchronously', async () => {
    const { controller } = harness({ hasDocument: false })
    await controller.load()
    await controller.view('standard')
    controller.beginCopy('standard')
    controller.setCopyId('draft-id')
    controller.confirmDelete('mine')
    await controller.openLocation('mine')

    ;(controller as unknown as { reset(): void }).reset()

    expect(controller.store.getSnapshot()).toEqual({
      status: 'idle', error: null, asks: null, authorable: false, hasDocument: false,
      rows: [], copy: null, view: null, pendingDelete: null, deleting: false,
      revealedPaths: {},
    })
  })

  it('maps the roster onto rows with the capability flags', async () => {
    const { controller } = harness({ authorable: true, hasDocument: false })

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.authorable).toBe(true)
    expect(state.hasDocument).toBe(false)
    expect(state.rows.map((row: PresetRow) => row.id)).toEqual(['standard', 'mine'])
    expect(state.rows[0]).toMatchObject({ trust: 'system', isDefault: true, name: '标准模式' })
  })

  it('reports an empty roster as unavailable, not as an error', async () => {
    const { controller, presets } = harness()
    presets.clear()

    await controller.load()

    expect(controller.store.getSnapshot().status).toBe('unavailable')
  })

  it('keeps one load in flight rather than stacking reads', async () => {
    const { controller, calls } = harness()

    await Promise.all([controller.load(), controller.load()])

    expect(calls.filter(call => call.method === 'list')).toHaveLength(1)
  })

  it('surfaces a refusal as the page error', async () => {
    const { controller } = harness({ failList: 'not for you' })

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('error')
    expect(state.error).toBe('not for you')
  })

  it('folds a dead transport into the same error surface', async () => {
    const { controller } = harness({ throwList: true })

    await controller.load()

    expect(controller.store.getSnapshot().status).toBe('error')
    expect(controller.store.getSnapshot().error).toContain('socket closed')
  })
})

describe('the read-only viewer', () => {
  it('opens a shipped composition under its display name', async () => {
    const { controller } = harness()
    await controller.load()

    await controller.view('standard')

    expect(controller.store.getSnapshot().view).toEqual({
      id: 'standard', title: '标准模式', content: '- id: tool-bash\n',
    })
  })

  it('falls back to the id when the preset published no name', async () => {
    const { controller } = harness()
    await controller.load()

    await controller.view('mine')

    expect(controller.store.getSnapshot().view?.title).toBe('mine')
  })

  it('closes without touching the list', async () => {
    const { controller } = harness()
    await controller.load()
    await controller.view('standard')

    controller.closeView()

    expect(controller.store.getSnapshot().view).toBeNull()
    expect(controller.store.getSnapshot().rows).toHaveLength(2)
  })

  it('puts a read refusal on the page rather than opening empty', async () => {
    const { controller } = harness({ failRead: 'no peeking' })
    await controller.load()

    await controller.view('standard')

    expect(controller.store.getSnapshot().view).toBeNull()
    expect(controller.store.getSnapshot().error).toBe('no peeking')
  })

  it('folds a dead transport into the same error surface', async () => {
    const { controller } = harness({ throwRead: true })
    await controller.load()

    await controller.view('standard')

    expect(controller.store.getSnapshot().error).toContain('socket closed')
  })
})

describe('the copy dialog', () => {
  it('opens over the source with its display name in the title', async () => {
    const { controller } = harness()
    await controller.load()

    controller.beginCopy('standard')

    expect(copyOf(controller)).toMatchObject({
      from: 'standard', fromTitle: '标准模式', id: '', name: '', saving: false,
    })
  })

  it('falls back to the source id when it published no name', async () => {
    const { controller } = harness()
    await controller.load()

    controller.beginCopy('mine')

    expect(copyOf(controller).fromTitle).toBe('mine')
  })

  it('cancel discards whatever was typed', async () => {
    const { controller } = harness()
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('half-typed')

    controller.cancelCopy()

    expect(controller.store.getSnapshot().copy).toBeNull()
  })

  it('ignores field edits and submits with no dialog open', async () => {
    const { controller, calls } = harness()
    await controller.load()

    controller.setCopyId('typed-into-nothing')
    controller.setCopyName('nameless')
    await controller.confirmCopy()

    expect(controller.store.getSnapshot().copy).toBeNull()
    expect(calls.some(call => call.method === 'copy')).toBe(false)
  })

  it('typing clears the previous failure', async () => {
    const { controller } = harness({ failCopy: 'disk full' })
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('my-copy')
    await controller.confirmCopy()
    expect(copyOf(controller).error).toBe('disk full')

    controller.setCopyName('renamed')

    expect(copyOf(controller).error).toBeNull()
  })
})

describe('the copy blocker', () => {
  const rows: PresetRow[] = [
    { id: 'standard', trust: 'system', isDefault: true },
    { id: 'mine', trust: 'user', isDefault: false },
  ]
  const draft = (id: string): CopyDraft =>
    ({ from: 'standard', fromTitle: '标准模式', id, name: '', saving: false, error: null })

  it('requires an id, a containable shape, and a free name', () => {
    expect(draftBlocker(draft(''), rows)).toBe('idRequired')
    expect(draftBlocker(draft('../escape'), rows)).toBe('idInvalid')
    expect(draftBlocker(draft('Upper'), rows)).toBe('idInvalid')
    expect(draftBlocker(draft('mine'), rows)).toBe('idTaken')
    expect(draftBlocker(draft('my-copy'), rows)).toBeUndefined()
  })
})

describe('submitting a copy', () => {
  it('stops stale local publication and follow-on reads after principal rejection', async () => {
    const acceptResponse = vi.fn(() => false)
    const face = {
      writeFence: () => 1,
      isCurrent: () => true,
      acceptResponse,
      acceptView: () => false,
    } as never
    const { controller, calls } = harness({}, face)
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('other-principal-copy')
    calls.length = 0

    await controller.confirmCopy()

    expect(acceptResponse).toHaveBeenCalled()
    expect(calls.map(call => call.method)).toEqual(['copy'])
  })

  it('copies, re-reads the roster, and opens the files', async () => {
    const { controller, calls } = harness()
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('my-copy')
    controller.setCopyName('我的模式')

    await controller.confirmCopy()

    const state = controller.store.getSnapshot()
    expect(state.copy).toBeNull()
    expect(state.rows.map(row => row.id)).toContain('my-copy')
    expect(calls.find(call => call.method === 'copy')?.payload)
      .toEqual({ from: 'standard', agentPreset: 'my-copy', name: '我的模式' })
    // A preset is its files from here on, so landing in them completes the
    // copy rather than following it.
    expect(calls.find(call => call.method === 'openDocument')?.payload)
      .toEqual({ agentPreset: 'my-copy' })
  })

  it('omits an empty name so the copy falls back to its id', async () => {
    const { controller, calls } = harness()
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('my-copy')
    controller.setCopyName('   ')

    await controller.confirmCopy()

    expect(calls.find(call => call.method === 'copy')?.payload)
      .toEqual({ from: 'standard', agentPreset: 'my-copy' })
  })

  it('reveals the new directory as text where the host has no desktop', async () => {
    const { controller } = harness({ hasDocument: false })
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('my-copy')

    await controller.confirmCopy()

    expect(controller.store.getSnapshot().revealedPaths['my-copy']).toBe('/presets/my-copy')
  })

  it('keeps the dialog open with the refusal on it', async () => {
    const { controller } = harness({ failCopy: 'id already exists' })
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('my-copy')

    await controller.confirmCopy()

    expect(copyOf(controller)).toMatchObject({ saving: false, error: 'id already exists' })
  })

  it('folds a dead transport into the dialog error', async () => {
    const { controller } = harness({ throwCopy: true })
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('my-copy')

    await controller.confirmCopy()

    expect(copyOf(controller).error).toContain('socket closed')
  })

  it('refuses to submit while blocked or already saving', async () => {
    const { controller, calls } = harness()
    await controller.load()
    controller.beginCopy('standard')
    controller.setCopyId('mine')

    await controller.confirmCopy()

    expect(calls.some(call => call.method === 'copy')).toBe(false)
  })
})

describe('the location action', () => {
  it('opens the directory and leaves the page alone on a desktop host', async () => {
    const { controller, calls } = harness()
    await controller.load()

    await controller.openLocation('mine')

    expect(calls.find(call => call.method === 'openDocument')?.payload).toEqual({ agentPreset: 'mine' })
    expect(controller.store.getSnapshot().revealedPaths).toEqual({})
  })

  it('reveals the path on the row where the host has none', async () => {
    const { controller } = harness({ hasDocument: false })
    await controller.load()

    await controller.openLocation('mine')

    expect(controller.store.getSnapshot().revealedPaths).toEqual({ mine: '/presets/mine' })
  })

  it('drops a revealed path once its preset leaves the roster', async () => {
    const { controller, presets } = harness({ hasDocument: false })
    await controller.load()
    await controller.openLocation('mine')
    presets.delete('mine')

    await controller.load()

    expect(controller.store.getSnapshot().revealedPaths).toEqual({})
  })

  it('surfaces a refusal as the page error', async () => {
    const { controller } = harness({ failOpen: 'not yours' })
    await controller.load()

    await controller.openLocation('mine')

    expect(controller.store.getSnapshot().error).toBe('not yours')
  })

  it('folds a dead transport into the same error surface', async () => {
    const { controller } = harness({ throwOpen: true })
    await controller.load()

    await controller.openLocation('mine')

    expect(controller.store.getSnapshot().error).toContain('socket closed')
  })
})

describe('deleting', () => {
  it('asks first, then deletes and re-reads', async () => {
    const { controller } = harness()
    await controller.load()

    controller.confirmDelete('mine')
    expect(controller.store.getSnapshot().pendingDelete).toBe('mine')
    await controller.remove()

    const state = controller.store.getSnapshot()
    expect(state.pendingDelete).toBeNull()
    expect(state.rows.map(row => row.id)).not.toContain('mine')
  })

  it('dismisses the confirmation without deleting', async () => {
    const { controller, calls } = harness()
    await controller.load()
    controller.confirmDelete('mine')

    controller.confirmDelete(null)
    await controller.remove()

    expect(controller.store.getSnapshot().rows.map(row => row.id)).toContain('mine')
    expect(calls.some(call => call.method === 'remove')).toBe(false)
  })

  it('ignores a second confirmation while one delete is in flight', async () => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { controller, calls } = harness({ holdRemove: gate })
    await controller.load()
    controller.confirmDelete('mine')
    const removal = controller.remove()

    controller.confirmDelete('standard')
    await controller.remove()
    release()
    await removal

    expect(calls.filter(call => call.method === 'remove')).toHaveLength(1)
  })

  it('surfaces a refusal and clears the confirmation', async () => {
    const { controller } = harness({ failRemove: 'shipped preset' })
    await controller.load()
    controller.confirmDelete('mine')

    await controller.remove()

    const state = controller.store.getSnapshot()
    expect(state.error).toBe('shipped preset')
    expect(state.pendingDelete).toBeNull()
    expect(state.deleting).toBe(false)
  })

  it('folds a dead transport into the same error surface', async () => {
    const { controller, presets } = harness()
    await controller.load()
    presets.clear()
    const broken = new AgentPresetSectionController({
      agentPresets: {
        list: () => Promise.reject(new Error('gone')),
        remove: () => Promise.reject(new Error('socket closed')),
      },
      settings: {},
    } as unknown as Pick<IApiClient, 'agentPresets' | 'settings'>, DESCRIBE_FACE)
    broken.confirmDelete('mine')

    await broken.remove()

    expect(broken.store.getSnapshot().error).toContain('socket closed')
  })
})

describe('the default preset', () => {
  it('writes the setting and re-reads the roster', async () => {
    const { controller, defaultId } = harness()
    await controller.load()

    await controller.makeDefault('mine')

    expect(defaultId.id).toBe('mine')
    expect(controller.store.getSnapshot().rows.find(row => row.id === 'mine')?.isDefault).toBe(true)
  })

  it('surfaces a settings refusal as the page error', async () => {
    const { controller } = harness({ failSettings: 'read-only settings' })
    await controller.load()

    await controller.makeDefault('mine')

    expect(controller.store.getSnapshot().error).toContain('read-only settings')
  })

  it('refuses as the default a preset that asks something before a session starts, and writes nothing', async () => {
    const { controller, defaultId, calls } = harness({
      choices: {
        mine: [{
          id: 'agent',
          label: 'External agent',
          values: [{ id: 'claude', label: 'Claude Code', available: true }],
        }],
      },
    })
    await controller.load()

    await controller.makeDefault('mine')

    // The question has no answer on this page: the new-session chip is where it is asked.
    expect(defaultId.id).not.toBe('mine')
    expect(calls?.filter(call => call.method === 'settings.update')).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ asks: 'mine', error: null })
  })

  it('names a transport that rejects the question read as the page error, and writes nothing', async () => {
    const { controller, defaultId, calls } = harness({ throwChoices: true })
    await controller.load()

    await controller.makeDefault('mine')

    expect(defaultId.id).not.toBe('mine')
    expect(calls.filter(call => call.method === 'settings.update')).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ asks: null, error: 'socket closed' })
  })

  it('names a failed question read as the page error, and writes nothing', async () => {
    const { controller, defaultId, calls } = harness({ failChoices: 'preset "mine" failed to mount' })
    await controller.load()

    await controller.makeDefault('mine')

    expect(defaultId.id).not.toBe('mine')
    expect(calls.filter(call => call.method === 'settings.update')).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ asks: null, error: 'preset "mine" failed to mount' })
  })
})

describe('a principal that moved on mid-flight', () => {
  /** The fence always answers stale: answers belong to the prior principal. */
  const STALE_FACE = {
    writeFence: () => 1,
    isCurrent: () => false,
    acceptResponse: () => true,
    acceptView: () => true,
  } as never

  /** Responses are never accepted, so every await returns early. */
  const REJECT_FACE = {
    writeFence: () => 1,
    isCurrent: () => true,
    acceptResponse: () => false,
    acceptView: () => false,
  } as never

  it('keeps the page loading rather than adopting another principal\'s roster', async () => {
    const { controller } = harness({}, STALE_FACE)

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('loading')
    expect(state.rows).toEqual([])
  })

  it('leaves the viewer closed when the composition answer is foreign', async () => {
    const { controller } = harness({}, REJECT_FACE)

    await controller.view('standard')

    expect(controller.store.getSnapshot().view).toBeNull()
  })

  it('swallows a transport failure the current principal no longer owns', async () => {
    const { controller } = harness({ throwRead: true }, STALE_FACE)

    await controller.view('standard')

    expect(controller.store.getSnapshot().error).toBeNull()
  })

  it('completes a copy without opening the location of a foreign principal', async () => {
    const { controller, calls } = harness({}, STALE_FACE)
    controller.beginCopy('standard')
    controller.setCopyId('copy-id')

    await controller.confirmCopy()

    // The copy itself landed and the dialog closed, but the follow-up roster
    // read is stale, so the user is not flown into files another principal
    // re-read.
    expect(controller.store.getSnapshot().copy).toBeNull()
    expect(calls.filter(call => call.method === 'openDocument')).toEqual([])
  })

  it('keeps the copy dialog saving through a foreign transport failure', async () => {
    const { controller } = harness({ throwCopy: true }, STALE_FACE)
    controller.beginCopy('standard')
    controller.setCopyId('copy-id')

    await controller.confirmCopy()

    expect(copyOf(controller).saving).toBe(true)
  })

  it('reveals nothing when the location answer is foreign', async () => {
    const { controller } = harness({ hasDocument: false }, REJECT_FACE)

    await controller.openLocation('mine')

    expect(controller.store.getSnapshot().revealedPaths).toEqual({})
  })

  it('swallows a location transport failure the current principal no longer owns', async () => {
    const { controller } = harness({ throwOpen: true }, STALE_FACE)

    await controller.openLocation('mine')

    expect(controller.store.getSnapshot().error).toBeNull()
  })

  it('keeps the delete pending when the removal answer is foreign', async () => {
    const { controller } = harness({}, REJECT_FACE)
    controller.confirmDelete('mine')

    await controller.remove()

    const state = controller.store.getSnapshot()
    expect(state.deleting).toBe(true)
    expect(state.pendingDelete).toBe('mine')
  })

  it('stops after the post-delete roster read when it is stale', async () => {
    const { controller, presets } = harness({}, STALE_FACE)
    controller.confirmDelete('mine')

    await controller.remove()

    // The preset is gone from the host, but the reload is stale, so the page
    // stays on its loading state rather than half-adopting a foreign roster.
    expect(presets.has('mine')).toBe(false)
    expect(controller.store.getSnapshot().status).toBe('loading')
  })

  it('keeps the delete in flight through a foreign removal transport failure', async () => {
    const { controller } = harness({ holdRemove: Promise.reject(new Error('socket closed')) }, STALE_FACE)
    controller.confirmDelete('mine')

    await controller.remove()

    const state = controller.store.getSnapshot()
    expect(state.deleting).toBe(true)
    expect(state.error).toBeNull()
  })

  it('closes the confirmation and surfaces a removal transport failure', async () => {
    const { controller } = harness({ holdRemove: Promise.reject(new Error('socket closed')) })
    controller.confirmDelete('mine')

    await controller.remove()

    const state = controller.store.getSnapshot()
    expect(state.deleting).toBe(false)
    expect(state.pendingDelete).toBeNull()
    expect(state.error).toBe('socket closed')
  })

  it('writes nothing and shows nothing when a rejected question read belongs to a prior principal', async () => {
    const { controller, calls } = harness({ throwChoices: true }, STALE_FACE)

    await controller.makeDefault('mine')

    expect(calls.filter(call => call.method === 'settings.update')).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ asks: null, error: null })
  })

  it('writes no default when the question answer is foreign', async () => {
    const { controller, calls } = harness({}, REJECT_FACE)

    await controller.makeDefault('mine')

    expect(calls.filter(call => call.method === 'settings.update')).toEqual([])
  })

  /** The question read is this principal's; every settings answer after it is foreign. */
  const SETTINGS_FOREIGN_FACE = {
    writeFence: () => 1,
    isCurrent: () => true,
    acceptResponse: (() => {
      let answers = 0
      return () => answers++ === 0
    })(),
    acceptView: () => false,
  } as never

  it('makes no default write count when the settings answer is foreign', async () => {
    const { controller, calls } = harness({}, SETTINGS_FOREIGN_FACE)

    await controller.makeDefault('mine')

    expect(calls.some(call => call.method === 'settings.update')).toBe(true)
    expect(calls.filter(call => call.method === 'list')).toEqual([])
  })
})
