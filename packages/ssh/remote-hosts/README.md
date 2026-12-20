# @deepseek-ai/dsh-remote-hosts

English | [中文](README.zh.md)

Reference for the local authoritative remote-host coordinator. `RemoteHosts` is the named and default `TypertRemoteService` at `ctx.remoteHosts`. `RemoteHostsProvider` is the Service Definition; this class is the Provider; Typert management clients and trusted local proxy plugins are Consumers. Required injections are `remoteHostSsh`, `credentials`, and `settings`. The SSH and credential implementations remain replaceable plugins.

## Configuration and ownership

`artifactsRoot` is a required absolute local directory containing native artifact directories named `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `win32-x64`, or `win32-arm64`. Each selected directory must contain the [remote-server artifact](../../../apps/remote-server/README.md#artifact-and-build-commands), including its manifest and digest. Only platforms actually built need directories. `dshHome` overrides the local registry home; otherwise standard `DSH_HOME` resolution applies. `startupTimeoutMs` defaults to 60000 and `requestTimeoutMs` to 30000; both are positive integers at most 2147483647. `heartbeatIntervalMs` (default 10000) sets the connected session's `status` keepalive period against the remote runtime's ownerless exit window. `reconnectDelaysMs` (default 1s to 60s over ten attempts) schedules the retries after an established session loses its connection; the attempts end when the schedule is spent.

The local `remote-hosts.json` is `{ version: 1, hosts: HostRecord[] }`, with UUID-branded `RemoteHostId` values. It contains host configuration and credential references only. Runtime connection state is not persisted. The composing app owns exclusive local Harness-home access; registry writes serialize and atomically rename private temporary files. Host operations serialize per ID, not across unrelated hosts. Reload the plugin after external registry edits.

The remote `dshHome` is independent of the local one. It must be absolute in the selected remote platform's syntax. When omitted, the coordinator uses SSH SFTP `realpath('.')` plus `.dsh`; Windows `/C:/...` SFTP paths are normalized to `C:/...`. The remote app owns its home lease and refuses duplicate processes.

## Management API

The Remote namespace is `remoteHosts`. `list()`, `keyFilePicker()`, and `listSshConfigHosts(config?)` require `harniverse.observe`; `upsert(input)`, `removeHost(id)`, `verify(input)`, `pickKeyFile()`, `listKeyFiles(input)`, `connect(input)`, `disconnect(id)`, `upgrade(id)`, `revoke(id)`, `installArtifact(input)`, and `pickArtifactFile()` require `harniverse.administer`. Ordinary authorized local owners can manage hosts through these methods. Browser management must always target the original local host, even while viewing a remote workspace.

`removeHost` is the exported Remote name of the local `ctx.remoteHosts.remove(id)` method. The Client Gateway's namespace Service owns `remove` for unmounting, so a Remote method with that name cannot be mounted.

`upsert` replaces the complete configuration. Omit `id` to create; retain the returned ID to edit. Defaults are `port: 22`, `reverseMappings: []`, and `storeCredentials: false`. Editing a connected host requires disconnect. Required fields are `name`, `host`, `username`, `fingerprint`, `platform` (`linux`, `darwin`, `win32`), `architecture` (`x64`, `arm64`), and `authentication`. Two optional fields select the SSH client: `transport` (`ssh2`, the default, or `openssh`, the system OpenSSH client, which needs a key or agent login) and `proxyJump` (`[user@]host[:port]`, reached by the system client only). Unknown fields reject.

The authentication forms are `{ kind: "password", passwordRef? }`, `{ kind: "key", privateKeyRef?, keyPath?, passphraseRef? }`, and `{ kind: "agent", socket }`. Agent sockets or Windows named pipes are explicit. Reference names follow the credentials service's POSIX identifier format. A private key is either referenced content (`privateKeyRef`) or a host-local file path kept on the record (`keyPath`) — the path stays a plain string because it names a file on the machine the Host runs on, and the Host itself reads that file at use time; submitted secrets carry exactly one of `privateKey` or `privateKeyPath`.

`verify({ host, port?, username, secrets })` runs the connectivity test that must pass before a host is saved. It authenticates with the submitted credentials, accepts this attempt's host key, and runs one fixed probe, returning `{ fingerprint, platform, architecture }`.

`keyFilePicker()` reports which interaction the composition serves — `{ kind: 'native' }` when the host can open its own chooser, `{ kind: 'browse' }` otherwise — so clients render the matching affordance instead of guessing. It is the routing probe; `pickKeyFile()` is the `native` half. `pickKeyFile()` serves the login form's key-file affordance: it opens the host's native single-file chooser seeded at the operator's `~/.ssh` through `ctx.get('directoryPicker')` (the only optional injection — a composition without a `native` capability fails fast with `KEY_PICKER_UNAVAILABLE`, e.g. when the probe raced an unload) and returns `{ path }` — the picked file's host-local path, exactly what `AuthSecrets.privateKeyPath` stores; the field is absent when the operator cancels. The `browse` half is the in-app listing served by `listKeyFiles(input)`: one host directory level at a time — directories first, then files, each name-sorted — starting at the operator's `~/.ssh` (its home directory when `~/.ssh` is absent), bounded at 1000 entries with `truncated` set when the bound bites. Directories enter the next level; files pick directly, so the operator lands on a concrete key file, never a directory. A relative path rejects as `INVALID_INPUT`; an unreadable level reports `KEY_DIRECTORY_UNREADABLE`. Key credentials are host-local paths, never uploads: the Host reads the file itself whenever it uses the credential — at `verify` and `connect` time — capping at 64 KiB (`KEY_FILE_TOO_LARGE`); a vanished or unreadable file reports `KEY_FILE_READ_FAILED`; foreign chooser failures are contained as `KEY_PICKER_FAILED`. Every failure crosses the wire as the carrier's registered `remote-host-failed` code with the package code above in `details.reason` — the carrier vocabulary is closed, so a client matches on the reason, never on `code`.

The reported `fingerprint` is that connection's own observed host key, and the reported `platform` and `architecture` are what the target answered. They are the values `upsert` then stores: the recorded pin comes from a connection whose login already succeeded, and the detected target skips asking the operator to declare what the host already knows. Detection accepts POSIX `uname` answers first and retries through PowerShell for a Windows default shell; an answer naming no deployable platform or architecture fails the test. Preserved credentials are re-verified by a fresh test, so a pin change surfaces as a failed test with no stored acceptance to fall back on.

### Concrete UI submission

After a successful connectivity test, the UI submits this complete JSON argument, using the fingerprint and detected target that test reported. The example password is synthetic documentation data:

```json
{
  "input": {
    "name": "Build workstation",
    "host": "build.example.org",
    "port": 22,
    "username": "runner",
    "fingerprint": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    "platform": "linux",
    "architecture": "x64",
    "dshHome": "/home/runner/.dsh-remote",
    "authentication": { "kind": "password" },
    "secrets": { "kind": "password", "password": "documentation-only-password" },
    "storeCredentials": true,
    "reverseMappings": [
      { "localHost": "127.0.0.1", "localPort": 11434, "remoteOriginalOrigin": "http://127.0.0.1:11434" }
    ]
  }
}
```

Send `POST /api/remoteHosts/upsert` using the existing Connection envelope: set `type` to `client-request`, `rpcId` to a unique request ID, `method` to `remoteHosts/upsert`, and `payload.args` to the argument object above. The response is a `server-response` with the matching `rpcId` and `result: { ok: true, value: RemoteHostView }`, or the standard error result. Generated `./remote` clients own this envelope. For key input, use `authentication: { kind: "key" }` and `secrets: { kind: "key", privateKeyPath, passphrase? }` (a host-local path — the Host reads the file at use time) or `secrets: { kind: "key", privateKey, passphrase? }` (inline content, e.g. pasted text); only `storeCredentials: true` persists the login, and the stored record then keeps `keyPath` or `privateKeyRef` respectively. Password, private key, and passphrase values never appear in returned host views, and a saved path never leaves the Host.

For a host whose returned ID is `84fbdabb-7814-4d13-a19a-5afeb7b1eb50`, this is a complete saved-login request to `POST /api/remoteHosts/connect`:

```json
{"type":"client-request","rpcId":"host-connect-1","method":"remoteHosts/connect","payload":{"args":{"input":{"id":"84fbdabb-7814-4d13-a19a-5afeb7b1eb50"}}}}
```

For an unsaved login, first upsert without `secrets`, then call `connect({ id, secrets: { kind: "password", password }, storeCredentials: false })`. `connect({ id })` resolves saved references. `connect` with `storeCredentials: true` saves supplied secrets before dialing. Repeated concurrent connects coalesce; the first admitted input wins. Calling connect while connected repeats settings/credential synchronization. Upsert rejects secrets without explicit storage consent instead of silently retaining or discarding them.

`list()` returns records plus `state` (`offline`, `connecting`, `deploying`, `connected`, `error`), an optional fixed, sanitized `error`, and — only while `state` is `deploying` — an optional bounded `progress` (`{ phase, current, total }`) naming the current deployment step; `uploading` carries per-file counts and every other phase reports `1` of `1`, and the values never contain command output or secret data. Poll it for progress. It exposes neither local tunnel ports nor access tokens. No untyped event is emitted. `reconnecting` follows a lost established connection, `updateAvailable: true` marks a connected runtime on another release than the local artifact, and the `restarting` and `cleaning` phases belong to a release trade.

### Continuity, releases, and artifacts

A session that loses its established connection enters `reconnecting` and retries on `reconnectDelaysMs` with the stored login; a request made meanwhile waits for up to one `requestTimeoutMs`. A deployment, login, or host-key problem ends the retries with its own diagnosis, and `disconnect` stops them. A failure during establishment reports its cause — `CONNECT_FAILED`, or `TRANSPORT_UNAVAILABLE` when the system client is missing — without retrying.

At attach, the runtime's reported release is compared with the local artifact. An idle runtime on another release is stopped, cleaned, and redeployed before the session attaches; a busy one stays and the view reports `updateAvailable: true`. `upgrade(id)` restarts an idle connected runtime into the locally installed release: a busy one refuses as `REMOTE_BUSY` and keeps the session, and the reverse mappings and the heartbeat survive the restart. A runtime is stopped through its own `shutdown` request; one that predates that request ends through a signal from its verified Node. `revoke(id)` makes the runtime forget this coordinator's grant and disconnects; a host that was never deployed has nothing to forget.

`installArtifact({ path })` verifies one host-local artifact — a `<platform>-<arch>` directory, or a `.tar`, `.tgz`, or `.tar.gz` archive holding exactly one — and atomically replaces that target under `artifactsRoot`. The archive is listed and bounded before extraction (`INVALID_ARTIFACT_SOURCE`), and the extracted tree must match its own manifest (`INVALID_ARTIFACT`). `pickArtifactFile()` is the native chooser half, seeded at the operator's downloads directory. The `Remote Server Artifacts` workflow builds these archives for every release tag; the local build is `pnpm run build:remote-server --output <dir>/<platform>-<arch>`.

`listSshConfigHosts(config?)` lists the concrete `Host` aliases of an OpenSSH client configuration — the operator's `~/.ssh/config` by default — with the address, port, user, identity files, and jump host the client itself resolves them to, so a management UI can adopt them into a host record. The coordinator never reads that file for its own connections; only the system client's jump hop does.

## Deployment, authentication, synchronization

The coordinator checks the manifest digest, platform, architecture, paths, every local file hash, and portable in-tree links before transfer. Links are materialized as checked regular-file trees, avoiding Windows symlink privileges. Uploads enter a private unique staging directory, then become `server/releases/<manifest-digest>` only after verification. Existing releases are reverified, including rejection of extra files. Partial staging directories are not executed or reused. A selected artifact directory that does not exist fails the connect that needs it as `ARTIFACT_NOT_FOUND`; one that exists but fails inspection fails as `INVALID_ARTIFACT`. The host logs the swallowed cause's error name and code — never its message — so operator-facing failure copy stays on the closed reason. Deployment publishes its step as it advances through the view's `progress` field: `checking-artifact`, `uploading` (per-file counts), `verifying`, `authorizing` (the bootstrap grant), `starting`, `forwarding` (the loopback tunnel), and `synchronizing` (settings and credentials). A server that administratively prohibits TCP forwarding gets the same tunnel over exec channels: each proxied socket runs a stdio bridge on the deployed release's Node.

Before running copied Node, Linux uses `sha256sum`, macOS uses `shasum -a 256`, and Windows uses PowerShell `Get-FileHash`. The verified copied Node then verifies the entire transferred tree and restores executable bits. A failed native hash command fails closed. No source checkout, global Node, package manager, or remote dependency installation is used. Native hashing tools and trusted private path ancestors are prerequisites; a same-user adversary who can replace files during execution is outside this trust boundary.

POSIX startup uses quoted `nohup env` with redirected stdin/stdout/stderr. Windows uses encoded PowerShell: `Win32_Process.Create` with a detached bootstrap outside the SSH process job, then `Start-Process` with explicit working directory, arguments, environment, and log paths. The WMI return code is checked. Windows policy must permit that operation. Neither disconnect nor plugin unload kills the remote process.

Each local host ID owns random AES-256 material and a P-256 signing private key stored only through local `ctx.credentials` references. The copied Node bootstraps an API-client owner grant through the existing authentication registry API using stdin JSON. Reuse requires the deterministic grant name, matching public key, active state, and all required capabilities. Conflicts fail; grants are never silently replaced. Private signing material is never transmitted. The AES key crosses only authenticated runtime RPC for unlock.

Discovery validates `server/endpoint.json`. A live PID must answer authenticated runtime status with the same boot ID, platform, and architecture. A live but mismatched or unauthenticated endpoint fails without starting another process. Absent/dead discovery starts the detached app and polls within the startup deadline. The shipped app's HTTP loopback endpoint is supported; custom HTTPS discovery fails until certificate-trust integration exists.

The SDK `GrantAccess` signs challenges as SHA-256 IEEE-P1363 and coalesces access-token renewal. Runtime calls use the real Connection/Typert JSON envelope. After unlock, the coordinator sends a complete credential replacement and complete materialized local model/search sections. Each synchronized section is the host-only `settings.materialize(ns)` snapshot — owner hooks resolve host-environment facts such as ambient credential references into it — falling back to the resolved value for a namespace that registers no hook; the process environment is never copied. Resolved sections deliberately carry local composition defaults; configured model/search origins matching a reverse mapping are rewritten to that mapping's allocated remote loopback port before synchronization. Omitted namespaces reset remotely through the runtime API. Only fields marked `role('credential-ref')` in supported registered settings schemas are resolved, through the credential service. Objects, dictionaries, arrays, and intersections recurse; ambiguous reference-bearing unions/transforms reject. Unrelated local secrets and coordinator-owned references are excluded, and provider-native credential systems beyond a referenceable key (OAuth flows, AWS-style signing chains) do not materialize — their routes synchronize with no usable credential. Settings sync is per-namespace, not transactional; retry connect to converge after failure.

## Same-process proxy and reverse mapping Consumers

Search schemas also permit literal `apiKey` secrets beside `apiKeyEnv`. Synchronization removes those literal fields from remote settings and puts their effective values under the corresponding encrypted credential references. Conflicting literal values sharing a reference and unsupported secret layouts fail closed, so the coordinator does not persist submitted search keys in remote plaintext settings.

`request(id, path, init?)` is deliberately not a Remote method. It accepts a connected host and a same-origin `/api/` path, injects a current remote token, strips local browser authorization/cookies/origin, and refuses redirects and `remoteHosts` management paths. It returns the `Response`, including a stream body. `openWebSocket(id, path, signal?)` applies the same path fence and Access Token to a remote event socket; `authentication(id)` exposes only the last non-secret remote response identity for expected-principal translation. The local proxy must authorize every caller and operation before using these owner-authority transports. It must preserve the original local management route.

Trusted same-process Consumers reach one connected host directly. `origin(id)` returns the loopback origin of its live forward, `http://127.0.0.1:<forwardPort>`, after awaiting an in-flight reconnect for one request timeout; a host that is not connected then reports `NOT_CONNECTED`. `grant(id, { name, publicKey, capabilities })` ensures one API-client Grant exists in the connected runtime's authentication registry through the same verified-Node script as the coordinator's own Grant: an existing Grant of that name must carry the same public key and every requested capability, and any other shape is a conflict. The host remembers every Grant it bootstraps, and `companions(id, names)` names Grants an earlier process created, so `revoke(id)` forgets them beside the coordinator Grant. None of the three is a Remote method.

