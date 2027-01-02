# dsh-agent-tool-presentation

English | [中文](README.zh.md)

The row an [agent preset](../../preset/agent-presets/README.md) carries to say which form of its tools the model sees: `native` (every schema), `code` (only `run_code` plus a generated TypeScript SDK), or `both`.

## Why a row rather than a registry

Development indexes enabled method names, including quota, terminal controls and Cordis where mounted. It declares `tools.skills.load` up front so the model can load a matching skill without first inspecting the function. On-demand calls require a complete declaration in a successful request in this session.

The tool registry cannot move into a preset. Its consumers are all host-plane — [`dsh-agent-loop`](../agent-loop/README.md) reads its scheduler, [`dsh-apiproxy`](../../host/apiproxy/README.md) reads its presenters to render tool cards, and every tool plugin registers into it — and a service only moves down when all of its consumers move with it.

What a preset can own is the **presentation** of that registry. `ctx.tools.presentAs()` declares it for the mounting agent alone, so a PTC session runs beside native ones in one process, each seeing its own catalog. The deployment's `mode` on the [`dsh-tools`](../tools/README.md) row remains the default that agents declaring nothing get.

## What it does

`native` applies immediately. PTC instead waits for `ctx.ptcRuntime`, which is a host-plane service ([`dsh-ptc-runtime-node`](../../ptc-runtime/ptc-runtime-node/README.md)): a preset selecting PTC against a deployment composing no runtime then holds this row pending, and `dsh-agent-presets` refuses the mount naming this id. The alternative — applying optimistically — moves the failure to the session's first request, where the operator can act on neither the preset nor the composition.

`mode` is required rather than defaulted, because a preset without this row already gets the deployment default; an omitted value would mean the row was composed for nothing.

One agent declares one presentation. A second declaration in the same composition is refused rather than merged: two answers to "which form does the model see" is a contradiction, not an override.

`future` is the session-owned form. Development exposes `context_compact` directly and all other enabled members through `run_code`. The row declares the shipped tool plan template, `development` (default), projects each agent's selection into the `tools` SDK (the `tools:sdk` system section and the `tools:sdk-navigation` runtime context), and, when an agent preset roster is composed, offers the plan as the creation choice `toolPlan`. The templates are the package's `./plans` data entry (`PLAN_TEMPLATES`), not a value on the plugin entry, because the headless composition offers the same template through `--tool-plan` without mounting this row. The row also registers the `toolPlan` projection — the template and committed revision a session's `tools/plan` record names — so the session header reads a plan as truthfully for a cold session as for a live one. It does not wait for `ptcRuntime`: a scope under this row is planned from its first moment, so a deployment with no restricted runtime leaves an agent with no reachable tool, and the shipped template, which enables tools, refuses the session at `agent/created`.

## Model Experience

Indirectly, through the projection it selects in `dsh-tools`: `code` presents `run_code` plus a generated SDK section and the rule that only `run_code` may be called directly, `native` presents every tool schema. The selection also decides what may EXECUTE: under `code` the registry resolves a model-direct call naming any other tool to `UNKNOWN_TOOL`, so this row is what keeps the announced surface and the callable surface the same for every agent it covers ([executor-collapse note](../../../.agents/notes/implemented/bug-fix/2026-08-07-code-mode-executor-collapse.md)).

#### KV Cache effect

No direct invalidation; the presentation is fixed when the agent is composed, so its request prefix is stable for the session's life.

## Known Limitations and Deferred Work

- **The runtime stays host-plane** — a preset can select PTC but cannot supply the runtime it needs; a deployment that composes none can compose no PTC preset.
- **`future` is opt-in and the roster is what offers it** — a session starts on the default template, on the creation choice, or (Headless) on `--tool-plan`; inside a running session the plan changes through `tools.plan` / `tools.applyPlan` and the Web editor in `dsh-client-ui-agent-preset`. Switching new sessions to `future` waits on that surface settling and on the long-session gate. On a plan an external MCP tool is reached through the SDK only, and a provider that declares no SDK module sits at the `tools` root.
