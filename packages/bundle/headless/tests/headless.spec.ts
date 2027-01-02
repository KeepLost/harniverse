/** Direct one-shot Agent driving, durable aggregation, flushing, and exit mapping. */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import AgentRegistry, { emitAgentEvent, Inbox } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentHandle, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import AgentDefaultModelConfig from '@deepseek-ai/dsh-agent-default-model'
import ModelPolicy from '@deepseek-ai/dsh-model-policy'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import Approval from '@deepseek-ai/dsh-user-approval'
import { CallId, createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { PLAN_TEMPLATES } from '@deepseek-ai/dsh-agent-tool-presentation/plans'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import type { SessionTurnBoundary, UserMessage } from '@deepseek-ai/dsh-session'
import { apply, Config, inject, internals } from '../src/index.ts'
import { reportEvent, shellExitCode } from '../src/output.ts'
import type { Config as ModelPolicyConfig } from '@deepseek-ai/dsh-model-policy'

const originalInternals = { ...internals }
afterEach(() => { Object.assign(internals, originalInternals) })

interface Script {
  before?(session: Session, agent: Agent): void
  /** Give the agent's context a scope key, as the real factory does; the tool plan is declared per scope. */
  scoped?: boolean
  afterPrompt(session: Session, message: UserMessage): Promise<void> | void
  /** Supplies the session the runner's Agent runs on, in place of a freshly created one. */
  resume?(ctx: Context, sessionId: SessionId): Session
}

async function policies(ctx: Context, modelPolicy: ModelPolicyConfig = {}): Promise<void> {
  await ctx.plugin(ModelPolicy, modelPolicy)
  await ctx.plugin(SandboxPolicy, { mode: 'danger-full-access' })
  await ctx.plugin(Approval)
}

function appendTurn(
  session: Session,
  turn: number,
  message: UserMessage,
  text: string | undefined,
  completed: boolean,
): void {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  session.append('user/message', message, { surfaceOp: 'append' })
  if (text !== undefined) {
    session.append('assistant/message', {
      turn,
      step: 1,
      message: createAssistantMessage({
        content: [{ type: 'text', text }],
        source: { provider: 'test-provider', model: 'test-model' },
      }),
    }, { surfaceOp: 'append' })
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', {
    turn,
    reason: completed
      ? { kind: 'completed' }
      : { kind: 'aborted', reason: { kind: 'user' } },
  })
}

/** Bench-wide Model Policy: a fresh session may use the default model, `a/m2`, `a/effort` at an effort, and `b/m1` through `via-b`. */
const MODEL_POLICY: ModelPolicyConfig = {
  defaultProfile: 'work',
  profiles: {
    work: {
      models: [
        { provider: 'test-provider', model: 'test-model' },
        { provider: 'a', model: 'm2' },
        { provider: 'a', model: 'effort', reasoningEffort: 'high' },
      ],
      routes: ['via-b'],
      defaultTarget: { kind: 'model', selection: { provider: 'test-provider', model: 'test-model' } },
    },
  },
  routes: { 'via-b': { targets: [{ provider: 'b', model: 'm1' }] } },
}

/**
 * Mount the real registries around a small scripted Agent factory.
 * @param script - what the fake Agent does.
 * @param setup - the Model Policy to mount and extra services the list operations read.
 */
async function bench(
  script: Script,
  setup: { modelPolicy?: ModelPolicyConfig; mount?: (ctx: Context) => Promise<void> } = {},
): Promise<{
  ctx: Context
  run(options?: Partial<Config>): Promise<{ code: number; out: string; err: string; order: string[] }>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await policies(ctx, setup.modelPolicy ?? MODEL_POLICY)
  await ctx.plugin(AgentDefaultModelConfig, { provider: 'test-provider', model: 'test-model' })
  await setup.mount?.(ctx)
  ctx.agents.setFactory({
    async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
      const session = script.resume?.(ctx, options.sessionId) ?? ctx.sessions.create(options.sessionId, {
        ...options.meta === undefined ? {} : { meta: options.meta },
      })
      let idle = Promise.resolve()
      const agent = {} as Agent
      const agentCtx = (script.scoped === true ? createScope(ownerCtx, agent).ctx : ownerCtx).extend({ agent })
      Object.assign(agent, {
        id: session.id,
        options: options.agentOptions ?? {},
        session,
        inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
        status: 'idle',
        ctx: agentCtx,
        cancel: () => {},
        runMaintenance: () => Promise.reject(new Error('not used')),
        send: () => {},
        followup: (message: UserMessage) => {
          agent.inbox.append('next-turn', message)
          idle = Promise.resolve().then(() => script.afterPrompt(session, message))
        },
        steer: () => {},
        inject: () => {},
        whenIdle: () => idle,
      } satisfies Partial<Agent>)
      await options.setup?.(agentCtx)
      script.before?.(session, agent)
      ctx.agents.register(agent)
      return { agent, dispose: () => Promise.resolve() }
    },
    async resume(owner, options) {
      return this.createAgent(owner, { ...options, sessionId: options.resumeSessionId, meta: { cwd: process.cwd() } })
    },
  })
  return {
    ctx,
    run: async (options) => {
      let out = ''
      let err = ''
      const order: string[] = []
      ctx.on('session/flush', () => { order.push('flush') })
      internals.stdout = { write: (chunk: string) => { out += chunk; return true } }
      internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
      const exited = new Promise<number>((resolve) => {
        ctx.provide('appExit', (code: number) => { order.push('exit'); resolve(code) })
      })
      // The product runner runs under a fiber that declares its dependencies; an agent's
      // context then inherits them, which is what lets the plan be declared in its scope.
      const runner = script.scoped === true ? ctx.plugin({ name: 'bench-runner', inject, apply: () => {} }).ctx : ctx
      apply(runner, new Config({ operation: 'run', task: 'do the thing', ...options }))
      return { code: await exited, out, err, order }
    },
  }
}

