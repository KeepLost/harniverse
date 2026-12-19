# Agent Note: IM bot identity is a Host record and prompts record their origin

Status: implemented

English | [中文](2026-12-19-im-bot-identity-and-prompt-origin.zh.md)

## Problem

The chat bridge kept owner identity as its own private state: static `owners` in the `dsh chat` configuration, and pairing rows in whichever storage domain the running bridge owned ([chat bridge note](2026-10-06-im-chat-bridge.md), [embedded bridge note](2026-10-08-im-settings-embedded-bridge.md)). Two consequences followed. The embedded bridge and the standalone `dsh chat` each held a separate pairing store, so an owner paired through one was a stranger to the other; and the Settings page could list or revoke an owner only while the embedded bridge ran, so an owner call started the bridge on demand before any bot existed.

Admission knew nothing about where a message came from. Any paired sender could bind a group chat, an hourly hint invited unpaired senders to pair, and the only sender identity the model ever saw was a group-chat prefix built from a display name. A display name is not an identity: the owner can change it at any time and two people can share one. The session log did not record whether a prompt came from the browser, a terminal, or a bot, so nothing could later tell a bot prompt from a typed one, and the model could not be told, safely, who it was talking to.

The 2026-12-19 IM bot identity decision record set the principles: the owner is a whole authenticated path, not a number; the model may learn only the platform's unique id; non-private chats are not processed; the web and the bot credentials never mix; every prompt's origin is logged and shown to the model only in a bot-facing workspace; and only the bridge's Grant may declare a bot origin.

## Decision

- **One owner identity record on the Host.** `chat-manager` owns the storage domain `chat_owner_identity`: the table `bindings`, one row per `platform:userId`, and the table `codes`. The embedded bridge and `dsh chat` read it through `chatBots/snapshot` and write it through `chatBots/redeemOwnerCode`. The bridge's own domain declares no owner rows and deletes the owner rows and codes that version 1 stored when it opens, so a platform user bound through either deployment is an owner to both.
- **Pairing-code authority.** A code is ten Crockford base32 characters (50 bits), single-use, valid for fifteen minutes, and stored only as a SHA-256 hash. The Settings page issues it under the web authentication; the bot redeems it through the bridge Grant with the sender's platform user id. `redeemOwnerCode` requires only `harniverse.operate`, because possession of the code is the whole authority, the rule member pairing already followed. Revoking stays on the Settings page: the bridge Grant holds observe and operate and cannot administer.
- **Private chats only, no hint.** The bridge drops a message whose `route.kind` is not `direct` before deduplication, queueing, or any Host call; adapters keep reporting group routes and `addressed` for a later decision. The hourly pairing hint, `/pair-group`, `/unpair-group`, and the group sender prefix are removed. An unpaired sender is answered only for `/id`, `/help`, `/whoami`, `/status`, and `/pair <code>`; `/id` replies with the sender's own platform and platform user id without a Host call and outside every session log.
- **Owners are read from the Host.** The bridge caches the bindings for 30 seconds, refreshes them right after a successful redemption, and reads again on a miss for an unknown sender; a failed read keeps the bindings already read. Switching workspace and session (`/ws`, `/sessions`, `/session`) is owner-only and runs on Host data (`workspace.list`, `session.list`), so a workspace or session created in the web UI is reachable from chat.
- **Every prompt records its origin.** `session.prompt` gained the optional payload field `origin` (`PromptOrigin`: `web`, `cli`, or `bot` with `platform` and `platformUserId`). The web client sends `web`, the headless runner builds its message with `cli`, and the bridge sends `bot` with the sender's platform user id; ACP, subagents, and `commands/execute` declare none. The Host validates the shape and asks the `llm/prompt-origin` waterfall, whose innermost resolution logs `web` and `cli` and refuses `bot` with `origin-not-allowed`. `chat-manager` accepts `bot` only for the embedded bridge's Grant or an API-client Grant named `chat-bridge` or `chat-bridge-<timestamp>`, and refuses every other Grant, a `bypass` principal, and a caller without a principal.
- **The bot-facing workspace rule.** For an accepted bot origin the manager sets `modelVisible: true` when the session's working directory is the default workspace of at least one bot, compared by realpath when both paths exist and as strings otherwise. The decision is made once, at admission. The resolved `DurablePromptOrigin` is logged on the user message's source as additive durable JSON: `SESSION_FORMAT_VERSION` stays `0` and the `user/message` payload text is unchanged.
- **The marker.** A `user/message` message projection registered by `chat-manager` opens the first text block of a `modelVisible` bot prompt with `[User <platformUserId> from <Platform>]\n`, the platform named by its adapter descriptor's title; a message with no text block gets one trailing text block. The marker opens the first block instead of forming a block of its own because the `image/offload` projection locates images by their durable block position. The raw logged message is unchanged, and the origin never reaches the model as a field.

This narrows the two earlier notes: the bridge keeps its closed command table, its approval routing, and the loopback Grant deployment; what moves is where the owner lives, which chats are admitted, and what the log records about a prompt. The [reasoning-drop note](../feature/2026-12-19-reasoning-drop-visibility.md) extends the same log on the same day; the two share only the additive-only policy.

## Alternatives considered

**Keep owner bindings in each bridge's storage and synchronize them.** Rejected: two stores need a synchronization protocol between processes that do not know about each other, and the Settings page would still depend on a running bridge to list or revoke an owner. One Host record, read through the `chatBots` Remote that already exists, removes both.

