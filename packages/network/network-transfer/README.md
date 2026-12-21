# @deepseek-ai/dsh-network-transfer

English | [中文](README.zh.md)

The instance network transfer as a Cordis service (`ctx.networkTransfer`): large-file transfer between two instances of one governed tree. The nearest common ancestor of the two ends coordinates, the two endpoints copy the bytes directly, and the service keeps no governance state of its own: it reads the [network authority](../network-authority/README.md)'s committed snapshot, asks the authority for a permit before every gated operation, and consumes that permit where the operation runs. Every byte that leaves a source is covered by a permit the root issued for exactly that chunk, and nothing reaches a destination collection under a name another object holds. A home bound to no network can neither coordinate, export, nor import.

## Coordination

`request({ sourceId, exportRef: { collection, path }, destId, importCollection, name })` runs at the coordinator: the instance that `lowestCommonAncestor` names for the two ends on the snapshot it holds now, including an end itself. A source and a destination that share no root answer `NO_COMMON_AUTHORITY`; an instance that is not the nearest common ancestor answers `DENIED` with the real coordinator in the detail, so a sibling never relays between two other siblings. `name` is one file name without separators, path segments, or control characters, and the sidecar suffix is refused; `path` is relative to its collection and the source resolves it through the real filesystem, refusing a link that leaves the collection root with `DENIED`.

The coordinator then runs three steps, each under a permit it asks the root for itself: the source pins the export under `file.export` and answers `{ objectId, size, sha256 }` together with its chunk grid, the destination reserves the name under `file.import` and refuses early (`DEST_EXISTS` when another object holds the name, `NO_SPACE` when the collection's or the staging area's filesystem cannot hold the size), and the coordinator mints the ticket with its own identity key. The ticket binds the two ends with their pinned keys, the object version, the chunk grid, the export reference, the destination collection and name, the open admissions on each end's path, the revision, and `expiresAt`; it is signed over `harniverse-network-transfer-ticket/1:<base64url SHA-256 of the canonical JSON>` and grants exactly that one object into that one name. The ticket is handed to the source first and then to the destination, each of which verifies the coordinator's signature against the key its own projection pins, checks that it is an end, that the ticket is unexpired, and that its admission path is still the one the ticket names. `request` resolves once both ends authorized the ticket, with the record in state `authorized`; the copy then runs in the background at the destination and callers poll `status`. An end that refuses the ticket ends or pauses the transfer before its refusal is raised, and a refusal that ended it is told to both ends, so each records it and lets go of what it held.

`reauthorize(transferId)` mints a fresh ticket over the same object, collection, and name and hands it to both ends again; a copy that paused on an expired ticket resumes from its manifest once the destination authorized it. The coordinator of a terminal transfer gets its record back unchanged.

## The chunk route

The destination pulls. For every chunk it asks the root for a `file.export` permit whose actor is the destination and whose executor is the source, signs a proof with its own identity key over `harniverse-network-transfer-request/1:<ticketDigest>:<offset>:<timestamp>:<nonce>`, and requests `GET /network/transfer/<transferId>/chunk?offset=<n>` on the source's business route through the link port, carrying `x-dsh-network-ticket`, `x-dsh-network-proof`, and `x-dsh-network-permit`. The route is a raw route outside the management API and guards itself before any byte leaves: the ticket must be the one this transfer was authorized with, unexpired, and for the transfer the path names; the source's own admission path must still be the one the ticket names; the proof must be the destination's fresh signature (90 seconds of skew) over this ticket, offset, and moment; the offset must lie on the chunk grid and before the end of the object (`416` otherwise); and the permit must be the root's `file.export` permit for exactly this chunk at this source, consumed here while the file is confirmed to be the pinned version (`SOURCE_CHANGED` otherwise). The source serves the chunk from its pinned handle and answers `200` with the raw bytes and `x-dsh-network-sha256`. A typed refusal answers `403` with `{ reason, detail }`, an unknown transfer `404`, and a malformed path or offset `400`.

