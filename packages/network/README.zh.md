# 实例网络包

[English](README.md) | 中文

这些包承载一棵受管 Harniverse 实例树的权威：谁可以创建或准入一个节点、谁可以撤出它，以及每条事实由哪条带签名的命令提交。除非下表另有说明，它们都是纯库；持久化、Remote、工具与宿主强制由各自拥有它们的包补上。设计理由见[实例网络 Agent Note](../../.agents/notes/proposed/architecture/2026-12-16-instance-network-authority-and-gating.md)。

| 包 | 角色 | ctx 键 |
|---|---|---|
| [`network-governance/`](network-governance/README.md) | 带签名的命令、拓扑记录、规则求值与状态转移 | — |
