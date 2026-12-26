# Harniverse Architecture

English | [中文](architecture.zh.md)

Harniverse preserves the DeepSeek Harness plugin architecture described here. Read this before changing anything under `packages/`; [package references](../packages/README.md) and [subsystem references](subsystems/README.md) own detailed contracts, while [Agent Notes](../.agents/notes/README.md) own decisions and required verification. It assumes you know Cordis; if you do not, start with the [primer](cordis-primer.md) or the [tutorial](cordis-tutorial/index.md).

## Cordis

[Cordis](cordis-primer.md) is the framework under dsh: plugins contribute services, typed events, and reversible effects to a shared context. Every part of the product is a plugin, including the model adapter, the tool registry, the session log, and the agent loop itself, so every part is replaceable from configuration.

There is no privileged core to patch: you extend dsh by mounting a plugin beside the others, and registrations are effects that unwind when their plugin unloads.

## Profiles and bundles

A running `dsh` is a plugin tree composed at boot from ordered layers.

A **profile** is a named composition stored in the Harness home. It lists the bundles it stacks, holds any out-of-tree plugins it installs, and keeps the user's own `cordis.patch.yml`. `web`, `headless`, and `auth` ship as templates.

A **bundle** is a distribution format for Cordis config rows and the code they mount, so whatever it inserts stays patchable by the layers above it.

Each declares itself in its own `package.json` under a `dsh` field: `dsh.profile` lists a profile's bundles, and `dsh.bundle` points at a bundle's patch file.

[`dsh-base`](../packages/bundle/base/README.md) is the first layer of agent profiles: model adapters, tools, persistence, sandbox and approval policy, settings, credentials, telemetry. [`dsh-web-app`](../packages/bundle/web-app/README.md) adds the browser application; [`dsh-headless`](../packages/bundle/headless/README.md) adds a one-shot runner with no server; [`dsh-auth-app`](../packages/bundle/auth-app/README.md) is a standalone one-shot authentication management profile with no agent or network service.

Layers apply to an empty entry list in this order: each bundle in the profile's listed order, then the profile's `cordis.patch.yml`, then the home-level one, then any `--patch` overlay. A patch targets a row by id and replaces its whole config, or inserts new rows.

To see the tree your machine actually boots:

```sh
dsh --profile web --dump-config
```

Any row it prints can be replaced by a patch of your own. `dsh --profile web --dump-config-schema` prints the same composition (always with its user layer) as one JSON Schema 2020-12 document — entry and overlay structure plus every discovered plugin's `Config` schema — with diagnostics on stderr, an explicit completeness marker (`x-cordis.complete`), and exit code 1 when incomplete.

