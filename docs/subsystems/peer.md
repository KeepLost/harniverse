# Peer

English | [中文](peer.zh.md)

Instance pairing connects two Harniverse homes so one instance's model can later delegate and message sessions on the other, each running in its own environment. Pairing itself exchanges no task data: it establishes one authenticated principal, two durable records, and one identity-verified channel anchor. A home is the identity anchor — one `instance.json`, one P-256 signing key, one session corpus — and the exclusive home lease already guarantees one running instance per home; the `dsh peer` management app is a one-shot shared composition beside it.

Service Definition: [dsh-peer-host](../../packages/peer/peer-host) (`ctx.peerHost` + the `peer/*` Remote namespace and events). Shared vocabulary and home-anchored identity live in [dsh-peer-protocol](../../packages/peer/peer-protocol); the initiating orchestration, target store, and shared transport dialing live in [dsh-peer-client](../../packages/peer/peer-client); the model-facing `peer` tool is [dsh-tool-peer](../../packages/peer/tool-peer); the `dsh peer` management app is [dsh-peer-app](../../packages/bundle/peer-app). Design rationale lives in [the instance pairing Agent Note](../../.agents/notes/implemented/feature/2026-11-18-peer-instance-pairing.md) and [the peer tool Agent Note](../../.agents/notes/implemented/feature/2026-11-19-peer-tool.md).

Sources: [`packages/peer/peer-protocol/src/types.ts`](../../packages/peer/peer-protocol/src/types.ts), [`packages/peer/peer-protocol/src/payload.ts`](../../packages/peer/peer-protocol/src/payload.ts), [`packages/peer/peer-protocol/src/proof.ts`](../../packages/peer/peer-protocol/src/proof.ts), [`packages/peer/peer-host/src/index.ts`](../../packages/peer/peer-host/src/index.ts), and [`packages/peer/peer-host/src/delegate.ts`](../../packages/peer/peer-host/src/delegate.ts)

## Pairing flow

The accepting instance's owner runs `dsh peer invite --endpoint <origin>`, which mints the home's identity on first use, issues one one-time `dshi1_` enrollment invitation scoped to the `harniverse.peer` capability, and prints a single-paste `dsh-peer:` URI carrying the endpoint, the target identity, an optional TLS fingerprint, and the token. The initiator pastes the URI into `dsh peer add`: it enrolls its own home's public key under the `peer-<instanceId>` grant name, redeems the invitation (possession acts as approval), exchanges a signed challenge for a short Access Token, fetches one `peer/challenge` nonce, and calls `peer/hello` with a signature over `(instanceId, nonce)`. The target pins that public key into the paired record at first pairing and verifies every later hello against it — a different key answers `IDENTITY_MISMATCH` — and answers with its own identity; a mismatch with the invitation's asserted identity aborts pairing, so both records pin each other's home identity. The invitation token is bootstrap-only and separate from the durable grant credential.

Every `peer/*` Remote requires the `harniverse.peer` capability; an unpaired caller holds no capability and every call fails closed. Grants are created as `api-client` kind with exactly that one capability, and the deterministic `peer-<instanceId>` name plus the registry's name-uniqueness make grant-name squatting across peers impossible: first pairing owns the name.

## Records and identity

The accepting instance persists paired peers in `peers.json` under its home; the initiator persists targets in `peer-targets.json` under its own home. Both files are the authority — the `peer/paired` and `peer/removed` events are live-process observations for future UI, not durable state. `peer remove` deletes the record and revokes the matching grant; the target's historical sessions stay in its own corpus.

```ts type-equiv
/** Paired-peer record persisted by the accepting instance. */
interface PeerRecord {
  /** The initiator's home-anchored identity, a minted lowercase UUID. */
  instanceId: PeerInstanceId
  displayName: string
  platform: string
  arch: string
  version: string
  /** Peer capability surface approved at pairing; each field gates one Remote family. */
  surface: PeerSurface
  /** Complete desired surface parked by a peer request that widens any field; owner approval commits it. */
  pendingSurface?: PeerSurface
  /** How the accepting instance admitted the peer at its first hello. */
  pairedVia: PeerAdmission
  status: 'active' | 'revoked'
  /** Base64url SPKI pinned at the first proof-bearing hello; absent only in pre-proof records. */
  identityPublicKey?: string
  /** The bilateral link with this peer; absent until a v1 hello, and kept after it closes so the old link stays refused. */
  link?: PeerLink
  firstSeenAt: string
  lastSeenAt: string
}
```

