# @deepseek-ai/dsh-peer-app

English | [中文](README.zh.md)

One-shot peer pairing management app, booted by `dsh peer` (a launcher alias of `--profile peer`). The startup plugin parses the command tree through [dsh-cmdline](../../boot/cmdline/README.md) and provides `ctx.peerStartup`; the runner consumes it, performs one operation against the Harness home, and requests process exit.

## Commands

| Command | Side | Behavior |
| --- | --- | --- |
| `peer invite --endpoint <origin> [--name] [--ttl] [--fingerprint]` | accepting | Mints the home identity on first use, issues one `dshi1_` invitation scoped to `harniverse.peer` through the local grant registry, prints the `dsh-peer:` URI and its expiry. |
| `peer add <uri> [--ssh-host <name>] [--timeout <ms>]` | initiating | Decodes the invitation, dials the endpoint directly or through one remote-hosts SSH forward, and runs the complete pairing orchestration from [dsh-peer-client](../../peer/peer-client/README.md). |
| `peer list` | accepting | Lists paired peers from `peers.json`. |
| `peer remove <instance-id>` | accepting | Removes the record and revokes the `peer-<instanceId>` grant when present. |
| `peer revoke <instance-id>` | accepting | Closes the peer's link and keeps the record as a `revoked` tombstone that keeps the old link id refused, through the same durable close as the peer host's revocation; prints `revoked`, the instance id, and the closed link id. When the composition mounts a governed `networkAuthority`, the closed link is then reported to the root as a `peer.close` command, best effort. |
| `peer targets` | initiating | Lists pairing targets from `peer-targets.json`. |
| `peer forget <instance-id>` | initiating | Drops one target record. |
| `peer run <instance-id> <prompt...> [--cwd] [--profile] [--timeout <ms>] [--async] [--attach <path>]...` | initiating | Starts one delegated session on the paired target and awaits its reply; prints the session line and, once settled, the reply text. `--async` submits with the minimum budget and prints the receipt (session and message id) naming the `dsh peer result` read. |
| `peer send <instance-id> <session-id> <prompt...> [--timeout <ms>] [--async] [--attach <path>]...` | initiating | Delivers the next turn into one delegated session and awaits settlement the same way; `--async` prints the receipt instead. |
| `peer sessions <instance-id>` | initiating | Lists this instance's delegated sessions on the target with live state. |
| `peer cancel <instance-id> <session-id>` | initiating | Cancels the current turn of one delegated session on the target and prints its terminal state; an idle session reports its newest claim's settlement unchanged. |
| `peer result <instance-id> <session-id> <message-id>` | initiating | Reads one delegated turn's settlement without a new prompt — the manual escape hatch behind an async receipt. |
| `peer surface <instance-id> --delegate on\|off --message on\|off --list on\|off --artifacts on\|off` | initiating | Requests one complete surface change on the target: a pure narrowing commits immediately, any widening parks for the target owner's approval and prints the surface still in force. |
| `peer fetch <instance-id> <path> [--out <dir>]` | initiating | Copies one bounded workspace file from the peer root on the target into this home's `peer-downloads/<instance-id>/` (or `--out`), verifying its digest on arrival. |
| `peer outbox` | initiating | Lists this home's settlement ledger (written by a running instance through `dsh-peer-outbox`); the view never writes. |

`--attach` (repeatable, at most four) delivers local files with the prompt as staged message artifacts; the target's own attachment limits and the surface's `artifacts` grant apply.

Invitations require an existing owner Grant in the target registry (the bootstrap rule); a fresh home pairs only after its owner bootstrap. SSH-dialed adds accept key-file and agent host logins only — password and encrypted-reference logins report `UNSUPPORTED_CREDENTIALS`, because a one-shot process resolves no encrypted credentials.

The runner composes `remote-hosts-ssh` so `--ssh-host` dials the same transport the remote-hosts coordinator uses, reading host records from the profile home's `remote-hosts.json`. Delegation commands resolve the target's stored transport the same way — direct origins dial as-is, `ssh` transports forward to the target's loopback port for the call's lifetime.

`peer revoke` is the one-sided close: it durably closes the peer's link through the peer host's `revokeStoredPeer`, the close `PeerHost.revokePeer` makes without a service, so the old carrier and the old link id stay refused. It answers `RECORD_NOT_FOUND` for an unknown peer, `PEER_LINK_REQUIRED` for a peer that holds no link (such a peer is removed instead), and `PEER_LINK_CLOSED` for one already revoked. When the composition mounts a `networkAuthority` that governs a network, the closed link is reported to the root as a `peer.close` command once it is durable here, best effort: a refusal or an unreachable root changes nothing locally. Every delegation verb passes the peer client's sending-side funnel, so on a governed home a business call needs the target's link and the root's permit exactly as the tool does.

Its manifest declares `dsh.bundle.homeOwnership: "shared"`, so every command runs while Web holds the home lease (see [profile ownership](../../boot/app-boot/README.md#profiles)): `peer invite` and `peer list` work on a home whose instance is serving, and `peer outbox` reads the ledger that instance writes. The composition hands the runner every value the command tree collects. The Harness home is the runner row's `dshHome` when a patch layer sets it, otherwise `$DSH_HOME`, then `~/.dsh` ([home paths](../../util/home-paths/README.md)).

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/bundle/peer-app
node_modules/.bin/tsc -p packages/bundle/peer-app/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/oxlint --config .oxlintrc.json packages/bundle/peer-app
node_modules/.bin/vitest run apps/cli/tests/profile-ownership.spec.ts
node_modules/.bin/vitest run --config vitest.e2e.config.ts apps/cli/tests/built-bin.e2e.ts
```

The package suite boots the shipped `cordis.patch.yml` through the Loader, the two `apps/cli` suites boot the same composition through the source launcher beside a home owner and through the built `bin.js`.

## Model Experience

None, as this app registers no tools, prompts, or Session events; it exits after one operation.

#### KV Cache effect

None; the app assembles no model input.

## Known Limitations and Deferred Work

- `peer invite` writes invitations through the local registry file; the serving instance observes them through its registry watcher, so a stopped instance must be started before the invitation is redeemed.
- The home is shared with the serving instance and the peer stores take no cross-process lock, so two same-instant writers keep only the last one: a record the instance appends while `peer remove` rewrites `peers.json`, or an identity (`instance.json`) or signing key both mint on a home that has neither yet. Each write is atomic, so a store is never left corrupt; the affected peer pairs again.
- `peer run` and `peer send` are synchronous: a budget that expires with the turn still running prints `state: running` and exits 0; the operator continues the session later by session id. No initiator-side outbox queues prompts while the target is unreachable.
- No invitation listing or revocation commands here; `dsh auth code list` and `dsh auth code revoke` own those operations for every invitation kind.
- `peer revoke` reports the closed link to the root from a one-shot process: a root that refuses or is unreachable at that moment hears nothing again from this command, while the link stays closed in this home.
