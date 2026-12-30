# Agent Note: Headless session and model listing with per-run controls

Status: implemented

English | [中文](2026-12-30-headless-list-and-run-controls.zh.md)

## Problem

A script that wants to continue a conversation has no way to learn which sessions the private home holds or which models it may name, and a run cannot pick a model, tighten the file policy or bound its own duration without editing saved settings, which the [private-task contract](2026-12-28-headless-local-tasks.md) forbids.

## Decision

`dsh --profile headless` stays one commander program whose root action runs a task and whose `sessions` and `models` subcommands each print exactly one pretty-printed JSON document on stdout and exit 0 under the same exclusive home lease. A list operation never enters the run path: the runner dispatches on the `operation` its startup service publishes before it touches a session, the sandbox policy or stdin.

`sessions` lists every top-level session through `SessionQueryEngine.listSessions` and `readTitleSnapshots`, newest `createdAt` first, as `{ "id", "createdAt", "cwd", "title" }` with `null` for an absent title or directory. It never opens the derived search index and never calls `findSessions`. `models` lists `{ "provider", "id", "name" }` sorted by provider then id from `ctx.llm.listProviders()` and `listModels`, admitting a model exactly when `modelPolicy.allowsConcrete` accepts it for the default profile snapshot of a fresh session, so every listed value passes the `--model` gate; a provider whose listing fails is skipped. The admission is a local re-expression of the Web catalog's profile filter, which is module-private in the Host package.

Three per-run controls ride the run command and reach the runner only through `HeadlessStartupValues`, the schemastery `Config` and `cordis.patch.yml`:

- `--model <id>` is `provider/model`, or a bare id under the default selection's provider. It becomes the run's `ModelSelection`, travels in `agentOptions` so in-process children inherit it, outranks a resumed session's recorded model, passes the existing `allowsConcrete` gate against the session's own profile, and is reported in the `session` row. It never calls `setTarget` or `saveSelection`.
- `--permission <mode>` only narrows. The runner computes the effective standing mode (a fresh session: the capped deployment default; a resumed one: the session's `sandbox/mode` fold capped by the instance limit), refuses a wider value as `INVALID_PERMISSION`, and otherwise calls `sandboxPolicy.limitMode` for the process lifetime. Nothing is appended to a session log or a setting; children inherit the limit through the service, and the `session` row reports the effective mode.
- `--timeout <duration>` is parsed at the command line into whole milliseconds (a bare count is seconds; zero, negative, non-numeric and anything above `MAX_TIMER_DELAY_MS` are usage errors). The timer starts at task submission; on expiry it cancels the root agent with the `hook` cause `RUN_TIMEOUT`, the runner waits for settlement, writes an `error` row with code `RUN_TIMEOUT` before the last `final` row, and exits 1. The run's abort signal bounds nested `run_code` programs.

Approvals stay unconditionally suspended; there is no flag.

## Alternatives considered

**An `--auto-deny-approvals` flag.** The suspension is already unconditional in the headless composition; a flag would advertise a choice the profile never offers.

**Importing `buildModelCatalog` and `catalogForProfile` from the Host.** Both are module-private in the apiproxy package and carry reasoning metadata a bare `--model` value cannot express; a few local lines state the same admission.

**Persisting the model or permission choice on the session.** A crash would leave an unintended policy on a continued conversation; caller-owned restrictions expire with the instance.

**Validating `--model` at parse time.** Admission depends on the Model Policy profile and, on resume, on the session's own, so the run-start gate is the one place that knows.

**A separate plugin for the list operations.** Both lists need the loader-settled tree (persisted sessions, provider adapters), which the runner already awaits; a third package entry would duplicate that wait for no gain.

**Session history, full-text search, a usage query, extra directories and Auto Review.** Out of the headless charter; the lists exist only to pick a `--session-id` and a `--model`.

## Consequences

Commander dispatches by first operand, so a task whose first word is `sessions` or `models` is a list invocation and such a task goes through stdin. A list command is refused while another instance holds the home, exactly like a run. The deadline covers the task interval only; the flush after settlement is bookkeeping outside it. The list operations await loader settlement like a run, so a half-mounted provider is never listed and a list never hangs on stdin or an agent.

## Testing

The startup spec pins parsing, subcommand dispatch, every usage error and the help text over a real Loader tree. The runner spec drives each control through the real Model Policy and Sandbox Policy services and pins both JSON documents and their order. The product `dsh --profile headless` snapshot scenarios run `sessions`, `models`, a `--model`/`--permission`/`--timeout` run and the wide-permission refusal through the cli-mock overlay; the built-CLI e2e asserts the help, the usage errors and both list documents.