```ts type-equiv
/** Peer capability surface approved at pairing; each field gates one Remote family. */
interface PeerSurface {
  /** The peer may start and continue delegated sessions on this instance. */
  delegate: boolean
  /** The peer may deliver messages into sessions it owns on this instance. */
  message: boolean
  /** The peer may enumerate sessions it owns on this instance. */
  list: boolean
  /** The peer may carry file artifacts with its messages and fetch its workspace files. */
  artifacts: boolean
}
```

```ts type-equiv
/** Stable identity of one Harness home: a minted UUID in canonical lowercase form, validated at every boundary. */
type PeerInstanceId = string
```

```ts type-equiv
/** Timestamp-windowed signature authenticating one peer Remote request. */
interface PeerRequestProof {
  /** The caller's home-anchored identity; resolves the pinned record. */
  instanceId: PeerInstanceId
  /** Claim time in epoch milliseconds; the host rejects values outside the skew window. */
  timestamp: number
  /** Single-use nonce minted per request; the host rejects any replayed nonce inside the skew window. */
  nonce: string
  /** Base64url IEEE-P1363 ECDSA/SHA-256 signature over the canonical request message. */
  signature: string
}
```

```ts type-equiv
/** Result of one delegate or follow-up call. */
interface PeerRunResult {
  /** Session id that owns the turn; safe to reference in later calls. */
  sessionId: string
  /** Accepted prompt message id. */
  messageId: string
  /** Whether the turn settled within the budget. */
  state: PeerRunState
  /** Concatenated assistant text of the turn, present once settled. */
  reply?: string
  /** Why the turn ended, present once settled; `completed` names success. */
  endReason?: string
}
```

The `peer/hello` Remote carries the initiator's self-asserted identity plus its hello proof and returns the target's; both sides validate the shared bounds (display name 1–64 non-control characters, bounded platform/arch/version strings) and reject closed-reason errors from the [peer vocabulary](../../packages/peer/peer-protocol).

```ts type-equiv
/** How the accepting instance admitted one initiator. */
type PeerAdmission = 'invitation' | 'coordinator'
```

```ts type-equiv
/** Transport the initiator uses to reach the endpoint. */
type PeerTransport =
  | { kind: 'direct' }
  | { kind: 'ssh'; /** Name of the initiator-side remote-hosts record that dials and forwards. */ host: string }
  | {
    /** The connected coordinator session of a remote-hosts record carries every call; an offline host reports a transport failure. */
    kind: 'remote-host'
    /** Identity of the initiator-side remote-hosts record whose runtime is the target. */
    host: string
  }
```

```ts type-equiv
/** Pairing target persisted by the initiating instance. */
interface PeerTarget {
  targetInstanceId: PeerInstanceId
  displayName: string
  /** Origin the transport dials; absent for a remote-host target, whose coordinator session supplies it. */
  endpoint?: PeerEndpoint
  transport: PeerTransport
  /** Grant name convention `peer-<instanceId>` on the target. */
  grantName: string
  grantId: string
  tlsFingerprint?: string
  status: 'active' | 'revoked'
  addedAt: string
  /** This end's copy of the bilateral link; absent until a v1 hello, and kept after it closes. */
  link?: PeerLink
}
```

The accepting instance records which admission it saw at a first hello, and an existing record keeps it: a hello may declare `pairedVia: 'coordinator'` when the initiator's remote-hosts coordinator bootstrapped its Grant, while a home that holds no identity yet mints one at that first hello.

## Delegation

