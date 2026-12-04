/**
 * The choice a person makes before an ACP session starts: which external
 * agent it runs. A preset that composes this row with several agents offers
 * the choice through the roster, each value saying whether this host can
 * start it; the pick is recorded before the first turn, where every later
 * turn reads it. The same record names the agent in the session header.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresets, {
  PresetChoiceValueError, livePresetMounts, type AgentPresetChoiceValue, type AgentPresetChoices,
} from '@deepseek-ai/dsh-agent-presets'
import type {} from '@deepseek-ai/dsh-agent-presets/types'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as acp from '../src/index.ts'
import { chunk, fakeAgent, say, waitForIdle } from './harness.ts'

/** One composition with the ACP row mounted from a preset. */
interface Mounted {
  readonly ctx: Context
  readonly dir: string
}

/** A preset's row, given the harness directory. */
type Row = (dir: string) => Record<string, unknown>

/** The fake agent's script: two replies, a session it can resume. */
const SCENARIO = { turns: [{ updates: [chunk('from the local agent')] }, { updates: [chunk('again')] }], resumable: true }

/** The launchers this host can find: the fake agent's own, and `npx`. */
const LAUNCHERS = new Set([process.execPath, 'npx'])

const local = (dir: string): acp.AgentConfig => ({
  command: process.execPath,
  args: [fakeAgent],
  env: { ACP_FAKE_SCENARIO: join(dir, 'scenario.json'), ACP_FAKE_LOG: join(dir, 'log.jsonl') },
})

/** A preset driving three agents: a known one, the fake one, and one this host cannot start. */
const several = (dir: string): Record<string, unknown> => ({
  agents: {
    known: { agent: 'claude-acp' },
    local: local(dir),
    gone: { command: 'no-such-launcher-anywhere', args: [] },
  },
  default: 'local',
  permission: 'reject',
})

const single = (): Record<string, unknown> => ({ agent: 'claude-acp', permission: 'reject' })

const mounted: Mounted[] = []

/**
 * Boot the factory with the ACP row mounted from presets, the way a session
 * on the shipped ACP preset composes it.
 * @param presets - the presets to write, by id; a `null` row writes a composition with no rows.
 * @param projections - whether to mount the projection registry.
 * @returns the booted context and its directory.
 */
async function boot(presets: Record<string, Row | null>, projections = false): Promise<Mounted> {
  const dir = mkdtempSync(join(tmpdir(), 'agent-acp-choice-'))
  const root = join(dir, 'presets')
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(SCENARIO))
  const first = Object.keys(presets)[0]
  if (first === undefined) throw new Error('boot needs a preset')
  for (const [id, row] of Object.entries(presets)) {
    mkdirSync(join(root, id), { recursive: true })
    writeFileSync(
      join(root, id, 'agent.cordis.yml'),
      row === null ? '[]\n' : `- id: agent-acp\n  name: cordis:acpRow\n  config: ${JSON.stringify(row(dir), null, 2)}\n`,
    )
  }
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.acpRow = acp
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  if (projections) await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, { default: first, roots: [{ path: root, trust: 'user' }], includeUserRoot: false })
  const found: Mounted = { ctx, dir }
  mounted.push(found)
  return found
}

/** The values the `agent` choice offers, by id. */
async function offered(m: Mounted, presetId = 'acp'): Promise<Record<string, AgentPresetChoiceValue>> {
  const choice = (await m.ctx.agentPresets.choices(presetId))[0]
  if (choice === undefined) throw new Error(`preset ${presetId} offers no choice`)
  return Object.fromEntries(choice.values.map(value => [value.id, value]))
}

/** Create one session on `presetId`, exactly as the gateway does: mount, then hand the person's picks over. */
async function session(m: Mounted, id: string, presetId: string, picks: AgentPresetChoices = {}): Promise<Agent> {
  const handle = await m.ctx.agents.create({
    sessionId: SessionId(id),
    meta: { cwd: m.dir },
    setup: async (agentCtx: Context) => {
      await m.ctx.agentPresets.mount(agentCtx, presetId)
      await m.ctx.agentPresets.applyChoices(agentCtx, picks)
    },
  })
  return handle.agent
}

/** Send one message and wait for the turn. */
async function turn(m: Mounted, agent: Agent, text: string): Promise<void> {
  agent.followup(say(text))
  await waitForIdle(m.ctx, agent)
}

/** The reply texts of a session. */
function replies(agent: Agent): string[] {
  return agent.session.events
    .filter(event => event.type === 'assistant/message')
    .map(event => (event as { data: { message: { content: { type: string; text?: string }[] } } }).data.message.content)
    .map(content => content.map(block => block.text ?? '').join(''))
}

/** The JSON-RPC methods the fake agent was asked, in order. */
function asked(m: Mounted): string[] {
  return readFileSync(join(m.dir, 'log.jsonl'), 'utf8').trim().split('\n')
    .map(line => (JSON.parse(line) as { method: string }).method)
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const m of mounted.reverse()) await m.ctx.fiber.dispose()
  for (const m of mounted.splice(0)) rmSync(m.dir, { recursive: true, force: true })
})

