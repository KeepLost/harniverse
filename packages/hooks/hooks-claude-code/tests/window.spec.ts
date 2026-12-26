/**
 * The Claude Code bridge on a windowed session: the session-held hook layer
 * and the supervision fallback read only the stored events that hold their
 * facts, the open turn is named from memory, and a stored session hook still
 * gates the call.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LocalBashExecutor } from '@deepseek-ai/dsh-bash-local'
import { HOME_ADAPTER_FILENAME, type SessionHookSpec } from '@deepseek-ai/dsh-hook-protocol'
import { CallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import * as HooksClaude from '@deepseek-ai/dsh-hooks-claude-code'

const contexts: Context[] = []
const dirs: string[] = []
const priorHome = process.env.DSH_HOME

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (priorHome === undefined) Reflect.deleteProperty(process.env, 'DSH_HOME')
  else process.env.DSH_HOME = priorHome
})

/** A stand-in for the managed-hook adapter: it runs the inline command with the payload on stdin. */
const STAND_IN_ADAPTER = [
  'import { spawnSync } from "node:child_process"',
  'import { readFileSync } from "node:fs"',
  'const run = spawnSync(process.argv[3], { shell: true, input: readFileSync(0), stdio: ["pipe", "inherit", "inherit"] })',
  'process.exit(run.status ?? 1)',
].join('\n')

const STALE: SessionHookSpec = { name: 'stale', event: 'stop', command: 'exit 0' }
const GATE: SessionHookSpec = { name: 'gate', event: 'pre_tool', command: 'echo "stored gate" >&2; exit 2' }

describe('hooks-claude-code on a windowed session', () => {
  it('runs a stored session hook inside the open turn, reading only the stored snapshot and supervision pin', async () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-hooks-claude-window-home-'))
    dirs.push(home)
    mkdirSync(join(home, 'hooks'), { recursive: true })
    writeFileSync(join(home, 'hooks', HOME_ADAPTER_FILENAME), STAND_IN_ADAPTER)
    process.env.DSH_HOME = home

    const source = Session.create(SessionId('windowed-bridge-source'))
    source.append('turn/start', { turn: 1 })
    source.append('hook/config', { hooks: [STALE] })
    source.append('hook/config', { hooks: [GATE] })
    source.append('supervision/mode', { mode: 'supervised' })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const boundary = source.seq
    const events = [...source.events]
    const reads: number[] = []
    const id = SessionId('windowed-bridge')
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalBashExecutor, { timeoutMs: 10_000 })
    await ctx.plugin(HooksClaude, {})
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
      const agent = { id, session } as Agent
      const decision = await ctx.waterfall(scopeTarget(ctx.tools, agent), 'tools/pre-execute', {
        signal: new AbortController().signal,
        callId: CallId('windowed-call'),
        name: 'noop',
        arguments: {},
        agent,
      } as unknown as ToolExecution, () => Promise.resolve<PreToolDecision>({ kind: 'allow' }))

      expect(decision).toEqual({ kind: 'deny', reason: 'stored gate' })
      const resident = session.eventsFrom(session.firstResidentSeq)
      expect(resident.filter(event => event.type === 'hook/invoked').map(event => event.type === 'hook/invoked' && event.data))
        .toEqual([{ turn: 7, point: 'PreToolUse', dialect: 'claude-code', handlerId: expect.any(String) as unknown }])
      // The stale snapshot at seq 1 is superseded, so only the newest snapshot and the pin are read.
      expect(reads.slice(readsBefore)).toEqual([2, 3])
    } finally {
      detach()
    }
  }, 15_000)
})
