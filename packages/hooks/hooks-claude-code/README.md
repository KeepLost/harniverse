# @deepseek-ai/dsh-hooks-claude-code

English | [中文](README.zh.md)

A cordis plugin that runs the supported command-hook subset of a user's existing **Claude Code** hook config (a `hooks.json`, or a settings file's `hooks` key) on the harness's canonical interception points. It is the **CC dialect** half of the hooks subsystem: it owns the bridge's CC-shaped per-event stdin payloads, CC's env + `${CLAUDE_PLUGIN_ROOT}`/`${CLAUDE_PROJECT_DIR}` substitution, and the mapping from a hook's neutral outcome onto the harness's typed Decisions. The dialect-agnostic primitives (matcher, exit-code/stdout codec, `ctx.shell` execution, most-restrictive merge, the `hook/*` events) come from [`@deepseek-ai/dsh-hook-protocol`](../hook-protocol/README.md).

A native cordis plugin could do everything this bridge does — more powerfully, with typed returns and no serialization boundary. **The bridge exists only as a compatibility path for the mapped CC command-hook subset**; anything bespoke should be a native plugin on the same extension points (see [the interception extension-points Agent Note](../../../.agents/notes/implemented/feature/2026-06-30-interception-extension-points.md)).

`@deepseek-ai/dsh-tool-hooks` uses this bridge as its executor: the bridge publishes `ctx.hookExecutor`, which the hook tools require, seeds each subagent with its delegating parent's session hooks once at start, runs a workspace hook file only while the user has approved its bytes, and blocks an unsupervised session whose workspace hooks are not in that approved state.

## Config

```ts
import type { Config } from '@deepseek-ai/dsh-hooks-claude-code'
const config: Config = {
  configPath: '/path/to/hooks.json', // optional: complete override; a hooks.json or settings file with a `hooks` key
  discovery: {                     // optional: used only when configPath is omitted
    root: '/path/to/hook-sources',
    user: ['user.json'],
    project: ['.dsh/hooks/claude-code.json'],
    plugin: ['plugin.json'],
    policy: ['policy.json'],
  },
  pluginRoot: '/path/to/plugin',     // optional: replaces ${CLAUDE_PLUGIN_ROOT} in command strings
  projectDir: '/path/to/project',    // optional: replaces ${CLAUDE_PROJECT_DIR} AND sets the hook env var; defaults to the session cwd when omitted
  defaultTimeoutMs: 600_000,         // optional: per-hook timeout when a hook sets none (CC default)
  stderrSummaryMaxChars: 500,        // optional: char cap on the hook/result event's persisted stderr summary
}
```

In a `cordis.yml`:

```yaml
- dsh-hooks-claude-code:
    configPath: ./.claude/hooks.json # omit for automatic discovery
    pluginRoot: ./.claude/plugins/my-plugin
    projectDir: .
```

When `configPath` is present, the config is parsed once at load and completely replaces automatic discovery; a relative path resolves against the process launch cwd. When it is omitted, the bridge discovers and parses a fresh source snapshot at the start of each event. Session-held hooks (`hook/config` events, folded fresh at each event) run ahead of every file source in the specificity order `session` → `user` → `project` → `plugin` → `policy`, and an explicit `configPath` overrides file discovery only, never the session layer. Within the files, sources run in `user`, `project`, `plugin`, `policy` order; absent optional files are ignored, while a bad source is warned and skipped without disabling healthy sources. With no `discovery` object, the shipped defaults read `$DSH_HOME/hooks/claude-code.json` (falling back to `~/.dsh`) and `.dsh/hooks/claude-code.json` in the session directory and each of its ancestors up to the repository root. A supplied `discovery` object overrides only the layers it names; an explicitly empty array disables that layer's defaults. Relative project paths resolve against the session directory and each of its ancestors up to the repository root (the nearest directory holding a `.git` entry), while other relative paths require `discovery.root`, and no project path uses `process.cwd()` as a fallback. Source edits become effective on the next event, and a source is not reread during the event's serial hook execution.

Only enabled shell-form `type: 'command'` hooks run; `disabled: true` or `enabled: false` omits a group or hook, while an `http`/`mcp_tool`/`prompt`/`agent` hook is parsed-and-skipped with a warning. A read/parse failure is contained, including an invalid regex matcher on an event that consumes matchers. A hook with no per-hook `timeout` runs under the protocol's reference default (`DEFAULT_HOOK_TIMEOUT_MS` from `dsh-hook-protocol`, 10 minutes — the CC default). A project hook file found inside a session's repository runs only while its bytes match the user's approval, because such a file can arrive with a cloned checkout: `@deepseek-ai/dsh-tool-hooks` records the approval when it rewrites a file that was already approved or absent, and the `/hooks approve` command approves what the file holds now (`/hooks` alone reports the hook counts and approval state). User, plugin, and policy sources belong to the user or the deployment and need no approval, and neither does an explicit `configPath`.

