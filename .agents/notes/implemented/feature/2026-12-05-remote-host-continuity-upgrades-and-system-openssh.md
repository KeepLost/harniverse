# Agent Note: Remote-host sessions survive a lost connection, upgrade in place, and may run over the system OpenSSH client

Status: implemented

English | [中文](2026-12-05-remote-host-continuity-upgrades-and-system-openssh.zh.md)

## Problem

The remote-host coordinator treated its SSH connection as the session. A dropped connection ended the session with no retry, and the remote runtime — ownerless after its exit window — then terminated itself, taking the turns it was running. A deployed runtime stayed on the release it had started with, so upgrading meant deploying into a new home by hand, and superseded releases accumulated. The coordinator's grant lived on the remote host until someone removed it by hand. Only the built-in ssh2 client carried a connection: no jump host, no identity that needs the operator's own OpenSSH setup, and no host whose `sshd` prohibits TCP forwarding unless its release already offered a bridge. Remote-server artifacts had to be built on the operator's own machine, because no continuous integration produced them. [Orca](https://github.com/stablyai/orca), the reference the owner named, keeps sessions through reconnect ladders, deploys its server at connect time, runs a second transport over the system `ssh`, and ships server packages from its release.

## Decision

**The session outlives the transport.** [`dsh-remote-hosts`](../../../../packages/ssh/remote-hosts/README.md#continuity-releases-and-artifacts) gains the `reconnecting` state: a session that loses an established connection retries on `reconnectDelaysMs` (1s to 60s, ten attempts) with its stored login, a request made meanwhile waits for up to one `requestTimeoutMs`, and only a failure to re-establish the transport retries — a deployment, login, or host-key problem ends the attempts with its own diagnosis. One loop runs per host; a second loss during its wait joins it. The session keeps its own controller, so the heartbeat, reverse mappings, and grant are re-established by the same `establish` that a first connection runs.

**An ownerless runtime serves while it is busy.** [`dsh-remote-runtime`](../../../../packages/ssh/remote-runtime/README.md#ownerless-exit) reports `busy` — an agent running a turn, pending input, or a terminal with owner activity — and emits `remote-runtime/ownerless` only once it is idle, or regardless of activity after `ownerlessMaxMs` (24h). `shutdown()` and `revokeGrant(name)` join its Remote contract; the remote-server app answers `remote-runtime/shutdown` with its graceful stop and passes the digest of the release it runs from as `Config.release`.

**A runtime trades releases instead of waiting for a redeploy.** At attach the coordinator compares the reported release with the local artifact: an idle runtime on another release is stopped through `shutdown` — or, when it predates that request, signalled from its verified Node — cleaned of superseded releases, and started on the local one before the session attaches; a busy one stays and the view reports `updateAvailable`. `upgrade(id)` performs the same trade on request and refuses a busy runtime with `REMOTE_BUSY`, keeping the session.

**The grant can be revoked.** `revoke(id)` sends `revokeGrant` on the session that grant authenticated and then disconnects; a host that was never deployed has nothing to forget. The grant is the only credential the coordinator leaves on the remote host, so revocation is the whole of access removal.

**A refused forwarding channel gets a stdio bridge.** `forward(remoteHost, remotePort, signal, { bridge })` carries a caller-authored command; the transport falls back to it when the server administratively prohibits `direct-tcpip`. The coordinator supplies a `net.connect` script on the deployed release's Node, so no remote tool beyond that Node is needed.

**The system OpenSSH client is a second transport behind the same contract.** `transport: 'openssh'` on a host record selects [`OpenSshTransport`](../../../../packages/ssh/remote-hosts-ssh/README.md#transports): one multiplexing master process authenticates and every operation is a client process the master serves. The master reads no client configuration (`-F none`), offers public keys only, learns the host key, and the provider compares that key with the approved fingerprint before any operation runs under it — the same pin the ssh2 transport checks, observed a moment later. A key is materialized in a private directory of the connection and a protected copy is decrypted once through a pipe; an agent is its explicit socket. `proxyJump` reaches a target through the operator's own `~/.ssh/config` for the jump hop only, so aliases, identities, and trusted keys there are honored without exposing the target hop to that configuration.

**Artifacts come from continuous integration and install locally.** The `Remote Server Artifacts` workflow builds the remote server natively for `linux-x64`, `darwin-arm64`, `darwin-x64`, and `win32-x64` and uploads one archive per target, installing it through the coordinator's own `installArtifact` as proof. `installArtifact({ path })` bounds an archive by its listing before extraction, verifies the extracted tree against its manifest, refuses files the manifest does not account for, and replaces the target atomically.

**The management surface shows all of it.** [`ui-remote-hosts`](../../../../packages/client/ui-remote-hosts/README.md) renders the reconnecting state, offers Upgrade and Revoke access on a host row, installs artifacts through a drawer, adopts a host from the operator's OpenSSH configuration, and chooses the SSH client and its jump host.

## Alternatives considered

- **Reconnecting inside the transport.** The transport is replaceable and owns neither the reverse mappings, nor the heartbeat, nor the grant bootstrap; a transport-level retry would return a connection the coordinator still has to re-establish everything else on. The coordinator loops over the whole `establish`.
- **Letting the ownerless window end a busy runtime, as before.** That is the defect: the turns die with it. The bound is now the owner's absence, `ownerlessMaxMs`, not its first silence.
- **A new transport method per feature on `RemoteHostSshConnection`.** The system client needed none: it implements the existing contract, so a replacement provider keeps the same shape and the coordinator stays unaware of which client carries a session.
- **`-J` for the jump host.** OpenSSH passes `-F none` down to the jump hop, so an alias from the operator's configuration would not resolve there. An explicit `ProxyCommand` reads that configuration for the jump hop only.
- **`ssh-keyscan` to pin the host key.** It cannot traverse a jump host. Learning the key through the master and comparing it before use covers every route.
- **Multiplexing clients for the bridge.** A multiplexing client never reports a refused exec channel (observed on OpenSSH 9.6: it waits until the master leaves). The bridge uses ordinary logins, one handshake per accepted socket.
- **Per-operation processes without a master, as Windows would need.** They offer no signal for a lost connection, which the reconnect decision depends on; a local Windows host reports `TRANSPORT_UNAVAILABLE` instead of a session that never reconnects.
- **Publishing the artifacts as release assets.** The repository publishes to npm only and creates no GitHub releases. Workflow artifacts with a ninety-day retention on release tags need no new publication path.

## Consequences

A network change no longer ends a remote session or the work running on it, and a reconnect resends a complete synchronization. Upgrading refuses a busy runtime and keeps the session attached; the remote mappings and heartbeat survive the restart. Revoking a host disconnects it, since the grant authenticated that very session. The system client needs OpenSSH multiplexing, so it serves Linux and macOS local hosts, takes no password login, and leaves a command waiting until the operation deadline on a server that rejects exec requests. Artifacts for `linux-arm64` and `win32-arm64` still build only on their own hosts. `dsh-remote-runtime` now depends on `dsh-authentication-local` and `dsh-terminal` to report busy state and revoke grants.

## Required verification

Per-file 100% coverage for `remote-runtime`, `remote-hosts`, `remote-hosts-ssh`, and `ui-remote-hosts`. The system client's suites run the real `ssh`, `sftp`, and `ssh-agent` binaries against the protocol fixture; a run against a real `sshd` established verify, exec, SFTP permissions, forward, reverse, the bridge on an `AllowTcpForwarding no` server, a jump hop through an alias, and an encrypted key. The coordinator suite drives reconnect, release trade, revocation, and artifact installation through the real composition. The `Remote Server Artifacts` workflow proves each target builds and installs.
