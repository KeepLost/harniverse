// Pure derivations behind the command-first bash row: the run status the row
// and its card draw (foreground, background continuation, stop, failure, and
// duration), the latest-output-line hint over a polled ring, and the two wire
// readers that back the complete-output footers' paged viewer.

import { describe, expect, it } from 'vitest'
import type { JobView, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh } from '@deepseek-ai/dsh-client-ui-conversation/src/client/locales.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { ToolWireApi } from '../src/client/contract/slots.ts'
import { zh as zhTool } from '../src/client/locales.ts'
import {
  bashRunStatus, isLiveJob, type BashRunFacts,
} from '../src/client/tool/models/bash-row-status.ts'
import { latestOutputLine } from '../src/client/tool/models/latest-output-line.ts'
import { artifactReader, jobOutputReader } from '../src/client/tool/models/result-text-reads.ts'

const t = makeTranslate(zh, commonZh)
const tTool = makeTranslate(zhTool)
const SID = 's1' as SessionId
const START = 1_700_000_000_000
const ESC = '\u001b'

function job(over: Partial<JobView> = {}): JobView {
  return {
    id: 'bash-1' as JobView['id'], kind: 'bash', label: 'pnpm run build', status: 'running', startedAt: START, ...over,
  }
}

function facts(over: Partial<BashRunFacts> = {}): BashRunFacts {
  return {
    callRunning: false, background: false, job: undefined, exitCode: 0, signal: undefined,
    stopped: false, errored: false, startedAt: START, finishedAt: START + 4_000, now: START + 4_000, ...over,
  }
}

describe('isLiveJob', () => {
  it('holds running and stopping jobs open, and no settled status', () => {
    expect(isLiveJob(job())).toBe(true)
    expect(isLiveJob(job({ status: 'stopping' }))).toBe(true)
    expect(isLiveJob(job({ status: 'completed', finishedAt: START }))).toBe(false)
  })
})

describe('bashRunStatus foreground command', () => {
  it('runs with an elapsed timer and no exit status', () => {
    expect(bashRunStatus(facts({ callRunning: true, finishedAt: undefined, now: START + 12_000 }), t, tTool)).toEqual({
      running: true, state: 'running', dot: 'ongoing', text: undefined, duration: '12秒', exitCode: undefined, signal: undefined,
    })
  })

  it('settles clean with its total duration', () => {
    expect(bashRunStatus(facts(), t, tTool)).toEqual({
      running: false, state: 'ok', dot: 'done', text: undefined, duration: '4秒', exitCode: 0, signal: undefined,
    })
    expect(bashRunStatus(facts({ finishedAt: START + 125_000 }), t, tTool).duration).toBe('2分5秒')
  })

  it('names a failing exit code and a terminating signal in red', () => {
    expect(bashRunStatus(facts({ exitCode: 3 }), t, tTool)).toMatchObject({ state: 'error', dot: 'error', text: '退出码 3', exitCode: 3 })
    expect(bashRunStatus(facts({ exitCode: undefined, signal: 'SIGKILL' }), t, tTool))
      .toMatchObject({ state: 'error', dot: 'error', text: '信号 SIGKILL', signal: 'SIGKILL' })
  })

  it('marks a human stop amber, and hands the card no exit status for it', () => {
    expect(bashRunStatus(facts({ stopped: true }), t, tTool)).toEqual({
      running: false, state: 'stopped', dot: 'warning', text: '已停止', duration: '4秒', exitCode: undefined, signal: undefined,
    })
  })

  it('reads a tool error as a failure with no command exit status', () => {
    expect(bashRunStatus(facts({ errored: true, exitCode: undefined }), t, tTool))
      .toMatchObject({ state: 'error', dot: 'error', text: '失败', exitCode: undefined })
  })

  it('ignores the status of a retained settled foreground record', () => {
    // The result view is authoritative for a foreground call; only a result
    // that names the job hands the status decision to the registry record.
    expect(bashRunStatus(facts({ job: job({ status: 'killed', exitCode: null, signal: 'SIGTERM' }) }), t, tTool))
      .toMatchObject({ state: 'ok', text: undefined })
    // A record the registry has not closed yet does not keep a settled call running.
    expect(bashRunStatus(facts({ job: job() }), t, tTool)).toMatchObject({ running: false, state: 'ok' })
  })
})