describe('headless runner', () => {
  it('selects only foreground command exit codes from execution-local data', () => {
    expect(shellExitCode('bash', { kind: 'foreground', exitCode: 1, stdout: 'private' })).toBe(1)
    expect(shellExitCode('pwsh', { kind: 'foreground', exitCode: 0 })).toBe(0)
    expect(shellExitCode('read', { kind: 'foreground', exitCode: 0 })).toBeUndefined()
    expect(shellExitCode('bash', { kind: 'background' })).toBeUndefined()
    expect(shellExitCode('bash', undefined)).toBeUndefined()
    expect(shellExitCode('pwsh', { kind: 'foreground', exitCode: null })).toBeNull()
    expect(shellExitCode('bash', { kind: 'foreground', exitCode: '0' })).toBeUndefined()
  })

  it('exposes a successful tool status without the body or metadata', () => {
    const callId = CallId('success')
    const session = Session.create(SessionId('foreground'))
    const event = session.append('tool/result', { turn: 1, step: 1, meta: { value: 'sensitive' },
      message: createToolResultMessage({ callId, isError: false, content: [{ type: 'text', text: 'secret' }] }) }, { surfaceOp: 'append' })
    const rows: unknown[] = []
    reportEvent(event, (row) => { rows.push(row) }, new Map([[callId, 1]]))
    expect(rows).toEqual([{ type: 'tool_result', id: callId, status: 'completed', exitCode: 1 }])
  })

  it('refuses a broken resume factory that did not bind the requested agent', async () => {
    const test = await bench({ afterPrompt: () => {} })
    test.ctx.agents.resume = async (options) => {
      await options.setup?.(test.ctx)
      throw new Error('unexpected publication')
    }
    expect((await test.run({ sessionId: 'session-broken' })).err).toContain('requires an agent scope')
    await test.ctx.fiber.dispose()
  })

  it('settles an owned worker and reports only root labels, counts and outcomes', async () => {
    const test = await bench({ afterPrompt(session, message) {
      const parent = test.ctx.agents.get(session.id)!
      const other = test.ctx.sessions.create(SessionId('other'))
      const child: Agent = { ...parent, id: other.id, session: other, status: 'running', whenIdle: async () => {
        Object.assign(child, { status: 'idle' })
        appendTurn(session, 2, message, 'settled', true)
      } }
      test.ctx.agents.enter(child, parent)
      emitAgentEvent(test.ctx, child, 'agent/error', { turn: 1, step: 1, error: 'not the root' })
      appendTurn(other, 1, message, 'private', true)
      session.append('turn/start', { turn: 1 })
      session.append('step/start', { turn: 1, step: 1 })
      session.append('user/message', message, { surfaceOp: 'append' })
      const callId = CallId('test-call')
      session.append('assistant/message', {
        turn: 1, step: 1, usage: { inputTokens: 4, outputTokens: 2 },
        message: createAssistantMessage({
          source: { provider: 'test', model: 'test' },
          content: [{ type: 'tool-call', id: callId, name: 'read', arguments: 'private' }],
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: 'private' })
      const value = { kind: 'foreground', exitCode: 7, stdout: 'private' }
      for (const exec of [{ agent: child }, { agent: parent, parent: Symbol() }, { agent: parent, name: 'read' }, { agent: parent }]) {
        test.ctx.emit('tools/result', { name: 'bash', callId, ...exec } as ToolExecution, { isError: false, value, content: [] })
      }
      session.append('tool/result', { turn: 1, step: 1, error: { name: 'private', code: 'DENIED' },
        message: createToolResultMessage({ callId, isError: true, content: [{ type: 'text', text: 'private' }] }) }, { surfaceOp: 'append' })
      session.append('step/end', { turn: 1, step: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    } })
    const result = await test.run({ json: true })
    expect(result.code, result.err).toBe(0)
    expect(result.out).not.toContain('private')
    expect(result.out).toContain('"inputTokens":4')
    expect(result.out).toContain('"name":"read"')
    expect(result.out).toContain('"code":"DENIED"')
    expect(JSON.parse(result.out.trim().split('\n').at(-1)!)).toMatchObject({ type: 'final', text: 'settled' })
    await test.ctx.fiber.dispose()
  })

  it('fails when the driver reports an error after its last committed terminal', async () => {
    const test = await bench({ afterPrompt(session, message) {
      appendTurn(session, 1, message, 'first', true)
      emitAgentEvent(test.ctx, test.ctx.agents.get(session.id)!, 'agent/error', { turn: 2, step: 1, error: 'failed' })
    } })
    const result = await test.run({ json: true })
    expect(result.code).toBe(1)
    expect(result.out).not.toContain('"final"')
    expect(result.err).toContain('without a terminal event')
    await test.ctx.fiber.dispose()
  })

  it('continues only an idle compatible root and limits all calls without changing its saved policy', async () => {
    const test = await bench({ afterPrompt(session, message) {
      expect(test.ctx.sandboxPolicy.resolve({ session }).mode).toBe('workspace-write')
      expect(test.ctx.approval.effectivePolicy(session)).toBe('never')
      appendTurn(session, 1, message, 'next', true)
    } })
    const result = await test.run({ sessionId: 'session-known', json: true })
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('"resumed":true')
    expect(result.out).toContain('"sessionId":"session-known"')
    await test.ctx.fiber.dispose()
  })

  it('reports incompatible roots without a task, raw diagnostic or final event', async () => {
    const test = await bench({
      resume: (ctx, id) => ctx.sessions.create(id, { meta: { origin: 'peer' } }),
      afterPrompt: () => { throw new Error('unexpected prompt') },
    })
    const result = await test.run({ sessionId: 'session-peer', json: true })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.out)).toMatchObject({ type: 'error', code: 'INVALID_TASK' })
    expect(result.err).toContain('compatible ordinary agent')
    await test.ctx.fiber.dispose()
  })

  it('does not wake pending messages supplied at activation', async () => {
    const test = await bench({
      before(_session, agent) {
        agent.inbox.append('next-turn', createUserMessage({ content: [{ type: 'text', text: 'parked' }], source: { kind: 'user' } }))
      },
      afterPrompt: () => { throw new Error('unexpected prompt') },
    })
    expect((await test.run({ sessionId: 'session-pending' })).err).toContain('empty inbox')
    await test.ctx.fiber.dispose()
  })

  it('refuses an already attached identity', async () => {
    const test = await bench({ afterPrompt: () => {} })
    test.ctx.sessions.create(SessionId('session-known'))
    expect((await test.run({ sessionId: 'session-known' })).err).toContain('already active')
    await test.ctx.fiber.dispose()
  })

  it('checks the effective directory as well as the immutable original cwd', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } })
    test.ctx.provide('workingDirectory', { get: () => '/elsewhere' } as never)
    expect((await test.run({ sessionId: 'session-changed' })).err).toContain('original directory')
    await test.ctx.fiber.dispose()
  })

  it('rejects a model outside the permitted selection before prompting', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } })
    test.ctx.modelPolicy.allowsConcrete = () => false
    expect((await test.run()).err).toContain('model is not permitted')
    await test.ctx.fiber.dispose()
  })

  it('streams only this interval, and a later open turn invalidates earlier success', async () => {
    const test = await bench({
      afterPrompt(session, message) {
        appendTurn(session, 1, message, 'first answer', true)
        session.append('turn/start', { turn: 2 })
      },
    })
    const result = await test.run({ json: true })
    expect(result.code).toBe(1)
    const events = result.out.trim().split('\n').map(line => JSON.parse(line) as unknown)
    expect(events[0]).toMatchObject({ type: 'session', resumed: false })
    expect(events.at(-1)).toMatchObject({ type: 'final', reason: null })
    expect(events).toContainEqual(expect.objectContaining({ type: 'text', text: 'first answer' }))
    await test.ctx.fiber.dispose()
  })

  it('keeps progress off stdout', async () => {
    const test = await bench({ afterPrompt(session, message) { appendTurn(session, 1, message, 'answer', true) } })
    const result = await test.run({ progress: true })
    expect(result.out).toBe('answer\n')
    expect(result.err).toContain('step_start')
    expect(result.err).not.toContain('answer')
    await test.ctx.fiber.dispose()
  })

  it('aggregates the final text across the complete idle-to-idle interval and flushes before exit', async () => {
    const test = await bench({
      before(session) {
        const setupMessage = {
          role: 'user', content: [{ type: 'text', text: 'setup' }], source: { kind: 'user' }, id: 'setup',
        } as UserMessage
        appendTurn(session, 0, setupMessage, 'pre-task noise', true)
      },
      async afterPrompt(session, message) {
        await Promise.resolve()
        appendTurn(session, 1, message, '', true)
        appendTurn(session, 2, message, 'final answer', true)
      },
    })
    const result = await test.run()
    expect(result).toEqual({
      code: 0,
      out: 'final answer\n',
      err: '',
      order: ['flush', 'exit'],
    })
    await test.ctx.fiber.dispose()
  })

  it('records the CLI channel on the prompt it sends', async () => {
    let sent: UserMessage | undefined
    const test = await bench({
      afterPrompt(session, message) {
        sent = message
        appendTurn(session, 1, message, 'cli answer', true)
      },
    })
    expect(await test.run()).toMatchObject({ code: 0, out: 'cli answer\n', err: '' })
    expect(sent?.source).toEqual({ kind: 'user', origin: { channel: 'cli' } })
    await test.ctx.fiber.dispose()
  })

  it('summarizes the owned interval of a session that resumed through a window without reading its stored prefix', async () => {
    const source = Session.create(SessionId('headless-source'))
    appendTurn(source, 0, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'setup' }] }), 'earlier answer', true)
    const boundary = source.turnBoundaryState() as SessionTurnBoundary
    let armed = false
    const test = await bench({
      resume: (ctx, sessionId) => {
        const session = ctx.sessions.prepare(sessionId, {
          seed: [],
          meta: { ...structuredClone(source.header), id: sessionId },
          seedSource: 'persistence',
          history: {
            firstSeq: boundary.baseSeq,
            eventAt: seq => source.eventAt(seq),
            // The agent's inbox replays the stored prefix while it is built; nothing after the prompt may read it.
            readRange: (from, to, visit) => {
              if (armed) throw new Error('the stored prefix was read')
              for (let seq = from; seq < to; seq += 1) visit(source.eventAt(seq)!)
            },
          },
          surface: boundary.surface,
          boundary,
        })
        ctx.sessions.enter(session)
        return session
      },
      afterPrompt(session, message) {
        armed = true
        appendTurn(session, 1, message, 'windowed answer', true)
      },
    })

    expect(await test.run()).toEqual({ code: 0, out: 'windowed answer\n', err: '', order: ['flush', 'exit'] })
    expect(armed).toBe(true)
    await test.ctx.fiber.dispose()
  })

  it('waits for asynchronously appended events instead of racing Agent idleness', async () => {
    const test = await bench({
      afterPrompt: async (session, message) => {
        await new Promise(resolve => setTimeout(resolve, 5))
        appendTurn(session, 1, message, 'race-free answer', true)
      },
    })
    expect(await test.run()).toMatchObject({ code: 0, out: 'race-free answer\n', err: '' })
    await test.ctx.fiber.dispose()
  })

  it('exits 1 when the final turn does not complete', async () => {
    const test = await bench({
      afterPrompt(session, message) { appendTurn(session, 1, message, undefined, false) },
    })
    expect(await test.run()).toMatchObject({ code: 1, out: '\n', err: '' })
    await test.ctx.fiber.dispose()
  })

  it('prints the durable model failure when the final turn ends in error', async () => {
    const test = await bench({
      afterPrompt(session, message) {
        session.append('turn/start', { turn: 1 })
        session.append('step/start', { turn: 1, step: 1 })
        session.append('user/message', message, { surfaceOp: 'append' })
        session.append('step/end', { turn: 1, step: 1 })
        session.append('turn/end', {
          turn: 1,
          reason: { kind: 'error', error: { code: 'SERVER', message: 'provider unavailable' } },
        })
      },
    })
    expect(await test.run()).toMatchObject({
      code: 1,
      out: '\n',
      err: 'dsh: SERVER: provider unavailable\n',
    })
    await test.ctx.fiber.dispose()
  })

  it('exits 1 when the owned interval contains no turn', async () => {
    const test = await bench({ afterPrompt: () => {} })
    expect(await test.run()).toMatchObject({ code: 1, out: '\n', err: '' })
    await test.ctx.fiber.dispose()
  })

  it('reports a direct Agent creation failure', async () => {
    const ctx = new Context()
    await policies(ctx)
    let err = ''
    internals.stdout = { write: () => true }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const exited = new Promise<number>((resolve) => {
      ctx.provide('appExit', resolve)
    })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    ctx.provide('sessions', { flush: () => Promise.resolve(true) } as never)
    ctx.provide('agents', { create: () => Promise.reject(new Error('factory exploded')) } as never)
    apply(ctx, new Config({ operation: 'run', task: 't' }))
    expect(await exited).toBe(1)
    expect(err).toBe('dsh: factory exploded\n')
    await ctx.fiber.dispose()
  })

  it('stringifies a non-Error Agent creation failure', async () => {
    const ctx = new Context()
    await policies(ctx)
    let err = ''
    internals.stdout = { write: () => true }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const exited = new Promise<number>((resolve) => {
      ctx.provide('appExit', resolve)
    })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    ctx.provide('sessions', { flush: () => Promise.resolve(true) } as never)
    const rejected = {
      then(_resolve: (value: never) => void, reject: (reason: unknown) => void): void {
        reject('factory exploded')
      },
    }
    ctx.provide('agents', { create: () => rejected } as never)
    apply(ctx, new Config({ operation: 'run', task: 't', json: true }))
    expect(await exited).toBe(1)
    expect(err).toBe('dsh: factory exploded\n')
    await ctx.fiber.dispose()
  })

  it('abandons a run when the tree is disposed during Loader settlement', async () => {
    const ctx = new Context()
    let exited = false
    internals.stdout = { write: () => true }
    internals.stderr = { write: () => true }
    ctx.provide('appExit', () => { exited = true })
    const services = ctx.plugin((child: Context) => {
      child.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
      child.provide('sessions', {} as never)
      child.provide('agents', {} as never)
    })
    await services
    let release: () => void
    const settlement = new Promise<void>((resolve) => { release = resolve })
    ctx.provide('loader', { await: () => settlement } as never)
    apply(ctx, new Config({ operation: 'run', task: 't' }))
    await services.dispose()
    release!()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(exited).toBe(false)
    await ctx.fiber.dispose()
  })

  it('fails loud without the launcher-provided exit request', () => {
    const ctx = new Context()
    expect(() => { apply(ctx, new Config({ operation: 'run', task: 't' })) }).toThrow('must provide ctx.appExit')
  })

  it('validates config: a control outside its domain is refused', () => {
    expect(new Config({} as Partial<Config> as never)).toEqual({ operation: 'run' })
    expect(new Config({ operation: 'run', task: 'x' })).toEqual({ operation: 'run', task: 'x' })
    expect(new Config({ operation: 'sessions' })).toEqual({ operation: 'sessions' })
    expect(new Config({ operation: 'run', task: 'x', model: 'a/b', permission: 'read-only', timeoutMs: 5 }))
      .toEqual({ operation: 'run', task: 'x', model: 'a/b', permission: 'read-only', timeoutMs: 5 })
    for (const invalid of [{ timeoutMs: 0 }, { timeoutMs: 1.5 }, { timeoutMs: 2_147_483_648 }, { permission: 'operator' }, { operation: 'usage' }]) {
      expect(() => new Config({ operation: 'run', task: 'x', ...invalid } as never)).toThrow()
    }
  })

  it('reports a run whose composition supplied no task as the familiar usage error', async () => {
    const ctx = new Context()
    await policies(ctx)
    let err = ''
    internals.stdout = { write: () => true }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const exited = new Promise<number>((resolve) => {
      ctx.provide('appExit', resolve)
    })
    ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm' }) } as never)
    ctx.provide('sessions', {} as never)
    ctx.provide('agents', {} as never)
    apply(ctx, { operation: 'run' })
    expect(await exited).toBe(1)
    expect(err).toContain('a task is required')
    await ctx.fiber.dispose()
  })
})

