# Agent Note: Coding guidelines adopt four rules from the official core guidelines

Status: implemented

English | [中文](2026-12-08-coding-guidelines.zh.md)

## Problem

This repository stated its rules for code in three places with three scopes: standing orders in the root and package `AGENTS.md` files, bug classes that shipped here in [defensive patterns](../../../../docs/defensive-patterns.md), and review-time checks in the code-review skill. A rule that holds whatever the code does — how a derived value is kept, how a conditional reads, what infrastructure may carry, when layout belongs in CSS — had no home. The official `core-guidelines` holds such rules with stable IDs; the wave-10 survey recorded that this tree has no counterpart, and the owner took its G.4, G.5, G.6 and F.1 as candidates on 2026-12-08.

## Decision

**[`docs/coding-guidelines.md`](../../../../docs/coding-guidelines.md) is the one home for rules that hold across features.** It follows the official document's form — a stable ID, a reason, a compiling bad-and-good pair — and keeps the official IDs, so one citation names the same rule in both trees; only the four adopted rules are listed.

- **G.4** stores only state and computes a derived value with a function; a stored copy needs a measured cost and an owner who updates it at the commit point of its sources.
- **G.5** never nests a conditional expression and keeps its operands literal-level.
- **G.6** keeps a specific consumer's need out of infrastructure. The seam-specific form of the rule — a Service Definition designed for all current consumers — stays in [`packages/AGENTS.md`](../../../../packages/AGENTS.md), and the page points there.
- **F.1** lets CSS lay out and animate before JavaScript measures, and writes a measured style only on change. [`ConversationRoot.tsx`](../../../../packages/client/ui-conversation/src/client/skeleton/ConversationRoot.tsx) is the local case the page names.

**Review applies them; no script does.** The page says so in its introduction. The code-review skill lists the page among its sources of truth, and the [contributor guide](../../../../CONTRIBUTING.md) names it where it lists what to read before a change. The root [`AGENTS.md`](../../../../AGENTS.md) carries the standing order that points at the page: follow it for rules that hold across features, and review says whether each applies.

## Alternatives considered

**Add the rules to `docs/defensive-patterns.md`.** Rejected: that page is bug classes that shipped here, and it stands at 619 of its 640 words.

**State the rules themselves in the root `AGENTS.md`.** Rejected: the documentation standard puts examples and reasons in a linked home, with one to three lines per standing order. The root file carries the pointer, on the owner's approval of the shown draft.

**Enforce G.5 with a lint rule.** Not now: `no-nested-ternary` reports 524 existing lines in `packages/`, `apps/`, `scripts/` and `examples/`; enforcing it is a migration of its own.

**Number the rules afresh.** Rejected: the official IDs keep a citation valid in both trees and make the next absorption a diff of two lists.

## Consequences

- A new rule that holds across features goes on the page; a rule about one feature stays with its owner.
- The page's code blocks compile under `doc-typecheck`, and the English and Chinese pages are a recorded pair.
- The root `AGENTS.md` points at the page with one standing order, so an agent that loads the root file meets the page without reading the contributor guide first.

## Testing

`doc-typecheck` compiles the page's ten blocks; `verify-md-links`, `verify-md-wrap` and `verify-translation-pairing` pass over the page, the contributor guide, the skill and the root `AGENTS.md`. The official text of each rule was read at the frozen pin `da0d984253` for the files ported — `docs/core-guidelines/general.md` and `frontend.md` — and nothing else.

## Related

- [The documentation standard](../../../../docs/AGENTS.md) — the tier taxonomy that placed the page.
- [Defensive patterns](../../../../docs/defensive-patterns.md) — the bug-class rules beside it.
