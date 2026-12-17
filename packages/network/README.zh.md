# 实例网络包

[English](README.md) | 中文

第一个是纯库；其余的持久化它的记录、暴露它们，并把实例绑定到它所运行的账号。面向模型的工具随后续批次交付。设计理由见[实例网络 Agent Note](../../.agents/notes/proposed/architecture/2026-12-16-instance-network-authority-and-gating.md)。

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`network-governance/`](network-governance/README.md) | 带签名的命令、拓扑记录、规则求值与状态转移 | — |
| [`network-authority/`](network-authority/README.md) | 持久根提交器、节点投影、一次性许可与 `network` Remote | `networkAuthority` |
| [`network-host-admission/`](network-host-admission/README.md) | 账号占位、出生预留、自由启动票据与启动期准入 | `networkHostClient` |