Every reverse mapping explicitly names `localHost`, `localPort`, and an exact HTTP(S) `remoteOriginalOrigin` without path, credentials, query, or fragment. No implicit localhost forwarding exists. `reverseMappings(id)` returns those same records plus each allocated remote loopback `remotePort`, only to trusted same-process Consumers. During synchronization, matching origin strings in the selected model/search namespaces become `http(s)://127.0.0.1:<remotePort>` while retaining their path. Provider traffic therefore uses only the explicitly configured reverse mapping.

`disconnect` closes SSH and all forwards. Remote agents, encrypted state, and unlocked credentials persist until remote process shutdown. `removeHost` additionally forgets the local record; it does not revoke remote grants or erase remote files. Coordinator-generated credential references are retained for deliberate recovery/cleanup, including replaced login references. Never delete the AES/signing references while a remote home still needs them.

## Birthing a child under a remote account

`createChild(id, input)` is the explicit birth path, and only it creates a network edge: an upgrade, a `connect`, and a Grant bootstrap never do. It is not a Remote method and no browser route reaches it; it lives on the `RemoteHosts` class alone, not on `RemoteHostsProvider`. This home must be governed by a network, as its root or as a node under it, reached through the `networkAuthority` service on `ctx.get('networkAuthority')`, and the connected host's SSH login must be the account the child will run under, because that account's host admission socket sits in an owner-only directory that only its own processes reach. `input` carries the child (`childId`, `childKey`), its `hostAccountId` and `canonicalHome`, the birth terms (`parentDeath`, `basis`, `approvals`, `freeExceptions`), and the `initiation` captured at the caller's trusted entry; absent, it is a local caller outside any agent run. The service supplies everything else from the authority and from this home — the network, the root, and the root's pinned key as the authority reports them; this home as the parent under its own identity and key; the revision it holds; and a fresh `opId`, `edgeId`, and `admissionId` — and signs the command with the home's own `peers/identity.pem` under the coordinator's `dshHome`, which it reads with the shared peer-protocol key reader and never mints.

