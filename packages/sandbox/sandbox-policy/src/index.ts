/**
 * The sandbox POLICY home (`ctx.sandboxPolicy`): the single owner of the
 * deployment's sandbox fallbacks plus per-session resolution: the file-effect
 * {@link SandboxMode}, the `workspace-write` root, and the override kit (the
 * `sandbox/mode` event, its fold, and its write path, from `./session-mode.ts`).
 * Before each agent request, the owner also contributes the resolved policy to
 * the cache-safe runtime-context snapshot. The agent loop logs that snapshot as
 * model history, so replay reconstructs the same mode and root the enforcing
 * consumers resolve without rewriting the stable system prompt.
 *
 * Enforcing filesystem, one-shot bash, and terminal backends read the SAME
 * resolved policy here. The context describes that policy without inventorying
 * capabilities, while each backend retains its own enforcement dialect and each
 * tool owns its operation-specific denial and escalation guidance. The service
 * reads session state once at each operation boundary; executors and providers
 * remain session-free.
 *
 * @module @deepseek-ai/dsh-sandbox-policy
 */

import { isAbsolute } from 'node:path'
import { resolve as resolvePath } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { canonicalPath, type SandboxExecutionPolicy, type SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-system-prompt'
// Type-only: make `ctx.get('workingDirectory')` resolve to the effective-directory
// service when composed — the workspace-write root follows that directory
// opportunistically (the documented `ctx.get` pattern), never as a hard dep.
import type {} from '@deepseek-ai/dsh-working-directory'

import { SANDBOX_MODES } from './session-mode.ts'

export { SANDBOX_MODES, effectiveSandboxMode, setSandboxMode } from './session-mode.ts'

/** Resolve filesystem identity before lexical normalization can erase symlink-sensitive components. */
function resolveWorkspaceRoot(path: string): string {
  return resolvePath(canonicalPath(path))
}

/**
 * Validate and detach the configured extra writable directories. They stay in
 * their execution-world spelling here: a local host must not canonicalize a
 * remote path. The enforcing host validates each physical directory before granting.
 * @param roots - the configured extra roots, or the empty schema default.
 * @returns a frozen copy, or `undefined` when no extra grant exists.
 */
function resolveAdditionalWritableRoots(roots: readonly string[] | undefined): readonly string[] | undefined {
  if (roots === undefined || roots.length === 0) return undefined
  for (const root of roots) {
    if (!isAbsolute(root) || root.includes('\0')) {
      throw new Error('sandbox-policy: additionalWritableRoots entries must be absolute execution-world paths')
    }
  }
  return Object.freeze([...new Set(roots)])
}

/** Render the policy without claiming which capabilities are mounted. */
function renderPolicyContext(policy: SandboxExecutionPolicy): string {
  switch (policy.mode) {
    case 'read-only':
      return 'Current DSH file policy: read-only. Any available operation enforced by the DSH file sandbox cannot modify files in the standing mode. Do not refuse a required modification from this policy alone: try an available tool normally and follow any denial and escalation guidance it returns.'
    case 'workspace-write': {
      const additional = policy.additionalWritableRoots
      const extra = additional === undefined
        ? ''
        : ` Additional writable directories: ${JSON.stringify(additional)}. On Windows, these additional grants apply to file tools only, not sandboxed processes.`
      return `Current DSH file policy: workspace-write. Any available operation enforced by the DSH file sandbox may modify files under the session workspace: ${JSON.stringify(policy.workspaceRoot)}.${extra} Some platform temporary areas may also be writable.`
    }
    case 'danger-full-access':
      return 'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.'
    /* v8 ignore next 4 -- SandboxMode is a typed same-process closed union; this branch is only the static exhaustiveness guard. */
    default: {
      const mode: never = policy.mode
      throw new Error(`unreachable sandbox mode: ${String(mode)}`)
    }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    sandboxPolicy: SandboxPolicyService
  }
}

/**
 * Plugin config: the deployment's sandbox default. All optional — `Config`
 * supplies the defaults (`mode: 'read-only'` is the fail-safe default; a
 * deployment that wants a workspace-writable agent opts in explicitly). The
 * runner choice is NOT here (it is the `ctx.sandbox` provider's config), nor
 * is any per-family knob: this is the one shared policy home.
 */
export interface Config {
  /** File-sandbox mode a session starts from (default: `read-only`). */
  mode?: SandboxMode
  /**
   * Fallback root for agentless calls and sessions without a cwd (default:
   * `process.cwd()`). Normal agent calls use their session cwd instead.
   */
  workspaceRoot?: string
  /**
   * Extra directories every `workspace-write` policy may also write under
   * (default: none). Entries stay in their execution-world spelling; the
   * enforcing host validates each physical directory before granting.
   */
  additionalWritableRoots?: string[]
}

/** Inputs that select the sandbox policy for one capability call. */
export interface SandboxPolicyRequest {
  /** Calling session; its immutable cwd becomes the workspace boundary. */
  session?: Session
  /** Explicit approved mode override, which outranks the enclosing execution and session policy. */
  mode?: SandboxMode
  /** Token of the enclosing execution whose registered escalation mode applies to this nested call. */
  parent?: symbol
}

/** The earliest mode in {@link SANDBOX_MODES} order among the arguments. */
function narrowestMode(first: SandboxMode, ...others: readonly SandboxMode[]): SandboxMode {
  return others.reduce(
    (strictest, mode) => SANDBOX_MODES.indexOf(mode) < SANDBOX_MODES.indexOf(strictest) ? mode : strictest,
    first,
  )
}

/**
 * The sandbox-policy service (`ctx.sandboxPolicy`). Owns the deployment
 * default mode, fallback workspace root, transient execution-scoped escalation
 * grants ({@link registerExecutionMode}), and current request-time policy
 * section. Tool layers call {@link resolve} for each execution so a session's
 * mode log and immutable cwd travel together to every enforcing capability.
 */
export class SandboxPolicyService extends Service {
  // Inline schema call: the config catalog walks `static Config` statically.
  static Config: z<Config> = z.object({
    mode: z.union(['read-only', 'workspace-write', 'danger-full-access'] as const).default('read-only'),
    // No schema default: process.cwd() is resolved in the constructor so the
    // stored root is always absolute regardless of how it was supplied.
    workspaceRoot: z.string(),
    additionalWritableRoots: z.array(z.string()).default([]),
  })

  /** The deployment default mode — the fallback beneath a session override. */
  readonly defaultMode: SandboxMode
  /** The absolute `workspace-write` fallback root for calls without a session cwd. */
  readonly workspaceRoot: string
  /** The frozen extra writable directories shared by every resolved policy, or `undefined` for none. */
  readonly additionalWritableRoots: readonly string[] | undefined
  /** Independently owned grants for each live Session; never restored from its log. */
  private readonly writableRootRegistrations = new WeakMap<Session, Map<symbol, string>>()
  private readonly limits = new Map<symbol, SandboxMode>()
  /** Escalation modes approved for one enclosing execution each; a token's entry lives only until that execution releases it. */
  private readonly executionModeOverrides = new Map<symbol, SandboxMode>()
  constructor(ctx: Context, config: Config) {
    super(ctx, 'sandboxPolicy')
    // schemastery (static Config) already filled `mode`; the cast records that
    // runtime fact. `workspaceRoot` has NO schema default, so its fallback to
    // the process cwd is real branching, resolved absolute either way.
    this.defaultMode = config.mode as SandboxMode
    this.workspaceRoot = resolveWorkspaceRoot(config.workspaceRoot ?? process.cwd())
    this.additionalWritableRoots = resolveAdditionalWritableRoots(config.additionalWritableRoots)

    ctx.inject(['systemPrompt'], (scope: Context) => {
      scope.systemPrompt.context({
        name: 'sandbox:policy',
        order: 110,
        text: (context) => {
          const session = context.agent?.session
          return session === undefined
            ? ''
            : renderPolicyContext(this.resolve({ session }))
        },
      })
    })
  }

  /**
   * Cap this instance's future resolutions at workspace-write, preserving read-only sessions.
   * @returns the caller-owned disposer; concurrent limits remain in force.
   */
  limitWrites(): () => void {
    return this.limitMode('workspace-write')
  }

  /**
   * Cap this instance's future resolutions at one mode, so no session, explicit
   * override or delegated child resolves wider; a narrower standing or requested
   * mode stays as it is.
   * @param mode - the widest mode any later resolution may return.
   * @returns the caller-owned disposer; the strictest concurrent limit wins.
   */
  limitMode(mode: SandboxMode): () => void {
    const key = Symbol()
    const dispose = this.ctx.effect(() => {
      this.limits.set(key, mode)
      return () => { this.limits.delete(key) }
    }, 'sandboxPolicy.limitMode()')
    return () => { void dispose() }
  }

  /** The strictest active instance limit, or `undefined` when none is registered. */
  private limitFor(): SandboxMode | undefined {
    let strictest: SandboxMode | undefined
    for (const limit of this.limits.values()) strictest = strictest === undefined ? limit : narrowestMode(strictest, limit)
    return strictest
  }

  /**
   * Scope an approved sandbox escalation to one enclosing execution, so the
   * nested calls it makes resolve the approved mode without asking again.
   * The grant is never persisted, never changes the session's standing mode,
   * and never reaches another session, a later execution, or a subagent.
   * Instance limits ({@link limitMode}) still cap every resolution under it.
   * @param token - the enclosing execution's identity, passed by its nested calls as `parent`.
   * @param mode - the approved sandbox mode for the duration of that execution.
   * @returns the disposer that removes the grant; call it when the execution settles.
   */
  registerExecutionMode(token: symbol, mode: SandboxMode): () => void {
    this.executionModeOverrides.set(token, mode)
    return () => { this.executionModeOverrides.delete(token) }
  }

  /**
   * Resolve the complete policy for one capability call. An approved explicit
   * mode outranks the enclosing execution's registered escalation ({@link registerExecutionMode}),
   * which outranks the session's last `sandbox/mode` event, which outranks the
   * deployment default; an active instance limit caps the result. The session's effective working directory — its last
   * logged `working-directory/change`, else its header cwd — is its
   * workspace-write boundary, so a directory change moves the root with it
   * while already-running operations and processes keep the policy they
   * resolved. The configured root is the fallback for agentless calls and
   * sessions without a cwd, except in a remote execution world, where no host
   * root exists and a call without a session cwd fails instead. Configured
   * extra roots and this Session's active registrations are snapshotted
   * together.
   * @param request - optional session, approved mode override, and enclosing execution token.
   * @returns the fully resolved per-call mode and absolute workspace root.
   */
  resolve(request: SandboxPolicyRequest = {}): SandboxExecutionPolicy {
    const { session } = request
    if (session?.header.cwd === undefined && this.ctx.get('subprocess')?.locality === 'remote') {
      throw new Error(
        'sandbox-policy: a remote execution world requires a session working directory (host roots do not exist there)',
      )
    }
    const registrations = session === undefined ? undefined : this.writableRootRegistrations.get(session)
    const additionalWritableRoots = registrations === undefined
      ? this.additionalWritableRoots
      : resolveAdditionalWritableRoots([...(this.additionalWritableRoots ?? []), ...registrations.values()])
    const standing = (session === undefined ? undefined : this.overrideOf(session)) ?? this.defaultMode
    const enclosing = request.parent === undefined ? undefined : this.executionModeOverrides.get(request.parent)
    const mode = request.mode ?? enclosing ?? standing
    const limit = this.limitFor()
    const directory = session === undefined
      ? undefined
      : this.ctx.get('workingDirectory')?.directoryOf(session) ?? session.header.cwd
    return {
      mode: limit === undefined ? mode : narrowestMode(limit, standing, mode),
      workspaceRoot: resolveWorkspaceRoot(directory ?? this.workspaceRoot),
      ...additionalWritableRoots === undefined ? {} : { additionalWritableRoots },
      ...session === undefined ? {} : { sessionId: session.id },
    }
  }

  /**
   * Permit writes under one directory in this Session's future workspace-write
   * operations. The calling context owns the effect; disposal removes only this
   * registration. Other grants to the directory remain effective. Existing
   * operations and persistent processes retain their resolved permissions.
   * Grants are runtime-only and must be registered again after resume or fork.
   * On Windows the grants authorize extra directories only through the fs
   * `write`/`edit` tool checks; the process provider refuses additional roots,
   * and no per-directory SIDs or ACL entries are mutated.
   * @param session - exact live Session receiving the grant; other Sessions and agentless calls are unaffected.
   * @param directory - absolute execution-world directory; the enforcing host checks existence and rejects symlinked grants.
   * @returns the exact Cordis effect disposer for this registration.
   * @throws when the directory is relative or contains a NUL byte.
   */
  registerWritableRoot(session: Session, directory: string): () => void {
    resolveAdditionalWritableRoots([directory])
    const dispose = this.ctx.effect(() => {
      let registrations = this.writableRootRegistrations.get(session)
      if (registrations === undefined) {
        registrations = new Map()
        this.writableRootRegistrations.set(session, registrations)
      }
      const key = Symbol()
      registrations.set(key, directory)
      return () => {
        registrations.delete(key)
        if (registrations.size === 0) this.writableRootRegistrations.delete(session)
      }
    }, 'sandboxPolicy.registerWritableRoot()')
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous cleanup preserves the exact Cordis effect disposer
    return dispose
  }

  /**
   * Read the session override without applying the deployment default.
   * @param session - session whose log supplies the override.
   * @returns the last logged mode, or `undefined` without one.
   */
  overrideOf(session: Session): SandboxMode | undefined {
    const event = session.latestEvent(['sandbox/mode'])
    return event?.type === 'sandbox/mode' ? event.data.mode : undefined
  }
}

export default SandboxPolicyService
