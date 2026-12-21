# Instance network packages

English | [中文](README.zh.md)

These packages carry the authority of a governed tree of Harniverse instances: who may create or admit a node, who may withdraw it, and which signed command committed each fact. The first is a pure library; the others persist its records, expose them, and bind an instance to the account it runs under, carry messages and large files between instances, and put the network in front of the model and, through the dashboard tab [dsh-client-ui-network-admin](../client/ui-network-admin/README.md), in front of the owner. Design rationale lives in [the instance network Agent Note](../../.agents/notes/implemented/architecture/2026-12-16-instance-network-authority-and-gating.md).

| Package | Role | ctx key |
|---|---|---|
| [`network-governance/`](network-governance/README.md) | Signed commands, topology records, rule evaluation, and state transitions | — |
| [`network-authority/`](network-authority/README.md) | Durable root committer, node projection, one-time permits, and the `network` Remote | `networkAuthority` |
| [`network-host-admission/`](network-host-admission/README.md) | Account slots, birth reservations, free-start tickets, and the boot-time admission | `networkHostClient` |
| [`network-gate/`](network-gate/README.md) | The outbound policy, gateway reviewer, and peer call gate of a governed home | — |
| [`network-queue/`](network-queue/README.md) | Queues between instances: brokers, inboxes, delivery windows, and the audit trail | `networkQueue` |
| [`network-transfer/`](network-transfer/README.md) | Large file transfer between instances under their nearest common ancestor | `networkTransfer` |
| [`tool-network/`](tool-network/README.md) | The `network_topology` and `network_relation` tools | — |
| [`tool-network-queue/`](tool-network-queue/README.md) | The `network_queue` tool | — |
| [`tool-network-transfer/`](tool-network-transfer/README.md) | The `network_transfer` tool | — |
