/**
 * Approval and unsupervised-gate behavior of `dsh-hooks-claude-code` through the
 * REAL bridge, the REAL bash executor, and REAL agents: a workspace hook file
 * runs only while the user approved its bytes, an unsupervised session is
 * blocked while that is not so or a hook cannot finish, hooks reach a session
 * opened below the repository root, `/hooks` reports and approves, and each
 * subagent inherits its parent's session hooks.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { approveHookFile, type SessionHookSpec } from '@deepseek-ai/dsh-hook-protocol'
import { CallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SupervisionService from '@deepseek-ai/dsh-supervision'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { SubagentRunId, type SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { defineContentToolFixture, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as HooksClaude from '@deepseek-ai/dsh-hooks-claude-code'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'

const contexts: Context[] = []
const dirs: string[] = []
const priorHome = process.env.DSH_HOME

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (priorHome === undefined) Reflect.deleteProperty(process.env, 'DSH_HOME')
  else process.env.DSH_HOME = priorHome
})

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const hookFile = (dir: string): string => join(dir, '.dsh', 'hooks', 'claude-code.json')

/** A workspace whose default hook file holds `hooks`. */
function workspace(prefix: string, hooks: unknown): string {
  const dir = temp(prefix)
  mkdirSync(join(dir, '.dsh', 'hooks'), { recursive: true })
  writeFileSync(hookFile(dir), JSON.stringify({ hooks }))
  return dir
}

/** Approve a workspace hook file the way `/hooks approve` does. */
function approve(dir: string): void {
  approveHookFile(process.env.DSH_HOME as string, hookFile(dir), readFileSync(hookFile(dir)))
}

const DENY = { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo "workspace gate" >&2; exit 2' }] }] }

async function rig(config: object = {}, supervision?: { mode: 'supervised' | 'unsupervised' }): Promise<{ ctx: Context; adapter: MockAdapter }> {
  process.env.DSH_HOME = temp('dsh-hooks-approval-home-')
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000, graceMs: 200 })
  await ctx.plugin(CommandRuntime)
  if (supervision !== undefined) await ctx.plugin(SupervisionService, supervision)
  await ctx.plugin(HooksClaude, config)
  const adapter = new MockAdapter([])
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.tools.register(defineContentToolFixture({
    name: 'noop',
    description: 'runs nothing',
    parameters: {},
    async execute() { return [{ type: 'text', text: 'noop ran' }] },
  }))
  return { ctx, adapter }
}

let serial = 0

/** A live agent working in `cwd`, pinned to `mode` when given. */
async function session(ctx: Context, cwd: string | undefined, mode?: 'supervised' | 'unsupervised'): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(`hooks-approval-${++serial}`),
    meta: { ...cwd === undefined ? {} : { cwd } },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  if (mode !== undefined) handle.agent.session.append('supervision/mode', { mode })
  return handle.agent
}

function call(ctx: Context, agent: Agent): Promise<ToolExecutionResult> {
  return ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`hooks-call-${++serial}`),
    name: 'noop',
    arguments: {},
    agent,
  })
}

