/** Node PTC provider with uniform admission and configurable evaluation and process ownership. */
import z from '@deepseek-ai/schemastery'
import { Context } from '@deepseek-ai/cordis'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcProgramFormat, PtcRunRequest, PtcRunResult, PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-fs'
import { clampTimeout } from '@deepseek-ai/dsh-timeout'
import { resolveLaunch } from './launch.ts'
import { validateConfig } from './config.ts'
import { createExecution } from './execution.ts'
import { PolicyProcesses } from './policy-processes.ts'
import { RestrictedEngine } from './restricted-engine.ts'
import { validateBindings } from './bindings.ts'
import type { Config, ResolvedConfig } from './config.ts'
export type { Config } from './config.ts'
export type { LaunchConfig } from './launch.ts'

interface LiveRun { controller: AbortController; finished: Promise<void> }

/** Node execution under file policy, with optional owner-scoped retained memory, plus the restricted evaluation unit. */
export class NodePtcRuntime extends PtcRuntime {
  static inject = ['fs', 'subprocess', 'sandbox', 'sandboxPolicy']
  static Config: z<Config> = z.object({
    executionMode: z.union([z.const('per-call'), z.const('persistent-in-memory'), z.const('vm-script')]).default('per-call'),
    scriptPersistence: z.boolean().default(false),
    timeoutMs: z.number().default(120_000),
    maxTimeoutMs: z.number().default(600_000),
    maxOutputBytes: z.number().default(67_108_864),
    maxOldGenerationSizeMb: z.number().default(512),
    maxMessageBytes: z.number().default(134_217_728),
    maxPendingCalls: z.number().default(128),
    stopGraceMs: z.number().default(3_000),
    graceMs: z.number().default(3_000),
    restrictedMemoryBytes: z.number().default(268_435_456),
    restrictedStackBytes: z.number().default(1_048_576),
    checkRestrictedBodies: z.boolean().default(false),
    launch: z.union([
      z.object({ kind: z.const('node-script').required(), executable: z.string().required(), bootstrapPath: z.string() }),
      z.object({ kind: z.const('embedded').required(), executable: z.string().required() }),
    ]),
  })
  readonly language = 'typescript'
  readonly isolation = 'process'
  private readonly execution: ReturnType<typeof createExecution>
  private readonly processes: PolicyProcesses
  private readonly restricted: RestrictedEngine

  override get supportsRestricted(): boolean { return true }

  override get programFormat(): PtcProgramFormat { return this.execution.mode.format }
  override get retainsState(): boolean { return this.execution.mode.retainsState }
  override get executionInstructions(): string { return this.execution.mode.executionInstructions }
  private readonly config: ResolvedConfig
  private readonly live = new Set<LiveRun>()
  private disposed = false

  constructor(ctx: Context, config: Config) {
    super(ctx)
    this.config = { ...config, launch: resolveLaunch(config.launch) } as ResolvedConfig
    validateConfig(this.config)
    this.processes = new PolicyProcesses(ctx)
    this.execution = createExecution(ctx, this.config, this.processes, this.reportStateLoss)
    this.restricted = new RestrictedEngine(
      // The built entry is `lib/restricted-worker.js`; the source tree runs the TypeScript entry under type stripping.
      /* v8 ignore next -- built-lib.e2e.ts exercises the bundled provider */
      new URL(new URL(import.meta.url).pathname.endsWith('.ts') ? './restricted-worker.ts' : './restricted-worker.js', import.meta.url),
      {
        memoryBytes: this.config.restrictedMemoryBytes,
        stackBytes: this.config.restrictedStackBytes,
        maxOutputBytes: this.config.maxOutputBytes,
        maxOldGenerationSizeMb: this.config.maxOldGenerationSizeMb,
      },
    )
    ctx.effect(() => async () => {
      this.disposed = true
      const active = [...this.live]
      for (const run of active) run.controller.abort('runtime disposed')
      const results = await Promise.allSettled([this.execution.dispose(), this.restricted.dispose(), ...active.map(run => run.finished)])
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    }, 'Node ptc-runtime cleanup')
  }