It refuses before anything reaches the host. `INVALID_INPUT` answers a malformed request or host identity: ids must be lowercase UUIDs, keys base64url SPKI EC public keys, signatures base64url, a request carries at most 16 approvals and 64 free exceptions, and a `session` initiation carries its log position while a `caller` one carries none; `HOST_NOT_FOUND` names an unknown host; `NOT_ROOT` means no authority is composed, no network is registered here, or the network serves reads only; `NOT_CONNECTED` means the host is not connected; `IDENTITY_UNAVAILABLE` means the home carries no readable EC identity key. The request is checked against the network's own field rules, so a slot is never reserved for a command the root would refuse as malformed.

Once past them, SSH is only the carrier. Every slot operation runs `dsh host-slot <operation>` on the connected host under that login — as `<release>/node <release>/app/node_modules/@deepseek-ai/dsh/lib/bin.js host-slot <operation>`, the release's own verified Node and the deployed `dsh` the artifact build ships beside the app — with the request as one JSON document on stdin; nothing from the caller enters the command line. Before anything is signed, the birth's command is recorded in this home's entry log through the authority's `recordEntry`, under the `initiation` the input carries: a birth a local caller outside any agent run asked for leaves one entry record — the time, the principal and how it was authenticated, the operation id, and what was asked for — and a birth from an agent run leaves none. The order is the contract of `enrollBirth` in [dsh-network-governance](../../network/network-governance/README.md): the account's host admission service `reserve`s the slot and answers a ticket binding the digest of the exact command, the authority's `rootPort()` submits `child.create` against that ticket — in place at a root, over the node's link to its root — and the service `activate`s the slot only against the root-signed record the port answers with. `reserve` sends `{ account, request }` with the account outside the request and `release` sends `{ account, decision }`; when the authority reports the root's `controlOrigin`, the reservation request carries it and no command does, so the slot the born identity boots from names where its root's control channel is reached; every operation sends the document [`dsh host-slot`](../../../apps/cli/README.md#host-account-admission) documents, and the registry behind them belongs to [network-host-admission](../../network/network-host-admission/README.md).

