# @deepseek-ai/dsh-bash-local

English | [中文](README.zh.md)

Local Service Provider for the `@deepseek-ai/dsh-shell` executor seam over the [`@deepseek-ai/dsh-subprocess`](../../subprocess/subprocess/README.md) service: `LocalBashExecutor` spawns the host's default POSIX shell (`/bin/zsh -c <command>` on macOS, `bash -c <command>` elsewhere) per call as a managed process group through `ctx.subprocess`, and owns command defaulting and caps, timeout/cancel classification, the model-friendly terminal environment, and the model-facing stdout/stderr merge for background reads. Group mechanics (bounded spill-backed output, the ambient environment, kill escalation, disposal) are the subprocess service's.

The package root exports the default and named `LocalBashExecutor` plugin plus its `Config`.

## Config

```yaml
- id: bash
  name: '@deepseek-ai/dsh-bash-local'
  config:
    cwd: /path/to/workspace   # default: process.cwd()
    timeoutMs: 60000           # default foreground timeout
    maxTimeoutMs: 600000       # cap for per-call overrides
    maxOutputBytes: 64000      # per-stream in-memory cap; overflow spills to disk
    maxSpillBytes: 67108864    # per-stream cap for ONE spill file; a longer stream rolls to further files
    graceMs: 3000              # kill escalation and post-exit pipe-drain grace
```

## Behavior

- **Spawn per call, no shell state** — every call is a fresh command-shell process. macOS uses `/bin/zsh -c`; other POSIX hosts use `bash -c`. The shell receives no persistent state from another call.
- **The composition entry is a layer, not the last word** — when a settings provider is composed, this executor registers the capability's [`bash` namespace](../shell/README.md) with the entry above as its base, so a user section in `settings.yaml` layers over it and the next command runs with the new budgets. Values the schema cannot judge (positive and finite, the `graceMs` timer bound) are refused at the write, leaving the running executor on its last good section; without a provider, or after one detaches, the composition entry is what runs.
- **Host workdir fallbacks end at the host** — `resolve()` fills a missing `workdir` from `config.cwd` (else `process.cwd()`) only in a local execution world; when the mounted subprocess provider declares `locality: 'remote'`, a request without its own workdir fails instead, because no host directory names a directory in that world.
- **Configured budgets over managed groups** — `resolve()` fills `workdir`/`timeoutMs`/`stdoutMaxBytes` from config, `timeoutLimits()` exposes `{ defaultMs: config.timeoutMs, maxMs: config.maxTimeoutMs }` from the live config or settings section, and every spawn hands the service explicit byte caps, the per-file spill cap, and `graceMs`. The grace must be positive, finite, and no greater than [`MAX_TIMER_DELAY_MS`](../../util/timeout/README.md), so Node can represent it with one timer. Process-group kills, post-exit pipe draining, tail retention, and the rolling spill files — `maxSpillBytes` bounds ONE file, so a longer stream rolls to a further file and nothing is discarded — are [`dsh-subprocess-local`](../../subprocess/subprocess-local/README.md) mechanics. A foreground `ShellExecRequest.stdoutMaxBytes` can raise stdout's capture budget for one trusted caller; stderr and background runs still use `maxOutputBytes`.
- **Timeout and cancel classification** — `run()` fuses its config-clamped timeout with the caller's signal through one deadline; only the executor's own timeout reports `timedOut`, an upstream cancel reports `aborted`, and a self-signaled command reports neither ([timeout-library Agent Note](../../../.agents/notes/implemented/architecture/2026-07-06-timeout-deadline-library.md)).
- **Model-friendly terminal env** — `NO_COLOR=1 TERM=dumb PAGER=cat GIT_PAGER=cat` prevents pagers and ANSI color from garbling results. These values merge as ordinary env over the harness's complete ambient environment: every command, confined or not, inherits the user's credential, proxy, and toolchain variables exactly as an interactive shell has them (`ambientEnv: 'full'`), with only the managed `DSH_*` namespace emptied first through `dshEnvTombstones()`; an explicit caller entry still wins. See the [stdin/env Agent Note](../../../.agents/notes/implemented/architecture/2026-06-30-bash-stdin-env-trusted-plugin-api.md), the [managed environment Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-agent-session-identity-and-log-location.md), and the [display-only concealment Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-display-only-credential-concealment.md).
- **Background processes** — `start()` returns a live `ShellProcess` handle immediately with no timeout, and `readOutput()` merges offset-based stdout/stderr reads into one consuming delta, placing stderr under a `[stderr]` marker when present. A running process belongs to the subprocess service, survives executor reloads, and is killed and joined on service disposal. Job ids, ownership, polling, and notices belong to the generic [`ctx.jobs` runtime](../../jobs/jobs/README.md), which the tool layer registers the handle with.
- **Live process handles** — a foreground `run()` hands the same kind of handle to the request's `onProcess` observer right after the spawn, before the run awaits the process; an observer that throws costs one `warn` line and neither fails nor orphans the command. Besides `readOutput()` and `kill()`, every handle exposes an independent non-consuming `tapOutput()` cursor with the same stdout/`[stderr]` merge, `outputStreams()` for paged reads of the complete stdout and stderr (a stream is present only when the subprocess provider pages it), and both cursors report every spill file of each stream (`stdoutSpillPaths`, `stderrSpillPaths`). A spawn-failure note reaches each cursor exactly once.

## Model Experience

Indirectly, through `dsh-tool-bash`, which renders this executor's bounded stdout/stderr tails, background-process deltas, spill-file paths, and infrastructure failures.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work
- **Legacy output decoding never rewrites `LANG`** — a legacy-locale child decodes invalid output lines through its own charset; a UTF-8, C, or unset locale keeps plain UTF-8 (byte-identical to a UTF-8-only collector), so a mixed-encoding program output still yields mojibake on its UTF-8 lines.


- **Unconfined by itself** — this executor always runs commands with the harness process's authority; deployments needing confinement compose [`dsh-bash-sandbox`](../bash-sandbox/README.md), while per-call allow/deny/ask policy belongs on `tools/pre-execute`.
- **No persistent shell or PTY** — every call starts a fresh non-login command shell (`/bin/zsh -c` on macOS, `bash -c` elsewhere); cwd-only persistence and interactive terminal sessions remain deferred until a real workflow requires them.
- **POSIX-only** — macOS uses `/bin/zsh`, while other POSIX hosts use `bash`; Windows is unsupported.
- **A spawn-failure note is single-delivery per cursor** — the subprocess service buffers no output for a process that never ran, so the executor injects `spawn failed: …` into exactly one delta of each cursor (`readOutput()` and `tapOutput()`); a reader that discards that delta cannot recover it.

- **A command sees the harness's ambient credentials** — `echo $SOME_TOKEN` prints the value: a command inherits the user's credentials in every sandbox mode, and a confined sandbox limits what the child can reach, never what it can read. Nothing the harness runs is redacted — the owner's decision, because a command stripped of the user's variables is not the command the model issued ([unredacted child environments Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)).
- Spill-retention caveats live with [`dsh-subprocess-local`](../../subprocess/subprocess-local/README.md), which owns those mechanics.