`peer/delegate`, `peer/followup`, and `peer/sessions` run real sessions on the accepting instance for the paired initiator. Every request carries a timestamp-windowed request proof signed by the pinned identity key; the host resolves the calling record from the proof before checking the matching surface field, so a peer can only ever reach its own sessions. `peer/delegate` composes one `origin: 'peer'` session whose working directory resolves under `peer-work/<instanceId>/` (relative paths only) and delivers the prompt through the agent inbox; settlement is observed from the session's own event window, returning the concatenated assistant text and end reason, or `state: 'running'` past the budget. `peer/followup` delivers the next FIFO turn the same way, cold-resuming the session when no agent is resident; `peer/sessions` lists the caller's registry entries with derived `running`/`idle`/`ended` state. Sessions with `origin: 'peer'` stay out of every user-facing session list; they are reachable only through the peer Remotes.

Removing a peer drops its session registry entries and closes its resident agents from true idle; `dsh peer run/send/sessions` on the initiator resolve the stored transport — direct origins dial as-is, `ssh` transports forward to the target's loopback port for the call's lifetime.

The initiating side's model reaches the same channel through the first-party `peer` tool ([dsh-tool-peer](../../packages/peer/tool-peer)): it resolves a paired target by display name or instance id, delivers the prompt through `peer/delegate` or `peer/followup` within a bounded settlement budget, and renders the settled reply naming the session id; a turn still running past the budget reports continuation guidance instead of blocking. The tool adds no reachability of its own — it dials exactly the targets the home's owner paired, and the accepting surface fields still gate every Remote family.


`peer/result` is the read-only settlement companion: it re-derives one owned turn's terminal state, reply, and end reason from the live session log — or, for a cold session, the persisted events — without delivering another prompt, answering `state: 'running'` while the turn is still outstanding. It gates on the `list` surface and exists so settlement reads never need a throwaway model turn. `peer/cancel` (`delegate` surface) closes the loop on the initiator's side: it aborts the current turn of one owned, resident session with the user cause and returns its terminal state — an idle session reports its newest claim's settlement unchanged, and a non-resident session answers `SESSION_NOT_FOUND`, so cancellation never fabricates work.

Every request proof now carries a single-use nonce covered by the signature: the host consumes the nonce on first use and rejects any replay inside the skew window, closing the ±90s capture-replay window the timestamp-only proof left open.

## Bilateral links

Two paired instances may bind their pairing into a peer link: one link id that both endpoints sign. A hello that carries a link proposal makes the accepting side countersign it and store both consents as the record's open link; the initiator verifies the countersignature and stores its own copy. A home requires links when its configuration says so or when a network is registered in it: there a legacy hello that proposes no link is refused with `PEER_LINK_REQUIRED`, business use of an unlinked record is refused the same way, and the link an old carrier resumes must be open — a closed link id answers `PEER_LINK_CLOSED` and an open one under another id `PEER_LINK_OPEN`. Either endpoint closes the link alone: the accepting side's `revokePeer` and the initiator's local close both leave a tombstone, so the old carrier — the same Grant under the same link id — is refused without a new remote session, and only a new link both endpoints sign restores the peer.

On a governed instance every business use rides an open link and a permit the root signed for exactly that use. The initiator's call gate asks for the permit (`peer.use`, bound to the resource of the method) and carries it on the request; the accepting side spends it before the method runs, refusing an unlinked peer before any permit and mapping the authority's refusal onto `GOVERNANCE_DENIED`. An ungoverned instance keeps its earlier behaviour.

```ts type-equiv
/**
 * One business request at the Remote boundary: the protocol's request with its permit typed as the JSON object it
 * travels as, because a Remote boundary carries no unconstrained `unknown` data.
 * @template T - the protocol's request type.
 */
type PeerCarriedRequest<T extends { permit?: unknown }> =
  Omit<T, 'permit'> & { readonly permit?: Record<string, JsonValue> }
```

## Coordinator-paired remote hosts