/** A runtime that never runs anything: these runs only record a plan. */
class StubRuntime extends PtcRuntime {
  override resolve(request: PtcRunRequest) {
    return { ...request, cwd: '/fake', timeoutMs: null }
  }
  readonly language = 'typescript'
  readonly isolation = 'stub'
  override get supportsRestricted(): boolean { return true }
  run(_request: PtcRunRequest): Promise<PtcRunResult> {
    return Promise.resolve({ output: [] })
  }
}

describe('headless tool plan', () => {
  // The product composition's tools and runtime: a plan that enables tools needs the restricted unit.
  const mountTools = async (ctx: Context): Promise<void> => {
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(StubRuntime)
  }

  it('--tool-plan copies a shipped template into the new session, records it, and reports the effective plan', async () => {
    let planned: Agent | undefined
    const test = await bench({
      scoped: true,
      before: (_session, agent) => { planned = agent },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'planned', true) },
    }, { mount: mountTools })
    const result = await test.run({ json: true, toolPlan: 'development' })
    expect(result.code, result.err).toBe(0)
    const rows = result.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(rows[0]).toMatchObject({ type: 'session', resumed: false })
    const reported = rows[1] as { type: string; sessionId: string; template: string; revision: number; members: unknown[] }
    expect(reported).toMatchObject({ type: 'toolPlan', sessionId: rows[0]?.['sessionId'], template: 'development', revision: 1 })
    expect(reported.members.length).toBeGreaterThan(0)
    expect(planned?.session.events.some(event => event.type === 'tools/plan')).toBe(true)
    expect(test.ctx.tools.selection(planned!)).toMatchObject({ revision: 1, template: 'development' })
    expect((test.ctx.tools.selection(planned!)?.members.length) ?? 0).toBe(reported.members.length)
    expect(test.ctx.tools.plans(planned)).toEqual(PLAN_TEMPLATES)
    await test.ctx.fiber.dispose()
  })

  it('--tool-plan reports the template members, each unavailable until the composition registers it', async () => {
    const test = await bench({
      scoped: true,
      afterPrompt(session, message) { appendTurn(session, 1, message, 'planned', true) },
    }, { mount: mountTools })
    const result = await test.run({ json: true, progress: true, toolPlan: 'development' })
    expect(result.code, result.err).toBe(0)
    const row = result.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)[1]
    expect(row).toMatchObject({ type: 'toolPlan', template: 'development' })
    const members = row?.['members'] as { id: string; mode: string; available: boolean }[]
    expect(members.length).toBeGreaterThan(0)
    expect(members.every(member => ! member.available)).toBe(true)
    expect(result.err).toContain('plan development)')
    expect(result.err).toContain(`of ${members.length} tools enabled`)
    await test.ctx.fiber.dispose()
  })

  it('restores the recorded plan of a resumed session without a flag, even one copied from a template no longer shipped', async () => {
    let resumed: Agent | undefined
    const test = await bench({
      scoped: true,
      resume: (ctx, id) => {
        const session = ctx.sessions.create(id, { meta: { cwd: process.cwd() } })
        session.append('tools/plan', { revision: 4, template: 'chat', changeId: 'c', members: [] })
        return session
      },
      before: (_session, agent) => { resumed = agent },
      afterPrompt(session, message) { appendTurn(session, 5, message, 'resumed', true) },
    }, { mount: mountTools })
    const result = await test.run({ sessionId: 'session-known', json: true })
    expect(result.code, result.err).toBe(0)
    expect(test.ctx.tools.plans(resumed)).toEqual(PLAN_TEMPLATES)
    expect(result.out).toContain('"template":"chat","revision":4')
    await test.ctx.fiber.dispose()
  })

  it('refuses --tool-plan on a resumed session before touching it', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } }, { mount: mountTools })
    const result = await test.run({ sessionId: 'session-known', toolPlan: 'development', json: true })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.out)).toEqual({
      type: 'error', code: 'INVALID_TOOL_PLAN', message: '--tool-plan starts a new session on a plan; a resumed session keeps the plan it records',
    })
    expect(result.err).toContain('--tool-plan starts a new session on a plan')
    await test.ctx.fiber.dispose()
  })

  it('reports a composition that offers no tool registry instead of starting a planless run', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } })
    const result = await test.run({ toolPlan: 'development' })
    expect(result.code).toBe(1)
    expect(result.err).toContain('--tool-plan needs a composition that mounts the tool registry')
    await test.ctx.fiber.dispose()
  })
})

