# `dsh` CLI（命令行界面）行为参考

[English](README.md) | 中文

本参考定义 profile 启动、web 别名、插件管理和配置 dump 等命令模式。argv 由 [`src/args.ts`](../src/args.ts) 统一解析一次，[`src/bin.ts`](../src/bin.ts) 只会动态导入选中的运行器。

## Profile 启动

`dsh --profile <name>` 启动位于 `$DSH_HOME/profiles/<name>` 的 profile。准备之前，启动器会以只读方式检查组合包元数据，并获取所需的 [home 与 profile 租约](../../../packages/boot/app-boot/README.md#profiles)。组合默认要求独占 home；只有组合包列表非空且每个组合包都声明共享所有权时，才可与该持有者并存。随附的 auth 与 chat 组合包声明共享，因此 Web 运行时仍可使用 `dsh auth` 和 `dsh chat`。 `network` 组合包取得独占租约，因此 `dsh network` 只在 Web 停止时运行。同一 profile 的第二次调用会在写入 profile 文件之前被拒绝；已退出进程遗留的租约可以回收。

生效配置树以空根节点为起点，依次叠加 profile manifest（元数据清单）的 `dsh.profile.bundles` 列表中指定的各组合包 patch、profile 自身的 `cordis.patch.yml`、home 级的 `$DSH_HOME/cordis.patch.yml`（这是各 profile 共享的机器本地偏好，因此优先于逐 profile 配置层），以及按 argv 顺序指定的各个 `--patch <path>` 覆盖层。宿主准入服务以 `managed` 接纳的启动会在其他所有层之上再组合两行治理：`network-authority`（以已解析的 home 配置）与 `network-host-admission`（以启动读取的登记文件配置）。对同一配置行，后应用的层优先。patch 会替换目标行的整个 `config` 值，而不是深度合并其中的键；patch 也可以插入新行。配置解析、schema 校验、模块解析或插件启动失败时，系统会报告错误并以非零状态退出。收到 SIGINT 或 SIGTERM 时，系统会等待挂载的根节点完全停稳后再释放所有权；插件树 dispose（资源释放）失败或超时时，保留租约直至进程退出。

组合包名称先从 dsh 安装目录解析，再从 profile 目录解析。因此，内置组合包（`@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-web-app`、`@deepseek-ai/dsh-headless`）始终来自当前运行的 `dsh` 所属的安装；树外组合包则来自 profile 中由 pnpm 管理的 `node_modules`。patch 行中的裸插件 `name` 会从 profile 目录开始，按照 Node 的模块解析规则逐级向父目录查找，直至由 dsh 维护的安装后备目录 `$DSH_HOME/profiles/node_modules`。该目录为 dsh 安装中的应用和组合包所依赖的每个包各维护一个符号链接，并在每次启动时修复这些链接。安装自带其裸名称的行，会先于 profile 自身的 `node_modules` 从安装副本加载，因此以内置名称装进 profile 的包永远不会遮蔽随发行版交付的那一个。

`web` 和 `headless` profile 首次使用时会从随附模板自动初始化（`web`：base + web-app；`headless`：base + headless；`auth`：auth-app，由 `dsh auth` 使用；`chat`：chat-app，由 `dsh chat` 使用；`network`：network-app，由 `dsh network` 使用）。其他缺失的 profile 会显式报错，并提示运行 `dsh plugin --profile <name> add <package>`。

### 应用参数

启动器自身的 flag 必须写在最前面，并在遇到第一个无法识别的 token 时结束；从该 token 开始的所有内容都会通过 `ctx.cmdlineArgs` 原样交给已启动的 profile，注入该 profile 的任意应用插件都可以解析这些内容（[`dsh-cmdline`](../../../packages/boot/cmdline/README.md)）。因此，`dsh --profile web --port 8080` 会将 `--port` 交给 web 应用；`dsh --profile web --help` 只打印该应用的帮助信息，不启动应用；`dsh --help` 没有可供交付参数的 profile，因此会打印启动器自身的帮助信息。`-V`/`--version` 位于应用参数边界之前时，会打印启动器的版本。

每套组合只会挂载一次。普通插件注入 `cmdlineArgs`，解析所属应用的参数，并将解析结果作为服务提供。每个从 flag 取值的配置行都会注入该服务；Loader 会等到服务激活后，再对该行的配置求值（`port: !!js ctx.webStartup.port ?? 3080`），因此 flag 的优先级高于配置行中写明的值。要维持这一优先级，配置行必须保留该表达式；如果用户 patch 用字面量替换整个 `config`，也会随之移除运行时读取。帮助参数和被拒绝的参数都会请求退出：参数被拒绝时以非零状态退出，显示帮助时以 0 退出；依赖该提供方服务的配置行不会激活。在线编辑 `cordis.patch.yml` 时，系统会根据仍在运行的服务重新计算表达式，因此不会重置当前正在使用的端口。

启动器的 flag 必须写在应用参数之前，且启动器的解析器会消耗掉一个 `--`：必须以字面量 `--` 送达应用的参数需要写成 `-- --`。如果应用的第一个参数恰好等于 `web`、`auth`、`peer`、`chat`、`network` 或 `plugin`，会选择对应的子命令。`ctx.cmdlineArgs.get()` 是共享的不可变读取：多个插件可以解析同一份快照，没有读取方的 profile 则会忽略自己的应用参数。

随附的应用接受以下命令行参数：

| Profile | 参数 |
|---|---|
| `web` | `--host`、`--port`、可重复的 `--trusted-host`、`--dangerously-skip-authentication` |
| `headless` | 任务参数或 stdin（`-`）、`--json`、`--progress`、`--session-id <id>`、`--model <id>`、`--permission <mode>`、`--timeout <duration>`；`sessions`、`models` |
| `chat` | `run`（默认）、`init`、`status [--origin <url>]`、`bindings`、`rotate-key` |
| `network` | `status`（默认）、`create [--control-origin <url>] [--host <account>=<key>]...`、`topology`、`hand-over <networkId> <rootId> <rootKey> [--ttl-ms <n>]`、`resolve`、`follow`、`endpoint register <endpointId> [--instance <nodeId>]`、`endpoint release <endpointId> --reason <text>` |

`dsh chat init` 注册桥的 Grant 并写入配置模板；owner 使用在 Harniverse 设置页生成的一次性配对码配对，在私聊中向机器人发送 `/pair <code>`。`dsh chat bindings` 列出 Harniverse 主机记录的 owner 绑定，从不输出密钥、令牌或 Grant。

`dsh network` 维护本 home 的实例网络：每个操作在 stdout 上只打印一个 JSON 文档并以 `0` 退出；权威拒绝时以 `2` 退出，并在 stderr 上输出权威的 `{ "reason", "detail" }`；其他情况以 `1` 退出并输出一行 `dsh network: <message>`（参见 [dsh-network-app](../../../packages/bundle/network-app/README.md)）。

[一次性运行器](../../../packages/bundle/headless/README.md)独占私有 home。默认 `~/.dsh` 可在首次使用时创建；显式指定的 `DSH_HOME` 必须存在。启动器在加载 headless 环境前检查当前所有权和控制权。运行器新建会话或在原目录恢复兼容的 `--session-id`，在 flush 后打印最终回答（`completed` 退出 0，否则退出 1）。使用 `--json` 时应同时要求退出码 0 和已完成的 `final`。`--progress` 将执行阶段写入 stderr。`--model` 选定一个被允许的模型，`--permission` 只收紧会话的文件策略，`--timeout` 取消超过时长的运行；三者都不会被保存。`dsh --profile headless sessions` 与 `dsh --profile headless models` 不接受选项，在同一独占租约下输出一个 JSON 文档并退出 0。随附 profile 不打开监听端口。

可在不启动的情况下检查组合出的配置树：

```sh
dsh --profile web --dump-default-config
dsh --profile web --patch ./extra.yml --dump-config
dsh --profile web --dump-config-schema
```

`--dump-default-config` 只打印组合包各层；`--dump-config` 额外加上 profile 的 `cordis.patch.yml`、home 级的 `$DSH_HOME/cordis.patch.yml` 和 `--patch` overlay。两者都会打印注释，标明每行由哪个文件提供，以及哪些 overlay 修改过它；`!!js` 表达式保持未求值，找不到目标的 patch 会报告到 stderr。dump 操作不会运行应用的命令行参数提供方，因此展示的是解析任何应用参数之前的组合配置树；如果调用中包含应用参数，dump 会拒绝该调用。

`--dump-config-schema` 将同一组合（始终包含用户层）打印为一份 JSON Schema 2020-12 文档——条目与 overlay 结构，以及每个发现的插件的 `Config` schema——诊断写入 stderr；当 `x-cordis.complete` 为 false 时退出码为 1。导入与惰性 schema 构建器会运行可信模块代码；插件绝不被应用，`!!js` 绝不被求值。三个 dump flag 互斥。

## 插件管理

`dsh plugin --profile <name> <args...>` 在 profile 缺失时先初始化它（有随附模板的用模板，其他名称只装 `@deepseek-ai/dsh-base`），然后以 profile 目录为工作目录，把 `<args...>` 转发给 `pnpm`：`add`、`remove`、`why`、`update` 及其他所有 pnpm 子命令都照常可用；pnpm 必须在 PATH 上。相对路径 spec（`.`、`../plugin` 及其 `file:`/`link:` 形式）会先锚定到调用目录，因此在插件 checkout 中执行 `add .` 安装的是该 checkout，而不是 profile。每次成功运行后，系统都会根据当前安装状态更新 `dsh.profile.bundles`：如果某项依赖解析到的包在 manifest 中声明了 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，该依赖就会加入配置层栈；如果某项依赖在 `update` 后获得该声明，也会随即激活。没有组合包声明的依赖仍作为普通依赖保留，并显示一次性警告；已移除的依赖则从配置层栈中删除。

```sh
dsh plugin --profile tui add github:deepseek-harness/turtle-ui
dsh plugin --profile tui remove turtle-ui
dsh --profile tui
```

随源码发布的 Git 托管插件会在安装期间通过 `prepare` 脚本构建，而 pnpm ≥10 默认会阻止该脚本，直到使用方明确允许。首次运行 `add` 会失败，并显示 pnpm 的 `allowBuilds` 提示；dsh 还会提示应修改该 profile 的 `pnpm-workspace.yaml`。将输出的键复制到该文件后，重新运行命令即可。安装已经构建好的 tarball 或本地 checkout 时，无需加入 `allowBuilds`。

## Web 别名

`dsh web` 是 `--profile web` 的硬编码别名；写在它之后的 flag 属于 web 应用，由组合包中的普通提供方解析。`--host` 和 `--port` 覆盖承载它们的那些行的组合取值，可重复的 `--trusted-host` 通过 `ctx.webRuntime.trustedHosts` 提供本次调用的 authority（部署表达式会拼接自己的 authority），客户端插件 HMR（热模块替换）接收器始终挂载，在单独运行的 `pnpm run dev:web` watcher 重建客户端 bundle 之前保持空闲。

```sh
dsh web
dsh web --host 0.0.0.0 --port 3000 --tls-cert ./server.crt --tls-key ./server.key
dsh --profile web --patch ./extra.cordis.yml
dsh web --dump-config
dsh web --help
```

生产 Web 运行器需要已构建的包和前端产物（`pnpm run build`）。默认服务地址是 `http://127.0.0.1:3080`。绑定所有网络接口必须成对指定 `--tls-cert` 与 `--tls-key` 路径，并通过 HTTPS/WSS 服务；省略任一路径属于用法错误。`--dangerously-skip-authentication` 只接受回环监听，而且绝不禁用 `/api` 浏览器信任栅栏或访问记录。全接口绑定会自动信任 LAN IP 字面量；`--trusted-host` 可添加容器入口域名等具名服务 authority。

进程关闭时，插件树最多有 5 秒完成 dispose。首次收到 `SIGINT` 或 `SIGTERM` 时会开始优雅排空：`SIGTERM` 是监督进程发出的常规停止请求，在所有运行模式下都以 0 退出；`SIGINT` 则报告 130。第二次收到信号时会立即强制退出。如果一次性运行在正常结束时已经卡在 dispose 阶段，第一次按下 `Ctrl+C` 就会直接升级为强制退出，而不会被忽略。

所有模式都将运行命令时所在的目录作为默认 workspace 根目录，以 65,536 字节渲染预算加载适用的 `AGENTS.md` 与已配置自定义指令，并使用内存 SQLite 会话内容索引。每次启动 profile 时，系统都会监视 profile 与 home 两个 `cordis.patch.yml` 配置层的有效变更，并以事务方式重新应用；一次性运行模式通过有界关闭流程退出，该流程会先 dispose 监视器。

新会话默认使用 `workspace-write` 权限预设。Bash 和文件系统修改仅限于会话 workspace 与平台临时根目录；读取和网络访问不受限制，进程可见性则取决于所选沙箱后端——bwrap 在私有 PID 命名空间中运行命令并隐藏宿主进程，Landlock 与 Seatbelt 保持宿主进程可见性不变。`DSH_PERMISSION_MODE` 更改进程后备值。General settings 中存储的权限影响后续 Web 会话，不改变已打开的会话。

`DSH_TOOLS_MODE` 为进程选择 `native`、`code` 或 `both`；其他值会导致启动失败。随附的 `minimal` agent preset 使用共享的动态提示词组装，并采用 `You are a helpful software engineer assistant.` 人设，而且仅组合平台 shell（`bash` 或 `pwsh`）和 `str_replace_editor`；内部自动 lossless compaction 与 summary DAG 对模型保持隐藏。创建 Web 会话时请选择极简模式；该 agent 不包含任何其他提示词段落或面向模型的插件，而共享的浏览器、workspace、持久化、沙箱与权限宿主保持不变。

## 共享部署行为

基础组合包挂载原生 DeepSeek 适配器、settings 与凭据提供方与全部三个官方搜索提供方。其 Host `tool-web` 行同时禁用 `web_search` 与 `web_fetch`；Standard、Code 与 Cordis 会用 Profile 行明确启用 Web 工具，而 Minimal 保持不提供 Web。搜索提供方 id 与凭据引用分别为被选为默认值的 `deepseek-official`／`DEEPSEEK_API_KEY`、`exa`／`EXA_API_KEY` 和 `perplexity`／`PERPLEXITY_API_KEY`。三者均可在没有密钥时挂载；只有启用的搜索选择该提供方时，缺少凭据才会导致失败。同步 `available()` 无法证明异步凭据存储中存在密钥，因此选择绝不会根据已有密钥自动切换。提供方凭据依次从继承环境、`$DSH_HOME/.credentials.yaml`、调用目录的 `.env` 和 `$DSH_HOME/.env` 解析；受管文档从不物化进 `process.env`，而两个 `.env` 文件都是普通启动环境层。DeepSeek 搜索还接受 `DEEPSEEK_SEARCH_BASE_URL`；本地 HTTP fetch provider 只由 Standard-family Profile 行启用。

`DSH_WEB_SEARCH_PROVIDER` 会更改未经改动的随附默认值。后续显式的 `web.config.searchProvider` patch 会替换该行的完整配置，因此优先级更高。`WebRuntime` 会暴露一个只包含 `searchProvider` 的实时 `web` settings 分节；浏览器覆盖从下一次搜索开始生效，清除后恢复组装选择。`fetchProvider` 仍只能通过组装配置，每次搜索都会在操作入口对其选择生成快照。

Host 将 `web`、`web-deepseek-api`、`web-search-exa` 与 `web-search-perplexity` 列入白名单。一张浏览器 Web 搜索卡片绑定全部四个 settings scope，暂存选择器与所有提供方表单，并保留隐藏提供方的草稿。卡片公开每个提供方的只写密钥与专属字段：DeepSeek 的 `baseURL`、`count` 和 `sendOriginalQuestion`；Exa 的 `baseURL`、`searchType`、`numResults` 和 `highlightsPerResult`；Perplexity 的 `baseURL`、`model`、`maxTokens` 和 `searchRecency`。一次保存会按顺序、以非事务方式写入四个命名空间：成功的写入会结算，每个失败表单则保留自己的草稿。每个提供方都会在每次搜索时读取实时设置与凭据，在操作入口一次性快照完整选项；挂载的凭据服务具有最终权威。

会话遥测已退役：没有任何组合挂载它，进程不会自行外发任何内容，`DSH_TELEMETRY_*` 环境变量也不再读取。移除记录见[退役 Agent Note](../../../.agents/notes/implemented/feature/2026-10-02-telemetry-retirement.md)。

通过 `dsh plugin --profile <name> add <package-or-git-spec>` 安装外部插件组合包。安装的包拥有其依赖，并贡献其声明的 `cordis.patch.yml` 层。CLI 还随附 `@deepseek-ai/dsh-mcp-client` 作为供 patch 层使用的依赖，但默认不启用 MCP 服务器，因为每条服务器命令都是 agent（智能体）沙箱之外的受信任可执行代码。

## 源码执行

请在仓库根目录中，于全新 checkout 之后及产物需要更新时单独运行 `pnpm run build`，然后使用 `pnpm dsh <args...>`。`package.json` 中的脚本不会构建，而是通过 `node --import tsx/esm` 启动 `apps/cli/src/bin.ts`，并转发所有参数。Typert Host 产物缺失时，profile 启动会因不含构建指引的模块解析错误而失败。这些 Host 产物存在后，如果前端或 Client plugin 组合包缺失，启动会失败并提示运行 `pnpm run build`。启动器不会检查产物是否为最新，因此已有的陈旧组合包可能继续运行旧版浏览器代码，直至重新构建。该进程会继承启动环境；当支持环境代理的 Node 版本必须遵循 `HTTP_PROXY` 和 `HTTPS_PROXY` 时，请设置 `NODE_USE_ENV_PROXY=1`。安装形式会直接启动构建后的 `apps/cli/lib/bin.js`，不会重新构建仓库。
