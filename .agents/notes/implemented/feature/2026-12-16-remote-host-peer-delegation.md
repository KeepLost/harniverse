# Agent Note: Delegation to SSH remote hosts

Status: implemented

English | [中文](2026-12-16-remote-host-peer-delegation.zh.md)

## Problem

The Remote hosts view let a person connect an SSH host, which deploys a Harniverse runtime there, and the `peer` tool let a model delegate to an instance it had paired by invitation. Nothing joined the two: a configured remote host became a delegation target only after its owner ran `dsh peer invite` on it, and the model had no way to bring a host up. Four gaps blocked an automatic path: no tool could connect a host; pairing required an invitation token while the coordinator's own Grant lacks `harniverse.peer`; the `ssh` peer transport opens its own connection, takes key-file or agent logins only, and pins the runtime's random loopback port in `peer-targets.json`; and a fresh runtime holds no `instance.json`, which `peer/hello` only read.

## Decision

- **The coordinator is the trust anchor and the transport.** `dsh-remote-hosts` gains three trusted same-process methods: `origin(id)` returns the loopback origin of the live forward, `grant(id, input)` generalizes the coordinator's own Grant script to any API-client Grant, and `companions(id, names)` keeps Grants an earlier process bootstrapped revocable. `revoke` forgets companions beside the coordinator's own Grant. None of the three is a Remote method. The pairing service resolves the coordinator per call instead of injecting it, because a static injection would hold the service — and every tool needing it — back until the coordinator's asynchronous dependencies activate, leaving a session created at boot without the tool. A composition without presets — the acp-agent example that pins the assembled request header — asks the service to register the tool through `registerTool` and makes its ACP server wait for the service: with the tool in a second row, the server accepted a session between the two rows' imports and the first request went out without the tool. Registering at host scope stayed opt-in because the model-facing catalog belongs to an agent's preset, never to the process.
- **Pairing runs through the ordinary channel.** `dsh-remote-peers` (`ctx.remotePeers`) connects a configured host on demand, bootstraps this home's peer Grant — `peer-<instanceId>` with `harniverse.peer` — and runs the existing challenge/hello exchange through the coordinator's forward. `pairWithGrant` in `dsh-peer-client` persists a `remote-host` target, a transport kind whose calls dial the connected coordinator session. The hello declares `pairedVia: 'coordinator'`, which the accepting instance records on a first pairing; `peer/hello` mints the home identity when `instance.json` is absent and still rejects a malformed one.
- **One model-facing entry, one management tool, one package.** The `peer` tool resolves a recorded or a named remote host through the service, so `peer({ target: "<host name>", prompt })` connects, pairs, and delegates in one call. `remote_host` with `list`, `connect`, `disconnect`, and `add` is the `./tool` function plugin of the same package, which agent presets mount like every other model-facing row; the service composes in the web app only, so a headless composition mounts neither the service nor the tool.
- **Adoption is gated.** `add` adopts an OpenSSH client alias only under the service's `allowAdopt` (default false), and only from an identity file, because the coordinator's connectivity test takes an explicit key.

## Alternatives considered

- **Let the coordinator's own Grant carry `harniverse.peer` and call `peer/*` through the owner proxy** — rejected: it conflates the owner principal with the peer principal, still needs the peer identity key for request proofs, and leaves placeholder Grant fields on the target record.
- **Reuse the existing `ssh` transport** — rejected: it excludes password logins, opens a second SSH connection per call, and records a loopback port that every runtime restart changes.
- **Drive the remote session API through the owner proxy, as `session_create` and `session_message` do locally** — rejected as the primary path: it re-implements settlement, continuation, and artifact transfer that `peer` already owns.
- **Bind the admission declaration into the signed hello message** — rejected: the proof format is shared with every paired peer. The declaration is initiator-asserted and recorded only on a first pairing; the remote audit log already distinguishes Grants the coordinator script created from invitation-redeemed ones.

## Consequences

- Connecting a host deploys software and copies this instance's model settings and credentials to the remote machine, exactly as the Remote hosts view does; the model can now trigger that for a host the owner configured.
- Delegated sessions keep `origin: 'peer'` and their working directory under `<remote home>/peer-work/<instance id>/`. A headless composition and `dsh peer run` cannot dial a `remote-host` target, which reports `TRANSPORT_FAILED`.
- Each resolution runs one hello. A Grant bootstrap runs once per coordinator session, and again after a failure, a reconnect, or a runtime whose home was reset.
- A host disconnected while a turn is watched fails the outbox entry: the ledger never connects a host.

## Testing

- Every changed behavior went RED→GREEN in its owning package: the protocol and client under `packages/peer/peer-protocol` and `peer-client`, the accepting side under `peer-host`, the coordinator under `packages/ssh/remote-hosts` and `remote-runtime`, and the `peer` tool under `tool-peer`. Changed source files hold per-file coverage at 100%.
- `packages/peer/remote-peers/tests/composition.spec.ts` boots the service and both tools through the real Loader over the remote-hosts fixture and asserts durable state on both homes: the coordinator and peer Grants, `peers.json` with `pairedVia: 'coordinator'`, `peer-sessions.json` with the peer working directory, and the local `remote-host` target.
- The `remote-host-tools` keyless scenario of the acp-agent example pins the assembled request header carrying `remote_host`; the refreshed `text-turn` pin carries the new `peer` guidance.
