/**
 * processJob and processHooks coverage: preparation, cancellation, settlement, both
 * output cursors, and the stop predicate.
 */
import { describe, expect, it, vi } from 'vitest'
import type { ShellProcess, ShellProcessRead } from '@deepseek-ai/dsh-shell'
import type { JobOutcome, JobSnapshot } from '@deepseek-ai/dsh-jobs'
import { isHumanStop, processHooks, processJob, tolerate } from '../src/background.ts'

const lossless: ShellProcessRead = { delta: '', lossy: false }

function fakeProcess(overrides: Partial<ShellProcess> = {}): ShellProcess {
  return {
    status: 'completed',
    exitCode: 0,
    signal: null,
    done: Promise.resolve(),
    kill: vi.fn(() => true),
    readOutput: () => lossless,
    ...overrides,
  }
}

/** A snapshot with only the fields the stop predicate reads. */
function snapshot(overrides: Partial<JobSnapshot>): JobSnapshot {
  return {
    id: 'bash-1' as JobSnapshot['id'],
    kind: 'bash',
    label: 'sleep 60',
    status: 'running',
    startedAt: 0,
    reported: false,
    ...overrides,
  }
}

describe('processJob', () => {
  it('exposes no output and no tap while preparation is pending, and settles a cancelled start as killed', async () => {
    const deferred = Promise.withResolvers<ShellProcess>()
    const hooks = processJob(() => deferred.promise, proc => processHooks(proc))
    expect(hooks.readOutput?.()).toBe('')
    // Nothing is exposed while the process is still being prepared.
    expect(hooks.tapOutput?.()).toBeUndefined()
    expect(hooks.outputStreams?.()).toBeUndefined()
    hooks.cancel('admission revoked')
    deferred.reject(new Error('admission revoked'))
    expect(await hooks.done).toEqual({ status: 'killed', detail: 'admission revoked' })
  })

  it('adopts the tap and the streams of a handle that publishes asynchronously', async () => {
    const deferred = Promise.withResolvers<ShellProcess>()
    const streams = { stdout: { totalBytes: () => 0, readPage: async () => null } }
    const hooks = processJob(() => deferred.promise, proc => processHooks(proc))
    expect(hooks.tapOutput?.()).toBeUndefined()
    deferred.resolve(fakeProcess({
      status: 'running',
      exitCode: null,
      done: new Promise<void>(() => {}),
      tapOutput: () => ({ delta: 'late tap', lossy: false }),
      outputStreams: () => streams,
    }))
    await Promise.resolve()
    expect(hooks.tapOutput?.()).toBe('late tap')
    expect(Object.keys(hooks.outputStreams?.() ?? {})).toEqual(['stdout'])
  })

  it('reports an uncancelled start failure as failed, stringifying non-Error rejections', async () => {
    // oxlint-disable-next-line prefer-promise-reject-errors -- the hook contract tolerates non-Error rejections
    const rejection = Promise.reject('launcher exploded')
    const hooks = processJob(() => rejection, proc => processHooks(proc))
    expect(await hooks.done).toEqual({ status: 'failed', detail: 'launcher exploded' })
  })

  it('kills a process that publishes after cancellation; a second cancel stays inert', async () => {
    const deferred = Promise.withResolvers<ShellProcess>()
    const kill = vi.fn(() => true)
    const hooks = processJob(() => deferred.promise, proc => processHooks(proc))
    hooks.cancel('user kill')
    hooks.cancel('user kill')
    deferred.resolve(fakeProcess({ status: 'killed', exitCode: null, signal: 'SIGTERM', kill }))
    expect(await hooks.done).toEqual({ status: 'killed', detail: 'signal: SIGTERM', exitCode: null, signal: 'SIGTERM' })
    expect(kill).toHaveBeenCalledOnce()
  })

  it('hands out a synchronously started process with its tap, streams, and exit facts attached', async () => {
    const streams = { stdout: { totalBytes: () => 3, readPage: async () => null } }
    const process = fakeProcess({
      status: 'killed',
      exitCode: null,
      signal: 'SIGTERM',
      readOutput: () => ({ delta: 'model delta', lossy: false }),
      tapOutput: () => ({ delta: 'viewer delta', lossy: false }),
      outputStreams: () => streams,
    })
    const hooksFor = vi.fn((proc: ShellProcess) => processHooks(proc))
    const hooks = processJob(() => process, hooksFor)
    expect(hooks.readOutput?.()).toBe('model delta')
    expect(hooks.tapOutput?.()).toBe('viewer delta')
    // Every cursor call reaches the one hook set built for the process.
    expect(hooks.readOutput?.()).toBe('model delta')
    expect(hooksFor).toHaveBeenCalledOnce()
    expect(Object.keys(hooks.outputStreams?.() ?? {})).toEqual(['stdout'])
    expect(await hooks.done).toEqual({ status: 'killed', detail: 'signal: SIGTERM', exitCode: null, signal: 'SIGTERM' })
  })

  it('exposes no tap and no streams for a started handle that offers neither', async () => {
    const hooks = processJob(() => fakeProcess(), proc => processHooks(proc))
    // The registry would otherwise feed the model from an empty tap.
    expect(hooks.tapOutput?.()).toBeUndefined()
    expect(hooks.outputStreams?.()).toBeUndefined()
    expect(hooks.readOutput?.()).toBe('')
    await hooks.done
  })
})

