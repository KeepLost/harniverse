# `dsh` CLI behavior reference

English | [中文](README.zh.md)

This reference defines the profile, web-alias, plugin-management, and config-dump command modes. Argv is parsed once through [`src/args.ts`](../src/args.ts), and [`src/bin.ts`](../src/bin.ts) dynamically imports only the selected runner.

## Profile boot

`dsh --profile <name>` boots the profile at `$DSH_HOME/profiles/<name>`. Before preparing it, the launcher inspects bundle metadata read-only and acquires the required [home and profile leases](../../../packages/boot/app-boot/README.md#profiles). Compositions default to exclusive home ownership; a nonempty bundle list whose every bundle declares shared ownership may coexist with that owner. The shipped auth and chat bundles declare sharing, so `dsh auth` and `dsh chat` work while Web runs. The `network` bundle takes the exclusive lease, so `dsh network` runs only while Web is stopped. A second invocation of the same profile is refused before profile writes, and leases left by dead processes are reclaimed.

The effective tree is composed over an empty root by applying, in order: each bundle patch named in the profile manifest's `dsh.profile.bundles` list, the profile's own `cordis.patch.yml`, the home-level `$DSH_HOME/cordis.patch.yml` (machine-local preferences shared by every profile, so it outranks the per-profile layer), and each `--patch <path>` overlay in argv order. A start the host admission service admits as `managed` composes two governance rows above every other layer: `network-authority`, configured with the resolved home, and `network-host-admission`, configured with the registration file the boot read. Later layers win per row; a patch replaces the targeted row's complete `config` value rather than deep-merging keys, and may insert new rows. A parse, schema, resolution, or plugin boot failure is reported and exits nonzero. SIGINT and SIGTERM drain the mounted root before releasing ownership; failed or timed-out tree disposal retains the leases until process exit.

Bundle names resolve from the dsh installation first, then from the profile directory. In-box bundles (`@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`, `@deepseek-ai/dsh-headless`) therefore always come from the same installation as the running `dsh`; out-of-tree bundles come from the profile's pnpm-managed `node_modules`. A bare plugin `name` in any patch row resolves through the profile directory's Node parent-walk, which reaches the maintained installation fallback `$DSH_HOME/profiles/node_modules` (one symlink per package the installation's app and bundles depend on, healed on every launch). A row whose bare name the installation ships loads the installation's copy ahead of the profile's own `node_modules`, so a package installed into the profile under an in-box name never shadows the shipped one.

The `web` and `headless` profiles auto-initialize from shipped templates on first use (`web`: base + web-app; `headless`: base + headless; `auth`: auth-app, behind `dsh auth`; `chat`: chat-app, behind `dsh chat`; `network`: network-app, behind `dsh network`). Any other missing profile fails loud with a hint to run `dsh plugin --profile <name> add <package>`.

### App arguments

The launcher's flags come first and end at the first token it does not recognize; everything from there on is handed to the booted profile verbatim through `ctx.cmdlineArgs`, where any injected app plugin may parse it ([`dsh-cmdline`](../../../packages/boot/cmdline/README.md)). `dsh --profile web --port 8080` therefore reaches the web app's `--port`, `dsh --profile web --help` prints that app's help and boots nothing, and `dsh --help` (no profile to hand it to) prints the launcher's own. `-V`/`--version` prints the launcher's version when it appears before the app-argument boundary.

A composition mounts once. An ordinary plugin injects `cmdlineArgs`, parses this app's arguments, and provides what it resolved as a service; each row configured from flags injects that service, and Loader waits for it before evaluating the row's config (`port: !!js ctx.webStartup.port ?? 3080`). A flag therefore beats the value written beside it. This precedence requires the row to retain that expression; a user patch that replaces the whole `config` with literals removes the runtime read. Help and rejected arguments request exit — nonzero for a rejection, 0 for help — without activating rows that depend on the provider's service. A live `cordis.patch.yml` edit re-evaluates expressions against services that are still up, so it cannot reset a served port.

Launcher flags must come before app arguments, and the launcher's parser consumes one `--`: an app argument that must arrive as a literal `--` needs `-- --`. A first app argument equal to `web`, `auth`, `peer`, `chat`, `network`, or `plugin` selects that subcommand instead. `ctx.cmdlineArgs.get()` is a shared immutable read: multiple plugins may parse the same snapshot, while a profile with no reader ignores its app arguments.

The shipped apps own these command lines:

| Profile | Arguments |
|---|---|
| `web` | `--host`, `--port`, repeatable `--trusted-host`, `--dangerously-skip-authentication` |
| `headless` | task words or stdin (`-`), `--json`, `--progress`, `--session-id <id>`, `--model <id>`, `--permission <mode>`, `--timeout <duration>`; `sessions`, `models` |
| `chat` | `run` (the default), `init`, `status [--origin <url>]`, `bindings`, `rotate-key` |
| `network` | `status` (the default), `create [--control-origin <url>] [--host <account>=<key>]...`, `topology`, `hand-over <networkId> <rootId> <rootKey> [--ttl-ms <n>]`, `resolve`, `follow`, `endpoint register <endpointId> [--instance <nodeId>]`, `endpoint release <endpointId> --reason <text>` |

`dsh chat init` registers the bridge Grant and writes a config template; the owner pairs with a one-time code generated on the Harniverse Settings page, sent to the bot as `/pair <code>`. `dsh chat bindings` lists the owner bindings the Harniverse host records, and never a key, token, or Grant.

`dsh network` maintains this home's instance network: every operation prints exactly one JSON document on stdout and exits `0`, exits `2` with the authority's `{ "reason", "detail" }` on stderr when it refused, and exits `1` with one `dsh network: <message>` line otherwise ([dsh-network-app](../../../packages/bundle/network-app/README.md)).

The [one-shot runner](../../../packages/bundle/headless/README.md) uses an exclusive, private home. The default `~/.dsh` can be created on first use; an explicit `DSH_HOME` must exist. The launcher checks current ownership and control before loading the headless environment. The runner starts a fresh session or resumes a compatible `--session-id` in the original directory. It prints the final answer after flush (exit 0 for `completed`, otherwise 1). With `--json`, require both exit 0 and a completed `final`. `--progress` writes phases to stderr. `--model` selects one admitted model, `--permission` only narrows the session's file policy, and `--timeout` cancels a run that exceeds its duration; none of them is saved. `dsh --profile headless sessions` and `dsh --profile headless models` take no options, print one JSON document under the same exclusive lease, and exit 0. The shipped profile opens no port.

Inspect the composed tree without booting it:

```sh
dsh --profile web --dump-default-config
dsh --profile web --patch ./extra.yml --dump-config
dsh --profile web --dump-config-schema
```

`--dump-default-config` prints only the bundle layers; `--dump-config` adds the profile's `cordis.patch.yml`, the home-level `$DSH_HOME/cordis.patch.yml`, and `--patch` overlays. Both print comments naming the file that supplied each row and every overlay that changed it; `!!js` expressions remain unevaluated, and unmatched patch targets are reported on stderr. A dump never runs app command-line providers, so it shows the composed tree before any app argument is resolved and rejects an invocation that carries app arguments.

`--dump-config-schema` prints the same composition (always with its user layer) as one JSON Schema 2020-12 document — entry and overlay structure plus every discovered plugin's `Config` schema — with diagnostics on stderr; the exit code is 1 when `x-cordis.complete` is false. Imports and lazy schema builders run trusted module code; plugins are never applied and `!!js` is never evaluated. The three dump flags are mutually exclusive.

## Plugin management

`dsh plugin --profile <name> <args...>` initializes the profile when missing (shipped template, or `@deepseek-ai/dsh-base` alone for other names), then forwards `<args...>` to `pnpm` with the profile directory as working directory — `add`, `remove`, `why`, `update`, and every other pnpm verb work unchanged; pnpm must be on PATH. Relative path specs (`.`, `../plugin`, and their `file:`/`link:` forms) are anchored to the invoking directory first, so `add .` from a plugin checkout installs that checkout, not the profile. After every successful run, `dsh.profile.bundles` is reconciled against the installed state: each dependency resolving to a package whose manifest declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` joins the layer stack (so an `update` that gains the declaration activates it), a bundle-less dependency stays plain with a one-time warning, and a removed dependency leaves the stack.

```sh
dsh plugin --profile tui add github:deepseek-harness/turtle-ui
dsh plugin --profile tui remove turtle-ui
dsh --profile tui
```

Git-hosted plugins that ship sources build during install through their `prepare` script, which pnpm ≥10 blocks until the consumer allows it: the first `add` fails with pnpm's `allowBuilds` hint (and a dsh pointer at the profile's `pnpm-workspace.yaml`); copy the printed key there and re-run. Installing a built tarball or a local checkout needs no allowance.

## Web alias

`dsh web` is a hardcoded alias for `--profile web`; the flags after it belong to the web app, whose ordinary bundle provider parses them. `--host` and `--port` override the composed values of the rows that carry them, and repeatable `--trusted-host` contributes invocation authorities through `ctx.webRuntime.trustedHosts` (a deployment expression concatenates its own authorities). The client-plugin HMR receiver is always mounted and stays idle until a separate `pnpm run dev:web` watcher rebuilds client bundles.

```sh
dsh web
dsh web --host 0.0.0.0 --port 3000 --tls-cert ./server.crt --tls-key ./server.key
dsh --profile web --patch ./extra.cordis.yml
dsh web --dump-config
dsh web --help
```

The production Web runner needs built package and frontend artifacts (`pnpm run build`). It serves `http://127.0.0.1:3080` by default. All-interface binding requires paired `--tls-cert` and `--tls-key` paths and serves HTTPS/WSS; omitting either path is a usage error. `--dangerously-skip-authentication` is accepted only on loopback and never disables the `/api` browser-trust fence or access records. LAN IP literals are trusted automatically for an all-interface bind; `--trusted-host` adds named serving authorities such as a container ingress hostname.

Process shutdown gives the plugin tree up to five seconds to dispose. The first `SIGINT`/`SIGTERM` starts that graceful drain — `SIGTERM` is a supervisor's ordinary stop request and exits 0 on every surface, `SIGINT` reports 130; a second signal forces immediate exit. If one-shot normal completion is already stuck in disposal, the first `Ctrl+C` is the escalation and exits immediately instead of being swallowed.

All modes treat the invoking directory as the default workspace root, load applicable `AGENTS.md` and configured custom instructions with a 65,536-byte render budget, and use an in-memory SQLite session content index. Every profile boot watches valid edits of both `cordis.patch.yml` layers (profile and home) and reapplies them transactionally; a one-shot surface exits through its bounded shutdown, which disposes the watchers.

New sessions default to the `workspace-write` permission preset. Bash and filesystem mutations are restricted to the session workspace and platform temporary roots; reads and network access are not confined, while process visibility depends on the selected sandbox backend — bwrap runs commands in a private PID namespace that hides host processes, and Landlock and Seatbelt leave host process visibility unchanged. `DSH_PERMISSION_MODE` changes the process fallback. Stored General-settings permissions affect later Web sessions, not an already-open one.

`DSH_TOOLS_MODE` selects `native`, `code`, or `both` for the process; another value fails at boot. The shipped `minimal` agent preset uses the shared dynamic prompt assembly with persona `You are a helpful software engineer assistant.`, and composes only the platform shell (`bash` or `pwsh`) plus `str_replace_editor`; internal automatic lossless compaction and its summary DAG remain hidden from the model. Select 极简模式 when creating a Web session; every other prompt section and model-facing plugin remains absent from that agent while the shared browser, workspace, persistence, sandbox, and permission host stays in place.

## Shared deployment behavior

The base bundle mounts the native DeepSeek adapter, settings and credential providers, all three official search providers. Its host `tool-web` row disables both `web_search` and `web_fetch`; Standard, Code, and Cordis replace their Profile rows with explicit enabled Web tools, while Minimal keeps Web absent. Search provider ids and credential references are `deepseek-official` (the selected default) / `DEEPSEEK_API_KEY`, `exa` / `EXA_API_KEY`, and `perplexity` / `PERPLEXITY_API_KEY`. All three mount keyless; a missing credential fails only when an enabled search selects that provider, and selection never switches automatically based on available keys because synchronous `available()` cannot prove that an asynchronous credential store contains one. Provider credentials resolve from the inherited environment, `$DSH_HOME/.credentials.yaml`, the invoking directory's `.env`, then `$DSH_HOME/.env`; the managed document is never materialized into `process.env`, while both `.env` files are ordinary launch environment layers. DeepSeek search also accepts `DEEPSEEK_SEARCH_BASE_URL`; the local HTTP fetch provider is enabled only by the Standard-family Profile rows.

`DSH_WEB_SEARCH_PROVIDER` changes the untouched shipped default. An explicit later `web.config.searchProvider` patch wins because a patch replaces the row's complete config. `WebRuntime` exposes a live `web` settings section containing only `searchProvider`; the browser override applies to the next search, and clearing it restores the composed selection. `fetchProvider` remains composition-only, and each search snapshots its selection at operation entry.

The Host allowlists `web`, `web-deepseek-api`, `web-search-exa`, and `web-search-perplexity`. One browser Web search card binds all four settings scopes and stages the selector plus every provider form, retaining hidden-provider drafts. It exposes each provider's write-only key and provider-specific fields: DeepSeek `baseURL`, `count`, and `sendOriginalQuestion`; Exa `baseURL`, `searchType`, `numResults`, and `highlightsPerResult`; Perplexity `baseURL`, `model`, `maxTokens`, and `searchRecency`. One save writes the four namespaces sequentially and non-transactionally: successful writes settle, while each failed form preserves its drafts. Every provider reads live settings and credentials per search, snapshots its complete options once at operation entry, and treats the mounted credentials service as authoritative.

Session telemetry was retired: no row mounts, nothing leaves the process on its own, and the `DSH_TELEMETRY_*` environment variables are no longer read. The [retirement Agent Note](../../../.agents/notes/implemented/feature/2026-10-02-telemetry-retirement.md) records the removal.

Install external plugin bundles through `dsh plugin --profile <name> add <package-or-git-spec>`. The installed package owns its dependencies and contributes its declared `cordis.patch.yml` layer. The CLI also ships `@deepseek-ai/dsh-mcp-client` as a dependency for patch layers, but no MCP server is enabled by default because each server command is trusted executable code outside the agent sandbox.

## Source execution

From the repository root, run `pnpm run build` separately after a fresh checkout and whenever artifacts need updating, then use `pnpm dsh <args...>`. The `package.json` script launches `apps/cli/src/bin.ts` with `node --import tsx/esm` without building and forwards every argument. Missing Typert host artifacts fail profile boot through module-resolution errors without a build instruction. Once those host artifacts exist, missing frontend or client-plugin bundles fail at startup with an instruction to run `pnpm run build`. The launcher does not check freshness, so existing stale bundles can run older browser code until rebuilt. The process inherits the launch environment; set `NODE_USE_ENV_PROXY=1` when a supporting Node version must honor `HTTP_PROXY` and `HTTPS_PROXY`. The installed form launches the built `apps/cli/lib/bin.js` without rebuilding the repository.
