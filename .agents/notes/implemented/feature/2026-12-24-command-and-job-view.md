# Agent Note: A command and its background job are one observable record with a complete output

Status: implemented

English | [中文](2026-12-24-command-and-job-view.zh.md)

- Date: 2026-12-24
- Scope: `@deepseek-ai/dsh-subprocess-local`, `@deepseek-ai/dsh-shell`, `@deepseek-ai/dsh-bash-local`, `@deepseek-ai/dsh-pwsh-local`, `@deepseek-ai/dsh-tool-bash`, `@deepseek-ai/dsh-tool-pwsh`, `@deepseek-ai/dsh-jobs`, `@deepseek-ai/dsh-jobs-local`, `@deepseek-ai/dsh-tool-jobs`, `@deepseek-ai/dsh-host-apiproxy`, `@deepseek-ai/dsh-client-ui-primitives`, `@deepseek-ai/dsh-client-ui-tool`, `@deepseek-ai/dsh-client-ui-jobs`, `@deepseek-ai/dsh-client-ui-layout`
- PR: pending (this note ships with the change)

## Problem

- **A person could not read or copy a command and its output cleanly.** A folded `bash` row showed the description the model wrote; expanded, the command was one ellipsized line, and a selection took the `$` prompt along with the text. While the command ran, the card showed no output and offered no way to stop it.
- **The viewer took the model's output.** [`dsh-jobs-local`](../../../../packages/jobs/jobs-local/README.md) filled a job's follow ring from the producer's single consuming `readOutput` cursor, so every `jobs.follow` poll moved output that the model's next `job_output` never saw, and a read that returned nothing answered only `(no new output)`.
- **A command that outlived its call was shown as finished.** The timeout-to-background result rendered as a completed foreground call, the background job it became had a new id, and a settled row in the header list could no longer be opened.
- **The complete output was lost.** [`dsh-subprocess-local`](../../../../packages/subprocess/subprocess-local/README.md) deleted a stream's spill file once it passed `maxSpillBytes` and kept only the in-memory tail, so a long build left nothing to read.
- **A completion notice repeated the command.** The notice carried the whole command in its text, and the transcript had no structured link from a notice to the job it reported.

## Decision

### One record per process, from start to settlement

[`dsh-tool-bash`](../../../../packages/shell/tool-bash/README.md) registers a foreground command with `ctx.jobs.start()` as soon as the executor exposes its live process, through the `onProcess` observer that [`ShellExecRequest`](../../../../docs/subsystems/shell.md) gained: `{ kind: 'bash', label: <command>, owner, foreground: true, toolCall: { callId }, cwd }`. That record never counts against the per-owner job cap, is never announced while it stays foreground, stays out of `job_list`, and is retained after settlement — at most 50 settled foreground records per owner — so its complete output stays readable. A registry refusal is logged once and the command runs unregistered; a command's result never depends on its record.

When an explicit `timeoutMs` expires, the tool promotes that record through `JobRegistry.promote` instead of registering a second job, so the id a viewer follows is the id the model collects. [`dsh-tool-pwsh`](../../../../packages/shell/tool-pwsh/README.md) mirrors both paths. A `bash` result persists the facts the web client reads back in `output.presentationMeta` — `{ jobId }` for a background or promoted result, `{ stopped: true }` for a human-stopped one, `null` otherwise — so the card, the notice row, and the jobs list link without parsing text. The literal types are on the [jobs subsystem page](../../../../docs/subsystems/jobs.md).

### The ring is fed by a tap, not by the model's cursor

A [`ShellProcess`](../../../../docs/subsystems/shell.md) gained a non-consuming `tapOutput()` pump beside the consuming `readOutput()`, and `JobHooks` carries it to the registry. The ring is fed by that pump alone, and `read()` serves the model's delta from the ring at the model's own cursor, so any number of viewers polling `follow()` take nothing from the model. A producer without a tap keeps single-consumer reads: the registry never pumps it for a viewer. When the model's cursor has slid before the retained window, the delta ends with a loss notice that names `job_output (extract: true)` as the recovery. An executor that starts its process asynchronously (the sandbox) publishes its handle late, so `tapOutput` answers `undefined` until one exists and the registry falls back to the consuming read for that producer.

### Nothing that left memory is discarded

