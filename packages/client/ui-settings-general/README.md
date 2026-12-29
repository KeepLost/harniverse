# @deepseek-ai/dsh-client-ui-settings-general

English | [中文](README.zh.md)

Settings shell, ownerless copy, and durable product-onboarding namespace. It occupies `sidebar.settings` with the trigger chrome and modal settings panel, projects the `settings.section` ledger into the navigation and the `settings.onboarding` ledger into one mounted step at a time, and registers everything on the Settings pages that belongs to no single feature — the trigger/header/close chrome content, the local configuration-file action, the General section and its `settings.general.item` slot — including the section's one built-in row, the current-version label rendered from the `DSH_CLIENT_VERSION` client build define (partial builds without the define omit the row) — and the `settings` dictionaries. The slot types it renders into belong to ui-settings, the settings domain base; only the shell's own contract types live here, because they reference ui-sidebar's slot type and the base layer must depend on no `ui-*` package. Feature-owned rows (Permission, Language, Appearance), sections (Models), and conditional onboarding steps stay with their feature packages.

The shell ships no onboarding copy of its own — all text arrives from registrants. Nav labels may be locale-following thunks, so the nav projection resolves them through `resolveSlotLabel` and re-renders on the section ledger bump or the locale revision; `locale` is a declared service dependency because this package also owns the shell dictionaries. Each nav row draws its glyph through the keyed `settings.nav.icon` slot (declared here, typed in ui-settings), dispatched by the section id: the section's owner registers its own 16px icon, and a section with no contribution — the General page included — shows the settings gear. The onboarding ledger projects in ascending order and mounts exactly one step at a time. Visible steps own their dialog chrome and app-root `inert` lifecycle; a mounted step still resolving private facts renders null, so nothing paints or blocks while it decides. The active registrant receives its id, `complete()`, and an `openSection(id)` callback; completing or skipping transfers ownership to the next entry. Registrants own durable completion, capability readiness, copy, mutations, and their visible wrapper, so independently registered flows cannot stack and the shell does not become a second configuration fact source.

At the frame's `phone` form factor ([web styling](../../../docs/web-styling.md)) the panel is a full-bleed sheet rather than an 800px card cropped by the viewport: the nav rail becomes a horizontally scrolling tab strip, the header chrome and close control anchor to the sheet corner, and contributed rows take the whole content column.

A loopback browser derives the provider's `hasDocument` capability from the shared authorized `settings.describe` mirror and renders **Open configuration file** only when the Host confirms that a provider-owned local document can be prepared. The action sends the pathless `settings.openDocument` request; the Host resolves the provider path again, materializes an absent document, and hands it to a native text editor (`open -t` on macOS, bypassing a browser file association; the desktop file association on Linux and Windows; Windows association after `wslpath -w` translation on WSL). Open failures keep the action available and render a localized error. Mirror invalidations and principal transitions refresh or synchronously clear availability. Remote browsers still use the same authorized description for ordinary Settings consumers, but this package does not register the native document action for them.

The Host half registers `ui-onboarding` in the user-settings seam. The welcome step contributed by `ui-settings-models` reads and writes its `welcomeNoticeVersion` through the existing public settings boundary; the shell itself remains policy-free.

## Keyboard shortcuts

Over the optional `shortcuts` edge ([dsh-client-shortcuts](../shortcuts/README.md)) the shell registers `settings.open` (Alt+Shift+,; Cmd+Option+, on macOS). The trigger button carries `data-shortcut-target="settings.open"`, and the command presses it the way a pointer would, so the panel opens through its own state in either form; without a mounted trigger the key passes. The [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) records the keys.

## Model Experience

None, as the plugin renders browser settings UI; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- The General section's only built-in row is the current-version row (rendered when the client build embeds `DSH_CLIENT_VERSION`); every other row appears only when its owning feature plugin is mounted.
