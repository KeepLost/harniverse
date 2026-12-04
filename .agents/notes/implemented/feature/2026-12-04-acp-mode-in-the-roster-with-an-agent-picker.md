# Agent Note: ACP mode in the shipped roster, with the agent chosen before the session starts

Status: implemented

English | [中文](2026-12-04-acp-mode-in-the-roster-with-an-agent-picker.zh.md)

## Problem

[ACP mode](../architecture/2026-11-27-acp-client-core-and-acp-mode.md) reached a person only as a template to copy by hand into `.agent-presets/acp/` and edit, so the settings page's roster and the new-session chip never showed it. Which external agent a session runs could be changed only with `/acp-agent` after the session existed, and that switch was kept for the life of the harness process: a reopened session went back to the agent it had last talked to. The earlier note declined to ship the preset because it would advertise a mode that fails for anyone without an external agent installed and would change the settings and picker snapshots.

## Decision

**The roster ships ACP mode.** [`apps/cli/config/agent-presets/acp/`](../../../../apps/cli/config/agent-presets/acp/agent.cordis.yml) composes [`agent-acp`](../../../../packages/acp/agent-acp/README.md) with the four known agents — Claude Code, Codex, Gemini CLI, and Google Antigravity — and Claude Code as the agent a session starts on when nobody picks. The template directory is gone; the shipped preset is what a person duplicates in order to author one of their own.

**A preset's rows ask what a session needs, through the roster.** [`dsh-agent-presets`](../../../../packages/preset/agent-presets/README.md#creation-choices) gains a creation-choice seam with three operations. `declareChoice` files a choice under the standing scope of the preset its caller stands in, as an effect of the caller's fiber, and declares nothing from a context outside every preset. `choices(id)` ensures the preset's mount — the rows are what declare — reads every value at the call, and starts no agent, session, or turn. `applyChoices(agentCtx, picks)` refuses a pick that names no declared choice, a value the choice does not offer, or one that cannot start a session, and hands each accepted pick to the declaring row's `apply` while the agent is still unpublished, so a refusal rolls the creation back.

**The row that owns the decision declares it.** `agent-acp` declares the `agent` choice when it drives several agents: one value per entry under `agents`, labelled with a known agent's own name, described by the catalog's `hint`, and offered as available when the subprocess seam resolves the entry's launcher. A row that drives one agent asks nothing.

**The pick is a record in the session log.** `acp/agent` is a log-only event: the creation pick, a later `/acp-agent` switch, or the agent the first turn found in effect. The latest record names the agent the next message runs on, across reopen and restart; a fork inherits the record and none of the bindings.

**The gateway carries the pick and refuses a bad one before publishing.** `session.create` accepts `choices` by choice id and hands them to the roster inside the agent factory's setup, after the mount. `agentPreset.choices` answers what one preset asks, with the preset's trust, under `harniverse.observe`; a refused pick answers `agent-preset-invalid` with the roster's reason and a deployment without a roster answers `agent-preset-not-found`.

**The chip asks and the header says.** [`ui-agent-preset`](../../../../packages/client/ui-agent-preset/README.md#the-question-a-preset-asks) opens a preset's first unanswered choice as a menu over the chip, each value with what it takes to work and an unavailable one visible but not pickable, with the reason; the last answer starts the session. The copy of the shipped `acp` preset comes from the active locale, and a duplicated preset keeps its row's words. `startSession` resolves to how the attempt settled, so a refused start returns to the question with the reason; a request carrying picks never reuses a blank session, because nothing on the wire says which picks a blank one stands on. The roster owns the `presetDetail` projection key and the header label reads it after the preset's name. Neither default-setting surface writes such a preset.

## Alternatives considered

**One shipped preset per agent.** Four more roster cards and no second step, and an agent outside the catalog would still need a hand-written preset; one preset with a question keeps the roster as it was and names every agent it drives in one file.

**An ACP-specific picker and an `acpAgent` field on the create request.** The generic preset UI would come to know one plugin's ids, and the next preset that needs a decision would add its own special case to the gateway. The roster seam costs about the same and keeps each decision with the row that owns it.

**A header field for the pick.** The header is immutable and stored by two persistence backends and a query index, while the choice is not immutable for the session: `/acp-agent` moves it. A log event with latest-wins records both the creation pick and a later switch with one rule.

**Ship the preset without detection.** The earlier objection stands: a mode that fails for everyone without an agent installed. Resolving the launcher and showing the reason answers it as far as a host can know; an adapter download and a sign-in still surface at the first turn.

**Let ACP mode be the default preset.** The plain New Session entries have no second step, and a default that leaves a question unanswered starts a session on an agent nobody chose. A creator that sends no picks — a chat bridge, a tool — starts on the preset's own default, which is the configuration's statement and not an accident.

**Keep the in-memory switch beside the record.** Two notions of one fact would diverge at the first restart; one record serves the creation pick, the command, and the reopened session alike.

## Consequences

ACP mode is on the settings page and in the chip, a session says which agent it runs before its first message, and a switch made at any time survives a restart. The next preset that needs one decision before a session starts declares it through the roster and is asked for it by the same chip, with no gateway or UI change. The cost is a wider roster service, a create request that carries a map, and a read that composes a preset at pick time — the composition creation would perform anyway, a step earlier. Detection is a launcher lookup and says nothing about a download or a sign-in; only the shipped preset's agent copy is translated; the header qualifier is one generic key with one producer. `acp/agent` is additive under the durable-format policy: `SESSION_FORMAT_VERSION` stays `0`, and the persistence catalog and the session-contract digest were regenerated for it. `presetDetail` is a projection key at `stateVersion` 1 and enters no log.

## Required verification

The roster covers a choice offered by its own preset alone, values read afresh at every call, withdrawal with the disposer, nothing declared outside a preset, a duplicate id refused at mount, and every refusal of a pick with no agent published. The row covers its offered values, labels, and availability through a stubbed seam, the record before the first turn and at the first turn, the header label, and the disposal of the declaration; its commands cover a switch kept across a reopen and a fork's inheritance; a real composition through the Loader with the shipped preset covers the single-agent form, the four shipped names offered and the picked one started alone, and an unlaunchable agent refused with no session created. The gateway covers a pick applied before publication, each refusal, the rosterless deployment, and an adopted session left as it stands. The runtime covers picks on the wire, the absence of reuse, and coalescing per set of picks. The chip covers its controller and its menu, the localized copy, a disabled value, the header qualifier, and the refused default. A turn against a real Claude or Codex adapter needs credentials this environment lacks and stays uncovered.
