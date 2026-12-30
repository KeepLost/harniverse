# Agent Note: 长会话发送门禁

Status: implemented

[English](2026-12-30-long-session-send-gate.md) | 中文

## Problem

此前没有任何 CI 通道端到端地跑过长会话。浏览器性能基准只把一个 500 轮的冷历史场景留作可选诊断，从未接进作业；[性能门禁](2026-09-26-coding-agent-performance-gates.md)也有意把冷历史和高基数会话排除在阻断契约之外。随后一个生产部署失去了向长会话发消息的能力——浏览器 30 秒单次请求上限到期时宿主正在耗尽堆——而 CI 里没有任何东西能看到它。根因是 [token 计量器表面折叠](../bug-fix/2026-12-30-token-meter-linear-surface-fold.md)里的一处二次复制，它在小规模下不可见：约 2,000 轮时被掩盖，16,000 轮时把首轮变成 42 秒。

## Decision

`apps/web/tests/long-session-send.e2e.ts` 是 Web e2e 清单里带硬断言的常规浏览器场景。它种入一个 2,000 轮的已闭合会话：每五轮发起十个工具调用、结果 2 KB，并在最后五十轮之前做一次历史压缩——约 4,000 次工具调用、15 MB 日志——从侧栏搜索冷打开，再从输入框发送两条消息。每次发送从按键量到宿主在种入历史之后写下的 `turn/start`，不计模型耗时；冷、热两次发送都必须落在 3 秒以内。宿主进程在打开与两轮之间最多可多保留 768 MiB 堆。场景以 `WEB_LONG_SESSION_RESULT` 报告数字，拆成浏览器的派发延迟与宿主的接收延迟，控制台警告与页面错误的探线照常断言。

该场景在 `node 24 / long session send` 作业（`pnpm run check:ci:long-session`）里单独运行：一次构建，然后在 3 GiB 的 Node 堆下只跑这一个文件，于是膨胀的宿主会以内存耗尽崩溃的形式失败，而不是拖慢 runner。该作业纳入 `all checks passed` 聚合。各分片浏览器作业排除此文件，因为它们的 runner 与其余清单共享内存，而这个场景本身就是一份契约。

负载与预算都是源码常量。`DSH_LONG_SESSION_TURNS` 放大招入的历史以复现更大的事故形态；它从不放宽预算。

### 校准记录

Linux x64、Node 24、Playwright Chromium，2026-12-30。默认负载下冷打开在 1.3–1.9 秒内渲染完成，冷发送在 210–310 毫秒内到达 `turn/start`，热发送 23–30 毫秒，宿主堆保持在 190–310 MiB。`DSH_LONG_SESSION_TURNS=16000`（121 MB 日志）时冷发送落在 0.8–4.5 秒——剩余代价与日志成线性，并与冷打开的后台工作共享——因此默认负载在 3 秒预算下保留十倍余量，更大的形态保留为诊断工具。

## Alternatives considered

**加大现有基准的负载并改为阻断。** 不采纳：该基准报告的是多个场景的中位数与浏览器指标；这里的契约是一条产品路径加一个预算，预算失败时应当指明这次发送，而不是某一族场景。

**不用浏览器、只量宿主。** 不采纳：预算的定义是点击到接收。只量宿主会漏掉浏览器主线程派发不出请求的情况，而那正是用户体验的一部分。

**断言首轮完成而不是开始。** 不采纳：首轮包含提示词组装与模型往返；按决定预算不计模型耗时，轮次完成时间只报告不断言。

**只在分片浏览器作业里覆盖。** 不采纳：分片与其余清单共享一个默认堆的 runner，这会让内存增长躲在一个通过的延迟预算后面。

## Consequences

每个 pull request 现在都会在受限堆下证明一个超长会话能在预算内打开并接收消息。该作业增加一次构建和标准 runner 上约半分钟。门禁守住的是它种入的规模：超出默认负载的增长通过报告与环境覆盖项可见，而不是通过断言。

## Testing

`pnpm run check:ci:long-session` 构建并运行该场景；本地在构建之后运行 `DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.web.config.ts apps/web/tests/long-session-send.e2e.ts`。`scripts/run-gates.spec.ts` 钉住该作业的门禁图、堆上限与分片排除。
