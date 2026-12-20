# @deepseek-ai/dsh-network-gate

English | [中文](README.zh.md)

The network gate of one Harness home: the function plugin (`network-gate`) through which a governed instance answers to its [network authority](../network-authority/README.md) where a network side effect leaves or enters the process. It is mounted wherever the authority is mounted: the web-app bundle composes the row beside `network-authority`, and a managed start composes both through [dsh-app-boot](../../boot/app-boot/README.md). The gate owns no record and no event; every decision is the authority's and is read at call time. A home bound to no network changes nothing: it requires no peer link, sends everything untouched, and reviews no call.

## Peer calls

The gate installs the peer call gate of its home through [dsh-peer-client](../../peer/peer-client/README.md). `linkRequired` is whether a network is registered here, read at every call; on a home bound to no network `authorize` answers no permit and `linkOpened` submits nothing. On a governed home `authorize({ target, method, resource })` asks `networkAuthority.authorize({ actorId: self, action: 'peer.use', targets: [{ kind: 'node', id: target.targetInstanceId }], resource, approvals: [] }, { executorId: target.targetInstanceId })`. A permit is the token the call carries as its `permit`; after a permit the gate also asks `networkAuthority.lease` for the same request, and a refusal there is ignored because the root issues leases only for a configured term. When the authority answers `AUTHORITY_UNAVAILABLE`, or raises it as a `NetworkError`, the gate answers instead the lease this home still holds for `{ executorId: target, actorId: self, action: 'peer.use', resourceDigest }`, and throws `PeerError('AUTHORITY_UNAVAILABLE')` when it holds none. Every other rejection is `PeerError('GOVERNANCE_DENIED', '<reason>: <detail>')`, a `NetworkError` the authority raises included. The accepting end, [dsh-peer-host](../../peer/peer-host/README.md), spends the permit with the use.

`linkOpened(link, counter)` runs after a hello stored a new link. On a governed home it submits `{ type: 'peer.open', linkId, left, right, basis: 'root', approvals: [], consent: { endpointId: counter.instanceId, expiresAt, signature } }` through `networkAuthority.command` and ignores the answer, a refusal and an unreachable root alike, because the link is already durable on both sides. The gate submits with basis `root` because it cannot know which rule covers the link; the root accepts that basis only from the root itself, so a node's submission is refused with `DENIED`. Only the proposing endpoint's gate submits, so a link is registered only when the root proposed it. An endpoint the network never registered is `NOT_FOUND`.

## Outbound sends

The gate sets the one process-wide outbound policy of [dsh-http-proxy](../../util/http-proxy/README.md); the effect leaves with the plugin and restores the policy that was set before it. `decide(request)` answers in this order:

1. A home bound to no network allows everything.
2. The control channel through which a node reaches its root is allowed: the Grant's `auth/challenge` and `auth/token` exchanges, `network/control-enroll`, and the `api/network/{authorize,apply,changes,ack,operation}` routes, addressed to the control origin the authority reports.
3. A request made for a run that executes on behalf of a remote instance (`scope.origin`) is denied `DENIED`.
4. An HTTP request to loopback that is not a forward is this host and is allowed; so is a dial to a loopback host.
5. An HTTP request without a forward from the root is allowed: the owner's own egress is decided by the local execution policy.
6. An HTTP request without a forward to an endpoint the network registered is allowed when it is a business call: `network/network-enroll`, the `api/networkQueue/` and `api/networkTransfer/` services, or a `network/transfer/` chunk route. The service there consumes the permit the caller carries, so the gate asks for no `rest.call` of its own; any other route to that endpoint is still judged below.
7. Everything else is a `rest.call` the gate asks the root for.

An HTTP request targets `{ kind: 'endpoint', id: normalizeOrigin(url.origin), method, path: url.pathname }`, with `{ kind: 'node', id }` added when a forward names an instance, and binds `{ via: 'http', origin, method, path }`, or `{ via: 'ssh-forward', instanceId, action }` for a forward. A dial targets the bare endpoint origin, where port 443 is `https://host`, port 80 is `http://host`, and any other port keeps its port, and binds `{ via: 'dial', host, port }`. A `ws:` or `wss:` upgrade names the HTTP(S) origin it rides; any other scheme is denied `INVALID_COMMAND`. The executor is this instance for its own egress and the forwarded-to instance for a forward. A forward to an instance that a node registered as an endpoint of its own (`instance:<id>`, see `endpoint.register` in [dsh-network-authority](../../network/network-authority/README.md)) executes at that node, names it as the node target, and binds `{ via: 'ssh-forward', endpoint, action }` instead; a forward to a runtime without an instance id names no node, and the root refuses it. The token is obtained as for a peer call, with `rest.call` in place of `peer.use`. For a forward the decision is `{ kind: 'allow', headers: { 'x-dsh-network-permit': <token as JSON> } }` and the receiving instance spends it; otherwise the token is spent in the same call through `networkAuthority.consume(token, { expected: { executorId: self, actorId: self, action: 'rest.call', resourceDigest } }, () => true)` and the send is allowed. A refusal is `{ kind: 'deny', reason, detail }` carrying the network reason, which the policy `fetch` surfaces as the cause of a `fetch failed` after nothing was sent.

