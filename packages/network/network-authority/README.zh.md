# @deepseek-ai/dsh-network-authority

[English](README.md) | 中文

实例网络权威的 Cordis 服务（`ctx.networkAuthority`）：能力门控的 `network` Remote 背后的持久根提交器、各节点对根记录的投影，以及执行器结算许可的台账。记录与转移来自 [dsh-network-governance](../network-governance/README.md)；类型声明见[网络子系统](../../../docs/subsystems/network.md)。

## 提交

一条命令只有在记录落盘后才存在。`apply` 用纯归约器评估一个签名信封，用 home 的 P-256 密钥在 `harniverse-network-decision/1:` 下签出决定，写入 `network_authority` 存储域的 `decisions` 表，然后才发布 `network/decision` 并返回回执。一个队列排定全部写入：重放返回原回执，同一操作号配其他内容是 `OP_ID_CONFLICT`，旧版本是 `STALE_REVISION`。写入结果不明时权威停止接单、重开介质、由记录裁决：调用方拿到已提交的回执、`STATE_CORRUPT`，或带 `retry: 'reconnect'` 的 `AUTHORITY_UNAVAILABLE`。

打开时只从记录折叠出历史。缺号、编号错位、签名不是根的，或版本低于宿主水位，都会让有效前缀仍可读而一切不可写：`status` 报告 `read-only` 及原因，`apply`、`ack`、`authorize`、`lease` 拒绝，损坏的介质绝不会被当成空网络。

## Remote

| 方法 | 能力 | 效果 |
|---|---|---|
| `network/apply` | `harniverse.network` | 提交一个信封；返回回执或类型化拒绝。 |
| `network/operation` | `harniverse.network` | 报告查看者的操作号是否已提交。 |
| `network/topology` | `harniverse.network` | 查看者可读的树，取某个已提交版本。 |
| `network/changes` | `harniverse.network` | 一页已签名的决定，以及可推进到的游标。 |
| `network/ack` | `harniverse.network` | 记录查看者已读到的最高版本；持久且单调。 |
| `network/create`、`network/status` | `harniverse.administer` | owner 把本 home 登记为根，或读取权威的状态。 |

每次读取都通过覆盖确切方法与参数的 `NetworkReadProof` 绑定到一个已登记的存活节点。根读全图；节点读自己的祖先路径、自己的子树、这些节点持有的规则，以及触及它们的决定，游标仍会推进过被隐藏的部分。

## 许可、租约与节点

`authorize(input, options)` 向根申请许可：按 deny、individual、delegated、none 的固定顺序判定，许可绑定行动者、执行者、动作、资源摘要和两条路径上的开放准入，并在五秒内过期。`lease(input, options)` 只为配置的 `offlineLeaseMaxMs`、只为业务动作签发离线租约。`consume(token, request, run)` 在令牌的执行者处运行一次操作：许可恰好运行一次，之后每次重复都返回已记录的结果；失败的操作重放为 `OUTCOME_UNKNOWN`；租约只在可信时钟下、截止之前、且没有更新的决定到达时有效。节点用 `bindNode` 绑定，并通过 `ingest` 投影根签名的记录。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `dshHome` | — | 存放根的 `peers/identity.pem` 的 Harness home。 |
| `offlineLeaseMaxMs` | `0` | 根签发的最长租约；`0` 表示不签发。 |
| `hostAccountId` | — | 没有宿主准入绑定提供时，根所在的内核账号。 |

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run packages/network/network-authority
```

## Model Experience

无：本服务不注册工具、提示词或 Session 事件；面向模型的网络工具属于后续批次。

#### KV Cache effect

无；本包不组装任何模型输入。

## Known Limitations and Deferred Work

- **Consumer-visible gap** —— 尚无传输在实例之间传递信封、决定或令牌；出生、加入与执行点检查随各自批次落地。
- **Maintainer constraint** —— 每个 home 的根持有一份独占运行租约；两个进程绝不能提交同一个网络。