Composition mechanics are in [app-boot](../packages/boot/app-boot/README.md#profiles); config fields are in the generated [config catalog](config-catalog.md).

## Core packages

Here are some core packages that contribute to the Cordis tree.

| Package | Owns | `ctx` key |
|---|---|---|
| [`core/session`](subsystems/session.md) | The append-only `SessionEvent` log and in-memory store | `ctx.sessions` |
| [`core/system-prompt`](subsystems/system-prompt.md) | Prompt-section and tool-schema assembly | `ctx.systemPrompt` |
| [`core/tools`](subsystems/tools.md) | The scoped tool registry and guarded execution pipeline | `ctx.tools` |
| [`core/agent`](subsystems/core.md) | The `Agent` interface, the agent machine and step-driver registry, live registry, and `agent/*` events | `ctx.agents` |
| [`core/agent-loop`](subsystems/core.md) | The lifecycle owner and the default step driver, the model loop | `ctx.agentLoop` |
| [`core/scope`](subsystems/scope.md) | The per-agent scoped-registration primitive | library, no key |
| [`llm/llm`](subsystems/llm-streaming.md) | Message and stream vocabulary plus the adapter seam | `ctx.llm` |

## Events

Events are the extension points, and picking the right domain is the first decision in most changes.

- **Session events** are durable facts appended to the log and broadcast through `session/event`. Use one when the fact must survive a reload.
- **Agent events** (`agent/*`) carry a live `Agent`: inbox, step, status, request, validation, continuation. Use one to observe or intercept work in flight.
- **Capability events** attach policy and adapters to a seam (`fs/*`, `tools/*`, `telemetry/*`) without importing the loop.

The [event map](event-producer-consumer.md) lists every event's producers and consumers.

## Turn flow

A **step** is one model request plus the tools it calls. A **turn** is zero or more steps: it opens before its first input is claimed and closes once nothing is owed. The machine that owns both lives in `core/agent`; what happens inside a step is a [step driver](subsystems/core.md#step-drivers). The model loop is the default, and a preset can contribute another, such as [`acp/agent-acp`](../packages/acp/agent-acp/README.md) for an external agent.

```text
turn/start
  claim next-step input plus one queued message
  assemble prompt sections + tool schemas
  -> agent/pre-step                   reject | enter(messages)
     reject, or a first enter rewritten empty -> close the turn with no step
     step/start
     append entered messages as user/message
     derive model history from the log
      agent/request -> llm/project-request -> llm/stream -> llm/wire-attempt + llm/reasoning-drop* + assistant/chunk* -> assistant/message
     a reply cut off at the output cap -> agent/max-tokens   inject | continue | fail
        inject queues the continuation notice as next-step input
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tools/finalize-result -> tool/result*
     step/end
     tools owe another request, or next-step input arrived -> claim -> next step
  -> agent/turn-stopping
turn/end
```

`turn/*`, `step/*`, `user/message`, `assistant/*`, `tool/*`, and the log-only `llm/wire-attempt` and `llm/reasoning-drop` are durable session events; the rest are live extension points across three domains. `agent/pre-step`, `agent/request`, `agent/max-tokens`, `llm/stream`, and the four transformable `tools/*` events are waterfalls, whose listeners must call `next()` to delegate; `agent/turn-stopping` is serial and has no `next()`.

Input reaches the driver through one inbox. Some messages wake it immediately; injected context waits in the inbox until another message does. A batch claimed for a step that never opens returns to the head of `next-turn` when the turn fails before `step/start`, and on resume when an interrupted process left the turn open; it runs at the next wake.

A reply the provider ends at the per-request output cap does not close the turn while consecutive cut-off steps stay inside `agent-loop`'s continuation budget: the loop queues a system notice naming the cap and the kept output tokens, and the next step continues the reply. Pressure does not gate the notice: the continuation step meets the same request boundary as any other, so a compaction plugin still compacts at its threshold and still recovers or fails past the context window. `agent/max-tokens` lets a listener take the decision over outright. A cut-off step outside the budget ends the turn as `max-tokens`.

`agent/pre-step` decides what the model sees. Listeners may rewrite the claimed messages or reject them outright; a rejected or empty first claim still closes a durable turn that spent no step, so the log records the attempt. Each step reads the prompt sections and tool schemas that plugins registered; `dsh-context-snapshot` prepends a due runtime-context snapshot ahead of the claimed input here. A compaction that completes inside a step (`agent/request`, overflow recovery) shadows those durable records; the plugins that published them restore them at the request boundary before it is sent.

Agent teardown is one AgentLoop-owned quiescence boundary. It rejects new admission, cancels and drains the driver, unwinds the Agent scope, flushes the exact Session while it remains attached, then detaches the Agent and Session. Consumers close through `AgentHandle.dispose()` or the factory-owned capabilities retained by `ctx.agents.close(id)`; `ctx.agents.closeIfIdle(id)` atomically reserves teardown only from true idle with an empty inbox and treats maintenance as busy. Removing a SessionStore entry directly is never Agent teardown.

Before publishing a live Agent, the driver runs policies registered through `ctx.agents.registerAdmission()`. Plugins own those policies; archival import uses this registration to reject execution of imported history across creation, restoration, and fork entry points.

Details: the [sequence diagram](agent-lifecycle.md), the [tool pipeline](tool-execution-pipeline.md), and [cancellation and error recovery](subsystems/core.md#the-agent-handle).

## Session log

The session log is the source of the context the model sees. `deriveMessages()` projects model history from it, and raw `assistant/chunk` events preserve replay and UI fidelity. Fork, resume, transcripts, telemetry, and persistence all derive from this stream. The non-surface `llm/wire-attempt` event adds adapter transport facts without copying conversation content. The non-surface `llm/reasoning-drop` event records each reasoning chain the route could not replay or the provider removed; after a provider drop the loop's next request carries one derived, unlogged note as its last message, so the model learns that the record is incomplete ([Sessions](subsystems/session.md#the-reasoning-drop-event-llmreasoning-drop)). Windowed restoration preserves absolute event identities and request boundaries; persistence and projection plugins own checkpoint recovery, not the agent loop.

Restoring a long session does not scale with its history. A `zstd` JSONL log records a derived checkpoint at every completed turn, and a cold restore loads only the window after the latest one; earlier events stay on disk and are read on demand through the accessors in [session.md](subsystems/session.md). Live paths — the agent loop, approval, sandbox and supervision modes, titles, plans, todos, goals, hooks, and compaction — read stored facts through those accessors, and only explicit user actions such as export, full replay, and search indexing materialize the complete log ([decision](../.agents/notes/implemented/feature/2026-12-26-session-restore-on-demand.md)).

**Model-visible means logged.** Anything that reaches a model request must be reconstructable from the log, and a runtime invariant asserts it. This is why a new model-visible input requires a new session event: extend `SessionEventMap` and render from the log.

## Capability seams

A **seam** is a swappable capability with three roles: a **Service Definition** declaring the interface, a **Service Provider** implementing it, and a **Consumer** using it, commonly a model-facing tool. A package may combine roles, but one role alone is not a seam; adding a capability means designing all three ([capability graph](capability-seams.md)).

Seams are why one provider swap changes the whole product. Filesystem and subprocess providers share one execution world, so pointing them at a remote sandbox moves Bash, PTY, and LSP with them, with no provider forks. [Subagent providers](subsystems/subagent.md) vary just as widely behind one interface, from a fresh child agent to a delegated turn in another product.

## Where new behavior goes

New behavior attaches to a documented extension point. Changing the loop itself updates this map.

| Goal | Mechanism |
|---|---|
| Add a model provider | register its adapter on `ctx.llm` |
| Add a model-facing capability | register on `ctx.tools`; its schema joins prompt assembly |
| Change capabilities for future sessions | edit the Agent Profile assembly; its recipe plan compiles selection, immutable-member visibility, and owner-declared configuration into the next generation |
| Add shell execution | register a `ctx.shell` backend; the local one spawns through `ctx.subprocess` |
| Add persistent terminal execution | register a `ctx.terminals` backend plus `dsh-tool-terminal` |
| Add a human command | register on `ctx.commands`; it dispatches without a model turn |
| Add background work | register on `ctx.jobs`; `job_*` tools collect or stop it |
| Add filesystem access or policy | register a `ctx.fs` provider or listen to `fs/*` events |
| Confine spawned processes | use a `ctx.sandbox` backend; consumers wrap argv before spawning |
| Intercept a request, tool, or turn | use its `agent/*` or `tools/*` event; `agent/turn-stopping` stops a turn |
| Add model-facing context | call `agent.inject()`; it lands in the next admitted request |
| Republish current runtime context | owned by `dsh-context-snapshot`: durable snapshot appends at step, request, and compaction boundaries, not inbox injection |
| Add UI or editor integration | drive `ctx.agents` and render from `session/event` |
| Add a Web Client Chat node | register a `ConversationNodeDefinition` + keyed renderer |
| Add durable session state | extend `SessionEventMap`; render and replay from the log |
| Project retained images out of requests | register a Session message projection and settle durable omissions through `llm/project-request` |
| Resolve the origin a `session.prompt` declares | listen to `llm/prompt-origin`; [chat-manager](../packages/chat/chat-manager/README.md#prompt-origin) accepts the `bot` channel for the bridge Grant and marks bot-facing prompts |
| Restrict live Agent admission | register a policy on `ctx.agents.registerAdmission()` |
| Generate session titles | register the sole `ctx.sessionTitle` provider |
| Manage a same-session objective | use `ctx.goals`; continue through `agent/*` |
| Fork a live session | `ctx.sessions.fork(source, boundary?, childSessionId?)` |
| Scope a registration to one agent | use that agent's `agent.ctx` |
| Drive an agent with an external engine | contribute a [step driver](subsystems/core.md#step-drivers) through `ctx.agents.registerDriver()` from a preset row; [`acp/agent-acp`](../packages/acp/agent-acp/README.md) does this for an ACP agent |

The [extension cookbook](cookbook/extension-cookbook.md) maps features to capabilities and indexes the step-by-step guides for [packages](cookbook/adding-a-package.md), [tools](cookbook/adding-a-tool.md), [LLM adapters](cookbook/adding-an-llm-adapter.md), and [Chat nodes](cookbook/adding-a-conversation-node.md).
