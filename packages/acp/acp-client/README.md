# @deepseek-ai/dsh-acp-client

English | [中文](README.zh.md)

The version-neutral Agent Client Protocol (ACP) client core. Any conforming agent is one `AcpAgentDefinition`; `connectAcpAgent` starts it over the [`dsh-subprocess`](../../subprocess/subprocess/README.md) seam, negotiates the protocol, and returns a connection whose sessions stream normalized updates. Sign-in completes when the agent first demands it, and a profile carries what was recorded of a real agent's own behavior on the wire. The library owns the protocol and the process; a consumer owns what it derives from the facts it receives: [`subagent/subagent-acp`](../../subagent/subagent-acp/README.md) collects one answer, and [`acp/agent-acp`](../agent-acp/README.md) writes a session log.

## Connect

```text
const connection = await connectAcpAgent({
  definition: { command: 'agent', args: ['acp'], env: {}, protocol: 1 },
  cwd: '/absolute/workspace',
  spawn: spec => ctx.subprocess.spawn(spec),
  permission: policyAnswerer('reject'),
  signal,
})
```

`connectAcpAgent` spawns the agent, sends `initialize`, and resolves with the live connection. Every failure, a cancelled setup included, rejects with an `AcpError` after the process it started is reaped; `AcpError.kind` names where the failure originated (`spawn`, `handshake`, `auth`, `unsupported`, `protocol`, or `transport`). A failed start and a lost connection carry the agent's last diagnostics in the message, after a moment's wait for the line that says why.

