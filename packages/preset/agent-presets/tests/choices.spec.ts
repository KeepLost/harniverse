import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { describe, expect, it } from 'vitest'
import AgentPresets, {
  PresetChoiceValueError, PresetMountError, UnknownPresetChoiceError,
  livePresetMounts, type AgentPresetChoice, type AgentPresetChoices, type Config,
} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import { createScope } from '@deepseek-ai/dsh-scope'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** What the fixture row records for a pick, by the choice it was declared for. */
    'fixture/flavor': { value: string }
    'fixture/extra': { value: string }
  }
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const ROOTS: Config['roots'] = [
  { path: join(FIXTURES, 'system'), trust: 'system' },
  { path: join(FIXTURES, 'choices'), trust: 'user' },
]

/**
 * A composition carrying the registries a preset contributes to, plus the
 * preset roster.
 * @returns the booted context.
 */
async function harness(): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: 'standard', roots: ROOTS, includeUserRoot: false })
  return ctx
}

/**
 * Create one agent composed from `presetId`, exactly as a factory `setup`
 * would: mount, then hand the person's picks to the rows that declared them.
 * @param ctx - the booted context.
 * @param id - the session id.
 * @param presetId - the preset to compose.
 * @param picks - the person's picks.
 * @returns the published agent.
 */
async function agentOn(ctx: Context, id: string, presetId: string, picks: AgentPresetChoices = {}): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => {
      await ctx.agentPresets.mount(agentCtx, presetId)
      await ctx.agentPresets.applyChoices(agentCtx, picks)
    },
  })
  return handle.agent
}

/** The choices a session's log records the fixture row writing. */
function recorded(agent: Agent): readonly unknown[] {
  return agent.session.events
    .filter(event => event.type === 'fixture/flavor')
    .map(event => event.data)
}

/** The one choice the `picking` preset declares, as a caller states it. */
const FLAVOR: AgentPresetChoice = {
  id: 'flavor',
  label: 'fixture choice flavor',
  default: 'one',
  values: () => [{ id: 'one', label: 'One', available: true }],
  apply: (agent, value) => { agent.session.append('fixture/extra', { value }) },
}

