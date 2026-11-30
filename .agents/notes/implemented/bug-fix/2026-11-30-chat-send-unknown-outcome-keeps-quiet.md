# Agent Note: A chat reply the platform may hold draws no failure notice

Status: implemented

English | [中文](2026-11-30-chat-send-unknown-outcome-keeps-quiet.zh.md)

## Problem

The bridge answered every failed reply chunk the same way: it logged the failure and sent `Sending failed, try again later.` That notice was wrong whenever the platform never answered. A lost connection, a timeout, or an unreadable response body says nothing about whether the message was published; the platform may hold it, and the chat then shows a delivered reply beside a notice that it failed. Both adapters already knew the difference, because the API clients mark a call that produced no usable answer with `transport`, but `classify` folded "platform refused" and "outcome unknown" into the same `send-failed` code and the bridge had nothing to route on. The wave-9 survey recorded this gap against the official IM line, whose send receipts separate `failed` from `uncertain`.

## Decision

- `ChatAdapterError` carries `published` for `send-failed` and `edit-failed`: `'no'` when the platform answered with a refusal or the adapter refused before sending, `'unknown'` when the call produced no usable answer. The Feishu and Telegram adapters set it from the API error's `transport` fact; Telegram's over-long button id is refused with `'no'`. Every other code leaves it absent.
- The bridge's `Messenger` sends the failure notice only when the error does not report `'unknown'`. An unknown outcome is logged at `warn` and the reply ends there; earlier chunks stay delivered and `reply` returns their first reference.
- An error that is not a `ChatAdapterError` keeps the notice. The adapter contract already requires classification; an adapter that breaks it keeps the behavior it had.

## Alternatives considered

- **Add `uncertain` as a new error code** — rejected: the code says what the bridge does about the connection and the outcome says what it may claim to the user. A second axis leaves `rate-limited`, `auth-failed`, and `file-too-large` untouched and lets a refusal keep its own code.
- **Treat an unclassified error as unknown and stay quiet** — rejected: it would silence the notice for every adapter that throws a plain error, a behavior change outside the defect.
- **Retry a send with an unknown outcome** — rejected: a retry can publish the same text twice; a platform's silence is not a delivery report.
- **Also stop the edit fallback on an unknown outcome** — left as it was: the fallback sends the final text as a new message, so a wrong guess costs a duplicate rather than a missing reply.

## Consequences

- User-visible: a chat no longer shows a failure notice beside a reply the platform may hold. When the platform stays silent the user sees either the reply or nothing, and the log still carries the failure.
- A platform refusal (an error answer, an over-long button id) still draws the notice once.
- An edit whose outcome is unknown still falls back to a new message, which can duplicate the text.

## Testing

`packages/chat/chat-bridge/tests/messenger.spec.ts` (notice after a refusal, silence after an unknown outcome, notice for an unclassified error, a split reply ending at a refused or at an unknown chunk), `packages/chat/chat-adapter-feishu/tests/adapter.spec.ts` and `packages/chat/chat-adapter-telegram/tests/adapter.spec.ts` (`published` for refused, transport-lost, aborted, and unreadable answers; absent for `network` and `rate-limited`). The four changed source files stay at 100 %.
