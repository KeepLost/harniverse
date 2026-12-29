# @deepseek-ai/dsh-client-ui-model-selection

English | [中文](README.zh.md)

Model selection plugin, browser half: the per-session selection entries over ONE directory owned by `ModelDirectoryResolver` (`ctx.modelDirectories`), plus the new-session model-profile chip (`conversation.hero.modelProfile`). For ordinary sessions, the `/model` popupSelect contribution (registered through `ctx.commandUi`) and the composer's named `conversation.input.model` seat both load the session's advisory directory through `session.models` and submit through `session.selectModel` via the same `ModelDirectory` instance. The compact composer trigger opens a two-level Model/Effort menu: models stay provider-grouped, while the selected exact model supplies its adapter-owned effort names, descriptions, and default. Catalogs above four entries add a search field over that menu: `rankByName` ([ui-primitives](../ui-primitives/README.md)) matches model ids and localized labels as a case-insensitive ordered subsequence (prefix hits first), provider groups stay as sticky headings and drop out only when empty, and a catalog that shrinks below the threshold loses its query so a stale filter never empties a small list. `/model` applies the selected model's default effort, and the composer can then choose any advertised effort — a pick on either surface is what the other shows next; catalog loading and its retry stay on the model seat.

The Host-reported provider/model/reasoning `ModelSelection` is the single selection fact, but it is echoed only when the exact provider/model pair remains in the advertised groups; an absent catalog row leaves the routable selection intact while the trigger prompts `Select model`, no stale row is synthesized, and no Effort row is shown until the user picks an advertised model. Directory loads and selections share a generation counter so an older response never overwrites a newer one; a connection reset drops every resident projection and repulls the Host-restored selection before display. Provider-local metadata failures list inline while usable groups stay selectable, and selection failures retain the prior selection and directory.

When the Host reports that no adapter serves the session's route (`session.models.routable`), this plugin raises a composer block through `ctx.conversation.blocks` and the input goes inert with this plugin's own copy; recovering clears it without a reload. It follows `routable` and nothing else: a `null` — before the first load, or after one failed — never blocks, or a slow Host would lock a working composer, and catalog membership never blocks either, because a route serving a model it stopped advertising is missing from the groups yet perfectly usable. The trigger's own `Select model` fallback still covers that case, which is display, not a gate.

Directories are per-session, resolved lazily through `ctx.modelDirectories.directoryFor(sessionId)`, and disposed with the session scope. Addressed subagent sessions expose no entry, and their directory rejects loads, selections, and reconnect refreshes, because ordinary Agent-bound model RPCs would activate persisted child history outside the direct-parent continuation path.

Every resident directory refetches directly on forwarded `llm/adapters-updated` and `settings/document-updated` owner events. Provider topology, provider catalogs, and the default selection therefore converge without the Host or client runtime deriving a separate model-change alias.

The new-session model-profile chip sits beside the agent-preset chip on the hero screen and renders only while the Host serves a Profile beyond the built-in `unrestricted` (a choice of one is not a choice). Its roster comes from the session-less `llm.modelProfiles` RPC; unlike the preset chip, a pick applies live to the current blank session through `session.selectModelProfile`, because a Model Profile is mutable per session — and when no session is current the pick stages and starts a distinct session carrying it, reconciling onto a reused blank session that was born under a different Profile. The display prefers a staged pick, then the current session's own Profile, then the deployment default.

The `/client` exports are the plugin body (`apply`/`inject`), `ModelDirectoryResolver`, `ModelDirectory` with its state fields, and the seat's injected face type.

## Keyboard shortcuts

Over the optional `shortcuts` edge ([dsh-client-shortcuts](../shortcuts/README.md)) the seat registers `model.open` (Alt+Shift+M; Cmd+Option+Shift+M on macOS, because Cmd+Option+M minimizes every window). The trigger carries `data-shortcut-target="model.open"`; the command presses it while it is mounted and enabled and passes the key while the seat is locked or absent. The [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) records the keys.

## Model Experience

Indirectly, through the `session.selectModel` RPC available to ordinary sessions, both entries submit the complete `ModelSelection` that the Host snapshots at the next prompt-assembly boundary, so the following request uses the selected provider, model, and effort while a running step keeps its assembled selection; the selection becomes durable only when the existing request header records a request that consumes it, and menu interaction adds no prompt content.

#### KV Cache effect

Switching the route can reduce or invalidate provider-side cache reuse for subsequent requests; the prompt prefix itself is untouched.

## Known Limitations and Deferred Work

- **No addressed-subagent selection** — the directory entries require an existing ordinary session's Agent; subagent continuation deliberately exposes no independent model-selection contract. Profile choice at session start is served by the hero chip instead.
- **Directory names are presentation-only** — selection and persistence use provider/model/effort ids; a provider whose catalog or exact-model metadata lookup fails lists as an unselectable failure row until reload.
- **No arbitrary effort input** — the composer offers only the exact model's adapter-advertised levels; an adapter without reasoning metadata leaves the model seat's Effort row absent.
