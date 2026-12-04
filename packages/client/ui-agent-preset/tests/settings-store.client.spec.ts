/**
 * The agent-preset settings controller: it derives both the options and the
 * current default from one roster call, writes only the `default` field, and
 * treats an empty roster as "this deployment composes no presets" rather than
 * as a failure.
 */

import { describe, expect, it } from 'vitest'
import type { IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import type { SettingsDescribeFace, SettingsMirrorSnapshot } from '@deepseek-ai/dsh-client-ui-settings/src/client/settings-mirror.ts'
import {
  AGENT_PRESET_SETTINGS_NS, AgentPresetSettingsController as SharedAgentPresetSettingsController, messageOf,
} from '../src/client/settings-store.ts'
import type { AgentPresetChoiceOption } from '../src/client/settings-store.ts'
import { AgentPresetSeatController } from '../src/client/seat-store.ts'
import type { SeatSessionSummary, SeatStart } from '../src/client/seat-store.ts'

class AgentPresetSettingsController extends SharedAgentPresetSettingsController {
  constructor(api: IApiClient) {
    let snapshot: SettingsMirrorSnapshot = { status: 'idle', view: undefined, error: null }
    const face: SettingsDescribeFace = {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      ensure: async () => {
        const response = await api.settings.describe({})
        snapshot = response.result.ok
          ? { status: 'ready', view: response.result.value, error: null }
          : { status: 'idle', view: undefined, error: response.result.error.message }
      },
      writeFence: () => 0,
      isCurrent: () => true,
      acceptResponse: () => true,
      acceptView: () => true,
    }
    super(api, face)
  }
}

interface Recorded { ns: string; patch: unknown }

/** A client whose roster and write outcome the test controls. */
function fakeApi(
  presets: { id: string; trust: 'system' | 'user'; isDefault: boolean }[],
  options: {
    writes?: Recorded[]
    failWrite?: string
    failList?: string
    failWriteWith?: Error
    readOnly?: boolean
    /** What one preset asks before a session starts, by preset id. */
    choices?: Readonly<Record<string, readonly AgentPresetChoiceOption[]>>
    failChoices?: string
    /** Reject `agentPreset.choices` with this error, as a dead transport does. */
    throwChoices?: Error
  } = {},
): IApiClient {
  return {
    agentPresets: {
      choices: (payload: { agentPreset: string }) => {
        if (options.throwChoices !== undefined) return Promise.reject(options.throwChoices)
        const answered = options.failChoices === undefined
          ? { rpcId: 'r', result: { ok: true as const, value: { agentPreset: payload.agentPreset, trust: 'system' as const, choices: options.choices?.[payload.agentPreset] ?? [] } } }
          : { rpcId: 'r', result: { ok: false as const, error: { code: 'internal', message: options.failChoices, details: {} } } }
        return Promise.resolve(answered)
      },
      list: () => Promise.resolve(options.failList === undefined
        ? { rpcId: 'r', result: { ok: true as const, value: { presets } } }
        : { rpcId: 'r', result: { ok: false as const, error: { code: 'internal', message: options.failList, details: {} } } }),
    },
    settings: {
      // Loopback-only in production; a read-only provider answers writable:false
      // and the row disables its control instead of offering a refused write.
      describe: () => Promise.resolve({
        rpcId: 'r',
        result: {
          ok: true as const,
          value: { writable: options.readOnly !== true, hasDocument: true, namespaces: [] },
        },
      }),
      update: (payload: { ns: string; patch: unknown }) => {
        options.writes?.push({ ns: payload.ns, patch: payload.patch })
        if (options.failWriteWith !== undefined) return Promise.reject(options.failWriteWith)
        if (options.failWrite !== undefined) {
          return Promise.resolve({ rpcId: 'r', result: { ok: false as const, error: { code: 'internal', message: options.failWrite, details: {} } } })
        }
        // A committed write moves the roster's default, exactly as the host does.
        for (const preset of presets) {
          preset.isDefault = preset.id === (payload.patch as { default?: string }).default
        }
        return Promise.resolve({ rpcId: 'r', result: { ok: true as const, value: {} } })
      },
    },
  } as unknown as IApiClient
}

/** What the `acp` preset asks: which external agent a session runs. */
const AGENTS: readonly AgentPresetChoiceOption[] = [{
  id: 'agent',
  label: 'External agent',
  default: 'claude',
  values: [
    { id: 'claude', label: 'Claude Code', hint: 'Started through npx.', available: true },
    { id: 'agy', label: 'Google Antigravity', available: false, unavailableReason: 'cannot find "agy"' },
  ],
}]
const WITH_ACP = [
  { id: 'standard', trust: 'system' as const, isDefault: true },
  { id: 'minimal', trust: 'system' as const, isDefault: false },
  { id: 'acp', trust: 'system' as const, isDefault: false },
]

describe('the agent-preset settings controller', () => {
  it('disables the control when this browser may not write settings', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
    ], { readOnly: true }))

    await controller.load()

    // `settings.describe` is loopback-only and reports a read-only provider;
    // offering a control whose write answers `settings-not-exposed` would
    // promise a switch the host refuses.
    expect(controller.store.getSnapshot().writable).toBe(false)
    expect(controller.store.getSnapshot().currentValue).toBe('standard')
  })

  it('derives options and the current default from one roster call', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'mine', trust: 'user', isDefault: false },
    ]))

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.currentValue).toBe('standard')
    expect(state.options).toEqual([
      { id: 'standard', trust: 'system' },
      { id: 'mine', trust: 'user' },
    ])
  })

  it('offers no broken preset: the pickers choose the NEXT session\'s composition', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'damaged', trust: 'user', isDefault: false, broken: 'the composition is not valid YAML' },
    ] as never))

    await controller.load()

    // A broken preset cannot compose a session; listing it here would defer
    // that discovery to a failed session start. The management section shows
    // (and deletes) it from its own store instead.
    expect(controller.store.getSnapshot().options.map(option => option.id)).toEqual(['standard'])
  })

  it('carries the display metadata a preset published', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true, name: '标准模式', description: '完整的编码 agent。' },
    ] as never))

    await controller.load()

    // Surfaces beyond this row read the same options; the id alone never said
    // what a preset does.
    expect(controller.store.getSnapshot().options).toEqual([
      { id: 'standard', trust: 'system', name: '标准模式', description: '完整的编码 agent。' },
    ])
  })

  it('reports an empty roster as unavailable, not as an error', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([]))

    await controller.load()

    // A deployment composing no presets is valid: every session shares the
    // host composition and the row renders nothing.
    expect(controller.store.getSnapshot().status).toBe('unavailable')
    expect(controller.store.getSnapshot().error).toBeNull()
  })

  it('writes only the default field, into the agent-presets namespace', async () => {
    const writes: Recorded[] = []
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'minimal', trust: 'system', isDefault: false },
    ], { writes }))
    await controller.load()

    await controller.select('minimal')

    expect(writes).toEqual([{ ns: AGENT_PRESET_SETTINGS_NS, patch: { default: 'minimal' } }])
    expect(controller.store.getSnapshot().currentValue).toBe('minimal')
  })

  it('restores the previous value and surfaces the message when the write fails', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'minimal', trust: 'system', isDefault: false },
    ], { failWrite: 'read-only settings' }))
    await controller.load()

    await controller.select('minimal')

    const state = controller.store.getSnapshot()
    expect(state.currentValue).toBe('standard')
    expect(state.error).toBe('read-only settings')
    expect(state.status).toBe('ready')
  })

  it('ignores a pick that is already the default', async () => {
    const writes: Recorded[] = []
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
    ], { writes }))
    await controller.load()

    await controller.select('standard')

    expect(writes).toEqual([])
  })

  it('surfaces a roster failure without claiming the deployment has no presets', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([], { failList: 'host down' }))

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('error')
    expect(state.error).toBe('host down')
  })

  it('shows the first preset when the roster marks none default', async () => {
    // Settings can name a preset that was since deleted; the picker still has
    // to show something rather than an empty control.
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: false },
      { id: 'mine', trust: 'user', isDefault: false },
    ]))

    await controller.load()

    expect(controller.store.getSnapshot().currentValue).toBe('standard')
  })

  it('ignores a load while one is already in flight', async () => {
    const writes: Recorded[] = []
    const controller = new AgentPresetSettingsController(fakeApi(
      [{ id: 'standard', trust: 'system', isDefault: true }], { writes }))

    await Promise.all([controller.load(), controller.load()])

    expect(controller.store.getSnapshot().status).toBe('ready')
  })

  it('names a transport that rejects the question read as the row error, and writes nothing', async () => {
    const writes: Recorded[] = []
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'acp', trust: 'system', isDefault: false },
    ], { writes, throwChoices: new Error('socket closed') }))
    await controller.load()

    await controller.select('acp')

    expect(writes).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', error: 'socket closed', asks: null, currentValue: 'standard' })
  })

  it('refuses as the default a preset that asks something before a session starts, and writes nothing', async () => {
    const writes: Recorded[] = []
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'acp', trust: 'system', isDefault: false },
    ], { writes, choices: { acp: AGENTS } }))
    await controller.load()

    await controller.select('acp')

    // The question has no answer on this row: the new-session chip is where it is asked.
    expect(writes).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', asks: 'acp', currentValue: 'standard', error: null })
  })

  it('names a failed question read as the row error, and writes nothing', async () => {
    const writes: Recorded[] = []
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'acp', trust: 'system', isDefault: false },
    ], { writes, failChoices: 'preset "acp" failed to mount' }))
    await controller.load()

    await controller.select('acp')

    expect(writes).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ status: 'ready', error: 'preset "acp" failed to mount', asks: null })
  })

  it('reads an Error\'s message and stringifies anything else', () => {
    // A transport rejects with an Error, but a host or a runtime can reject
    // with anything and the surface still has to say something.
    expect(messageOf(new Error('boom'))).toBe('boom')
    expect(messageOf({ code: 7 })).toBe('[object Object]')
  })

  it('reports a transport that rejects rather than answering', async () => {
    const controller = new AgentPresetSettingsController({
      agentPresets: { list: () => Promise.reject(new Error('socket closed')) },
    } as unknown as IApiClient)

    await controller.load()

    expect(controller.store.getSnapshot()).toMatchObject({ status: 'error', error: 'socket closed' })
  })

  it('reports a transport that rejects mid-write and keeps the old default showing', async () => {
    const controller = new AgentPresetSettingsController(fakeApi([
      { id: 'standard', trust: 'system', isDefault: true },
      { id: 'mine', trust: 'user', isDefault: false },
    ], { failWriteWith: new Error('socket closed') }))
    await controller.load()

    await controller.select('mine')

    // The value snaps back because the host never took it; a picker still
    // showing "mine" would be claiming a default that does not exist.
    expect(controller.store.getSnapshot()).toMatchObject({ currentValue: 'standard', error: 'socket closed' })
  })
})

