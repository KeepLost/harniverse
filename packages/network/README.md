# Instance network packages

English | [中文](README.zh.md)

These packages carry the authority of a governed tree of Harniverse instances: who may create or admit a node, who may withdraw it, and which signed command committed each fact. The first is a pure library; the others persist its records, expose them, and bind an instance to the account it runs under. Model-facing tools arrive with a later batch. Design rationale lives in [the instance network Agent Note](../../.agents/notes/proposed/architecture/2026-12-16-instance-network-authority-and-gating.md).

| Package | Role | ctx key |
|---|---|---|
| [`network-governance/`](network-governance/README.md) | Signed commands, topology records, rule evaluation, and state transitions | — |
| [`network-authority/`](network-authority/README.md) | Durable root committer, node projection, one-time permits, and the `network` Remote | `networkAuthority` |
| [`network-host-admission/`](network-host-admission/README.md) | Account slots, birth reservations, free-start tickets, and the boot-time admission | `networkHostClient` |
