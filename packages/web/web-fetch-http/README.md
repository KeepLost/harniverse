# @deepseek-ai/dsh-web-fetch-http

English | [中文](README.zh.md)

An anonymous public HTTP(S) `WebFetchProvider` for the harness [web capability seam](../web/README.md) (`ctx.web`). It retrieves a concrete URL and returns a status code plus bounded decoded content.

This is an **implementation** package: it registers a provider into `ctx.web`, it does not own the key and it does not register a model-facing tool. It is a function/namespace plugin (`inject: ['web']`).

## Responsibility split

The provider owns **safe resource retrieval**: URL validation over the seam's [target policy](../web/README.md) plus its own length bound, public-address DNS resolution and IP-pinned HTTP transport, redirect policy, a resource-backstop timeout, abort propagation, byte caps, charset decoding, content-type classification, and binary rejection. `@deepseek-ai/dsh-tool-web` owns **presentation** (HTML→markdown, truncation formatting). A non-2xx HTTP response is a *result* (status code + decoded body), not an error; `WebError` is reserved for failures to safely retrieve or represent the resource.

The provider's `timeoutMs` is a resource backstop for direct `ctx.web.fetch()` callers and misconfigured deployments, not the model-facing tool-call budget. [`dsh-tool-call-timeout-policy`](../../guard/timeout-policy/README.md) owns the `web_fetch` tool-call budget by arming `exec.signal`.

A shipping web-tool deployment sets the provider backstop above the tool budget, so model calls normally return `TOOL_TIMEOUT`. If the outer deadline reaches the provider first, the provider reports `WEB_ABORTED` and the outer policy replaces it with `TOOL_TIMEOUT`. `WEB_FETCH_TIMEOUT` therefore identifies a direct service caller whose provider budget elapsed.

## Transport hygiene

- Accepts only `http:` and `https:` URLs; rejects credentials in URLs (`WEB_BLOCKED_URL`) and over-long/malformed URLs (`WEB_INVALID_URL`).
- Rejects literal or DNS-resolved non-public IPv4/IPv6 addresses, including loopback, private, link-local, reserved, multicast, metadata, and IPv4-mapped IPv6 addresses, unless the operator's `no_proxy` bypass list explicitly names the destination (a host, an IP, or an IPv4 CIDR range) — the operator's opt-in, which keeps the pinned direct path while admitting the named private scope. DNS errors, empty answers, invalid answers, and mixed public/non-public answer sets still fail closed.
- Resolves hostnames before each request and connects directly to the validated address while preserving the URL hostname for the HTTP `Host` header and HTTPS TLS server name. When the process-wide outbound proxy policy routes the URL through a proxy, the hop instead takes that policy's shared tunnel with no local address resolution — the proxy resolves the origin — while loopback and bypassed URLs stay on the pinned direct path. Both paths are sent through the gated transports of `dsh-http-proxy`.
- Asks the process's outbound policy before every hop, as `dsh-http-proxy` gates each of its transports: a denied hop never connects and fails with `WEB_PROVIDER_ERROR` carrying the policy's `OutboundDeniedError` as its cause, and the headers an allow grants ride that one hop. With no policy set nothing is asked.
- Enforces a max URL length, response byte cap (`WEB_FETCH_TOO_LARGE`), decoded body character cap, timeout (`WEB_FETCH_TIMEOUT`), and a bounded redirect budget.
- Propagates the caller's abort signal (`WEB_ABORTED`) into the network request and the streaming read.
- Follows HTTP redirects — including cross-origin, since requests are anonymous and carry nothing forwardable — up to the `maxRedirects` hop budget, revalidating every hop against the full URL-hygiene and public-address policy; exceeding the budget fails with `WEB_REDIRECT_BLOCKED`, and the fetched result reports the final URL actually served.
- Sends an explicit product `User-Agent`, never a browser disguise.
- Rejects unsupported (e.g. binary) content types with `WEB_UNSUPPORTED_CONTENT_TYPE`.

## Config

| Key | Default | Meaning |
|---|---|---|
| `maxUrlLength` | `2048` | Maximum accepted request URL length. |
| `maxResponseBytes` | `5_000_000` | Maximum response body size in bytes. |
| `maxBodyChars` | `100_000` | Maximum decoded body length in characters. |
| `timeoutMs` | `30_000` | Fetch timeout within Node's timer range — a resource backstop for direct `ctx.web.fetch()` callers, not the model-facing tool-call budget (that is `dsh-tool-call-timeout-policy`). |
| `maxRedirects` | `5` | Maximum redirect hops to follow (`0` follows none). Every hop re-runs URL, DNS, and public-address validation. |
| `userAgent` | `harniverse/<version>` | `User-Agent` header. |

The numeric limits are validated at plugin construction: every cap must be a positive finite number, and `maxRedirects` must be a non-negative integer. An invalid value throws rather than silently constructing a provider with nonsensical limits.

## Model Experience

Indirectly, through [`dsh-tool-web`](../tool-web/README.md), which places this provider's `maxBodyChars`-bounded decoded text or markdown-shaped HTML under its fetch-result wrapper and retains provider failures while redirects, headers, and transport mechanics remain hidden.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **Public-address policy is intentionally strict** — a hostname is usable only when every DNS answer is a valid public address, and a direct request pins the socket to one validated answer. The one opt-in is operator-owned: a destination the active `no_proxy` list explicitly names (host, IP, or IPv4 CIDR entry) keeps the pinned direct path with its private scope admitted. Redirects are not followed; callers must issue a separate fetch after independently passing URL and DNS policy.
- **Only textual content decodes** — html/xhtml and `text/*`-plus-JSON/XML families; a missing `Content-Type` or any binary type throws `WEB_UNSUPPORTED_CONTENT_TYPE`, and text-extractable PDF decoding is named deferred work.
- **Charset comes only from the `Content-Type` header** (UTF-8 default) — an HTML `<meta charset>` declaration is ignored, and a declared-but-unrecognized charset label throws rather than falling back. A malformed multi-label declaration recovers only when one of its labels means UTF-8 (a fatal decoder: invalid bytes reject with `WEB_UNSUPPORTED_CONTENT_TYPE` instead of corrupting the text); declarations without a UTF-8 label stay unsupported.
