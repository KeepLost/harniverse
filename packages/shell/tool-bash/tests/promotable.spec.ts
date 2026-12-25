/**
 * runPromotableForeground unit coverage: the foreground record, promotion keeping
 * its id, abort arms, stop detection, and the adopted job callbacks.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobHooks, JobRegistry, JobSnapshot, JobStart } from '@deepseek-ai/dsh-jobs'
import { JobId } from '@deepseek-ai/dsh-jobs'
import type { ShellExecRequest, ShellProcess, ShellProcessRead, ShellExecutor } from '@deepseek-ai/dsh-shell'
import { runPromotableForeground } from '../src/promotable.ts'

/** A live process whose settlement the test controls. */
interface DeferredProcess extends ShellProcess {
  settle(status: 'completed' | 'killed', exitCode: number | null, signal: NodeJS.Signals | null): void
}

function deferredProcess(read: ShellProcessRead = { delta: 'out', lossy: false }): { process: DeferredProcess; kill: ReturnType<typeof vi.fn> } {
  const done = Promise.withResolvers<undefined>()
  const kill = vi.fn((): boolean => true)
  const process = {
    status: 'running',
    exitCode: null,
    signal: null,
    done: done.promise,
    kill,
    readOutput: vi.fn((): ShellProcessRead => read),
    settle: (status: 'completed' | 'killed', exitCode: number | null, signal: NodeJS.Signals | null): void => {
      process.status = status
      process.exitCode = exitCode
      process.signal = signal
      done.resolve(undefined)
    },
  } as DeferredProcess
  return { process, kill }
}

function fakeShell(process: ShellProcess, timeoutMs: number): ShellExecutor {
  return {
    resolve: vi.fn((request: ShellExecRequest) => ({ ...request, timeoutMs })),
    start: vi.fn(async () => process),
  } as unknown as ShellExecutor
}

/**
 * A stand-in registry: it records every registration, runs each starter for
 * its hooks the way a registry does, and serves the record state the test
 * scripts.
 */
function fakeJobs() {
  const started: JobStart[] = []
  const hooks: JobHooks[] = []
  const promoted: Array<[string, Agent | undefined]> = []
  const state: { refuseForeground: boolean; lookupFailure?: Error } = { refuseForeground: false }
  const snapshot: JobSnapshot = {
    id: JobId('bash-1'),
    kind: 'bash',
    label: 'sleep 60',
    status: 'running',
    startedAt: 0,
    reported: false,
  }
  const registry = {
    start: (spec: JobStart) => {
      if (spec.foreground === true && state.refuseForeground) throw new Error('no job controller serves this agent')
      started.push(spec)
      hooks.push(spec.run())
      return JobId(`bash-${started.length}`)
    },
    get: () => {
      if (state.lookupFailure !== undefined) throw state.lookupFailure
      return snapshot
    },
    promote: (id: JobId, caller?: Agent) => { promoted.push([id, caller]) },
  } as unknown as JobRegistry
  return { registry, started, hooks, promoted, state, snapshot }
}

function inputs(shell: ShellExecutor, jobs: JobRegistry, signal: AbortSignal, agent?: Agent) {
  return {
    shell,
    request: { command: 'sleep 60', workdir: '/work' } as ShellExecRequest,
    signal,
    jobs,
    command: 'sleep 60',
    agent,
    toolCall: { callId: 'call-promote' },
    escalationModes: [],
    warn: vi.fn(),
    abortedError: () => new Error('tool call aborted'),
    breach: undefined,
  }
}