describe('headless per-run controls', () => {
  it('--model picks provider/model for this run, in agentOptions and the session row, leaving the default alone', async () => {
    const test = await bench({
      before(_session, agent) { expect(agent.options).toEqual({ provider: 'a', model: 'm2' }) },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'chosen', true) },
    }, { mount: async (ctx) => { ctx.provide('llm', { listProviders: () => [{ id: 'a', name: 'A' }] } as never) } })
    const result = await test.run({ model: 'a/m2', json: true })
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out.split('\n')[0] ?? '')).toMatchObject({
      type: 'session', provider: 'a', model: 'm2', resumed: false,
    })
    expect(test.ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test-provider', model: 'test-model' })
    await test.ctx.fiber.dispose()
  })

  it('--model with a bare id keeps the default provider, and on resume it outranks the recorded model', async () => {
    const test = await bench({
      resume: (ctx, sessionId) => {
        const session = ctx.sessions.create(sessionId, { meta: { cwd: process.cwd() } })
        session.append('request/header', { header: { config: { provider: 'a', model: 'recorded' } }, reason: 'initial' })
        return session
      },
      before(_session, agent) { expect(agent.options).toEqual({ provider: 'test-provider', model: 'test-model' }) },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'chosen', true) },
    })
    const result = await test.run({ model: 'test-model', sessionId: 'session-recorded', json: true })
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out.split('\n')[0] ?? '')).toMatchObject({
      type: 'session', provider: 'test-provider', model: 'test-model', resumed: true,
    })
    await test.ctx.fiber.dispose()
  })

  it.each(['a/effort', 'a/m1', 'a/', '/model'])('refuses --model %s through the session profile gate before prompting', async (model) => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } })
    const result = await test.run({ model, json: true })
    expect(result.code).toBe(1)
    expect(JSON.parse(result.out)).toEqual({ type: 'error', code: 'INVALID_TASK', message: 'model is not permitted by the session profile' })
    expect(result.err).toContain('model is not permitted')
    await test.ctx.fiber.dispose()
  })

  it('--permission read-only narrows every resolution of this run and records no mode switch', async () => {
    const test = await bench({
      before(session) { expect(test.ctx.sandboxPolicy.resolve({ session }).mode).toBe('workspace-write') },
      afterPrompt(session, message) {
        expect(test.ctx.sandboxPolicy.resolve({ session }).mode).toBe('read-only')
        appendTurn(session, 1, message, 'read only', true)
        expect(session.events.some(event => event.type === 'sandbox/mode')).toBe(false)
      },
    })
    const result = await test.run({ permission: 'read-only', json: true })
    expect(result.code, result.err).toBe(0)
    expect(result.out).toContain('"mode":"read-only"')
    expect(test.ctx.sandboxPolicy.resolve({}).mode).toBe('read-only')
    await test.ctx.fiber.dispose()
  })

  it.each([
    { permission: 'read-only', admitted: true },
    { permission: 'workspace-write', admitted: false },
  ] as const)('--permission $permission over a read-only session is admitted: $admitted', async ({ permission, admitted }) => {
    const test = await bench({
      resume: (ctx, sessionId) => {
        const session = ctx.sessions.create(sessionId, { meta: { cwd: process.cwd() } })
        session.append('sandbox/mode', { mode: 'read-only' })
        return session
      },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'still read only', true) },
    })
    const result = await test.run({ permission, sessionId: 'session-readonly', json: true })
    expect(result.code).toBe(admitted ? 0 : 1)
    if (admitted) {
      expect(result.out).toContain('"mode":"read-only"')
    } else {
      expect(JSON.parse(result.out)).toMatchObject({ type: 'error', code: 'INVALID_PERMISSION' })
      expect(result.err).toBe('dsh: --permission workspace-write is wider than the effective read-only\n')
    }
    await test.ctx.fiber.dispose()
  })

  it('refuses --permission danger-full-access on a fresh session before prompting', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } })
    const result = await test.run({ permission: 'danger-full-access' })
    expect(result).toEqual({
      code: 1, out: '', err: 'dsh: --permission danger-full-access is wider than the effective workspace-write\n', order: ['exit'],
    })
    await test.ctx.fiber.dispose()
  })

  it('--timeout cancels a hanging run, reports RUN_TIMEOUT before the final row and exits 1', async () => {
    const cancels: unknown[] = []
    const test = await bench({
      afterPrompt(session, message) {
        return new Promise<void>((resolve) => {
          Object.assign(test.ctx.agents.get(session.id)!, {
            cancel: (cause: unknown) => {
              cancels.push(cause)
              appendTurn(session, 1, message, 'partial', false)
              resolve()
            },
          })
        })
      },
    })
    const result = await test.run({ timeoutMs: 5, json: true })
    expect(cancels).toEqual([{ kind: 'hook', reason: 'RUN_TIMEOUT' }])
    expect(result.code).toBe(1)
    const rows = result.out.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(rows.map(row => row.type)).toEqual(['session', 'status', 'status', 'text', 'status', 'status', 'error', 'final'])
    expect(rows.at(-2)).toEqual({ type: 'error', code: 'RUN_TIMEOUT', message: 'the run exceeded --timeout (5 ms)' })
    expect(rows.at(-1)).toMatchObject({ type: 'final', reason: { kind: 'aborted' }, text: 'partial' })
    expect(result.err).toContain('dsh: the run exceeded --timeout (5 ms)')
    expect(result.order).toEqual(['flush', 'exit'])
    await test.ctx.fiber.dispose()
  })

  it('--model keeps a slashed model id whole when its prefix is not a registered provider', async () => {
    const base = MODEL_POLICY.profiles?.work
    if (base === undefined) throw new Error('fixture: the bench profile is missing')
    const policy: ModelPolicyConfig = {
      ...MODEL_POLICY,
      profiles: { work: { ...base, models: [...base.models, { provider: 'test-provider', model: 'vendor/m2' }] } },
    }
    const test = await bench({
      before(_session, agent) { expect(agent.options).toEqual({ provider: 'test-provider', model: 'vendor/m2' }) },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'chosen', true) },
    }, { modelPolicy: policy, mount: async (ctx) => { ctx.provide('llm', { listProviders: () => [{ id: 'a', name: 'A' }] } as never) } })
    const result = await test.run({ model: 'vendor/m2', json: true })
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out.split('\n')[0] ?? '')).toMatchObject({ type: 'session', provider: 'test-provider', model: 'vendor/m2' })
    await test.ctx.fiber.dispose()
  })

  it('--timeout leaves a completed run alone', async () => {
    const test = await bench({
      before(_session, agent) { Object.assign(agent, { cancel: () => { throw new Error('unexpected cancel') } }) },
      afterPrompt(session, message) { appendTurn(session, 1, message, 'in time', true) },
    })
    expect(await test.run({ timeoutMs: 60_000 })).toEqual({ code: 0, out: 'in time\n', err: '', order: ['flush', 'exit'] })
    await test.ctx.fiber.dispose()
  })
})