describe('processHooks', () => {
  const denied = { mode: 'read-only' as const, denied: true }

  it('cancel kills the process and is the only thing that marks a stop as requested', () => {
    const kill = vi.fn(() => true)
    const hooks = processHooks(fakeProcess({ kill }))
    expect(hooks.stopRequested()).toBe(false)
    hooks.cancel('stopped by the user')
    expect(kill).toHaveBeenCalledOnce()
    expect(hooks.stopRequested()).toBe(true)
  })

  it('done reports the outcome with the exit code and signal the process settled with', async () => {
    expect(await processHooks(fakeProcess({ exitCode: 3 })).done)
      .toEqual({ status: 'completed', detail: 'exit code: 3', exitCode: 3, signal: null })
    expect(await processHooks(fakeProcess({ status: 'killed', exitCode: null, signal: 'SIGKILL' })).done)
      .toEqual({ status: 'killed', detail: 'signal: SIGKILL', exitCode: null, signal: 'SIGKILL' })
  })

  it('delivers the sandbox notice to each cursor at most once', () => {
    const process = fakeProcess({ sandbox: denied, tapOutput: () => lossless })
    const hooks = processHooks(process)
    const marker = '[sandbox: file access denied under read-only mode]'

    expect(hooks.readOutput?.()).toBe(marker)
    expect(hooks.readOutput?.()).toBe('')
    // The viewer's cursor has its own single delivery.
    expect(hooks.tapOutput?.()).toBe(marker)
    expect(hooks.tapOutput?.()).toBe('')
  })

  it('delivers a notice stamped at settlement on the first read after it', () => {
    const process = fakeProcess()
    const hooks = processHooks(process)
    expect(hooks.readOutput?.()).toBe('')
    process.sandbox = { mode: 'workspace-write', denied: false, runnerFailed: true }
    expect(hooks.readOutput?.()).toContain('sandbox runner itself failed under workspace-write mode')
    expect(hooks.readOutput?.()).toBe('')
  })

  it('keeps delivering a loss notice, which belongs to the read that lost data', () => {
    const process = fakeProcess({ readOutput: () => ({ delta: '', lossy: true, stdoutSpillPath: '/spill/out.log' }) })
    const hooks = processHooks(process)
    const notice = '[some output was dropped from memory; full output: /spill/out.log]'
    expect(hooks.readOutput?.()).toBe(notice)
    expect(hooks.readOutput?.()).toBe(notice)
  })

  it('exposes no tap and no streams for a handle that offers neither', () => {
    const hooks = processHooks(fakeProcess())
    expect(hooks.tapOutput?.()).toBeUndefined()
    expect(hooks.outputStreams?.()).toBeUndefined()
  })

  it('exposes the complete-output streams of a handle that offers them', () => {
    const hooks = processHooks(fakeProcess({ outputStreams: () => ({ stderr: { totalBytes: () => 0, readPage: async () => null } }) }))
    expect(Object.keys(hooks.outputStreams?.() ?? {})).toEqual(['stderr'])
  })

  it('reports no streams while a handle that can expose them exposes none', () => {
    expect(processHooks(fakeProcess({ outputStreams: () => undefined })).outputStreams?.()).toBeUndefined()
  })

  it('passes each complete-output page through unchanged', async () => {
    const stdout = { totalBytes: () => 9, readPage: vi.fn(async () => ({ text: 'page', nextOffsetBytes: 4, totalBytes: 9 })) }
    const stderr = { totalBytes: () => 3, readPage: async () => null }
    const streams = processHooks(fakeProcess({ outputStreams: () => ({ stdout, stderr }) })).outputStreams?.()

    expect(Object.keys(streams ?? {}).sort()).toEqual(['stderr', 'stdout'])
    expect(streams?.stdout?.totalBytes()).toBe(9)
    expect(await streams?.stdout?.readPage(0, 8)).toEqual({ text: 'page', nextOffsetBytes: 4, totalBytes: 9 })
    expect(stdout.readPage).toHaveBeenCalledWith(0, 8)
    // An offset the stream can no longer recover stays unrecoverable.
    expect(await streams?.stderr?.readPage(0, 8)).toBeNull()
  })
})

