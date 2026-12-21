# @deepseek-ai/dsh-network-host-admission

English | [中文](README.zh.md)

Host account admission: the registry that holds each OS account's governed slot, its birth reservations, and its free-start tickets; the local IPC that answers every account over its own socket; and the boot-time client that asks it before any lease. Type declarations live in [the network subsystem](../../../docs/subsystems/network.md). The constraint it enforces is the pair `(host installation, OS account)`: a governed account cannot start one more free instance by choosing another home or another profile.

## The registry

`HostRegistry` runs one serial transaction per request and makes every admitted decision durable before it answers; a refusal leaves the state untouched. It keeps an `AccountRecord` per account — its `Placeholder`, the join that slot waits on, its `requiredGovernance` flag, and its standing exceptions — every live `LaunchRecord` with the process generation that makes a reused pid visible, each `ReservationRecord` with the free instances it keeps and the control origin it was made with, `ChallengeRecord`s, and the highest network revision the host has seen.

| Operation | Effect | Main refusals |
|---|---|---|
| `admitStart` | A free account records the launch; a governed one admits its pinned identity as `managed`, or one more launch as `exception` per redeemed ticket. | `IDENTITY_MISMATCH`, `FREE_INSTANCE_CONFLICT`, `EXPIRED`, `DENIED` |
| `prepareJoin` | Places the account's slot when every live free instance is among the same approval's exceptions and the running set did not change; the slot then waits on the named `child.join` operation. | `FREE_INSTANCE_CONFLICT`, `HOST_STATE_CHANGED`, `ALREADY_PLACEHELD`, `HOST_NOT_ENFORCED`, `INVALID_REQUEST` |
| `reserve` / `abortReservation` | Holds the slot for one exact birth command once every live free instance is among the same approval's exceptions, or releases it before the root commits. | `ALREADY_PLACEHELD`, `FREE_INSTANCE_CONFLICT`, `HOST_NOT_ENFORCED`, `INVALID_REQUEST`, `INVALID_PROOF` |
| `activate` | Turns the reservation into the slot only against the root's signed `child.create` decision for that reservation, with every live free instance still among the reservation's exceptions. | `INVALID_PROOF`, `FREE_INSTANCE_CONFLICT`, `RESERVATION_ABORTED`, `ALREADY_PLACEHELD` |
| `confirmJoin` | Marks the slot joined once the root's signed `child.join` decision for the operation it waits on names the slot's instance; the same decision again answers the same. | `NOT_PLACEHELD`, `INVALID_PROOF` |
| `challenge` | Mints one 60-second challenge for the managed instance's parent to sign a free start over. | `NOT_PLACEHELD` |
| `release` | Clears the slot on a root-signed decision that ended the relation or destroyed the identity, or, while the slot's join is unconfirmed, on the root's signed abort of that join. | `INVALID_PROOF` |
| `watermark` / `observe` | Reads, or advances, the highest revision the host has seen; never backwards. | `INVALID_REQUEST` |

A birth takes two places. Before the parent submits `child.create`, `reserve` holds the account's slot for exactly that command: every live free instance must be among the exceptions the same approval keeps running — the same instance, key, home, and launch — and the host records the network's root identity and those exceptions beside the reservation. An identical repeat answers with the same ticket; the same operation id with another exceptions list, or any live instance the approval does not keep, is a `FREE_INSTANCE_CONFLICT`. The reservation becomes the slot only when `activate` also carries the root's signed `child.create` decision: its network, operation id, command digest, child identity and key, and reservation id must all match the reservation, and every live free instance must still be among the reservation's exceptions. Anything else is `INVALID_PROOF` or `FREE_INSTANCE_CONFLICT` and leaves the state untouched; the placed slot waits on no join.

A join takes two places as well. `prepareJoin` places the slot before the root knows the instance and records the `child.join` operation the requester will submit. The slot stays unconfirmed until `confirmJoin` sees the root's signed decision for that operation, whose network, operation id, and child at the edge must match the slot; presenting that decision again answers `{ confirmed: true }` again.

Until the root commits that join it may seal the operation id instead. A root-signed `op.abort` decision for the join an unconfirmed slot waits on releases the slot through `release`, so an account never stays governed with nowhere to belong and can be placed again. A slot the root already confirmed, or one that came from a birth, still clears only to a decision that ends its relation or destroys its identity.