An SSH remote host that the [remote-hosts coordinator](../../packages/ssh/remote-hosts/README.md) deployed carries its own Harniverse runtime, and that runtime serves as a delegation target without an invitation. [dsh-remote-peers](../../packages/peer/remote-peers/README.md) (`ctx.remotePeers`) connects a configured host on demand, bootstraps this home's peer Grant on the runtime through the coordinator's verified-Node channel — the `peer-<instanceId>` name and `harniverse.peer` capability the invitation flow would produce — runs the ordinary challenge/hello exchange through the coordinator's forward, and records the runtime as a `remote-host` target named after the host. Calls to such a target dial the connected coordinator session, which supplies the origin, so a runtime that restarts on another port needs no re-pairing. The [peer tool](../../packages/peer/tool-peer/README.md) addresses a configured host by name before any pairing exists, and the `remote_host` tool, which agent presets mount from the service's package, lists, connects, disconnects, and — where enabled — adopts the hosts. The service resolves the coordinator per call, so a preset mounting the tool never waits on it. A coordinator `revoke` forgets the peer Grants it bootstrapped beside its own.

## Settlement ledger

Delegation is a both-online contract: an unreachable target fails immediately, and the initiator's settlement ledger ([dsh-peer-outbox](../../packages/peer/peer-outbox), `ctx.peerOutbox`, web-app composition) never queues unsent work. It tracks exactly the turns an online target already accepted but that outran the tool's budget: the tool registers such a turn durably, and the instance-resident watcher reads its settlement through `peer/result` every poll interval. A transient transport fault gets exactly one immediate re-probe; a second fault fails the entry (`TARGET_UNREACHABLE`) — the ledger waits for no one. A settled turn delivers its truncated reply into the initiating session as one `peer`-sourced queued user message through the idle maintenance phase, in submission order per session; a session that is no longer live fails the entry with the reply retained for `dsh peer outbox`. Because the ledger is durable storage, an instance restart resumes every watch on its next poll. Terminal entries are bounded to a retention window, and `dsh peer run/send --async` submit with the minimum budget and print the receipt that `dsh peer result` reads back; `dsh peer cancel` aborts a running turn on the target and settles its entry through the same channel.

## Event stream

`peer/subscribe` (proof-authenticated, `list`-gated) mints one single-use stream token; the exact route `GET /api/peer/events?token=…` — registered by `peer-host` whenever a web server is composed, taking precedence over the shared `/api` prefix — serves one `text/event-stream` per subscribed peer. The stream pushes a `{"kind":"settled","sessionId"}` frame for each `turn/end` of that peer's own sessions and heartbeats comments at a fixed cadence; the token is the route's entire authentication, so every reconnect passes a fresh nonce-bearing proof. The channel is deliberately one-way and advisory: frames are wake-up signals that poke an immediate settlement read, never a second source of truth — the outbox keeps its standing poll as the fallback, a refused stream changes nothing, and no mechanism queues work for a target that is offline. Upstream requests (delivery, cancellation, renewal) stay ordinary authenticated Remote calls, so the channel adds reachability to nothing.

## Transport pinning

An invitation may pin the target's TLS certificate by its base64 SHA-256 fingerprint. A pinned target must be dialed over HTTPS — directly, or through an SSH forward whose invitation endpoint is `https://127.0.0.1:<port>`: the client builds its transport fetch with a `checkServerIdentity` that rejects any certificate not hashing to the pin (`PIN_MISMATCH`), and the verification rides the same TLS connection either way. A pinned target dialed over plain HTTP fails before any bytes leave; an unpinned HTTPS origin keeps Node trust roots.

## Governance

The accepting instance owns the governance surface. Its owner-administered Remotes — `list`, `removePeer`, `setSurface`, `approveSurface`, `rejectSurface`, `setBudget`, `audit` — ride the same `peer` namespace behind the `harniverse.administer` capability, so peer tokens cannot reach them; the web dashboard's Paired peers tab (`ui-peer-admin`) consumes them through the mounted client contract and re-lists on the forwarded `peer/paired` / `peer/removed` events.