The source pins an export by opening a read handle and digesting the file by streaming; a zero-length object is valid. The pin is re-established from the ticket's object after a restart, and a file that no longer digests to the ticket's object is `SOURCE_CHANGED`. A pin that no ticket claims within one ticket lifetime is released by the next pass.

## Staging, publication, and recovery

The destination stages `<stagingRoot>/<transferId>/data` and a `manifest.json` of `{ transferId, nextOffset, chunkDigests, receivedBytes }`, written atomically after every chunk. It always asks for the chunk at `nextOffset`; a chunk whose length or SHA-256 disagrees with what the source claimed is refused and asked for again, and three disagreements end the transfer as `digest-mismatch`. A copy holds at most one chunk buffer in memory on each end.

Once `receivedBytes` equals the size, the destination verifies the whole object's SHA-256 against the ticket (`DIGEST_MISMATCH` fails the transfer and drops the staging), re-checks the import authorization through a `file.import` permit consumed at the destination, and publishes inside that consumption: the sidecar `<collection>/<name>.dsh-transfer.json` of `{ transferId }` is written first as the commit point, then the staged data is linked or copied onto `<collection>/<name>` without ever replacing what stands there. A name that already holds this very object keeps its bytes and gains the sidecar; a name that holds anything else is `DEST_EXISTS` at reservation and again at publication.

A restart reads the manifest and resumes from its offset, asking again only for the chunk that was under way. The boot pass, and `sweep()` on demand, releases stale pins, completes a publication a crash cut short (a sidecar naming a live transfer and an object already at the destination name complete the publication, the transfer becomes `committed`, and the coordinator hears the receipt), fails a copy whose staging is older than `stagingTtlMs` as `staging-expired` and drops it, pauses a copy whose ticket expired, and resumes a live copy from its manifest. The boot pass runs once the authority and its link port stand, so a copy it resumes never finds the transport missing. A disposed service stops waiting for a chunk that is under way at once. A ticket that expires mid-copy pauses the copy in state `authorized` with the pause reason `ticket-expired`; nothing continues on an expired ticket. An unreachable root (`authority-unavailable`), a missing or failing link to the source (`source-unavailable`), and a route that answers anything but a chunk or a typed refusal pause the copy the same way and keep the staging.

## Status, cancel, and withdraw

