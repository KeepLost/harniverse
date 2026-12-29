# Agent Note: Direct delegation parameters and policy admission for subagents

Status: implemented

English | [中文](2026-12-29-subagent-delegation-parameters.zh.md)

## Problem

A Child Profile was the only way to shape a child, so a one-off delegation needed a named Profile first, and the `subagent` tool accepted only a description, a prompt, a wait mode, and a Profile id. A Profile froze its directory when it was defined, had to keep it inside the parent's cwd, knew no sandbox mode, and copied only the parent's explicit sandbox override — a child of a parent running `read-only` by deployment default logged nothing and followed whatever default it later ran under. Directory authority was lexical only: no rule tied a child's mode and directory to what the delegating parent holds.

## Decision

**Unified input.** `ChildDelegationParams` names the eight Profile fields that suit one delegation: `workspaceCwd`, `sandboxMode`, `tools`, `skills`, `mcpServerIds`, `supervisionMode`, `maxDepth`, and `maxTokens`. The `subagent` tool accepts them under the Profile's own argument names, and only for a provider that declares `supportsChildProfile`, so external-agent providers keep their schema. Model routing, child-profile grants, and scheduler priority stay Profile-only; per-call model choice remains rejected by the [control-tools decision](../architecture/2026-12-13-subagent-control-tools-and-the-session-split.md).

**Per-field resolution at delegation.** `resolveChildDelegation(parent, profile, params)` takes each field from the call, else from the named Profile, else from the parent's own value. A call that passes parameters without naming a Profile gets the per-call `adhoc` Profile built from the parent's grant: the configured provider and the parent's model route. The default grant mirrors the parent — its visible Tools, its Skills through `skills.snapshot({ scope: parent })`, its MCP servers derived from its tool names, and its effective directory — so an omitted field inherits instead of granting nothing.

**Admission against the parent's standing policy.** `assertChildAdmission` runs in both service entry points, `start` and `startContinuable`, so no caller bypasses it. A read-only parent delegates read-only children only. A `workspace-write` parent delegates `workspace-write` children inside its own resolved root, or read-only children anywhere. A `danger-full-access` parent delegates every mode and directory. Read-only children may work anywhere because they cannot write anywhere. The directory must exist and be enterable. The admission runs at creation only: resume and continuation never re-admit, which is what fixes the child's permission at creation.

**Effective mode inheritance.** `captureDelegatedPolicyOverrides` seeds the child with the Profile's requested mode, else the parent's effective mode — its override or the deployment default it runs under — so the child's log always owns the snapshot. This extends the [policy-inheritance decision](2026-07-25-subagent-policy-inheritance.md), which copied the explicit override alone. The child's header cwd is the Profile's directory, else the parent's effective directory.

**Profiles.** `sandbox_mode` joins `subagent_profile_define`; `workspace_cwd` accepts an absolute path or one relative to the parent's effective directory, and the admission judges where it lands. An omitted mode stays absent on the stored Profile and is decided at each delegation, so a parent's later switch is honored the next time it delegates.

## Alternatives considered

**A second request channel beside `childProfile`.** Continuation, the durable descriptor, cold resume, and child setup would each grow a second path. One merged Profile reuses them all.

**Keep copying only the explicit override.** A child of a parent that runs `read-only` by deployment default logged nothing; the design asks for the effective value. Rejected.

**Enumerate the parent's Skills and MCP servers at Profile-definition time only.** The parent's vocabulary can change between definition and delegation; the grant binds once per parent and each resolution narrows it. Rejected.

**Lexical directory validation alone.** "Any available directory" has to exist. Rejected.

**Register the per-call Profile in the parent's namespace.** It would pollute `subagent_profile_list` with entries the model never named. Rejected.

## Consequences

Profile-capable providers — spawn and fork — carry eight more optional parameters on the `subagent` schema; ACP and the other external-agent providers are unchanged. A stored Profile that omitted `skills` or `mcp_server_ids` now inherits the parent's set where it granted none before, a widening limited to compositions that enabled the Profile tools. Every child of a composed sandbox policy now logs a `sandbox/mode` event with `source: 'delegation'`, including children of unswitched parents, so the keyless snapshots were refreshed. The child's mode is fixed at delegation even when it equals the deployment default of the moment; a later change of that default does not reach a resumed child.

## Testing

`packages/subagent/subagent/tests/profile.spec.ts` pins the admission rule for every parent mode, the grant-root bound without a policy, the per-field merge over a named and an `adhoc` Profile, and the existing-directory requirement. `packages/subagent/tool-subagent/tests/delegation-params.spec.ts` drives the real tool: the advertised schema per provider, the resolved Profile handed to the provider, the merge over a named Profile, each admission refusal before any child starts, and argument validation. `continuation-inheritance.spec.ts` and the in-process driver suite pin the seeded `sandbox/mode` event for spawn and fork children of an unswitched parent. `examples/headless-agent/tests/subagent-inheritance.snapshot.ts` and the ACP child-schema scenarios pin the assembled behavior.
