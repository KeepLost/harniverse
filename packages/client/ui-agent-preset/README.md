# dsh-client-ui-agent-preset

English | [中文](README.zh.md)

The agent-preset surfaces: a General-settings row choosing which [preset](../../preset/agent-presets/README.md) new sessions are composed from, a chip on the new-session screen choosing the next session's, a read-only label in the session header, and a settings section that manages the roster — copy, delete, default, and the way into a preset's own files. The section also registers its own nav glyph into the keyed `settings.nav.icon` slot under the section id `agent-presets`.

## Why it is a new-session preference

A session's preset is fixed when the session is created — the host refuses to adopt an existing session under a different one, because that session's history was produced under the first preset's tools. So this row cannot be a live switch, and it says so: changing it applies to sessions started afterwards while running sessions keep the composition they began with.

## The new-session chip

A second surface, beside the workspace picker on the new-session screen. It sits there rather than in the composer because that is where the choice is still open: a control that spends most of its life disabled belongs on the screen where it still works.

The chip opens on the deployment default. Picking another Profile starts a distinct Session through `session.create({ workspaceId, agentProfile })`; workspace blank-session reuse only accepts an existing Session with the same Profile. The staged id remains visible until the created Session becomes current, then the next new-session flow opens on the default again.

The chip never mutates the current Session, whether blank or started. Profile identity is immutable from Session creation onward.

## The question a preset asks

Some presets need one answer more than their id — ACP mode, which asks which external agent a session runs. A pick on one of those does not start the session: the chip asks the host what the preset asks (`agentPreset.choices`), opens the first unanswered choice as a menu over the same chip, and starts the session through `session.create({ workspaceId, agentProfile, choices })` once the last one has an answer. A request carrying picks always creates a distinct Session: a blank one may stand on picks the request does not name, and nothing on the wire says which.

Each value shows its label and what it takes to work; one this host cannot start stays visible but cannot be picked, and says why in the host's words. For the shipped `acp` preset the choice's title and the four shipped agents' hints come from the active locale; a preset a person duplicated keeps the words its row gave. A refused start returns to the question with the host's reason, and **Check again** re-reads what is offered, for a launcher installed since. Leaving the question — by the chip, by **Back**, or by a dismissal — starts nothing.

Neither default-setting surface writes such a preset: the General row and the management section's default action answer that the preset asks one more question and cannot be the default, because the plain New Session entries have nowhere to ask it.

## The session-header label

A third surface, beside the session title: the Profile THIS Session runs, as static chrome. It reads immutable `agentProfile` from the Session summary and resolves the display name against the same roster the General row reads. A preset's rows may also keep a `presetDetail` projection — a short qualifier such as the external agent an ACP session runs — and the label reads it after the preset's name. Until that roster read settles, the label renders nothing rather than flashing the raw preset id; once a completed roster genuinely lacks the session's preset (deployment drift), the id of record is the honest name.

## The tool plan editor

A fifth surface, beside the label: for a session whose `toolPlan` projection is defined, a button names the plan's template and opens a modal editor over `tools.plan` and `tools.applyPlan`. The editor shows the template picker, the committed revision, every member under its SDK module with its reach — off, on demand, always listed, or always listed with a direct call — and, once something is drafted, what the draft does: how many members it enables, disables, or can no longer find, and whether the model's tool header changes. Every change is previewed by the host before Apply enables; a commit the host refuses as stale keeps the committed plan and offers a re-read. A session the host holds no live agent for (open but not yet attached) still opens the editor, on the reason it cannot change anything until the first message; a session without a plan renders no button. Closing the editor or changing the authenticated principal drops the draft.

## What it reads and writes

Options and the current default both come from one `agentPreset.list` call. The roster already reports which id a session with no explicit choice gets, so the row needs no settings-schema introspection; the write targets the `agent-presets` settings namespace's `default` field, which is what the host resolves at creation.

A locally authored preset is exactly as privileged as the plugins it names, so the list marks `user` rows rather than presenting every preset as shipped and vetted.

Preset files publish one unlocalized `name` and `description`, which Web uses for every `user` row and unknown `system` row. For the five shipped ids (`standard`, `code`, `minimal`, `cordis`, and `acp`), Web resolves both fields from its active locale only when the roster marks the row `system`; an identically named `user` preset keeps its file metadata.

The row re-reads on `settings/document-updated` for its own namespace. The independently forwarded `agent-presets/change` event refreshes every loaded roster consumer directly, including the General row, management section, new-session chip, and header-label catalog; it does not force a Settings describe refresh. Authentication identity changes are stronger: every surface synchronously clears its prior roster, viewer, revealed paths, copy draft, confirmation dialog, and staged Profile before re-reading for the new principal. Every roster, read, copy, open, remove, and settings settlement carries the shared principal fence; rejection stops local publication and all follow-on operations.

## The management section

A fourth surface, its own settings page (`settings.section` id `agent-presets`, ordered after Models — choosing a model is routine, composing an agent is the deployment-shaping act behind it): the roster as cards, a copy dialog as the only way a preset is created, and a read-only viewer over the shipped compositions.