function text(result: { content: ContentBlock[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')
}

async function runCommand(ctx: Context, agent: Agent, rawInput: string) {
  const command = ctx.commands.find(agent, 'hooks')
  expect(command).toBeDefined()
  return await command?.handler({ agent, rawInput } as never)
}

describe('hooks-claude-code — workspace hook approval and the unsupervised gate', () => {
  it('publishes ctx.hookExecutor beside the tools that need it', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
    expect(ctx.hookExecutor).toBeUndefined()
    await ctx.plugin(HooksClaude, {})
    expect(ctx.hookExecutor?.dialect).toBe('claude-code')
    await ctx.fiber.dispose()
    expect(ctx.hookExecutor).toBeUndefined()
  })

  it('a supervised session skips unapproved workspace hooks, says so, and runs them once the user approves', async () => {
    const dir = workspace('dsh-hooks-ws-', DENY)
    const { ctx } = await rig()
    const agent = await session(ctx, dir, 'supervised')

    const skipped = await call(ctx, agent)
    expect(text(skipped)).toBe('noop ran')
    const assembly = await ctx.systemPrompt.assemble({ agent })
    expect(assembly.contexts.find(entry => entry.name === 'hooks:approval')?.text)
      .toBe('1 workspace hook file(s) with 1 hook(s) are not approved by the user and do not run; the user can review and approve them with /hooks approve.')

    approve(dir)
    expect(text(await call(ctx, agent))).toBe('Error: workspace gate')
    const approved = await ctx.systemPrompt.assemble({ agent })
    expect(approved.contexts.find(entry => entry.name === 'hooks:approval')?.text ?? '').toBe('')
  })

  it('an unsupervised session is blocked by the system while its workspace hooks are unapproved', async () => {
    const dir = workspace('dsh-hooks-ws-', DENY)
    const { ctx, adapter } = await rig()
    const agent = await session(ctx, dir, 'unsupervised')

    const blocked = await call(ctx, agent)
    expect(blocked.isError).toBe(true)
    // A system block is reported verbatim: it names the system, never a user decision.
    expect(text(blocked)).toBe('blocked by the system: this session is unsupervised and its workspace hooks are not approved by a user, so no hook can be trusted to constrain it. A user must review them with /hooks approve before tools run here again')

    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }))
    await agent.whenIdle()
    expect(adapter.requests).toHaveLength(0)
    // An unsupervised session shows no approval notice: nobody is there to read it.
    const assembly = await ctx.systemPrompt.assemble({ agent })
    expect(assembly.contexts.find(entry => entry.name === 'hooks:approval')?.text ?? '').toBe('')
  })

  it('an unsupervised session is blocked once an approved file changes or disappears, until the user approves again', async () => {
    const dir = workspace('dsh-hooks-ws-', { PreToolUse: [{ hooks: [{ type: 'command', command: 'exit 0' }] }] })
    const { ctx } = await rig()
    const agent = await session(ctx, dir, 'unsupervised')
    approve(dir)
    expect(text(await call(ctx, agent))).toBe('noop ran')

    writeFileSync(hookFile(dir), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'exit 0' }] }, { hooks: [{ type: 'command', command: 'exit 0' }] }] } }))
    const changed = await call(ctx, agent)
    expect(text(changed)).toBe('blocked by the system: a workspace hook file changed or disappeared after the user approved it, and this session is unsupervised. A user must review the hooks with /hooks approve before tools run here again')

    rmSync(hookFile(dir))
    expect(text(await call(ctx, agent))).toContain('changed or disappeared')

    // Approval binds the exact bytes: restoring the approved content restores the approval.
    writeFileSync(hookFile(dir), JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'exit 0' }] }] } }))
    expect(text(await call(ctx, agent))).toBe('noop ran')
  })

  it('an unsupervised session is blocked when a hook cannot finish; a supervised session proceeds', async () => {
    const dir = workspace('dsh-hooks-ws-', { PreToolUse: [{ hooks: [{ type: 'command', command: 'sleep 5' }] }] })
    const { ctx } = await rig({ defaultTimeoutMs: 50 })
    approve(dir)

    const unsupervised = await session(ctx, dir, 'unsupervised')
    expect(text(await call(ctx, unsupervised))).toBe('Error: blocked by the system: a PreToolUse hook could not finish (it failed to start, timed out, or was killed), and this session is unsupervised, so the call stops here. A user must repair that hook')

    const supervised = await session(ctx, dir, 'supervised')
    expect(text(await call(ctx, supervised))).toBe('noop ran')
  })

  it('a session opened below the repository root is governed by the hooks at the root', async () => {
    const repo = workspace('dsh-hooks-repo-', DENY)
    mkdirSync(join(repo, '.git'))
    const nested = join(repo, 'packages', 'a')
    mkdirSync(nested, { recursive: true })
    const { ctx } = await rig()

    const agent = await session(ctx, nested, 'unsupervised')
    expect(text(await call(ctx, agent))).toContain('not approved by a user')
    approve(repo)
    expect(text(await call(ctx, agent))).toBe('Error: workspace gate')
  })

  it('a session without a workspace runs only the user file, which needs no approval', async () => {
    const { ctx } = await rig()
    mkdirSync(join(process.env.DSH_HOME as string, 'hooks'), { recursive: true })
    writeFileSync(join(process.env.DSH_HOME as string, 'hooks', 'claude-code.json'), JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo "user gate" >&2; exit 2' }] }] },
    }))
    const agent = await session(ctx, undefined, 'unsupervised')
    expect(text(await call(ctx, agent))).toBe('Error: user gate')
  })

  it('/hooks reports the hook files and approves the workspace ones', async () => {
    const dir = workspace('dsh-hooks-ws-', DENY)
    const { ctx } = await rig()
    mkdirSync(join(process.env.DSH_HOME as string, 'hooks'), { recursive: true })
    writeFileSync(join(process.env.DSH_HOME as string, 'hooks', 'claude-code.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'exit 0' }] }] },
    }))
    const agent = await session(ctx, dir, 'unsupervised')
    expect(await runCommand(ctx, agent, '')).toEqual({ kind: 'success', text: 'workspace hooks: 1 in 1 file(s), not approved (run /hooks approve); global hooks: 1' })
    expect(await runCommand(ctx, agent, 'approve')).toEqual({ kind: 'success', text: 'approved 1 workspace hook file(s) holding 1 hook(s); they run from the next matching event' })
    expect(await runCommand(ctx, agent, '')).toEqual({ kind: 'success', text: 'workspace hooks: 1 in 1 file(s), approved; global hooks: 1' })
    expect(text(await call(ctx, agent))).toBe('Error: workspace gate')
    expect(await runCommand(ctx, agent, 'trust everything')).toEqual({ kind: 'error', text: 'usage: /hooks [approve]' })

    const bare = await session(ctx, temp('dsh-hooks-bare-'), 'unsupervised')
    expect(await runCommand(ctx, bare, 'approve')).toEqual({ kind: 'error', text: "no workspace hook file exists in this session's repository" })
    expect(await runCommand(ctx, bare, '')).toEqual({ kind: 'success', text: 'workspace hooks: none; global hooks: 1' })
  })

  it('reads the supervision mode from the supervision service when one is composed', async () => {
    const dir = workspace('dsh-hooks-ws-', DENY)
    const unsupervised = await rig({}, { mode: 'unsupervised' })
    expect(text(await call(unsupervised.ctx, await session(unsupervised.ctx, dir)))).toContain('not approved by a user')
    const supervised = await rig({}, { mode: 'supervised' })
    const agent = await session(supervised.ctx, dir)
    expect(text(await call(supervised.ctx, agent))).toBe('noop ran')
    const assembly = await supervised.ctx.systemPrompt.assemble({ agent })
    expect(assembly.contexts.find(entry => entry.name === 'hooks:approval')?.text).toContain('not approved by the user')
  })

  it('a Stop point whose hook cannot finish steers nothing in an unsupervised session', async () => {
    const dir = workspace('dsh-hooks-ws-', { Stop: [{ hooks: [{ type: 'command', command: 'sleep 5' }] }] })
    const { ctx } = await rig({ defaultTimeoutMs: 50 })
    approve(dir)
    const agent = await session(ctx, dir, 'unsupervised')
    const steer = vi.fn()
    agent.steer = steer as never
    ctx.emit(scopeTarget(ctx as unknown as Agent, agent), 'agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
    await vi.waitFor(() => { expect(agent.session.events.some(event => event.type === 'hook/result')).toBe(true) })
    expect(steer).not.toHaveBeenCalled()
  })

  it('withholds SessionStart and SubagentStart context while an unsupervised session is blocked', async () => {
    const dir = workspace('dsh-hooks-ws-', {
      SessionStart: [{ hooks: [{ type: 'command', command: 'sleep 5' }] }],
      SubagentStart: [{ hooks: [{ type: 'command', command: 'sleep 5' }] }],
    })
    const { ctx } = await rig({ defaultTimeoutMs: 50 })
    approve(dir)
    const warn = vi.fn()
    ctx.logger.warn = warn as never
    // A session with no supervision event is unsupervised by default, so its own start is already gated.
    const agent = await session(ctx, dir, 'unsupervised')
    ctx.emit(scopeTarget(ctx as unknown as SubagentRuntime, agent), 'subagent/start', { runId: SubagentRunId('run-blocked'), provider: 'mock', id: agent.id, local: true })
    await vi.waitFor(() => {
      const withheld = warn.mock.calls.map(call => String(call[0])).filter(text => text.includes('context withheld'))
      expect(withheld.some(text => text.includes('SessionStart context withheld'))).toBe(true)
      expect(withheld.some(text => text.includes('SubagentStart context withheld'))).toBe(true)
    })
  })

  it('/hooks counts an unparsable file as no hooks and reports an absent global file', async () => {
    const dir = temp('dsh-hooks-ws-')
    mkdirSync(join(dir, '.dsh', 'hooks'), { recursive: true })
    writeFileSync(hookFile(dir), '{oops')
    const { ctx } = await rig()
    const agent = await session(ctx, dir, 'supervised')
    expect(await runCommand(ctx, agent, '')).toEqual({ kind: 'success', text: 'workspace hooks: 0 in 1 file(s), not approved (run /hooks approve); global hooks: none' })
  })

  it('/hooks approves the hook file at the repository root for a session opened below it', async () => {
    const repo = workspace('dsh-hooks-repo-', DENY)
    mkdirSync(join(repo, '.git'))
    const nested = join(repo, 'packages', 'a')
    mkdirSync(nested, { recursive: true })
    const { ctx } = await rig()
    const agent = await session(ctx, nested, 'unsupervised')
    expect(await runCommand(ctx, agent, '')).toEqual({ kind: 'success', text: 'workspace hooks: 1 in 1 file(s), not approved (run /hooks approve); global hooks: none' })
    expect(await runCommand(ctx, agent, 'approve')).toEqual({ kind: 'success', text: 'approved 1 workspace hook file(s) holding 1 hook(s); they run from the next matching event' })
    expect(text(await call(ctx, agent))).toContain('workspace gate')
  })

  it('/hooks refuses a session that has no workspace', async () => {
    const { ctx } = await rig()
    const agent = await session(ctx, undefined, 'supervised')
    expect(await runCommand(ctx, agent, 'approve')).toEqual({ kind: 'error', text: 'this session has no workspace, so it has no workspace hooks to list or approve' })
  })
})

