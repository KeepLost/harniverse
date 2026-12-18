# @deepseek-ai/dsh-peer-app

[English](README.md) | 中文

一次性 peer 配对管理应用,由 `dsh peer` 启动(启动器别名,等价 `--profile peer`)。startup 插件经 [dsh-cmdline](../../boot/cmdline/README.md) 解析命令树并提供 `ctx.peerStartup`;runner 消费它、对 Harness 家执行一次操作并请求进程退出。

## 命令

| 命令 | 侧 | 行为 |
| --- | --- | --- |
| `peer invite --endpoint <origin> [--name] [--ttl] [--fingerprint]` | 接受方 | 首次使用时铸造家身份,经本地 Grant 注册表签发能力仅限 `harniverse.peer` 的一次性 `dshi1_` 邀请,打印 `dsh-peer:` URI 及其过期时间。 |
| `peer add <uri> [--ssh-host <name>] [--timeout <ms>]` | 发起方 | 解码邀请,直接或经一条 remote-hosts SSH 转发拨号端点,并运行 [dsh-peer-client](../../peer/peer-client/README.md) 的完整配对编排。 |
| `peer list` | 接受方 | 从 `peers.json` 列出已配对 peer。 |
| `peer remove <instance-id>` | 接受方 | 删除记录,并在存在时撤销 `peer-<instanceId>` Grant。 |
| `peer revoke <instance-id>` | 接受方 | 关闭该 peer 的链路，并把记录保留为 `revoked` 墓碑，使旧链路 id 持续被拒；它完成与 peer host 撤销相同的持久关闭。打印 `revoked`、实例 id 与已关闭的链路 id。当组合挂载了受治理的 `networkAuthority` 时，随后以尽力而为的方式把已关闭的链路作为 `peer.close` 命令报告给根。 |
| `peer targets` | 发起方 | 从 `peer-targets.json` 列出配对目标。 |
| `peer forget <instance-id>` | 发起方 | 丢弃一条目标记录。 |
| `peer run <instance-id> <prompt...> [--cwd] [--profile] [--timeout <ms>] [--async] [--attach <path>]...` | 发起方 | 在已配对目标上开启一个被委派会话并等待回复;打印会话行,结算后附回复文本。`--async` 以最小预算提交并打印回执(会话与消息 id),点名 `dsh peer result` 读取方式。 |
| `peer send <instance-id> <session-id> <prompt...> [--timeout <ms>] [--async] [--attach <path>]...` | 发起方 | 向一个被委派会话投递下一回合并以同样方式等待结算;`--async` 改为打印回执。 |
| `peer sessions <instance-id>` | 发起方 | 列出本实例在目标上的被委派会话及活跃状态。 |
| `peer cancel <instance-id> <session-id>` | 发起方 | 取消目标上一个被委派会话的当前回合并打印其终态;空闲会话原样报告最新声明的结算。 |
| `peer result <instance-id> <session-id> <message-id>` | 发起方 | 不投递新提示,只读一个被委派轮次的结算——异步回执背后的人工逃生门。 |
| `peer surface <instance-id> --delegate on\|off --message on\|off --list on\|off --artifacts on\|off` | 发起方 | 在目标上请求一份完整的能力面变更:纯收窄立即生效,含扩张则挂起等待目标 owner 审批,并打印仍生效的能力面。 |
| `peer fetch <instance-id> <path> [--out <dir>]` | 发起方 | 从目标上的 peer 根复制一个有界工作区文件到本 home 的 `peer-downloads/<instance-id>/`(或 `--out`),抵达时核验摘要。 |
| `peer outbox` | 发起方 | 列出本 home 的结算台账(由运行中实例经 `dsh-peer-outbox` 写入);视图永不写入。 |

`--attach`(可重复,至多四个)把本地文件随提示词作为暂存消息工件投递;目标自己的附件上限与面上的 `artifacts` 授权生效。

