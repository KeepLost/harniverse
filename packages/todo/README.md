# todo/ — todo / planning capability family

English | [中文](README.zh.md)

The model-facing todo capability. It is a single **product** package because one agent session owns the list; there is no replaceable provider contract.

| Package | Role | ctx key |
|---|---|---|
| [`tool-todo/`](tool-todo/README.md) | Stores and exposes the session's todo list; optionally reminds the agent to reconcile a stale list. | (registers on `ctx.tools`, and on `ctx.sessionProjections` when composed) |

The child README owns the tool, persistence, and rendering contract.

The event payload is documented on [docs/subsystems/session.md](../../docs/subsystems/session.md).