describe('isHumanStop', () => {
  const stopped = processHooks(fakeProcess())

  it('is true only for a requested stop that nobody claimed the report of', () => {
    stopped.cancel()
    expect(isHumanStop(stopped, snapshot({ status: 'stopping' }))).toBe(true)
    expect(isHumanStop(stopped, snapshot({ status: 'killed', reported: false }))).toBe(true)
  })

  it.each([
    ['a model kill claimed the report', { status: 'killed', reported: true }],
    ['the job completed', { status: 'completed' }],
    ['the job failed', { status: 'failed' }],
  ] as const)('is false when %s', (_case, overrides) => {
    expect(isHumanStop(stopped, snapshot(overrides))).toBe(false)
  })

  it('is false when nothing asked the hooks to cancel, even for an unclaimed kill', () => {
    expect(isHumanStop(processHooks(fakeProcess()), snapshot({ status: 'stopping' }))).toBe(false)
    expect(isHumanStop(processHooks(fakeProcess()), snapshot({ status: 'killed', reported: false }))).toBe(false)
  })
})

describe('tolerate', () => {
  it('returns the interaction value and reports nothing', () => {
    const warn = vi.fn()
    expect(tolerate(warn, 'registering', undefined, () => 'bash-1')).toBe('bash-1')
    expect(warn).not.toHaveBeenCalled()
  })

  it('yields the fallback with one diagnostic line when the interaction throws', () => {
    const warn = vi.fn()
    const outcome: JobOutcome = { status: 'failed' }
    const result = tolerate(warn, 'reading the record', outcome, () => {
      throw new Error('unknown job bash-1')
    })
    expect(result).toBe(outcome)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith('tool-bash: reading the record failed: Error: unknown job bash-1')
  })

  it('stringifies a non-Error rejection reason', () => {
    const warn = vi.fn()
    expect(tolerate(warn, 'registering', 'fallback', () => {
      throw 'no controller'
    })).toBe('fallback')
    expect(warn).toHaveBeenCalledWith('tool-bash: registering failed: no controller')
  })
})
