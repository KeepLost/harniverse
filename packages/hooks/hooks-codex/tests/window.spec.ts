/**
 * The Codex bridge on a windowed session: the hook payload names the open turn
 * from the resident window, and nothing before the window is read.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { CallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import * as HooksCodex from '@deepseek-ai/dsh-hooks-codex'

const dirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('hooks-codex on a windowed session', () => {
  it('names the open turn of the resident window in the PreToolUse payload without reading the stored prefix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-hooks-codex-window-'))
    dirs.push(dir)
    const captured = join(dir, 'payload')
    const hook = join(dir, 'capture.sh')
    writeFileSync(hook, `#!/usr/bin/env bash\ncat > "${captured}"\n`)
    chmodSync(hook, 0o755)
    const configPath = join(dir, 'hooks.json')
    writeFileSync(configPath, JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: hook }] }] } }))

    const source = Session.create(SessionId('windowed-codex-source'))
    source.append('turn/start', { turn: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.seq
    const events = [...source.events]
    const reads: number[] = []
    const id = SessionId('windowed-codex')
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
    await ctx.plugin(HooksCodex, { configPath, model: 'test-model' })
    const state = source.boundaryStateAt(boundary)
    if (state === undefined) throw new Error(`no turn boundary at seq ${boundary}`)
    const session = ctx.sessions.prepare(id, {
      seedSource: 'persistence',
      seed: [] as SessionEvent[],
      meta: { ...source.header, id },
      history: { firstSeq: boundary, eventAt: (seq) => { reads.push(seq); return events[seq] } },
      surface: { nodes: [], replaceGeneration: 0 },
      boundary: state,
    })
    const detach = ctx.sessions.enter(session)
    try {
      ctx.sessions.announce(session)
      session.append('turn/start', { turn: 7 })
      const readsBefore = reads.length
      const readsSoFar = session.historicalReadCount
      const agent = { id, session } as Agent
      const decision = await ctx.waterfall(scopeTarget(ctx.tools, agent), 'tools/pre-execute', {
        signal: new AbortController().signal,
        callId: CallId('windowed-call'),
        name: 'echo',
        arguments: { command: 'hi' },
        agent,
      } as unknown as ToolExecution, () => Promise.resolve<PreToolDecision>({ kind: 'allow' }))

      expect(decision).toEqual({ kind: 'allow' })
      expect(JSON.parse(readFileSync(captured, 'utf8'))).toMatchObject({
        hook_event_name: 'PreToolUse',
        turn_id: '7',
        session_id: id,
        tool_name: 'echo',
        tool_input: { command: 'hi' },
      })
      expect(reads.slice(readsBefore)).toEqual([])
      expect(session.historicalReadCount).toBe(readsSoFar)
      const invoked = session.eventsFrom(session.firstResidentSeq).find(event => event.type === 'hook/invoked')
      expect(invoked?.type === 'hook/invoked' && invoked.data).toMatchObject({ turn: 7, point: 'PreToolUse', dialect: 'codex' })
    } finally {
      detach()
    }
  }, 15_000)
})
