# @deepseek-ai/dsh-network-host-admission

[English](README.md) | 中文

宿主账号准入：持有每个 OS 账号的受管占位、出生预留与自由启动票据的登记处；在各自 socket 上应答每个账号的本地 IPC；以及在取得任何租约之前先向它询问的启动期客户端。类型声明见[网络子系统](../../../docs/subsystems/network.md)。它约束的对象是 `(宿主安装身份, OS 账号)` 这一对：已受管的账号不能靠换一个 home 或一个 profile 再起一个自由实例。

## 登记处

`HostRegistry` 对每个请求跑一个串行事务，先让每个被接纳的决定落盘再应答；拒绝则不触碰状态。它为每个账号保存一条 `AccountRecord`——其 `Placeholder`、该占位等待的 join、`requiredGovernance` 标志与常设例外——每条带进程代次（使复用的 pid 可见）的存活 `LaunchRecord`、连同各自保留的自由实例与预留时所带控制 origin 的每条 `ReservationRecord`、`ChallengeRecord`，以及宿主已见的最高网络版本。

| 操作 | 效果 | 主要拒绝 |
|---|---|---|
| `admitStart` | 自由账号记录此次启动；受管账号把自己钉住的身份作为 `managed` 接纳，或凭已兑换的票据再接纳一次 `exception` 启动。 | `IDENTITY_MISMATCH`、`FREE_INSTANCE_CONFLICT`、`EXPIRED`、`DENIED` |
| `prepareJoin` | 当每个存活自由实例都在同一次批准的例外之中且运行集未变时，放置该账号的占位；该占位随后等待所指名的 `child.join` 操作。 | `FREE_INSTANCE_CONFLICT`、`HOST_STATE_CHANGED`、`ALREADY_PLACEHELD`、`HOST_NOT_ENFORCED`、`INVALID_REQUEST` |
| `reserve` / `abortReservation` | 当每个存活自由实例都在同一次批准的例外之中时，为一条确切的出生命令占住占位，或在根提交之前释放它。 | `ALREADY_PLACEHELD`、`FREE_INSTANCE_CONFLICT`、`HOST_NOT_ENFORCED`、`INVALID_REQUEST`、`INVALID_PROOF` |
| `activate` | 仅凭根为该预留签名的 `child.create` 决定，且每个存活自由实例仍在该预留的例外之中时，把预留变成占位。 | `INVALID_PROOF`、`FREE_INSTANCE_CONFLICT`、`RESERVATION_ABORTED`、`ALREADY_PLACEHELD` |
| `confirmJoin` | 当根为占位所等待的操作签名的 `child.join` 决定点名该占位的实例时，把占位标记为已 join；同一决定再次出示时应答相同。 | `NOT_PLACEHELD`、`INVALID_PROOF` |
| `challenge` | 为受管实例的上级签发一次自由启动，铸造一个 60 秒的挑战。 | `NOT_PLACEHELD` |
| `release` | 凭结束关系或销毁身份的根签名决定清除占位；在占位的 join 未确认期间，也凭根为该 join 签名的 abort 决定清除。 | `INVALID_PROOF` |
| `watermark` / `observe` | 读取或推进宿主已见的最高版本；绝不倒退。 | `INVALID_REQUEST` |

出生发生在两处。上级提交 `child.create` 之前，`reserve` 为恰好这条命令占住该账号的占位：每个存活自由实例都必须在同一次批准保留运行的例外之中——实例、密钥、home 与启动全都相同——宿主把网络的根身份与这些例外记在预留旁边。完全相同的重复请求应答同一张票据；同一操作 id 配另一份例外列表，或任何批准未保留的存活实例，都是 `FREE_INSTANCE_CONFLICT`。只有当 `activate` 同时带上根签名的 `child.create` 决定时，预留才变成占位：该决定的网络、操作 id、命令摘要、子身份与密钥以及预留 id 必须全部与预留相符，并且每个存活自由实例仍须在预留的例外之中。其余一切都是 `INVALID_PROOF` 或 `FREE_INSTANCE_CONFLICT`，且不触碰状态；放好的占位不等待任何 join。

join 同样发生在两处。`prepareJoin` 在根还不认识该实例时先放好占位，并记下请求方将要提交的 `child.join` 操作。在 `confirmJoin` 看到根为该操作签名的决定之前，占位一直是未确认的；该决定的网络、操作 id 以及边上的子节点必须与占位相符。同一决定再次出示，仍应答 `{ confirmed: true }`。

在根提交该 join 之前，根也可以改为封存这个操作 id。针对未确认占位所等待的 join，一份根签名的 `op.abort` 决定可以经 `release` 释放占位，所以账号绝不会无处可归却仍处于受管，并且可以被再次放置。根已确认的占位，或来自出生的占位，仍然只接受结束其关系或销毁其身份的决定。

