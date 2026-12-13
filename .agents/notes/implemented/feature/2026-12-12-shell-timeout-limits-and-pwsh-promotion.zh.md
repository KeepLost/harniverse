# Agent Note: One-minute shell limits, pwsh promotion on expiry, and limits stated in the tool descriptions

Status: implemented

[English](2026-12-12-shell-timeout-limits-and-pwsh-promotion.md) | 中文

## Problem

两个 shell 执行器的默认时限都是 120 秒；shipped 组合把 `bash` 覆盖为 60 秒，而 `pwsh` 留在 120 秒，于是两个只差方言的工具对模型只字未提且行为不同。没有任何描述给出数字，模型无从知道默认值、上限以及如何为一次调用定时限，只有在命令已经超时之后才得知生效的时限。`bash` 的文字承诺到期的命令作为后台 job 继续运行，而转后台只在模型传了 `timeoutMs` 时才发生——同一段描述又建议只要默认值看似够用就省略该字段，这直接导向被杀——它还点名了一个模型看不到的部署配置键。`pwsh` 到期一律杀。路由器也只通过带 `stat` 的 PATH 探测来判断 `pwsh` 可用，而执行器自己的解析器还能找到 Program Files 安装、Microsoft Store 别名和 Windows PowerShell 5.1，因此能运行的 `pwsh` 可能被报告为不可用。

## Decision

- **两者都是一分钟。** `bash-local` 与 `pwsh-local` 的 `timeoutMs` 默认 60000；上限仍为 600000，超过它的请求被压到上限。
- **`pwsh` 按 `bash` 的方式转后台。** `@deepseek-ai/dsh-tool-pwsh` 新增 `promoteOnTimeout`（默认 `true`）并采用同一条规则：带显式 `timeoutMs`、转后台开启且挂载了 job 运行时的调用不会在时限处被杀——进程成为后台 job，调用返回其 id。不带 `timeoutMs`、关闭转后台或没有 job 运行时，命令在时限处被杀。因此转后台仍然是有条件的：模型通过点名一个时限来要求它。
- **执行器报告其时限，工具把它们写出来。** `ShellExecutor.timeoutLimits(family?)` 返回实时的默认值与上限；本地执行器实现它，`shell-router` 转发它。两个工具在注册时据此构造超时文字：默认值与上限、到时限时有和没有 `timeoutMs` 分别会怎样，以及如何控制单次调用——任意正数的 `timeoutMs`，上限为最大值；或者用 `run_in_background: true` 取消时限。不报告时限的执行器得到同样的句子，只是不带数字。配置键的名字不再出现在模型可见文本中。
- **路由器用执行器的解析器探测。** 内置 `pwsh` 条目通过 `resolvePwshPath()` 探测，内置 POSIX 条目通过执行器使用的 bash 路径探测；自定义注册表条目仍用 `resolveExecutable`。

## Alternatives considered

- **每次到期都转后台。** owner 保留了有条件的规则：模型留在默认值上的命令在默认值处被杀，只有显式的时限才换来移交给后台 job。描述现在把这一点说了出来。
- **把数字放进动态上下文行而不是描述。** 上下文行在实时设置变更后仍然新鲜，但 owner 要求把默认值写进描述本身，也就是模型在参数旁边读到它的地方。
- **两个工具共享一个转后台模块。** 那会把 agent 与 job 包拉进不依赖任务的 `shell` seam；两个姊妹工具改为按现有的重复标记互相镜像。

## Consequences

- 带显式 `timeoutMs` 的 `pwsh` 命令不再在时限处死掉；它的输出可以通过 `job_output` 读取。
- 工具描述里的数字在注册时读取。通过实时设置更改时限的部署，要等到工具再次注册才会显示新数字，在此之前执行器已经在应用它们。各包 README 记录了这一点。
- `pwsh` 每次调用仍要付出约三分之一秒的进程启动时间，没有强制也没有说明最小时限。
- Microsoft Store 的 `pwsh`，或在 PATH 上只有 Windows PowerShell 5.1 而另有 Git Bash 的机器，现在只要解析器找到二进制就会挂载 `pwsh` 家族。

## Testing

- 两个执行器报告 60000 ms 默认值及其实时时限；`shell-router` 转发它们，并在只有 `pwsh` 的解析器找到它时视其为可用。
- 用真实的 `pwsh` 执行器，显式的 `timeoutMs` 转为后台 job 并经 `job_output` 结算；省略 `timeoutMs`、`promoteOnTimeout: false` 以及缺少 job 运行时都带着超时标记被杀。
- 两个工具的描述与 `timeoutMs` 文字都带上三项事实，含报告的数字、关闭转后台时的措辞，以及不带数字的回退措辞。
