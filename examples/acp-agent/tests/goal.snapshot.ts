import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  normalizeSessionLog,
  normalizeStdout,
  runScenario,
  scrubRequestHeaders,
  type AgentUnderTest,
  type InputScript,
  type NormalizeContext,
} from '@deepseek-ai/dsh-acp-snapshot'
import { foldGoal } from '@deepseek-ai/dsh-goal'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it } from 'vitest'

// This lifecycle proof has goal-specific timestamp normalization and semantic
// assertions, so it owns a separate snapshot root from the generic suite.
const scenarioDir = join(dirname(fileURLToPath(import.meta.url)), 'goal-snapshots/goal-round-driver')
const wrapupDir = join(dirname(fileURLToPath(import.meta.url)), 'goal-snapshots/goal-wrapup')
const pauseDir = join(dirname(fileURLToPath(import.meta.url)), 'goal-snapshots/goal-pause')
const refreshing = process.env.DSH_SNAPSHOT === 'refresh'
const nodeOptions = [process.env.NODE_OPTIONS, '--disable-warning=ExperimentalWarning'].filter(Boolean).join(' ')

const agent: AgentUnderTest = {
  binScript: fileURLToPath(new URL('../../../packages/examples/acp-demo/src/bin.ts', import.meta.url)),
  configPath: fileURLToPath(new URL('../cordis.yml', import.meta.url)),
  tsconfigPath: fileURLToPath(new URL('../../../tsconfig.json', import.meta.url)),
}

interface JsonObject {
  [key: string]: unknown
}

/** Parse non-empty records from one JSONL artifact. */
function parseJsonl(content: string): JsonObject[] {
  return content.split('\n').filter(line => line.trim().length > 0)
    .map(line => JSON.parse(line) as JsonObject)
}

/** Zero durable goal timestamps inside metadata records and rendered XML JSON. */
function normalizeGoalTimestamps(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/("(?:createdAt|updatedAt|clearedAt)":)\d+/g, '$10')
  }
  if (Array.isArray(value)) return value.map(normalizeGoalTimestamps)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key,
      ['createdAt', 'updatedAt', 'clearedAt'].includes(key) && typeof item === 'number'
        ? 0
        : normalizeGoalTimestamps(item),
    ]))
  }
  return value
}

/** Normalize one persisted goal log after the shared snapshot scrubbers. */
function normalizeGoalLog(content: string, context: NormalizeContext): string {
  return parseJsonl(scrubRequestHeaders(normalizeSessionLog(content, context)))
    .map(record => JSON.stringify(normalizeGoalTimestamps(record)))
    .join('\n') + '\n'
}

/** One replayed goal scenario: the run's result, its persisted log, and the log's events. */
interface GoalReplay {
  result: Awaited<ReturnType<typeof runScenario>>
  log: NonNullable<Awaited<ReturnType<typeof runScenario>>['sessionLogs'][number]>
  events: SessionEvent[]
}

/** Replay one goal scenario through the shipped application and read its persisted log. */
async function replayGoal(dir: string): Promise<GoalReplay> {
  const input = JSON.parse(await readFile(join(dir, 'input.json'), 'utf8')) as InputScript
  const result = await runScenario(input, {
    agent,
    mode: 'replay',
    fixtureFile: join(dir, 'session.jsonl'),
    overrideFile: join(dir, 'replay.override.json'),
    configPath: agent.configPath,
    env: { NODE_OPTIONS: nodeOptions },
  })

  expect(result.stderr).toBe('')
  expect(result.sessionLogs).toHaveLength(1)
  const log = result.sessionLogs[0]
  if (log === undefined) throw new Error(`goal snapshot ${dir} did not persist its session`)
  return { result, log, events: parseJsonl(log.content).slice(1) as unknown as SessionEvent[] }
}

/** Compare a scenario's normalized stdout and session log, rewriting both in refresh mode. */
async function expectArtifacts(dir: string, replay: GoalReplay): Promise<void> {
  const context: NormalizeContext = {
    sessionIds: [replay.result.sessionId, replay.log.id].filter((id): id is string => id !== undefined),
    cwd: replay.result.cwd,
  }
  const stdout = normalizeStdout(replay.result.rawStdout, context)
  const session = normalizeGoalLog(replay.log.content, context)
  const stdoutExpected = join(dir, 'stdout.expected.jsonl')
  const sessionExpected = join(dir, 'session.expected.jsonl')
  if (refreshing) {
    await Promise.all([
      writeFile(stdoutExpected, stdout),
      writeFile(sessionExpected, session),
    ])
  }
  expect(stdout).toBe(await readFile(stdoutExpected, 'utf8'))
  expect(session).toBe(await readFile(sessionExpected, 'utf8'))
}