The result is the sequence's outcome beside the minted `opId`, so a management plane can look the operation up: `born` (the account is governed by the new identity), `committed` (the network holds the birth while the host refused to activate the slot; `refusal` is the host's own record), `refused` (the root refused; the operation id was sealed first when `sealed` is true, and the reservation was aborted), `stale` (the revision had moved and the reservation is released), or `unknown` (the root could not be asked, and the reservation stays). A home whose entry log cannot hold the birth's record refuses with `ENTRY_LOG_UNAVAILABLE` before anything is signed or reaches the host, leaving nothing to reconcile; a birth from an agent run needs no record. A typed refusal of the host service at `reserve` or `abort` rejects with `RemoteHostRefused` — `reason` is `HOST_REFUSED` and `rejection` is `{ reason, detail, retry }` as the host reported it; a carrier command that failed, was killed, or answered nothing usable rejects with `HOST_SLOT_FAILED`; a failed carrier transport rejects with `OPERATION_FAILED`. A rejection can leave a reservation held or a birth committed with its slot pending, so the coordinator logs the `opId` to reconcile under before the call rejects.

## Verification

From the repository root, using installed executables:

```sh
node_modules/.bin/vitest run --config packages/ssh/remote-hosts/vitest.config.ts
node_modules/.bin/tsc -p packages/ssh/remote-hosts/tsconfig.json --noEmit --incremental false --composite false
node_modules/.bin/tsx packages/ssh/remote-hosts/check-tests.ts
node_modules/.bin/oxlint --config .oxlintrc.json packages/ssh/remote-hosts
node_modules/.bin/tsc -p packages/ssh/remote-hosts/tsconfig.json --incremental false --composite false
node_modules/.bin/tsx packages/ssh/remote-hosts/build-typert.ts
```

