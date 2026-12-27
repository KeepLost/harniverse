# Web 访问

[English](web.md) | 中文

Web 访问 seam 是一个[能力 seam](../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md)，在同一个 `ctx.web` 服务上横跨**两项操作**（search 与 fetch），并拆分到多个包：Service Definition（[dsh-web](../../packages/web/web)，`ctx.web` + 提供方注册表）、Service Provider（[dsh-web-search-exa](../../packages/web/web-search-exa)、[dsh-web-search-perplexity](../../packages/web/web-search-perplexity)、[dsh-web-deepseek-api](../../packages/web/web-deepseek-api)、[dsh-web-search-tavily](../../packages/web/web-search-tavily)、[dsh-web-search-brave](../../packages/web/web-search-brave)、[dsh-web-search-kagi](../../packages/web/web-search-kagi)、[dsh-web-search-cloudflare](../../packages/web/web-search-cloudflare)、[dsh-web-firecrawl](../../packages/web/web-firecrawl)、[dsh-web-fetch-http](../../packages/web/web-fetch-http)）与 Consumer（[dsh-tool-web](../../packages/web/tool-web)，即 `web_search`/`web_fetch` 工具 schema）。Web 是**一项可选能力**，不属于 agent loop（智能体循环）主干，因此其词汇定义在此而非 [core.md](core.md) 中。更换 search 提供方不会改变模型必须提交的 `queries` 数组，更换 fetch 提供方也不会改变模型请求 URL 的方式。

源码：[`packages/web/web/src/types.ts`](../../packages/web/web/src/types.ts)

## 为什么一项能力包含两项操作

搜索与抓取既不共享请求 schema，也不共享业务逻辑，但它们被有意设计为同一个 `ctx.web` 中间层：一个提供方选择策略的所有者、一套中止与错误词汇，以及一个面向产品的「此 harness 如何访问 Web」配置界面。代价是服务上并行的 `searchX`／`fetchX` 方法对；这种并行是有意为之，而不是遗漏了可抽取的共性。提供方以带有可选能力的聚合 `WebProvider` 注册，而非工具；面向模型的名称、schema、提示词引导与展示全部集中在唯一的消费方 `dsh-tool-web` 中。

## 搜索请求与结果

提供方 seam 接收一个标量 `query`；面向模型的 `dsh-tool-web` 消费方要求非空的 `queries` 数组，并受 `searchMaxQueries`（默认 `4`）限制。消费方在验证上限后移除完全相同的查询字符串，并发执行不同查询，逐个通过 `ctx.web.search()` 传递。`maxResults` 仍是消费方自有的来源上限（`searchMaxResults`，默认 `8`），通过 seam 传递并在返回时强制执行——如果提供方返回超量，seam 截断 `sources[]` 并设置 `truncated`。每次 `ctx.web.search()` 调用都解析为一个 `ServedWebSearchResult`：一个新对象，承载提供方的结果以及服务该请求的 `provider` id，因此即使请求省略了 `provider`、由配置的默认提供方响应，调用方也能指名是哪个提供方给出的结果；提供方自身的结果对象绝不会被修改。

### 批量模型搜索

工具会在执行提供方之前拒绝缺少、空、非字符串、空白、混合旧式 `{ query }` 以及超限输入。一个兄弟查询失败时，中止共享的批处理信号，等待所有已启动的搜索 settle，然后返回第一个失败；调用方取消沿用同一路径。成功来源按完全相同的 URL 去重，并按查询顺序的 round-robin rank 合并至 `searchMaxResults`。非空提供方答案按查询顺序放在 `### <query>` 标题下。单项数组仍直接使用提供方结果，而提供方 API 仍保持单查询。

```ts type-equiv
/**
 * What one search-capable backend can return. `provider` selects the backend
 * through the WebRuntime; `maxResults` is a `dsh-tool-web`-layer bound passed
 * through unchanged and enforced on the way back by the seam (see
 * {@link WebSearchResult}).
 */
interface WebSearchRequest {
  readonly query: string
  /** Optional provider id; omitted means use the WebRuntime search default. */
  readonly provider?: string
  /**
   * Upper bound on returned sources; the seam truncates to it. Omitted = no
   * bound. `dsh-tool-web` always sets it. A provider whose API supports a
   * result-count control (Exa's `numResults`) should apply it at the request
   * layer as a cost/latency optimization; the seam enforces the bound
   * regardless.
   */
  readonly maxResults?: number
}
```

