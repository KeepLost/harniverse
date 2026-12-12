# Agent Note: 工具的描述、schema 与结果如实陈述工具的行为

Status: implemented

[English](2026-12-13-tool-contracts-state-what-the-tools-do.md) | 中文

## Problem

一次审计把出厂预设里每个工具的注册描述与 schema，连同随包交付但未挂载的工具，逐一对照 `execute` 的实际行为。二十多处文字向模型陈述了代码并不做的事，另有八处是代码这一侧违背了约定。

- **误导性的文字。** `workflow` 说运行在前台执行，却注册了 `run_in_background`，README 还停留在三个参数、没有后台接口。`peer` 接受“home 相对路径”，实际按原样读取；还要求模型判断一个部署事实，即是否组合了 outbox。`cordis_run` 提供“rollback”，但只要目标不是当前 Package，`mode: "run"` 就会被拒绝；`cordis_inspect_self` 承诺返回“latest Run”，实际返回由它推导出的状态；沙箱的 `require` 重定向点名了一个不存在的服务键（`bash`），一条启动错误点名了一个不存在的工具（`cordis_runtime_inspect`），cordis-plugin-development Skill 把这两个版本说法又重复了一遍。
- **模型需要却拿不到的事实。** `read` 没说 `limit` 同时是上限；`job_output` 没说等待的默认值与上限；`schedule_create` 没说两个默认值；`session_create` 没说子代理不能调用；`queue-topic` 没说 `topic` 与 `session` 同时给出时谁生效、都不给时怎样；`queue-publish` 没说 payload 必须是对象；`apply_patch` 没说绝对路径也被接受；`subagent_oar` 没说自己是同步的；`subagent_history` 没说翻页游标是 `next_before_seq`；`send_message` 没说只能发给直接子代理；`ralph` 没说轮数上限；`compaction_history_inspect` 没说谁在设上限，也没有点名截断的原因。
- **与约定相悖的行为。** `cordis_inspect_query` 承诺“结构化约定与引用的类型”，却始终返回空的闭包：生成的 `referencedTypeClosure` 用模板字符串构造词边界正则，而 `\b` 在其中是退格转义。`resource-quota` 算出了当前用量却从不输出。`present` 不管 `maxFiles` 是多少都写“至多 4 个”。`peer` 读取四个附件，其余的不声不响丢掉。`workflow` 的 schema 把 `meta` 与 `meta.phases[]` 声明为开放对象，引擎却在运行开始之后才拒绝它们的未知字段。

## Decision

- **每一段描述、参数说明、错误文案与 README 都陈述代码现有的行为。** 措辞取自实现，各包的 README 记下同一个事实。
- **生成的词边界正则真的是词边界。** 生成器向目录输出 `\\b`，于是对 Service 或 Event 的精确查询会返回其签名引用的目录内类型形状，包括直接引用的和经由另一个已返回类型引用的。Client 目录照搬同一行生成代码。
- **`resource-quota` 在渲染里输出当前采样用量**，与有效限额、全局预算并列，并写明提升只在达到 64MiB 及以上时才被接受，调低则没有下限。
- **`present` 按插件的配置陈述 `maxFiles`**，复数形式随数字变化。
- **`peer` 在任何上传之前拒绝超过四个的附件。**
- **`workflow` 把 `meta` 与每个 `meta.phases[]` 条目封成封闭对象**，未知字段会在任何运行开始之前因参数校验失败。参数根对象与所有第一方工具一样保持开放。
- **`child_profile_define` 把两种监督模式声明为枚举**，`subagent` 在禁用后台运行时只提供 `sync`。两处执行期的拒绝都被移除：注册表先校验参数，没有输入能走到那里。
- **`compaction_history_inspect` 点名是什么截断了展开**：最大深度、token 上限，或两者。
- **`tool:workflow` 与 `tool:peer` 两个提示章节只保留描述里没有的内容。** 使用策略仍是提示章节，对工具本身的复述去掉了。

## Alternatives considered

- **只修行为，文字以后再说。** 文字是更大的缺陷：读到“rollback”或“home 相对”的模型会照着做并浪费一个回合，而且没有测试能抓住它。两半一起交付。
- **把所有参数根对象都封起来。** 处处都会静默忽略未知的可选参数，拼错的 `query` 会安静地列出会话。那是上游的决定，有它自己的测试，留给 owner；本次只封两个嵌套对象，它们的引擎本来就拒绝未知字段。
- **保留执行期的拒绝作为纵深防御。** schema 拒绝该值之后它们已不可达，覆盖门禁要靠忽略标记才能保住这些死行。对这两个工具，schema 是唯一的关口。
- **用工具配置插值 `compaction_history_inspect` 的默认值。** 实际的界限是历史服务自己的上限，工具看不到它。文字点名这一点，而不是给出一个未必成立的数字。
- **删掉两个提示章节，把策略搬进描述。** “使用策略随提示章节交付”的约定保留下来；去掉重复的从句，比把 Ralph 的做法搬家代价更小。
- **用 `gen-cordis-inspect-catalog` 重新生成 Client 目录。** 该脚本在渲染之前就停在 TypeScript 分析器里，客户端 face 的遍历中对未定义的符号调用了 `getSymbolLinks`，基线提交上同样如此。Client 目录逐字沿用宿主目录的样板代码，于是手工镜像了那一行生成代码，并把两个文件共有的尾部比对为完全一致。

## Consequences

- `cordis_inspect_query` 的精确约定比以前更大：最宽的 Service `subagents` 连同它的 110 个类型形状约 47 KB，空闭包时是 17 KB；Service 的中位数约 10 KB。包的 README 记下了这一点。没有加上限。
- 传入未知 `meta` 字段、未知监督模式，或在仅 `sync` 的实例上传 `async` 的调用，现在以 `INVALID_ARGS` 失败并给出校验器的消息，而不是旧执行期检查的消息。
- `gen-cordis-inspect-catalog` 仍停在分析器里；在修好之前，Client 目录只能手工镜像。
- Web 的工具表里仍然留着已不存在工具的名字（`cordis_runtime_inspect`、`cordis_package_inspect`、`session_event_search`），三个 `cordis_inspect_*` 工具按通用行渲染。这里只移除了 `session_find`；其余是继承自上游的客户端代码，是另一个决定。
- `peer` 的结算预算没有变：无论 `timeoutMs` 写多少，单次请求仍在 120 秒处被切断。

## Testing

- 每个行为修复都有一个在修复前失败的测试：两份目录各在一个 Service 与一个 Event 上按闭包性质断言引用类型；配额文案点名采样用量；`maxFiles: 1` 的 `present` 说一个文件；五个附件在任何上传之前失败；未知的 `meta` 字段到不了引擎；监督模式与仅 `sync` 的枚举都从注册后的 schema 读出；被深度截断的展开点名深度，包括单独出现与同 token 上限一起出现。
- 改动过的工具文案随真实预设的 keyless 快照一起验证。