[`dsh-subprocess-local`](../../../../packages/subprocess/subprocess-local/README.md) keeps the in-memory tail as before and spills the rest to files in a private per-process directory. `maxSpillBytes` now bounds one file: a stream that reaches it rolls to a further file, and every spill path is reported in byte order. Each collected stream can be paged whole through `readPage(offset, budget)`, served from the tail or from the spill file covering the offset, and a page never splits a multi-byte character. The directory lives under the run temp directory that [`dsh-home-paths`](../../../../packages/util/home-paths/README.md) names, falling back to `$DSH_HOME/tmp` when the system temp directory is not writable.

### The model extracts; the viewer pages

`job_output` gained `extract: true`. `JobRegistry.extractOutput` streams the job's complete output so far through the terminal-replay normalizer in [`normalize.ts`](../../../../packages/jobs/jobs-local/src/normalize.ts) — a carriage-return redraw keeps only its final frame, ANSI escape sequences are dropped, backspaces are resolved — into one owner-only text file in the run temp directory, and returns its path, byte length, and line count. It leaves every cursor untouched, so it works on a running job and may repeat; the model then reads the file in pages with `read`, which is not fenced. A read that returns nothing states the fact and the next step: how long since the last read, how much the job emitted, and that `wait: true` blocks for more. The completion notice is `background job <id> finished [status: ...].`; its message source carries `subject: { kind: 'job', id }`, and the instruction to collect output with `job_output` lives in the system prompt.

[`dsh-host-apiproxy`](../../../../packages/host/apiproxy/README.md) exposes `jobs.output.read` (`harniverse.operate`; pages of at most 256 KiB in whole-stream byte coordinates) and `artifacts.read` (`harniverse.observe`; pages of at most 50,000 characters of a spilled tool result, by artifact locator). `JobView` carries `foreground`, `toolCall`, `cwd`, `exitCode`, and `signal`.

### The client presents one process vocabulary

The [`TerminalBlock`](../../../../packages/client/ui-primitives/README.md) makes the prompt, line numbers, status, and controls unselectable, and offers copy-command, wrap, search, live output, and a footer. The `bash` row is command-first with a status area — elapsed time while running, exit code and duration after — and shows the latest output line and a Stop control while it runs, following the job named in `presentationMeta`. A human stop kills the job with `reported: false`, so the model still receives its completion notice, and the call's result ends with `[stopped by the user]`. A result that the artifact store took over shows the marker and locator the model saw, with a paged viewer; a truncated stream lists its spill files. An extraction receipt offers copy-path and an Open control that places the file in the workbench through the optional `chatDocumentOpener` service, falling to the Host opener when no workbench takes the request.

[`dsh-client-ui-jobs`](../../../../packages/client/ui-jobs/README.md) owns the header entry, which is always present in `conversation.session.header.utilities` and carries a spinning ring while a job runs; its popover; the pinned column; and a keyed transcript row for a completion notice. [`dsh-client-ui-layout`](../../../../packages/client/ui-layout/README.md) solves the pinned column — the `jobs` slot, 280 to 480 pixels wide with a persisted preference — between the conversation and the workbench. When the viewport cannot hold it as a column, it becomes an overlay at 760 pixels and above and a full page below that; the workbench collapses before the column yields, as derived state that leaves its width preference alone.

### Live output stays a poll

The viewer polls `jobs.follow` every 500 ms from its own cursor while its row is visible, and stops when the row is hidden or the job settles. Complete output is pulled on demand through `jobs.output.read`.

## Alternatives considered

- **Push output over the mux with byte-offset resume.** It removes the poll and gives one frame per chunk, at the price of a subscription per visible row, a resume protocol across reconnects, and a gap notice for a slow consumer. The plan named it; it was not built. With the ring fed by a tap, a 500 ms poll over the non-consuming ring is equally correct, costs at most two requests per second per visible row, and sends nothing while nobody is watching. The push remains available if a viewer ever needs sub-poll latency.
- **Fill the ring from the consuming `readOutput`, as before.** Every viewer read then advances the only cursor, and the model's next read is empty. The failure is invisible at the call site, so the fix has to be structural: a second cursor on the producer.
- **A separate `job_extract` tool.** It reads more clearly than a flag but adds a tool to every prompt for one rare operation. `job_output (extract: true)` keeps the tool count and reuses the id, fencing, and status line the read already has.
- **Register a foreground command only when it is promoted.** Nothing would observe a running foreground command, so live output and a human stop would need a second mechanism outside the registry, and the promoted job would still get a new id. Registering at start makes the record the single source for the card, the viewer, and the promoted job.
- **Count foreground records against the per-owner job cap.** Ten running foreground commands in one session would then block the eleventh, and a cap refusal would fail or unregister a command for a reason unrelated to it. Foreground work is bounded by the tool calls that run it, so the record is exempt.
- **Raise the spill cap.** A larger single file only postpones the loss. Per-file rolling keeps each file bounded and makes the complete stream recoverable for any length.
- **Parse the notice text in the client.** The notice text is model-facing and capped by `outputLimitBytes`, so a client parse would race truncation. The `subject` on the message source and `presentationMeta` on the result carry the ids as data.
- **A modal drawer when the pinned column does not fit.** A drawer over the conversation hides the output the person pinned it to watch. The column becomes a non-modal overlay or a page instead.

