# @deepseek-ai/dsh-session-resume

English | [中文](README.zh.md)

Per-session resume after a Host restart. The user chooses per session, with `/resume off` (the default), `/resume ask`, or `/resume on`, what the Host does when a restart interrupted that session's latest Turn. The choice is a durable `resume/mode` event with no global setting. At Host startup the plugin restores every marked session whose latest Turn the restart interrupted: mode `on` sends a logged continuation request, mode `ask` records a question the browser answers with Continue or Dismiss, and mode `off` does nothing. Subagent sessions are never resumed.

## Modes

| Mode | After a restart interrupted the session's latest Turn |
|---|---|
| `off` (default; also every session without an explicit choice) | Nothing. The user opens the session and continues by hand. |
| `ask` | The Host records a `resume/asked` question in the session log. A card in the conversation asks whether to continue; Continue and Dismiss both record a `resume/decided` answer, and only Continue sends the continuation request. |
| `on` | The Host sends the continuation request without asking. |

`/resume` replies with the current mode, `/resume <mode>` records it (the latest event wins), and an unknown mode is rejected locally. `/resume continue` and `/resume dismiss` answer a pending question; they are the lines the browser card submits. The Web client package [`@deepseek-ai/dsh-client-ui-session-resume`](../../client/ui-session-resume/README.md) adds a picker over the bare `/resume` invocation and the question card above the composer; both write through the command, so this package owns every decision.

## Running markers and the startup scan

The `session_resume` storage domain holds one `running` marker per ordinary session whose latest Turn opened while its mode was `ask` or `on`. A `turn/end` for any reason other than Agent disposal removes the marker; a mode change to `ask` or `on` while a Turn stands open writes it. The scan that runs in the background at plugin start reads the markers, never the logs.

For each marker the scan resolves the session: a live Agent is reused, a cold session resumes with its recorded Agent Profile and model through `ctx.agents.resume` inside `ctx.agents.withoutInitiator`. The latest Turn boundary then decides. An open Turn, a `turn/end` with reason `interrupted` (which the persistence repair appends when the session loads), or an `aborted` Turn cancelled by Agent disposal counts as interrupted; a Turn that completed, failed, was blocked, or was stopped by the user does not, and its marker is dropped without a message. A session that is already running keeps its marker and receives nothing. Restoration runs for at most two sessions at a time; one session's failure is logged and never stops the others, a session another Host process owns keeps its marker, and the marker of a session that no longer exists is dropped.

The `resume` Session projection carries `{ mode, pending }` to the browser: `pending` is true from `resume/asked` until a `resume/decided` answer or the next `turn/start`, so an unanswered question survives further restarts and disappears once the user starts another Turn.

## Model Experience

### Continuation request

#### What the model sees

Each session the Host resumes receives one `user/message` with source `{ kind: 'session-resume' }` after persistence repair has closed the interrupted Turn and answered its unfinished tool calls.

##### Continuation message

```markdown
The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.
```

#### Token effect

The message adds about 80 input tokens to the resumed session and starts one new Turn, whose requests send the whole retained history like any other Turn.

#### KV Cache effect

The message is appended after the existing history, so the prefix stays reusable; the system prompt and tools of the resumed Agent may differ from the interrupted process when its configuration changed, which invalidates reuse from that point.

## Known Limitations and Deferred Work

- **Late markers** — a Turn that starts moments before a crash may have no durable marker yet and is not resumed. A failed restoration is not retried.
- **Detected writer ownership** — a writer another Host process holds is detected only when the resume itself needs the session's write lease; a held lease that surfaces on a later write leaves the marker to that Turn's own events.
- **No cold-session recycling** — a session the scan cold-resumes stays live in the Agent registry after its continuation Turn ends.
- **Headless compositions** — the plugin is mounted by the Web profile only; sessions in compositions without it have no mode and are never resumed.
