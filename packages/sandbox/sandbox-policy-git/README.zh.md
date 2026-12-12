# @deepseek-ai/dsh-sandbox-policy-git

[English](README.md) | 中文

把仓库 Git 目录的写权限授予目录位于链接 Git worktree 中的会话，该目录由 worktree 与其仓库共享。链接 worktree 把自己的索引、`HEAD` 以及仓库的对象和引用保存在那个目录里（通常是 `<repository>/.git`），它位于 worktree 之外；在 `workspace-write` 下，[沙箱策略](../sandbox-policy/README.md) 以会话不可变的头部目录为其边界，因此没有授权时 `git add` 与 `git commit` 在那里会被拒绝。授权只在运行期存在，绝不随会话存储。

## 行为

### 会话可以写入什么

当会话的头部目录是链接 worktree 的顶层目录时，插件通过 `ctx.sandboxPolicy.registerWritableRoot` 注册该仓库的 Git 目录，并遵循该方法的一切规则：授权只作用于该会话，只影响之后解析策略的操作，绝不波及其他会话或无会话调用。授权覆盖整个 Git 目录，包括 `hooks`、`config` 以及该仓库其他 worktree 的管理目录；用户之后在沙箱外运行的 Git 命令会执行其中找到的钩子与已配置的程序，正如在主检出中工作的会话一样——主检出的根目录本就包含同一个目录。

### 何时读取布局

插件只读取一次布局：在驱动该会话的 Agent 被创建时，包括启动、恢复、清空与压缩。`agent/created` 的监听器不会被等待，因此注册在创建通告之后不久落地；读取绝不会被归为 Agent 的失败，无法读取的布局会以警告报告。释放 Agent 或卸载插件会移除注册；此时仍在进行中的读取不会注册任何东西，卸载会等待它完成。

### 哪些目录符合条件

会话目录中的文件对会话可写，因此仅凭它的 `.git` 文件不能授予任何东西。只有当 Git 目录自身的文件把它命名为一个 worktree 时，目录才符合条件，即 `git worktree add` 写出的布局：

1. `<directory>/.git` 是一个常规文件，其 `gitdir:` 行解析到已存在的 `<common>/worktrees/<name>`。
2. `<common>/worktrees/<name>/commondir` 解析到 `<common>`。
3. `<common>/worktrees/<name>/gitdir` 解析到 `<directory>/.git`。
4. `<common>` 既不包含该目录，也不位于该目录内部。
5. `<common>` 含有一个 `HEAD` 文件、一个 `objects` 目录和一个 `refs` 目录。
6. `<common>/worktrees/<name>` 不位于部署或其他插件已让会话可写的任何目录之内，除非该目录正是本插件授予该会话的 Git 目录。会话可写的指针文件对其上层的目录不能证明任何东西，因此插件既不会经由可写的 `<X>/worktrees/<name>` 授予 `<X>`，也不会把针对某一个管理目录的已配置授权扩大到整个 Git 目录。

绝对与相对指针、裸仓库的 worktree，以及嵌套在另一个 worktree 内的 worktree 都符合条件。主检出无需授权。worktree 的子目录与子模块检出不符合条件。

### 失败

无法读取的布局不授予任何东西，大于 8192 字节的指针文件也是如此。插件记录一条点名该目录的警告；下一次为该目录中的会话创建 Agent 时会重新读取布局。

## 组合

将本插件与 `fs`、`sandboxPolicy` 提供方一起挂载；它没有配置。base bundle 以 `sandbox-policy-git` 行挂载它，因此每个保留该行的 shipped 组合都授予在 linked worktree 中打开的会话写入共享 Git 目录的权限。

```yaml
- name: '@deepseek-ai/dsh-sandbox-policy-git'
```

## 模型体验

### 策略上下文中的额外可写目录

#### 模型看到什么

当授权已注册且会话模式为 `workspace-write` 时，[`dsh-sandbox-policy`](../sandbox-policy/README.md) 贡献的 `sandbox:policy` 上下文会在 `Additional writable directories` 之下列出该仓库的 Git 目录，与会话工作区并列。插件自身不贡献任何文本。

#### Token 效果

授权注册期间，策略上下文中多出一个目录路径；会话目录不是链接 worktree 时什么也不增加。

#### KV Cache 效果

一次注册只在布局读取完成时改变一次策略上下文，由此产生的上下文变更由沙箱策略负责。插件不追加任何消息，也不改写已保留的历史。

## 已知限制与暂缓事项

- **授权覆盖整个 Git 目录** —— `hooks`、`config` 以及该仓库其他 worktree 的管理目录都变为可写，因为注册接口只接受目录，而执行策略没有拒绝列表。
- **仅限顶层目录** —— 目录是 worktree 的子目录或子模块检出的会话得不到授权。
- **每个 Agent 只读取一次** —— Agent 创建之后消失的 Git 目录会保持注册直到 Agent 被释放，在此期间该会话受约束的操作会以 `SANDBOX_INVALID_ROOT` 失败。
- **异步注册** —— 在布局读取完成之前解析策略的操作得不到授权。
- **更早的权限** —— 伪造检查只把指针文件与会话当前可写的内容相比较；在会话拥有更多写权限时（处于 `danger-full-access` 之下，或在会话于此刻打开之前从其他目录）植入的文件能通过检查。
- **常规条目** —— `HEAD`、`objects` 或 `refs` 是符号链接的 Git 目录不符合条件。
- **Windows** —— 插件在 Windows 上不注册任何东西，那里的进程约束忽略额外可写目录；从 worktree 会话写入仓库的 Git 命令在那里需要一次已批准的升级或 `danger-full-access`。
- **没有 Agent 或没有目录的会话** —— 只有头部命名了目录的存活 Agent 的会话才会得到授权。