Surface changes follow the approval flow: an owner edit commits immediately, while a peer's own `peer/surface` request states one complete desired surface — a pure narrowing (or an equal surface) commits on the spot and retires any parked request, but any widening parks the complete desired surface in the record's single `pendingSurface` slot, latest request winning, with no expiry. While a request pends, calls keep answering under the surface in force; approval commits the parked surface, rejection drops it, and the peer observes the outcome from the next `peer/surface` call or the denials on other families.

Turn budgets live in `peer-governance.json`: one optional per-peer monthly cap counted in accepted delivered turns (`delegate` first turns and `followup` turns alike), in UTC calendar months, unlimited when unset. The gate runs before delivery — a capped `delegate` mints no session and a capped `followup` checks before the session lookup — and the count is recorded once the turn is accepted for delivery, whatever its settlement later says; concurrently in-flight deliveries can overshoot by at most their own count, and the rejection is `BUDGET_EXCEEDED` naming the period and the limit; artifact chunks and download bytes meter into the same `peer-governance.json` entry's monthly `monthlyBytes` bucket. The admin `audit` answers metadata-only session rows (live state, timestamps, creation label); transcripts stay in the normal session view, and the rows live for the pairing's lifetime — removal ends the peer's delegated sessions, drops its governance entry, and emits `peer/removed`; the paired side learns of a removal when its next call no longer resolves the record, by design no stream frame announces it.

## Artifacts

File artifacts ride the message channel — the peer line is communication, never a side door into either side's storage. One artifact upload starts with `peer/upload`, whose manifest (`name`, optional `mediaType`, exact `bytes`, base64url `sha256`) the accepting side validates against its own deployment file limits, refusing with `ATTACHMENT_REFUSED` when it accepts no generic files and `ATTACHMENT_TOO_LARGE` past its own cap; the begin result advertises the accepting side's `maxChunkBytes` and `maxFileBytes` so an initiator fails fast without transferring. Ordered `peer/append` calls carry canonical-base64 chunks by absolute offset into a transient staging area (`.peer-uploads/<peerId>/`, fifteen-minute TTL, swept each minute, cleared at host start — pure in-flight transport state, never durable configuration), and a slot seals only when its complete bytes match the manifest digest, else it drops with `DIGEST_MISMATCH`.

A `delegate` or `followup` request admits sealed slots through its `uploads` list (at most four); the accepting side re-verifies each digest, then commits the bytes through its own attachment pipeline (`saveFile`) and delivers the message with the durable references in its source and a read-only handle block naming the file for the target model's read tool. Storage policy, retention, and caps stay entirely the accepting side's own attachment configuration — the peer layer owns none of them, and artifacts belong to the sessions that admitted them, not to the pairing: `removePeer` clears pairing and governance, never session artifacts.

The reverse lane is `peer/download`: it reads one bounded workspace file (sixteen MiB single-frame cap, `ATTACHMENT_TOO_LARGE` beyond) from the caller's own peer root, refusing absolute or escaping paths, and answers with the bytes, their length, and a digest the initiator verifies before use. Both directions require the surface's `artifacts` grant and meter against the same governance entry: every carried chunk on append and every delivered download byte count into the peer's monthly `monthlyBytes` bucket beside its turn counts, with the identical `BUDGET_EXCEEDED` rejection — so a byte-capped peer is stopped before any byte lands, not after.

## Transports and exclusion

The invitation endpoint is an HTTPS origin, or loopback HTTP behind a tunnel — the same rule every authenticated origin follows. `dsh peer add` dials the endpoint directly, or through one remote-hosts SSH record (`--ssh-host`) that forwards to the target's loopback port; key-file and agent logins work headless, encrypted credential references do not. A VM execution world composes no `peer-host` row and the service refuses `peer/hello` from VM homes, so real-sandbox instances never join the pairing fabric.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — this section is byte-identical in both language sides of the page. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxpeerhost--peerhost"></a>

### `ctx.peerHost` — `PeerHost`

Peer acceptance service; the store file is the authority and events are live-process observations.

