# Agent Note: Wave-10 third batch (self-owned Markdown math grammar, PTC state-loss reminder)

Status: implemented

English | [中文](2026-12-08-wave10-math-grammar-ptc-state-loss.zh.md)

## Problem

The owner took two design-first rows of the wave-10 menu — row 18 (the self-owned math grammar) and row 5a (the PTC state-loss reminder) — on 2026-12-08. Each upstream commit was opened only for the files ported, at the frozen pin `da0d984253` (dsh 0.2.3-alpha.4).

1. **The settled Markdown grammar read TeX through two dependencies and a compatibility layer** — `micromark-extension-math`, `mdast-util-math` and a 349-line `mathCompatibility.ts` — with rules that disagree with how models write formulas: a display formula ended at its first closing delimiter wherever it sat, amounts and shell variables such as `$5 and $10` could open a formula, and a formula KaTeX cannot parse rendered as an error (official `f254f57694` through `d34d590d4f`, note `self-owned-math-grammar`).
2. **A model was never told that its retained `run_code` environment was gone.** After the worker exited or was forced to terminate, after a sandbox change, or after a fork or cold resume, the next program met a reference error with no earlier word that the variables had to be recreated; the previous result's `; retained variables were cleared` suffix was the only signal (official `aa8992196b` through `9d6a6ff4ca`, guide `ptc-state-loss`).

## Decision

- **Math grammar** (`client/ui-primitives`): `math.ts` is the official file verbatim — one micromark extension with its mdast compiler. Display math (`$$…$$`, `\[…\]`) starts a line, reads ahead in the source for its first closing delimiter before it takes any line, and holds line endings and blank lines like a code fence; `$…$`, `$$…$$` and `\(…\)` within a paragraph are inline math; a `$` beside a letter, digit, backtick, or backslash stays text, so amounts and shell variables stay prose; an opening delimiter without its closing one, and a formula KaTeX cannot parse, stay text. `parse.ts` passes the source to `math(text)` and takes `mathFromMarkdown` from the same file; `render.tsx` takes the `math` and `inlineMath` node types from it. `mathCompatibility.ts`, `mdast-util-math` and `micromark-extension-math` are deleted; the lockfile loses four packages, and the Web vendor list and the third-party notices follow.
- **Reporting a loss** (`ptc-runtime`, `ptc-runtime-node`): `PtcRuntime.reportStateLoss(owner)` emits `ptc-runtime/state-lost` with the provider instance and the exact owner. The Node runtime reports once when a ready retained worker closes to further runs — process exit, forced termination after an unacknowledged stop, policy invalidation, release. A sandbox mode or workspace root change now retires the previous worker and starts a fresh one where this tree refused the run; reuse from another Session is still refused until release.
- **The reminder** (`core/tools`): the registry keeps one retained-program record on the Agent, per provider instance. A loss reported for a provider the Agent ran marks the Agent's next step pending. The registry registers its `agent/pre-step` listener at construction: an entered step proposes one `<system-reminder>` user message (source kind `ptc-mode`) while the Agent can currently call `run_code` and the runtime retains state; a rejected step leaves it pending, and a `session/event` listener clears it once the latest proposed message enters Session history. An Agent whose Session already holds events when the process starts — a resumed or forked Session — is reminded on its first step that offers the program, because its new state owner starts empty; a fork reads one further sentence.

## Alternatives considered

**Keep the compatibility layer beside the official grammar.** Rejected: the official file owns the whole grammar and the layer existed only to patch the dependency's rules; two grammars on one event would disagree where a formula starts.

**Deliver the reminder through the tool result, as before.** Rejected: the suffix reaches the model one step after the loss and says nothing before the first program of a resumed or forked Session; the official reminder is model-visible input written to the Session on the step that needs it.

**Release the retained environment when `workspace-root/change` arrives and no call is active** (official `2d4fe593c3`). Not carried: no package in this tree appends that event. The retirement on the next run covers a changed policy, and the reminder follows the loss it reports.

**Register the reminder listener when the `run_code` transport is first built.** Rejected by its own test: the transport is built lazily by a presentation view, so a resumed Agent that had not called `run_code` yet was never reminded.

**Listen for the written reminder on the Agent scope alone**, as the official registry does. Rejected by this tree's dispatch: the session store dispatches `session/event` through the session's carrier, which admits untagged listeners and the scope a Session was created under; an Agent's Session is created by the agent loop outside the Agent scope. The listener is registered on the Agent scope with `global: true`, so it leaves with the Agent and still sees the event.

## Consequences

- The reminder is model-visible and logged. Its text is fixed: `This session has a fresh persistent PTC environment for `run_code`. Recreate variables and object handles before using them. Check files and completed external actions before repeating work.`, with ` The parent session has its own environment.` appended for a fork.
- Every resumed or forked Session receives the reminder once per process start on its first step that offers `run_code`, whether or not the model had used retained state, as officially.
- A display formula keeps its own leading and trailing whitespace in the TeX source; a formula KaTeX cannot parse stays text instead of the error arm, which remains for a `math` fence.
- Two Markdown DOM fixtures were re-recorded for these two changes.

## Testing

`client/ui-primitives`: the official grammar spec is ported (164 cases) beside the official render tests; the package suite is 936 tests. `ptc-runtime-node`: the cooperative stop cases assert no loss, the forced ones one loss with the owner, an idle process failure and a failed cleanup report the owner once, and a mode or root change retires the worker and starts empty; `ptc-runtime`: the service seam asserts the event's provider and owner through the service proxy. `core/tools`: a loss is delivered once for the owning provider and Agent and survives another provider's loss, another owner's loss, unrelated events, a rejected step, and an earlier proposal; a resumed and a forked Agent are reminded on the first step that offers the program; the reminder waits while the Agent cannot see `run_code` and while the runtime retains no state. Through the real agent loop (`core/agent-loop`, a scripted model, the registry in `code` mode, a state-retaining runtime, and a persisted Session for the resumed case), a loss is told on the next step and logged once with its source kind, a fresh Session is never reminded, and a resumed Agent is told on its first step. The official parse-work bound is ten seconds per opener instead of three: coverage instrumentation took the heaviest opener to 3.5 seconds here and a slow macOS runner to 2.9, where a parser that rescans the document per opener takes minutes. `typecheck`, the type-aware lint on the changed files, and the changed sources at 100 % per file. CI owns the exhaustive lanes.

## Related

[The wave-10 second batch](../bug-fix/2026-12-07-wave10-dispatch-runtime-ci-batch.md) ported the child-side containment of PTC async failures; [the incremental renderer note](2026-08-06-web-markdown-incremental-ast-renderer.md) owns the two Markdown grammars; [the assistant Markdown note](../feature/2026-07-23-web-assistant-markdown.md) owns the settled math rendering.