```ts type-equiv
/**
 * Normalized search outcome. `content` is optional provider-generated answer
 * text or summary (Exa and DeepSeek return none; Perplexity returns a
 * generated answer).
 * `sources[]` is the portable citation shape. `truncated` is set by the seam
 * when it cut `sources[]` down to `maxResults`.
 */
interface WebSearchResult {
  /** Optional provider-generated answer text, search context, or summary. */
  readonly content?: string
  /** Citeable sources, already truncated to the request's `maxResults`. */
  readonly sources: readonly WebSearchSource[]
  /** True when the seam dropped sources to honor `maxResults`. */
  readonly truncated: boolean
}
```

```ts type-equiv
/** The seam's search result: the provider's outcome and the id of the provider that served it. */
interface ServedWebSearchResult extends WebSearchResult { readonly provider: string }
```

```ts type-equiv
/**
 * One citeable source. A source always has a URL; `title`, `snippet`, and
 * `publishedAt` are optional because not every provider returns them — forcing
 * adapters to invent them would make the seam lie (Perplexity citations may be
 * URL-only). `dsh-tool-web` renders `title ?? hostname(url)` for display.
 */
interface WebSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  /** Publication/crawl timestamp as a provider-supplied ISO-8601 string. */
  readonly publishedAt?: string
}
```

## 抓取请求与结果

```ts type-equiv
/**
 * What one fetch-capable backend is asked to retrieve. `provider` selects the
 * backend through the WebRuntime. The request deliberately omits timeout,
 * format, prompt, and extraction controls: cancellation is a direct execution
 * argument, while presentation and higher-level LLM concerns belong outside
 * safe retrieval.
 */
interface WebFetchRequest {
  readonly url: string
  /** Optional provider id; omitted means use the WebRuntime fetch default. */
  readonly provider?: string
}
```

HTTP 状态码是被抓取资源状态的一部分，不自动视为失败：即使一次成功的网络抓取收到 `404` 或 `500` 响应，也仍会产出一个 `WebFetchResult`，其中包含状态码和长度受限的已解码正文。`url` 是经过允许的重定向后的最终 URL。`WebError` 仅用于无法安全获取或表示资源的情况。每次 `ctx.web.fetch()` 调用都解析为一个 `ServedWebFetchResult`：一个新对象，承载提供方的结果以及服务该请求的 `provider` id，因此即使请求省略了 `provider`，调用方也能指名是哪个提供方给出的结果；提供方自身的结果对象绝不会被修改。

```ts type-equiv
/**
 * Normalized fetch outcome. A successful network fetch of a non-2xx response is
 * a result, not an error: the status code is part of the fetched resource
 * state. {@link WebError} is reserved for failures to safely retrieve or
 * represent the resource.
 */
interface WebFetchResult {
  /** The final URL after allowed redirects (the request URL is in the request). */
  readonly url: string
  /** HTTP status code of the fetched response. */
  readonly statusCode: number
  /** Decoded body, classified by content kind. */
  readonly body: WebFetchBody
  /** True when the provider capped the decoded body. */
  readonly truncated: boolean
}
```

```ts type-equiv
/** The seam's fetch result: the provider's outcome and the id of the provider that served it. */
interface ServedWebFetchResult extends WebFetchResult { readonly provider: string }
```

```ts type-equiv
/**
 * The decoded body of a fetched resource. A CLOSED discriminated union owned by
 * `dsh-web`: the provider decodes the kind and `dsh-tool-web` renders it, so a
 * new kind is a coordinated change across known packages, not a plugin
 * extension. Consumers `switch` on `kind` ending in `default: assertNever(...)`
 * so adding a kind breaks compilation at every consumer until handled. Each arm
 * stays its own object literal even where fields coincide, so an arm can gain
 * fields the others lack.
 */
type WebFetchBody =
  | { readonly kind: 'html'; readonly content: string }
  | { readonly kind: 'text'; readonly content: string }
```

```ts type-equiv
/** Capability names exposed by one aggregate Web provider. */
type WebProviderCapability = 'search' | 'fetch'
```

```ts type-equiv
/** The description one capability serves, keyed by capability name. */
type WebProviderDescriptions = Readonly<Partial<Record<WebProviderCapability, string>>>
```