```ts cordis-catalog
/** Mint one single-use pairing challenge for the hello proof exchange.
 * @returns the nonce to sign and its lifetime boundary.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async challenge(): Promise<{ challenge: string }>

/** Answer one authenticated peer's identity readback and commit its pinned paired record.
 * A hello that proposes or resumes a link is answered with this endpoint's countersignature once the proposal verifies.
 * @param request - the initiator's identity, its challenge signature, and the link it proposes or resumes.
 * @returns this instance's identity, the approved surface, and the countersignature of the link the hello proposed.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` when links are required here and the hello proposes none, or `HELLO_REJECTED`
 *   for a revoked peer or for a hello without a proposal to a closed link.
 * @throws a {@link PeerError} with `PEER_LINK_CLOSED` for a closed link id, or `PEER_LINK_OPEN` for another link id beside an open link.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async hello(request: PeerHelloRequest): Promise<PeerHello>

/** Remove one paired-peer record that holds no open link, end its delegated sessions, and report the removed record.
 * @param instanceId - exact instance id to remove.
 * @returns the removed record.
 * @throws a {@link PeerError} with `RECORD_NOT_FOUND` when no such peer is stored.
 * @throws a {@link PeerError} with `PEER_LINK_OPEN` when the record holds an open link: a linked peer is revoked, never deleted.
 */
async removePeer(instanceId: PeerInstanceId): Promise<PeerRecord>

/**
 * Revoke one paired peer: close its link and mark it `revoked` durably, then end its live use and, where a network is
 * registered, report the closure to the root. The root's refusal of the report is swallowed: the local close is already
 * durable, and the report is best effort.
 * @param instanceId - exact instance id to revoke.
 * @returns the closed record, kept in the store as the tombstone that keeps the old link id refused.
 * @throws a {@link PeerError} with `RECORD_NOT_FOUND` when no such peer is stored.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` when it holds no link, or `PEER_LINK_CLOSED` when its link is already closed.
 */
async revokePeer(instanceId: PeerInstanceId): Promise<PeerRecord>

/** Close the local copy of a link a root decision closed, when this instance is its accepting endpoint.
 * The peer's sessions, stream tokens, and live streams end as after a local revocation; a link already closed is answered as stored.
 * @param linkId - the relation id of the closed link.
 * @returns the closed record, or `undefined` when no stored link has that id.
 */
async closeLink(linkId: string): Promise<PeerRecord | undefined>

/** Start one delegated session for the calling peer and await its first settlement.
 * @param request - proof, prompt, and optional working directory, profile, and budget.
 * @returns the minted session and its first turn's terminal state.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async delegate(request: PeerCarriedRequest<PeerDelegateRequest>): Promise<PeerRunResult>

/** Deliver the next turn into one session the calling peer owns.
 * @param request - proof, session id, prompt, and optional budget.
 * @returns the delivered turn's terminal state.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async followup(request: PeerCarriedRequest<PeerFollowupRequest>): Promise<PeerRunResult>

/** Read one owned turn's settlement without delivering another prompt.
 * @param request - proof, session id, and the accepted turn's message id.
 * @returns the observed turn state, reply, and end reason.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async result(request: PeerCarriedRequest<PeerResultRequest>): Promise<PeerRunResult>

/** Enumerate the calling peer's own delegated sessions.
 * @param request - proof of the calling peer.
 * @returns the caller's session summaries, newest activity first.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async sessions(request: PeerCarriedRequest<PeerSessionsRequest>): Promise<{ sessions: PeerSessionSummary[] }>

/** Cancel the current turn of one session the calling peer owns.
 * @param request - proof and the caller's own session id.
 * @returns the cancelled turn's terminal state.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async cancel(request: PeerCarriedRequest<PeerCancelRequest>): Promise<PeerRunResult>

/** Mint one single-use event-stream token for the calling peer; a closed link revokes the token and ends the stream it opened.
 * @param request - proof of the calling peer.
 * @returns the stream token and the heartbeat cadence.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async subscribe(request: PeerCarriedRequest<PeerSessionsRequest>): Promise<PeerSubscribeResult>

/** Request one surface change: a pure narrowing commits immediately, any widening parks for owner approval.
 * @param request - proof plus the complete desired surface.
 * @returns the surface in force and whether the desire is pending owner approval.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async surface(request: PeerCarriedRequest<PeerSurfaceRequest>): Promise<PeerSurfaceResult>

/** Reserve one transient staging slot for one artifact upload.
 * @param request - proof plus the complete upload manifest.
 * @returns the staging slot id and this deployment's own chunk and file caps.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async upload(request: PeerCarriedRequest<PeerUploadBeginRequest>): Promise<PeerUploadBeginResult>

/** Append one ordered chunk to a staged upload, metering the carried bytes against the peer's budget.
 * @param request - proof, slot id, absolute offset, and canonical base64 chunk.
 * @returns bytes held after the append and whether the slot sealed against its digest.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async append(request: PeerCarriedRequest<PeerUploadAppendRequest>): Promise<PeerUploadAppendResult>

/** Read one bounded workspace file from the caller's peer root in a single frame.
 * @param request - proof plus the relative path inside the caller's workspace.
 * @returns the file's digest-bearing readback; the carried bytes count against the peer's budget.
 * @throws a {@link PeerError} with `PEER_LINK_REQUIRED` or `GOVERNANCE_DENIED` where this host requires a link or a permit it lacks.
 */
