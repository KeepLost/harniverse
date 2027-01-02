/**
 * The restricted evaluation unit's host side: a worker thread running one
 * QuickJS context per program. The host owns the deadline, the abort signal,
 * and every binding; stopping a run terminates the thread, which is what
 * makes a busy loop, a leaked promise, or a half-finished call impossible to
 * carry into the next run. A thread that finished a program normally is
 * reused; one that was stopped is dropped.
 * @module @deepseek-ai/dsh-ptc-runtime-node/src/restricted-engine
 */

import { stripTypeScriptTypes } from 'node:module'
import { Worker } from 'node:worker_threads'
import { INSPECT_DESCRIPTION, INSPECT_SIGNATURES } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcBindingFunction, PtcBindingNamespace, PtcJsonValue, PtcOutput, PtcRestrictedRun, PtcRunFailure, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { RestrictedHostMessage, RestrictedWorkerMessage } from './restricted-worker.ts'

/** Resource limits of one guest, enforced by the QuickJS runtime and the host together. */
export interface RestrictedLimits {
  readonly memoryBytes: number
  readonly stackBytes: number
  readonly maxOutputBytes: number
  readonly maxOldGenerationSizeMb: number
}

/** One run in flight: its thread, its pending calls, and how it ends. */
interface ActiveRun {
  readonly worker: Worker
  /** Aborts the run from the host side: disposal, the caller's signal, or the deadline. */
  readonly controller: AbortController
  readonly bindings: ReadonlyMap<string, PtcBindingFunction>
  readonly result: Promise<PtcRunResult>
  readonly calls: Set<AbortController>
  text: string
  done: boolean
}

const key = (global: string, member: string): string => `${global}\u0001${member}`
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
const output = (run: ActiveRun): PtcOutput[] => run.text.length > 0 ? [{ type: 'text', text: run.text }] : []

/**
 * Host side of the restricted evaluation unit.
 */
export class RestrictedEngine {
  private idle: Worker | undefined
  private disposed = false
  private readonly active = new Map<Worker, ActiveRun>()

  constructor(
    private readonly workerUrl: URL,
    private readonly limits: RestrictedLimits,
  ) {}