The hooks **themselves** run in the agent's session workspace: for the agent-scoped points the bridge passes the session's `cwd` (the `session/new.cwd`) as the hook process's working directory, so a hook's `pwd`/relative-path/marker operates in the user's project tree, not the server launch dir.

An unsupervised session — one whose effective supervision mode is `unsupervised`, which includes a session that carries no `supervision/mode` event and no supervision service — is where hooks constrain the agent instead of serving it. At every hook point the bridge blocks it while a workspace hook file in its repository is present but unapproved, no longer matches its approval, or was approved and has disappeared; the tool call, prompt, or tool result then carries a system-voiced reason (`blocked by the system: …`, never a user decision) that names `/hooks approve`. A hook that cannot finish — it fails to start, times out, or is killed — blocks the same points there, because an unchecked hook is not consent. While blocked, `SessionStart` and `SubagentStart` context is withheld and logged instead of injected, and `Stop` steers nothing.

## Hook points → typed Decisions

| CC hook | Harness point | Mapping |
|---|---|---|
| `SessionStart` | `agent/session-start` (emit) | additionalContext → `agent.inject()` into the new session (cannot block) |
| `UserPromptSubmit` | `agent/pre-step` (waterfall) | `deny` → `PreStepDecision.reject`; additionalContext-only → delegate via `next()` then append a separately sourced message to a downstream `enter` decision (a later outer listener can still reject/rewrite) |
| `PreToolUse` | `tools/pre-execute` (waterfall) | `deny` → `PreToolDecision.deny`; `ask` → `PreToolDecision.ask` |
| `PostToolUse` | `tools/post-execute` (waterfall) | `deny` → `block` with feedback; additionalContext-only → delegate via `next()` then prepend a separately sourced context to the downstream decision; PTC defers sub-call contexts until the outer `run_code` result |
| `Stop` | `agent/turn-stopping` (serial) | a blocking Stop hook feeds its reason through `steer()`, forcing another step |
| `SubagentStart` | `subagent/start` (emit) | additionalContext → `agent.inject()` into a live in-process child; a remote child has no local injection target |
| `SubagentStop` | `subagent/end` (emit) | observe-only |

The three emit points run detached — no extension point awaits a `SessionStart`/`SubagentStart`/`SubagentStop` hook. Each run chain is tracked, and disposing the bridge aborts still-running hook processes, then drains the continuations before the dispose resolves (`createDetachedRuns` in `dsh-hook-protocol`).

