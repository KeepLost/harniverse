/** runPromotableForeground unit coverage for tool-pwsh: promotion, abort arms, and adopted job callbacks. */

import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobRegistry } from '@deepseek-ai/dsh-jobs'
import type { ShellExecRequest, ShellProcess, ShellProcessRead, ShellExecutor } from '@deepseek-ai/dsh-shell'
import { runPromotableForeground } from '../src/promotable.ts'

interface AdoptedRun {
  readonly cancel: () => void
  readonly done: Promise<{ status: string; detail: string; exitCode?: number | null; signal?: string | null }>
  readonly readOutput: () => string
  readonly tapOutput?: () => string
  readonly outputStreams?: () => { stdout?: unknown; stderr?: unknown } | undefined
}

/** A live process whose settlement the test controls. */
interface DeferredProcess extends ShellProcess {
  settle(status: 'completed' | 'killed', exitCode: number | null, signal: NodeJS.Signals | null): void
}

function deferredProcess(read: ShellProcessRead = { delta: 'out', lossy: false }, extra: Partial<ShellProcess> = {}): { process: DeferredProcess; kill: ReturnType<typeof vi.fn> } {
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
    ...extra,
  } as DeferredProcess
  return { process, kill }
}

function fakeShell(process: ShellProcess, timeoutMs: number): ShellExecutor {
  return {
    resolve: vi.fn((request: ShellExecRequest) => ({ ...request, timeoutMs })),
    start: vi.fn(async () => process),
  } as unknown as ShellExecutor
}

function fakeJobs(): { registry: JobRegistry; adopted: { kind: string; label: string; owner?: Agent; run: () => AdoptedRun }[] } {
  const adopted: { kind: string; label: string; owner?: Agent; run: () => AdoptedRun }[] = []
  const registry = {
    start: (spec: { kind: string; label: string; owner?: Agent; run: () => AdoptedRun }) => {
      adopted.push(spec)
      return `pwsh-${adopted.length}`
    },
  } as unknown as JobRegistry
  return { registry, adopted }
}

function inputs(shell: ShellExecutor, jobs: JobRegistry, signal: AbortSignal, agent?: Agent) {
  return {
    shell,
    request: { command: 'Start-Sleep -Seconds 60' } as ShellExecRequest,
    signal,
    jobs,
    command: 'Start-Sleep -Seconds 60',
    agent,
    escalationModes: [],
    abortedError: () => new Error('tool call aborted'),
  }
}

describe('pwsh runPromotableForeground', () => {
  it('adopts the live process as a pwsh job on expiry with working callbacks', async () => {
    const { process, kill } = deferredProcess()
    const shell = fakeShell(process, 20)
    const { registry, adopted } = fakeJobs()
    const result = await runPromotableForeground(inputs(shell, registry, new AbortController().signal))
    expect(result).toEqual({ kind: 'timeout-background', jobId: 'pwsh-1', timeoutMs: 20 })
    expect(adopted).toHaveLength(1)
    expect(adopted[0]!.kind).toBe('pwsh')
    expect(adopted[0]!.label).toBe('Start-Sleep -Seconds 60')
    expect(adopted[0]!.owner).toBeUndefined()
    const run = adopted[0]!.run()
    expect(run.readOutput()).toContain('out')
    run.cancel()
    expect(kill).toHaveBeenCalledOnce()
    process.settle('completed', 0, null)
    expect(await run.done).toEqual({ status: 'completed', detail: 'exit code: 0', exitCode: 0, signal: null })
  })

  it('hands the adopted job the tap and complete-output streams of the live process', async () => {
    const streams = { stdout: { totalBytes: () => 0, readPage: async () => null } }
    const { process } = deferredProcess(
      { delta: 'out', lossy: false },
      { tapOutput: () => ({ delta: 'tapped', lossy: false }), outputStreams: () => streams },
    )
    const shell = fakeShell(process, 20)
    const { registry, adopted } = fakeJobs()
    await runPromotableForeground(inputs(shell, registry, new AbortController().signal))
    const run = adopted[0]!.run()
    expect(run.tapOutput?.()).toBe('tapped')
    expect(Object.keys(run.outputStreams?.() ?? {})).toEqual(['stdout'])
    process.settle('completed', 0, null)
  })

  it('stamps the owning agent on the adopted pwsh job when present', async () => {
    const { process } = deferredProcess()
    const shell = fakeShell(process, 20)
    const { registry, adopted } = fakeJobs()
    const owner = { id: 'agent-1' } as unknown as Agent
    const result = await runPromotableForeground(inputs(shell, registry, new AbortController().signal, owner))
    expect(result).toEqual({ kind: 'timeout-background', jobId: 'pwsh-1', timeoutMs: 20 })
    expect(adopted[0]!.owner).toBe(owner)
    process.settle('completed', 0, null)
  })

  it('kills the process and rethrows the abort when the caller aborted before start', async () => {
    const { process, kill } = deferredProcess()
    const shell = fakeShell(process, 20)
    const { registry } = fakeJobs()
    const controller = new AbortController()
    controller.abort()
    await expect(runPromotableForeground(inputs(shell, registry, controller.signal))).rejects.toThrow('tool call aborted')
    expect(kill).toHaveBeenCalledOnce()
  })

  it('rethrows the abort when the process finishes after the caller aborted', async () => {
    const { process } = deferredProcess()
    const shell = fakeShell(process, 10_000)
    const { registry } = fakeJobs()
    const controller = new AbortController()
    const pending = runPromotableForeground(inputs(shell, registry, controller.signal))
    await new Promise(resolve => setImmediate(resolve))
    controller.abort()
    process.settle('killed', null, 'SIGTERM')
    await expect(pending).rejects.toThrow('tool call aborted')
  })

  it('renders the ordinary foreground result for an in-budget completion', async () => {
    const { process } = deferredProcess({ delta: 'quick', lossy: false })
    process.settle('completed', 0, null)
    const shell = fakeShell(process, 10_000)
    const { registry } = fakeJobs()
    const result = await runPromotableForeground(inputs(shell, registry, new AbortController().signal))
    expect(result).toEqual({
      kind: 'foreground',
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 10_000,
      stdout: { text: 'quick', truncated: false },
      stderr: { text: '', truncated: false },
    })
  })
})
