# Agent Note：Web 抓取路线是用户的选择，provider 目录负责描述它们

Status: implemented

[English](2026-12-27-web-fetch-routes-and-provider-catalog.md) | 中文

## Problem

抓取有三个已发布的后端——直连 HTTP provider、DeepSeek Fetch API 和 Firecrawl Scrape——但只有两个可用。基础组合把 Firecrawl Scrape 挡在一个注册期开关之后且没有任何设置界面，于是网页抓取菜单提供了一个任何已发布部署都未注册的 provider，选中它会让每一次默认抓取以 `WEB_PROVIDER_CONFIGURED_MISSING` 失败。

这道门的依据在代码里并没有被一致地执行。它主张远端抓取器"绕过了本地公网目标策略"，然而同样远端、且当时在本地什么都不校验的 DeepSeek Fetch API 却是无条件注册的。本地策略保护的是部署自身的网络视点：远端抓取器没有这种视点，而 Firecrawl Cloud 在服务端拒绝私网、环回、链路本地和元数据目标，所有计划皆如此且无法关闭。远端抓取路线真正不同之处在于目标 URL 和页面经第三方、按页计费、没有 key 也能调用——这些是用户和模型可以权衡的事实，而不是该藏在启动开关背后的危险。

设置卡片加深了这种混淆："网页搜索"卡片掌管着抓取默认值，把一个 scrape 参数混在搜索字段里展示，而且没有任何办法打开 Scrape。与此同时，模型拿到的只是裸 provider id，没有任何可供选择的依据。

## Decision

1. **每个 fetch provider 都注册，可用性在选择时读取。** `web-firecrawl` 始终注册 Scrape，并用实时设置 `enableFetch` 组合它的 `available()`，因此开关在下一次选择即生效，无需重启。发货默认值保持 `false`——Scrape 每页消耗一个额度且没有 key 也能调用，所以在用户允许之前模型不会把抓取发过去——发货抓取默认值保持 `http`，即唯一无需 key、无成本就能工作的路线。两者都是用户在网页抓取卡片里做的决定，而不是改组合配置。
2. **provider 目录携带做出选择所需的信息。** `WebProviderInfo` 新增 `descriptions`（按能力：能力自身的描述，否则用聚合层的）和 `available`（每个 provider 当前报告可用的能力，列出时经 `available()` 读取）。`dsh-tool-web` 只点名可用的 provider——按 id 排序，因此这一行不会随插件激活时序移动——每个以 `id (description)` 呈现，并说明重试规则：provider 的结果或失败原样返回，绝不通过另一个 provider 重试，模型可以换一个列表中的 provider 重试一次。不引入自动回退；替换会掩盖来源与成本。
3. **注册时的描述从模型的视角书写。** 每个已发布的 provider 声明一行——后端做什么、花费什么、请求发往哪里——同一行同时服务 provider 选择菜单和模型的 provider 列表。
4. **工具的承诺是 provider 中立的。** "不绕过登录、CAPTCHA、付费墙或反爬保护"改为"登录、CAPTCHA、付费墙与反爬处理取决于提供方"，`web_fetch` 与 `web_search` 的描述和指引一并修改。
5. **一套共享的目标底线适用于远端 fetch provider。** `dsh-web` 拥有 `parseHttpUrl`、`isPublicIp` 和 `assertPublicTarget`（从 `web-fetch-http` 上提，后者保留其 DNS 固定的组合），并通过其 `target-policy` 子路径提供给各 provider 包，而不是通过只导出 Loader 所读内容的插件入口。Firecrawl Scrape 和 DeepSeek Fetch API 在派发前校验目标：仅限 http(s)、不允许内嵌凭据、不允许非公网地址字面量或 `localhost` 主机名，不做 DNS 解析。其余由远端服务自身的网络策略负责；自托管的 `baseURL` 是运维者的边界。
6. **设置界面按能力拆分，但共享一份暂存表单。** "网页抓取"卡片与"网页搜索"卡片并列，二者读取同一个控制器和 store：抓取卡片掌管抓取默认值、直连 provider 的说明、Firecrawl 的抓取上限和 `enableFetch` 开关，以及 Fetch API 共用的 DeepSeek 凭据与接口地址，并在注册表列出所选 provider 当前不可用时说明这一点。在任一张卡片编辑都会让两张显示未保存；任一张的保存都会写入整份表单，因为厂商的设置分节是同一个 scope。

