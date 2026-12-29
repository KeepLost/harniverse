# ptc-runtime/ — PTC capability family

English | [中文](README.zh.md)

The PTC capability seam (see [capability seams](../../.agents/notes/implemented/architecture/2026-06-13-capability-seams.md)): a runtime Service Definition for executing one model-written program against host-provided async bindings, capturing what it printed and returned; replaceable providers; and the tool registry's [PTC](../core/tools/README.md) Consumer (`tools: { mode: code }` — the `run_code` tool and the generated TypeScript SDK). Design is in the [PTC Agent Note](../../.agents/notes/implemented/feature/2026-06-15-code-mode.md). **Product** packages.

| Package | Role | ctx key |
|---|---|---|
| [`ptc-runtime/`](ptc-runtime/README.md) | Service Definition and shared vocabulary | `ctx.ptcRuntime` |
| [`ptc-runtime-node/`](ptc-runtime-node/README.md) | TypeScript process PTC backend: async-function, REPL and VM Script evaluators with optional per-Agent retained memory | registers `ctx.ptcRuntime` |

Providers register the service without changing its Consumer. The child READMEs own the program language, isolation, and execution-budget details.

The subsystem reference — run requests/results, binding namespaces, the failure taxonomy — is [docs/subsystems/ptc-runtime.md](../../docs/subsystems/ptc-runtime.md).