@Remote({ requiredCapability: 'harniverse.peer' }) async download(request: PeerCarriedRequest<PeerDownloadRequest>): Promise<PeerDownloadResult>

/** List every paired peer with its governance state for the owner admin surface.
 * @returns admin views, newest activity first.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async list(): Promise<{ peers: PeerAdminView[] }>

/** Remove one paired peer that holds no open link, end its delegated sessions, and drop its governance entry.
 * @param input - exact instance id to remove.
 */
@Remote({ requiredCapability: 'harniverse.administer', exportName: 'removePeer' }) async remove(input: { instanceId: PeerInstanceId }): Promise<void>

/** Revoke one paired peer: close its link durably, end its delegated sessions and event streams, and report the closure to the root.
 * @param input - exact instance id to revoke.
 * @returns the closed record.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async revoke(input: { instanceId: PeerInstanceId }): Promise<PeerRecord>

/** Set the granted surface directly; the owner's own decision needs no approval step.
 * @param input - exact instance id and the complete new surface.
 * @returns the updated admin view.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async setSurface(input: { instanceId: PeerInstanceId; surface: PeerSurface }): Promise<PeerAdminView>

/** Commit the parked widening surface a peer requested.
 * @param input - exact instance id carrying a pending surface.
 * @returns the updated admin view.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async approveSurface(input: { instanceId: PeerInstanceId }): Promise<PeerAdminView>

/** Drop the parked widening surface a peer requested; the surface in force stays unchanged.
 * @param input - exact instance id carrying a pending surface.
 * @returns the updated admin view.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async rejectSurface(input: { instanceId: PeerInstanceId }): Promise<PeerAdminView>

/** Set or lift one peer's monthly budgets.
 * @param input - exact instance id and the new caps; an absent cap lifts that budget.
 * @returns the updated admin view.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async setBudget(input: { instanceId: PeerInstanceId; monthlyTurns?: number; monthlyBytes?: number }): Promise<PeerAdminView>

/** Audit one peer's delegated sessions; metadata only, transcripts stay in the session view.
 * @param input - exact instance id to audit.
 * @returns the peer's session summaries, newest activity first.
 */
@Remote({ requiredCapability: 'harniverse.administer' }) async audit(input: { instanceId: PeerInstanceId }): Promise<{ sessions: PeerSessionSummary[] }>
```

Source: [`packages/peer/peer-host/src/index.ts:139`](../../packages/peer/peer-host/src/index.ts)

<a id="ctxpeeroutbox--peeroutbox"></a>

### `ctx.peerOutbox` — `PeerOutbox`

Peer outbox service; the storage-domain ledger is the authority.

```ts cordis-catalog
/**
 * All ledger entries, earliest submission first.
 * @returns every stored entry.
 */
list(): PeerOutboxEntry[]

