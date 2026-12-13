# Agent Note: One-minute shell limits, pwsh promotion on expiry, and limits stated in the tool descriptions

Status: implemented

English | [中文](2026-12-12-shell-timeout-limits-and-pwsh-promotion.zh.md)

## Problem

Both shell executors defaulted to a 120-second limit; the shipped compositions overrode `bash` to 60 seconds and left `pwsh` at 120, so two tools that differ only by dialect told the model nothing and behaved differently. No description stated a number, so the model could not know the default, the maximum, or how to size a call, and learned the effective limit only after a command had already timed out. The `bash` text promised that an expired command keeps running as a background job while promotion ran only when the model passed `timeoutMs` — the same description advised omitting the field whenever the default seemed sufficient, which led straight to a kill — and it named a deployment config key the model cannot see. `pwsh` always killed at expiry. The router also judged `pwsh` available only through a PATH probe with `stat`, while the executor's own resolver also finds a Program Files install, a Microsoft Store alias, and Windows PowerShell 5.1, so a runnable `pwsh` could be reported unavailable.

## Decision

- **One minute for both.** `bash-local` and `pwsh-local` default `timeoutMs` to 60000; the maximum stays 600000 and a request above it is capped.
- **`pwsh` promotes the way `bash` does.** `@deepseek-ai/dsh-tool-pwsh` gains `promoteOnTimeout` (default `true`) and the same rule: a call that carries an explicit `timeoutMs`, with promotion on and the job runtime mounted, is not killed at the limit — the process becomes a background job and the call returns its id. Without `timeoutMs`, with promotion off, or without the job runtime, the command is killed at the limit. Promotion therefore stays conditional: the model asks for it by naming a limit.
- **The executor reports its limits and the tools state them.** `ShellExecutor.timeoutLimits(family?)` returns the live default and maximum; the local executors implement it and `shell-router` forwards it. Both tools build their timeout text from it when they register: the default and maximum, what happens at the limit with and without `timeoutMs`, and how to control one call — any positive `timeoutMs` up to the maximum, or `run_in_background: true` for no limit. An executor that reports nothing gets the same sentences without numbers. The config key's name no longer appears in model-visible text.
- **The router probes with the executors' resolvers.** The builtin `pwsh` entry is probed through `resolvePwshPath()` and the builtin POSIX entry through the bash path the executor uses; custom registry entries keep `resolveExecutable`.

## Alternatives considered

- **Promote on every expiry.** The owner kept the conditional rule: a command the model left on the default is killed at the default, and only an explicit limit buys the handover to a background job. The descriptions now say so.
- **Put the numbers in a dynamic context line instead of the descriptions.** A context line stays fresh after a live settings change, but the owner asked for the default in the description itself, where the model reads it next to the parameter.
- **Share one promotable module between the two tools.** It would pull the agent and job packages into the task-free `shell` seam; the sibling tools mirror each other under the existing duplication markers instead.

## Consequences

- A `pwsh` command with an explicit `timeoutMs` no longer dies at the limit; its output stays readable through `job_output`.
- The numbers in a tool description are read at registration. A deployment that changes the limits through live settings shows the new numbers only after the tool registers again, until then the executor already applies them. Each package README records this.
- `pwsh` still pays about a third of a second of process start per call, and no minimum limit is enforced or stated.
- A Microsoft Store `pwsh`, or a machine with only Windows PowerShell 5.1 on PATH for Git Bash, now mounts the `pwsh` family when the resolver finds a binary.

## Testing

- Both executors report a 60000 ms default and their live limits; `shell-router` forwards them and treats `pwsh` as available when only its resolver finds it.
- With the real `pwsh` executor, an explicit `timeoutMs` promotes to a background job that settles through `job_output`; an omitted `timeoutMs`, `promoteOnTimeout: false`, and a missing job runtime all kill with the timed-out marker.
- Both tools' descriptions and `timeoutMs` text carry the three facts with the reported numbers, the promotion-off wording, and the number-free fallback.
