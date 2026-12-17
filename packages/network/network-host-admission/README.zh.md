# @deepseek-ai/dsh-network-host-admission

[English](README.md) | 中文

宿主账号准入：持有每个 OS 账号的受管占位、出生预留与自由启动票据的登记处；在各自 socket 上应答每个账号的本地 IPC；以及在取得任何租约之前先向它询问的启动期客户端。类型声明见[网络子系统](../../../docs/subsystems/network.md)。它约束的对象是 `(宿主安装身份, OS 账号)` 这一对：已受管的账号不能靠换一个 home 或一个 profile 再起一个自由实例。

## 登记处

`HostRegistry` 对每个请求跑一个串行事务，先让每个被接纳的决定落盘再应答；拒绝则不触碰状态。它为每个账号保存一条 `AccountRecord`——其 `Placeholder`、`requiredGovernance` 标志与常设例外——每条带进程代次（使复用的 pid 可见）的存活 `LaunchRecord`、`ReservationRecord`、`ChallengeRecord`，以及宿主已见的最高网络版本。

| 操作 | 效果 | 主要拒绝 |
|---|---|---|
| `admitStart` | 自由账号记录此次启动；受管账号把自己钉住的身份作为 `managed` 接纳，或凭已兑换的票据再接纳一次 `exception` 启动。 | `IDENTITY_MISMATCH`、`FREE_INSTANCE_CONFLICT`、`EXPIRED`、`DENIED` |
| `prepareJoin` | 当每个存活自由实例都在同一次批准的例外之中且运行集未变时，放置该账号的占位。 | `FREE_INSTANCE_CONFLICT`、`HOST_STATE_CHANGED`、`ALREADY_PLACEHELD`、`HOST_NOT_ENFORCED` |
| `reserve` / `abortReservation` / `activate` | 为一条确切的出生命令占住占位、释放它，或把已提交的出生变成占位。 | `ALREADY_PLACEHELD`、`RESERVATION_ABORTED`、`INVALID_PROOF` |
| `challenge` | 为受管实例的上级签发一次自由启动，铸造一个 60 秒的挑战。 | `NOT_PLACEHELD` |
| `release` | 凭结束关系或销毁身份的根签名决定清除占位。 | `INVALID_PROOF` |
| `watermark` / `observe` | 读取或推进宿主已见的最高版本；绝不倒退。 | `INVALID_REQUEST` |

自由启动票据绑定挑战、账号、home 与实例；启动必须出示票据点名的那个身份，挑战只兑换一次。宿主无法再核实的启动——读不到启动身份，或 pid 已属于另一个进程——绝不算存活。服务按内核的拼写记录每个 home，不论调用方怎样拼写，所以目录别名绝不会成为第二个 home；票据是被签名的内容，宿主不改写它，签发方必须按启动所报告的拼写命名 home。启动身份就是进程的启动时间：Linux 上读自 proc 文件系统，macOS 上读自 `ps`；两者都没有的平台也没有强制后端，因此不持有受管账号。

## 服务

`runHostAdmission(options)` 是系统级服务；`dsh host-admission` 运行它。它铸造或加载宿主密钥，发布登记文件，并在 socket 根下为每个账号各监听一个 socket。每个账号的目录仅属主可进且归该账号所有，因此由内核本身决定谁能连接：进程只能到达自己账号的 socket，服务依请求到达的 socket 认定账号。登记文件列出服务应答的账号；其他账号下的进程以非受管方式启动。以机器管理员身份运行，例如：

```sh
dsh host-admission --state-dir /var/lib/dsh-host --socket-root /run/dsh-host \
  --registration /etc/dsh/host-admission.json --account uid:1001
```

## 启动

[dsh-app-boot](../../boot/app-boot/README.md) 的 `admitBoot` 是每个入口在取得 home 租约之前都要跑的那一次裁决。登记文件不存在或指向其他账号时，启动是非受管的，什么都不变。宿主拒绝时，入口在拥有任何东西之前就停下。裁决带执行域时，入口在任何插件挂载之前先在 Landlock 启动器里再运行一次自己：该启动可读系统、自己的 node 与安装目录，只能写自己的 home 与工作目录。出站网络访问不受约束。`assertGovernanceComposed` 拒绝树中缺少 `network-authority` 行的受管启动；`bindAdmission` 为需要它们的插件发布 `networkHost` 与 `networkWatermark`。`network-host-admission` 行为已接纳的实例发布受限的 `networkHostClient`。

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run packages/network/network-host-admission
```

账号车道以 root 身份、带 `DSH_REQUIRE_ACCOUNT_LANE=1` 运行同一套测试；它在两个非特权 uid 下派生真实进程。两个 socket 套件需要一个能归账号所有的目录，所以只在 Linux 与 macOS 上运行；纯登记处套件在每条车道上都运行，其余文件的覆盖率由 Linux 覆盖车道以满额标准负责。

## Model Experience

无：本包不注册工具、提示词或 Session 事件。

#### KV Cache effect

无；本包不组装任何模型输入。

## Known Limitations and Deferred Work

- **Consumer-visible gap** —— 执行域只约束文件；出站路径需要启动器并未提供的网络命名空间。
- **Consumer-visible gap** —— 只有带着可强制 Landlock 启动器的 Linux 才能持有受管账号；其他平台拒绝纳管，且不影响自由实例。
- **Maintainer constraint** —— 服务信任为它所运行的账号写入登记文件的任何进程；请以机器管理员身份安装登记文件与 socket 根。