/**
 * Track one accepted-but-running delegated turn. The entry is durable from
 * this call onward: an instance restart resumes the watch on its next poll.
 * @param input - target, peer session, watched turn, and owner session.
 * @returns the stored entry.
 */
async track(input: PeerOutboxTrackInput): Promise<PeerOutboxEntry>
```

Source: [`packages/peer/peer-outbox/src/index.ts:63`](../../packages/peer/peer-outbox/src/index.ts)

<a id="ctxremotepeers--remotepeersprovider"></a>

### `ctx.remotePeers` — `RemotePeersProvider`

Pairs this home with the runtimes of remote-hosts records. Consumed by the `peer` tool and by the `remote_host` tool.

```ts cordis-catalog
/**
 * List every configured remote host with its connection state and pairing.
 * @returns secret-free views of all remote-hosts records.
 */
list(): Promise<RemotePeerView[]>

/**
 * Connect one remote host on demand, pair this home with its runtime, and return the paired target.
 * @param selector - remote-hosts record name or exact identity.
 * @returns the active target record addressed as that host.
 * @throws a `PeerError` with `PEER_LINK_CLOSED`, before anything dials toward the host, when its stored pairing holds a closed link.
 */
resolve(selector: string): Promise<PeerTarget>

/**
 * Connect one remote host on demand, pair this home with its runtime, and report the connected host.
 * @param selector - remote-hosts record name or exact identity.
 * @returns the connected host's view, carrying the paired runtime identity.
 * @throws a `PeerError` with `PEER_LINK_CLOSED`, before anything dials toward the host, when its stored pairing holds a closed link.
 */
connect(selector: string): Promise<RemotePeerView>

/**
 * Close this home's coordinator session with one remote host; its runtime exits once idle.
 * @param selector - remote-hosts record name or exact identity.
 * @returns the host's resulting view.
 */
disconnect(selector: string): Promise<RemotePeerView>

/**
 * List the concrete aliases of the operator's OpenSSH client configuration.
 * @returns resolved aliases sorted by name; empty when the file does not exist.
 */
aliases(): Promise<SshConfigHost[]>

/**
 * Adopt one OpenSSH client alias as a new remote-hosts record; requires `allowAdopt`.
 * @param alias - concrete `Host` alias of the client configuration.
 * @param name - record name; defaults to the alias.
 * @returns the adopted host's view.
 */
adopt(alias: string, name?: string): Promise<RemotePeerView>
```

Source: [`packages/peer/remote-peers/src/types.ts:36`](../../packages/peer/remote-peers/src/types.ts)

<a id="peer-events"></a>

### `peer/*` events

<a id="peerpaired--emit"></a>

#### `peer/paired` — emit

Emitted after one peer's first `peer/hello` appended its record.

```ts cordis-catalog
/**
 * Emitted after one peer's first `peer/hello` appended its record.
 * @mode emit
 * @param record - the committed paired-peer record.
 */
'peer/paired'(record: PeerRecord): void
```

Source: [`packages/peer/peer-host/src/types.ts:12`](../../packages/peer/peer-host/src/types.ts)

<a id="peerremoved--emit"></a>

#### `peer/removed` — emit

Emitted after one paired-peer record was removed from the store.

```ts cordis-catalog
/**
 * Emitted after one paired-peer record was removed from the store.
 * @mode emit
 * @param record - the removed record's final state.
 */
'peer/removed'(record: PeerRecord): void
```

Source: [`packages/peer/peer-host/src/types.ts:18`](../../packages/peer/peer-host/src/types.ts)

<a id="peerrevoked--emit"></a>

#### `peer/revoked` — emit

Emitted after one paired peer's link was closed and its record set `revoked`, by this instance or by a root decision.

```ts cordis-catalog
/**
 * Emitted after one paired peer's link was closed and its record set `revoked`, by this instance or by a root decision.
 * @mode emit
 * @param record - the committed record carrying the closed link.
 */
'peer/revoked'(record: PeerRecord): void
```

Source: [`packages/peer/peer-host/src/types.ts:24`](../../packages/peer/peer-host/src/types.ts)
<!-- END GENERATED cordis-surface -->
