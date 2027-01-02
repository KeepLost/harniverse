/**
 * Service Definition for the PTC execution capability seam that runs one model-written program against host async bindings.
 * Runtimes know nothing about tools or sessions; consumers own those concerns.
 * @module @deepseek-ai/dsh-ptc-runtime
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { PtcProgramFormat, PtcRunRequest, PtcRunResult, PtcRunSpec } from './types.ts'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'

export type {
  PtcBindingErrorClass,
  PtcBindingFunction,
  PtcBindingNamespace,
  PtcJsonValue,
  PtcOutput,
  PtcProgramFormat,
  PtcProject,
  PtcRestrictedRoot,
  PtcRestrictedRun,
  PtcRunFailure,
  PtcRunRequest,
  PtcRunResult,
  PtcRunSpec,
  PtcRunSandbox,
} from './types.ts'

export { PtcImage } from './image.ts'
export { PtcInspectableValue } from './inspectable-value.ts'

/**
 * Binding globals EVERY backend refuses because the program's namespace
 * owns the slot: `console`, `inspect`, and `Image` (the Node backend's log
 * capture and explicit-output selection globals), the Python-language
 * wrapper and module globals `__dsh_main__`/`__builtins__`/`__name__`, and
 * `__debug__`. One shared set — rather than each backend refusing only its
 * own slots — keeps the portability promise real: a namespace list valid on
 * one backend is valid on all, so a caller cannot pick a name that works on
 * Node and collides on Python (or vice versa). `__name__` et al. ARE
 * valid portable identifiers, so the identifier rule on
 * `PtcBindingNamespace.global` never rejects them — hence this explicit set.
 * (Error members differ: {@link DUNDER_MEMBER} refuses every dunder form
 * wholesale; binding globals refuse only the names listed here.) `__debug__`
 * is listed for a different reason than a collision: CPython compiles a bare
 * `__debug__` reference to the constant `True` and rejects any assignment to
 * the name at COMPILE time, so an injected global under that name is
 * unreachable from a Python program — accepted by validation, unusable on a
 * Python backend, which is exactly the split the shared set exists to prevent.
 */
export const RESERVED_BINDING_GLOBALS: ReadonlySet<string> = new Set([
  'console', 'inspect', 'Image',
  '__dsh_main__', '__builtins__', '__name__', '__debug__',
])

/**
 * `PtcBindingErrorClass.memberNameProperty` names EVERY backend refuses, as
 * one shared contract so a request valid on one backend is valid on all. The
 * JS `Error` exclusions (`name`, `message`, `stack`) and Python's
 * exception-protocol members (`args`, `with_traceback`, `add_note`) are
 * listed by name; dunder-form names (`__x__`, non-empty middle) are refused
 * wholesale — several are constrained CPython descriptors whose `setattr`
 * raises while constructing the rejection, and the exact set is an interpreter
 * version detail. Any other non-empty own property name is accepted everywhere.
 */
export const RESERVED_ERROR_MEMBERS: ReadonlySet<string> = new Set([
  'name', 'message', 'stack',
  'args', 'with_traceback', 'add_note',
])

/**
 * Dunder form (`__x__`, non-empty middle): object-protocol slots in Python,
 * refused as {@link RESERVED_ERROR_MEMBERS | error members} on every backend.
 */
export const DUNDER_MEMBER = /^__.+__$/

/**
 * Reserved words of every language the portable-identifier contract covers
 * (ECMAScript ∪ Python), refused as {@link PtcBindingNamespace.global} /
 * error-class names by all backends. The portable-identifier contract
 * promises a namespace list valid on one backend is valid on every backend; a
 * per-language check would let `lambda` pass the Node backend and fail a
 * Python one. Extending the seam with a new language means widening this
 * union (a breaking review of existing binding names, by design).
 */
export const PORTABLE_RESERVED_WORDS: ReadonlySet<string> = new Set([
  // ECMAScript reserved words and reserved-in-strict-mode names.
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package',
  'private', 'protected', 'public', 'arguments', 'eval',
  // Python 3.x keywords and soft keywords not already above ('type' and '_'
  // are soft keywords: legal names in practice, reserved here for safety).
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'def', 'del', 'elif', 'except', 'from',
  'global', 'is', 'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'match', 'type', '_',
])

