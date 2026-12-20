# `@deepseek-ai/dsh-network-app`

[English](README.md) | 中文

网络维护组合包。`dsh network` 在 home 的独占租约下启动该 profile：它不挂载 Web 服务、认证 Provider 或 Agent，也不监听端口；它在 Web 组合所用的同一份 `storages` 记录之上组合 home 的[网络权威](../../network/network-authority/README.md)。因此该 home 上不能同时运行 Web；第二个持有者会在写入 profile 之前被拒绝。

`network-startup` 解析其余参数并发布 `networkStartup`。每个操作挂载相同的行：存储行、`network-authority` 和 `network-runner`；runner 执行操作，在 stdout 上只打印一个 JSON 文档，然后通过 `ctx.appExit` 请求有界退出。裸 `dsh network` 报告状态。runner 请权威签名的每一条命令都是运行之外的本地入口：权威在签名前把它记入 home 的[入口记录](../../network/network-authority/README.md#the-entry-log)，以本进程所在的内核账号和该 profile 持有的 `home-lease` 为凭据；入口记录容纳不下时以 `ENTRY_LOG_UNAVAILABLE` 拒绝。

| 命令 | stdout 上的文档 |
|---|---|
| `status`（默认） | 权威 `status` 的回答：`mode`（`none`、`normal` 或 `read-only`）、`revision`、`offlineLeaseMaxMs` 和 `acks`；注册网络之后还有 `networkId`、`rootId`、`rootKey` 和 `controlOrigin`，在为另一个网络冻结或已被移交期间带 `successor`。未绑定任何网络的 home 打印 `mode: "none"`。 |
| `create [--control-origin <url>] [--host <account>=<key>]...` | `create` 把本 home 注册为新网络根之后的状态。每个 `--host` 以内核账号和 P-256 公钥命名一个根认可其预留的宿主准入服务；`--control-origin` 是节点访问本根治理 API 所用的裸 `http:` 或 `https:` origin，按权威自身 `controlOrigin` 的方式规范化。已注册的 home 打印其状态，不做任何更改。 |
| `topology` | 在本 home 所持修订处切出的 `{ networkId, rootId, asOfRevision, nodes, endpoints, registrations }`：每个节点带 `nodeId`、其 attached 边的 `parentId`（根为 `null`，边已结束的节点亦然）、`life`、`hostAccountId` 和 `admission`：在未关闭的准入之下为 `attached`，边仍在但准入已关闭为 `withdrawn`，否则为 `none`。 |
| `hand-over <networkId> <rootId> <rootKey> [--ttl-ms <n>]` | 加入方父节点据以构建合并的移交对象：被冻结的 `networkId`、`rootId` 和 `rootKey`，树的 `digest` 与 `snapshot`，目标网络提交或封存该合并所用的 `opId`，同意的 `expiresAt`（十分钟，或 `--ttl-ms`），以及根签名的 `consent`。自冻结起，除合并的结束外，该网络不再提交任何内容。 |
| `resolve` | `{ "kind": ... }`：被冻结的根在结算后所处的状态：本 home 不是被冻结的根时为 `idle`，已移入目标网络时为 `moved`，带 `record`（解除冻结的记录）的 `restored`，或其宿主准入服务既无已确认槽位也无封存记录时的 `waiting`。 |
| `follow` | `{ moved, status }`：应用本 home 投影对自身的说明是否移动了它（离开、提升，或跟随其宿主槽位），以及随后所处的状态。 |
| `entries [--from <time>] [--to <time>]` | 本 home 一个时段内的入口记录，两端都包含：`{ from, to, entries, gaps }`。每条记录带 `seq`、`at`、`networkId`、`principal`、`auth`、`opId` 和 `request`（操作的 `type` 及其 id）；每个缺口指名它所涵盖的 `from` 与 `to`、它的 `cause`（`append-failed`、`damaged` 或 `unreadable`）以及一段 `detail`。`<time>` 是 ISO 8601 时间或 Unix 毫秒；`--from` 默认为记录开头，`--to` 默认为当前时刻。`entries` 为空且没有 `gaps`，只意味着该时段内什么都没有发生。 |
| `endpoint register <endpointId> [--instance <nodeId>]` | `endpoint.register` 决策的回执：`opId`、`revision` 和 `affectedIds`。endpoint 是本 home 提供业务路由的 origin，或网络之外运行时的 `instance:<uuid>`；`--instance` 命名为某个 origin 提供服务的已注册节点，默认为本 home。 |
| `endpoint release <endpointId> --reason <text>` | `endpoint.release` 决策的回执；endpoint 保留其记录，不再承载流量。 |

成功时退出码为 `0` 并打印文档。权威拒绝时退出码为 `2`，在 stderr 上打印 `{ "reason": ..., "detail": ... }`：非根的 home 或已冻结网络上的 `hand-over`、无任何来源指定内核账号或宿主公钥不是 EC 公钥的 `create`、根拒绝的 endpoint。用法错误、对未绑定网络的 home 执行 `topology`（`dsh network: this home is bound to no network`）以及其他任何失败都退出 `1`，各自在 stderr 上打印一行 `dsh network: <message>`。stdout 上不出现其他内容。

权威的 home 取自 `$DSH_HOME`。`--control-origin` 只配置该次调用的权威；根在多次调用之间保持的 origin 是其 profile patch 所配置的那个。根运行所处的内核账号来自宿主准入服务已准入的启动所绑定的宿主，或来自权威行上的 `hostAccountId`：设置它需编辑 profile patch（`$DSH_HOME/profiles/network/patch.yml`），patch 会替换该行的整个 config：

```yaml
- id: network-authority
  config:
    dshHome: !!js process.env.DSH_HOME
    hostAccountId: uid:1000
    controlOrigin: !!js ctx.networkStartup.controlOrigin
```

被准入为 `managed` 的启动会由启动器就地配置权威行（仅带已解析的 home），并在其旁分层挂载受限的宿主准入客户端；`resolve` 和 `follow` 通过该客户端读取宿主槽位，因此在非受管启动上被冻结的根只会等待，也不会跟随任何移动。

其 manifest 未声明 `dsh.bundle.homeOwnership`，因此该 profile 取得独占的 home 租约（参见 [profile 所有权](../../boot/app-boot/README.md#profiles)）。

## Model Experience

None, as this bundle only prints what the home's network authority answers and never creates an Agent or contributes model context itself.

#### KV Cache effect

None; the bundle performs no model request.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — `--control-origin` 只抵达非受管启动的权威行：`managed` 启动时启动器会就地配置该行，因此受管 home 通过其宿主槽位或 profile patch 指定 control origin。
- **Consumer-visible gap** — 权威在挂载时会自行结算一次，因此对于该次结算已完成的移动，`resolve` 和 `follow` 可能报告 `idle` 或 `moved: false`；与 `moved` 一同打印的 `status` 说明 home 当前所处的位置。