describe('the agent a session runs, chosen before it starts', () => {
  it('offers every agent the preset drives, each with whether this host can start it', async () => {
    const m = await boot({ acp: several })
    const found = new Set(LAUNCHERS)
    vi.spyOn(m.ctx.get('subprocess')!, 'resolveExecutable')
      .mockImplementation(async (command: string) => {
        if (found.has(command)) return command
        throw new Error('not found on PATH')
      })
    expect(await m.ctx.agentPresets.choices('acp')).toEqual([{
      id: 'agent',
      label: 'External agent',
      default: 'local',
      values: [
        {
          id: 'known',
          label: 'Claude Code',
          hint: 'Started through npx, which downloads the adapter at first start; signs in when the first prompt is refused, '
            + 'with a Claude subscription or an Anthropic API key.',
          available: true,
        },
        { id: 'local', label: 'local', available: true },
        {
          id: 'gone',
          label: 'gone',
          available: false,
          unavailableReason: 'cannot find "no-such-launcher-anywhere" on this host: not found on PATH',
        },
      ],
    }])
    // A launcher found later is offered the next time the question is asked.
    found.add('no-such-launcher-anywhere')
    expect((await offered(m)).gone?.available).toBe(true)
  })

  it('offers nothing for a row that drives one agent', async () => {
    const m = await boot({ single: single })
    expect(await m.ctx.agentPresets.choices('single')).toEqual([])
  })

  it('says why a launcher cannot be found whatever the seam rejected with', async () => {
    const m = await boot({ acp: several })
    vi.spyOn(m.ctx.get('subprocess')!, 'resolveExecutable')
      .mockRejectedValue('Permission denied')
    expect((await offered(m)).local).toEqual({
      id: 'local',
      label: 'local',
      available: false,
      unavailableReason: 'cannot find "' + process.execPath + '" on this host: Permission denied',
    })
  })

  it('records the pick before the first turn, and runs the picked agent', async () => {
    const m = await boot({ acp: several })
    const agent = await session(m, 'picked', 'acp', { agent: 'local' })
    expect(agent.session.events.map(event => event.type)).toEqual(['acp/agent'])
    expect(agent.session.events[0]).toMatchObject({ data: { agent: 'local' } })
    await turn(m, agent, 'one')
    expect(replies(agent)).toEqual(['from the local agent'])
    expect(asked(m).slice(0, 2)).toEqual(['initialize', 'session/new'])
    // The record names the agent already; the first turn adds nothing.
    expect(agent.session.events.filter(event => event.type === 'acp/agent')).toHaveLength(1)
  })

  it('refuses a pick this host cannot start, and publishes no agent', async () => {
    const m = await boot({ acp: several })
    vi.spyOn(m.ctx.get('subprocess')!, 'resolveExecutable')
      .mockImplementation(async (command: string) => {
        if (LAUNCHERS.has(command)) return command
        throw new Error('not found on PATH')
      })
    const refused = session(m, 'refused', 'acp', { agent: 'gone' })
    await expect(refused).rejects.toThrow(PresetChoiceValueError)
    await expect(refused).rejects.toThrow(
      /choice "agent": "gone" cannot start a session on this host: cannot find "no-such-launcher-anywhere"/,
    )
    expect(m.ctx.agents.get(SessionId('refused'))).toBeUndefined()
  })

  it('records the agent a session started on with its first turn', async () => {
    const m = await boot({ acp: several })
    const agent = await session(m, 'default', 'acp')
    expect(agent.session.events.map(event => event.type)).toEqual([])
    await turn(m, agent, 'one')
    expect(agent.session.events.find(event => event.type === 'acp/agent')).toMatchObject({ data: { agent: 'local' } })
  })

  it('goes with the row when its preset generation is disposed', async () => {
    const m = await boot({ acp: several })
    expect((await m.ctx.agentPresets.choices('acp')).map(choice => choice.id)).toEqual(['agent'])
    const mount = livePresetMounts().find(candidate => candidate.presetId === 'acp')
    if (mount === undefined) throw new Error('the acp preset did not mount')
    await mount.fiber.dispose()
    expect(await m.ctx.agentPresets.choices('acp')).toEqual([])
  })
})

describe('the agent named in the session header', () => {
  it('is the label of the agent the session runs, and nothing for a session on another preset', async () => {
    const m = await boot({ acp: several, plain: null }, true)
    const picked = await session(m, 'picked', 'acp', { agent: 'known' })
    expect(m.ctx.sessionProjections.snapshot(picked.session).values.presetDetail).toBe('Claude Code')
    const started = await session(m, 'started', 'acp')
    expect(m.ctx.sessionProjections.snapshot(started.session).values.presetDetail).toBeUndefined()
    await turn(m, started, 'one')
    expect(m.ctx.sessionProjections.snapshot(started.session).values.presetDetail).toBe('local')
    const other = await session(m, 'other', 'plain')
    await turn(m, other, 'one')
    expect(replies(other)).toEqual([])
    expect(m.ctx.sessionProjections.snapshot(other.session).values.presetDetail).toBeUndefined()
  })
})
