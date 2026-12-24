# 后台任务运行时

[English](jobs.md) | 中文

长时间运行的生产方、`ctx.jobs` 与任务控制命令共用的类型。[运行时 Agent Note](../../.agents/notes/implemented/architecture/2026-06-20-generic-long-running-tool-runtime.md) 负责设计；本页记录 [`packages/jobs/jobs/src/types.ts`](../../packages/jobs/jobs/src/types.ts) 中的确切字段和变体。

## ID 与状态

`JobId` 是按 `<kind>-N` 生成的[品牌化 id](core.md#branded-ids)。访问控制依赖拥有者授权，而非 id 的保密性。`JobKind` 派生自可合并扩展的 map；注册表将各个 kind 视为不透明的 id 命名空间。

```ts type-equiv
/**
 * Producer-defined job kinds. Plugins extend this map by declaration merging;
 * the registry treats every value as an opaque id namespace.
 */
interface JobKindMap {
  bash: 'bash'
  subagent: 'subagent'
}
```

`JobStatus` 为 `'running' | 'stopping' | 'completed' | 'killed' | 'failed'`；生产方特有的事实归入 `JobSnapshot.detail`。

## 生产方约定

`JobStart` 声明身份和启动器。运行时会在调用 `run()` 前完成预检，随后提交注册，不再执行可能失败的步骤。生产方拥有执行资源；运行时拥有身份、访问权限和生命周期状态。

```ts type-equiv
/**
 * Producer declaration passed to {@link JobRegistry.start}. The runtime
 * preflights access and cleanup before invoking {@link run}; the producer owns
 * execution resources while the runtime owns identity and lifecycle state.
 */
interface JobStart {
  /** Producer kind — also the id prefix (`bash`, `subagent`, …). */
  kind: JobKind
  /** One-line model-facing label (the command; the delegation description). */
  label: string
  /**
   * Optional UTF-8 byte cap for each complete model-facing completion notice or
   * output read, including controller status metadata.
   */
  outputLimitBytes?: number
  /**
   * Owning live agent. Access is fenced by its session id, and agent disposal
   * cancels and awaits the job. The instance must be the one currently
   * registered under its agent id. Omitting the owner creates an unowned job,
   * open to any caller until service disposal.
   */
  owner?: Agent
  /**
   * Start the work after preflight and synchronously return its hooks. Called
   * once; a throw leaves nothing registered, and the producer must clean up any
   * partially started resources.
   */
  run(): JobHooks
  /**
   * True for the record of a FOREGROUND command: a viewer follows it while
   * the tool call runs. It never counts against the active-job cap, is never
   * announced while it stays foreground, stays out of `job_list`, and is
   * retained after settlement so its complete output stays readable.
   * {@link JobRegistry.promote} turns it into an ordinary background job.
   */
  foreground?: true
  /** The tool call that started the job, so a viewer can link its card to it. */
  toolCall?: { callId: string }
  /** Working directory the job runs in. */
  cwd?: string
}
```

`JobHooks.done` 会在生产方释放其资源后 resolve，而不是仅在工作完成时 resolve。可选的 `readOutput` 用来区分会消费输出的流式任务和仅有最终输出的任务。可选的 `tapOutput` 是第二条不消费的游标：注册表用它填充自己保留的 ring，因此查看方的 `follow` 永远不会抢走模型 `read` 游标的输出。可选的 `outputStreams` 暴露完整输出，供分页读取与提取。

```ts type-equiv
/** Hooks through which the runtime controls and observes producer work. */
interface JobHooks {
  /**
   * Request termination. Must be synchronous, idempotent, and eventually settle
   * {@link done}; throws propagate. The optional reason is forwarded verbatim.
   */
  cancel(reason?: string): void
  /**
   * Resolves after the producer releases its resources, not merely when work
   * finishes. Must not reject; the runtime converts a rejection to `failed`.
   * If teardown cancellation throws, the runtime may force-fail only the
   * registry record without claiming that the work stopped.
   */
  done: Promise<JobOutcome>
  /**
   * Consume output produced since the previous call. The producer formats
   * truncation and spill notices. Absence marks a final-output-only job; each
   * job has one consuming cursor.
   */
  readOutput?(): string
  /**
   * Non-consuming pump: output produced since this pump's own previous call,
   * never touching the {@link readOutput} cursor. The registry feeds its
   * retained ring from it, so a viewer following the job never takes output
   * away from the model. Absent on a producer without a second cursor; a
   * producer whose handle publishes asynchronously returns `undefined` until
   * it has one — or for good when the handle never offers one — and the
   * registry then falls back to the consuming {@link readOutput}.
   */
  tapOutput?(): string | undefined
  /**
   * The complete-output streams for paged reads and extraction. Undefined
   * while the producer exposes none (a final-output-only job).
   */
  outputStreams?(): JobOutputStreams | undefined
}
```

```ts type-equiv
/** Terminal result supplied by a producer through {@link JobHooks.done}. */
interface JobOutcome {
  /** How the job ended: finished (`completed`), cancelled (`killed`), or broke (`failed`). */
  status: 'completed' | 'killed' | 'failed'
  /** Kind-specific detail rendered into status lines ('exit code: 3', 'max-tokens'). */
  detail?: string
  /** Final output for jobs without `readOutput`; stream jobs leave it unset. */
  output?: string
  /** Process exit code, when the producer's work ended by exiting. */
  exitCode?: number | null
  /** Signal name that ended the producer's work, when one did. */
  signal?: string | null
}
```

## 完整输出

收集了完整输出的生产方通过 `JobHooks.outputStreams` 将其暴露出来。`follow` 读取的保留 ring 有界且不消费；stream 则是完整记录，因此查看方可以从头分页读取，模型也可以将其提取为一个比 ring 存活得更久的文件。

```ts type-equiv
/** One decoded page of a job's complete output stream. */
interface JobOutputPage {
  /** The page's text; empty at or past the end of the stream. */
  text: string
  /** Whole-stream byte offset just past the page. */
  nextOffsetBytes: number
  /** Byte length of the complete stream at read time. */
  totalBytes: number
}
```

```ts type-equiv
/** Page-wise access to one complete output stream of a job. */
interface JobOutputStream {
  /** Byte length of the complete stream so far. */
  totalBytes(): number
  /**
   * Read one decoded page.
   * @param offsetBytes - whole-stream offset to start from.
   * @param maxBytes - page byte budget.
   * @returns the page, or null when the offset is no longer recoverable.
   */
  readPage(offsetBytes: number, maxBytes: number): Promise<JobOutputPage | null>
}
```

```ts type-equiv
/** A job's complete-output streams; a stream is present only when the producer collected it. */
interface JobOutputStreams {
  stdout?: JobOutputStream
  stderr?: JobOutputStream
}
```

```ts type-equiv
/** One page request against a job's complete output. */
interface JobOutputPageRequest {
  /** Which stream to page. */
  stream: 'stdout' | 'stderr'
  /** Whole-stream byte offset to start from. */
  offsetBytes: number
  /** Page byte budget. */
  maxBytes: number
}
```

```ts type-equiv
/** The text file an extraction wrote. */
interface JobExtraction {
  /** Absolute path of the extracted text file. */
  path: string
  /** Byte length of the file. */
  bytes: number
  /** Number of lines in the file. */
  lines: number
}
```

## 消费方视图

快照是每次新建的只读投影。`ownerSession` 携带用于授权的共享 `SessionId`；完成监听器则会另行收到用于生命周期清理的确切拥有者对象。另一个接口已经交付终止状态或承诺交付时，`reported` 会抑制完成通知；排空 owner 或服务的 teardown 取消同样计入。

```ts type-equiv
/**
 * A read-only projection of one job, safe to hand to listeners and tools —
 * a fresh object per call, never live registry state.
 */
interface JobSnapshot {
  /** The registry-issued id (`<kind>-N`). */
  id: JobId
  /** The producer kind the job was registered with. */
  kind: JobKind
  /** The producer-supplied one-line label. */
  label: string
  /** Producer-owned cap for complete model-facing notices and output reads. */
  outputLimitBytes?: number
  /**
   * Owner session id used for authorization and correlation; absent for
   * unowned jobs. Completion listeners receive the exact {@link Agent}
   * separately through {@link JobDoneListener}.
   */
  ownerSession?: SessionId
  /** Current lifecycle state. */
  status: JobStatus
  /** Kind-specific status detail, present once the producer supplied one (usually terminal). */
  detail?: string
  /** Epoch ms when the job was registered. */
  startedAt: number
  /** Epoch ms when the job settled; absent while `running`/`stopping`. */
  finishedAt?: number
  /**
   * True when a kill, read, wait, or teardown cancel has reported or committed
   * to report the terminal state. Completion reporters suppress redundant
   * notices when set. Teardown claims it because the owner or service being
   * destroyed leaves no reader: a reporter that opens a turn on notice would
   * otherwise spend a model request per teardown layer.
   */
  reported: boolean
  /** True while the job is a foreground command's record (see {@link JobStart.foreground}). */
  foreground?: true
  /** The tool call that started the job. */
  toolCall?: { callId: string }
  /** Working directory the job runs in. */
  cwd?: string
  /** Process exit code recorded at settlement, when the producer's work ended by exiting. */
  exitCode?: number | null
  /** Signal name recorded at settlement, when one ended the producer's work. */
  signal?: string | null
}
```

```ts type-equiv
/** Output and post-read state returned by {@link JobRegistry.read}. */
interface JobRead {
  /**
   * Stream kinds: the consuming delta since the previous read. Final-output
   * kinds: empty while live, the terminal {@link JobOutcome.output} (or
   * empty) once settled — idempotent, never consumed.
   */
  text: string
  /** The job's state at read time. */
  snapshot: JobSnapshot
  /** Output the job has produced so far, in ring units, including what the ring no longer retains; absent for a final-output-only job. */
  emittedChars?: number
}
```

## 服务行为

抽象的 [`JobRegistry`](../../packages/jobs/jobs/src/index.ts) Service Definition 规定原子 `start`、限定调用方作用域的 `get` 和 `list`、`read`、不消费的 `follow`、`kill`、有界 `wait`、故障隔离的 `onJobDone` 与 `onJobsChanged` 监听器，以及 `attachController` 何时可用。有三个操作服务于完整输出与前台生命周期：`promote` 在同一 id 下把前台记录转为普通后台任务，`readOutputPage` 在不触碰任何读取游标的前提下读取一页完整输出 stream，`extractOutput` 经终端重放归一化把完整输出写入运行临时目录中的一个私有文本文件。[`LocalJobRegistry`](../../packages/jobs/jobs-local/src/index.ts) 是其进程局部 Service Provider。授权会比较拥有者会话；拥有者清理与准入会使用确切的已注册 `Agent` 实例。本地 Service Provider 的 `maxConcurrentJobsPerOwner` 配置必须是正的安全整数，默认值为 `10`；它按确切 owner 统计 `running` 与 `stopping` 记录，所有无 owner 任务共享一个服务级桶，并在生产方终止结算后释放容量。Service Definition 约定见 [`dsh-jobs`](../../packages/jobs/jobs/README.md)，注册表生命周期与准入策略见 [`dsh-jobs-local`](../../packages/jobs/jobs-local/README.md)，面向模型的 Consumer 见 [`dsh-tool-jobs`](../../packages/jobs/tool-jobs/README.md)。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxjobs--jobregistry-abstract-seam"></a>

### `ctx.jobs` — `JobRegistry` (abstract seam)

Abstract background job registry. Subclass, implement the abstract methods, and load the subclass as a plugin — it registers as `ctx.jobs` (one implementation per context; loading a second throws, which is cordis' standard duplicate-service behavior).

Implementations must honor these semantics:

- Registrations outlive producer and controller fibers. Owner and service disposal cancel live work and await compliant producers; a throwing teardown cancel force-fails only the record. Teardown cancellation also marks the record reported, because a record its owner is being destroyed for has no reader left.
- Owned-job access is fenced by the owner's session id. Ids are predictable, so authorization — not secrecy — is the boundary.
- Settlement is first-wins: one terminal record, released waiters, and one round of contained listener notification, even against a late producer outcome. Completion is announced last, after the record is committed and every other observer of the settlement has seen it, because a reporter may open a model turn synchronously.
- Output has one consuming cursor per producer. A producer with a JobHooks.tapOutput pump feeds the retained ring from that tap, so read serves the model at its own ring cursor and a viewer's follow never takes output away from it; a producer without a tap is never pumped for a viewer, and its ring holds only what the model has read. Ring offsets are string units, whatever their wire names say.
- A JobStart.foreground start is exempt from any active-job cap, is not announced while it stays foreground, and is retained after settlement under a bounded per-owner cap; promote restores the ordinary semantics under the same id.
- start refuses work while no attached job controller serves the spec's owner, so a producer cannot start work that owner cannot collect or stop. One registry serves every composition in the process, so this question — and completion-listener delivery — is owner-relative rather than process-wide: registrations made from an unscoped context serve every owner, and registrations made under an agent composition's scope serve exactly the agents composed under it.

```ts cordis-catalog
/**
 * Preflight access, validation, owner cleanup, and implementation-owned
 * admission before starting and atomically registering work. Any preflight
 * rejection leaves no job id or execution resource. A throwing starter
 * leaves nothing registered; after it returns, registration cannot fail.
 * Settlement records the outcome, notifies listeners, and releases waiters.
 * @param spec - job identity, owner, and synchronous starter.
 * @returns the registry-issued `<kind>-N` id.
 */
abstract start(spec: JobStart): JobId

/**
 * List caller-owned and unowned jobs in registration order without exposing
 * another session's labels.
 * @param caller - reading agent; a non-agent caller sees only unowned jobs.
 * @returns fresh snapshots.
 */
abstract list(caller?: Agent): JobSnapshot[]

/**
 * Return a non-consuming snapshot without changing its read cursor or notice
 * state. Throws for an unknown or foreign job.
 * @param id - job to look up.
 * @param caller - reading agent checked against the owner.
 * @returns a fresh snapshot.
 */
abstract get(id: JobId, caller?: Agent): JobSnapshot

/**
 * Read the next stream delta, or the idempotent final output after settlement.
 * A producer with a {@link JobHooks.tapOutput} pump serves the delta from
 * the retained ring at the model's own cursor, so a viewer's
 * {@link follow} never takes output away from the model. When that cursor
 * slid before the ring's retained window, the delta is the retained text
 * followed on its own line by the notice `[some output was dropped from
 * memory; the complete output can be extracted to a file with job_output
 * (extract: true)]`, unless the text already carries a producer's loss
 * notice. A terminal read marks the job reported. Throws for an unknown or
 * foreign job.
 * @param id - job to read.
 * @param caller - reading agent checked against the owner.
 * @returns output text, the post-read snapshot, and for a stream job the output produced so far.
 */
abstract read(id: JobId, caller?: Agent): JobRead

/**
 * Non-consumingly read one job's retained output ring. A tap producer's
 * ring is pumped first; a producer without a tap is never pumped here, so
 * the ring holds only what the model has read. Never marks the job
 * reported and never disturbs the model's consuming {@link read} cursor;
 * ideal for a human live viewer. Throws for an unknown or foreign job.
 * @param id - job to follow.
 * @param offsetBytes - ring offset to read from (default 0, the start).
 * @param caller - following agent checked against the owner.
 * @returns the ring window, the next offset, and the snapshot.
 */
abstract follow(id: JobId, offsetBytes?: number, caller?: Agent): JobFollow

/**
 * Request cancellation, then mark the job stopping and reported unless the
 * caller passes `{ reported: false }` (a human stop: the ordinary
 * completion notice still flows). A producer throw propagates without
 * changing job state. Throws for an unknown or foreign job.
 * @param id - job to cancel.
 * @param caller - killing agent checked against the owner.
 * @param options - optional reason and report-claim override.
 * @returns `requested` for live work, otherwise `already-finished`.
 */
abstract kill(id: JobId, caller?: Agent, options?: JobKillOptions): 'requested' | 'already-finished'

/**
 * Wait for settlement or timeout without cancelling the job. Caller abort
 * rejects only while the job is live; after settlement the terminal
 * snapshot wins so a notice suppressed for this waiter is still delivered.
 * Throws for invalid, unknown, or foreign input.
 * @param id - job to wait for.
 * @param timeoutMs - positive finite wait bound in milliseconds.
 * @param caller - waiting agent checked against the owner.
 * @param signal - optional cancellation of the wait itself.
 * @returns snapshot at settlement or timeout.
 */
abstract wait(id: JobId, timeoutMs: number, caller?: Agent, signal?: AbortSignal): Promise<JobSnapshot>

/**
 * Register an effect-scoped completion listener. It receives the settlements
 * of the owners its registering context's scope covers; each listener is
 * contained; returned promises are observed but not awaited. No listener runs
 * after service disposal.
 * @param listener - receives each terminal snapshot and its exact owner.
 * @returns disposer that unregisters the listener.
 */
abstract onJobDone(listener: JobDoneListener): () => void

/**
 * Register an effect-scoped observer of visible-set changes. It fires after
 * every commit that changes what {@link list} returns for that owner —
 * registration, every stopping transition (including the one teardown
 * performs before it awaits a slow producer), settlement, promotion, the
 * retention removal of a settled foreground record, owner-disposal
 * removal, and the emptying that service disposal commits — so an observer
 * re-reads rather than accumulating deltas.
 *
 * Delivery is owner-relative on the same terms as {@link onJobDone}: an
 * observer registered from an unscoped context — a host composition's own
 * carrier — sees every owner, while one registered under an agent
 * composition's scope sees exactly the agents composed under it.
 *
 * This is not a superset of {@link onJobDone}: that one delivers the terminal
 * record under first-wins semantics a job controller couples to notice
 * delivery, while this one carries no delivery meaning and marks nothing
 * reported. Listeners are contained and never awaited.
 * @param listener - receives the owner whose visible set changed, or
 *   `undefined` when an unowned job changed and every caller's set did.
 * @returns disposer that unregisters the listener.
 */
abstract onJobsChanged(listener: JobsChangedListener): () => void

/**
 * Attach an effect-scoped controller that can read and stop jobs. It serves the
 * owners its registering context's scope covers, and {@link start} refuses an
 * owner no attached controller serves.
 * @param name - diagnostic label; duplicate names remain independent.
 * @returns disposer that detaches this controller.
 */
abstract attachController(name: string): () => void

/**
 * Turn a foreground job into an ordinary background job under the same id:
 * from then on it counts against the active-job cap, announces its
 * completion when it settles, and is no longer subject to foreground
 * retention. Idempotent. Throws for an unknown or foreign job.
 * @param id - the foreground job to promote.
 * @param caller - requesting agent checked against the owner.
 */
abstract promote(id: JobId, caller?: Agent): void

/**
 * Read one page of a job's COMPLETE output stream — what the producer
 * spilled plus what it still holds — without touching any read cursor or
 * notice state. Throws for an unknown or foreign job, a job without paged
 * output, an invalid request, or an offset that is no longer recoverable.
 * @param id - job to page.
 * @param caller - reading agent checked against the owner.
 * @param request - stream, offset, and byte budget.
 * @returns the decoded page.
 */
abstract readOutputPage(id: JobId, caller: Agent | undefined, request: JobOutputPageRequest): Promise<JobOutputPage>

/**
 * Write the job's COMPLETE output so far — stdout, then stderr behind a
 * `[stderr]` line when it holds bytes — through terminal-replay
 * normalization (a carriage-return redraw keeps only its final frame, ANSI
 * escape sequences are dropped, backspaces are resolved) to one private
 * text file in the run temp directory. Leaves every read cursor untouched,
 * so it works on a running job and may repeat. Throws for an unknown or
 * foreign job, a job without paged stdout, or a failed write.
 * @param id - job to extract.
 * @param caller - requesting agent checked against the owner.
 * @param signal - aborts the extraction and removes the partial file.
 * @returns the written file's path, byte length, and line count.
 */
abstract extractOutput(id: JobId, caller: Agent | undefined, signal?: AbortSignal): Promise<JobExtraction>
```

Types: [Agent](core.md)

Source: [`packages/jobs/jobs/src/index.ts:80`](../../packages/jobs/jobs/src/index.ts)
<!-- END GENERATED cordis-surface -->
