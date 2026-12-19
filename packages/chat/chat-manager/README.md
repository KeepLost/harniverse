# `@deepseek-ai/dsh-chat-manager`

English | [中文](README.zh.md)

The Host plugin behind the Settings page "IM 机器人". It owns the registry of managed IM bots, their write-only secrets, the owner identity record, and the lifecycle of the [chat bridge](../chat-bridge/README.md) that runs inside the web Host process, it serves the `chatBots` Typert Remote the page calls, and it decides what a `session.prompt` logs for the origin its caller declares. The service is `ctx.chatManager`; its wire namespace is `chatBots`. The standalone `dsh chat` process ([`chat-app`](../../bundle/chat-app/README.md)) is the other way to run the same bridge, and the two must not poll the same bot.

## Composition

The web composition mounts `chat-adapters`, the provider rows `chat-telegram` and `chat-feishu`, and `chat-manager`. The provider rows keep an empty `bots` or `apps` list, so they only register their [platform descriptors](../chat-adapter/README.md#platform-descriptors); bots live in the registry below. There is no row for `chat-harniverse-client` or `chat-bridge`: the manager mounts both as child plugin fibers when a bot needs them. The service injects `chatAdapters`, `credentials`, `webServer`, `authentication`, `storageDomain`, and `sessions`, so it starts after the web server listens.

| Key | Default | Notes |
|---|---|---|
| `dshHome` | `$DSH_HOME` or `~/.dsh` | Harness home that holds `chat-bots.json`. It must be the home the authentication provider uses, because the manager registers its Grant in that provider's Grant registry. |

## Registry

`$DSH_HOME/chat-bots.json` is a schema-validated document (`version: 1`, at most 32 bots) written through an exclusive temporary file, `fsync`, and an atomic rename, with mode `0600`. Writes run one at a time, and a failed write leaves the earlier document and later writes intact. A missing file is an empty registry; a symbolic link, an oversized file, or a document that fails validation stops the plugin at startup with an error that names the file and never its content.

Each entry holds the bot id (`bot_` and eight hexadecimal digits), platform, alias, the identity the platform reported (`botId`, `displayName`), the non-secret field values, the keys of the secret fields, `enabled`, the defaults for new owner sessions (see Bot defaults below), `createdAt`, and `checkedAt`. A secret value is never written to the registry.

## Secrets

A secret field of a bot is stored in the credential store as `DSH_CHAT_BOT_<BOT ID>_<FIELD>` in upper case, for example `DSH_CHAT_BOT_BOT_AB12CD34_TOKEN`. Secrets are write-only: no response, log line, error message, or registry file carries one. The view of a secret field is `{ configured, tail }`, where `tail` is the last four characters of a secret of at least 16 characters and is empty for a shorter one. The Remote has no call that rotates a credential; replace one by removing the bot and adding it again.

## Owner identity

The owner identity record is the storage domain `chat_owner_identity`, with the table `bindings`, one row per `platform:userId`, and the table `codes` of outstanding pairing codes. The embedded bridge and the standalone `dsh chat` read the same record through the `chatBots` Remote, so a platform user bound through either is an owner to both. A binding holds the platform, the platform user id, the display name the owner had when pairing (optional), and the pairing time. The display name is never part of the identity.

A pairing code is ten Crockford base32 characters (50 bits) from the system CSPRNG, formatted `XXXXX-XXXXX`. It is shown once, works once, lives for fifteen minutes, and is stored only as the SHA-256 of its canonical form; typing is case-insensitive, `I` and `L` read as `1`, `O` as `0`, and whitespace and dashes are ignored. Possession of the code is the whole authority to bind: the Settings page issues it under the web authentication, and the bot redeems it through the bridge Grant, which needs no capability beyond `harniverse.operate`. The code carries no web credential to the bot side, and no Grant, binding, or platform id can sign in to the web side.

## Remote API

`snapshot` requires `harniverse.observe`. `redeemOwnerCode` requires only `harniverse.operate`, the capability the bridge Grant holds. Every other call requires `harniverse.administer`, the capability that also guards `credentials.set` and the remote-host registry: they store credentials and open an inbound control channel to the Host. Types are exported from `@deepseek-ai/dsh-chat-manager/types`.

| Call | Behavior |
|---|---|
| `snapshot()` | The connectable platforms with their fields, every bot with its live state, the owner bindings (oldest first), and the bridge state. It reads without waiting for a running mutation and lists the owners whether or not the bridge runs. |
| `addBot({ platform, alias?, values })` | Validates the values against the platform's descriptor, verifies them with one `descriptor.probe` call (15-second limit), rejects a bot whose platform and `botId` are already registered, stores the secrets, writes the registry entry, and starts the bot. The alias defaults to the platform display name. A failed registry write removes the stored secrets again. |
| `updateBot({ id, alias?, enabled?, settings? })` | Renames a bot, enables or disables it, or changes its defaults. In `settings`, a value replaces, `null` clears, and an absent key keeps. Enabling or disabling mounts or unmounts only that bot's adapter. |
| `checkBot({ id })` | Probes the stored credentials, refreshes the display name and `checkedAt`, and returns `{ ok, message?, checkedAt }`. A platform failure is `ok: false` with a fixed Chinese message, never a thrown error. A probe that reports another `botId` is a failure. |
| `retryBot({ id })` | Unmounts and mounts an enabled bot again, and attempts a failed bridge start again. |
| `removeBot({ id })` | Unmounts the bot, deletes its credentials, and removes its entry. The credentials go first, so a failed deletion leaves the entry to retry. |
| `issueOwnerCode()` | A one-time owner pairing code and its absolute expiry from the owner identity record. Issuing it does not start the bridge; redeeming it needs an online bot. |
| `unpairOwner({ key })` | Revokes the owner binding with that key; `false` when no binding has it. |
| `redeemOwnerCode({ code, platform, userId, displayName? })` | Binds the platform user who typed the code and returns `{ binding }`; a binding for the same platform user is replaced. |

Input validation rejects an unknown or missing field, a value past 4096 characters or with control characters, a value outside a closed option list, an alias outside 1 to 64 characters, and a non-secret field whose key ends in `Url` unless it is an `http:` or `https:` address without a user name or password. A redemption's `platform` (1 to 64 characters), `userId` (1 to 256), and optional `displayName` (1 to 256) must be non-blank and free of control characters.

## Errors

A failed bot administration call is a `RemoteError` with the registered wire code `chat-bot-failed`; the stable reason is `details.reason`, and the Chinese `message` carries no secret. The carrier's error vocabulary is closed, so a reason of the manager's own would fail the client's response parse.

| Reason | Cause |
|---|---|
| `invalid-input` | Unknown platform, invalid field, alias, or settings value, a relative workspace path, the bot limit, retrying a disabled bot, or a malformed platform, user id, or display name in a redemption. A rejected redemption leaves its code unredeemed. |
| `invalid-credentials` | The probe failed with `auth-failed`. |
| `unreachable` | Any other probe failure, including the timeout. The platform's own text is never echoed. |
| `duplicate-bot` | The same platform and `botId` is already registered. |
| `not-found` | No bot has that id. |

A refused pairing code reports its own registered wire code, because the bot answers the person who typed it by that code: `invalid-code` for a malformed, unknown, or already used code, `expired-code` for one past its expiry. `bridge-unavailable` stays in the exported `ChatBotErrorCode` union; no call raises it.

A cancelled request rethrows its abort instead of mapping it. A storage failure propagates as an ordinary error.

## Bridge lifecycle

The bridge infrastructure is the `chat-harniverse-client` plugin and then the `chat-bridge` plugin with `embedded: true`, which never asks the Host process to exit. It starts when the Host starts with an enabled bot and when a bot is added or enabled. The owner calls do not start it: they read and write the owner identity record alone, and the person redeems a code by sending `/pair` to a bot, which needs a running bridge with an online bot. Each enabled bot is one more child plugin fiber that calls `descriptor.mount` with the non-secret values and the credential names of its secrets, so disposing that fiber unregisters only that bot's adapter.

The bridge stops, bots first, then the bridge, then the client, when the last enabled bot is disabled or removed. A bot whose mount throws is in state `error` with a fixed message and does not affect another bot. A failed bridge start shows every enabled bot as `error` and the bridge as `error`; the next mutation or `retryBot` attempts it again. Everything is disposed with the plugin scope.

The client origin is `http://127.0.0.1:<port>` for an HTTP web server, using the port the listener received, and `https://localhost:<port>` for HTTPS. The bridge cannot sign in to an instance that runs with `--dangerously-skip-authentication`; the manager reports that as a bridge error without creating a Grant.

### Bridge Grant

On the first start the manager does what `dsh chat init` does. It generates a P-256 signing key into the credential `DSH_CHAT_BRIDGE_SIGNING`, registers an API-client Grant named `chat-bridge` with `harniverse.observe` and `harniverse.operate` only, and stores its id in `DSH_CHAT_BRIDGE_GRANT_ID`. The Grant appears under that name in the user's Grants list. Provisioning is idempotent and reuses existing credentials: an existing key is kept, a Grant is reused when it is an active API-client Grant for that key with both capabilities (found by the stored id or by the key, which also repairs a lost id credential), and a revoked or unusable Grant is replaced. A same-named Grant held for another key is left alone and the new one is named `chat-bridge-<timestamp>`; the credentials `dsh chat init` writes live in the `dsh chat` profile's own credential file, so a web Host that never held a key makes its own. Registration needs an owner Grant to exist, so an instance without a completed device login reports a bridge error that asks for it. Removing every bot keeps the key and the Grant.

The Grant registry is a file that the authentication provider watches, so the first `events.mux` connection may be refused once and retried after the client's reconnect delay.

### Bot states

| State | When |
|---|---|
| `disabled` | The bot is not enabled. |
| `starting` | The bridge or the bot's mount is not finished, or the bridge has no status for the adapter yet. |
| `online` | The bridge reports `running`. |
| `reconnecting` | The bridge reports `reconnecting`: 与平台的连接中断，正在重连. |
| `error` | The bridge reports `credential-rejected` (凭据被平台拒绝，请更新后重试), `conflict` (另一个程序正在使用这个机器人), or `stopped`; the mount threw; the platform provider is not mounted; or the bridge failed to start. |

The state is derived on every `snapshot`, so a client polls it and needs no event.

### Bot defaults

The manager registers one provider with `ctx.chatBridge.useBotSettings` per bridge start. It reads the registry on every call and matches the platform and `identity.botId`, so a change by `updateBot` applies to the next new owner session without restarting the bot. The bridge applies `workspace`, `agentProfile`, and `model` only to new sessions of owners. A workspace must be an absolute path and need not exist. A bot's `workspace` is also what makes a workspace bot-facing, see Prompt origin.

## Prompt origin

`session.prompt` accepts an optional `origin` that names the channel a prompt entered through. The Host validates its shape and asks the `llm/prompt-origin` waterfall. The manager's listener accepts a `bot` origin only when the caller is a grant whose id is the embedded bridge's Grant, or an API-client Grant named `chat-bridge` or `chat-bridge-<timestamp>`, the names `ensureBridgeGrant` and `dsh chat init` register. Any other Grant, a `bypass` principal, and a caller without a principal are refused, and the prompt fails with `origin-not-allowed`. The innermost resolution logs a `web` or `cli` origin as declared, so those channels need no listener.

For an accepted bot origin the manager decides one field at admission and the Host logs it with the origin on the user message's source: `modelVisible: true` when the session's working directory is a bot-facing workspace, meaning the configured default workspace (`settings.workspace`) of at least one bot. Two paths are compared by realpath when both exist and as strings otherwise. The decision is fixed at admission: a later change of a bot's default workspace never rewrites a logged message.

The manager registers a `user/message` message projection on the session store. A user message whose logged origin is a bot origin with `modelVisible: true` derives with its first text block opened by `[User <platformUserId> from <Platform>]\n`, for example `[User 1001 from Telegram]\nhello`. The platform label is the adapter descriptor's display title, read when the message is derived, or the platform id while no descriptor is registered. A message with no text block gets one trailing text block. The marker opens the first block instead of forming a block of its own because the `image/offload` projection locates images by their durable position. The raw logged message is unchanged, the origin never reaches the model as a field, and a bot prompt sent into any other workspace, such as one picked with `/ws`, is logged with its origin but derives unmarked.

## Test status

The unit suites run the real manager over a scripted platform, memory credentials, and stand-ins for the bridge and its client; they cover the owner identity record, the `llm/prompt-origin` listener, and the marker projection. The Loader composition suite runs the real web server, authentication provider, credentials, storage domain, adapter registry, Telegram provider, manager, embedded bridge, and HTTP client; it adds a bot against a scripted Bot API, brings it online, binds an owner over the real HTTP path, and relays the owner's first prompt, marked as a bot prompt, to a scripted `/api` that verifies the provisioned Grant with a real challenge. A model round trip through the real gateway belongs to the web end-to-end suite.

## Model Experience

### Bot sender marker

#### What the model sees

In a bot-facing workspace, each bot prompt's first text block opens with `[User <platformUserId> from <Platform>]\n`, rendered by the manager's `user/message` projection from the logged origin: the platform user id, never the display name, and the platform's display title from its adapter descriptor. Prompts from the web and the CLI carry no marker, and a bot prompt sent into any other workspace carries none.

#### Token effect

The marker adds its own tokens once per marked bot prompt: the bracketed frame, the platform user id, and the platform title.

#### KV Cache effect

Append-only: the marker belongs to the newly appended user message and does not alter earlier request tokens. A marked message derives the same text on every build while the platform's descriptor keeps its title.

## Known Limitations and Deferred Work

- A credential cannot be rotated in place: the Remote has no secret update, so the bot is removed and added again. Its owner bindings survive, because the owner identity record keys them by platform and user.
- Two processes polling one bot conflict. The bridge reports the bot as `error` with the conflict message and does not stop the Host; enabling the same bot in `dsh chat` and in the web Host requires disabling one of them.
- Revoking the `chat-bridge` Grant breaks the running bridge's sign-in. A new Grant is registered the next time the bridge starts, which disabling and enabling the last enabled bot, or a Host restart, triggers.
- The bridge needs the web instance to run with Grant authentication and a completed owner device login; a bypass-mode instance cannot use IM bots.
- Sessions that were live when the manager loaded keep the projections they were constructed with, so their bot prompts derive unmarked.
- The platform title is read when a message is derived: a session reopened where the platform's descriptor is not mounted derives the marker with the platform id, which changes that message's tokens.
- A bot prompt with no text block, such as a photo, gets the marker as a trailing text block after the image.
- The marker reaches only what `deriveMessages()` returns; the web transcript, read-aloud, and the raw-event folds in `token-meter` and `session-query` read the logged message and do not see it, as they do not see image-offload stubs.
- `ChatPlatformField` is declared again in `src/types.ts` so the client-safe types do not import the adapter package's runtime graph; a change to the adapter's field type needs the same change here.
- With a TLS listener whose certificate does not name `localhost`, the embedded client cannot verify it and bridged prompts fail; the runtime trust store applies and a custom CA is not supported.
- A `Url` field is recognized by its key suffix, because the descriptor's field type carries no format.
