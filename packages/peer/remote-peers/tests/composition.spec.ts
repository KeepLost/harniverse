/** The pairing service, the remote_host tool, and the peer tool through a real coordinator session to a real runtime. */

import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { FiberState, Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { CallId } from '@deepseek-ai/dsh-llm'
import { listAuthenticationGrants } from '@deepseek-ai/dsh-authentication-local'
import { readPeerTargets } from '@deepseek-ai/dsh-peer-client'
import * as PeerHost from '@deepseek-ai/dsh-peer-host'
import * as RemotePeers from '@deepseek-ai/dsh-remote-peers'
import * as ToolRemoteHost from '@deepseek-ai/dsh-remote-peers/tool'
import * as ToolPeer from '@deepseek-ai/dsh-tool-peer'
import { fixture, hostInput } from '../../../ssh/remote-hosts/tests/fixture.ts'

interface ScriptedMessage { id: string; content: Array<{ type: string; text?: string }> }

/** One scripted agent: its event log, and whether a delivered turn is still running. */
interface ScriptedAgent {
  status: 'idle' | 'running'
  session: { id: string; events: Array<{ type: string; seq: number; data: unknown }>; seq: number; eventsFrom(from: number): unknown[] }
  inbox: { hasPending: boolean }
  whenIdle(): Promise<void>
  cancel(): void
  followup(message: ScriptedMessage): void
}

/** A deterministic agent registry standing in for the remote model loop: every delivered turn settles with an echo. */
class SettlingAgentRegistry extends Service {
  /** Metas of the sessions created on the runtime, keyed by session id. */
  readonly metas = new Map<string, { cwd: string; origin?: string }>()
  /** Prompts delivered to the runtime's agents, in arrival order. */
  readonly prompts: string[] = []
  private readonly entries = new Map<string, ScriptedAgent>()

  constructor(ctx: Context) {
    super(ctx, 'agents')
  }

  get(id: string): ScriptedAgent | undefined {
    return this.entries.get(id)
  }

  list(): ScriptedAgent[] {
    return [...this.entries.values()]
  }

  registerAdmission(): () => void {
    return () => {}
  }

  async create(options: {
    sessionId: string
    meta: { cwd: string; origin?: string }
    setup: (ctx: Context) => Promise<void>
  }): Promise<{ agent: ScriptedAgent }> {
    this.metas.set(options.sessionId, options.meta)
    await options.setup({ agent: { session: { id: options.sessionId } } } as unknown as Context)
    const events: Array<{ type: string; seq: number; data: unknown }> = []
    let idle: Promise<void> = Promise.resolve()
    const agent: ScriptedAgent = {
      status: 'idle',
      session: {
        id: options.sessionId, events, get seq() { return events.length }, eventsFrom: from => events.filter(event => event.seq >= from),
      },
      inbox: { hasPending: false },
      whenIdle: () => idle,
      cancel: () => {},
      followup: (message) => {
        const prompt = message.content.map(block => block.text ?? '').join('')
        this.prompts.push(prompt)
        agent.status = 'running'
        const turn = 1 + events.filter(event => event.type === 'turn/end').length
        events.push({ type: 'turn/start', seq: events.length, data: { turn } })
        events.push({ type: 'user/message', seq: events.length, data: message })
        idle = new Promise((resolve) => {
          setTimeout(() => {
            events.push({ type: 'assistant/message', seq: events.length, data: { turn, step: 1, message: { content: [{ type: 'text', text: `echo: ${prompt}` }] } } })
            events.push({ type: 'turn/end', seq: events.length, data: { turn, reason: { kind: 'completed' } } })
            agent.status = 'idle'
            resolve()
          }, 10)
        })
      },
    }
    this.entries.set(options.sessionId, agent)
    return { agent }
  }

  async resume(options: { resumeSessionId: string }): Promise<{ agent: ScriptedAgent }> {
    const agent = this.entries.get(options.resumeSessionId)
    if (agent === undefined) throw new Error('no persisted session')
    return { agent }
  }

  async closeIfIdle(id: string): Promise<string> {
    return this.entries.delete(id) ? 'closed' : 'not-found'
  }
}

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

/** Platform label the host view reports, as the fixture's probe detected it. */
const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}/${process.arch === 'arm64' ? 'arm64' : 'x64'}`

/** Boot the local rows under test beside the coordinator the fixture already mounted. */
async function extend(f: Awaited<ReturnType<typeof fixture>>, config: Record<string, unknown>): Promise<void> {
  const configPath = join(f.root, 'peer-rows.yml')
  await writeFile(configPath, JSON.stringify([
    { id: 'system-prompt', name: 'system-prompt' },
    { id: 'tools', name: 'tools' },
    { id: 'remote-peers', name: 'remote-peers', config: { dshHome: f.local, ...config } },
    { id: 'tool-remote-host', name: '@deepseek-ai/dsh-remote-peers/tool' },
    { id: 'tool-peer', name: 'tool-peer', config: { dshHome: f.local } },
  ]))
  const modules: Record<string, unknown> = {
    'system-prompt': SystemPrompt, tools: ToolRuntime, 'remote-peers': RemotePeers,
    '@deepseek-ai/dsh-remote-peers/tool': ToolRemoteHost, 'tool-peer': ToolPeer,
  }
  const internal = f.ctx.loader.internal as unknown as { import(specifier: string): Promise<unknown> }
  const before = internal.import.bind(internal)
  internal.import = async (specifier: string) => specifier in modules ? modules[specifier] : await before(specifier)
  await f.ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await f.ctx.loader.await()
  for (const row of f.ctx.loader.entries()) {
    if (!row.disabled && row.fiber !== undefined && row.fiber.state === FiberState.FAILED) await row.fiber.await()
  }
}

/** Execute one model-facing tool call through the real registry. */
async function call(f: Awaited<ReturnType<typeof fixture>>, name: string, args: Record<string, unknown>) {
  const result = await f.ctx.tools.execute({ signal: new AbortController().signal, callId: CallId(`call-${name}`), name, arguments: args })
  return {
    isError: result.isError,
    text: result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join(''),
  }
}

/** One fixture whose runtime accepts peers, with the local rows booted and one host configured but offline. */
async function scene(config: Record<string, unknown> = {}) {
  const f = await fixture({ remote: {
    modules: { agents: { default: SettlingAgentRegistry }, 'peer-host': PeerHost },
    rows: remoteHome => [{ id: 'peer-host', name: 'peer-host', config: { dshHome: remoteHome } }],
  } })
  cleanups.push(() => f.cleanup())
  const host = await f.ctx.remoteHosts.upsert({ ...hostInput, dshHome: f.remote,
    secrets: { kind: 'password', password: 'ssh-secret' }, storeCredentials: true })
  await extend(f, config)
  const grants = async () => (await listAuthenticationGrants({ dshHome: f.remote }))
    .map(grant => ({ name: grant.name, capabilities: grant.capabilities }))
  const paired = async () => (await readPeerTargets(f.local))[0]!
  return { f, host, grants, paired }
}

it('delegates to a configured host by name through the peer tool, which connects and pairs it first', async () => {
  const { f, host, grants, paired } = await scene()
  expect(await call(f, 'remote_host', { action: 'list' })).toEqual({ isError: false, text: `Remote hosts:\n- Fixture (${platform}) — offline; not paired` })
  const result = await call(f, 'peer', { target: 'Fixture', prompt: 'summarize the tree' })
  expect(result.isError).toBe(false)
  const sessionId = /Delegated session (peer-[0-9a-f-]{36}) on Fixture replied:\n\necho: summarize the tree/.exec(result.text)?.[1]
  expect(sessionId).toMatch(/^peer-[0-9a-f-]{36}$/)
  // The coordinator bootstrapped its own Grant and this home's peer Grant on the runtime it deployed.
  const localInstanceId = (await paired()).grantName.slice('peer-'.length)
  // The coordinator's own Grant is the runtime's first: it carries the authority every later Grant needs an owner for.
  expect(await grants()).toEqual([
    { name: `peer-${localInstanceId}`, capabilities: ['harniverse.peer'] },
    { name: `remote-host-${host.id}`, capabilities: ['harniverse.observe', 'harniverse.operate', 'harniverse.administer', 'harniverse.authorize'] },
  ])
  expect(await paired()).toEqual(expect.objectContaining({
    targetInstanceId: (JSON.parse(await readFile(join(f.remote, 'instance.json'), 'utf8')) as { instanceId: string }).instanceId,
    displayName: 'Fixture', transport: { kind: 'remote-host', host: host.id }, status: 'active',
  }))
  const peers = (JSON.parse(await readFile(join(f.remote, 'peers.json'), 'utf8')) as { peers: Array<Record<string, unknown>> }).peers
  expect(peers).toEqual([expect.objectContaining({ instanceId: localInstanceId, pairedVia: 'coordinator', status: 'active' })])
  const sessions = (JSON.parse(await readFile(join(f.remote, 'peer-sessions.json'), 'utf8')) as { sessions: Array<Record<string, unknown>> }).sessions
  expect(sessions).toEqual([expect.objectContaining({ sessionId, cwd: join(f.remote, 'peer-work', localInstanceId) })])
  const agents = f.remoteCtx.get('agents') as unknown as SettlingAgentRegistry
  expect(agents.prompts).toEqual(['summarize the tree'])
  expect(agents.metas.get(sessionId!)).toEqual({ cwd: join(f.remote, 'peer-work', localInstanceId), origin: 'peer' })
  const listed = await call(f, 'remote_host', { action: 'list' })
  expect(listed.isError).toBe(false)
  expect(listed.text).toMatch(new RegExp(`^Remote hosts:\\n- Fixture \\(${platform}\\) — connected; paired with [0-9a-f-]{36}$`))
  // A later turn continues the delegated conversation without another connect.
  const opens = f.observations.opens.length
  const continued = await call(f, 'peer', { target: 'Fixture', session: sessionId, prompt: 'thanks' })
  expect(continued.isError).toBe(false)
  expect(continued.text).toContain('echo: thanks')
  expect(f.observations.opens).toHaveLength(opens)
}, 60_000)

it('reconnects a disconnected host for the next call and pairs again after a revoke', async () => {
  const { f, host, grants, paired } = await scene()
  expect((await call(f, 'peer', { target: 'Fixture', prompt: 'first' })).text).toContain('echo: first')
  expect((await call(f, 'remote_host', { action: 'disconnect', host: 'Fixture' })).text).toBe('Disconnected Fixture. Its runtime exits once it is idle.')
  expect((await f.ctx.remoteHosts.list())[0]).toMatchObject({ state: 'offline' })
  const opens = f.observations.opens.length
  const second = await call(f, 'remote_host', { action: 'connect', host: 'Fixture' })
  expect(second).toEqual({
    isError: false,
    text: `Connected Fixture (${platform}). This instance is paired with its runtime; the peer tool addresses it as "Fixture".`,
  })
  expect(f.observations.opens).toHaveLength(opens + 1)
  // A revoke forgets the coordinator's Grant and the peer Grant it bootstrapped; the next connect pairs again.
  await f.ctx.remoteHosts.revoke(host.id)
  expect(await grants()).toEqual([])
  const again = await call(f, 'remote_host', { action: 'connect', host: host.id })
  expect(again.isError).toBe(false)
  expect(await grants()).toEqual([
    { name: (await paired()).grantName, capabilities: ['harniverse.peer'] },
    { name: `remote-host-${host.id}`, capabilities: ['harniverse.observe', 'harniverse.operate', 'harniverse.administer', 'harniverse.authorize'] },
  ])
  expect((await call(f, 'peer', { target: 'Fixture', prompt: 'after revoke' })).text).toContain('echo: after revoke')
}, 60_000)

it('refuses adoption while disabled, names both catalogs on a miss, and surfaces a coordinator failure through both tools', async () => {
  const { f } = await scene({ allowAdopt: false })
  expect(f.ctx.tools.get('remote_host')).toBeDefined()
  expect((await f.ctx.systemPrompt.assemble()).sections.map(section => section.name)).toEqual(expect.arrayContaining(['tool:remote_host', 'tool:peer']))
  const adopted = await call(f, 'remote_host', { action: 'add', alias: 'nope' })
  expect(adopted.isError).toBe(true)
  expect(adopted.text).toContain('adopting an OpenSSH alias is disabled in this deployment')
  const unknown = await call(f, 'peer', { target: 'nobody', prompt: 'p' })
  expect(unknown.isError).toBe(true)
  expect(unknown.text).toContain('no paired instance or remote host matches "nobody" — no paired instances are recorded; remote hosts: Fixture')
  // Without an installed remote-server artifact the connect fails closed, and both tools name the coordinator's reason.
  await rm(join(f.root, 'artifacts'), { recursive: true, force: true })
  const failed = await call(f, 'remote_host', { action: 'connect', host: 'Fixture' })
  expect(failed.isError).toBe(true)
  expect(failed.text).toContain('remote host "Fixture": remote-hosts: ARTIFACT_NOT_FOUND')
  const viaPeer = await call(f, 'peer', { target: 'Fixture', prompt: 'p' })
  expect(viaPeer.isError).toBe(true)
  expect(viaPeer.text).toContain('remote host "Fixture": remote-hosts: ARTIFACT_NOT_FOUND')
}, 60_000)