it('offers nothing for a preset whose rows declare no choice', async () => {
  const ctx = await harness()
  try {
    expect(await ctx.agentPresets.choices('standard')).toEqual([])
    expect(await ctx.agentPresets.choices()).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('offers a declared choice with its values, for the preset that declares it alone', async () => {
  const ctx = await harness()
  try {
    expect(await ctx.agentPresets.choices('picking')).toEqual([{
      id: 'flavor',
      label: 'fixture choice flavor',
      default: 'one',
      values: [
        { id: 'one', label: 'One', available: true },
        { id: 'two', label: 'Two', available: false, unavailableReason: 'fixture refuses two' },
      ],
    }])
    expect(await ctx.agentPresets.choices('standard')).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})

/** A choice that names no default: nothing is decided until the person picks. */
const BARE: AgentPresetChoice = {
  id: 'bare',
  label: 'fixture choice bare',
  values: () => [{ id: 'one', label: 'One', available: true }],
  apply: (agent, value) => { agent.session.append('fixture/extra', { value }) },
}

/** Declare a choice from inside the standing mount of `presetId`, as one of its rows would. */
async function declareInside(ctx: Context, presetId: string, choice: AgentPresetChoice): Promise<() => void> {
  await ctx.agentPresets.standingKeyFor(presetId)
  const mount = livePresetMounts().find(candidate => candidate.presetId === presetId)
  if (mount === undefined) throw new Error(`the ${presetId} preset did not mount`)
  return mount.fiber.ctx.agentPresets.declareChoice(choice)
}

it('reads the values at every ask, so what is offered follows the host', async () => {
  const ctx = await harness()
  let open = false
  try {
    await declareInside(ctx, 'picking', {
      ...FLAVOR,
      id: 'extra',
      values: () => [{ id: 'one', label: 'One', available: open }],
    })
    expect((await ctx.agentPresets.choices('picking'))[1]?.values).toEqual([
      { id: 'one', label: 'One', available: false },
    ])
    open = true
    expect((await ctx.agentPresets.choices('picking'))[1]?.values).toEqual([
      { id: 'one', label: 'One', available: true },
    ])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reads a broken preset no further than its composition', async () => {
  const ctx = await harness()
  try {
    await expect(ctx.agentPresets.choices('missing')).rejects.toThrow(/preset "missing" not found/)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('declares nothing for a row composed outside every preset', async () => {
  const ctx = await harness()
  try {
    const withdraw = ctx.agentPresets.declareChoice(FLAVOR)
    await ctx.agentPresets.standingKeyFor('picking')
    expect((await ctx.agentPresets.choices('picking')).map(choice => choice.id)).toEqual(['flavor'])
    withdraw()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('refuses a preset whose rows declare one choice twice', async () => {
  const ctx = await harness()
  try {
    await expect(agentOn(ctx, 'sess-twice', 'twice')).rejects.toThrow(PresetMountError)
    await expect(ctx.agentPresets.choices('twice')).rejects.toThrow(/already declared/)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('withdraws a declaration with the disposer the row holds', async () => {
  const ctx = await harness()
  try {
    const withdraw = await declareInside(ctx, 'picking', { ...FLAVOR, id: 'extra' })
    expect((await ctx.agentPresets.choices('picking')).map(choice => choice.id)).toEqual(['flavor', 'extra'])
    withdraw()
    expect((await ctx.agentPresets.choices('picking')).map(choice => choice.id)).toEqual(['flavor'])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('records the person\'s pick through the declaring row, before the agent is published', async () => {
  const ctx = await harness()
  try {
    const agent = await agentOn(ctx, 'sess-picked', 'picking', { flavor: 'one' })
    expect(recorded(agent)).toEqual([{ value: 'one' }])
    expect(agent.session.events[0]?.type).toBe('fixture/flavor')
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reaches no row, and writes nothing, when the person named nothing', async () => {
  const ctx = await harness()
  try {
    const agent = await agentOn(ctx, 'sess-plain', 'picking')
    expect(recorded(agent)).toEqual([])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('refuses a pick that names no choice the preset declares, and publishes no agent', async () => {
  const ctx = await harness()
  try {
    const refused = agentOn(ctx, 'sess-unknown', 'picking', { color: 'one' })
    await expect(refused).rejects.toThrow(UnknownPresetChoiceError)
    await expect(refused).rejects.toThrow(/preset "picking" declares no choice "color" \(declared: flavor\)/)
    expect(ctx.agents.get(SessionId('sess-unknown'))).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('refuses a pick the choice does not offer, and one that cannot start a session', async () => {
  const ctx = await harness()
  try {
    const unoffered = agentOn(ctx, 'sess-three', 'picking', { flavor: 'three' })
    await expect(unoffered).rejects.toThrow(PresetChoiceValueError)
    await expect(unoffered).rejects.toThrow(/choice "flavor": "three" is not offered \(offered: one, two\)/)
    const unavailable = agentOn(ctx, 'sess-two', 'picking', { flavor: 'two' })
    await expect(unavailable).rejects.toThrow(/"two" cannot start a session on this host: fixture refuses two/)
    expect(ctx.agents.get(SessionId('sess-three'))).toBeUndefined()
    expect(ctx.agents.get(SessionId('sess-two'))).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reaches no row for an agent that joined no preset, and refuses any pick for one', async () => {
  const ctx = await harness()
  const bare = (id: string, picks: AgentPresetChoices) => ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => { await ctx.agentPresets.applyChoices(agentCtx, picks) },
  })
  try {
    const plain = await bare('sess-bare', {})
    expect(recorded(plain.agent)).toEqual([])
    await expect(bare('sess-bare-pick', { flavor: 'one' })).rejects.toThrow(/preset "none" declares no choice "flavor"/)
    expect(ctx.agents.get(SessionId('sess-bare-pick'))).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

describe('what a choice may lack', () => {
  it('offers a choice that names no default', async () => {
    const ctx = await harness()
    try {
      await declareInside(ctx, 'standard', BARE)
      expect(await ctx.agentPresets.choices('standard')).toEqual([{
        id: 'bare',
        label: 'fixture choice bare',
        values: [{ id: 'one', label: 'One', available: true }],
      }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a pick for a choice that offers no value, and one refused without a reason', async () => {
    const ctx = await harness()
    try {
      await declareInside(ctx, 'standard', { ...FLAVOR, id: 'empty', values: () => [] })
      await declareInside(ctx, 'standard', {
        ...FLAVOR,
        id: 'mute',
        values: () => [{ id: 'one', label: 'One', available: false }],
      })
      const offered = agentOn(ctx, 'sess-empty', 'standard', { empty: 'one' })
      await expect(offered).rejects.toThrow(/choice "empty": "one" is not offered \(offered: none\)/)
      const mute = agentOn(ctx, 'sess-mute', 'standard', { mute: 'one' })
      await expect(mute).rejects.toThrow(/choice "mute": "one" cannot start a session on this host: it is unavailable/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('names no declared choice for a preset whose rows declare nothing', async () => {
    const ctx = await harness()
    try {
      const refused = agentOn(ctx, 'sess-undeclared', 'standard', { flavor: 'one' })
      await expect(refused).rejects.toThrow(UnknownPresetChoiceError)
      await expect(refused).rejects.toThrow(/^agent-presets: preset "standard" declares no choice "flavor"$/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('needs an agent to record a pick for', async () => {
    const ctx = await harness()
    try {
      const standing = await ctx.agentPresets.standingKeyFor('picking')
      // A scope joined to the preset the way an agent's is, carrying no agent.
      const child = createScope(ctx, {}, { parent: standing })
      await expect(ctx.agentPresets.applyChoices(child.ctx, { flavor: 'one' }))
        .rejects.toThrow('agent-presets: a choice is recorded for an agent, and this context carries none')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('refuses a second declaration in a scope that is no preset, naming the scope', async () => {
    const ctx = await harness()
    // A scope no preset minted, read through a context that may reach the roster.
    const scope = createScope(ctx, { custom: true })
    const probe = await scope.ctx.plugin({ inject: ['agentPresets'], apply: () => {} })
    const inside = probe.ctx
    try {
      const first = inside.agentPresets.declareChoice(FLAVOR)
      expect(() => inside.agentPresets.declareChoice(FLAVOR))
        .toThrow('agent-presets: choice "flavor" is already declared for preset "this scope"; one preset declares each choice once')
      // Withdrawing the only declaration of a scope leaves no entry behind: the same id may be declared again.
      first()
      inside.agentPresets.declareChoice(FLAVOR)()
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