describe('bashRunStatus background continuation', () => {
  it('keeps running with the job and counts its elapsed time', () => {
    expect(bashRunStatus(facts({
      background: true, job: job(), finishedAt: undefined, now: START + 65_000,
    }), t, tTool)).toEqual({
      running: true, state: 'running', dot: 'ongoing', text: undefined, duration: '1分5秒', exitCode: undefined, signal: undefined,
    })
  })

  it('takes the settled job exit status over the result view, for the word and the card', () => {
    const settled = job({ status: 'completed', exitCode: 2, finishedAt: START + 9_000 })
    expect(bashRunStatus(facts({ background: true, job: settled, exitCode: 0, finishedAt: START + 9_000 }), t, tTool)).toEqual({
      running: false, state: 'error', dot: 'error', text: '退出码 2', duration: '9秒', exitCode: 2, signal: undefined,
    })
    const signalled = job({ status: 'failed', exitCode: null, signal: 'SIGTERM', finishedAt: START + 9_000 })
    expect(bashRunStatus(facts({ background: true, job: signalled, finishedAt: START + 9_000 }), t, tTool))
      .toMatchObject({ state: 'error', text: '信号 SIGTERM', signal: 'SIGTERM' })
  })

  it('reads a killed job as stopped, without the kill signal reaching the card', () => {
    const killed = job({ status: 'killed', exitCode: null, signal: 'SIGTERM', finishedAt: START + 2_000 })
    expect(bashRunStatus(facts({ background: true, job: killed, finishedAt: START + 2_000 }), t, tTool)).toEqual({
      running: false, state: 'stopped', dot: 'warning', text: '已停止', duration: '2秒', exitCode: undefined, signal: undefined,
    })
  })

  it('reads a failed job without an exit status as 已失败', () => {
    const failed = job({ status: 'failed', exitCode: null, signal: null, finishedAt: START + 1_000 })
    expect(bashRunStatus(facts({ background: true, job: failed, finishedAt: START + 1_000 }), t, tTool))
      .toMatchObject({ state: 'error', text: '已失败', exitCode: undefined, signal: undefined })
  })

  it('counts a settled job without a finish time as zero-duration', () => {
    // The row hands the registry's times to the status: no finish time reads as the start.
    const settled = job({ status: 'completed', exitCode: 0 })
    expect(bashRunStatus(facts({ background: true, job: settled, finishedAt: START }), t, tTool).duration).toBe('0秒')
  })

  it('falls back to the result view once the mirror no longer holds the job', () => {
    expect(bashRunStatus(facts({ background: true, job: undefined }), t, tTool))
      .toMatchObject({ state: 'ok', dot: 'done', text: undefined })
  })
})

describe('bashRunStatus duration', () => {
  it('draws no duration when the start is unknown, running or settled', () => {
    expect(bashRunStatus(facts({ startedAt: undefined }), t, tTool).duration).toBeUndefined()
    expect(bashRunStatus(facts({ callRunning: true, startedAt: undefined }), t, tTool).duration).toBeUndefined()
  })

  it('never shows a negative figure when the clock moved backwards', () => {
    expect(bashRunStatus(facts({ finishedAt: START - 5_000 }), t, tTool).duration).toBe('0秒')
  })

  it('counts a settled command without a finish time as zero-duration', () => {
    expect(bashRunStatus(facts({ finishedAt: undefined }), t, tTool).duration).toBe('0秒')
  })
})

