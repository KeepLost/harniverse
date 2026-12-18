# @deepseek-ai/dsh-remote-runtime

English | [中文](README.zh.md)

`RemoteRuntime` is the default-exported `TypertRemoteService` at `ctx.remoteRuntime`. It requires `agents`, `authentication`, `credentials`, `settings`, and `webServer`. The credentials service must be the actual [`EncryptedCredentialProvider`](../../credentials/credentials-encrypted/README.md) instance; structural substitutes are rejected. Startup also rejects authentication bypass and listeners other than `127.0.0.1`.

## Control contract

The generated Remote namespace is `remoteRuntime`. `./typert` supplies Host metadata and `./remote` supplies the generated client contribution.

| Method | Wire arguments | Capability | Result |
| --- | --- | --- | --- |
| `status()` | `{}` | `harniverse.observe` | `{ locked, bootId, platform, arch, busy, release? }` |
| `unlock(key)` | `{ key }` | `harniverse.administer` | void |
| `replaceCredentials(snapshot)` | `{ snapshot }` | `harniverse.administer` | void |
| `syncSettings(snapshot)` | `{ snapshot }` | `harniverse.administer` | void |
| `shutdown()` | `{}` | `harniverse.administer` | void |
| `revokeGrant(name)` | `{ name }` | `harniverse.administer` | boolean |

`key` is the encrypted provider's canonical unpadded base64url encoding of 32 random bytes. The credential snapshot is `Record<string, string>`: replacement deletes omitted references, including every reference for `{}`. Settings use the existing Session `JsonValue` type rather than `unknown`, so Typert emits strict recursive JSON schemas. Unlock first, then replace credentials and synchronize settings; begin agent work after both synchronization calls succeed. The remote store is the connecting coordinator's mirror, not an exclusive lease: repeating the active key is a no-op, and a different key takes the session over — the previous mirror is discarded and the caller's complete snapshot rebuilds it — so a crashed coordinator's successor always gets in.

`status().busy` is true while any live agent runs a turn, holds pending input, or owns a terminal with owner activity; `release` echoes `Config.release`, the digest of the running release that the composing app declares. `revokeGrant(name)` forgets one coordinator grant `remote-host-<uuid>` or one peer Grant `peer-<uuid>` the coordinator bootstrapped, through the authentication registry, and reports whether it existed; any other name rejects. The request travels on a session that grant itself authenticated, so the caller ends that session with it. `shutdown()` emits `remote-runtime/shutdown` once its response is on its way; the composing app owns what stopping means.

## Ownerless exit

Every authenticated Remote call refreshes an owner-liveness lease. When no owner RPC arrives within `Config.ownerlessExitMs` (default `45_000`), the runtime is ownerless. An ownerless runtime keeps serving while `status().busy` is true, so agents finish the turns an absent owner started; it emits `remote-runtime/ownerless` once per starvation episode as soon as no agent is running or holding pending input, and regardless of activity once `Config.ownerlessMaxMs` (default `86_400_000`, never shorter than the exit window) has passed since the last owner contact. A later owner contact re-arms the next episode. The remote-server app subscribes and terminates itself through the executable's graceful stop, so a dead local instance never leaves an orphan holding the exclusive home lease and rejecting successors with `REMOTE_RPC_REJECTED`; a reconnecting coordinator instead finds the same boot still running. The coordinating host session keeps the lease fresh with periodic `status` keepalives (`remoteHosts.heartbeatIntervalMs`, default `10_000`).

`assertUnlocked(): void` is a concrete same-process admission check for consumers. It throws while locked or disposed and does not wait for reconnect. The plugin installs it through `ctx.agents.registerAdmission()`; disposing the plugin removes that policy. New creation, restoration, and fork operations are subject to the driver's admission check. Disconnecting a browser or SSH transport does not lock credentials or dispose agents. The encrypted provider owns key erasure on its own disposal, and a new process starts locked even when encrypted storage exists.

## Managed service