```ts type-equiv
/** One provider's optional Web capabilities, registered as one lifecycle unit. */
interface WebProvider {
  /** Stable provider id, unique within each capability it implements. */
  readonly id: string
  /** Display title for provider pickers; shared by every capability it implements. */
  readonly title?: string
  /** Description for every capability that declares none of its own. */
  readonly description?: string
  /** Search implementation, when this provider supports search. */
  readonly search?: Omit<WebSearchProvider, 'id' | 'title'>
  /** Fetch implementation, when this provider supports fetch. */
  readonly fetch?: Omit<WebFetchProvider, 'id' | 'title'>
}
```

```ts type-equiv
/** Non-secret provider catalog entry exposed to discovery surfaces. */
interface WebProviderInfo {
  readonly id: string
  /** Picker title carried by the registration; absent when the provider offered none. */
  readonly title?: string
  /** Each capability's description, present only when that capability's registration declared one. */
  readonly descriptions: WebProviderDescriptions
  readonly capabilities: readonly WebProviderCapability[]
  /**
   * The capabilities this provider reports usable right now, a subset of
   * `capabilities`. Read at listing time through each capability's
   * `available()`, so an aggregate provider may serve one capability and not
   * the other. Discovery surfaces advertise only these; it is the same cheap
   * local check selection applies, not a health or reachability promise.
   */
  readonly available: readonly WebProviderCapability[]
}
```

## 提供方可用性

提供方的 `available(): boolean` 是一个廉价的本地检查（凭证来源、配置是否可解析），**禁止发起网络调用**。它是执行时选择提供方的输入，而不是健康检查系统：`search()`／`fetch()` 会读取它来检查明确选择的提供方。选择失败时，调用方会收到结构化 `WebError`。

选择从不依赖注册顺序、配置顺序或 HMR（热模块替换）顺序：一次操作的显式 `provider` id 优先于配置的 `searchProvider`／`fetchProvider` 默认值。两者都没有时抛出 `WEB_PROVIDER_DEFAULT_MISSING`；运行时不会自动选择或回退到其他提供方。

`listProviders()` 按能力携带与 `available` 相同的判定，以及各能力注册时声明的 `description`：模型用来挑选提供方的那一行——后端做什么、花费什么、请求发往哪里。发现类界面只点名 `available` 的能力，因此部署尚未配置或未允许的提供方绝不会作为一个选项出现。fetch provider 在派发前都经 seam 校验目标（`parseHttpUrl`：仅限 http(s)、不允许内嵌凭据）；把目标交给远端服务的提供方还会应用 `assertPublicTarget`，不做 DNS 解析即拒绝非公网地址字面量或 `localhost` 主机名，其余由远端服务自身的网络策略负责。

## 错误

`WebError extends HarnessError`（[core.md](core.md) 错误分类体系），带有 `code: string`（开放式，与其他 seam 的错误一致——`LlmError`、`SubagentError`），而非封闭联合类型：提供方可以在不修改 `dsh-web` 的情况下抛出自己的错误代码，消费方必须容忍未知错误代码。错误代码按所有者划分。共享的 `WebRuntime` 约定会抛出与 seam 无关的错误代码：`WEB_PROVIDER_DEFAULT_MISSING`、`WEB_PROVIDER_CONFIGURED_MISSING`、`WEB_PROVIDER_CONFIGURED_UNAVAILABLE`、`WEB_PROVIDER_INVALID`、`WEB_DUPLICATE_PROVIDER`（注册时的编程错误，类似 `LlmRuntime` 的 `DUPLICATE_ADAPTER`）、`WEB_ABORTED`，以及 `WEB_PROVIDER_ERROR`（提供方自身故障经 seam 暴露时使用的兜底代码，包括 DNS、连接被拒绝、TLS 等网络或传输故障）。抓取传输层错误代码由 `dsh-web-fetch-http` 实现拥有，不同的抓取后端无需抛出它们：`WEB_INVALID_URL`、`WEB_BLOCKED_URL`、`WEB_REDIRECT_BLOCKED`、`WEB_FETCH_TOO_LARGE`、`WEB_FETCH_TIMEOUT`、`WEB_UNSUPPORTED_CONTENT_TYPE`。

## 服务

`WebRuntime` 注册搜索与抓取提供方，以 `WEB_DUPLICATE_PROVIDER` 拒绝重复 id，并在执行时以结构化的选择错误解析提供方。本地抓取后端仅接受 HTTP(S)、拒绝凭证、限制重定向次数、字节数、字符数和时间，跟随重定向（包括跨源——请求是匿名的）且对每一跳重新进行安全校验，并解码正文；展示由工具负责。本地后端不会拦截私有网络目标；在能够触及敏感内部目标的环境中，禁止启用 `web_fetch`。

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxweb--webruntime"></a>

