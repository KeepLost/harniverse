# Agent Note: A same-principal reconnect keeps the authorized client state

Status: implemented

English | [中文](2026-11-29-same-principal-reconnect-keeps-client-state.zh.md)

## Problem

The Host closes every admitted downlink when the browser session that admitted it expires (`websocket-downlink.ts` closes the socket at the principal's `expiresAt`; a session lives `accessTokenTtlMs`, ten minutes by default). The browser renews the Cookie at half-life, so the reconnect succeeds at once, but every reconnect passed through `onStateChange('reconnecting')`, where `ctx.connection` retracted `authentication` and `hostDescription`. `SettingsDescribeMirror` reads a retracted identity as a principal transition: it cleared the authorized description, and every derived settings scope re-derived from defaults until the re-read landed. Measured in a real Chromium against an isolated instance, about 27,000 pixels (the whole content area) changed twice per cycle and the page settled again roughly 1.4 s later; the skin override layer (accent, surface opacities, glass material) fell back to defaults for that window. With the default lifetime this recurs every ten minutes, at the same moment as a Cookie renewal, which is why it reads as a flash during re-authentication; over a wallpaper or a light skin the content area reads as turning white.

## Decision

- `ctx.connection` no longer retracts the identity or the host description on a transport reconnect. Both stay published until the next readiness handshake replaces them. Explicit stop, a target switch, `validate()` seeing a foreign identity, and refresh-required authentication still clear them. A generation that verifies the identity already published publishes nothing to authentication listeners.
- `ui-settings` refetches the shared description on `connection/reset` without clearing it, so a forwarded invalidation missed while the generation was down is still picked up. A principal transition keeps clearing the view and every derived scope before the new read starts.
- The Host is unchanged: the downlink expiry and the half-life renewal stay as they are.

## Alternatives considered

- **A grace timer in the settings mirror** — keep the retraction and defer the clear to see whether the same identity returns. Rejected: it keeps a misleading signal (a transport loss published as an authorization loss), needs a time threshold, and leaves every `hostDescription` consumer clearing on each reconnect.
- **Re-establishing the downlinks on renewal so they never expire mid-session** — not taken: it still reconnects, only at another moment, and it needs a Host-side change that binds an admitted stream's expiry to the renewed session.
- **Holding only the skin layer** — extend `ui-skin`'s wallpaper hold to every setting. Rejected: it patches one consumer of a signal every settings consumer receives.

## Consequences

- A reconnect is invisible apart from the connection status icon and the composer's disabled state. In the same reproduction the largest change between consecutive frames fell from about 27,000 pixels to under 500.
- Authorized state is cleared when the identity is known to have changed rather than the moment the socket drops. If a grant is revoked while the page is idle, the last authorized view stays on screen until the next handshake refuses the stream (at most one `streamOpenTimeoutMs`, three seconds) and the authentication phase turns `required`.
- A unary call launched during a reconnect carries the retained identity as its initiating principal. The Host still enforces `expectedPrincipal` on every mutating call, so a changed principal is refused there.

## Testing

- `client/connection/tests/client-apply.client.spec.ts`: the identity and the description stay published while reconnecting, the next generation republishes the description, and authentication listeners hear nothing when the same identity returns. The foreign-identity and refresh-required paths keep clearing, as their existing tests pin.
- `client/ui-settings/tests/plugin.client.spec.ts`: `connection/reset` refetches the description while the shared view stays `ready`.
- A real Chromium against an isolated instance with a 30 s session lifetime: three reconnects, largest change between consecutive frames 496 pixels. With the default lifetime: one reconnect at ten minutes, the same result.

## Related

- [Wire consumer layer](../../../../packages/client/connection/README.md) and [settings domain base](../../../../packages/client/ui-settings/README.md).
- [Authentication](../../../../docs/subsystems/authentication.md) owns the browser session lifetime and the half-life renewal.