/** Services the list operations read: a broken provider, two healthy ones, and a session corpus. */
function listServices(ctx: Context): void {
  ctx.provide('llm', {
    listProviders: () => [{ id: 'b', name: 'B' }, { id: 'broken', name: 'Broken' }, { id: 'a', name: 'A' }],
    listModels: async (provider: string) => {
      if (provider === 'broken') throw new Error('provider down')
      return provider === 'a'
        ? [{ provider, id: 'm2', name: 'A M2' }, { provider, id: 'effort', name: 'A Effort' }, { provider, id: 'm1', name: 'A M1' }]
        : [{ provider, id: 'm1', name: 'B M1' }]
    },
  } as never)
  const headers = [
    { id: SessionId('session-new'), createdAt: 20, cwd: '/work', parentSession: SessionId('session-old') },
    { id: SessionId('session-titled'), createdAt: 20, cwd: '/work' },
    { id: SessionId('session-plain'), createdAt: 10 },
    { id: SessionId('session-broken'), createdAt: 5, cwd: '/gone' },
  ]
  ctx.provide('sessionQuery', {
    listSessions: async () => headers.map(header => ({ header, live: false, persisted: true })),
    readTitleSnapshots: async (ids: readonly SessionId[]) => ids.map(sessionId => sessionId === 'session-broken'
      ? { sessionId, status: 'rejected', reason: new Error('unreadable log') }
      : {
        sessionId,
        status: 'fulfilled',
        value: { session: {}, ...(sessionId === 'session-titled' ? { title: { title: 'Titled' } } : {}) },
      }),
  } as never)
}