declare module '@deepseek-ai/cordis' {
  interface Context {
    ptcRuntime: PtcRuntime
  }
  interface Events {
    /**
     * A previously usable retained environment is permanently closed to further runs. Emitted once per environment.
     * @mode emit
     * @param loss - Provider instance and the exact state owner of the closed environment.
     */
    'ptc-runtime/state-lost'(loss: { runtime: PtcRuntime; owner: object }): void
  }
}

/**
 * Registers one `ctx.ptcRuntime` implementation. Program, budget, abort, and substrate
 * failures resolve in {@link PtcRunResult}; only Service Definition contract misuse rejects. Implementations bridge
 * structured-cloneable bindings, materialize each declared namespace rejection
 * class, treat programs as hostile peers, isolate distinct state owners, and
 * terminate and await in-flight runs during disposal.
 */
export abstract class PtcRuntime extends Service {
  /**
   * The source language {@link run} expects `program` to be written in, as a
   * lowercase identifier. Informational, not gating — a consumer that
   * generates language-specific presentation (typed SDK stubs, usage
   * instructions) checks it and fails loud on a language it cannot present.
   * The shipped Node backend reports `'typescript'`.
   */
  abstract readonly language: string

  /**
   * The execution substrate, as a lowercase identifier. Informational, not
   * gating — a descriptor so deployments and diagnostics can tell backends
   * apart, not a security claim. Well-known values: `'worker-thread'`,
   * `'process'`, `'container'`.
   */
  abstract readonly isolation: string

  /** Source evaluation form, independent of whether the provider retains state for an owner. */
  get programFormat(): PtcProgramFormat { return 'function-body' }

  /** Whether this provider retains program memory across runs for the same stateOwner. */
  get retainsState(): boolean { return false }
  /** Whether `run` accepts a `restricted` request; a provider without it rejects one instead of falling back to general execution. */
  get supportsRestricted(): boolean { return false }

  /**
   * Emit state loss with this provider's identity, including when called through a Cordis service proxy.
   * @param owner - Exact state owner of the closed environment.
   */
  protected readonly reportStateLoss = (owner: object): void => {
    this.ctx.emit('ptc-runtime/state-lost', { runtime: this, owner })
  }

  /**
   * Release an owner's retained environment and await its execution resources.
   * Stateless providers have no retained resources to release.
   * @param owner - The exact object supplied as the request's state owner.
   * @returns Completion after all owned execution resources have been released.
   * @throws When managed resource cleanup fails.
   */
  release(owner: object): Promise<void> { void owner; return Promise.resolve() }

  /** Provider-owned program usage guidance for consumers to present alongside the source language. */
  get executionInstructions(): string { return '' }

  /** Deployment file-policy mode, or undefined for a provider without confinement support. */
  get sandboxMode(): SandboxMode | undefined { return undefined }

  /** Configured numeric elapsed-time defaults and cap, or undefined when per-call overrides are unsupported. */
  get timeout(): { defaultMs: number; maxMs: number } | undefined { return undefined }

  constructor(ctx: Context) {
    super(ctx, 'ptcRuntime')
  }

  /**
   * Resolve supported options and provider defaults before execution.
   * @param request - Program, bindings, cancellation and optional execution choices.
   * @returns Complete directory, deadline and supported authority for run.
   * @throws When an explicit choice is invalid or unsupported by this provider.
   */
  abstract resolve(request: PtcRunRequest): PtcRunSpec

  /**
   * Execute resolved inputs; program outcomes resolve as result fields.
   * @param spec - directory, deadline, program, bindings, cancellation and supported policy.
   * @returns Captured output and the execution outcome.
   */
  abstract run(spec: PtcRunSpec): Promise<PtcRunResult>
}

export default PtcRuntime

/** Shared by the restricted type environment, resident documentation and self-inspection. */
export const INSPECT_SIGNATURES = [
  'inspect<T>(value: T): Inspected<T>',
  'inspect<T extends unknown[]>(...values: T): { [K in keyof T]: Inspected<T[K]> }',
] as const

/** Public behavior of the synchronous restricted built-in. */
export const INSPECT_DESCRIPTION = 'Inside `run_code`, inspect is synchronous. Inspected<T> is a FunctionDeclaration for registered functions (including inspect), a ModuleDeclaration for modules, and T itself for declarations and other values. A standalone `inspect(...)` statement displays the results. Assign the result to keep it private. A standalone chain displays only its final value.'
