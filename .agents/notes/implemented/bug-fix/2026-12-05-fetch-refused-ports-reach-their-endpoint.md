# Agent Note: A route on a port `fetch` refuses still reaches its endpoint

Status: implemented

English | [中文](2026-12-05-fetch-refused-ports-reach-their-endpoint.zh.md)

## Problem

Node's global `fetch` refuses an `http(s)` URL on any of the eighty-two ports the Fetch standard blocks — IRC's 6665–6669, X11's 6000, SIP's 5060 and 5061, 10080, and so on — before it dispatches anything: `TypeError: fetch failed`, cause `bad port`. The check lives in `fetch` itself, ahead of the dispatcher symbol [`dsh-http-proxy`](../../../../packages/util/http-proxy/README.md) installs behind, so neither the installed proxy policy nor any transport below it can see such a request, and nothing in `settings.yaml` could lift it. For an operator the failure was opaque: a `llm-pi-ai` route whose gateway listens on `:6666` — an address OpenCode and curl reach without complaint — recorded `llm/wire-attempt` after `llm/wire-attempt` failing in three to twelve milliseconds with `Connection error.` (`TRANSPORT`), every retry alike, and endpoint interrogation answered `could not reach …` (`DISCOVERY_FAILED`). The list is a browser's guard against cross-protocol requests to SMTP, IRC, and the like; an operator's own endpoint on such a port has done nothing to deserve it.

## Decision

**`fetchUnblocked` in `dsh-http-proxy`, and the LLM adapter sends through it.** The package that owns outbound routing gains one `fetch`-compatible function: every URL global `fetch` serves goes to it untouched, and a URL `fetchRefuses(url)` names — `http(s)`, port on the Fetch standard's list, the list spelled once — is sent by the policy's own transports, the same `requestViaProxy` or `requestDirect` hop `proxyRouteFor` picks for every native consumer. The request is parsed with `new Request(input, init)` exactly as `fetch` would, then framed as `fetch` frames it: a body that can be counted travels with `content-length` (the caller's own value is replaced), a `ReadableStream` travels chunked and keeps a caller-supplied length, and a bodyless `PUT`, `POST`, `PATCH`, `QUERY`, `PROPFIND`, or `PROPPATCH` ends with `content-length: 0`. A failure rejects as `fetch` fails — `TypeError('fetch failed', { cause })` — and an abort rejects with the signal's own reason. In `dsh-llm-pi-ai`, the fetch handed to pi-ai and the endpoint interrogation both use it, and the package declares `dsh-http-proxy` as a peer.

The production port list answers to two oracles in `fetch.spec.ts`: the Fetch standard's own list, which it must equal for every port, and the running Node's `fetch`, which must refuse each listed port with `bad port`.

## Alternatives considered

**Moving the gateway to another port.** Rejected as the fix and kept as a workaround: it repairs one endpoint and leaves the next port — 6000, 10080, 4045 — to fail the same opaque way.

**Sending through npm `undici`'s `request()`.** Rejected: the workspace pins `undici@8`, whose module initialization calls `setGlobalDispatcher(new Agent())` whenever its `.2` registry symbol is unset, and that call also redefines the legacy `.1` symbol Node's `fetch` resolves — importing it in the LLM adapter would replace the harness's installed `ProxyDispatcher` in every process, silently dropping the proxy policy. Its dispatch contract is the v2 one as well, not the contract the harness dispatcher speaks.

**Replacing `globalThis.fetch` process-wide at launch.** Rejected: it would cover every SDK and library at once, but also change the transport under code that never opted in, including anything that captured `fetch` at import time or compares against it — a harness-wide decision with a blast radius this defect does not justify.

**Dispatching through Node's default dispatcher behind the symbol with a hand-written handler.** Rejected: it needs a callback-to-stream bridge with backpressure of its own, it depends on an internal object Node materializes only when `fetch` first runs, and the route-based native transports it would duplicate already exist and are tested.

**Calling `fetch` first and retrying on `bad port`.** Rejected: it keys on undici's error text, and the failed attempt still constructs a `Request` around the caller's body — harmless for the string bodies the OpenAI SDK sends, a hazard for a one-shot stream.

## Consequences

A route on `:6666` now streams and lists models like any other, under whatever proxy policy is installed: loopback stays direct, and a non-loopback refused port goes through the proxy. Every route `fetch` already serves is unchanged — the function hands `fetch` its original arguments. What the refused-port path gives up: its answer is returned as the origin gave it, so a redirect comes back as its status rather than being followed and a content coding is not decoded, and each of its requests opens its own socket. It also keeps no idle timeout of its own, where `fetch` leans on undici's header and body timeouts: the adapter's stream-idle watchdog still bounds every provider request, and an interrogation is bounded only by the signal its caller passes. Other plain `fetch()` callers in the harness — MCP transports, web hooks, web fetch — still meet the refusal; lifting it for them is a consumer-by-consumer decision, not this note's.

## Required verification

Per-file 100% coverage for the touched `src`. `packages/util/http-proxy/tests/fetch.spec.ts` binds a real loopback listener on a refused port and covers the streaming answer, request framing for counted, streamed, and absent bodies, null-body statuses, repeated headers, pre-aborted and in-flight aborts, an unreachable origin, an origin dying mid-answer, and routing through an installed policy's proxy. `packages/llm/llm-pi-ai/tests/blocked-port.spec.ts` drives the shipping adapter and the endpoint interrogation against a provider stand-in on a refused port; both suites prove, before they use it, that global `fetch` refuses the port they bound.

PR: #358
