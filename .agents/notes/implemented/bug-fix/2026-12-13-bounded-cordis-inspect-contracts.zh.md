# Agent Note: 有界的 Cordis inspect 合同与重新可生成的 Client 目录

Status: implemented

[English](2026-12-13-bounded-cordis-inspect-contracts.md) | 中文

## Problem

精确的 `cordis_inspect_query` Service 或 Event 合同会返回其签名引用的类型形状。引用类型闭包真正可用之后，这个结果却没有上界：最宽的 Service（`subagents`）带 110 个形状，在 13.5 KB 的合同之外还有约 27 KB 的类型。

这个上界没法写进生成的目录，因为 `gen-cordis-inspect-catalog` 已经跑不到头；仓库里的 Client 目录最后一次写入是 2026-11-10。三个缺陷挡住了脚本，每一个都藏在前一个后面：`FaceAnalyzer.packageExportName` 对跨 face 再导出目标的模块符号做了强转，当 client face 在自己的包文件之外解析该目标时（来自 `dsh-plugin-reference/types` 的 `PluginMentionCandidate`），它在 TypeScript 内部崩溃；一个源文件是 `.tsx` 的导出（`dsh-client-web` 的 `./auth`）被映射到不存在的 `.ts` 而失败；目录策略要求的 53 个标签在 17 个 client 方法和 3 个事件上缺失，因为报告它们的门禁从未到达那里。仓库里的 Client 目录是手工镜像的，而不是生成的。

## Decision

**精确合同的类型闭包只有一个上界。** `REFERENCED_TYPES_MAX_BYTES` 为 16384，由生成器写进两份运行时目录。闭包现在按收录顺序返回——直接引用在前——并在上界处截断；截掉了东西时，合同带上 `omittedTypes`，点名被留下的类型，`Service` provider 新增 `getType` 来按名字读取其中一个。放得下的合同不带 `omittedTypes`。

**分析器通过再导出本身读取再导出的目标。** `packageExportName` 保留包导出的查找，当映射到的源文件不在该 face 的 program 里时，回退到再导出自身说明符的模块符号；无法解析的目标报告为 `not exported`，而不是崩溃。

**`.tsx` 也是源文件。** 导出目标解析为 `src/X.ts` 或它的 `src/X.tsx` 孪生文件，program 的入口文件与所有 program 内查找都如此。

**client face 遵守同一套策略。** 两个 client 事件和一处重复声明补上了 `@mode emit`；client 的 workspace、session 约定与 layout 服务补全了 `@param` 与 `@returns`。Client 目录重新可以生成。

## Alternatives considered

- *不设上界；模型要的就是精确合同。* 最宽的精确查询会留下约 40 KB 的结果，而且没有办法少花。否决。
- *更低的上界，8192。* 在带类型的 94 个 Service 里会截掉远多于此的数量，把模型推向几十次 `getType` 调用。16384 截掉 17 个，并保留放得下的每个直接引用。采用为上界。
- *只到第一层（直接引用），更深类型只点名。* 一旦签名点名了工具类型，“直接”就没有稳定的定义；字节上界可度量、可测试。否决。
- *让 client face 跳过目录策略。* 会交付一份 host face 不被允许交付的目录。否决。

## Consequences

一份精确合同最多是 16384 字节的引用类型加上它自己的方法；`omittedTypes` 只出现在被截断的合同上。provider 目录多了一个方法，所以 `cordis_inspect_list` 的输出与工具描述随之变化。

重新生成的 Client 目录与仓库里那份的差异不止这个上界：它现在遵循生成器策划的 client 方法清单，并反映 11 月以来变化的签名、JSDoc 与类型声明。

## Testing

`tool-cordis/tests/api-catalog.spec.ts` 用一个独立的闭包 oracle 检查最宽的 Service：保留加省略等于整个闭包，保留的字节数在上界之下，第一个被省略的类型本会越过它；每个被省略的名字都能经 `queryTypeApi` 解析。`cordis-client-runner/tests/api-catalog.client.spec.ts` 对一个点名了全部 client 类型的合成 Service 做同样的检查。`typert/generator/tests/type-model.spec.ts` 覆盖 `.tsx` 导出源，以及目标为目录模块的跨 face 再导出。两个生成器都跑到了头，产出仓库里的目录。