const dormant = {
  async mount(ctx: Context): Promise<void> {
    listServices(ctx)
    ctx.sandboxPolicy.limitWrites = () => { throw new Error('the runner must stay dormant') }
  },
}

describe('headless list operations', () => {
  it('sessions prints the top-level sessions newest first with nullable titles, as one JSON document', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } }, dormant)
    const result = await test.run({ operation: 'sessions' })
    expect(result).toEqual({
      code: 0,
      out: `${JSON.stringify([
        { id: 'session-titled', createdAt: 20, cwd: '/work', title: 'Titled' },
        { id: 'session-plain', createdAt: 10, cwd: null, title: null },
        { id: 'session-broken', createdAt: 5, cwd: '/gone', title: null },
      ], null, 2)}\n`,
      err: '',
      order: ['exit'],
    })
    expect(test.ctx.sessions.list()).toEqual([])
    await test.ctx.fiber.dispose()
  })

  it('models prints what --model under the default profile admits, sorted by provider then id, skipping a provider that fails', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } }, dormant)
    const result = await test.run({ operation: 'models' })
    expect(result).toEqual({
      code: 0,
      out: `${JSON.stringify([
        { provider: 'a', id: 'm2', name: 'A M2' },
        { provider: 'b', id: 'm1', name: 'B M1' },
      ], null, 2)}\n`,
      err: '',
      order: ['exit'],
    })
    await test.ctx.fiber.dispose()
  })

  it('models lists every advertised model when the default profile is unrestricted', async () => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } }, {
      modelPolicy: { defaultProfile: 'unrestricted' },
      mount: async (ctx) => { listServices(ctx) },
    })
    const result = await test.run({ operation: 'models' })
    expect(result.code, result.err).toBe(0)
    expect(JSON.parse(result.out)).toEqual([
      { provider: 'a', id: 'effort', name: 'A Effort' },
      { provider: 'a', id: 'm1', name: 'A M1' },
      { provider: 'a', id: 'm2', name: 'A M2' },
      { provider: 'b', id: 'm1', name: 'B M1' },
    ])
    await test.ctx.fiber.dispose()
  })

  it.each([
    { operation: 'sessions', service: 'sessionQuery' },
    { operation: 'models', service: 'llm' },
  ] as const)('$operation fails loud when the composition provides no $service service', async ({ operation, service }) => {
    const test = await bench({ afterPrompt: () => { throw new Error('unexpected prompt') } })
    const result = await test.run({ operation })
    expect(result).toEqual({ code: 1, out: '', err: `dsh: headless-runner: listing ${operation} requires the ${service} service\n`, order: ['exit'] })
    await test.ctx.fiber.dispose()
  })
})
