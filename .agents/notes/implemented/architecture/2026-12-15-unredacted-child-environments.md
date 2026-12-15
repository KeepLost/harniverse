# Agent Note: Unredacted child environments — credentials reach every process the harness runs, and redaction exists only on the conversation page

Status: implemented

English | [中文](2026-12-15-unredacted-child-environments.zh.md)

## Problem

Five mechanisms in the backend removed the user's credentials from something the agent runs or calls, and each one handed the model an environment that was not the real one. The subprocess seam's default ambient base dropped every name matching `KEY|PASSWORD|SECRET|TOKEN`, so MCP servers, LSP servers, subagent backends, the browser, hooks, and ACP agents started without the user's tokens while, since the [display-only concealment decision](../feature/2026-12-03-display-only-credential-concealment.md), the model's shell had them. The Node and Python program runtimes handed model-written code an empty `process.env` and `os.environ`, the workflow worker thread started with an empty environment, and the desktop Host deleted credential-shaped names from its own environment after the shell had overlaid the login shell's. The owner's ruling (2026-12-15): redaction of passwords and keys exists only as a visual mask in the Web conversation page, so that a screenshot does not show them; nothing that is stored, run, or called may be redacted, and no redaction runs in the backend.

## Decision

- **The seam keeps credentials.** `scrubbedParentEnv()` in [`dsh-subprocess`](../../../../packages/subprocess/subprocess/README.md) is `process.env` minus the managed `DSH_*` names and the proxy names; `SENSITIVE_ENV_PATTERN` is deleted. Every child on the default base — MCP stdio servers, LSP servers, subagent backends, the browser, ACP agents — inherits the user's credentials as an interactive shell has them. `ambientEnv: 'full'` and `dshEnvTombstones()` are unchanged.
- **The program runtimes inherit the ambient environment.** [`dsh-ptc-runtime-node`](../../../../packages/ptc-runtime/ptc-runtime-node/README.md) spawns its worker on the seam's default base and the worker no longer empties `process.env`; only the Electron node selector is dropped before model code runs. [`dsh-ptc-runtime-python`](../../../../packages/ptc-runtime/ptc-runtime-python/README.md) passes the same base instead of `PATH` alone and its bootstrap no longer clears `os.environ`. The execution instructions state what `process.env` holds.
- **The workflow worker inherits the ambient environment** without `DSH_*` names and without an ambient `TSX_TSCONFIG_PATH`.
- **The desktop Host keeps credentials** and still drops Node, Electron, and `DSH_*` execution overrides before the owned profile starts.
- **Display masking is unchanged.** [`dsh-client-ui-secret-mask`](../../../../packages/client/ui-secret-mask/README.md) masks credentials in the conversation page's user bubbles and Tool text. The session log, the model's input, the API wire, and tool execution were never masked and stay as written.

## Alternatives considered

- **Extending the model-facing-shell exception one spawner at a time.** Rejected: that half-measure is what the ruling rejects — the shell saw the real environment while everything the model called through an MCP server, a subagent, or a program ran on a redacted one, and the model could not see the difference.
- **Keeping the program runtime empty because the instructions said so.** Rejected: a program the model writes to call tools is still something the harness runs, and an environment with the credentials removed is a redaction.
- **Removing the proxy isolation as well.** Not taken: the [spawned-proxy isolation decision](../bug-fix/2026-10-01-spawned-proxy-environment-isolation.md) removes proxy names for routing, not because they are secrets. The default base keeps that behavior; only `ambientEnv: 'full'` spawners see the user's proxies.
- **Returning stored API keys over the settings wire.** Out of scope: `describe({ redactSecrets: true })` protects the credential store rather than conversation or tool content, and it is unchanged.

## Consequences

- Every process the harness spawns can read its ambient credentials, including through prompt injection: an MCP server, a subagent, a program, or a hook can print them. A sandbox confines what a child can reach, never what it can read.
- The managed `DSH_*` namespace still reaches a child only as a deliberate entry, so a stale nested-harness identity cannot leak in ambiently.
- Verification: [`dsh-subprocess`](../../../../packages/subprocess/subprocess/README.md) pins a credential-shaped variable in the default child and a `DSH_*` name outside it; the subagent backends pin ambient credentials in the spawned environment; the program runtimes and the workflow worker pin that a credential-shaped probe reaches model-written code while a `DSH_*` probe does not; the desktop Host pins that credentials survive and execution overrides do not. [`tool-text-mask.e2e.ts`](../../../../apps/web/tests/tool-text-mask.e2e.ts) keeps pinning that the conversation page conceals a Tool call's credential while the Trajectory view draws it as written.