The browser edits no composition text. Editing YAML in a web textarea was a weak surface (no completion, no highlighting, no diff), so a new preset is a host-side copy of an existing one — the dialog collects an id (it becomes the directory name, which is why it must be named up front and cannot change later) and an optional display name, and `{ from, id, name? }` is all that crosses the wire. Everything else — description, composition, skills — is edited in the preset's own files, and the page's other job is getting the user TO those files: the copy completes by opening the new directory, and every custom row keeps a location action. Where the host has no desktop opener (`hasDocument: false` on the roster; remote and container deployments), the same actions answer the directory as text on the row instead of offering a button that would spawn into nothing.

A preset publishes its own description, of any length, and the grid sizes every card row alike — so an unbounded description would set the height of the whole roster. Cards clamp it to four lines and offer the rest in a tooltip, attached only while the text is actually cut off. The clamp is CSS, so the whole description stays in the accessibility tree whatever the card shows.

A shipped preset opens in the read-only viewer. It is the known-good composition a copy starts from, so reading it is the point; it offers no location and no delete — its install is overwritten by upgrades and is not the user's to manage. The intro carries the guidance a create button used to imply: duplicate an existing preset and make it yours, or let the agent draft one in Creator mode.

Beside copying sits the conversational entry: when the roster carries the self-referential `cordis` Profile, a dashed add-card starts a distinct Session with it and closes the settings panel. The seat keeps a late roster load from regressing the display: staged pick first, then the Profile the current Session carries, then the deployment default.

The dialog mirrors the host's own containment rule (`[a-z0-9][a-z0-9-]*`) and refuses a name already in use — a copy never overwrites. Both checks are conveniences: the host re-applies them and its answer is what the dialog reports on failure.

Deleting removes the preset directory. Sessions already composed from it keep running — a composition is mounted once at session creation and nothing re-reads the file.

A roster row carrying `broken` (the host's shape check found the composition missing or unloadable) renders as a marked card: red border, a "Failed to load" badge (what discovery observed, not a claim that the files are damaged — the usual cause is a composition the user just edited or deleted), the reason verbatim, the body disabled — it cannot become the default — and duplication disabled, since a copy of a broken preset is another broken preset. A broken custom row keeps its location and delete actions, because the files are where it gets fixed and deleting is how a ghost directory (composition deleted by hand, directory still blocking the id) is cleared; a broken shipped row withholds the viewer too — there is no readable composition to show. The two pickers (the General row and the new-session chip) drop broken presets entirely: they choose the NEXT session's composition, and offering one that cannot compose would only defer the failure to the session start.

Setting the default writes the `agent-presets` settings namespace, which the host exposes to configuration clients ([`dsh-apiproxy`](../../host/apiproxy/README.md) keeps an explicit allowlist — a namespace outside it makes a picker move and then silently forget).

`agentPreset.read`, `copy`, `openDocument`, and `remove` are loopback-pinned ([`dsh-client-connection`](../connection/README.md)): a composition names the plugins a session runs, so reading one is reconnaissance, and the rest manage the roster and drive the host desktop. `agentPreset.list` is not — it carries ids, trust, and the two path-free capability flags, and a LAN client's picker needs it.

## When the surfaces are absent

A deployment that composes no presets answers with an empty roster, and the row, the chip, the label, and the section all render nothing — every session then shares the host composition, and there is nothing to choose between or manage. A deployment that configures no writable root answers `authorable: false`, and the section stays a read-only browser: the shipped compositions still open in the viewer, but every copy action is disabled with the reason as its tooltip rather than offering a dialog whose create always fails.

## Keyboard shortcuts

Over the optional `shortcuts` edge ([dsh-client-shortcuts](../shortcuts/README.md)) the hero chip registers `agentPreset.open` (Alt+Shift+G; Cmd+Option+G on macOS). The chip carries `data-shortcut-target="agentPreset.open"`; the command presses it while it is mounted and idle and passes the key while it is busy or absent. The [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) records the keys.

## Model Experience

Indirectly, through the preset a later session is composed from; [`dsh-agent-presets`](../../preset/agent-presets/README.md) owns what that composition puts in front of the model.

#### KV Cache effect

No direct invalidation. Changing the default never touches a running session's prefix; a session created afterwards establishes its own prefix from its own composition.

## Known Limitations and Deferred Work

- **A cold session cannot change its plan yet** — the editor opens on the reason; the plan becomes editable once a message attaches the session.
- **Only the shipped templates are translated** — a template another composition offers shows as its id.
- **A preset without metadata is listed by id** — display text is optional, and a copy given no name deliberately falls back to its directory name rather than presenting itself identically to its source.
- **A revealed path is display text, not a link** — where the host has no desktop opener the row shows the directory to copy by hand; the browser cannot open a host filesystem location itself.
- **An unavailable reason is the host's own sentence** — the picker prefixes it in the active locale and shows the rest as the host worded it.
- **Only the shipped choice is translated** — a preset a person duplicated shows its row's English for the choice's title and every value's hint.
- **Composition edits have no filesystem watcher** — the next Host roster read fingerprints row metadata, health, and composition stamps and emits `agent-presets/change` when they moved; loaded consumers then converge, but an external edit remains unseen until some consumer requests the roster.