## Forwarded Remote calls

The optional `typertGatewayReviewer` of [dsh-api-gateway](../../api/gateway/README.md) is provided for the plugin's lifetime and is withdrawn with its fiber. `review(request, endpoint, proceed)` changes nothing for a home bound to no network and for a caller that is not a Grant. An invocation that carries `x-dsh-network-permit` always has the permit spent: `networkAuthority.consume(JSON.parse(header), { expected: { executorId: self, actorId: <the token's own actorId>, action: 'rest.call', resourceDigest: resourceDigestOf({ via: 'ssh-forward', instanceId: self, action: 'POST /api/<endpoint>' }) } }, proceed)` runs the invocation inside the consumption, so the permit is spent exactly once. A `NetworkError` becomes `TypertGatewayError('authorization-denied', endpoint, '<reason>: <detail>')`; any other failure keeps its identity. Without the header, a Grant named `remote-host-*` that holds `harniverse.administer` is refused with `authorization-denied` on every endpoint but the control ones (`remoteRuntime/*`, `network/*`, `peer/challenge`, and `peer/hello`); local owners and peers keep their own checks.

## Closed links

A `network/decision` whose delta is `peerLink.closed` and whose link has this instance as an endpoint closes both local copies: the accepting side through `ctx.get('peerHost')?.closeLink(linkId)` and the initiating side through `closePeerTargetLink(home, other, self, now)`. A target store that holds nothing for the other endpoint is this end's absence and is swallowed; any other failure is logged as a warning and never reaches the emitter of the decision.

## Config

| Key | Default | Meaning |
|---|---|---|
| `dshHome` | — | Harness home whose peer targets the gate closes when the root closes their link; absent means standard `DSH_HOME` resolution. |

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/network/network-gate
```

## Model Experience

### Refusals of governed sends and calls, relayed by the calling tools

#### What the model sees

Nothing directly: this package registers no tool and injects no prompt. A refusal it makes reaches the model only through the result of the tool or Remote call that asked: an outbound send without a token fails as `fetch failed` with the network reason as its cause, a peer business call fails with `GOVERNANCE_DENIED` or `AUTHORITY_UNAVAILABLE`, and a forwarded business call answers `authorization-denied`.

#### Token effect

None of its own: every message above is carried by the calling tool's result, and only when a call is refused.

#### KV Cache effect

Independent of every model request; the plugin changes no request prefix, and a refusal alters only the result of the call that was refused.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — the permit riding a forward to a runtime outside the network is not spent there: only a governed instance verifies permits, so for such a runtime the owner's registration and the root's rule over that owner are the whole of the gate.
- **Consumer-visible gap** — the root needs a `rest.call` rule to forward business endpoints to a governed node; without one the forward is denied before anything is sent.
- **Consumer-visible gap** — a run on behalf of a remote instance has no egress, the control channel aside: every send it asks for is denied.
- **Consumer-visible gap** — raw sockets of `ws` and child processes are outside the policy; an upgrade sent through the shared transports is judged by the HTTP origin it rides.
- **Consumer-visible gap** — a node cannot register a peer link at the root: only the proposing endpoint's gate submits, and it submits `peer.open` with basis `root`, which the root accepts only from itself. Business use between two registered nodes is refused by the root until their link is registered, which happens only when the root proposed it. Naming the rule instead needs a read of the tree that the authority does not offer the gate.
- **Maintainer constraint** — the control channel passes by a list of routes and the control origin the authority reports; a route the authority adds must be listed here, or a node cannot reach its root.
- **Maintainer constraint** — compose one gate row per scope: a second takes over the peer call gate and the outbound policy of the first and then fails to mount, because the gateway reviewer is already provided.