/** Rounds the driver admitted: the positive-numbered goal-sourced user messages. */
function admittedRounds(events: SessionEvent[]): number[] {
  return events.flatMap(event => event.type === 'user/message' && event.data.source.kind === 'goal'
    && event.data.source.round > 0
    ? [event.data.source.round]
    : [])
}

/** Wrap-up contexts the goal tool injected after the terminal update of an autonomous round. */
function wrapupTexts(events: SessionEvent[]): string[] {
  return events
    .filter(event => event.type === 'user/message'
      && event.data.source.kind === 'plugin' && event.data.source.plugin === 'tool-goal')
    .map(event => event.type === 'user/message' ? JSON.stringify(event.data.content) : '')
}

describe('same-session goal snapshot through the ACP automation driver', () => {
  it('runs exact automatic rounds in the shipped application and persists cancellation', async () => {
    const replay = await replayGoal(scenarioDir)
    const { events } = replay
    const calls = events.filter(event => event.type === 'tool/call').map(event => event.data.name)
    expect(calls).toEqual(['create_goal', 'get_goal'])
    expect(admittedRounds(events)).toEqual([1, 2])
    expect(foldGoal(events)).toMatchObject({
      goal: {
        objective: 'Finish the ACP goal-round-driver snapshot proof',
        phase: 'paused',
        revision: 2,
        maxGoalRounds: 2,
      },
      roundsStarted: 2,
    })
    await expectArtifacts(scenarioDir, replay)
  })

  it('injects the wrap-up instruction after an autonomous completion and delivers a closing message', async () => {
    const replay = await replayGoal(wrapupDir)
    const { events } = replay
    const calls = events.filter(event => event.type === 'tool/call').map(event => event.data.name)
    expect(calls).toEqual(['create_goal', 'update_goal'])
    expect(foldGoal(events)).toMatchObject({
      goal: {
        objective: 'Finish the ACP goal wrap-up snapshot proof',
        phase: 'complete',
        revision: 2,
      },
      roundsStarted: 1,
    })
    // The wrap-up instruction is one plugin-sourced context injected after the
    // terminal tool result, and the model still answers inside the same turn.
    expect(wrapupTexts(events)).toHaveLength(1)
    expect(wrapupTexts(events)[0]).toContain('<goal_complete>')
    const closing = events.filter(event => event.type === 'assistant/message')
      .flatMap(event => event.data.message.content)
      .filter(block => block.type === 'text' && block.text.startsWith('GOAL WRAP-UP'))
    expect(closing).toHaveLength(1)
    const roundTurnEnds = events.filter(event => event.type === 'turn/end' && event.data.turn === 2)
    expect(roundTurnEnds).toHaveLength(1)
    expect(roundTurnEnds[0]?.data).toMatchObject({ turn: 2, reason: { kind: 'completed' } })
    await expectArtifacts(wrapupDir, replay)
  })

  it('lets an autonomous round pause the goal and injects no further round', async () => {
    const replay = await replayGoal(pauseDir)
    const { events } = replay
    const calls = events.filter(event => event.type === 'tool/call').map(event => event.data.name)
    expect(calls).toEqual(['create_goal', 'update_goal'])
    expect(foldGoal(events)).toMatchObject({
      goal: {
        objective: 'Finish the ACP goal pause snapshot proof',
        phase: 'paused',
        revision: 2,
      },
      roundsStarted: 1,
    })
    // The goal had three rounds left: only the pause kept round two from starting.
    expect(admittedRounds(events)).toEqual([1])
    expect(wrapupTexts(events)).toHaveLength(1)
    expect(wrapupTexts(events)[0]).toContain('<goal_paused>')
    const closing = events.filter(event => event.type === 'assistant/message')
      .flatMap(event => event.data.message.content)
      .filter(block => block.type === 'text' && block.text.startsWith('GOAL PAUSED'))
    expect(closing).toHaveLength(1)
    const roundTurnEnds = events.filter(event => event.type === 'turn/end' && event.data.turn === 2)
    expect(roundTurnEnds).toHaveLength(1)
    expect(roundTurnEnds[0]?.data).toMatchObject({ turn: 2, reason: { kind: 'completed' } })
    await expectArtifacts(pauseDir, replay)
  })
})