describe('the new-session chip controller', () => {
  /** A chip over a current session the test can move. */
  function chip(
    presets: { id: string; trust: 'system' | 'user'; isDefault: boolean }[],
    current: { id: string; blank: boolean; agentProfile?: string } | undefined,
    options: {
      starts?: string[]
      /** The picks each start carried, beside `starts`. */
      picks?: (Readonly<Record<string, string>> | undefined)[]
      /** What one preset asks before a session starts, by preset id. */
      choices?: Readonly<Record<string, readonly AgentPresetChoiceOption[]>>
      failChoices?: string
      /** Makes every start settle as a refusal with this message. */
      refuse?: string
      failList?: string
      throwOn?: 'list' | 'choices'
    } = {},
  ): AgentPresetSeatController {
    const api = {
      agentPresets: {
        choices: (payload: { agentPreset: string }) => {
          if (options.throwOn === 'choices') return Promise.reject(new Error('socket closed'))
          const answered = options.failChoices === undefined
            ? {
              rpcId: 'r',
              result: {
                ok: true as const,
                value: { agentPreset: payload.agentPreset, trust: 'system' as const, choices: options.choices?.[payload.agentPreset] ?? [] },
              },
            }
            : { rpcId: 'r', result: { ok: false as const, error: { code: 'internal', message: options.failChoices, details: {} } } }
          return Promise.resolve(answered)
        },
        list: () => {
          if (options.throwOn === 'list') return Promise.reject(new Error('socket closed'))
          return Promise.resolve(options.failList === undefined
            ? { rpcId: 'r', result: { ok: true as const, value: { presets } } }
            : { rpcId: 'r', result: { ok: false as const, error: { code: 'internal', message: options.failList, details: {} } } })
        },
      },
    } as unknown as IApiClient
    return new AgentPresetSeatController(
      api,
      () => current as SeatSessionSummary | undefined,
      (profile, picks) => {
        options.starts?.push(profile)
        options.picks?.push(picks)
        // The chip only asks which way the start settled; the id is opaque to it.
        const settled = options.refuse === undefined ? { opened: 's-new' } : { refused: new Error(options.refuse) }
        return Promise.resolve(settled as unknown as SeatStart)
      },
      {
        writeFence: () => 0,
        isCurrent: () => true,
        acceptResponse: () => true,
      } as never,
    )
  }

  const ROSTER: { id: string; trust: 'system' | 'user'; isDefault: boolean }[] = [
    { id: 'standard', trust: 'system', isDefault: true },
    { id: 'minimal', trust: 'system', isDefault: false },
  ]

  it('opens on the deployment default', async () => {
    const controller = chip(ROSTER, undefined)

    await controller.load()

    // The chip names the session about to start, and nothing about it is
    // decided yet — the default is the honest opening value.
    expect(controller.store.getSnapshot().current).toBe('standard')
    expect(controller.store.getSnapshot().options).toEqual([
      { id: 'standard', trust: 'system' },
      { id: 'minimal', trust: 'system' },
    ])
  })

  it('shows the first preset when the roster marks none default', async () => {
    const controller = chip([{ id: 'minimal', trust: 'system', isDefault: false }], undefined)

    await controller.load()

    // Settings can name a preset that was since deleted; the chip still has
    // to open on something rather than render nothing.
    expect(controller.store.getSnapshot().current).toBe('minimal')
  })

  it('carries the display metadata into the menu rows', async () => {
    const controller = chip([
      { id: 'standard', trust: 'system', isDefault: true, name: '标准模式', description: '完整的编码 agent。' },
    ] as never, undefined)

    await controller.load()

    expect(controller.store.getSnapshot().options).toEqual([
      { id: 'standard', trust: 'system', name: '标准模式', description: '完整的编码 agent。' },
    ])
  })

  it('opens on nothing when the deployment composes no presets', async () => {
    const controller = chip([], undefined)

    await controller.load()

    // An empty roster is a valid deployment: every session shares the host
    // composition, and the chip renders nothing rather than an empty control.
    expect(controller.store.getSnapshot().current).toBe('')
  })

  it('starts a distinct session when a Profile is picked', async () => {
    const starts: string[] = []
    const controller = chip(ROSTER, undefined, { starts })
    await controller.load()

    await controller.select('minimal')

    expect(starts).toEqual(['minimal'])
    expect(controller.store.getSnapshot().current).toBe('minimal')
  })

  it('consumes the stage when the created Session becomes current', async () => {
    const starts: string[] = []
    const current: SeatSessionSummary = { id: 's1' as never, blank: true, agentProfile: 'standard' }
    const controller = chip(ROSTER, current, { starts })
    await controller.load()
    await controller.select('minimal')

    current.agentProfile = 'minimal'
    await controller.apply()

    expect(starts).toEqual(['minimal'])
    expect(controller.store.getSnapshot().current).toBe('minimal')
    expect(controller.store.getSnapshot().busy).toBe(false)
  })

  it('spends the stage exactly once', async () => {
    const starts: string[] = []
    const current: SeatSessionSummary = { id: 's1' as never, blank: true, agentProfile: 'standard' }
    const controller = chip(ROSTER, current, { starts })
    await controller.load()
    await controller.select('minimal')

    current.agentProfile = 'minimal'
    await controller.apply()
    await controller.apply()

    expect(starts).toEqual(['minimal'])
  })

  it('does not mutate a Session that already started', async () => {
    const starts: string[] = []
    const controller = chip(ROSTER, { id: 's1', blank: false, agentProfile: 'standard' }, { starts })
    await controller.load()

    await controller.select('minimal')

    expect(starts).toEqual(['minimal'])
  })

  it('ignores a second pick while the created Session is pending', async () => {
    const starts: string[] = []
    const controller = chip(ROSTER, { id: 's1', blank: true, agentProfile: 'standard' }, { starts })
    await controller.load()

    const first = controller.select('minimal')
    await controller.select('standard')
    await first

    expect(starts).toEqual(['minimal'])
  })

  it('keeps a staged pick across a roster refresh', async () => {
    const controller = chip(ROSTER, undefined)
    await controller.load()
    await controller.select('minimal')

    await controller.load()

    // A settings push re-reads the roster; it must not silently discard what
    // the user picked for the session they are about to start.
    expect(controller.store.getSnapshot().current).toBe('minimal')
  })

  it('opens the question a preset asks in place of a session, and starts the session on the last answer', async () => {
    const starts: string[] = []
    const picks: (Readonly<Record<string, string>> | undefined)[] = []
    const controller = chip(WITH_ACP, undefined, { starts, picks, choices: { acp: AGENTS } })
    await controller.load()

    await controller.select('acp')

    // Nothing started: the chip names the staged preset and asks what it asks.
    expect(starts).toEqual([])
    expect(controller.store.getSnapshot().asking).toEqual({
      presetId: 'acp', trust: 'system', choices: AGENTS, picks: {}, error: null,
    })
    expect(controller.store.getSnapshot()).toMatchObject({ current: 'acp', busy: false })

    await controller.choose('agent', 'claude')

    expect(starts).toEqual(['acp'])
    expect(picks).toEqual([{ agent: 'claude' }])
    expect(controller.store.getSnapshot().asking).toBeNull()
    expect(controller.store.getSnapshot().busy).toBe(true)
  })

  it('asks each remaining choice in turn, and starts the session with every pick', async () => {
    const picks: (Readonly<Record<string, string>> | undefined)[] = []
    const controller = chip(WITH_ACP, undefined, {
      picks,
      choices: {
        acp: [
          { id: 'agent', label: 'External agent', values: [{ id: 'claude', label: 'Claude Code', available: true }] },
          { id: 'model', label: 'Model', values: [{ id: 'opus', label: 'Opus', available: true }] },
        ],
      },
    })
    await controller.load()
    await controller.select('acp')

    await controller.choose('agent', 'claude')

    expect(picks).toEqual([])
    expect(controller.store.getSnapshot().asking).toMatchObject({
      picks: { agent: 'claude' },
      choices: [{ id: 'model' }],
    })

    await controller.choose('model', 'opus')

    expect(picks).toEqual([{ agent: 'claude', model: 'opus' }])
    expect(controller.store.getSnapshot().asking).toBeNull()
  })

  it('brings a refused start back to the question, saying why and keeping the picks made', async () => {
    const picks: (Readonly<Record<string, string>> | undefined)[] = []
    const controller = chip(WITH_ACP, undefined, { picks, choices: { acp: AGENTS }, refuse: 'agent-presets: preset "acp", choice "agent": "claude" cannot start a session on this host' })
    await controller.load()
    await controller.select('acp')

    await controller.choose('agent', 'claude')

    // The answer was not taken: the question stands as it stood, with the Host's reason.
    expect(controller.store.getSnapshot().asking).toEqual({
      presetId: 'acp', trust: 'system', choices: AGENTS, picks: {}, error: 'agent-presets: preset "acp", choice "agent": "claude" cannot start a session on this host',
    })
    expect(controller.store.getSnapshot()).toMatchObject({ busy: false, current: 'acp' })
  })

  it('drops the stage and shows why when the Host refuses a session on a preset that asks nothing', async () => {
    const controller = chip(ROSTER, undefined, { refuse: 'the composition failed to mount' })
    await controller.load()

    await controller.select('minimal')

    expect(controller.store.getSnapshot()).toMatchObject({ busy: false, error: 'the composition failed to mount', current: 'standard', asking: null })
  })

  it('leaves the question without starting a session, naming the current Session\'s preset again', async () => {
    const starts: string[] = []
    const controller = chip(WITH_ACP, { id: 's1', blank: true, agentProfile: 'minimal' }, { starts, choices: { acp: AGENTS } })
    await controller.load()
    await controller.select('acp')

    controller.cancelAsking()

    expect(starts).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ asking: null, error: null, current: 'minimal' })
  })

  it('asks the Host again what is offered, keeping the picks made', async () => {
    const offered: Record<string, readonly AgentPresetChoiceOption[]> = {
      acp: [
        { id: 'agent', label: 'External agent', values: [{ id: 'claude', label: 'Claude Code', available: true }] },
        { id: 'runtime', label: 'Runtime', values: [{ id: 'node', label: 'Node', available: false }] },
      ],
    }
    const controller = chip(WITH_ACP, undefined, { choices: offered })
    await controller.load()
    await controller.select('acp')
    await controller.choose('agent', 'claude')
    // A launcher appears on the host between the two reads.
    offered.acp = [
      { id: 'agent', label: 'External agent', values: [{ id: 'claude', label: 'Claude Code', available: true }] },
      { id: 'runtime', label: 'Runtime', values: [{ id: 'node', label: 'Node', available: true }] },
    ]

    await controller.reask()

    expect(controller.store.getSnapshot().asking).toMatchObject({
      picks: { agent: 'claude' },
      choices: [{ id: 'runtime', values: [{ id: 'node', available: true }] }],
    })
  })

  it('reports a refused question read without starting anything', async () => {
    const starts: string[] = []
    const controller = chip(WITH_ACP, undefined, { starts, failChoices: 'preset "acp" failed to mount' })
    await controller.load()

    await controller.select('acp')

    expect(starts).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ busy: false, asking: null, error: 'preset "acp" failed to mount', current: 'standard' })
  })

  it('ignores an answer, a re-ask, and a departure while nothing is asked', async () => {
    const starts: string[] = []
    const controller = chip(ROSTER, undefined, { starts })
    await controller.load()

    await controller.choose('agent', 'claude')
    await controller.reask()
    controller.cancelAsking()

    expect(starts).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ asking: null, busy: false, error: null, current: 'standard' })
  })

  it('names the deployment default again when the question is left with no Session current', async () => {
    const controller = chip(WITH_ACP, undefined, { choices: { acp: AGENTS } })
    await controller.load()
    await controller.select('acp')

    controller.cancelAsking()

    expect(controller.store.getSnapshot()).toMatchObject({ asking: null, current: 'standard' })
  })

  it('names the Session current again when a refused start came from a preset that asks nothing', async () => {
    const controller = chip(ROSTER, { id: 's1', blank: true, agentProfile: 'minimal' }, { refuse: 'the composition failed to mount' })
    await controller.load()

    await controller.select('minimal')

    expect(controller.store.getSnapshot()).toMatchObject({ busy: false, current: 'minimal', error: 'the composition failed to mount' })
  })

  it('reports a transport that rejects the question read', async () => {
    const starts: string[] = []
    const controller = chip(WITH_ACP, undefined, { starts, throwOn: 'choices' })
    await controller.load()

    await controller.select('acp')

    expect(starts).toEqual([])
    expect(controller.store.getSnapshot()).toMatchObject({ busy: false, asking: null, error: 'socket closed', current: 'standard' })
  })

  it('reports a refused roster read without emptying the chip', async () => {
    const controller = chip(ROSTER, undefined, { failList: 'host down' })

    await controller.load()

    expect(controller.store.getSnapshot()).toMatchObject({ error: 'host down', options: [] })
  })

  it('reports a transport that rejects the roster read', async () => {
    const controller = chip(ROSTER, undefined, { throwOn: 'list' })

    await controller.load()

    expect(controller.store.getSnapshot().error).toBe('socket closed')
  })

  it('reports a refused describe as a failure rather than a half-read row', async () => {
    const api = {
      agentPresets: {
        list: () => Promise.resolve({
          rpcId: 'r',
          result: { ok: true as const, value: { presets: [{ id: 'standard', trust: 'system', isDefault: true }], authorable: true } },
        }),
      },
      // The roster answered; `settings.describe` is what rejected, and the row
      // cannot claim a writable default it never confirmed.
      settings: { describe: () => Promise.reject(new Error('socket closed')) },
    } as unknown as IApiClient
    const controller = new AgentPresetSettingsController(api)

    await controller.load()

    expect(controller.store.getSnapshot().status).toBe('error')
    expect(controller.store.getSnapshot().error).toBe('socket closed')
  })


})