  override get sandboxMode(): SandboxMode | undefined { return this.ctx.sandboxPolicy.defaultMode }

  override release(owner: object): Promise<void> {
    return this.execution.release(owner)
  }

  override get timeout(): { defaultMs: number; maxMs: number } {
    return { defaultMs: Math.min(this.config.timeoutMs, this.config.maxTimeoutMs), maxMs: this.config.maxTimeoutMs }
  }

  /**
   * Resolve directory, deadline and file policy for the selected execution mode.
   * @param request - Program, bindings, optional cwd/deadline, and resolved authority.
   * @returns Complete execution inputs with a capped numeric budget or an explicit null deadline.
   */
  resolve(request: PtcRunRequest): PtcRunSpec {
    if (this.disposed) {
      const source = this.retainsState ? 'persistent PTC' : 'ptc-runtime-node'
      throw new Error(`${source}: resolve after disposal`)
    }
    return request.restricted === undefined ? this.execution.resolve(request) : this.resolveRestricted(request)
  }

  /**
   * Resolve a restricted run: a numeric deadline capped by the deployment
   * maximum, validated bindings, and nothing else — a restricted program has
   * no cwd, state, or sandbox policy to resolve.
   */
  private resolveRestricted(request: PtcRunRequest): PtcRunSpec {
    const source = 'restricted PTC'
    if (request.cwd !== undefined || request.sandboxPolicy !== undefined) {
      throw new Error(`${source}: a restricted run takes no cwd or sandboxPolicy`)
    }
    if (request.timeoutMs === null) {
      throw new Error(`${source}: a restricted run requires a numeric timeoutMs`)
    }
    validateBindings(request)
    for (const namespace of request.bindings) {
      if (namespace.global.startsWith('__') || namespace.global === 'ToolCallError' || namespace.global in globalThis) {
        throw new Error(`${source}: reserved binding global ${namespace.global}`)
      }
      if ([namespace.global, ...Object.keys(namespace.functions)].some(name => name.includes('\u0001'))) {
        throw new Error(`${source}: binding names must not contain the U+0001 character`)
      }
    }
    // A state owner names retained memory a restricted guest never keeps.
    const { stateOwner: _owner, ...rest } = request
    void _owner
    const timeoutMs = clampTimeout(request.timeoutMs ?? this.config.timeoutMs, this.config.timeoutMs, this.config.maxTimeoutMs, `${source} timeoutMs`)
    if (this.config.checkRestrictedBodies && !request.restricted?.project) {
      rest.restricted = { ...request.restricted, project: { format: 'function-body' } }
    }
    return { ...rest, cwd: '', timeoutMs }
  }

  /**
   * Run a resolved program under the configured execution mode.
   * Session mode changes cancel admitted calls before process launch as well as active programs.
   * @param spec - Inputs returned by resolve for the configured mode.
   * @returns Logs, JSON completion or failure; retained processes remain until release or invalidation.
   */
  async run(spec: PtcRunSpec): Promise<PtcRunResult> {
    if (this.disposed) throw new Error('ptc-runtime-node: run after disposal')
    const controller = new AbortController()
    const completion = Promise.withResolvers<void>()
    const unregister = spec.sandboxPolicy === undefined ? undefined : this.processes.register(spec.sandboxPolicy, async () => {
      controller.abort(new Error('sandbox mode changed'))
      await completion.promise
    })
    const live = { controller, finished: completion.promise }
    this.live.add(live)
    try {
      await this.processes.wait(spec.sandboxPolicy?.sessionId)
      // Disposal can begin while a previous policy's process cleanup is pending.
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      if (this.disposed) throw new Error(`${this.retainsState ? 'persistent PTC' : 'ptc-runtime-node'}: run after disposal`)
      const signal = spec.signal === undefined ? controller.signal : AbortSignal.any([spec.signal, controller.signal])
      return spec.restricted === undefined
        ? await this.execution.run({ ...spec, signal })
        : await this.restricted.run({ ...spec, restricted: spec.restricted, signal, timeoutMs: spec.timeoutMs as number })
    } finally {
      unregister?.()
      this.live.delete(live)
      completion.resolve()
    }
  }
}

export default NodePtcRuntime