describe('latestOutputLine', () => {
  it('names the last non-empty line of the polled ring', () => {
    expect(latestOutputLine('compiling\nbuilt\n')).toBe('built')
    expect(latestOutputLine('done\n\n')).toBe('done')
  })

  it('draws a progress redraw as its final frame, without its color', () => {
    expect(latestOutputLine(`${ESC}[32m100%${ESC}[0m\rOK\n`)).toBe('OK')
    expect(latestOutputLine(`${ESC}[32mbuilt${ESC}[0m`)).toBe('built')
  })

  it('answers null while the ring holds nothing visible', () => {
    expect(latestOutputLine('')).toBeNull()
    expect(latestOutputLine('\n \n')).toBeNull()
    expect(latestOutputLine(`${ESC}]0;title${ESC}\\`)).toBeNull()
  })
})

/**
 * A wire face whose artifact and job-output reads answer scripted results,
 * one per call in order (the last one repeats).
 */
function wire(artifactResults: readonly unknown[], outputResults: readonly unknown[]): {
  api: ToolWireApi
  calls: { artifacts: unknown[]; output: unknown[] }
} {
  const calls = { artifacts: [] as unknown[], output: [] as unknown[] }
  const serve = (results: readonly unknown[], log: unknown[]) => (payload: unknown): Promise<unknown> => {
    log.push(payload)
    return Promise.resolve({ rpcId: 'r', result: results[Math.min(log.length, results.length) - 1] })
  }
  const api = {
    artifacts: { read: serve(artifactResults, calls.artifacts) },
    jobs: { readOutput: serve(outputResults, calls.output) },
  } as unknown as ToolWireApi
  return { api, calls }
}

const ok = (value: unknown): unknown => ({ ok: true, value })
const refused = { ok: false, error: { code: 'internal', message: 'store is away', details: {} } }

describe('artifactReader', () => {
  it('reads the first page without a cursor and names the next one', async () => {
    const { api, calls } = wire([ok({ text: 'page one', nextCursor: 'c2' }), ok({ text: 'page two' })], [ok({})])
    const load = artifactReader(api, SID, 'artifact:7')
    expect(await load()).toEqual({ text: 'page one', next: 'c2' })
    expect(await load('c2')).toEqual({ text: 'page two' })
    expect(calls.artifacts).toEqual([
      { sessionId: SID, locator: 'artifact:7' },
      { sessionId: SID, locator: 'artifact:7', cursor: 'c2' },
    ])
  })

  it('rejects with the host message when the read is refused', async () => {
    const { api } = wire([refused], [ok({})])
    await expect(artifactReader(api, SID, 'artifact:7')()).rejects.toThrow('store is away')
  })
})

describe('jobOutputReader', () => {
  it('pages the stdout stream from the byte offset the previous page named', async () => {
    const { api, calls } = wire([ok({})], [
      ok({ text: 'page one', nextOffsetBytes: 120, totalBytes: 300 }),
      ok({ text: 'page two', nextOffsetBytes: 300, totalBytes: 300 }),
    ])
    const load = jobOutputReader(api, SID, 'bash-1' as JobView['id'])
    expect(await load()).toEqual({ text: 'page one', next: '120', total: 300 })
    expect(calls.output).toEqual([{ sessionId: SID, jobId: 'bash-1', stream: 'stdout' }])
    expect(await load('120')).toEqual({ text: 'page two', total: 300 })
    expect(calls.output[1]).toEqual({ sessionId: SID, jobId: 'bash-1', stream: 'stdout', offsetBytes: 120 })
  })

  it('ends the text once the page reaches the stream length', async () => {
    const { api } = wire([ok({})], [ok({ text: 'tail', nextOffsetBytes: 300, totalBytes: 300 })])
    expect(await jobOutputReader(api, SID, 'bash-1' as JobView['id'])()).toEqual({ text: 'tail', total: 300 })
  })

  it('rejects with the host message when the read is refused', async () => {
    const { api } = wire([ok({})], [refused])
    await expect(jobOutputReader(api, SID, 'bash-1' as JobView['id'])()).rejects.toThrow('store is away')
  })
})
