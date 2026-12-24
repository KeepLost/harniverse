/**
 * Service Definition for the `ctx.shell` capability seam, covering foreground commands and background process
 * handles. Job ids, ownership, polling, and notices belong to
 * `@deepseek-ai/dsh-jobs`, keeping executors independent of sessions.
 * @module @deepseek-ai/dsh-shell
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { ShellBackendSelection } from './backend.ts'
import type { ShellExecRequest, ShellExecSpec, ShellProcess, ShellRunResult, ShellTimeoutLimits } from './types.ts'

/**
 * Settings namespace of this capability, owned here rather than by either
 * executor family because it names the capability, not an implementation: a
 * host composes exactly one provider of `ctx.shell` (the win32 layer swaps the
 * POSIX rows for the pwsh ones, and mounting both fails loud on a duplicate
 * service registration), so the providers share one namespace without ever
 * registering it twice, and a settings document carried between platforms
 * keeps resolving on both.
 */
export const SHELL_SETTINGS_NAMESPACE = settingsNamespace('shell')

export { DSH_ENV_PREFIX } from './types.ts'
export type {
  ShellExecRequest,
  ShellExecSpec,
  ShellOutputStream,
  ShellOutputStreams,
  ShellProcess,
  ShellProcessRead,
  ShellProcessStatus,
  ShellRunResult,
  ShellSandboxInfo,
  ShellTimeoutLimits,
  CollectedOutput,
  DshEnvironment,
  DshEnvironmentKey,
} from './types.ts'
export { parseExitStatus } from './render.ts'
export type { ParsedExitStatus } from './render.ts'
export {
  commandShellArgv,
  defaultCommandShellPath,
  defaultInteractiveShell,
  defaultShellName,
  isZshShell,
} from './platform.ts'
export { resolveRegistryDefaultStack, resolveShellBackend, SHELL_BACKEND_ENV, SHELL_DEFAULT_PATH_ENV } from './backend.ts'
export type {
  ShellBackendPreference,
  ShellBackendSelection,
} from './backend.ts'
export {
  BUILTIN_POSIX_ID,
  BUILTIN_PWSH_ID,
  builtinRegistryEntries,
  classifyShellDialect,
  LEGACY_BASH_FAMILY_ID,
  PLATFORM_DEFAULT_ID,
  registryEntryIndex,
  RESERVED_ENTRY_IDS,
  resolveEffectiveShell,
  shellFactText,
} from './registry.ts'
export type {
  EffectiveShell,
  ResolveEffectiveShellInput,
  ShellDialectClass,
  ShellEntryStatus,
  ShellRegistryDocument,
  ShellRegistryEntry,
} from './registry.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    shell: ShellExecutor
  }
}

/**
 * Abstract POSIX shell execution service. Subclass, implement the abstract methods,
 * and load the subclass as a plugin — it registers as `ctx.shell` (one
 * implementation per context; loading a second throws, which is cordis'
 * standard duplicate-service behavior).
 *
 * Implementations must honor these semantics:
 * - {@link run} rejects only for infrastructure failures. Nonzero exits,
 *   timeout kills, and abort kills resolve with a {@link ShellRunResult}.
 * - {@link start} returns immediately; no timeout applies to background
 *   processes. `done` settles at process close and never rejects; spawn
 *   failures settle as `killed` with the error on stderr.
 * - {@link ShellProcess.readOutput} is incremental: consecutive reads never
 *   repeat output. Lossy reads report truncation and available spill files.
 * - A still-running background process is stopped and awaited when its
 *   owning composition tears down. With the subprocess seam that
 *   boundary is `ctx.subprocess` disposal, so a background process survives
 *   an executor-only reload.
 */
export abstract class ShellExecutor extends Service {
  constructor(ctx: Context) {
    super(ctx, 'shell')
  }

  /**
   * The sandbox mode this executor applies by default, or `undefined` when it
   * does not sandbox commands.
   * @returns the configured default sandbox mode, when supported.
   */
  get sandboxMode(): SandboxMode | undefined {
    return undefined
  }

  /**
   * Live foreground timeout limits this executor applies, or `undefined` when
   * the executor does not report them. A stand-in executor that does not
   * extend this class may lack the member altogether.
   * @param _family - optional shell family for multi-family routers; single-family executors ignore it.
   * @returns the live default and maximum timeout in milliseconds, when reported.
   */
  timeoutLimits(_family?: ShellBackendSelection): ShellTimeoutLimits | undefined {
    return undefined
  }

  /**
   * Apply implementation-owned defaults and caps to a request before execution.
   * @param request - the caller's request; omitted fields get this
   *   implementation's defaults, capped fields are clamped.
   * @returns the fully-specified spec to hand to {@link run}/{@link start}.
   */
  abstract resolve(request: ShellExecRequest): ShellExecSpec

  /**
   * Run a command in the foreground; resolves when it finishes.
   * @param spec - a resolved spec from {@link resolve}, never a raw request.
   * @returns the outcome; nonzero exits, timeout kills, and abort kills
   *   resolve with a descriptive result rather than reject.
   */
  abstract run(spec: ShellExecSpec): Promise<ShellRunResult>

  /**
   * Prepare a background process and publish its handle after provider setup.
   * @param spec - a resolved spec from {@link resolve}, never a raw request.
   * @returns the live process handle (reads, kill, quiescence promise).
   */
  abstract start(spec: ShellExecSpec): ShellProcess | Promise<ShellProcess>
}

export default ShellExecutor