The matcher subject is the tool name (`PreToolUse`/`PostToolUse`), the session source (`SessionStart`), or a constant `agent_type` of `general-purpose` (`SubagentStart`/`SubagentStop` — the harness subagent seam carries no per-kind label, so the bridge reports Claude Code's own Task-tool default; a default/`*`/empty `agent_type` matcher fires, a specific-kind matcher does not); `UserPromptSubmit`/`Stop` ignore matchers. Multiple file-configured hooks on one point run **serially, in config order**, and fold most-restrictively (`deny > ask > allow`, see `dsh-hook-protocol`); serial keeps each hook's `hook/invoked`/`hook/result` pair adjacent in the log, and the fold is order-independent for the decision (see the Agent Note's "run serially, not concurrently" note).

Every agent-scoped stdin payload carries `session_id` and string-shaped `transcript_path`. The bridge resolves the latter through `ctx.sessionPersistence.locate(session.header)` when available and otherwise sends `''`. Lookup does not create or flush the artifact, so a path can be absent before the first turn-end checkpoint or omit the current open turn.

## Context source

Injected context carries an explicit `{ kind: 'plugin', plugin: 'hooks-claude-code' }` source so the durable message is never mistaken for a user prompt.

## Model Experience

### Hook-provided context

#### What the model sees

`SessionStart`, accepted prompt, post-tool, and live in-process subagent-start hooks can add source-attributed context messages; a blocking `Stop` hook adds its reason as next-step steering. Remote-child injection has no local target.

#### Token effect

No cost when hooks return no context. Hook text is data-dependent, logged, and resent in later conversation requests until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Blocked prompt or tool outcome

#### What the model sees

Provider-supplied reasons pass through verbatim. When absent, a blocked prompt uses exactly `blocked by UserPromptSubmit hook`, a denied tool becomes `Error: blocked by PreToolUse hook`, blocked post-tool feedback is exactly `blocked by PostToolUse hook`, and a blocking stop adds steering exactly `continue: blocked by Stop hook`. Independently of any hook, an unsupervised session is blocked by the system while its workspace hooks are not in the approved state or a hook could not finish: the tool outcome is `Error: blocked by the system: …`, the prompt is rejected before a request, post-tool feedback repeats the reason without the envelope, and the reason names the system and `/hooks approve`, never a user. `systemMessage` and `updatedInput` are logged or warned but are not model-visible in this implementation.

#### Token effect

Blocking a prompt removes that prompt's request tokens; denial or feedback adds the retained fallback or provider text; forced continuation pays another full request.

#### KV Cache effect

A blocked prompt sends no request and invalidates nothing. Denial, feedback, and forced-continuation context append after the reusable prefix without rewriting it.

## Known Limitations and Deferred Work

- **Unsupported hook events (23 of Claude Code's current 30):** `Setup`, `InstructionsLoaded`, `UserPromptExpansion`, `MessageDisplay`, `PermissionRequest`, `PostToolUseFailure`, `PostToolBatch`, `PermissionDenied`, `Notification`, `TaskCreated`, `TaskCompleted`, `StopFailure`, `TeammateIdle`, `ConfigChange`, `CwdChanged`, `FileChanged`, `WorktreeCreate`, `WorktreeRemove`, `PreCompact`, `PostCompact`, `SessionEnd`, `Elicitation`, and `ElicitationResult`. Config for these events is ignored before group parsing, so an unsupported event cannot invalidate or register hooks. The comparison baseline is Claude Code's [official hook-event reference](https://code.claude.com/docs/en/hooks#hook-events).
- **`SessionStart` is partial:** JSON `additionalContext` is consumed, but plain stdout context, `initialUserMessage`, `sessionTitle`, `watchPaths`, `reloadSkills`, and `CLAUDE_ENV_FILE` are unsupported. The hook runs detached, so context can miss the first request (`TODO(session-start-gating)`), and the payload omits current optional fields such as `model`, `agent_type`, and `session_title`.
- **`UserPromptSubmit` is partial:** blocking and JSON `additionalContext` work, but plain stdout context, `sessionTitle`, and `suppressOriginalPrompt` are unsupported. Unless overridden, the bridge also uses its 600-second default instead of Claude Code's event-specific 30-second command timeout.
- **`PreToolUse` is partial:** `deny` and `ask` decisions work; `allow` does not pre-approve, `defer` is unsupported, `additionalContext` is ignored, and `updatedInput` is logged + warned but not honored ([the pre-tool-input-rewrite Agent Note](../../../.agents/notes/proposed/feature/2026-06-30-pre-tool-input-rewrite.md)).
- **`PostToolUse` is partial:** blocking feedback and JSON `additionalContext` work, but `updatedToolOutput` and `updatedMCPToolOutput` are unsupported and `tool_response` is flattened to text.
- **`SubagentStart` and `SubagentStop` are partial:** both report a constant `agent_type` of `general-purpose` and use the child session id where Claude Code reports the parent session. Start context is best-effort and can only reach a live in-process child, while stop is observe-only and cannot block the subagent or feed it context. Start omits `transcript_path`; stop also omits `agent_transcript_path`, `last_assistant_message`, `background_tasks`, and `session_crons` and always reports `stop_hook_active: false`.
- **`Stop` is partial:** blocking forces another model turn, but `stop_hook_active` is always `false`, `last_assistant_message`, `background_tasks`, and `session_crons` are omitted, and the consecutive-block cap is not implemented (`TODO(stop-loop-guard)`). An unconditionally blocking hook therefore force-continues every step unless it self-limits.
- **Common payload and output fields are partial:** mapped event payloads omit `prompt_id`, `transcript_path`, `permission_mode`, and `effort` where Claude Code would provide them. `systemMessage` is logged + warned but not surfaced; `{"continue": false}` is recorded but does not halt the run; `suppressOutput`, `stopReason`, and `terminalSequence` are not applied (`TODO(hook-continue-false)`).
- **Handler and config support is partial:** only shell-form command handlers run. `http`, `mcp_tool`, `prompt`, and `agent` handlers are skipped; command-handler options such as `args`, `async`, `asyncRewake`, `shell`, `if`, `once`, and `statusMessage` are not honored. Matching handlers run serially and are not deduplicated, whereas Claude Code runs them in parallel and deduplicates identical handlers. Automatic discovery uses the generic configured roots described above rather than Claude Code's unverified product-specific locations or trust model.
- **Approval covers workspace files only and binds whole files:** an edit anywhere in an approved workspace file unapproves every hook in it until the user runs `/hooks approve`; user, plugin, and policy sources run without approval, and the approval record lives under `$DSH_HOME/hooks`, which a session running without confinement can rewrite along with the hooks themselves.
- **The unsupervised gate belongs to this bridge:** `@deepseek-ai/dsh-hooks-codex` loads its own files without approval and does not block an unsupervised session.