describe('hooks-claude-code — subagents inherit session hooks', () => {
  class FakeAgents extends Service {
    private readonly entries = new Map<SessionId, Agent>()
    constructor(ctx: Context) {
      super(ctx, 'agents')
    }
    register(agent: Agent): void {
      this.entries.set(agent.id, agent)
    }
    get(id: SessionId): Agent | undefined {
      return this.entries.get(id)
    }
  }

  async function seeded(parent: Session, child: Session | undefined): Promise<void> {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
    await ctx.plugin(HooksClaude, {})
    await ctx.plugin(FakeAgents)
    const parentAgent = { id: parent.id, session: parent } as Agent
    if (child !== undefined) (ctx.get('agents') as unknown as FakeAgents).register({ id: child.id, session: child } as Agent)
    ctx.emit(scopeTarget(ctx as unknown as SubagentRuntime, parentAgent), 'subagent/start', {
      runId: SubagentRunId('run-1'),
      provider: 'inproc',
      id: SessionId('child'),
      local: false,
    })
  }

  const spec: SessionHookSpec = { name: 'ask-bash', event: 'pre_tool', command: 'ask' }

  it('seeds a fresh child once with the parent folded session hooks', async () => {
    process.env.DSH_HOME = temp('dsh-hooks-home-')
    const parent = Session.create(SessionId('parent'))
    parent.append('hook/config', { hooks: [spec] })
    const child = Session.create(SessionId('child'))
    await seeded(parent, child)
    const last = child.events.at(-1)
    expect(last?.type).toBe('hook/config')
    if (last?.type === 'hook/config') {
      expect(last.data.source).toBe('delegation')
      expect(last.data.hooks).toEqual([spec])
    }
  })

  it('seeds nothing when the parent carries no session hooks, the child already has a set, or the child is unknown', async () => {
    process.env.DSH_HOME = temp('dsh-hooks-home-')
    const bare = Session.create(SessionId('child'))
    await seeded(Session.create(SessionId('parent')), bare)
    expect(bare.events).toHaveLength(0)

    const settled = Session.create(SessionId('child'))
    settled.append('hook/config', { hooks: [spec] })
    const parent = Session.create(SessionId('parent'))
    parent.append('hook/config', { hooks: [spec, spec] })
    await seeded(parent, settled)
    expect(settled.events).toHaveLength(1)

    const unknown = Session.create(SessionId('child'))
    await seeded(parent, undefined)
    expect(unknown.events).toHaveLength(0)
  })

  /** A completed one-turn source whose newest snapshot is `hooks`, restored as the empty window at its boundary under `id`. */
  function windowed(id: SessionId, hooks: SessionHookSpec[], reads: number[]): Session {
    const source = Session.create(SessionId('windowed-source'))
    source.append('hook/config', { hooks: [{ name: 'stale', event: 'stop', command: 'stale' }] })
    source.append('turn/start', { turn: 1 })
    source.append('hook/config', { hooks })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.seq
    const events = [...source.events]
    return Session.fromRestore(id, structuredClone(events.slice(boundary)), { ...source.header, id }, {
      firstSeq: boundary,
      eventAt: (seq) => {
        reads.push(seq)
        return events[seq]
      },
    }, { nodes: [], replaceGeneration: 0 }, undefined, source.boundaryStateAt(boundary))
  }

  it('seeds a fresh child from a windowed parent by reading only its newest stored snapshot', async () => {
    process.env.DSH_HOME = temp('dsh-hooks-home-')
    const reads: number[] = []
    const parent = windowed(SessionId('parent'), [spec], reads)
    const child = Session.create(SessionId('child'))
    await seeded(parent, child)
    expect(reads).toEqual([2])
    const last = child.events.at(-1)
    expect(last?.type).toBe('hook/config')
    if (last?.type === 'hook/config') {
      expect(last.data.source).toBe('delegation')
      expect(last.data.hooks).toEqual([spec])
    }
  })

  it('leaves a windowed child that already carries a stored snapshot untouched without reading it again', async () => {
    process.env.DSH_HOME = temp('dsh-hooks-home-')
    const reads: number[] = []
    const child = windowed(SessionId('child'), [spec], reads)
    expect(child.firstResidentSeq).toBeGreaterThan(0)
    const parent = Session.create(SessionId('parent'))
    parent.append('hook/config', { hooks: [spec] })
    await seeded(parent, child)
    expect(child.eventsFrom(child.firstResidentSeq).some(event => event.type === 'hook/config')).toBe(false)
    // The SubagentStart point reads the child's newest snapshot once to run it; the seed check reads nothing more.
    expect(reads).toEqual([2])
  })
})