Then run `../../../node_modules/.bin/tsdown --config tsdown.config.ts` from this package directory. Source/test checks require installed declared peers; `check-tests.ts` includes the new runtime/encrypted-provider sources without rebuilding them. The [tests](tests/) include Loader composition, real local authenticated runtime HTTP, native Linux deployment/hash execution, mocked SSH boundaries, strict generated Remote schemas, and renewal concurrency. Fixtures dispose every local server and isolated home.

## Model Experience

None, as this coordinator registers no tools, prompts, or Session events; existing remote plugins own model-visible work while synchronized settings and selected credentials determine their configuration.

#### KV Cache effect

No direct prefix changes; existing model-provider settings govern cache behavior.

## Known Limitations and Deferred Work

- Shared lockfile, Host aggregate, source aliases, bundles, root build, catalogs, and central Agent Note registration are external integration responsibilities. This package-only delivery does not edit them.
- Local credential storage security is the selected writable provider's responsibility. The remote encrypted provider is read-only to `set`, so it cannot serve as the local writable authority without a separate writable encrypted implementation.
- Real macOS/Windows OpenSSH deployment and disconnect persistence require their native hosts. Windows CIM detachment depends on account policy. Package tests do not establish those native guarantees or full artifact startup on all platforms.
- A reconnect and an upgrade resend a complete synchronization; settings are not subscribed live, and replaced coordinator credential references are not garbage-collected.
- **Consumer-visible gap** — the carrier cannot switch accounts: `hostAccountId` must be the connected host's SSH login account, and the connected release must carry the deployed `dsh` CLI beside its app.
