# Agent Note: 沙箱写根跟随会话的有效目录

Status: implemented

[English](2026-12-29-write-root-follows-effective-directory.md) | 中文

## 问题

有两项决定把会话的 `workspace-write` 根固定在 header cwd 上。[工作目录服务](2026-10-27-session-working-directory.md)把持久化布局、工作区归属和沙箱策略根都留在 header 上，使换目录绝不扩大可写面；[移除模型可见的目录工具](2026-11-23-remove-working-directory-tool.md)又重申 header 是不可变的沙箱根。于是有效目录对模型说的是一回事（`working-directory:current`），而强制执行跟随的是另一回事，并且除了新建会话，没有任何办法移动会话的可写边界。未指定目录创建的会话还会落在 Host 进程的启动目录上，对桌面启动而言那就是启动器所在的任意位置。

## 决策

**每个会话一个工作区，即有效目录。** `SandboxPolicyService.resolve()` 在每次解析时通过 `WorkingDirectoryService.directoryOf()` 读取会话的有效工作目录——最近一条已记录的 `working-directory/change`，否则为 header cwd——并由它派生 `workspace-write` 根。已提交的变更为下一次解析移动可写边界；已经解析过策略的操作和进程保持原策略。未组合该服务时，仍只由 header cwd 决定，与此前一致。

**header 仍是身份。** 持久化布局、工作区归属和 `{{cwd}}` persona 变量继续从 `SessionHeader.cwd` 派生；移动的只有策略根。

**无目录的会话取 OS 用户主目录。** 既无工作区也无 cwd 的 `session.create` 使用 `os.homedir()`，root 用户同样处理；`host.describe` 报告同一个值，使 Web 客户端的默认项目与这类会话的落点一致。部署默认值——`working-directory.defaultDirectory` 与 `sandbox-policy.workspaceRoot`——仍服务于无 cwd 的旧会话和无 agent 的调用。

**由哪个控件切换普通会话的目录仍待定。** 模型没有 `working_directory` 工具，`set()` 也没有生产调用方；本记录确定的是边界跟随何处，而不是由谁移动它。

## 考虑过的替代方案

**继续以 header 为沙箱根。** 一旦记录变更，模型读到一个目录而写入落到另一个目录。否决。

**变更时改写 header cwd。** 存储键、工作区成员关系和持久化布局都以 header 为键，工作目录决定已有记录。再次否决。

**在 header 根之外再加一个可写根。** 它把一个策略归属拆成两个根，每个强制执行的后端都要调和。否决。

**新会话默认取进程 cwd 或可配置目录。** 进程 cwd 取决于启动器——桌面应用从其安装包或 `/` 启动——而配置项没有提出需求的消费方。否决。

## 后果

记录一条 `working-directory/change` 现在会移动可写面，因此调用 `set()` 的人持有这项权限；该调用仍无生产调用方。子代理准入从同一份解析后的策略读取父级工作区，使委派规则与强制执行读到的是同一个值。Web e2e 脚手架把 `HOME` 与 `USERPROFILE` 钉在其临时工作区，空白会话落在那里，任何场景都不会碰开发者真实的主目录。

## 测试

`packages/sandbox/sandbox-policy/tests/policy.spec.ts` 证明写根跟随已记录的变更而 header 保留原始项目，以及无 cwd 的会话仍回退到配置的根。`packages/session/working-directory/tests/working-directory.spec.ts` 证明 `directoryOf()` 只给出已记录的目录，绝不是部署默认值。`packages/host/apiproxy/tests` 覆盖网关；`apps/web/tests/scaffold.ts` 负责钉住主目录。
