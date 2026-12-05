# dsh-http-proxy

English | [中文](README.zh.md)

The **process-wide outbound HTTP transport** for the harness: the one `fetch` a process sends with, and the proxy policy that routes it. The launcher resolves one policy from the launch environment (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`, either casing), mounts `policyFetch` as the process `fetch`, and installs the policy for the `WebSocket` upgrades Node still routes through its global-dispatcher symbol. Spawned children never see a derived value: the process environment keeps the user's own spellings untouched, and the scrubbed child base removes every proxy name.

Node's built-in `fetch` ignores the proxy environment on its own, so every harness request would connect directly no matter what the user exported. It also refuses, before it dispatches anything, the ports the Fetch standard reserves for other protocols (IRC's 6665–6669, X11's 6000, 10080, …) — a browser's guard, which an operator's own gateway on `:6666` has done nothing to deserve — and it reads its dispatcher through a global symbol any imported copy of `undici` redefines. One mount covers all three for LLM adapters, web search, provider SDKs, and any plain `fetch()` caller without touching their code: the launcher (`dsh` profile boot) resolves and installs the transport before the first plugin mounts, resolving from the launch-environment snapshot rather than `process.env`, which is what lets a proxy declared in a `.env` layer work — `NODE_USE_ENV_PROXY` cannot, because Node samples the environment at process start.

This is a **library, not a plugin**: transport policy has one answer per process, so there is nothing for a composition to mount, swap, or scope. Harniverse carries it **natively** — no `undici` dependency: the client, the proxy hops, and the installed dispatcher speak Node's own `http`, `https`, and `tls`.

## API

```ts
import {
  clearedProxyEnv,
  installOutboundTransport,
  policyFetch,
  proxyRouteFor,
  requestViaProxy,
} from '@deepseek-ai/dsh-http-proxy'
```

| Export | Role |
|---|---|
| `installOutboundTransport(env, report)` | What the launcher calls: mounts `policyFetch` as the process `fetch` and installs the policy resolved from `env`. Returns a disposer restoring the `fetch` that was in place, the previous dispatcher, policy, and environment. |
| `policyFetch(input, init)` | The `fetch` every caller then uses: a request is parsed, redirected, decoded, bounded, and aborted by `fetch`'s own rules, and every hop goes by the active policy. |
| `createPolicyFetch(timeouts)` | The same client with other waiting limits; the mounted one keeps the limits Node's `fetch` keeps. |
| `installProxyFromEnvironment(env, report)` | Resolve the policy from the launch environment, report every rejected value, and install it behind the global dispatcher, which now serves `WebSocket` upgrades. Returns a disposer restoring the previous dispatcher and policy; `process.env` is never rewritten. |
| `setProxyOverride(policy)` | Switch the process-wide policy after launch, for the proxy settings page; `null` restores the launch policy. The `fetch` reads the policy per hop, so nothing else changes. |
| `proxyRouteFor(url)` | How one request must be sent, answered from a single read of the active policy: `{ proxied: true, proxy }` or `{ proxied: false }`. |
| `requestViaProxy(proxyUrl, url, options)` | The one shared proxy hop: absolute-form request for `http:` targets, `CONNECT` + TLS for `https:`. Returns the final response and the handle that aborts the whole hop. |
| `clearedProxyEnv()` | One `undefined` entry per proxy name, for the isolated child base and for a replay that must reach its own fixture server. |

## The client

`policyFetch` keeps what a server-side harness needs of the `fetch` contract, so a caller — harness code or a provider SDK handed the process `fetch` — changes nothing:

- **Parsing is the platform's.** A call is read with `new Request(input, init)`: the same URL, header, method, and body rules `fetch` applies, and the same `TypeError` when they are broken.
- **Every URL is sent.** An `http:` or `https:` target goes by the active policy: through the proxy the policy names, or straight to the origin over a keep-alive pool. No port is refused. A URL in another scheme (`data:`, `blob:`) never reaches a network and is handed to Node's own `fetch` untouched.
- **Requests look as `fetch` sends them.** `accept: */*`, `accept-language: *`, `sec-fetch-mode: cors`, `user-agent: node`, and `accept-encoding: gzip, deflate` are added when the caller names none. A body that can be counted travels with `content-length`, a `ReadableStream` body travels chunked and keeps a length the caller names, and a bodyless `PUT`, `POST`, `PATCH`, `QUERY`, `PROPFIND`, or `PROPPATCH` ends with `content-length: 0`.
- **Redirects follow `fetch`'s rules.** The default `follow` makes up to twenty hops: a 303 turns everything but `HEAD` into `GET`, a 301 or 302 turns `POST` into `GET`, a request that keeps its method sends its counted body again, and a hop to another origin drops `authorization`, `proxy-authorization`, `cookie`, and `host`. `manual` returns the redirect itself, `error` fails the call, and the final answer carries the URL it came from in `response.url` and `response.redirected`.
- **Content codings are decoded.** `gzip`, `x-gzip`, `deflate`, `br`, and `zstd` answers are read decoded, with their headers left as the origin sent them; a coding the client does not know passes through as it arrived, and a `HEAD` answer — which names a coding and a length without carrying the body — is left alone.
- **The wait is bounded.** A request fails once it has waited 300 seconds for the status line, and a body fails once a waiting reader has gone 300 seconds without a chunk — the limits Node's `fetch` keeps. `createPolicyFetch` replaces them.
- **Failures look as `fetch` fails.** A transport failure rejects with `TypeError('fetch failed', { cause })`; an aborted signal rejects with the signal's own reason, before anything leaves, while the status line is awaited, and in the middle of a body.
- **A caller may name its pool.** Under `agent` (the one option this client adds, `PolicyFetchInit`) a caller passes an `https.Agent`: a direct hop borrows its connections, and a tunnelled `https:` hop dresses its TLS handshake with the agent's options — which is how a peer connection pins a server identity.

## Policy semantics

- **Resolution order**: a scheme's own variable wins, then `ALL_PROXY`, then — for HTTPS only — the HTTP proxy. A rejected slot (malformed URL, SOCKS, unsupported scheme) keeps that scheme direct; the diagnostic and the route agree, and no fallback routes a request somewhere the user never asked for.
- **Diagnostics never carry values**: a proxy URL may embed `user:password`, so messages name the variable only.
- **Loopback is never proxied** (`localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped forms), and every bypass list is merged with those entries.
- **`NO_PROXY` matching**: comma/space-separated; an entry matches the host and every subdomain; an optional `:port` must equal the effective port; an IPv4 CIDR entry (`10.0.0.0/8`) covers every IPv4 literal in its range on every port; `*` bypasses everything. The merged loopback-augmented list exists only inside the policy object; it is never exported as an environment value.
- **Operator opt-in reads**: `operatorBypassed(url)` reports whether an operator-written entry (not the loopback floor, not `*`) explicitly names one destination — the opt-in signal consumers whose direct path is otherwise public-only (`dsh-web-fetch-http`) use to admit the destinations the operator named.
- **The policy is read per hop**: each request asks `proxyRouteFor` when it is sent and again after every redirect, so an override or a disposal lands on the next hop and never reroutes one that already left.
- **WebSocket routing**: Node's global `WebSocket` uses the HTTP policy for `ws:` and the HTTPS policy for `wss:`. Loopback and bypassed upgrades go to the displaced dispatcher, or a native direct connection when none exists. Proxied upgrades use `CONNECT`; `wss:` adds origin TLS with normal certificate verification. Proxy credentials are sent only to the proxy. Handshake failures and cancellation close the pending connections; disposal waits for pending handshakes, while callers own and close successfully upgraded sockets.
- **No proxy exported**: nothing is installed behind the dispatcher symbol and no environment name is touched; `policyFetch` still sends, straight to each origin.

## Consumers

- `dsh` profile boot and the remote server call `installOutboundTransport` at launch and dispose it at shutdown.
- `dsh-web-fetch-http` consults `proxyRouteFor` and routes proxied URLs through `requestViaProxy` (no local DNS pinning — the proxy resolves); loopback and bypassed URLs keep its own address-pinned direct transport.
- `dsh-subprocess` removes every proxy name (`clearedProxyEnv()`) in `scrubbedParentEnv()`, so the scrubbed child base is isolated from the user's routing; the full-access base (`ambientEnv: 'full'`) copies `process.env`, which this package never rewrites, so those children keep the user's own variables verbatim.
- `dsh-peer-client` pins a peer's TLS identity by passing an `https.Agent` under the `agent` option, so the pin rides the same hop the policy picked.
- LLM adapters, web search, chat adapters, notification senders, and every provider SDK need no change: their `fetch()` calls are `policyFetch`.

## Model Experience

Indirectly, through outbound routing only: proxying changes which network path a model request takes, never its model-visible vocabulary.

#### KV Cache effect

None; routing changes carry no request-prefix changes.

## Known Limitations and Deferred Work

- **Proxied hops open one socket each** — a tunnelled or absolute-form hop is never pooled; only a direct hop reuses its origin's connection.
- **HTTP/1.1 only through tunnels** — the CONNECT arm negotiates no ALPN, so an origin that requires HTTP/2 multiplexing cannot be proxied yet.
- **A redirect cannot resend a streaming body** — a 307 or 308 for a request whose body is a `ReadableStream` fails the call, as it does under `fetch`; a body that can be counted is sent again.
- **Connecting and the status line share one bound** — Node's `fetch` keeps a ten-second connect timeout ahead of its headers timeout; this client gives the two one 300-second bound.
- **Trailers are dropped** — an answer's trailing headers are not exposed on the `Response`.
- **WebSocket upgrades keep the dispatcher symbol** — a library that imports npm `undici@8` redefines that symbol, and upgrades lose the policy until the next install; the process `fetch` never reads the symbol and is not affected. No workspace package imports `undici`.
- **Worker threads are not served** — a worker has its own `globalThis`: neither the dispatcher nor the mounted `fetch` reaches it, and model-authored script runtimes must not receive a proxy URL that may carry credentials.