describe('the settings row against a principal that moved on', () => {
  function sharedWith(face: SettingsDescribeFace, options: { failWriteWith?: Error } = {}): SharedAgentPresetSettingsController {
    // A fresh roster per controller: a committed write moves its own defaults.
    const presets = [
      { id: 'standard', trust: 'system' as const, isDefault: true },
      { id: 'minimal', trust: 'system' as const, isDefault: false },
    ]
    return new SharedAgentPresetSettingsController(fakeApi(presets, options), face)
  }

  function face(overrides: {
    isCurrent?: () => boolean
    acceptResponse?: () => boolean
    acceptView?: () => boolean
    afterEnsure?: SettingsMirrorSnapshot
  }): SettingsDescribeFace {
    let snapshot: SettingsMirrorSnapshot = { status: 'idle', view: undefined, error: null }
    return {
      getSnapshot: () => snapshot,
      subscribe: () => () => {},
      ensure: async () => {
        snapshot = overrides.afterEnsure ?? { status: 'ready', view: { writable: true, hasDocument: true, namespaces: [] }, error: null }
      },
      writeFence: () => 0,
      isCurrent: overrides.isCurrent ?? (() => true),
      acceptResponse: overrides.acceptResponse ?? (() => true),
      acceptView: overrides.acceptView ?? (() => true),
    }
  }

  it('keeps the row saving when a transport failure belongs to a prior principal', async () => {
    const controller = sharedWith(face({ isCurrent: () => false }), { failWriteWith: new Error('socket closed') })

    await controller.select('minimal')

    expect(controller.store.getSnapshot().status).toBe('saving')
  })

  it('keeps the row saving when the write answer belongs to a prior principal', async () => {
    const controller = sharedWith(face({ acceptResponse: () => false }))

    await controller.select('minimal')

    expect(controller.store.getSnapshot().status).toBe('saving')
  })

  it('keeps the row saving when the post-write view belongs to a prior principal', async () => {
    const controller = sharedWith(face({ acceptView: () => false }))
    await controller.load()

    await controller.select('minimal')

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('saving')
    expect(state.currentValue).toBe('minimal')
  })

  it('stops the load when the principal left before the describe settled', async () => {
    const controller = sharedWith(face({ isCurrent: () => false }))

    await controller.load()

    expect(controller.store.getSnapshot().status).toBe('loading')
  })

  it('reports a refused describe as the row error', async () => {
    const controller = sharedWith(face({
      afterEnsure: { status: 'idle', view: undefined, error: 'describe refused' },
    }))

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('error')
    expect(state.error).toBe('describe refused')
    expect(state.writable).toBe(false)
  })

  it('names settings generally when the mirror failed without a message', async () => {
    const controller = sharedWith(face({
      afterEnsure: { status: 'idle', view: undefined, error: null },
    }))

    await controller.load()

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('error')
    expect(state.error).toBe('settings are unavailable')
  })
})

