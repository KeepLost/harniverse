# Agent Note: plugin citations from the composer @ menu

Status: implemented

English | [中文](2026-12-01-plugin-citations.zh.md)

## Problem

The official `@` menu lists installed bundles and lets a message cite one as a source, so the model learns which rows the plugin mounts before acting on a request about it. That half rides the plugin-manager, a standing rejection here, and our tree ships a different inventory: the read-only Loader projection behind the Plugins settings page, with no bundle notion, version, title, or package directory. Our `ui-reference` source offered files and sessions only.

## Decision

`plugin-reference` (`ctx.pluginReferenceResolver`) is the minimal half without the manager:

- **Grammar.** A citation is `@[label](dsh-plugin:<package>)` with the bare npm package name as the payload; a mention whose payload is not a package name is ordinary text, and the bare scheme alone is never a citation.
- **Roster.** `candidates` lists every package-shaped module name the Loader mounts, once, ordered by label, with the entry ids as the second line; `candidateLimit` (20) bounds a query. The projection is the same one `host/plugin-inventory` shows.
- **Expansion.** A prepended `agent/pre-step` listener runs after the downstream decision: a rejection passes through; a citing user message gains one read-only context message ahead of it — tag-safe JSON of the cited packages' Loader rows (`entryId`, `enabled`, `fiberPhase`; at most 12 per package) or `not loaded in this composition` — and its text keeps readable `@label` spans. `maxReferences` (8) bounds the citations; the rest are counted in the context. The durable `plugin-reference` source records the citations, so the model-visible context is reconstructable from the log.
- **Menu.** `ui-reference` gains a third domain, after files and sessions: plugin picks insert the canonical mention as the atomic reference; quoted path queries keep it out of the flow, and each domain degrades independently.

## Alternatives considered

- **Absorb the plugin-manager half.** Runtime install, enable, and configuration contradict stable preset compositions; the standing rejection stands.
- **List bundles as upstream does.** This tree's inventory knows Loader rows, not bundles; a bundle layer would be built only to list it.
- **Append the context after the user message and keep the mention text verbatim, as upstream does.** Our `session-reference` rewrites the mention to a readable span and prepends the context; one convention inside the tree beats fidelity to upstream here.
- **Include package directories and README paths.** The Loader exposes no package resolution to plugins; the context names the package and its rows and stops there.

## Consequences

A user can cite any loaded plugin by name; the model sees which rows it mounts and whether they are enabled and active, without configuration values or package files. Entry ids carry the include path (`include:<row id>`), as the Plugins page shows them. The client `ui-reference` package now depends on `plugin-reference` for the candidate type and the Remote.

## Testing

RED first for the grammar, the roster, the truncation, the pre-step expansion (admission, rejection, non-user messages, non-text blocks, the citation limit), and the menu domain, then GREEN: `plugin-reference` 2 files / 13 tests over a real Loader composition (resolver row, dummy plugin rows, a group, the agent registry) plus a built-exports e2e over the generated Typert artifacts; `ui-reference` 12; per-file 100 % coverage with 100 % thresholds on both packages' changed sources; the repo-wide typecheck, build, changed-file lint, knip, and every documentation and static gate run individually, including the cordis catalog, the client catalog, and the type-equiv manifest for the new subsystem page.
