# 实例网络包

[English](README.md) | 中文

第一个是纯库；其余的持久化它的记录、暴露它们，把实例绑定到它所运行的账号、在实例之间传递消息与大文件，并把网络呈现在模型面前，又经仪表盘标签页 [dsh-client-ui-network-admin](../client/ui-network-admin/README.md) 呈现在 owner 面前。设计理由见[实例网络 Agent Note](../../.agents/notes/implemented/architecture/2026-12-16-instance-network-authority-and-gating.md)。

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`network-governance/`](network-governance/README.md) | 带签名的命令、拓扑记录、规则求值与状态转移 | — |
| [`network-authority/`](network-authority/README.md) | 持久根提交器、节点投影、一次性许可与 `network` Remote | `networkAuthority` |
| [`network-host-admission/`](network-host-admission/README.md) | 账号占位、出生预留、自由启动票据与启动期准入 | `networkHostClient` |
| [`network-gate/`](network-gate/README.md) | 受管之家的出站策略、网关审查与 peer 调用闸门 | — |
| [`network-queue/`](network-queue/README.md) | 实例之间的队列：broker、收件箱、投递窗口与审计痕迹 | `networkQueue` |
| [`network-transfer/`](network-transfer/README.md) | 在最近共同祖先之下于实例之间传输大文件 | `networkTransfer` |
| [`tool-network/`](tool-network/README.md) | `network_topology` 与 `network_relation` 工具 | — |
| [`tool-network-queue/`](tool-network-queue/README.md) | `network_queue` 工具 | — |
| [`tool-network-transfer/`](tool-network-transfer/README.md) | `network_transfer` 工具 | — |
