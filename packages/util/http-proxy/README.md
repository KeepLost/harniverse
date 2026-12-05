# dsh-http-proxy

English | [中文](README.zh.md)

The **process-wide outbound proxy policy** for the harness: resolve one policy from the launch environment (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`, either casing), install it behind the dispatcher symbol Node's global `fetch` and `WebSocket` resolve, and hand every in-process surface — the web-fetch transport included — the same routing answer. Spawned children never see a derived value: the process environment keeps the user's own spellings untouched, and the scrubbed child base removes every proxy name.

Node's built-in `fetch` ignores the proxy environment on its own, so every harness request would connect directly no matter what the user exported. One install covers LLM adapters, web search, and any plain `fetch()` caller without touching their code: the launcher (`dsh` profile boot) resolves and installs the policy before the first plugin mounts, resolving from the launch-environment snapshot rather than `process.env`, which is what lets a proxy declared in a `.env` layer work — `NODE_USE_ENV_PROXY` cannot, because Node samples the environment at process start.

This is a **library, not a plugin**: transport policy has one answer per process, so there is nothing for a composition to mount, swap, or scope. Harniverse carries it **natively** — no `undici` dependency: the installed dispatcher speaks Node's dispatch contract and uses native HTTP and TLS transports for requests and upgrades.

Global `fetch` keeps one kind of request from ever reaching that dispatcher. A URL on a port the Fetch standard blocks — IRC's 6665–6669, X11's 6000, SIP's 5060 and 5061, and seventy-five others — is refused before dispatch with `bad port`. The guard protects a browser from cross-protocol requests; an operator's own endpoint on such a port has done nothing to deserve it. `fetchUnblocked` is global `fetch` with that one refusal removed: every URL `fetch` serves goes to it untouched, and a refused one is sent by the active policy's own transports.

## API

```ts
import {
  clearedProxyEnv,
  fetchUnblocked,
  installProxyFromEnvironment,
  proxyRouteFor,
  requestViaProxy,
} from '@deepseek-ai/dsh-http-proxy'
```

| Export | Role |
|---|---|
| `installProxyFromEnvironment(env, report)` | Resolve the policy from the launch environment, report every rejected value, and install it behind the global-fetch dispatcher. Returns a disposer restoring the previous dispatcher and policy; `process.env` is never rewritten. |
| `proxyRouteFor(url)` | How one request must be sent, answered from a single read of the active policy: `{ proxied: true, proxy }` or `{ proxied: false }`. |
| `requestViaProxy(proxyUrl, url, options)` | The one shared proxy hop: absolute-form request for `http:` targets, `CONNECT` + TLS for `https:`. Returns the final response and the handle that aborts the whole hop. |
| `clearedProxyEnv()` | One `undefined` entry per proxy name, for the isolated child base and for a replay that must reach its own fixture server. |
| `fetchUnblocked(input, init)` | Global `fetch` for every URL it serves; a URL on a port the Fetch standard blocks is sent by the active policy's own transports — the proxy it names, or a direct socket — and answered as the origin gave it. |
| `fetchRefuses(url)` | Whether global `fetch` refuses an `http(s)` URL before dispatch because the Fetch standard blocks its port. |

## Policy semantics

- **Resolution order**: a scheme's own variable wins, then `ALL_PROXY`, then — for HTTPS only — the HTTP proxy. A rejected slot (malformed URL, SOCKS, unsupported scheme) keeps that scheme direct; the diagnostic and the route agree, and no fallback routes a request somewhere the user never asked for.
- **Diagnostics never carry values**: a proxy URL may embed `user:password`, so messages name the variable only.
- **Loopback is never proxied** (`localhost`, `127.0.0.0/8`, `::1`, IPv4-mapped forms), and every bypass list is merged with those entries.
- **`NO_PROXY` matching**: comma/space-separated; an entry matches the host and every subdomain; an optional `:port` must equal the effective port; an IPv4 CIDR entry (`10.0.0.0/8`) covers every IPv4 literal in its range on every port; `*` bypasses everything. The merged loopback-augmented list exists only inside the policy object; it is never exported as an environment value.
- **Operator opt-in reads**: `operatorBypassed(url)` reports whether an operator-written entry (not the loopback floor, not `*`) explicitly names one destination — the opt-in signal consumers whose direct path is otherwise public-only (`dsh-web-fetch-http`) use to admit the destinations the operator named.
- **WebSocket routing**: Node's global `WebSocket` uses the HTTP policy for `ws:` and the HTTPS policy for `wss:`. Loopback and bypassed upgrades go to the displaced dispatcher, or a native direct connection when none exists. Proxied upgrades use `CONNECT`; `wss:` adds origin TLS with normal certificate verification. Proxy credentials are sent only to the proxy. Handshake failures and cancellation close the pending connections; disposal waits for pending handshakes, while callers own and close successfully upgraded sockets.
- **No proxy exported**: nothing is installed and no environment name is touched — global `fetch` keeps Node's internal default transport byte-for-byte.
- **Refused ports take the policy's own transports**: `fetchUnblocked` routes such a URL by the answer `proxyRouteFor` gives every caller, so an installed policy reaches a port the dispatcher never sees. The reply is handed back as the origin gave it: a redirect is returned rather than followed, and a content coding is not decoded.

## Consumers

- `dsh` profile boot installs the policy at launch and disposes it at shutdown.
- `dsh-web-fetch-http` consults `proxyRouteFor` and routes proxied URLs through `requestViaProxy` (no local DNS pinning — the proxy resolves); loopback and bypassed URLs keep the pinned direct transport.
- `dsh-subprocess` removes every proxy name (`clearedProxyEnv()`) in `scrubbedParentEnv()`, so the scrubbed child base is isolated from the user's routing; the full-access base (`ambientEnv: 'full'`) copies `process.env`, which this package never rewrites, so those children keep the user's own variables verbatim.
- LLM adapters (`dsh-llm-pi-ai`, discovery and provider streams) pass `fetchUnblocked` where they would call `globalThis.fetch`: a route on a port `fetch` refuses — an operator's gateway on `:6666`, say — reaches its endpoint through the policy's transports, and every other route still resolves through the installed dispatcher.

## Model Experience

Indirectly, through outbound routing only: proxying changes which network path a model request takes, never its model-visible vocabulary.

#### KV Cache effect

None; routing changes carry no request-prefix changes.

## Known Limitations and Deferred Work

- **No connection pooling** — each proxied hop opens its own socket, direct URLs under an active policy that displaced no dispatcher also take a per-request socket, and so does every request `fetchUnblocked` sends. Node's internal default transport keeps its pooling when no policy is installed.
- **A refused-port reply is neither redirected nor decoded** — `fetchUnblocked` returns the origin's answer as it arrived: a 3xx comes back as that status rather than being followed, and nothing is advertised in `accept-encoding` unless the caller sets it, so the origin answers identity-encoded.
- **No idle timeout of its own** — `fetch` bounds a silent origin through undici's header and body timeouts; `fetchUnblocked` leaves that bound to the caller's signal. `dsh-llm-pi-ai` keeps its stream-idle watchdog around every provider request, so an interrogation is the call to watch: pass it a signal when its endpoint may hang.
- **HTTP/1.1 only through tunnels** — the CONNECT arm negotiates no ALPN, so an origin that requires HTTP/2 multiplexing cannot be proxied yet.
- **Worker threads are not served** — a worker has its own `globalThis` and dispatcher; installing here does not reach it, and model-authored script runtimes must not receive a proxy URL that may carry credentials.