A slot also carries what provisions the identity's control channel. The request that reserves or places it may name the root's `controlOrigin`: an absolute `http` or `https` origin with no path, query, fragment, or credentials, exactly as the instance making the request knows it; anything else is an `INVALID_REQUEST` and nothing is reserved or placed. A reservation keeps the origin beside its ticket — the ticket does not carry it, and an identical repeat answers the same ticket and leaves the stored origin as it is — and the slot it activates carries it. `activate` and `confirmJoin` keep the root-signed decision each verified as the slot's `admission`, the identity's enrollment credential: a slot placed for a join holds none until its join is confirmed, and no request brings one, because only the host's own verification puts a decision on a slot. `release` drops the slot with both members, and the state file carries each as an optional member, so a file written without them still loads.

A free-start ticket binds the challenge, the account, the home, and the instance; the boot must present the very identity the ticket names, and the challenge is redeemed once. A launch the host can no longer verify — a start identity it cannot read, or a pid that now belongs to another process — never counts as alive. The service records every home as the kernel names it, whichever way a caller spelled it, so a directory alias is never a second home; a ticket is signed content that the host does not rewrite, so its issuer names the home exactly as a boot reports it. The start identity is the process start time: read from the proc filesystem on Linux and from `ps` on macOS; a platform with neither has no enforcement backend either, so it holds no governed account.

## The service

`runHostAdmission(options)` is the system-level service; `dsh host-admission` runs it. It mints or loads the host key, publishes the registration file, and listens on one socket per account under the socket root. Each account's directory is owner-only and owned by that account, so the kernel itself decides who may connect: a process reaches only its own account's socket, and the service names the account from the socket a request arrived on. The registration lists the accounts the service answers; a process under any other account boots unmanaged. Over the socket, `host.activate` carries `{ ticket, decision }` and `host.confirmJoin` carries `{ decision }`; like every request, both name their account by the socket they arrived on, and a malformed parameter is an `INVALID_REQUEST`. The `request` of `host.reserve` and the `placeholder` of `host.prepareJoin` may each carry `controlOrigin`; the registry decides whether the value is an origin. Run it as the machine administrator, for example:

```sh
dsh host-admission --state-dir /var/lib/dsh-host --socket-root /run/dsh-host \
  --registration /etc/dsh/host-admission.json --account uid:1001
```

## The boot

`admitBoot` from [dsh-app-boot](../../boot/app-boot/README.md) is the one adjudication every entry runs before it takes a home lease. Where the registration is absent or names another account the start is unmanaged and nothing changes. Where the host refuses, the entry stops before it owns anything. Where the verdict carries an execution domain, the entry runs itself again inside the Landlock launcher before any plugin mounts: the launch reads the system, its node, and its installation, and writes only its own home and working directory. Outbound network access is not confined. `assertGovernanceComposed` refuses a governed start whose tree lacks the `network-authority` row, and `bindAdmission` publishes `networkHost` and `networkWatermark` for the plugins that need them. On a managed start `networkHost.slot` is the account's slot as the host holds it: the network, the root, and the root's key, then the root's `controlOrigin` and the `admission` decision whenever the slot carries them. The `network-host-admission` row publishes the restricted `networkHostClient` for admitted instances.

## Verification

From the repository root:

```sh
node_modules/.bin/vitest run packages/network/network-host-admission
```

The account lane runs the same suite as root with `DSH_REQUIRE_ACCOUNT_LANE=1`; it spawns real processes under two unprivileged uids, and it also runs acceptance row T23 of the instance network, `packages/network/network-authority/tests/t23-three-machines.spec.ts`, under three further accounts. The two socket suites need a directory an account can own, so they run on Linux and macOS only; the pure registry suite runs on every lane, and the Linux coverage lane holds the other files to the full bar.

## Model Experience

None, as this package registers no tools, prompts, or Session events.

#### KV Cache effect

None; the package assembles no model input.

## Known Limitations and Deferred Work

- **Consumer-visible gap** — the execution domain confines files only; an outbound path needs a network namespace the launcher does not provide.
- **Consumer-visible gap** — only Linux with an enforcing Landlock launcher can hold a governed account; other platforms refuse to manage one and leave free instances untouched.
- **Maintainer constraint** — the service trusts whatever process wrote a registration for the account it runs under; install the registration and the socket root as the machine administrator.
