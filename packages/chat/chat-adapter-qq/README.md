# `@deepseek-ai/dsh-chat-adapter-qq`

English | [中文](README.zh.md)

The QQ provider for the unified chat adapter registry ([contract](../chat-adapter/README.md)). It is a function plugin (`name`, `inject`, `Config`, `apply`, no default export) that injects `chatAdapters` and `credentials`, registers the QQ platform descriptor, and registers one adapter per configured app. Events arrive over the platform's WebSocket gateway and replies go out over its REST API, so no public ingress is needed: a bot behind a home network works as long as it can open one outbound socket.

## Config

| Key | Type | Default | Notes |
|---|---|---|---|
| `apps[].appId` | string or number | — | The bot AppID, five to twenty digits. A number is accepted because YAML reads an unquoted AppID as one. It becomes the adapter's `botId`. Required. |
| `apps[].secretRef` | string | — | Credential reference holding the AppSecret. Required. |
| `apps[].sandbox` | boolean | `false` | Talk to `https://sandbox.api.sgroup.qq.com` instead of the production API. |

`apps: []` is valid and registers only the platform descriptor. Mounting rejects a malformed AppID or an unset secret. The secret is resolved again at every token fetch, so a rotated secret applies at the next token refresh (tokens last two hours) without a restart.

## Platform descriptor

`qqDescriptor` (`platform: qq`, label `QQ`) is registered through `ctx.chatAdapters.registerPlatform` when the row mounts, so a host can list, validate, and mount QQ apps without an `apps` entry. It declares three fields:

| Field | Secret | Notes |
|---|---|---|
| `appId` | no | Required. Five to twenty digits; it becomes the `botId`. |
| `appSecret` | yes | Required. |
| `sandbox` | no | Optional choice between `production` (正式环境, the default when blank) and `sandbox` (沙箱环境). |

`probe` rejects a malformed AppID or a blank secret with `auth-failed` before any request, and an unknown environment with `network`. It then fetches an access token with the typed secret and reads `GET /users/@me`, the call the adapter makes on connecting, so a refusal there surfaces at probe time instead of at the first connection. It resolves `botId` as the AppID and `displayName` as the bot's `username`, else the AppID.

`mount` is the per-app body of the `apps` list. The secret resolves from the credential named by `secretRefs.appSecret`, with the same failures as above plus a missing `secretRefs.appSecret`.

## Behavior

- **Connection.** One `run` reads the bot identity, discovers the WebSocket gateway with `GET /gateway`, and serves one socket. On `HELLO` it identifies (`QQBot <token>`, intents for group and C2C messages, shard `[0, 1]`) or resumes the session a previous socket left open, heartbeats at the announced interval, and treats a heartbeat the platform never acknowledges as a dead connection. The session id and sequence live on the adapter, so the bridge's run loop reconnects with its own backoff and the next socket resumes; `INVALID_SESSION` drops the session and the next socket identifies again. Close codes 4004, 4012, and 4013 end the run with `auth-failed`.
- **Inbound.** `C2C_MESSAGE_CREATE` and `GROUP_AT_MESSAGE_CREATE` become addressed `message`s; `GROUP_MESSAGE_CREATE`, which arrives when the bot owner switched on receiving every group message, is addressed only when its body mentions the bot. A mention appears as `@<openid>` in the text and the bot's own mention is removed from `controlText`. Attachments reach the bridge only over https from the platform's download hosts (`qpic.cn`, `qq.com`, `qq.com.cn`), with the download URL as the attachment id; a voice attachment is fetched from its WAV copy. Every other event is ignored. The bridge deduplicates on the platform message id, which the platform may deliver more than once.
- **Outbound.** Every text is a plain-text message (`msg_type 0`). A reply is passive while it can carry the id of the message it answers: the message the bridge names, else the latest inbound message of that chat, inside a window of five minutes for a group and sixty minutes for a direct chat (closed two seconds early) and a budget of five and four replies. Each reply is numbered with a `msg_seq` the platform deduplicates on. Outside the window or budget the message is sent actively, under the platform's active-message quota. A chat that grants no such quota refuses it with `40034105`; that failure is reported as `send-failed` with `published: 'no'` and names why the reply had to be active — it answers no inbound event the chat saw, or the window or the reply budget of the event it answers is spent — because the platform's own answer says only that the permission is missing. Files upload as base64 (`file_type` by media type: image, MP4 video, SILK voice, else file) and go out as a `msg_type 7` media message. Text is split at 2,000 characters and files are capped at 10 MiB.
- **Not supported.** QQ offers no message update, no typing hint, and no reactions, so the bridge streams nothing here and renders interaction prompts as text.

## Errors

| Situation | Code |
|---|---|
| The token endpoint refuses the app, or the API answers 401 again after one token refresh | `auth-failed` |
| The gateway closes with code 4004, 4012, or 4013 | `auth-failed` |
| HTTP 429, or platform code 22009, 40034100, or a `304…` quota code | `rate-limited` with the `Retry-After` hint |
| HTTP 413, or a file over 10 MiB | `file-too-large` |
| Any other failure while connecting, discovering, reading the identity, or downloading | `network` |
| Other failures while sending | `send-failed` |

`send-failed` carries `published`: `'unknown'` when the request produced no usable answer (a lost connection, a timeout, an unreadable or id-less answer, a 5xx), `'no'` when QQ answered with a refusal or the adapter refused before sending.

`probe` classifies as the connection does. A malformed AppID and a blank secret are `auth-failed`.

## Test status

The adapter and the descriptor are verified only against a fake platform (the token endpoint, the REST API, the gateway socket, and attachment downloads), recorded-shape event fixtures, and a real Loader composition in which a stand-in host probes and mounts a managed app. No real QQ app has been used. To light it up, create a bot on the QQ Open Platform (`q.qq.com`), enable direct and group messaging for it, store the AppSecret as a credential, and add the row with the AppID and the credential reference.

## Model Experience

None, as this provider moves text between QQ and the bridge and registers no model context.

#### KV Cache effect

None; the adapter performs no model request.

## Known Limitations and Deferred Work

- The platform has no message update, so the bridge sends final-only output and cannot retract or settle a prompt; interaction buttons (a keyboard that rides on markdown messages and needs a platform permission) are not implemented, and prompts arrive as text.
- Every message spends one passive reply of the message it answers: a reply split at 2,000 characters can exhaust the five (group) or four (direct) replies a message grants, after which the rest goes out as quota-limited active messages.
- Attachments served from a host outside the allowlist are dropped silently, and the attachment id is the platform's signed download URL, which the bridge logs when a download fails.
- Two instances on one AppID compete for the gateway session; this adapter identifies again on `INVALID_SESSION` instead of reporting a conflict, so run one instance per app.
- The platform publishes no text-length limit; 2,000 characters and 10 MiB are choices kept well under the reported refusals.
- Markdown messages, streaming (`stream_messages`), message recall, inbound edits and recalls, and reactions are not implemented.
