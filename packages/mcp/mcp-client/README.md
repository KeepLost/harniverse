# @deepseek-ai/dsh-mcp-client

English | [中文](README.zh.md)

MCP client bridge plugin: connects to external [Model Context Protocol](https://modelcontextprotocol.io/) servers and registers their tools on `ctx.tools`, making them available to the model as native tools under server-qualified names (`mcp__<serverName>__<rawName>`). When `dsh-mcp-resources` is composed, each connection also publishes its resources on `ctx.mcpResources`, exposes the server's instructions as runtime context, and contributes resource members to the capability descriptor.

When `ctx.capabilities` is composed, the instance also registers one effect-owned `mcp-server` descriptor with one immutable member per currently discovered public tool, resource URI, or URI template. Command arguments, environment, headers, credentials, and arbitrary server metadata remain private. A Profile may unload the server or retain an explicit member allowlist; refreshed generations apply the same policy to subsequently discovered tools and resources without disconnecting the Host-shared server process. A Profile-owned MCP row can instead be physically selected by the Profile recipe compiler.

The package also owns the MCP identity, visibility, and refresh contract: `MCP_SERVER_NAME_PATTERN`/`isMcpServerName` (the reserved server namespace), `McpResourceIdentity`/`isMcpResourceIdentity` and `mcpServerCapabilityId`/`mcpResourceMemberId`/`mcpResourceTemplateMemberId` (stable capability ids for servers, resources, and templates), `resolveMcpMemberVisibility` (the pure rule a narrowed Profile applies — an unselected server denies every member; an explicit member allowlist admits exactly the members marked visible), and `classifyMcpRefresh` (reconnect and tool/resource sync stay `'topology'` refreshes inside a running Session's captured capability generation; only Profile member or selection edits are `'composition'` changes that produce a new generation for future assemblies). Visibility is enforced at the wire: `resources/read` of a non-visible URI throws before dispatch, and both `resources/list` and `resources/templates/list` are filtered to visible members. URI-template reads use the SDK matcher.

## Usage

One plugin instance per MCP server in `cordis.yml`:

```yaml
- id: mcp-github
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: github
    transport: stdio
    command: npx
    args: ['-y', '@modelcontextprotocol/server-github']
    env:
      GITHUB_TOKEN: !!js process.env.GITHUB_TOKEN

- id: mcp-web
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: web
    transport: streamable-http
    url: http://localhost:3000/mcp
    headers:
      Authorization: !!js '`Bearer ${process.env.MCP_TOKEN}`'
```

The model sees `mcp__github__create_issue`, `mcp__web__search`, … — the same server-qualified shape Claude Code and Codex use. HMR hot-swaps: editing the entry triggers disconnect + reconnect without process restart; an unchanged `serverName` reproduces identical tool names.

## Shared connections

The direct `cordis.yml` rows above are the standalone mode: one plugin instance owns its transport and registers tools on its own `ctx.tools`. The package additionally exports the host-shared connection core that `dsh-mcp-user-config` composes:

- `McpConnectionsRegistry` (service name `mcpConnections`, merged as `ctx.mcpConnections`) owns one supervisor per configured server for the whole Host, keyed by settings id. The supervisor is transport-only: it connects, reconnects, and synchronizes the tool inventory; it never registers tools itself.
- `McpOwnerPlugin` mounts one shared supervisor as a child fiber (config = a server row plus its settings `serverId`). Activation returns before the first connection attempt settles — the supervisor connects in the background, so slow or unreachable servers never delay composition startup, and fleet connections establish in parallel rather than serially. Startup failures are contained by the owning fleet regardless of `failOnStartupError`, which applies only to standalone activation; the row still surfaces its state through the registry.
- `McpRegistrarPlugin` attaches to one already-running shared connection by `serverId` and projects its tool inventory into the registrar's own scoped `ctx.tools` layer under the same public naming, exposure, and capability rules as standalone mode. Several registrars — one per profile generation — can ride the same connection; their member selections stay independent while the transport and discovery are paid once.
- `probeServer(config, options)` is a one-shot configuration test: connect, read the server identity, page through tool names under explicit caps (`timeoutMs` whole-probe budget, `maxPages`, `maxToolNames`, `signal`), close under a bounded grace. It registers nothing and reserves no namespace; failures return a stage-classified `McpProbeResult` (`./types`) with an independently settled cleanup outcome instead of throwing. `mcpManagement.probe` serves it to the settings page.
- `exposeScopedServer` is the single exposure path both modes share: server prompt context, capability adapter, and resource publishing are derived from the same descriptors, so a registrar's model-facing surface is byte-identical to a standalone instance of the same server.

## OAuth

A Streamable HTTP entry with `oauth` authenticates through OAuth 2.1 instead of a static header, and its connection is passive: it never opens a browser, registers a client, or redirects. It reads one grant record per server through the credentials seam (`ctx.credentials`, read structurally) under the reference `mcp_oauth_<hex of the server key>` — the settings id of a shared owner, or the `serverName` of a standalone row. The record is one self-contained, versioned JSON document that binds the endpoint URL, the authorization server, the client information, and the tokens to each other; no token is ever presented to another endpoint or another authorization server.

- Without a usable grant the connection rests in `waiting-authorization` instead of retrying. The reason is `missing`, `expired`, `binding` (the grant was issued for another endpoint, client id, or scope), `rejected`, or `scope`; tool and resource calls fail with an `McpLocalError` whose code is `MCP_AUTHORIZATION_REQUIRED` and whose message is `MCP OAuth requires authorization: <reason>`, while the last good tool inventory stays listed.
- An access token past its deadline is refreshed before the next request. Refreshes are single-flight and serialized per grant reference for the whole process, and a sign-out or a newly committed grant queues behind a refresh of the same record; a definitive refusal moves the connection to `waiting-authorization`, while a transient failure stays with the ordinary reconnect loop.
- A request refused with 401 is retried once after one forced refresh: a repeated 401 is `rejected`, and a 403 `insufficient_scope` is `scope`. Only requests to the endpoint's own origin carry the bearer and the configured headers; OAuth protocol requests carry neither.
- Every OAuth request and redirect URI must be HTTPS, or HTTP on a loopback host; an `oauth` entry whose endpoint is plain HTTP to another host is refused when the config resolves.
- `probeServer(config, { oauth })` attaches the stored grant when the caller supplies its credentials seam and otherwise reports the missing grant as a connect failure; the probe never starts an authorization.
- After an explicit authorization commits, the connection's `oauth.resume()` makes the supervisor re-judge the grant and connect again; a sign-out clears the grant and brings a connected generation down through the waiting hook.

The explicit authorization itself — discovery, dynamic client registration or the configured `clientId`, the PKCE authorization request, and the code exchange — is owned by [`dsh-mcp-user-config`](../mcp-user-config/README.md) and reaches this package through the `oauth` capability of the shared connection.

## Config

| Field | Transport | Required | Description |
|---|---|---|---|
| `transport` | both | yes | `"stdio"` or `"streamable-http"` |
| `serverName` | both | yes | Namespace for this server's model-facing tool names; `[A-Za-z0-9_-]{1,32}`, unique across live instances |
| `reservationKey` | both | no | Internal owner key for consumers that project the same public namespace into separate scoped registries |
| `command` | stdio | yes | Executable to spawn |
| `args` | stdio | no | Arguments passed to the command |
| `env` | stdio | no | Extra env vars merged on top of the ambient env the stdio server inherits, i.e. the subprocess seam's default base (the parent environment minus `DSH_*` and proxy names, the user's credentials kept as an interactive shell has them; see the [unredacted child environments Agent Note](../../../.agents/notes/implemented/architecture/2026-12-15-unredacted-child-environments.md)) |
| `cwd` | stdio | no | Working directory for the child process |
| `url` | http | yes | MCP server URL |
| `headers` | http | no | Extra headers (e.g. auth tokens); an `Authorization` header cannot be combined with `oauth` |
| `oauth` | http | no | OAuth 2.1 authorization: `true` selects every default; an object sets `clientId`, `scope`, `requestTimeoutMs` (default 10000), and `authorizationTimeoutMs` (default 600000) |
| `toolCallTimeoutMs` | both | no | Timeout per `callTool` invocation (default 60000) |
| `maxInstructionBytes` | both | no | Byte budget for the server's captured instructions, attributed header included (default 32768) |
| `failOnStartupError` | both | no | Reject plugin activation when initial connection or tool synchronization fails (default `false`) |
| `reconnect.enabled` | both | no | Reconnect automatically after a lost connection (default `true`) |
| `reconnect.initialDelayMs` | both | no | First reconnect delay in ms; doubles per consecutive failed attempt (default 500) |
| `reconnect.maxDelayMs` | both | no | Backoff ceiling in ms; also the uptime after which the attempt budget resets (default 30000) |
| `reconnect.maxAttempts` | both | no | Consecutive failed attempts per outage before giving up for good (default 10) |

## Tool naming

Every MCP tool has two names: the raw MCP name (sent on the wire in `tools/call`) and the public name `mcp__<serverName>__<rawName>` registered on `ctx.tools`. Public names are normalized to the DeepSeek function-name contract (64 chars, `[A-Za-z0-9_-]`); when replacement or truncation changes the name, a deterministic 12-hex-char hash of `(serverName, rawName)` is appended so distinct tools never collapse into one name. Names are pure functions of `(serverName, rawName)` — connection order, re-syncs, and other servers never rename a tool.

- Two servers publishing the same raw name (e.g. `search`) coexist under their namespaces.
- A duplicate `serverName` across direct live instances fails the later plugin instance at load. An embedding consumer may supply distinct `reservationKey` values when separate scoped registries intentionally expose the same public namespace.
- A server listing the same tool name twice is rejected as an invalid tool list.
- A foreign registration squatting on this server's namespace rolls back the whole generation (never a partial set), with a loud error.

## Behavior

- On connect: plugin activation awaits `listTools()` and registers each tool via `ctx.tools.register()` under its public name before the composition starts its first turn. Initial connection, discovery, or registration failure is always logged; it rejects activation when `failOnStartupError` is true and otherwise activates with no tools.
- Listens for `notifications/tools/list_changed` → re-syncs; a fetch-phase failure keeps the previous generation registered, while a registration conflict rolls back the attempted generation and leaves no tools from that server.
- Tool execute: `client.callTool({ name: rawName, arguments }, { signal })` with timeout + abort support—the public name is never sent to the server.
- Server instructions: after a successful connect and discovery, the server's initialize instructions are captured literally, attributed (`### MCP server: <serverName>`), then exposed as a verbatim `mcp:<serverName>` runtime-context contribution through the server-context registration (`mcp:<reservationKey>:<serverName>` when a registrar rides a reserved connection, so one reservation key serving several servers keeps one context per server). It reaches each session inside its current runtime-context snapshot, and instructions that arrive or change mid-session are published at the next step without touching the system prompt. Payloads larger than `maxInstructionBytes` fail the attempt like any other synchronization error; giving up on reconnection clears the contribution.
- Resource discovery: when the server advertises the resources capability, the connection drains paginated `resources/list` and `resources/templates/list` into sorted caches after each sync; both inventories publish atomically and a discovery failure is contained (logged, previous caches kept). The cached URIs and templates feed the capability snapshot and change detection that refreshes the running topology.
- Pagination guard: every continuation-cursor drain (tools, resources, and templates) rejects malformed cursors, repeated cursors, and more than 128 pages before the next request instead of looping; empty cursors remain opaque.
- Resource requests: `resources.request` routes `resources/list`, `resources/templates/list`, and `resources/read` over the live connection (connected guard, `toolCallTimeoutMs` timeout, abort-aware) and returns the raw JSON value; the `mcp-resources` tools render it. Profile member visibility is enforced on this surface (see above).
- Canonical success is `{ content: JsonValue[], structuredContent? }`; complete JSON MCP blocks survive for programmatic callers. A supported advertised `outputSchema` validates `structuredContent`; unsupported schema vocabulary falls back to unconstrained `JsonValue`.
- Native/model rendering keeps the existing text projection: text blocks join with newlines while image, audio, resource, and unsupported blocks become placeholders.
- On disconnect/crash: the supervisor restarts the original server config with exponential backoff (`reconnect.initialDelayMs` doubling up to `reconnect.maxDelayMs`) and re-runs discovery on success — the recovered generation replaces the previous one, so tools neither duplicate nor leak. During the outage the last good generation stays registered; calls against it fail until recovery. The supervisor reconnects the same way when a remote server no longer accepts the connection's Streamable HTTP session — a POST answered with HTTP 404, or with HTTP 400 naming the session or an uninitialized server, for example after the server restarts. The expired connection stays open for the reconnect delay, so every request receives its own answer: a call the server refused did not run and is sent once more on the new connection, a call still unanswered when the reconnect starts fails once and is not sent again, and later calls use the new session.
- Reconnection is budgeted per outage: after `reconnect.maxAttempts` consecutive failures the server's tools are unregistered and reconnection stops until an HMR reload or Host restart. A connection that survives past `maxDelayMs` resets the budget, so an occasionally-crashing server recovers indefinitely while a crash-looping one — even with briefly successful connects — still exhausts the cap instead of restarting forever.
- Reconnect states are user-visible in logs: reconnecting (warn, with attempt count and delay), recovered (info), final failure and disabled-loss (error). Disposal cancels any pending reconnect. With `reconnect.enabled: false`, a lost connection keeps tools registered but failing until a reload — the manual-recovery behavior.

A public name is used verbatim only when it reads back unambiguously: a `__` in either part, a raw name that does not start with a letter or digit, a character the contract replaces, a name over 64 characters, or a raw name that already ends like an alias all get the identity hash, so distinct `(serverName, rawName)` pairs never share a public name. Every registered definition carries `providerId` (`mcp:<server id>`) and `operationId` (the raw name) as its stable identity, and a definition from a generation that was replaced or removed fails as stale before any call reaches the transport.

## Services consumed

| Service | Usage |
|---|---|
| `ctx.tools` | Register/unregister MCP tools |
| `ctx.capabilities` | Optionally publish server identity and apply Profile-generation selection |
| `ctx.mcpResources` | Optionally publish the server's resource provider (via `dsh-mcp-resources`) |
| `ctx.systemPrompt` | Optionally register the attributed server-instructions context |
| `ctx.credentials` | Optionally store and read OAuth grant records (read structurally; no package dependency) |

## Model Experience

### Discovered MCP tools

#### What the model sees

After initial discovery succeeds, each advertised MCP tool appears as a native tool named `mcp__<serverName>__<rawName>` (or its deterministic normalized form), with the server-provided description and input schema. A successful re-sync — including the one after an automatic reconnect — replaces the generation; plugin disposal or an exhausted reconnect budget removes it.

#### Token effect

Data-dependent schema cost is paid on every request while the tools are registered. Re-sync replaces rather than accumulates schemas, and the server-qualified name adds tokens to every tool definition and call.

#### KV Cache effect

Prefix-stable while the discovered tool set and schemas are unchanged. A re-sync that adds, removes, renames, or changes a tool replaces definitions and may invalidate reuse from the first changed schema token; a reconnect that recovers an unchanged list reproduces identical definitions and stays prefix-stable.

### Tool-call history and results

#### What the model sees

The public tool name and JSON arguments remain in assistant history. Text result blocks are joined with newlines into one retained Native text result; image, audio, resource, and unsupported blocks become short placeholders there. Their full JSON blocks and optional structured content remain in the execution-local canonical value, and MCP `isError` rejects the call through the registry's error path. While an OAuth-configured server waits for authorization, its calls fail with `MCP OAuth requires authorization: <reason>`. A call the server refused for an expired Streamable HTTP session did not run: after the reconnect it is sent once more, and otherwise the model sees `Error: MCP server session expired; this call was not run. A new call may succeed after the client reconnects. State the server kept for the expired session may be lost.`

#### Token effect

Arguments and mapped text are retained until compaction. Binary and resource payloads are discarded rather than added to context.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Server instructions and resource members

#### What the model sees

A selected server that sends initialize instructions contributes one verbatim `### MCP server: <serverName>` block inside the session's runtime context, never its system prompt. Braces are never interpolated. Concrete resource URIs and URI templates have distinct capability member ids and follow captured Profile allowlists, including inherited global grants. Template reads use the SDK's URI-template matcher. Server and read authorization run before network dispatch; resource and template lists are filtered. Excluded servers contribute neither names nor instructions to that Agent's runtime context.

#### Token effect

The instructions block is bounded by `maxInstructionBytes` (32 KiB by default); the last successful snapshot remains during reconnect backoff and is removed on disposal or exhausted retries. Discovery retains at most 1,024 resource/template identities and 1 MiB of aggregate page data. Each pagination drain admits at most 128 pages and rejects repeated cursors before another request; empty cursors remain opaque values. Complete decoded resource results are limited to 1 MiB, and the shared tools render at most 32 KiB including attribution and truncation notice. Binary payloads and protocol metadata do not enter model text.

#### KV Cache effect

The instructions ride the runtime-context plane, so the system prompt stays prefix-stable whatever they do; unchanged text publishes no new snapshot. A reconnect that recovers identical instructions reproduces the same context text; a Profile member edit is a composition change that rewrites the descriptor for future assemblies.

## Known Limitations and Deferred Work

- **MCP Prompts are not bridged** — Tools and Resources are; server-defined prompts (slash-command-style) have no harness consumer and are deferred.
- **No resource-content subscriptions** — `notifications/resources/list_changed` refreshes URI and template discovery; `resources/subscribe` and per-resource content notifications are not bridged. Discovery publishes both inventories atomically and retains the last good inventory on failure.
- **SDK-owned decoding** — result bounds apply after the transport decodes JSON. They bound retained and rendered results, not the SDK's transient receive allocation. Protocol negotiation and unsupported-version rejection remain SDK-owned; a resource-only server needs no tools capability.
- **Startup timeout is inherited from the MCP SDK** — DSH does not yet expose a connection/discovery timeout. Each initialize or paginated `tools/list` request uses the SDK's 60-second default, so an unresponsive server or cursor chain can delay both activation and teardown while the initial synchronization settles.
- **Reconnect triggers on transport close or an expired Streamable HTTP session** — a crashed stdio child fires it; so does a request the server rejects for its session (HTTP 404, or HTTP 400 whose body mentions the session or an uninitialized server), which uses the configured reconnect budget. A refused event-stream GET alone changes nothing: the supervisor sends one ping, and only a ping rejected for its session starts the reconnect. A tool call whose own request the server refused did not run and is sent once more on the new connection; it runs in the new session, and its result carries no notice that state the server kept for the old session may be lost. That call is not sent again but fails with the not-run message quoted under *What the model sees* when reconnection is disabled, the next connection attempt fails or takes longer than `toolCallTimeoutMs`, the tool is no longer listed, or the new session is rejected as well. A request still unanswered when the delay ends fails once with the SDK's connection-closed error and is not sent again, so of several parallel calls some are sent again and the others fail once. A rejected resource request reports the same not-run failure and is not sent again. A server that reports an expired session with HTTP 200 and a JSON-RPC error is not detected. Other HTTP request failures still surface per request and through the SDK transport's own SSE-stream recovery, so an unreachable HTTP server is retried per call rather than respawned by the supervisor.
- **Native non-text rendering is lossy** — image, audio, and resource payloads become placeholders in model context even though the execution-local canonical value preserves their JSON blocks. Richer Native multimedia projection is deferred.
- **Unsupported MCP output schemas are not enforced** — `structuredContent` falls back to `JsonValue` when the advertised schema uses vocabulary outside the harness subset.
- **Standalone rows have no in-process authorization path** — a `cordis.yml` row with `oauth` only uses a grant already stored under its `serverName`; the settings page authorizes fleet entries only.
- **A grant is bound to its endpoint and OAuth options** — changing `url`, `clientId`, or `scope` moves the connection to `waiting-authorization` with reason `binding` until the user authorizes again; signing out clears the stale grant.
- **An external edit of a grant record is not observed while the connection waits** — the credentials change event is not consumed, so the connection re-judges the grant on its next mount or `resume()`.
