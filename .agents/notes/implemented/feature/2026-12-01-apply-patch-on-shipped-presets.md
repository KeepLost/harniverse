# Agent Note: apply_patch on the three shipped web presets

Status: implemented

English | [中文](2026-12-01-apply-patch-on-shipped-presets.zh.md)

## Problem

`apply_patch` reached this tree in wave 6 behind `applyPatch: false`, and no shipped composition ever turned it on: the `standard`, `code`, and `cordis` agent presets mounted `tool-fs` without the key, so the model edited across files through repeated `edit` calls while the checked multi-file patch tool sat in the package. The upstream `apply-patch-follows-edit` change (wave-9 row 17) resolved an unset `applyPatch` to the resolved `edit` value; here `edit` has no switch and is always registered, so a literal port would have flipped every composition at once and re-recorded every tool-schema snapshot.

## Decision

The `tool-fs` default stays `false`; the three web presets set `applyPatch: true` on their `tool-fs` rows. The capability catalog in `agent-presets` lists `apply_patch` as a config-gated member of the `tool-fs` recipe — visible only under the switch, the way `web_search` and `web_fetch` follow `search` and `fetch` — and a custom member selection compiles its visibility into the row's `applyPatch` key. The tool catalog harvests `tool-fs` with `applyPatch: true` so the schema is documented, and its package note records the harvested branch.

## Alternatives considered

- **Resolve an unset `applyPatch` to `edit` as upstream does.** Equivalent to always-on here; changes every composition, including the examples whose snapshots pin the system prompt.
- **Flip the `tool-fs` default.** The same blast radius through a different door, and it hides which presets want the tool.
- **Leave the tool opt-in per composition only.** That was the state before; the owner's disposition of row 17 chose the shipped presets.

## Consequences

Sessions composed from `standard`, `code`, and `cordis` offer `apply_patch` beside `edit` and carry its guidance section; the `minimal` preset and the examples are unchanged. Stored presets that customized the `tool-fs` member selection keep their own visibility. The exact-catalog e2e of the shipped Web composition (`apps/cli/tests/web-agent-presets.e2e.ts`) and the dist-booting catalog check (`apps/web/tests/shipped-composition.e2e.ts`) pin the new roster.

## Testing

`packages/preset/agent-presets` composition specs cover the gated member, its default visibility under the shipped rows, and the compiled `applyPatch` of a custom selection; the two e2e catalogs above pin the assembled tool lists on the full build; `gen-tool-catalog` regenerated `docs/tool-catalog.md` with the `apply_patch` schema and `verify-tool-catalog` passes. The preset e2e had also rotted on rows absorbed by earlier waves (`chat-manager` waiting for the withheld `webServer`, the hook, peer, queue, and worktree tools, the environment and MCP sections); its roster and sections were brought to the current composition.