| `AcpConnectOptions` | Default | Meaning |
|---|---|---|
| `definition` | required | The agent: `command`, `args`, explicit `env`, the requested `protocol`, an optional pinned `profile`, and the optional `authMethod` a sign-in completes. |
| `cwd` | required | Absolute working directory of the process and of every session it opens. |
| `spawn` | required | The subprocess seam's spawn function; the agent starts from the seam's default ambient base (the parent environment minus `DSH_*` and proxy names, the user's credentials kept as an interactive shell has them; see the [unredacted child environments Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)) and rides its tree-scoped teardown. |
| `permission` | decline every request | The answerer for the agent's permission requests. |
| `questions` | decline every question | The answerer for the agent's questions. |
| `signIn` | none | What to do for the person while the agent waits for its sign-in: show the addresses it prints, or ask for a terminal sign-in. |
| `profiles` | none | Agent profiles, in precedence order. |
| `clientInfo` | `harniverse` 1.0.0 | The identity this client reports at the handshake. |
| `disposeEofGraceMs` | `6000` | Window after stdin EOF before the teardown escalates. |
| `disposeGraceMs` | `3000` | POSIX grace between SIGTERM and SIGKILL; Windows force-terminates directly. |
| `signal` | none | Cancels the handshake or the v2-to-v1 fallback. |
| `onLateUpdate` | none | Receives every update the agent sends for a session while no turn of that session is open, such as the completion of work it continued after its turn ended. |

The client advertises an optional client capability only when the consumer provides it: form elicitation with `questions`, and terminal sign-in with `signIn.terminal`. It provides no filesystem or terminal to the agent, which self-serves in its own process; a request for such a capability is answered with `Method not found`.

## Protocol versions

`definition.protocol` selects the version the handshake requests. `1`, the default, speaks the stable protocol. `2` requests the Preview protocol and starts a fresh v1 child when the agent answers that it speaks v1 only. An agent that speaks neither version fails the handshake. Both versions map onto the same updates; v1 reports the end of a turn through the `session/prompt` response, so the v1 binding synthesizes the `running` and `idle` states that a v2 agent reports itself.

## Sessions and turns

A connection hosts any number of sessions. `newSession()` opens one in the connection's working directory; `resumeSession()`, `listSessions()`, and `closeSession()` are available only when the agent advertised them and otherwise reject with an `AcpError` of kind `unsupported`. A v2 agent owes all three without advertising them.

`session.prompt(blocks, { signal })` starts one turn and returns its `updates` and its `end`. A session runs one turn at a time: a second prompt while a turn is active rejects. A block the agent's handshake did not admit — an image without the `image` prompt capability — ends the turn with an `AcpError` of kind `unsupported` before anything is sent. Aborting `signal` ends the turn on this client's side at once, as `cancelled`, and sends `session/cancel`; the next prompt waits until the agent is quiet, so a cancelled turn's late updates never reach the one that follows. When the agent process exits, the active turn rejects with a transport error and later work refuses.

An update that arrives after the turn ended would find no turn to deliver to: it reaches `onLateUpdate` instead, or is dropped without one.

A session also carries what the agent offered for it: `modes`, `configOptions`, and `commands`, as last reported. `setMode(modeId)` switches the mode and `setConfigOption(configId, value)` sets one option; each reaches the agent, replaces what the session reports, and rejects when the agent refuses. A session that reported none can be switched nowhere.

## Updates

Every `session/update` arrives as one `AcpUpdate`, in arrival order. A variant this client does not interpret, or a known variant whose fields do not match its contract, arrives as `other` and is never thrown.

| `kind` | Carries |
|---|---|
| `message-chunk`, `thought-chunk` | One streamed content block. |
| `message`, `thought` | A whole-message upsert (v2). |
| `tool-call` | A patch on one tool call: an absent field leaves it unchanged, `null` clears it. |
| `plan` | The agent's plan entries, whole, and the plan's id when the agent keeps several. |
| `plan-document` | A plan the agent keeps as a document: its whole text, the plan's id, and the file it lives in when the agent named one. |
| `plan-removed` | The id of a plan the agent dropped. |
| `usage` | Context-window accounting the agent reported: the tokens in use, the window size, and the session cost once it carried both of its fields. |
| `session-info` | The session title and update time the agent reported. |
| `notice` | A notice for the person. |
| `mode` | The mode now in effect. |
| `config` | Every configuration option as it stands after a change. |
| `commands` | Every command the agent offers inside a prompt. |
| `state` | Foreground work `running`, `idle`, `requires_action`, or `unknown`, with the stop reason once idle. |
| `other` | Any other variant, passed through. |

A profile can read the reply a turn streamed as the agent's own failure notice; such a turn ends with `error` and the notice as its explanation. A profile can also read a message chunk as the agent's notice that it asks its model again: the chunk is kept out of the updates and the cause is listed in the turn's `retries`. |

## Permission requests

The agent's `session/request_permission` reaches the connection's answerer as one `AcpPermissionRequest` with the agent's options; the answer selects one option or withholds consent. A request the profile reads as a question the agent put to the person goes to the questions answerer as that question instead, whatever the permission answerer would have answered, and the option picked is the answer sent. An answerer that throws withholds consent. `policyAnswerer('allow' | 'reject')` supplies the two fixed policies; a connection named without an answerer declines every request.

## Questions

The agent's `elicitation/create` reaches the connection's `questions` answerer as one `AcpQuestionRequest`: the agent's message and one field per requested property — free text, a number, yes or no, or a choice of named values, several allowed where the agent allows it. The answer carries the fields by name, or declines; a field this client cannot express declines the whole request without asking. An answerer that throws cancels the request. A request that asks the person to open an address goes to `signIn.url` instead and is accepted when someone shows it, cancelled when nobody does.

## Sign-in

A connected agent is never asked to sign in until it refuses a request with `Authentication required`. The request that was refused — opening a session, resuming one, or a prompt — then waits while the method is completed, and is sent again: `authenticate` for a method the agent drives, or `signIn.terminal` for one a person completes by running the agent's own program once. Every request refused at the same moment joins the one sign-in in progress; a sign-in that fails or is cancelled is not kept, and the next refusal starts a fresh one. `connection.agent.authMethods` lists what the agent offers, with a terminal method's arguments and environment. While an agent-driven sign-in waits, every address the agent prints on its stderr reaches `signIn.url`, once each. Without a hook for the method the agent offers, the request rejects with an `AcpError` of kind `auth` that names the program to run.

## Agent profiles

Agent-specific behavior is a profile: an id, the `agentInfo.name` values it applies to, and what was recorded of the agent on the wire. `connectAcpAgent` pins the profile `definition.profile` names before the handshake, or selects the first supplied profile whose `agents` lists the name the agent reported. Without a profile the protocol path consults none. A profile carries:

| Member | Effect |
|---|---|
| `customize` | Rewrites agent-bound request params before they are sent. |
| `question` | Reads a permission request that is really a question, and gives the question to put to the person. |
| `failureNotice` | Reads a turn's whole streamed reply as the agent's own notice that the turn could not run. |
| `retryNotice` | Reads a streamed chunk as the agent's notice that it asks its model again. |
| `withheldCommands` | Commands the agent offers that are left out of the session's `commands`. |
| `invalidOptionValue` | Rejects a configuration value the agent reports but cannot serve, before it is sent. |

## Known profiles

`KNOWN_AGENT_PROFILES` holds one profile per agent whose wire behavior was recorded and differs from the protocol's plain reading: [`antigravity.ts`](src/antigravity.ts) for Google Antigravity (`agy acp`), recorded by another ACP client against its 1.4 and 1.5 releases. It asks without forms through permission requests, reports failures and exhausted quota as reply text, repeats a notice while it asks its model again, offers a `logout` that would sign the host's shared account out, and lists internal model placeholders. The other known agents showed no such deviation when they were run.

## Known agents

`KNOWN_AGENTS` is data about the agents the official ACP registry lists that this client was run against or probed: how each is launched over stdio (`command`, `args`), where it reads an API key (`credentialEnv`), how a person signs in (`signIn`), what makes it work on a host in one sentence (`hint`), and the names it reports. `knownAgent(id)` finds one. The protocol path uses none of it; a consumer names one to fill in a definition, and a picker shows a person the `hint`.

## Teardown

`dispose()` ends every active turn with a transport error, closes the connection, and runs the teardown ladder over the seam's public verbs: stdin EOF, the EOF grace, then `terminate()` (SIGTERM, the spawn grace, SIGKILL) and the subprocess owner's whole-tree exit proof. It is idempotent. `disposeAcpChild(child, eofGraceMs)` is the same ladder for a handle a consumer spawned itself.

## Model Experience

Indirectly, through the consumers that derive model-visible facts from normalized updates: [`acp/agent-acp`](../agent-acp/README.md) writes an external agent's output as session events, and [`subagent/subagent-acp`](../../subagent/subagent-acp/README.md) returns one answer to a tool result.

#### KV Cache effect

This library registers no harness model context. It decides only what crosses the wire to an external agent; the consumer that builds the prompt owns every token and its reuse.

## Known Limitations and Deferred Work

- **Audio and embedded-context prompts are not built** — `AcpPromptBlock` carries `text` and `image`; the other capability-gated prompt shapes have no consumer yet.
- **No external session memory** — nothing here records an agent session id across connections; a consumer that needs to reattach stores the id itself and calls `resumeSession`.
- **Only stdio** — the Streamable HTTP and WebSocket transports are drafts in the protocol and have no binding here.
- **One agent has a profile** — Antigravity is the agent whose deviations are recorded; the others showed none when they were run, and a profile is the place for what the next one shows.
- **Late prose is not collected** — every late update reaches `onLateUpdate` as it came; what is worth showing is the consumer's decision.
