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
import type { SessionTurnBoundary, UserMessage } from '@deepseek-ai/dsh-session'
import { apply, Config, internals } from '../src/index.ts'
import { reportEvent, shellExitCode } from '../src/output.ts'

const originalInternals = { ...internals }
afterEach(() => { Object.assign(internals, originalInternals) })

interface Script {
  before?(session: Session, agent: Agent): void
  afterPrompt(session: Session, message: UserMessage): Promise<void> | void
  /** Supplies the session the runner's Agent runs on, in place of a freshly created one. */
  resume?(ctx: Context, sessionId: SessionId): Session
}

async function policies(ctx: Context): Promise<void> {
  await ctx.plugin(ModelPolicy)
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

/** Mount the real registries around a small scripted Agent factory. */
async function bench(script: Script): Promise<{
  ctx: Context
  run(options?: Partial<Config>): Promise<{ code: number; out: string; err: string; order: string[] }>
}> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(AgentRegistry)
  await policies(ctx)
  await ctx.plugin(AgentDefaultModelConfig, { provider: 'test-provider', model: 'test-model' })
  ctx.agents.setFactory({
    async createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
      const session = script.resume?.(ctx, options.sessionId) ?? ctx.sessions.create(options.sessionId, {
        ...options.meta === undefined ? {} : { meta: options.meta },
      })
      let idle = Promise.resolve()
      const agent = {} as Agent
      const agentCtx = ownerCtx.extend({ agent })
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
      apply(ctx, { task: 'do the thing', ...options })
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
    apply(ctx, { task: 't' })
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
    apply(ctx, { task: 't', json: true })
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
    apply(ctx, { task: 't' })
    await services.dispose()
    release!()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(exited).toBe(false)
    await ctx.fiber.dispose()
  })

  it('fails loud without the launcher-provided exit request', () => {
    const ctx = new Context()
    expect(() => { apply(ctx, { task: 't' }) }).toThrow('must provide ctx.appExit')
  })

  it('validates config: the task is required', () => {
    expect(() => new Config({} as never)).toThrow()
    expect(new Config({ task: 'x' })).toEqual({ task: 'x' })
  })
})
