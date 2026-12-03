# `@deepseek-ai/dsh-workspace-file-write`

中文 | [English](README.md)

`ctx.workspaceFileWrite` 是工作台预览编辑占用者背后的 Host Remote：面向工作区（Workspace）作用域、要求 `harniverse.operate` 能力的文件 open/stat/save、独占创建（文件和目录）与重命名（文件或目录），服务用户发起的编辑。它与只读的 `workspace.files.*` 检查 API 相互独立组合——缺少本包（或浏览器侧的 `dsh-client-ui-workspace-editor` 行）时，工作台预览保持只读。

## 服务面

六个方法都以注册 Workspace 的 id 寻址（从不使用 Session），经 Typert 网关在共享 `/api` RPC 通道上暴露为 `workspaceFileWrite/open`、`/stat`、`/save`、`/createFile`、`/createDirectory`、`/rename`。

- **`open(workspaceId, path)`** 完整读取注册 Workspace 根内一个常规文件：≤ 1 MiB、能通过共享 codec 的有序候选链解码、单一换行风格。内容以 LF 规范化返回，附 `FsVersion` 基线与 `{encoding, encodingSource, bom, eol}` 决策。拒绝均为类型化拒绝：混合换行（`mixed-eol`）、不可解码/二进制（`not-text`）、超限（`too-large`）、路径含符号链接（`symlink`）、`.git` 路径段（`git-dir`）、越界（`path-invalid`）、缺失或非常规文件（`not-found`、`not-regular`）。
- **`stat(workspaceId, path)`** 返回文件权威的 `FsVersion` 或 `absent`。watch 推送的 change 帧版本是另一种格式，绝不可与之比较。
- **`save(workspaceId, path, { content, baseVersion, saveId })`** 经 `ctx.fs.writeText` 以 `replaceIfVersion` 写入，因此继承本地后端的按 target 锁（与 Agent 工具共享）、私有暂存、原子发布与 mode/DACL 保留。文件已被改动时以 `stale-version` 连同当前版本拒绝；原编码无法表示的字符以 `unmappable` 连同行列位置拒绝——绝不写入 `?` 字节。编码、BOM 与换行风格在 CAS 窗口内从磁盘文件重新推导（绝不采信线缆传值），并按原样写回。
- **`createFile(workspaceId, path)`** 独占创建一个空文本文件：缺失的中间目录逐段校验并创建，最终条目经 `ctx.fs.writeText` 以 `createIfAbsent` 发布（同样的按 target 锁、私有暂存与原子不替换发布；POSIX 上经暂存原语以仅属主权限发布新文件），并在应答 `{ created: true }` 前以不跟随符号链接的描述符复核。最终条目已被任何对象（文件、目录或符号链接）占用时以 `exists` 拒绝；绝不截断或覆盖任何既有内容。
- **`createDirectory(workspaceId, path)`** 创建一个目录（中间目录的逐段创建与校验同上），语义严格而非 mkdir -p 幂等：最终条目已被任何对象占用即以 `exists` 拒绝，创建后的目录同样经复核后才应答。
- **`rename(workspaceId, path, newPath)`** 重命名或移动一个常规文件或一个目录：源路径按 `open` 的规则解析（拼写上出现符号链接以 `symlink` 拒绝，套接字、FIFO 或设备以 `not-regular` 拒绝），目标路径按 `createFile` 的规则解析（缺失的中间目录逐段创建，任何既有对象以 `exists` 拒绝，指向源自身或目录自身的子树以 `path-invalid` 拒绝），移动是一次字节级 rename，因此条目的字节、权限模式与 inode 原样带走——二进制文件与文本文件一样移动——应答 `{ renamed: true }` 返回时条目只存在于目标处。在大小写不敏感的卷上，仅改大小写的重命名其目标拼写本就解析到源自身，此时移动经由一个唯一的同级中间名跳转。被并发写入者移除的源以 `not-found` 拒绝；跨文件系统的重命名以 `io` 拒绝。

`saveId` 是调用方铸造的幂等标识，弥补 Typert 路径缺失的 mutate 语义：同一 `saveId` 的重试请求回放已记录的结果而不再次写入（128 条结果的 FIFO 上界）。