占位还携带为新身份的控制通道提供配置的信息。预留或放置它的请求可以指明根的 `controlOrigin`：一个不带路径、查询、片段或凭据的绝对 `http` 或 `https` origin，与提出请求的实例所知道的完全一致；其他一切都是 `INVALID_REQUEST`，且不会预留或放置任何东西。预留把该 origin 记在票据旁边——票据本身不携带它，完全相同的重复请求应答同一张票据并保持已存的 origin 不变——它激活出的占位携带它。`activate` 与 `confirmJoin` 各自把刚刚核验过的根签名决定保存为占位的 `admission`，即该身份的注册凭据：为 join 放置的占位在其 join 确认之前不持有凭据，也没有任何请求能带来它，因为只有宿主自己的核验才能把一份决定放到占位上。`release` 连同这两个成员一起清除占位；状态文件把二者各记为可选成员，因此没有它们的状态文件仍能加载。

自由启动票据绑定挑战、账号、home 与实例；启动必须出示票据点名的那个身份，挑战只兑换一次。宿主无法再核实的启动——读不到启动身份，或 pid 已属于另一个进程——绝不算存活。服务按内核的拼写记录每个 home，不论调用方怎样拼写，所以目录别名绝不会成为第二个 home；票据是被签名的内容，宿主不改写它，签发方必须按启动所报告的拼写命名 home。启动身份就是进程的启动时间：Linux 上读自 proc 文件系统，macOS 上读自 `ps`；两者都没有的平台也没有强制后端，因此不持有受管账号。

## 服务

`runHostAdmission(options)` 是系统级服务；`dsh host-admission` 运行它。它铸造或加载宿主密钥，发布登记文件，并在 socket 根下为每个账号各监听一个 socket。每个账号的目录仅属主可进且归该账号所有，因此由内核本身决定谁能连接：进程只能到达自己账号的 socket，服务依请求到达的 socket 认定账号。登记文件列出服务应答的账号；其他账号下的进程以非受管方式启动。经 socket 通信时，`host.activate` 携带 `{ ticket, decision }`，`host.confirmJoin` 携带 `{ decision }`；与每个请求一样，二者都依请求到达的 socket 认定自己的账号，格式错误的参数是 `INVALID_REQUEST`。`host.reserve` 的 `request` 与 `host.prepareJoin` 的 `placeholder` 都可以携带 `controlOrigin`；该值是否是一个 origin 由登记处判定。以机器管理员身份运行，例如：

```sh
dsh host-admission --state-dir /var/lib/dsh-host --socket-root /run/dsh-host \
  --registration /etc/dsh/host-admission.json --account uid:1001
```

## 启动

[dsh-app-boot](../../boot/app-boot/README.md) 的 `admitBoot` 是每个入口在取得 home 租约之前都要跑的那一次裁决。登记文件不存在或指向其他账号时，启动是非受管的，什么都不变。宿主拒绝时，入口在拥有任何东西之前就停下。裁决带执行域时，入口在任何插件挂载之前先在 Landlock 启动器里再运行一次自己：该启动可读系统、自己的 node 与安装目录，只能写自己的 home 与工作目录。出站网络访问不受约束。`assertGovernanceComposed` 拒绝树中缺少 `network-authority` 行的受管启动；`bindAdmission` 为需要它们的插件发布 `networkHost` 与 `networkWatermark`。受管启动时，`networkHost.slot` 是宿主为该账号持有的占位：网络、根与根的密钥，其后是根的 `controlOrigin` 与 `admission` 决定（只要占位携带它们）。`network-host-admission` 行为已接纳的实例发布受限的 `networkHostClient`。

## 验证

在仓库根目录：

```sh
node_modules/.bin/vitest run packages/network/network-host-admission
```

账号车道以 root 身份、带 `DSH_REQUIRE_ACCOUNT_LANE=1` 运行同一套测试；它在两个非特权 uid 下派生真实进程，并在另外三个账号下运行实例网络的验收行 T23，即 `packages/network/network-authority/tests/t23-three-machines.spec.ts`。两个 socket 套件需要一个能归账号所有的目录，所以只在 Linux 与 macOS 上运行；纯登记处套件在每条车道上都运行，其余文件的覆盖率由 Linux 覆盖车道以满额标准负责。

## Model Experience

无：本包不注册工具、提示词或 Session 事件。

#### KV Cache effect

无；本包不组装任何模型输入。

## Known Limitations and Deferred Work

- **Consumer-visible gap** —— 执行域只约束文件；出站路径需要启动器并未提供的网络命名空间。
- **Consumer-visible gap** —— 只有带着可强制 Landlock 启动器的 Linux 才能持有受管账号；其他平台拒绝纳管，且不影响自由实例。
- **Maintainer constraint** —— 服务信任为它所运行的账号写入登记文件的任何进程；请以机器管理员身份安装登记文件与 socket 根。
