# Instance network packages

English | [中文](README.zh.md)

These packages carry the authority of a governed tree of Harniverse instances: who may create or admit a node, who may withdraw it, and which signed command committed each fact. They are pure libraries unless a row below says otherwise; persistence, Remotes, tools, and host enforcement are added by the packages that own them. Design rationale lives in [the instance network Agent Note](../../.agents/notes/proposed/architecture/2026-12-16-instance-network-authority-and-gating.md).

| Package | Role | ctx key |
|---|---|---|
| [`network-governance/`](network-governance/README.md) | Signed commands, topology records, rule evaluation, and state transitions | — |
