# Agent Note: The harness owns its outbound `fetch`

Status: implemented

English | [中文](2026-12-05-harness-owns-outbound-fetch.zh.md)

## Problem

Node's global `fetch` applies a browser's rules before it dispatches anything. It refuses an `http(s)` URL on any of the eighty-two ports the Fetch standard blocks — IRC's 6665–6669, X11's 6000, SIP's 5060 and 5061, 10080, and so on — with `TypeError: fetch failed`, cause `bad port`. It ignores the proxy environment. And it reads its dispatcher through a global symbol that any imported copy of npm `undici` redefines. For an operator the first was opaque: a `llm-pi-ai` route whose gateway listens on `:6666` — an address OpenCode and curl reach without complaint — recorded `llm/wire-attempt` after `llm/wire-attempt` failing in three to twelve milliseconds with `Connection error.` (`TRANSPORT`), every retry alike, and endpoint interrogation answered `could not reach …` (`DISCOVERY_FAILED`). The port list guards a browser against cross-protocol requests; an operator's own endpoint on such a port has done nothing to deserve it, and nothing in `settings.yaml` could lift it.

A first fix (#358) kept Node's `fetch` and added a second path for the ports on a copied list. It was withdrawn before the next release: the list was a copy of a runtime behavior nobody here owns, the transport a caller got depended on an incidental property of its URL, and only the callers that remembered the second entry point were covered while the rest still failed.

## Decision

**One outbound client, mounted as the process `fetch` at launch.** [`dsh-http-proxy`](../../../../packages/util/http-proxy/README.md) — the package that already owned the proxy policy and its hops — carries `policyFetch`, a `fetch`-compatible client on Node's `http`, `https`, and `tls`. A request is parsed with `new Request(input, init)`, sent with the headers Node's `fetch` sends, redirected, decoded, bounded, and aborted by `fetch`'s rules, and every hop goes by the active policy: through the proxy the policy names, or over a keep-alive pool straight to the origin. `installOutboundTransport` mounts it and installs the policy from the launch environment, where the launcher used to install the policy alone. A URL outside HTTP(S) never reaches a network and stays Node's own. No consumer changed to use it: LLM adapters, web search, chat adapters, notification senders, and every provider SDK call `fetch` as before.

Two places had relied on what only Node's `fetch` provides, and moved. The tests that drove the installed dispatcher through `fetch` now drive it at its own contract; the dispatcher stays for what still resolves its symbol, `WebSocket` upgrades. And `dsh-peer-client`, which pinned a peer's TLS identity through npm `undici`'s `Agent` passed as a `dispatcher`, now passes an `https.Agent` under the client's `agent` option, which a direct hop borrows and a tunnelled handshake takes its TLS options from. With that no workspace package imports npm `undici`, and the import that used to replace the harness dispatcher is gone.

## Alternatives considered

**A second path for the ports Node refuses.** Shipped in #358 and withdrawn, for the reasons in the Problem section: a copied list, a behavior chosen by an incidental property of the URL, and coverage only for callers that opted in.

**Detecting the refusal at run time and falling back.** Rejected: no list, but still two engines chosen per request, the choice keyed on undici's error text, and a first attempt that constructs a `Request` around a body that can be read once.

**Running the harness on Bun.** Rejected: Bun's `fetch` has no port guard, but it sends loopback to the proxy once `HTTP_PROXY` is exported, so the policy layer would stay; the runtime is pinned by the desktop host, which runs under Electron's Node with `ELECTRON_RUN_AS_NODE`, by the sealed remote artifacts, and by the test runner; and it is a runtime migration where one package suffices.

**npm `undici`'s non-`fetch` client as the engine.** Rejected: the pinned major's import installs its own dispatcher behind the symbol Node's `WebSocket` resolves, and it reverses the decision to carry the transport natively.

**Leaving the transport to each caller.** Rejected: the twenty-five source files across nineteen packages that call `fetch` would each have to remember, every provider SDK would need its `fetch` option wired, and the next caller would start on Node's `fetch` again.

## Consequences

Every `fetch()` in the process — harness code or SDK — sends through one client, and a route on `:6666` streams and lists models like any other, under whatever proxy policy is installed. What the client gives up against Node's own `fetch` is listed in [dsh-http-proxy § Known Limitations](../../../../packages/util/http-proxy/README.md#known-limitations-and-deferred-work): trailers, a separate ten-second connect bound, redirecting a streaming body, and pooling through a proxy. The blast radius is the whole process rather than one route, which the Required verification answers by running the host test projects on the client production mounts. `WebSocket` upgrades still resolve the dispatcher symbol, so a library that imports npm `undici@8` would drop the policy for upgrades until the next install; the process `fetch` never reads the symbol.

## Required verification

Per-file 100% coverage for the touched `src`. [`fetch.spec.ts`](../../../../packages/util/http-proxy/tests/fetch.spec.ts) runs against real loopback origins over HTTP and HTTPS: request framing and default headers, every body form, streaming, connection reuse, the redirect matrix (follow, manual, and error; method rewrite; credential stripping across origins; the twenty-hop limit; a streaming body; a non-HTTP target; a missing `Location`), the content codings (and a `HEAD` answer that names one without a body), both waiting limits, aborts at every phase, failure shapes, TLS trust and a caller's pinned agent, proxy routing, a URL outside HTTP(S), the mount and its undo, and a listener on a port the Fetch standard blocks. [`install.spec.ts`](../../../../packages/util/http-proxy/tests/install.spec.ts) keeps covering the dispatcher and the tunnels, including a caller's agent options inside a CONNECT tunnel. [`blocked-port.spec.ts`](../../../../packages/llm/llm-pi-ai/tests/blocked-port.spec.ts) drives the shipping adapter and the endpoint interrogation against a provider stand-in on such a port. The host test projects mount the client in [`scripts/test-outbound-transport.ts`](../../../../scripts/test-outbound-transport.ts), so every suite that reaches a local server exercises the transport production runs on.