The runtime is a managed service when the host admission binding `networkHost` reports `launch: 'managed'`: this process is the governed instance of its OS account and runs as an autonomous service that never depends on an SSH owner being connected. It arms no ownerless watchdog and never emits `remote-runtime/ownerless`. Endpoint publication, settings synchronization, grant revocation, shutdown, and credential replacement behave as in the attached runtime; a `free` or `exception` launch, and an installation without host admission, keep the attached contract of the previous section.

At startup the runtime reads the file named by `DSH_REMOTE_LOCAL_KEY_FILE`, trims the whitespace around the key, and opens the credential store with it through the encrypted provider's own `unlock`. The file holds the same canonical unpadded base64url of 32 random bytes that `unlock(key)` accepts, and only its first 4 KiB are read, so a larger or endless file leaves the service locked instead of exhausting memory. The service account must be able to read the file, inside the execution domain of a confined start. A store that does not exist yet opens empty for any well-formed key; a present one opens only for the key that encrypted it.

When the variable is unset, the file cannot be read, or the key does not open the store, the service keeps running locked under the stable code `LOCAL_CREDENTIALS_LOCKED`. One warning at startup names the code and the reason, and `assertUnlocked()` rejects admission with an error that names both until the coordinator's next successful `unlock(key)` call clears the state. The lock gates agent admission and the `replaceCredentials` and `syncSettings` Remotes alone: `status`, `unlock`, `revokeGrant`, `shutdown`, and the endpoint stay available, and no other plugin consults this runtime's lock, so governance traffic never depends on credentials.

## Settings synchronization

The snapshot contains complete, unredacted local **user sections**, keyed by namespace. The supported names are `llm-deepseek`, `llm-pi-ai`, `agent-default-model`, `model-profiles`, `model-routes`, `web`, `web-deepseek-api`, `web-search-exa`, `web-search-perplexity`, `web-search-tavily`, `web-search-brave`, `web-search-kagi`, `web-search-cloudflare`, and `web-firecrawl`.

Each present namespace must be registered remotely and contain an object. Unknown, unrelated, and unregistered namespaces reject before writes. Each supported registered namespace is replaced through `ctx.settings.replace()`, preserving its owner's schema and semantic validation. Omitted namespaces receive `{}`; omitted fields re-inherit composition values and schema defaults. Unrelated settings are untouched. Supply resolved local values explicitly when local composition defaults must override remote defaults.

Concurrent snapshots are detached at call time and serialized. Namespace commits remain independent: validation or persistence failure can follow earlier committed sections. Retry the same complete snapshot to converge; there is no cross-namespace transaction in the settings provider. Do not build a snapshot from redacted UI descriptors.

## Endpoint discovery

`Config.dshHome` overrides the discovery home; otherwise the plugin uses the standard `DSH_HOME` resolution. The server app gives credentials and discovery the same home and holds the shared boot library's exclusive home lease.

Startup atomically publishes `server/endpoint.json` with `{ version: 1, host: "127.0.0.1", port, protocol, pid, bootId }`. The port is the bound OS-assigned port; protocol is `http:` or `https:`. The file contains no key, credential, token, or signing material. POSIX permissions are `0700` on `server/` and `0600` on the file. Windows applies a protected current-user-only inheritable DACL with the system PowerShell before writing. Symlinked server directories are rejected. Disposal removes the descriptor only when its boot identity and PID still match this runtime.

## Model Experience

None, as this Host plugin adds no prompt, tool, message, or model request; synchronized model and search settings take effect through their existing owning plugins.

#### KV Cache effect

None directly; the plugin does not assemble model input.

## Known Limitations and Deferred Work

- Forward-dependent work waiting for reconnect belongs to the coordinator's gateway extension; `assertUnlocked()` provides immediate admission rejection only.
- Discovery assumes the composing app holds exclusive home ownership. Crashes can leave a descriptor; the SSH consumer must verify process identity and boot identity before using it.
- Windows DACL and native macOS/Windows deployment checks require their respective hosts.