describe('the new-session chip against a principal that moved on', () => {
  const ROSTER: { id: string; trust: 'system' | 'user'; isDefault: boolean }[] = [
    { id: 'standard', trust: 'system', isDefault: true },
    { id: 'minimal', trust: 'system', isDefault: false },
  ]

  function seat(describeFace: SettingsDescribeFace, currentSession?: SeatSessionSummary): AgentPresetSeatController {
    const api = {
      agentPresets: {
        list: () => Promise.resolve({ rpcId: 'r', result: { ok: true as const, value: { presets: ROSTER } } }),
        choices: () => Promise.resolve({
          rpcId: 'r',
          result: { ok: true as const, value: { agentPreset: 'standard', trust: 'system' as const, choices: [] } },
        }),
      },
    } as unknown as IApiClient
    return new AgentPresetSeatController(api, () => currentSession, undefined, describeFace)
  }

  it('clears the roster and the staged pick, then loads afresh', async () => {
    const controller = seat({ writeFence: () => 0, isCurrent: () => true, acceptResponse: () => true } as never)
    await controller.load()
    controller.stage('minimal')

    controller.reset()

    expect(controller.store.getSnapshot()).toEqual({
      options: [], current: '', error: null, busy: false, introduce: false, asking: null,
    })
    await controller.load()
    expect(controller.store.getSnapshot().current).toBe('standard')
  })

  it('ignores a roster answer that belongs to a prior principal', async () => {
    const controller = seat({ writeFence: () => 1, isCurrent: () => true, acceptResponse: () => false } as never)

    await controller.load()

    expect(controller.store.getSnapshot()).toEqual({
      options: [], current: '', error: null, busy: false, introduce: false, asking: null,
    })
  })

  it('ignores a question answer that belongs to a prior principal', async () => {
    const started: string[] = []
    const api = {
      agentPresets: {
        list: () => Promise.resolve({
          rpcId: 'r',
          result: { ok: true as const, value: { presets: WITH_ACP } },
        }),
        choices: () => Promise.resolve({
          rpcId: 'r',
          // The answer arrives after the principal moved on: nothing it says may open a question.
          result: { ok: true as const, value: { agentPreset: 'acp', trust: 'system' as const, choices: AGENTS } },
        }),
      },
    } as unknown as IApiClient
    const controller = new AgentPresetSeatController(
      api,
      () => undefined,
      (profile) => { started.push(profile) },
      { writeFence: () => 1, isCurrent: () => true, acceptResponse: () => false } as never,
    )
    await controller.load()
    const before = controller.store.getSnapshot()

    await controller.select('acp')

    expect(started).toEqual([])
    // The pick stays staged for the session it names; no question of a former principal shows.
    expect(controller.store.getSnapshot()).toEqual({ ...before, current: 'acp', busy: true })
  })

  it('swallows a question transport failure the current principal no longer owns', async () => {
    const started: string[] = []
    const api = {
      agentPresets: {
        list: () => Promise.resolve({ rpcId: 'r', result: { ok: true as const, value: { presets: WITH_ACP } } }),
        choices: () => Promise.reject(new Error('socket closed')),
      },
    } as unknown as IApiClient
    const controller = new AgentPresetSeatController(
      api,
      () => undefined,
      (profile) => { started.push(profile) },
      { writeFence: () => 1, isCurrent: () => false, acceptResponse: () => true } as never,
    )
    await controller.load()
    const before = controller.store.getSnapshot()

    await controller.select('acp')

    expect(started).toEqual([])
    expect(controller.store.getSnapshot()).toEqual({ ...before, current: 'acp', busy: true })
  })

  it('swallows a roster transport failure the current principal no longer owns', async () => {
    const api = {
      agentPresets: { list: () => Promise.reject(new Error('socket closed')) },
    } as unknown as IApiClient
    const controller = new AgentPresetSeatController(api, () => undefined, undefined, {
      writeFence: () => 1,
      isCurrent: () => false,
      acceptResponse: () => true,
    } as never)

    await controller.load()

    expect(controller.store.getSnapshot().error).toBeNull()
  })

  it('holds the stage until the session it named becomes current', async () => {
    const current: SeatSessionSummary = { id: 's1' as never, blank: true, agentProfile: 'standard' }
    const controller = seat({ writeFence: () => 0, isCurrent: () => true, acceptResponse: () => true } as never, current)
    await controller.load()
    await controller.select('minimal')

    await controller.apply()

    // The session still runs the old composition: the stage survives rather
    // than claiming a switch that never happened.
    expect(controller.store.getSnapshot().busy).toBe(true)
    expect(controller.store.getSnapshot().current).toBe('minimal')

    current.agentProfile = 'minimal'
    await controller.apply()
    expect(controller.store.getSnapshot().busy).toBe(false)
  })
})
