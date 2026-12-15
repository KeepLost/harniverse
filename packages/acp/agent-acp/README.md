# @deepseek-ai/dsh-agent-acp

English | [中文](README.zh.md)

ACP mode: an agent whose turns are turns of an external Agent Client Protocol (ACP) agent. The row contributes the step driver to every agent whose scope descends from its own, so a preset names ACP mode by composing this row and nothing else. Harniverse is then only the frontend: the external agent brings its own model, system prompt, tools, and skills, and the session log carries what it produced. The protocol, the process, the sign-in, and the teardown belong to [`acp/acp-client`](../acp-client/README.md).

## The shipped preset

The roster ships ACP mode ([`apps/cli/config/agent-presets/acp/`](../../../apps/cli/config/agent-presets/acp/agent.cordis.yml)): this row driving the four known agents — Claude Code, Codex, Gemini CLI, and Google Antigravity — with Claude Code as the one a session starts on when nobody picks. A new session on the preset is asked which agent to run, on the new-session screen ([`ui-agent-preset`](../../client/ui-agent-preset/README.md#the-question-a-preset-asks)); the settings page lists the preset beside the others, and duplicating it there is how a person gets a preset of their own to edit. The composition carries no persona, tools, skills, MCP servers, or model route: everything a harness agent would bring is the external agent's own.

An agent the catalog does not know is named by `command` and `args` in the copy's `agents`, under a name of the person's choosing.

## The agent a session runs

A row that drives several agents declares one creation choice, `agent`, through the roster ([`dsh-agent-presets`](../../preset/agent-presets/README.md#creation-choices)). Its values are the entries under `agents`, each carrying a known agent's own name, a sentence on what makes it work, and whether this host can resolve the launcher; a launcher this host cannot resolve stays offered but is refused with the reason. The creation request carries the pick, and the row records it as `acp/agent` before anything runs. Detection resolves the launcher alone: an agent that starts through `npx` is offered wherever `npx` resolves, and its adapter download and its sign-in happen at the first turn.

The row also keeps the session's `presetDetail` projection — the name of the agent its log last recorded — which the session header reads after the preset's name.

## What a turn writes

The [`dsh-agent`](../../core/agent/README.md) machine owns the turn and its steps; this driver owns what happens inside a step. One step is one segment of the external agent's turn: the streamed answer becomes `assistant/chunk` events and one `assistant/message`, attributed to `acp`. When the external agent reports a tool call, the segment's message carries the call, `tool/call` records it, and `tool/result` carries what it reported — all in the step that made the call, so every result lands beside its call. Speech that follows a tool call opens the next step, and waits for every pending call to report first. An `end_turn` closes the turn as `completed`; `max_tokens` as `max-tokens`; a refusal, a failure, or an agent-side cancellation closes it as an error that carries the stop reason.

A step whose input no person wrote — context a harness plugin injected while no external turn was open — starts no external turn: it is logged and the step completes at once.

| Failure | Turn ending |
|---|---|
| A broken connection or a failed start | `error` (`ACP_TURN`); the next turn starts a fresh process |
| A sign-in nobody completes | `error` (`ACP_TURN`), naming the method or the program to run |
| A credential reference nobody stored | `error` (`ACP_CREDENTIAL`), naming the reference |
| A session with no workspace and no configured `cwd` | `error` (`ACP_NO_CWD`), rather than binding the agent to the server's launch directory |
| A whole reply that the agent's profile reads as its own failure notice | `error` (`ACP_TURN`), carrying the notice |

A failed start and a lost connection carry the agent's last diagnostics in the turn's failure, so the person reads why the agent went away.

## Images

The person's images travel with their text, in the order they wrote them: each one is read back from the attachment store and sent as an image block, which the agent takes only when its handshake admitted image prompts. An image the agent cannot take, that no store holds, or that the store cannot read back stays behind; the turn goes on and a notice in the transcript names the image and the reason. A generic file the person attached reaches the agent through the read-only path of its handle text, which the agent's own tools read.

An image the agent sends enters the log as an attachment: one it streams is stored and written after its text, and one a tool call reports takes its place in that call's result, so the conversation shows both. An image the store cannot keep — a type it does not store, bytes it cannot decode — becomes a text note saying so. A message interrupted before its turn ended keeps its text and none of its images.

This needs the attachment store ([`attachment/attachment-local`](../../attachment/attachment-local/README.md)) in the composition; without it every image stays behind or becomes a note.

## Sign-in

The agent is asked to sign in only when it refuses a request for that reason, so an agent that is signed in already is never asked. The method completed is the one `authMethod` names, else the first agent-driven method the agent advertises, else the first terminal one. A browser sign-in the agent drives itself runs inside the turn that needed it; each address the agent prints while it waits lands in the transcript as a notice. A terminal sign-in becomes a question that names the program to run once, in a terminal, and waits until the person says it is done; without a user-questions seam the turn fails and names the program instead.

## The external session

The first turn opens a session on the agent and records it in the session log as `acp/session`: the agent's session id, how it was launched, and the working directory. When the harness reopens the session, the next turn reattaches to that external session while the agent still holds it and advertises resume; the harness transcript stays either way. Which agent that is comes from the log too: the latest `acp/agent` record names the agent the next message runs on across reopen and restart — the pick made at creation, a later `/acp-agent`, or the agent the first turn found in effect. An agent that refuses the resume gets a fresh one, and a notice says why: one that no longer holds the session, keeps it in another folder, or can no longer rebuild it, so no transcript is left failing the same way on every turn. A connection that breaks during the resume, or a sign-in nobody completes, still fails the turn. A fork inherits its parent's events but none of its own, so it opens an external session of its own. `resume: false` opens a fresh external session at every harness start.

## Several agents in one preset

The row may name several agents under `agents`; a session starts on the one picked at creation, else on `default`, else on the first entry. `/acp-agent` moves the next messages to another: the switch is recorded as `acp/agent`, so a reopened session continues with the agent chosen last rather than the one it last talked to. Switching reaps the running agent's process; the chosen agent's next message continues the external session it opened earlier in this same session while it still holds one, and opens a fresh one otherwise. A fork inherits the record and none of the bindings, so it starts on its parent's agent with an external session of its own to open.

## What the agent reports

| Report | Where it goes |
|---|---|
| Plan | The session's standing todo list (`todo/write`), the list the conversation shows; each report replaces it whole. |
| Plan kept as a document | A notice in the transcript carrying the document's whole text and the file it lives in when the agent named one; a document reported unchanged is shown once. |
| Title | The session title, until the person names the session themselves; the applied title is recorded as `acp/title`, so the agent's later titles still apply after the session was reopened. |
| Notice | A notice in the transcript; it starts no external turn. |
| Question | A question to the person through the user-questions seam, answered field by field; what was asked and answered is recorded as one completed `acp_question` call beside the agent's tool calls. Without the seam the question is declined. |
| Mode, options, commands | Kept for the `acp` commands, and replaced by every later report. |
| Context and cost | The log-only `agent/context` record of the [`dsh-agent`](../../core/agent/README.md) vocabulary: the tokens the agent holds in context, the window it budgets against, and the session cost so far. The token meter's occupancy ring reads it, and `/acp` prints it. A report that repeats the standing record writes nothing. |
| A diff sent with a tool call's result | Kept on the `tool/result` event's `meta`, where the presenters the row declares for its calls draw it as a diff card; the result's text keeps the agent's words. |
| A report after its turn ended | A notice in a turn of its own: a tool call it finished late, or a notice it published. Prose it streams late is dropped. |
| A notice that it asks its model again | One notice saying how many times and why, while its retry notices stay out of the reply; only for an agent whose profile reads them, today Google Antigravity. |

## The acp commands

The row registers four commands for the sessions it drives. `/acp` shows the external agent, its session, the agents to pick from, its modes, its options, the commands it offers inside a prompt, and its context and cost once it reported them. `/acp-agent` lists the agents to pick from and marks the one in effect; `/acp-agent <name>` chooses the agent the next messages run on, which a running turn refuses. `/acp-mode <mode>` switches the session's mode. `/acp-option <option> <value>` sets one option — a model, an effort, a speed — by id or by name, with `true`/`false` for a boolean one; without a value it shows the option as it stands. A switch reaches the agent through `session/set_mode` or `session/set_config_option` and is refused when the agent does not offer it.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `agent` | none | A known agent — `claude-acp`, `codex-acp`, `gemini`, or `antigravity-acp` — whose command and arguments fill in what the row leaves unset. |
| `command` | a known agent's | Executable that serves the external agent over stdio. Required unless `agent` names a known one. |
| `args` | a known agent's, else `[]` | Arguments passed to `command`. |
| `env` | `{}` | Environment variables added on top of the subprocess seam's default ambient base, i.e. the parent environment minus `DSH_*` and proxy names with the user's credentials kept as an interactive shell has them ([unredacted child environments Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)); an explicit `DSH_*` entry arrives as supplied. |
| `credentialEnv` | `{}` | Environment variable → credential reference. Each reference is resolved through the credentials service at every start and handed to the agent as that variable, so no key is written into the preset. |
| `agents` | none | Named agents this row can drive, each an object with the seven keys above. A session picks one with `/acp-agent`. Not together with a top-level `agent` or `command`. |
| `default` | the first entry of `agents` | The agent a session runs until the person picks another. |
| `cwd` | each session's workspace | Working directory of the external process and its session. A relative path resolves against the harness launch directory at load. |
| `protocol` | `1` | ACP version requested at the handshake: `1`, or `2` with a v1 fallback. |
| `authMethod` | the agent's first | Id of the sign-in method this row completes when the agent demands sign-in. |
| `resume` | `true` | Whether a reopened harness session reattaches to the external session its log records. |
| `permission` | `ask` | `ask` puts the agent's own options to the person through the approval seam, as the agent offered them, and sends back the one picked; an answerer that shows no options grants the agent's one-time option, and without an answerer the request fails closed. A question the agent sends as a permission request is never auto-allowed: it is put to the person as that question. `allow` takes the agent's first allow option; `reject` declines every request. |

```yaml
- id: agent-acp
  name: '@deepseek-ai/dsh-agent-acp'
  config:
    agent: claude-acp
    env: {}
    permission: ask
```

```yaml
- id: agent-acp
  name: '@deepseek-ai/dsh-agent-acp'
  config:
    agents:
      claude:
        agent: claude-acp
      codex:
        agent: codex-acp
        credentialEnv:
          OPENAI_API_KEY: OPENAI_API_KEY
    default: claude
    permission: ask
```

## Process lifetime

The external process starts at the first step and serves every later turn of that agent. It is reaped when the agent's scope unwinds, when the person switches to another agent, and a process that exits on its own is replaced by a fresh one at the next turn. Its stderr stays on the harness's own stderr; the addresses it prints during a sign-in are read from it on the way, and its last lines travel with a failed start or a lost connection. The client's known profiles ride on every start: today Google Antigravity's, which withholds the agent's `logout` and refuses a model value that is one of its internal placeholders.

The package has no default export. Cordis loader unwrapping would otherwise hide the named `inject` metadata; see [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md).

## Model Experience

### External-agent prompt

#### What the model sees

The text and the images the person wrote, in their order, as the prompt of the external agent's turn. Context that harness plugins inject into the session log is not forwarded: the external agent owns its context. A person's message without text and without a forwarded image sends the placeholder `(no text content)`.

#### Token effect

The external agent pays for its own context under its own account; nothing from this driver enters a harness model request.

#### KV Cache effect

Independent of every harness request cache. Reuse depends on the external agent's provider and on the content it received, which this driver passes through unchanged.

## Known Limitations and Deferred Work

- **An agent's streamed images follow its text** — the text of a segment is one block, and the images it streamed come after it, whatever order they arrived in; images a tool call reported keep their place in that call's result.
- **Audio is not carried in either direction** — the harness stores no audio attachment, and the client sends no audio block.
- **A document plan is shown as its text** — the notice carries the document verbatim; it is not rendered as Markdown, and its checkboxes do not feed the todo list.
- **Detection resolves the launcher only** — an agent that starts through `npx` is offered wherever `npx` resolves; an adapter that fails to download, or a sign-in nobody completes, shows at the first turn.
- **Only the shipped preset's agent copy is translated** — the Web UI localizes the choice's title and the four shipped agents' hints; a preset a person duplicated shows the catalog's own English for any agent it adds.
- **The `todos` list has one unit** — a composition that mounts the todo tool must leave this row's list out, and the other way round.
- **No attachment, filesystem, terminal, or MCP passthrough** — the client advertises none of these capabilities, so the agent reads and writes its own process's files.
- **A running external call shows only its name and input** — the row's presenters read what the agent reported once the call finished; nothing of the kind or title it carries is known while it runs.
- **A late reply is not shown** — prose the agent streams after its turn ended is dropped; a tool call it finishes and a notice it publishes are reported.