`status(transferId)` answers `{ state, receivedBytes, transfer, terminal? }` with the state one of `authorized`, `copying`, `committed`, `cancelled`, and `failed`, the bytes the destination holds (the object's size once committed, zero at any other home), the record, and for a transfer that did not commit its terminal `{ reason, at }`. The destination reports every state it reaches to its coordinator over `networkTransfer/settle`, and the coordinator notifies the source with the same receipt, so all three homes stand on one receipt.

`cancel(transferId)` is any party's act: further chunks and the publication stop, the staging is dropped, the source's pin is released, and every other party hears the receipt. The destination is linear: a cancel that lands after a commit answers the committed receipt and deletes nothing, and a commit that lands after a cancel publishes nothing. A commit the destination completed while a cancel was recorded elsewhere is the state every home stands on: the destination reports it, and the coordinator and the source let it supersede the cancel, since the destination alone decides its commit; nothing supersedes a commit. Where the coordinator is the destination itself, it tells the source the terminal receipt. `withdraw(ticket)` is the coordinator's act after an admission was withdrawn: it signs nothing again, records the withdrawal over the ticket the coordinator holds, and notifies both ends with the terminal reason `withdrawn`. Repeated calls on a terminal transfer answer its recorded receipt.

The terminal reasons are a closed set: `cancelled` and `withdrawn` name who ended the transfer; `digest-mismatch`, `source-changed`, `dest-exists`, `no-space`, `staging-expired`, `permit-refused`, and `copy-failed` name what failed. The pause reasons are `ticket-expired`, `authority-unavailable`, and `source-unavailable`.

## Operational facts

`overview()` answers the facts a management page shows of this home's transfers, read from its records and its staging as they stand: nothing is authorized, nothing is written, and no Remote carries it. The answer is `{ authorized, copying, committed, cancelled, failed, stagingBytes, expiredStagingBytes, pins, stagingTtlMs }`: the records this home holds in each of the five states; the bytes the manifests of its live incoming copies report, zero where a copy staged no manifest yet; the part of them whose staging is as old as `stagingTtlMs`, by the age a pass measures before it fails a staging as `staging-expired`; the exports it holds pinned for the copies it serves; and the staging term itself. A home bound to no network records, stages, and pins nothing, and answers zeros with the configured term.

## Remote names and the link port

| Remote | Method | Answer |
|---|---|---|
| `networkTransfer/prepare` | `prepare` | `{ object: { objectId, size, sha256 }, chunkBytes }` |
| `networkTransfer/reserve` | `reserve` | nothing |
| `networkTransfer/authorize` | `authorizeOverLink` | the `TransferStatus` this home holds after the authorization |
| `networkTransfer/settle` | `settle` | the `TransferReceipt` this home stands on after the call |

Every Remote requires the `harniverse.network` capability, rebuilds its parameter object field by field, and carries a refusal onto the wire as `RemoteError('network-failed', …)` with the `NetworkError` reason and retry class in its details. The requester of `prepare` and `reserve` is the permit's `actorId`, trusted once the authority has verified the root's signature over the whole token, and must be the serving instance or one of its ancestors; anything that is not a permit is `INVALID_PROOF`. [dsh-network-authority](../network-authority/README.md) owns the permit.

The cross-instance transport is the [network authority](../network-authority/README.md)'s. Its `ctx.networkLinks` port (`NetworkLinks`) hands out the link to one registered instance: the link dials the root on its control origin and any other node on the address that node registered with `endpoint.register`, enrolls at the instance's business enrollment route (`POST /network/network-enroll`) before the first call, and rides the Grant the enrollment minted wherever the instance authenticates its callers. The transfer reads that port and asks nothing else of the transport: `invoke(method, params)` carries a Remote as one RPC envelope to `/api/<method>`, and `request(path, init)` carries a chunk request to the route. A refusal the peer typed keeps its reason. Whatever the link reports without one is `AUTHORITY_UNAVAILABLE`: on a control call it pauses the transfer, and on the chunk route it pauses the copy as `source-unavailable` (`DIRECT_PATH_UNAVAILABLE`), since a link that can neither address, enroll at, nor reach the source means the source is out of reach; an instance the authority holds no registered address for is such a source.

## Config

| Key | Default | Meaning |
|---|---|---|
| `dshHome` | — | Harness home holding the staging root and the identity key; absent means standard `DSH_HOME` resolution. |
| `collections` | `{}` | Named controlled collections and their absolute directory roots; both exports and imports are addressed by the name. |
| `chunkBytes` | `4194304` | The chunk grid the source serves with, in bytes; at most `4194304`. |
| `ticketTtlMs` | `600000` | How long a ticket stays valid, in milliseconds. |
| `stagingTtlMs` | `86400000` | How long an unfinished staging survives, in milliseconds. |
| `stagingRoot` | `<dshHome>/network-transfer` | Where the destination stages its copies. |

## Verification

From the repository root:

```sh
CI=1 node_modules/.bin/vitest run packages/network/network-transfer
```

The stream tests take their size from `DSH_TRANSFER_LARGE_BYTES`: unset, a stream is three chunks of the small grid the suites run with; set, it is exactly that many bytes on the shipped 4 MiB grid, so one lane exercises the large-file path while the default run stays small:

```sh
DSH_TRANSFER_LARGE_BYTES=1073741824 node_modules/.bin/vitest run packages/network/network-transfer/tests/t17-lca-stream.spec.ts
```

## Acceptance coverage

The suite runs acceptance rows T17, T18, and T19 of the agent network specification (`HARNIVERSE-AGENT-NETWORK-SPEC.md`, sections 8 and 10) on the composition lane: real Loader homes over loopback, the authority's real link, and, where a test sends no raw request at a listener, real Grants. Each row below names the clauses covered, the tests that cover them, a clause an authority contract blocks today, and what the row still needs real machines for.

| Row | Covered here by | Still needs real machines |
|---|---|---|
| T17 | `tests/t17-lca-stream.spec.ts`: in the family `R → A → {S, D}` the nearest common ancestor `A` signs the coordination with its own key and the root's key cannot stand in for it, the root holds no record and takes no transfer call, the two siblings copy the stream directly from the source's own listener on Grants their enrollments minted, neither end ever holds a credential of the other, the destination's digest and length equal the source's, and both ends stand on one receipt; with a coordinator that is an endpoint (`R → A → S`) the same copy holds the high-water of section 8: at most one chunk buffer held by each end and none by the coordinator or the root. `tests/composition.spec.ts` repeats the branch copy on the small grid. | A stream past 1 GiB between two endpoints on machines with their own account boundaries, over real network links. |
| T18 | `tests/t18-recovery.spec.ts`: a link that drops mid-way resumes from the acknowledged offset and asks for nothing before it; a chunk carrying another offset's bytes ends the transfer with nothing published; a publication a restart cut short between the object landing and its receipt completes exactly once; a receipt lost after the final publish is made good when the coordinator hands the ticket out again, without a second publication; a wrong digest, an out-of-scope target, and a direct path that does not work leave no visible file and relay no byte elsewhere (the package declares no SSH or remote-runtime dependency); an end that left for another tree without consent answers `NO_COMMON_AUTHORITY` after a real `edge.detach` split. `tests/composition.spec.ts` covers the restart of a destination between two chunks and of a source between attempts, each asking for the chunk under way again and appending it once. | A process killed between two chunk writes and after the object landed (here the crash state is staged on the live filesystem and the home restarts in-process), and a link that drops on a real network. |
| T19 | `tests/t19-cancel-and-withdrawal.spec.ts`: an admission withdrawn mid-transfer refuses the destination its next chunk and cleans the staging, and the coordinator converges when it hands the ticket out again; a withdrawn ticket starts nothing at either end, commits nothing into another destination collection, and is refused by the source's route; a cancel between the last chunk and the commit publishes nothing, a cancel after the commit answers the committed receipt and deletes nothing, and a cancel racing the commit leaves every home on the destination's terminal state with a published file intact. `tests/composition.spec.ts` covers the source's admission withdrawn or re-issued mid-transfer. | A withdrawal or cancel landing on another machine while the destination commits (here the race is ordered in-process). |

## Model Experience

### A file moved between two instances

#### What the model sees

Nothing from this package enters a model request. A consumer that drives `request`, `status`, `cancel`, and `withdraw` decides what to show; the service answers plain records and receipts, and a refusal is a `NetworkError` whose `reason` and `detail` name what was refused.

#### Token effect

None: the service registers no prompt, tool, or Session event, and no transfer byte reaches a model request.

#### KV Cache effect

None: a transfer changes no session log, so no request's prefix changes.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — a coordinator whose notification cannot reach an end leaves that end to converge on its next contact: a destination that never hears of a cancel keeps copying until the source refuses its next chunk, and a source that never hears of a commit keeps its pin until the ticket's lifetime passes. The boot and sweep passes re-hand a waiting transfer only, so an end that never hears of an ending converges when `reauthorize` hands the ticket out again.
- **Consumer-visible gap** — every chunk costs one `file.export` permit at the root and the destination's own `file.import` permit at the commit, so a transfer cannot progress while the root is unreachable; the copy pauses instead and resumes on the next pass once the root answers.
- **Consumer-visible gap** — `occupant` decides whether a destination name already holds this object by digesting the whole file standing there, so reserving a name over an existing large object costs one full read.
- **Consumer-visible gap** — an explicit `run` at a destination that no longer serves the import collection pulls the whole object before the commit fails on the collection; the boot pass leaves such a record as it found it.
- **Maintainer constraint** — compose one transfer row per home: the storage domain is single-open, and a second row fails to mount.
- **Maintainer constraint** — a source serves chunks only where a web server is mounted, since it registers the address the link dials: a composition without one can coordinate and import but exports nothing.
- **Maintainer constraint** — the manifest carries one digest per chunk and is rewritten whole after every chunk, so a very large object on a very small `chunkBytes` costs quadratic manifest writes; the default grid keeps a one-gibibyte object at 256 entries.