邀请要求目标注册表中已存在 owner Grant(引导规则);新家只有在其 owner 引导之后才能配对。SSH 拨号的 add 仅接受密钥文件与 agent 主机登录——口令与加密引用登录报 `UNSUPPORTED_CREDENTIALS`,因为一次性进程不解析任何加密凭据。

runner 组合 `remote-hosts-ssh`,使 `--ssh-host` 使用与 remote-hosts 协调器相同的传输拨号,主机记录读自 profile 家的 `remote-hosts.json`。委派命令以同样方式解析目标存储的传输——direct 端点原样拨号,`ssh` 传输在调用存活期内转发到目标的环回端口。

`peer revoke` 是单侧关闭：它经 peer host 的 `revokeStoredPeer`（即 `PeerHost.revokePeer` 无需服务时所做的关闭）持久关闭该 peer 的链路，因此旧载体与旧链路 id 持续被拒。它对未知 peer 回答 `RECORD_NOT_FOUND`，对不持有链路的 peer 回答 `PEER_LINK_REQUIRED`（这样的 peer 应改为删除），对已撤销的 peer 回答 `PEER_LINK_CLOSED`。当组合挂载了治理某个网络的 `networkAuthority` 时，链路在这里持久关闭之后，即作为 `peer.close` 命令尽力报告给根：根的拒绝或不可达在本地不改变任何东西。每个委派动词都经过 peer 客户端的发送侧漏斗，因此在受治理的家里，业务调用与工具一样需要目标的链路与根的许可。

其 manifest 声明 `dsh.bundle.homeOwnership: "shared"`,因此每条命令都可以在 Web 持有 home 租约时运行(见[profile 所有权](../../boot/app-boot/README.md#profiles)):`peer invite` 与 `peer list` 对实例正在服务的家同样可用,`peer outbox` 读取的正是该实例写入的台账。组合把命令树收集的每一个值都交给 runner。Harness 家取 runner 行的 `dshHome`(当某个 patch 层设置了它),否则依次取 `$DSH_HOME`、`~/.dsh`(见[home 路径](../../util/home-paths/README.md))。

## 验证

在仓库根目录:

```sh
node_modules/.bin/vitest run packages/bundle/peer-app
node_modules/.bin/tsc -p packages/bundle/peer-app/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/oxlint --config .oxlintrc.json packages/bundle/peer-app
node_modules/.bin/vitest run apps/cli/tests/profile-ownership.spec.ts
node_modules/.bin/vitest run --config vitest.e2e.config.ts apps/cli/tests/built-bin.e2e.ts
```

包内套件经 Loader 启动随发行版交付的 `cordis.patch.yml`;`apps/cli` 的两个套件分别经源码启动器(在 home 持有者旁边)和构建出的 `bin.js` 启动同一组合。

## Model Experience

无:该应用不注册任何工具、提示或 Session 事件;一次操作后即退出。

#### KV Cache effect

无;本应用不组装任何模型输入。

## Known Limitations and Deferred Work(已知限制与后续工作)

- `peer invite` 经本地注册表文件写邀请;服务实例通过其注册表 watcher 观察变更,因此已停止的实例必须先启动才能兑换邀请。
- 家与服务实例共享,而各 peer 存储不取跨进程锁,因此同一瞬间的两个写入者只保留后写的一方:实例追加记录的同时 `peer remove` 重写 `peers.json`,或者尚未拥有身份的家上双方同时铸造身份(`instance.json`)或签名密钥。每次写入都是原子的,存储不会损坏;受影响的 peer 重新配对即可。
- `peer run` 与 `peer send` 默认同步:预算耗尽而回合仍在运行时打印 `state: 'running'` 并以 0 退出,操作者凭会话与消息 id 经 `dsh peer result` 读取结算;发起方台账不做任何目标不可达时的排队。
- 此处没有邀请列举或撤销命令;`dsh auth code list` 与 `dsh auth code revoke` 对所有邀请类别拥有这些操作。
- `peer revoke` 在一次性进程里向根报告已关闭的链路：此刻拒绝或不可达的根之后不会再由本命令收到报告，而链路在本 home 中保持关闭。