  /**
   * Run one program in the guest and resolve its completion.
   * @param spec - A restricted spec whose `timeoutMs` the runtime's `resolve` made numeric and whose `signal` the runtime fused.
   * @returns Inspect output, the JSON completion, or a structured failure.
   */
  run(spec: PtcRunSpec & { restricted: PtcRestrictedRun; timeoutMs: number; signal: AbortSignal }): Promise<PtcRunResult> {
    const { roots = [], project } = spec.restricted
    const handlers = new Map(roots.map(root => [root.global, root.onReference]))
    const globals = new Set(spec.bindings.map(binding => binding.global))
    if (handlers.size !== roots.length || roots.some(root => !globals.has(root.global))) {
      throw new Error('restricted PTC requires a unique matching namespace for each root')
    }
    const initializers = roots.map(root => ({
      global: root.global, declaration: project ? root.declaration : '', setup: root.setup, report: !!root.onReference,
    }))
    if (project) {
      const files = Object.entries(project.files ?? {})
      const source = [spec.program, ...initializers.map(root => root.declaration), ...files.flat()]
      const size = source.reduce((n, text) => n + Buffer.byteLength(text), 0)
      if (files.length > 128 || size > 2 ** 20) throw new Error('restricted project exceeds 128 dependencies or 1 MiB of source')
    }
    let program = spec.program
    try {
      // The program is an async function body: wrap before stripping so a
      // top-level `return` is legal, and evaluate the stripped wrapper as is.
      if (!project) program = stripTypeScriptTypes(`(async () => {\n${spec.program}\n})()`, { mode: 'strip' })
    } catch (error: unknown) {
      return Promise.resolve({ output: [], error: { kind: 'exception', message: `restricted program is not erasable TypeScript: ${messageOf(error)}` } })
    }
    const errorClass = spec.bindings[0]?.errorClass
    const worker = this.idle ?? new Worker(this.workerUrl, {
      // The worker loads a file even when a host starts via node --input-type=module -e.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: this.limits.maxOldGenerationSizeMb },
    })
    this.idle = undefined
    const controller = new AbortController()
    const signal = AbortSignal.any([spec.signal, controller.signal])
    const settled = Promise.withResolvers<PtcRunResult>()
    const run: ActiveRun = { worker, controller, bindings: index(spec.bindings), result: settled.promise, calls: new Set(), text: '', done: false }
    this.active.set(worker, run)
    const deliver = (reply: RestrictedHostMessage): void => { if (!run.done) worker.postMessage(reply) }
    const finish = (outcome: PtcRunResult, reuse: boolean): void => {
      // Listeners come off at the first finish, so a second call is only a defensive guard.
      /* v8 ignore next */
      if (run.done) return
      run.done = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      worker.off('message', onMessage)
      worker.off('error', onError)
      worker.off('exit', onExit)
      for (const call of run.calls) call.abort()
      run.calls.clear()
      this.active.delete(worker)
      if (reuse && !this.disposed && !this.idle) {
        this.idle = worker
        settled.resolve(outcome)
      } else {
        void worker.terminate().then(() => { settled.resolve(outcome) })
      }
    }
    const stop = (error: PtcRunFailure): void => {
      finish({ output: output(run), error }, false)
    }
    const onAbort = (): void => {
      stop({ kind: 'abort', message: `restricted program aborted: ${String(signal.reason)}` })
    }
    // Only a QuickJS or thread failure reaches these: the guest has no handle on its own thread.
    /* v8 ignore start -- a worker crash cannot be staged from the guest */
    const onError = (error: Error): void => {
      stop({ kind: 'worker-exit', message: `restricted guest failed: ${error.message}` })
    }
    const onExit = (code: number): void => {
      stop({ kind: 'worker-exit', message: `restricted guest exited with code ${code} before the program settled` })
    }
    /* v8 ignore stop */
    const onMessage = (message: RestrictedWorkerMessage): void => {
      if (message.type === 'reference') {
        try {
          const handler = message.root === '' ? spec.restricted.onReference : handlers.get(message.root)
          handler?.(message.key)
        } catch (error) {
          stop({ kind: 'exception', message: messageOf(error) })
        }
        return
      }
      if (message.type === 'inspect') {
        run.text += message.text
        return
      }
      if (message.type === 'call') {
        const call = new AbortController()
        run.calls.add(call)
        const fn = run.bindings.get(key(message.space, message.name))
        const invoked = fn === undefined
          ? Promise.reject(new Error(`no binding ${message.space}.${message.name}`))
          : Promise.resolve().then(() => fn(message.args, call.signal))
        const settle = (reply: RestrictedHostMessage): void => {
          run.calls.delete(call)
          deliver(reply)
        }
        void invoked.then(
          (value) => { settle({ type: 'settle', id: message.id, ok: true, value }) },
          (error: unknown) => { settle({ type: 'settle', id: message.id, ok: false, error: { message: messageOf(error) } }) },
        )
        return
      }
      if (!message.ok) {
        stop({
          kind: message.error?.name === 'OutputLimitError' ? 'output-limit' : 'exception',
          /* v8 ignore next -- a failed completion always carries its message */
          message: message.error?.message ?? 'restricted program failed',
        })
        return
      }
      finish({ output: output(run), ...message.value === undefined ? {} : { value: JSON.parse(message.value) as PtcJsonValue } }, true)
    }
    const budget = spec.timeoutMs
    const timer = setTimeout(() => {
      stop({ kind: 'timeout', message: `restricted program exceeded its ${String(budget)} ms budget` })
    }, budget)
    signal.addEventListener('abort', onAbort, { once: true })
    worker.on('message', onMessage)
    worker.once('error', onError)
    worker.once('exit', onExit)
    worker.postMessage({
      type: 'run',
      inspector: { description: INSPECT_DESCRIPTION, signatures: INSPECT_SIGNATURES },
      program,
      project,
      roots: initializers,
      ...spec.restricted.bootstrap === undefined ? {} : { bootstrap: spec.restricted.bootstrap },
      namespaces: spec.bindings.map(namespace => ({ global: namespace.global, members: Object.keys(namespace.functions) })),
      ...errorClass === undefined ? {} : { errorClass },
      memoryBytes: this.limits.memoryBytes,
      stackBytes: this.limits.stackBytes,
      maxOutputBytes: this.limits.maxOutputBytes,
    } satisfies RestrictedHostMessage)
    if (signal.aborted) onAbort()
    return run.result
  }

  /** Stop every run in flight with an abort and end every thread; later runs fail fast. */
  async dispose(): Promise<void> {
    this.disposed = true
    const idle = this.idle
    this.idle = undefined
    // The runtime aborts its live runs before disposing the engine, so this loop normally finds none.
    /* v8 ignore next 4 -- every run is aborted through the runtime's own signal first */
    for (const run of [...this.active.values()]) {
      run.controller.abort(new Error('restricted runtime disposed'))
      await run.result
    }
    if (idle !== undefined) await idle.terminate()
  }
}

/** Bindings by namespace and member. */
function index(bindings: readonly PtcBindingNamespace[]): ReadonlyMap<string, PtcBindingFunction> {
  return new Map(bindings.flatMap(
    namespace => Object.entries(namespace.functions).map(([member, fn]) => [key(namespace.global, member), fn]),
  ))
}