本记录部分取代[已发布 Agent Profile 能力默认值](2026-08-30-agent-profile-capability-defaults.md)：其 Firecrawl 抓取 opt-in 机制（启动期注册门禁）及其给出的理由（绕过本地公网目标策略）被实时 `enableFetch` 门禁和上述推理取代；其发货默认值——`http` 为抓取默认值、Scrape 关闭——及其"不作为默认抓取 provider"的备选仍然有效。它也收窄了[Web provider 注册表与选择](2026-08-29-web-provider-registry-and-selection.md)中"目录只是元数据"的说法：目录现在按能力报告选择时的可用性判定。

## Alternatives considered

**保留启动期注册门禁。** 它在抓取菜单里留下一个死选项，没有用户界面，而且其依据早已被 DeepSeek Fetch provider 的事实否定。弃用。

**只要解析到 key 就把 Scrape 视为可用，去掉 `enableFetch`。** Firecrawl 没有 key 也能应答，可用性将无法反映用户的意图，模型可能把额度花在用户从未允许的抓取上。显式的实时开关才是用户做的那一个决定。

**自动回退链（先 HTTP，失败后换抓取器）。** 替换会掩盖是哪个 provider 应答、花了多少，与"运行时绝不回退"矛盾，并剥夺了模型的选择。目录的描述和显式重试规则把选择交给模型。

**两张独立的卡片、各自保存。** 厂商的设置是同一个 scope；两个表单写同一个 scope 会产生相互冲突的草稿。一份暂存表单配两张卡片保持了草稿模型的完整。

**在工具文本里写 provider 类别指引（"直连 provider 不渲染，抓取器渲染 JavaScript"）。** `dsh-tool-web` 不拥有任何 provider 知识；各 provider 的描述已经承担了这一点。弃用。

## Consequences

用户用一个开关启用 Firecrawl 抓取，无需重启即生效，模型随后可以按次选择它并知晓其中的取舍。模型的 provider 列表随可用 provider 及其描述增长，没有可用项时缩为 `none`；它不再广告那些会以 `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` 失败的 provider。两张网页卡片共享一个未保存指示和一个保存按钮，同时编辑两者的用户会注意到这一点。公网地址判定归 seam 所有，因此 `web-fetch-http` 与远端 provider 不会彼此漂移；上提时暴露并修正了一个拼错的 RFC 8215 区间（`64:ff9b:1::/48` 被写成了 `64ff:9b00:1::/48`）。目录的线上形状有变（`description` 变为 `descriptions`，新增 `available`）；设置卡片的注册表条目随之更新。

## Verification

`packages/web/web/tests/web.spec.ts` 钉住列出时按能力读取的 `available` 与 `descriptions`；`target-policy.spec.ts` 覆盖上提的分类器和公网目标底线。`packages/web/web-firecrawl/tests/firecrawl.spec.ts` 与 `settings.spec.ts` 钉住默认"已注册但不可用"、实时开关，以及在联系 Firecrawl 之前的拒绝；`packages/web/web-deepseek-api/tests/api.spec.ts` 钉住在联系 DeepSeek 之前的同样拒绝。`packages/web/tool-web/tests/tool-web.spec.ts` 钉住带描述、按可用性过滤的 provider 列表和 provider 中立的处理语句；无 key 的 `fresh-round-trip` 与 `web-fetch` 快照通过真实组合承载渲染后的提示词。`packages/client/ui-settings-plugins/tests` 钉住共享一个 store 的两张卡片、带开关的 Firecrawl 抓取字段、抓取卡片上的 DeepSeek 共享字段、注册表判定，以及路由的地址。