/** Resolve once the registry holds `count` registrations. */
async function registered(jobs: ReturnType<typeof fakeJobs>, count: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (jobs.started.length < count) {
    if (Date.now() > deadline) throw new Error(`the run did not register ${count} job(s)`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('runPromotableForeground', () => {
  it('registers the foreground job at start and promotes that same id on expiry, with working callbacks', async () => {
    const { process, kill } = deferredProcess()
    const shell = fakeShell(process, 20)
    const jobs = fakeJobs()
    const agent = {} as Agent
    const result = await runPromotableForeground(inputs(shell, jobs.registry, new AbortController().signal, agent))
    expect(result).toEqual({ kind: 'timeout-background', jobId: 'bash-1', timeoutMs: 20 })
    // One record serves the whole command: the id the viewer followed is the id the model collects.
    expect(jobs.started).toHaveLength(1)
    expect(jobs.started[0]).toMatchObject({
      kind: 'bash',
      label: 'sleep 60',
      owner: agent,
      foreground: true,
      toolCall: { callId: 'call-promote' },
      cwd: '/work',
    })
    expect(jobs.promoted).toEqual([['bash-1', agent]])
    const run = jobs.hooks[0]!
    expect(run.readOutput?.()).toContain('out')
    run.cancel('superseded')
    expect(kill).toHaveBeenCalledOnce()
    process.settle('completed', 0, null)
    expect(await run.done).toEqual({ status: 'completed', detail: 'exit code: 0', exitCode: 0, signal: null })
  })

  it('needs nothing more for an in-budget completion', async () => {
    const { process } = deferredProcess({ delta: 'plain', lossy: false })
    process.settle('completed', 0, null)
    const shell = fakeShell(process, 10_000)
    const jobs = fakeJobs()
    const input = inputs(shell, jobs.registry, new AbortController().signal)
    const result = await runPromotableForeground(input)
    expect(result).toEqual({
      kind: 'foreground',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 10_000,
      stopped: false,
      stdout: { text: 'plain', truncated: false },
      stderr: { text: '', truncated: false },
    })
    expect(jobs.promoted).toEqual([])
    expect(input.warn).not.toHaveBeenCalled()
  })

  it('carries the governor breach on an in-budget completion', async () => {
    const { process } = deferredProcess({ delta: 'quick', lossy: false })
    process.settle('completed', 0, null)
    const shell = fakeShell(process, 10_000)
    const jobs = fakeJobs()
    const result = await runPromotableForeground({
      ...inputs(shell, jobs.registry, new AbortController().signal),
      breach: { killed: 'governor', peakBytes: 10, limitBytes: 8 },
    })
    expect(result).toEqual({
      kind: 'foreground',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 10_000,
      stopped: false,
      stdout: { text: 'quick', truncated: false },
      stderr: { text: '', truncated: false },
      governor: { killed: 'governor', peakBytes: 10, limitBytes: 8 },
    })
  })

  it('reports a human stop of the running command as stopped', async () => {
    const { process } = deferredProcess({ delta: 'partial', lossy: false })
    const shell = fakeShell(process, 10_000)
    const jobs = fakeJobs()
    const agent = {} as Agent
    const pending = runPromotableForeground(inputs(shell, jobs.registry, new AbortController().signal, agent))
    await registered(jobs, 1)
    jobs.hooks[0]!.cancel('stopped by the user')
    jobs.snapshot.status = 'stopping'
    process.settle('killed', null, 'SIGTERM')
    const result = await pending
    expect(result).toMatchObject({ kind: 'foreground', stopped: true, signal: 'SIGTERM', timedOut: false })
    expect(jobs.promoted).toEqual([])
  })

  it('reads a failing stop lookup as not stopped, with one warning', async () => {
    const { process } = deferredProcess({ delta: 'partial', lossy: false })
    const shell = fakeShell(process, 10_000)
    const jobs = fakeJobs()
    const input = inputs(shell, jobs.registry, new AbortController().signal)
    const pending = runPromotableForeground(input)
    await registered(jobs, 1)
    jobs.state.lookupFailure = new Error('unknown job bash-1')
    process.settle('killed', null, 'SIGTERM')
    expect(await pending).toMatchObject({ kind: 'foreground', stopped: false })
    expect(input.warn).toHaveBeenCalledTimes(1)
    expect(input.warn).toHaveBeenCalledWith('tool-bash: reading the foreground job record failed: Error: unknown job bash-1')
  })

  it('a refused registration at start behaves as an unregistered run: expiry adopts the live process', async () => {
    const { process, kill } = deferredProcess()
    const shell = fakeShell(process, 20)
    const jobs = fakeJobs()
    jobs.state.refuseForeground = true
    const input = inputs(shell, jobs.registry, new AbortController().signal)
    const result = await runPromotableForeground(input)
    expect(result).toEqual({ kind: 'timeout-background', jobId: 'bash-1', timeoutMs: 20 })
    expect(jobs.started).toHaveLength(1)
    expect(jobs.started[0]).not.toHaveProperty('foreground')
    expect(jobs.promoted).toEqual([])
    expect(input.warn).not.toHaveBeenCalled()
    jobs.hooks[0]!.cancel('superseded')
    expect(kill).toHaveBeenCalledOnce()
    process.settle('completed', 0, null)
  })

  it('a refused registration at start leaves an in-budget completion ordinary', async () => {
    const { process } = deferredProcess({ delta: 'quick', lossy: false })
    process.settle('completed', 0, null)
    const shell = fakeShell(process, 10_000)
    const jobs = fakeJobs()
    jobs.state.refuseForeground = true
    const input = inputs(shell, jobs.registry, new AbortController().signal)
    const result = await runPromotableForeground(input)
    expect(result).toMatchObject({ kind: 'foreground', exitCode: 0, stopped: false, stdout: { text: 'quick' } })
    expect(jobs.started).toEqual([])
    expect(input.warn).not.toHaveBeenCalled()
  })

  it('kills the process and rethrows the abort when the caller aborted before start', async () => {
    const { process, kill } = deferredProcess()
    const shell = fakeShell(process, 20)
    const jobs = fakeJobs()
    const controller = new AbortController()
    controller.abort()
    await expect(runPromotableForeground(inputs(shell, jobs.registry, controller.signal))).rejects.toThrow('tool call aborted')
    expect(kill).toHaveBeenCalledOnce()
    // The aborted run registered nothing: the process was killed before its record existed.
    expect(jobs.started).toEqual([])
  })

  it('rethrows the abort when the process finishes after the caller aborted', async () => {
    const { process } = deferredProcess()
    const shell = fakeShell(process, 10_000)
    const jobs = fakeJobs()
    const controller = new AbortController()
    const pending = runPromotableForeground(inputs(shell, jobs.registry, controller.signal))
    await registered(jobs, 1)
    controller.abort()
    process.settle('killed', null, 'SIGTERM')
    await expect(pending).rejects.toThrow('tool call aborted')
  })
})
