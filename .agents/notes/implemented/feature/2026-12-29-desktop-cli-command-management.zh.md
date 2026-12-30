# Agent Note: 桌面端终端命令管理

Status: implemented

[English](2026-12-29-desktop-cli-command-management.md) | 中文

## 问题

桌面应用在已安装的资源内附带完整的 `dsh` CLI 和 Node 运行时，但想在终端里使用 `dsh` 的用户必须另行安装 CLI 包并准备系统 Node。Linux AppImage 只在应用运行期间挂载其资源，因此指向挂载目录的启动器会在桌面应用关闭后失效。各平台注册终端命令的方式不同，而修改 shell 启动文件、替换其他安装的命令或在应用卸载后仍然残留的注册，都是产品决定明确排除的负担。

## 决定

应用菜单中位于**安装更新…**下方的**管理 dsh 命令…**入口驱动[一个对话框流程](../../../../apps/desktop/src/command-management.ts)，其平台适配器[根据运行中的安装固定所有位置](../../../../apps/desktop/src/command-native.ts)。启动器以 Node 模式通过已安装的 Electron 可执行文件运行自带的 CLI 入口，与[桌面外壳](../architecture/2026-09-24-desktop-shell-lifecycle.md)启动自有 Host 的方式一致，因此不需要系统 Node，并且在应用关闭后仍可使用：

- Linux：`~/.local/bin/dsh` 是 Bash 脚本。AppImage 安装每次调用时通过 `--appimage-mount`、`setsid` 和 `setpriv --pdeathsig` 私有地重新挂载镜像，挂载随 CLI 结束；解包目录构建直接运行其可执行文件。
- macOS：`/usr/local/bin/dsh` 是 `sh` 脚本。目录不可写时，同一操作通过 `osascript` 和 Node 模式工作进程 `lib/command-manager-entry.js` 在管理员授权下重新执行，其目标在升权前已固定并校验。
- Windows：`%LOCALAPPDATA%\Harniverse\bin\dsh.cmd` 由 PowerShell 脚本注册，该脚本把此目录加到用户级 `PATH` 的最前面，保留其他所有条目，在 `HKCU\Software\KeepLost\Harniverse\Command` 下记录归属，并广播环境变更。

[文件事务](../../../../apps/desktop/src/command-installation.ts)在启动器旁记录归属，备份被替换的外部命令，移除时通过把备份移回原位来逐字节恢复它（因此在 `link(2)` 会跟随符号链接的 macOS 上，符号链接命令也能保持原样），并把每个决定绑定到检查时的指纹：启动器或 `PATH` 发生变化会被报告，而不会被覆盖。对话框显示状态（未安装、已安装、已损坏、另一个安装）、命令路径、自带的 dsh 版本和终端当前解析到的命令，并在替换终端依赖的命令前要求确认。终端查询在用户的登录 shell 中运行，并从环境中移除桌面应用持有的凭据。不修改任何 shell 启动文件，也不会自动注册命令。已交付的行为记录在[桌面版 README](../../../../apps/desktop/README.md#terminal-command-reference)中。

## 考虑过的替代方案

- **像上游一样在密封的运行时内附带启动器。** 上游的 `dsh.cmd` 位于已安装的资源中。Harniverse 的密封清单按摘要列出每个打包文件，生成的启动器只能写在清单之外或改变打包方式；用户级位置保持密封目录不动，也适用于全机安装。
- **让 Linux 启动器指向运行中的 AppImage 挂载。** 挂载随桌面进程消失。每次调用重新挂载，是在不引入新打包格式的前提下、应用关闭后仍能复用自带运行时的唯一方式。
- **修改 shell 启动文件把 `~/.local/bin` 加入 `PATH`。** 产品决定已排除；对话框改为给出提示。
- **渲染进程对话框。** 原生消息框已经承载外壳的其他所有决定（退出、更新、恢复），并让渲染进程保持零权限；渲染进程不能提供路径或命令。
- **全系统安装。** `/usr/local/bin` 是唯一需要特权的位置且只在 macOS 上；Linux 和 Windows 保持用户级。
- **用 NSIS 卸载钩子移除 Windows 注册。** 上游提供了这样的钩子。Harniverse 的打包没有自定义安装器脚本，仅为此功能新增一个会扩大安装器面；用户先通过对话框移除注册，与 macOS 相同。

## 结果

命令复用自带运行时，并在应用关闭后继续可用。移动 AppImage 或应用、或安装到其他位置后需要**修复**；Linux 原地更新不需要。卸载会留下 Windows 用户级 `PATH` 条目和启动器，以及 macOS 启动器，直到用户通过对话框移除它们。通过命令启动 AppImage 需要 FUSE 和 util-linux；AppImage 只能以 `APPIMAGE_EXTRACT_AND_RUN` 运行的用户在 FUSE 可用之前无法使用该命令。按决定，注册不会自动跟随应用更新，也不在启动时自动修复。

## 验证

单元测试覆盖状态与决定逻辑、生成的脚本和对话框（以中英文变体固定在 `apps/desktop/tests/expected/` 下）、注入故障下的文件事务、对话框流程、替换了子进程边界的原生适配器、通过真实 Node 进程启动的工作进程，以及菜单接线；AppImage 启动器会针对假镜像实际执行。这些套件在 Linux、Windows 和 macOS 运行器上运行：仅 POSIX 具备的行为（登录 shell 查询、文件模式、升权、超级用户拒绝）在 Windows 上跳过并注明原因，仅 Windows 具备的行为（托盘独占的菜单、失败的注册脚本）只在那里断言，工作进程启动测试按所在主机期待超级用户拒绝、安装成功或不支持平台的拒绝。真实的管理员授权、Windows 注册表脚本和真实的 AppImage 挂载仍是 CI 无法运行的平台练习。