## Consequences

### Review pass (same PR)

Owner review of the assembled page drove five refinements, all verified in the real browser lane. The collapsed bash row names no input and no output — the Bash title over the model description and the status area only; the command and its output are revealed by expanding, superseding this note's command-first collapsed row. The expanded terminal banner never ellipsizes the command: a long row scrolls sideways in its own lane under the pinned banner controls (`TerminalBlock`). The disclosure hover preview points right (">") and only an open row points down ("v") across `DisclosureRow`, the bash row, and skill rows. The pin glyph is a diagonal pushpin instead of the CJK pin-to-top mark. And a spill read whose root or leaf is gone rejects as `complete output is no longer available ...` instead of a raw errno, so the complete-output viewer states the cleanup instead of printing ENOENT.

- **Foreground commands consume job ids.** Every foreground `bash` command takes a `bash-N` id, so a background job's id depends on how many foreground commands ran before it. Ids are opaque handles and no durable format records them, but recorded fixtures that print an id change with the count.
- **Settled foreground records are retained.** Up to 50 per owner stay in the registry with their complete output on disk, so a long session keeps bounded memory and unbounded spill files.
- **Spill files are never deleted by the runtime.** Complete output survives any length, and the temp root grows until something external cleans it; a crash leaves its files behind.
- **A producer without a tap is still single-consumer.** The persistent shell variants, terminal sends, and subagent jobs expose only `readOutput`, so the model and a viewer share one cursor on them.
- **Ring offsets count string units.** `follow()` offsets and `emittedChars` are JS string lengths although the wire names them `*Bytes`; they are opaque cursors, not UTF-8 lengths.
- **The toast observes one session.** A job that settles while another session is current raises no toast; its row still updates.
- **Bought.** A person reads, copies, follows, and stops any command; the model never loses output to a viewer; a long output is extractable to a file instead of lost; and a timeout promotion keeps one id across the card, the list, and the model's collect.

## Testing

- [`subprocess-local`](../../../../packages/subprocess/subprocess-local/README.md) pins the roll-over at the per-file cap, page reads across the in-memory tail and the spill files, the multi-byte page boundary, and the temp-directory fallback. [`jobs-local`](../../../../packages/jobs/jobs-local/README.md) pins the tap-fed ring against a viewer polling `follow()`, the model's private cursor and loss notice, foreground registration, the settled retention cap, `promote` under the same id, and `extractOutput` with the normalizer's carriage-return, backspace, and multi-byte cases.
- [`tool-bash`](../../../../packages/shell/tool-bash/README.md) and [`tool-pwsh`](../../../../packages/shell/tool-pwsh/README.md) pin the foreground record, the stop marker, the promotion that keeps the id, the spill path lists, and `presentationMeta`; [`tool-jobs`](../../../../packages/jobs/tool-jobs/README.md) pins `extract`, the three informative empty reads, the shortened notice with its `subject`, and the foreground filter of `job_list`. [`dsh-host-apiproxy`](../../../../packages/host/apiproxy/README.md) pins the `JobView` projection and both paged reads.
- The client suites pin the unselectable prompt, copy-command, the command-first row and status area, live follow, the header entry and ring, the popover, pin and unpin, the notice row, and the column solver at 1920, 1440, and 1280 pixels. The keyless snapshots under `examples/acp-agent` were re-recorded for the system prompt and result texts, and the web lane's aria goldens for the always-present entry and the command-first row; [`background-job-list.e2e.ts`](../../../../apps/web/tests/background-job-list.e2e.ts) and [`job-follow-stop.e2e.ts`](../../../../apps/web/tests/job-follow-stop.e2e.ts) drive a real background job through follow and the confirmed stop.
- Not covered: a provider's reaction to the shortened notice, a reconnect in the middle of a follow, and two viewers racing one job's Stop control.
