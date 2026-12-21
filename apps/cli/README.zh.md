# `@deepseek-ai/dsh`

[English](README.md) | 中文

`dsh` 是 DeepSeek Harness 中用于启动 profile 的命令；profile 由多个插件组合包 patch 层按顺序叠加而成，其上再应用用户自己的覆盖配置。[`src/args.ts`](src/args.ts) 负责命令语法，[`src/bin.ts`](src/bin.ts) 只加载选中的运行器。无效命令、来自其他模式的选项、配置错误和启动失败都会以非零状态退出。

## 入口模式

| 命令 | 用途 |
|---|---|
| `dsh --profile <name>` | 启动位于 `$DSH_HOME/profiles/<name>` 的指定 profile。 |
| `dsh --profile headless "job"` | 运行一个全新的持久化会话，打印最终答案并退出。 |
| `dsh web` | `--profile web` 的别名。 |
| `dsh plugin --profile <name> <pnpm args>` | 通过在 profile 目录中转发给 pnpm 来管理该 profile 的插件。 |
| `dsh host-slot <operation>` | 为命令运行所在的账号执行一次宿主账号准入调用；请求是 stdin 上的一个 JSON 文档。 |

运行命令时所在的目录将作为默认 workspace 根目录。`web`、`headless`、`auth`、`chat`、`peer` 和 `network` profile 在首次使用时会从随附模板自动初始化；其他任何 profile 都必须通过 `dsh plugin` 创建。

## 应用参数

启动器只解析自身的 flag，并将其后的所有内容交给已启动的 profile；注入该 profile 的任意应用插件都可以解析这份共享的不可变快照（[`dsh-cmdline`](../../packages/boot/cmdline/README.md)）。因此，启动器的 flag 必须写在最前面；启动器无法识别的第一个 token 标志着应用参数的开始：

```sh
dsh --profile web --port 8080       # --port belongs to the web app
dsh --profile tui --resume <id>     # example, assuming the tui profile is installed; --resume belongs to the terminal app
dsh --profile headless "run the tests"
dsh --profile web --help            # the web app's flags, not the launcher's
dsh --help                          # the launcher's own help
```

## Profile

profile 目录包含一个 `package.json`，其中记录树外插件依赖，以及 profile manifest（元数据清单）`dsh.profile` 和其中按顺序排列的 `bundles` 列表；还包含一个 `cordis.patch.yml`，其中保存用户自己的 patch 层。

配置树以空根为起点，依次叠加以下配置层：
- `dsh.profile.bundles` 中各组合包的 patch
- profile 自身的 `cordis.patch.yml`，然后是 home 级的 `$DSH_HOME/cordis.patch.yml`
- `--patch` 指定的覆盖层
- 对宿主准入服务以 `managed` 接纳的启动，还有治理行 `network-authority` 与 `network-host-admission`，以及 profile 未组合时的存储行

`dsh.profile.bundles` 中列出的组合包先从 dsh 安装目录解析（`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-headless`），再从 profile 自身的 `node_modules` 解析；pnpm 会将树外插件安装到该目录。

`managed` 启动是其 OS 账号的受管实例，启动器会在其他所有层之上组合它必须挂载的内容：`network-authority`（`@deepseek-ai/dsh-network-authority`，`dshHome` 设为已解析的 home）、`network-host-admission`（`@deepseek-ai/dsh-network-host-admission`，`registration` 设为启动读取的登记文件），以及在 profile 未组合时由权威注入的存储行——`storage`、根目录位于 home 下 `storages` 的 `storage-json`，以及基于 `json` 后端的 `storage-domain`——其名称与配置都与 web-app bundle 的组合一致。profile 已经组合的治理行就地配置，已经组合的存储行保持不动，缺失的行则插入。`free`、`exception` 或非受管的启动这些行都不组合。权威行注入 `storageDomain`：`web`、`chat` 与 `peer` 组合包组合了它，而 `headless`、`auth` 与仅含 base 的 profile 没有组合，因此这些 profile 的 `managed` 启动会自行挂载存储行，同样以受管方式启动。配置转储不咨询宿主，也不显示这些行。

使用 `--dump-default-config`、`--dump-config` 和 `--dump-config-schema`（将组合配置树及其插件配置输出为一份 JSON Schema 文档）可在不启动的情况下检查组合结果。

层的确切优先级、flag、关闭行为、部署默认值和源码执行方式，以 [CLI（命令行界面）行为参考](reference/README.md)为准。

## 宿主账号准入

宿主准入服务持有每个 OS 账号的受管占位，而它的 socket 目录仅属主可访问：只有账号自身才能到达自己的 socket。因此，要在另一个账号下诞生或加入实例的上级，会通过 SSH 之类的载体在该账号下运行 `dsh host-slot <operation>`，而不是自行调用服务。该命令从 stdin 恰好读取一个 JSON 请求文档，按每次启动相同的方式查找登记文件（`$DSH_HOST_ADMISSION`，否则为 `/etc/dsh/host-admission.json`），把自身运行所在内核账号的宿主客户端绑定到该账号的 socket，恰好执行一次调用，并把宿主的应答作为一个 JSON 文档打印到 stdout。服务由 `dsh host-admission` 运行，每个操作背后的登记处契约归 [network-host-admission](../../packages/network/network-host-admission/README.md) 所有。

| 操作 | 宿主方法 | stdin 上的请求 |
|---|---|---|
| `reserve` | `host.reserve` | `{ "account": "uid:<n>", "request": <出生预留> }` |
| `abort` | `host.abortReservation` | 预留票据，即 `reserve` 打印的原样内容。 |
| `activate` | `host.activate` | `{ "ticket": <预留票据>, "decision": <已签名决定> }` |
| `prepare-join` | `host.prepareJoin` | `{ "placeholder": <占位>, "expectedLaunches": [...], "freeExceptions": [...], "opId": <操作 id> }` |
| `confirm-join` | `host.confirmJoin` | `{ "decision": <已签名决定> }` |
| `release` | `host.release` | `{ "account": "uid:<n>", "decision": <已签名决定> }`；`account` 默认为命令运行所在的账号。 |
| `rebind` | `host.rebind` | `{ "decision": <旧域中移动成员的那条记录>, "successor": { "networkId", "rootId", "rootKey", "parentId", "parentKey" }, "proof": <新根的已签名记录> }` |
| `custody` | `host.custody` | `{ "rootKey": <状态中钉住的根公钥>, "decision": <根自签的销毁记录> }` |

该命令发给每个宿主方法的恰好是表中列出的字段，文档中的其他内容一律不发。

命令以 `0` 退出，应答位于 stdout；宿主拒绝时以 `2` 退出，并把拒绝信息 `{ "reason", "detail", "retry" }` 作为一个 JSON 文档打印到 stderr；用法错误或传输失败时以 `1` 退出，并在 stderr 上打印一行 `dsh host-slot: …` 诊断。用法错误包括：stdin 不是恰好一个 JSON 对象、请求字段缺失或形态不符、stdin 是终端、平台没有数字账号标识，以及登记文件缺失、无法读取或未列出该账号；无法到达的 socket 属于传输失败。除应答之外，stdout 上从不写入任何内容。

```sh
dsh host-slot reserve < reserve.json
dsh host-slot confirm-join < confirm.json
```

## 开发

生产运行需要已构建的包与前端产物。请在仓库根目录单独运行 `pnpm run build`，然后使用 `pnpm dsh <args...>` 运行 TypeScript 入口并转发所有参数；模块解析约定以[源码执行参考](reference/README.md#source-execution)为准。
