# Agent Note: The workbench preview renders a Markdown file's YAML front matter as a table

Status: implemented

English | [中文](2026-12-14-workbench-markdown-front-matter-table.zh.md)

## Problem

Selecting a `SKILL.md` in the workbench's file list opened a preview that began with a horizontal rule under one oversized heading. CommonMark has no front matter: the opening `---` is a thematic break, the `key: value` lines are a paragraph, and the closing `---` turns that paragraph into a level-2 setext heading. The `name` and `description` every skill carries — the two facts a reader opens the file for — were the least readable part of the document. Every Markdown file with front matter previewed the same way.

## Decision

- **Front matter is a key/value table above the body, as GitHub's file view shows it.** The preview of the [workspace workbench](../feature/2026-08-28-workspace-workbench.md) splits a document that opens with a `---` line and closes on the next `---` line. When the block parses as a YAML mapping, one row per key sits above the rendered Markdown: the key is the row header, the value beside it. This is what GitHub renders for a `SKILL.md` and for a Jekyll document — one `<th>key</th><td>value</td>` row per key — where its comment renderer produces the rule and heading.
- **Nested maps and lists take GitHub's YAML shape.** A mapping value is a table headed by its keys above one row of values; a list is a one-row table of its items; a scalar is its text, and null an empty cell. The shape recurses, so a list of maps is one row of map tables.
- **Anything else is Markdown.** A first line that is not exactly `---`, a block that never closes, a scalar or a sequence at the top level, or YAML the parser rejects (duplicate keys, tab indentation, an unresolved alias) leaves the whole document to the Markdown renderer unchanged. A document that merely begins with a thematic rule previews as before.
- **The split is a pure helper in `ui-workspace`, and the parse runs in the browser with `js-yaml`.** `splitFrontMatter` lives beside the preview-format helpers, and the package gains `js-yaml` as its first YAML dependency. The block parses under the JSON schema: numbers, booleans, and nulls are typed, and a date or a version stays the text its author wrote (`2021-03-15`, `2.1.0`), which is also how GitHub's table displays them.
- **Only the file preview changes.** The chat Markdown and every other `MarkdownText` consumer keep CommonMark semantics; an assistant message that begins with `---` renders as it did.

## Alternatives considered

- **Strip the block and render only the body** — the static-site-generator answer, and VS Code's preview. Rejected: the front matter carries real information (a skill's trigger description, a document's title and tags), and GitHub, the reference named for this change, keeps it visible.
- **Render the block as a `yaml` code block** — GitLab's choice. Rejected for the same reason: it preserves syntax a reader does not need instead of the facts they do.
- **`yaml` (eemeli) instead of `js-yaml`.** Both are in the tree; the skill loader parses `SKILL.md` with `yaml` on the Host. In this browser bundle `yaml` brings `lib/client.js` to 594 KB against 444 KB with `js-yaml`, in a package marked `startup: critical`, and the two agree on every front matter shape these tests pin. The Host keeps `yaml`; the bundle takes the smaller parser with the schema that needs no date formatting.
- **A hand-written front-matter parser.** Rejected: multi-line `>` and `|` descriptions, nested `metadata` maps, and `allowed-tools` lists are the common shapes in real `SKILL.md` files, and a subset parser would fail silently on exactly the documents people open.
- **Parse on the Host and send the table over the wire.** Rejected: it turns a presentation choice into a `workspace.files.*` contract change and a second read of every Markdown file, while the client already holds the text.

## Consequences

- `ui-workspace`'s client bundle grows from 342 KB to 444 KB raw (72 KB to 94 KB gzip), and `js-yaml` joins the client's inlined third-party code.
- A file with malformed front matter previews as the old rule and heading; the preview does not report that the block is invalid. The skill loader ignores such a file with a warning of its own.
- Detection is as strict as the skill loader's: four dashes, a leading space, or `...` as the closing line is not front matter, and the document renders as Markdown.
- A literal block scalar (`|`) keeps its line breaks in the table and a folded one (`>`) is folded by the parser.
- A number loses its source spelling (`2.0` shows as `2`).

## Testing

- `packages/client/ui-workspace/tests/front-matter.client.spec.ts` pins the split: the mapping and the body, CRLF documents, the first bare `---` line as the close (an indented `---` inside a literal block does not close), and every rejection — a first line that is not `---`, an unclosed block, a scalar, a sequence, a comment-only block, duplicate keys, tab indentation, an unresolved alias.
- `packages/client/ui-workspace/tests/workbench-preview.client.spec.tsx` renders a `SKILL.md` through `WorkbenchPreview` and reads the table: the row headers, a folded description, a nested map as a header-plus-row table, a list as one row, numbers, booleans, null, an empty map and an empty list, a list of maps, a list of lists, and the body's heading after the table with no rule and no level-2 heading. A second case shows six non-front-matter openings render as plain Markdown with no table.
- `apps/web/tests/workspace-workbench.e2e.ts` opens a `SKILL.md` in the real browser, under Grant authentication and replay, and asserts the table's rows, their order above the body, and the absence of a rule or a second-level heading.
