/**
 * processJob and processHooks coverage — the pwsh twin of dsh-tool-bash's suite:
 * preparation, cancellation, settlement, and both output cursors.
 */
/* jscpd:ignore-start -- deliberate twin of dsh-tool-bash/tests/background.spec.ts (Agent Note). */
import { describe, expect, it, vi } from 'vitest'
import type { ShellProcess, ShellProcessRead } from '@deepseek-ai/dsh-shell'
import { processHooks, processJob } from '../src/background.ts'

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
    expect(hooks.readOutput?.()).toBe('model delta')
    expect(hooksFor).toHaveBeenCalledOnce()
    expect(Object.keys(hooks.outputStreams?.() ?? {})).toEqual(['stdout'])
    expect(await hooks.done).toEqual({ status: 'killed', detail: 'signal: SIGTERM', exitCode: null, signal: 'SIGTERM' })
  })

  it('exposes no tap and no streams for a started handle that offers neither', async () => {
    const hooks = processJob(() => fakeProcess(), proc => processHooks(proc))
    expect(hooks.tapOutput?.()).toBeUndefined()
    expect(hooks.outputStreams?.()).toBeUndefined()
    expect(hooks.readOutput?.()).toBe('')
    await hooks.done
  })
})

describe('processHooks', () => {
  it('cancel kills the process', () => {
    const kill = vi.fn(() => true)
    processHooks(fakeProcess({ kill })).cancel('stopped by the user')
    expect(kill).toHaveBeenCalledOnce()
  })

  it('done reports the outcome with the exit code and signal the process settled with', async () => {
    expect(await processHooks(fakeProcess({ exitCode: 1 })).done)
      .toEqual({ status: 'completed', detail: 'exit code: 1', exitCode: 1, signal: null })
    expect(await processHooks(fakeProcess({ status: 'killed', exitCode: null, signal: 'SIGTERM' })).done)
      .toEqual({ status: 'killed', detail: 'signal: SIGTERM', exitCode: null, signal: 'SIGTERM' })
  })

  it('delivers the sandbox notice to each cursor at most once', () => {
    const process = fakeProcess({ sandbox: { mode: 'read-only', denied: true }, tapOutput: () => lossless })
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
    const process = fakeProcess({ readOutput: () => ({ delta: '', lossy: true, stderrSpillPath: 'C:\\spill\\err.log' }) })
    const hooks = processHooks(process)
    const notice = '[some output was dropped from memory; full output: C:\\spill\\err.log]'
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
/* jscpd:ignore-end */