### `ctx.web` — `WebRuntime`

The web access service. Registered as `ctx.web` (one instance per context).

Selection semantics (resolved at execution time, never order-dependent):

- A configured id that is registered and `available()` → that provider.
- A configured id not registered → `WEB_PROVIDER_CONFIGURED_MISSING`.
- A configured id registered but unavailable → `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`.
- No operation or configured id → `WEB_PROVIDER_DEFAULT_MISSING`.

```ts cordis-catalog
/**
 * Register a search provider. Throws {@link WebError} `WEB_DUPLICATE_PROVIDER`
 * if its id is already registered for search. Returns a disposer; disposed
 * with the calling fiber.
 * @param provider - the provider; its `id` is the registry key.
 * @returns the disposer that unregisters the provider.
 */
registerSearchProvider(provider: WebSearchProvider): () => void

/**
 * Register a fetch provider. Throws {@link WebError} `WEB_DUPLICATE_PROVIDER`
 * if its id is already registered for fetch. Returns a disposer; disposed
 * with the calling fiber.
 * @param provider - the provider; its `id` is the registry key.
 * @returns the disposer that unregisters the provider.
 */
registerFetchProvider(provider: WebFetchProvider): () => void

/**
 * Register one provider's available capabilities as one lifecycle unit.
 * @param provider - the aggregate provider and its optional capabilities.
 * @returns the disposer that unregisters every capability contributed by the provider.
 */
registerProvider(provider: WebProvider): () => void

/**
 * List registered provider ids, capabilities, and picker metadata without
 * secrets, with the capabilities each provider reports usable right now.
 * The Remote export serves provider menus; they re-read on every
 * `web/providers-changed`.
 * @param capability - optionally limit entries to providers supporting this capability.
 * @returns detached catalog entries in registration order (search
 * registrations first, then fetch-only ids).
 */
@Remote({ exportName: 'listProviders', requiredCapability: 'harniverse.observe' }) listProviders(capability?: WebProviderCapability): WebProviderInfo[]

/**
 * Run one search through the selected provider. Resolves the provider at call
 * time with the selection rules above; throws {@link WebError} when the
 * capability cannot run. The seam enforces `request.maxResults` on the result:
 * if the provider over-returns, `sources[]` is truncated and `truncated` set.
 * The returned object is a new copy of the provider's outcome stamped with
 * the serving provider's `id`; the provider's own result is never mutated.
 * @param request - the query, optional provider id, and result limit.
 * @param signal - optional cancellation signal forwarded to the provider.
 * @returns the provider's results, capped to `request.maxResults`, plus the serving `provider` id.
 */
async search(request: WebSearchRequest, signal?: AbortSignal): Promise<ServedWebSearchResult>

/**
 * Retrieve one URL through the selected provider. Resolves the provider at
 * call time with the selection rules above; throws {@link WebError} when the
 * capability cannot run. A non-2xx response is a result, not a throw.
 * The returned object is a new copy of the provider's outcome stamped with
 * the serving provider's `id`; the provider's own result is never mutated.
 * @param request - the URL and optional provider id.
 * @param signal - optional cancellation signal forwarded to the provider.
 * @returns the retrieval outcome plus the serving `provider` id; non-2xx responses resolve descriptively.
 */
async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<ServedWebFetchResult>
```

Source: [`packages/web/web/src/index.ts:104`](../../packages/web/web/src/index.ts)

<a id="web-events"></a>

### `web/*` events

<a id="webproviders-changed--emit"></a>

#### `web/providers-changed` — emit

The provider topology changed: a search or fetch provider registered or unregistered. This payload-free registry notification fires at each commit point (including registration disposal); consumers re-read `listProviders()` for the new state. Observer failures are contained and cannot veto the registry mutation.

```ts cordis-catalog
/**
 * The provider topology changed: a search or fetch provider registered or
 * unregistered. This payload-free registry notification fires at each
 * commit point (including registration disposal); consumers re-read
 * `listProviders()` for the new state. Observer failures are contained
 * and cannot veto the registry mutation.
 * @mode emit
 */
'web/providers-changed'(): void
```

Source: [`packages/web/web/src/types.ts:193`](../../packages/web/web/src/types.ts)
<!-- END GENERATED cordis-surface -->