**Let `dsh chat` bind and unbind owners too.** Rejected: unbinding administers the Host's trust, and the bridge Grant holds observe and operate only; granting it administer would let a chat process store credentials. Binding is the one operation the decision record allowed from the bot side, and it needs nothing beyond the code.

**Recognize the bridge's `bot` origin by its Grant name alone.** Rejected: the owner may rename the embedded Grant, so that one is recognized by its id; the name convention covers the Grant `dsh chat init` registers, whose id the Host does not know.

**Log the origin only for bot prompts.** Rejected: a log that records one channel cannot distinguish the other two later, and the web and CLI clients declare their channel at no cost. The three-channel union keeps the field meaningful for every prompt.

**Let the caller send `modelVisible`.** Rejected: a caller that could set it could forge a sender marker in a web or CLI prompt. The Host decides it at admission, and the request schema drops any such field.

**A marker block of its own ahead of the text.** Rejected: a prepended block shifts every later block position, and the `image/offload` projection locates images by durable position, so an image would be offloaded at the wrong place. Opening the first text block leaves every position unchanged.

**Render the marker from the message text in the bridge.** Rejected: a sender can type anything into a prompt. The marker is derived from the Host-verified origin and the adapter descriptor's title, so a display name or a typed `[User …]` line cannot impersonate another sender.

**Keep group chats behind owner pairing.** Rejected by the decision record: authorization is judged by who sends, not by which chat they are in. All three shipped platforms expose a private-chat field, so non-private messages are dropped rather than interpreted.

## Consequences

- An owner pairs once and is an owner to the embedded and the standalone bridge; the Settings page lists and revokes bindings whether or not a bot runs, and an owner call no longer starts the bridge. Redeeming a code still needs an online bot, because the person redeems it by talking to one.
- Owners pair again after the upgrade: the version-1 owner rows are deleted when the bridge's domain opens, and nobody stays an owner through a record the Host does not know.
- The model learns a bot sender's platform user id only in a bot-facing workspace. A prompt the owner sends into any other workspace is logged with its origin and derives unmarked.
- Every message from an unknown sender costs one `chatBots/snapshot` call, and a revoked owner keeps the owner commands for up to 30 seconds. The Host rejects a platform user id that contains whitespace, brackets, or control characters, which the bridge sends verbatim.
- Sessions that were live when `chat-manager` loaded keep their old projections, so their bot prompts derive unmarked. The platform title is read when a message is derived, so a session reopened without the platform's descriptor derives the marker with the platform id.
- The marker reaches only what `deriveMessages()` returns: the web transcript, read-aloud, and the raw-event folds in `token-meter` and `session-query` read the logged message and do not see it.

## Testing

- `packages/chat/chat-manager/tests/identity.spec.ts` pins the code format and lifetime, hash-only storage, single use under a race, expiry, the replace and revoke of a binding, persistence across a Host close, and a rejected identity leaving its code redeemable.
- `packages/chat/chat-manager/tests/prompt-origin.spec.ts` pins the listener: the embedded Grant accepted by id and the `dsh chat` Grant by name, every other principal refused, and `modelVisible` decided by realpath and by string comparison. It pins the marker projection: the first text block, the platform label, other prompts untouched, no block moved, a trailing marker for a text-less prompt, composition with `image/offload`, and the request-reconstruction invariant.
- `packages/chat/chat-manager/tests/service.spec.ts` and `lifecycle.spec.ts` pin the Remote capabilities (observe, operate, administer), owner operations without a running bridge, and a binding kept across a Host restart and listed with the bridge stopped.
- `packages/chat/chat-manager/tests/loader-composition.spec.ts` boots a real Loader composition: it adds a Telegram bot, binds an owner over the real HTTP path, relays the owner's first marked prompt through the real bridge and HTTP client, and keeps a binding across a restart with no bridge.
- `packages/chat/chat-bridge/tests/admission.spec.ts` and `owners.spec.ts` pin private chats only, no hint, `/id` without a Host call, owner pairing through the Host, the 30-second cache, a failed read keeping earlier bindings, and the closed command table; `sessions.spec.ts`, `bot-settings.spec.ts`, `service.spec.ts`, and `lifecycle.spec.ts` pin the prompt's origin, `/ws` `/sessions` `/session` on Host data, `/reset`, the reduced `/whoami` and `/status`, the service without owner management, and the version-1 cleanup.
- `packages/chat/chat-bridge/tests/loader-composition.spec.ts` and `packages/bundle/chat-app/tests/chat-app.spec.ts` run the shipped rows through a real Loader: a code the Host accepts pairs an owner, `dsh chat init` writes a template with neither owners nor aliases, and `dsh chat bindings` lists bindings without a key, token, or Grant.
- `packages/host/apiproxy/tests/api-proxy-prompt-origin.spec.ts` and `rpc-schemas.spec.ts`, `packages/bundle/headless/tests/headless.spec.ts`, and `packages/client/runtime/tests/session.client.spec.ts` pin that the origin schema admits each channel with exactly its fields, that a `bot` origin is refused for a Grant and an in-process caller alike, that the waterfall is asked with the principal, the session, and the origin, that the three codes are registered, and that the CLI and web clients declare their channel.
- `verify-session-contract-digest` is unchanged by this decision: the `user/message` payload text is unchanged and the origin rides its source.
