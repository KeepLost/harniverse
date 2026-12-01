# @deepseek-ai/dsh-plugin-reference

English | [中文](README.zh.md)

Plugin citations for the composer `@` menu, expanded into untrusted model context. The Web `@` source lists every package this composition loads through `ctx.pluginReferenceResolver.candidates`; a pick inserts `@[label](dsh-plugin:<package>)`, and an `agent/pre-step` listener turns each citation of a user message into one read-only context message ahead of it. The management half of the official plugin-manager (installing, enabling, configuring) is not here: the roster is read from the Loader and nothing is written.

## Citation

A citation names an npm package by its bare name; a mention whose payload is not one is ordinary text. `maxReferences` (8) bounds the citations one message expands — the rest are counted in the context — and `candidateLimit` (20) bounds one menu query. The context lists, per cited package, the Loader rows that mount it (`entryId` as the plugin inventory reports it, `enabled`, `fiberPhase`; at most 12 rows, the rest counted) or `not loaded in this composition`. Configuration values and package files are never read. The user text keeps readable `@label` spans, and the durable `plugin-reference` source records the citations.

## Model Experience

### Cited plugin context

#### What the model sees

One user-role message ahead of the citing message: the `## Referenced plugins` heading, the untrusted-data notice, and tag-safe JSON of the cited packages inside `<referenced-plugins>`; then the user text with `@label` spans in place of the mentions.

#### Token effect

About 40 tokens of frame plus about 30 per listed row; a citation of a package nothing loads costs about 25.

#### KV Cache effect

The context is prepended at the agent pre-step of the citing step only; nothing before that step changes.

## Known Limitations and Deferred Work

- **No package paths or docs** — the Loader exposes entry ids and phases, not package directories, so the context cannot point the model at a cited package's README; deferred until a package-resolution seam exists on the Host.
- **Entry ids carry the include path** — ids are reported as the plugin inventory reports them (`include:<row id>`), so a row moved under a group changes its id.