## 路径规则

硬性规则全部在 Host 侧执行且刻意不可配置：注册 Workspace 根必须仍是其规范目录、请求路径必须是相对且被包含的路径、任何路径段不得为 `.git`、目标的规范形式必须等于其词法拼写（出现符号链接即拒绝）、文件必须是 1 MiB 编辑上限内的常规文件。创建操作按同样的规范同一性规则逐段行走路径——每个缺失的中间目录先创建后复核，符号链接或非目录段即拒绝（`symlink`、`path-invalid`）——然后才独占创建最终条目（已有任何占用者即 `exists`），并通过不跟随符号链接的描述符复核后应答。重命名以同样的方式检视其规范源路径，并把条目移动到同一条行走规则得到的目标位置。写入额外运行在以规范 Workspace 目录为根的显式 `workspace-write` 沙箱策略下。用户保存不经 Agent 沙箱 preset 或审批——应答主体已持有 `harniverse.operate`，与 `terminal.write` 同级——且不记录 Agent 观测，因此 Agent 下一次对同一文件的守卫写入会得到 `FS_STALE_VERSION` 并必须重读。

## 事件与 Agent 提示

每次提交的保存在写入选定点发出 `workspace-file/saved { workspaceId, path, version, bytes }`。本包同时监听该事件，向 canonical cwd 等于该 Workspace 路径的每个活动会话注入一条非唤醒、仅含路径的提示（每次保存至多 32 个会话；同一会话同一路径 10 秒内至多一条）。冷会话不收到；恢复的会话在其下一次认领时看到提示。创建与重命名不发出事件也不注入提示——二者都不是编辑，工作区 watch 推送会自行报告变动的条目。

## Model Experience

### 注入工作区会话的保存提示

#### 模型看到什么

会话收件箱中的一条用户消息（非唤醒：运行中的会话在下一个 step 边界认领，空闲会话在下一次 prompt 时认领），仅携带被编辑的路径——绝不包含内容或 diff。

##### 该字段的逐字文本

```markdown
The user saved an edit to "src/main.ts" in the workbench editor. Your earlier view of that file may be stale; read it again before editing it or relying on its earlier contents.
```

#### Token effect

条件性：每条被认领的提示约 40 token，按会话与路径在 10 秒间距窗口内合并。

#### KV Cache effect

空闲期间仅追加（提示累积到下一次认领）；被认领的提示进入下一请求的 user-message 前缀。保存本身不使任何缓存失效——只是模型此前读取的文件内容成为提示点名的陈旧事实。

## Known Limitations and Deferred Work

- **进程内锁边界** — CAS 窗口由本地后端的进程内按 target 锁保护；其他进程（`bash`、外部编辑器、`git checkout`）仍可在极小的 probe→rename 窗口内交错，与 Agent 工具承担的残余风险相同。
- **提示插件不可单独组合** — 保存提示监听器随本包发布；希望"静默保存"的组合无法在移除 Remote 的同时保留它（调研的 D6 倾向独立的 `workspace-edit-notice` 插件）。
- **远端版本错位** — 组合早于本包的远端 Host 会应答 `service-unavailable`；客户端占用者退回只读回退而不是假设两端同版本。
- **SSH 执行世界** — 工作台编辑的是 Host 本地注册目录；执行世界为 `fs-ssh` 的会话在同名路径下写的是另一个文件系统。
- **重命名是一次 `rename(2)`** — 移动是重新链接目录项而非复制：源与目标位于不同文件系统时以 `io` 拒绝；在 Windows 上被其他进程占用的目录同样以 `io` 拒绝。目标空闲检查与 rename 是两步，并发创建者恰在此间于目标位置发布的条目若为*空*则会被替换；创建操作没有这样的窗口，因为 `mkdir` 与 `O_EXCL` 在内核层面就是独占的。重命名不向 Agent 注入提示，之后向旧路径写入的 Agent 会把该文件重新创建出来。大小写不敏感的卷上仅改大小写的重命名经由一个同级中间名跳转，两次跳转之间崩溃会把条目留在 `.name.dsh-rename-…` 之下。
