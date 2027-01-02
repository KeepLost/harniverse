/**
 * Agent presets: each session composes its model-facing plugin set from one
 * preset `cordis.yml`, mounted ONCE per preset under a standing scope and
 * joined by every agent that names it.
 *
 * The standing mount is what makes a preset one composition rather than one
 * per session: its plugin instances, tool registrations, prompt sections, and
 * projection units exist exactly once, keyed per session inside the plugins
 * themselves (they predate presets and were written for a shared world). An
 * agent joins by having its scope key parented to the mount's
 * ({@link bindScopeParent}), which makes the mount's registrations visible to
 * that agent's views and the mount's listeners receive that agent's events —
 * and a host reader with no agent at all (a cold transcript read) resolves
 * the same standing registrations by preset id.
 *
 * This package owns the preset vocabulary, filesystem discovery, and the
 * guarded standing mount. It does not decide when an agent is created — the
 * agent factory's `setup(agentCtx)` hook is the one supported call site,
 * because only there is the join installed while the agent is still
 * unpublished, so a rejected composition rolls the whole creation back.
 * @module @deepseek-ai/dsh-agent-presets
 */

import { stat } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import type { CapabilityCatalogEntry, CapabilityRuntimeEntry } from '@deepseek-ai/dsh-capabilities'
import z from '@deepseek-ai/schemastery'
import { bindScopeParent, createScope, scopeOf, type Scope, type ScopeKey } from '@deepseek-ai/dsh-scope'
// Type-only: resolves the `agent/created` lifecycle event this service watches,
// and the `Agent` a creation choice is applied to.
import type { Agent } from '@deepseek-ai/dsh-agent'
import { settingsNamespace, type SettingsScope, type default as SettingsService } from '@deepseek-ai/dsh-settings'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { discoverPresets, USER_PRESET_DIR } from './discovery.ts'
import { copyComposition, deleteComposition, readComposition } from './authoring.ts'
import { mountPreset, serviceForAgent, standingMountFor } from './mount.ts'
import { PresetExistsError } from './authoring.ts'
import {
  PresetChoiceValueError, UnknownPresetChoiceError,
  type AgentPresetChoice, type AgentPresetChoices, type AgentPresetChoiceView,
} from './choices.ts'
import { PresetMountError, UnknownPresetError, type AgentPreset, type Config, type PresetRoot } from './preset.ts'
import {
  compositionCatalog as readCompositionCatalog,
  compositionFiles,
  compositionSource,
  compositionPatches,
  type PresetCompositionCatalog,
} from './composition.ts'
import type {} from './types.ts'

/** Settings namespace carrying the user's chosen default preset. */
export const SETTINGS_NAMESPACE = 'agent-presets'

/** The user-writable slice of this plugin's config. */
export interface AgentPresetSettings {
  /** Preset mounted when a session names none. */
  default?: string
}

/** Runtime schema for the user-writable slice. */
export const AgentPresetSettingsSchema: z<AgentPresetSettings> = z.object({
  default: z.string(),
})

export { COMPOSITION_FILE, discoverPresets, scanRoot } from './discovery.ts'
export {
  METADATA_FILE, readPresetMetadata, renderPresetMetadata, type PresetMetadata,
} from './metadata.ts'
export {
  auditRows, leakedServices, livePresetMounts, mountPreset, serviceForAgent, standingMountFor,
  type JoinedPresetMount, type PresetMount,
} from './mount.ts'
export {
  copyComposition, deleteComposition, InvalidPresetIdError, PresetExistsError,
  PresetNotWritableError, readComposition, writableRoot,
} from './authoring.ts'
export { resolveSessionProfile, type PresetBearingSession } from './session.ts'
export { compositionCatalog, compositionPatches, type PresetCompositionCatalog } from './composition.ts'
export { PresetMountError, UnknownPresetError } from './preset.ts'
export type { AgentPreset, Config, PresetRoot, PresetTrust } from './preset.ts'
export {
  PresetChoiceValueError, UnknownPresetChoiceError,
  type AgentPresetChoice, type AgentPresetChoiceValue, type AgentPresetChoiceView, type AgentPresetChoices,
} from './choices.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentPresets: AgentPresets
  }
}

/**
 * Registry over the deployment's agent presets.
 *
 * Discovery is unmemoized: `list()` and `resolve()` re-read the roots on every
 * call so a preset authored while the process runs is visible immediately,
 * and a preset deleted underneath a picker disappears from the next read.
 */
export class AgentPresets extends Service {
  static inject = ['loader']

  /** Runtime schema for the preset roster. */
  static Config = z.object({
    default: z.string().required(),
    roots: z.array(z.object({
      path: z.string().required(),
      trust: z.union(['system', 'user'] as const).default('user'),
    })).default([]),
    includeUserRoot: z.boolean().default(true),
  }) as z<Config>

  /**
   * The roots discovery and authoring actually scan: every configured root in
   * order, then the harness-home user root unless `includeUserRoot` is false.
   *
   * Derived once, because a root set that changed between `list()` and the
   * `copy()` acting on its answer would author into a directory the caller
   * never saw. Appending rather than prepending keeps an earlier configured
   * root winning a duplicate id, so a shipped preset still shadows a
   * locally authored directory that claimed its name.
   */
  private readonly resolvedRoots: readonly PresetRoot[]

  /**
   * The user layer over `config.default`, present only while a settings
   * provider is composed. Held rather than snapshotted so a hot-reloaded
   * document takes effect without a restart.
   */
  private settings: SettingsScope<AgentPresetSettings> | undefined

  /**
   * The settings service behind {@link settings}, held for the one write this
   * service makes: clearing a user default it has just deleted.
   */
  private settingsService: SettingsService | undefined

  /**
   * The service's own untraced context. Methods invoked through the traceable
   * proxy see `this.ctx` rebound to the CALLER's context, which carries a
   * shadow; a subtree minted from it resolves every service through that
   * shadow's fiber instead of each entry's own inject store, so preset rows
   * would fail on the very services they declare. Standing mounts must hang
   * off the untraced original (the `jobs-local` selfCtx precedent).
   */
  private readonly selfCtx: Context

  /** Last discovered roster and composition-file identity. */
  private rosterSignature: string | undefined

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'agentPresets')
    this.selfCtx = ctx
    this.resolvedRoots = config.includeUserRoot
      ? [...config.roots, { path: dshHomePath(USER_PRESET_DIR), trust: 'user' }]
      : [...config.roots]
    // Deliberately not `installSettingsSection`: that helper exists to re-judge
    // what a consumer DERIVED from the source — memoized resolutions,
    // registration-level facts — across attach, detach, and change. Nothing
    // here is derived. `defaultId` reads through on every call, so both of its
    // hooks would be no-ops and the source thunk would restate this field.
    ctx.inject(['settings'], (settingsCtx) => {
      this.settings = settingsCtx.settings.register(
        settingsNamespace(SETTINGS_NAMESPACE),
        AgentPresetSettingsSchema,
        { base: { default: config.default } },
      )
      this.settingsService = settingsCtx.settings
      settingsCtx.effect(() => () => {
        this.settings = undefined
        this.settingsService = undefined
      }, 'agentPresets.settings()')
    })

    // Advisory, not fatal: a synchronous `agent/created` listener that throws
    // VETOES publication, and this service must not, because composing an agent
    // outside the roster is legal — `recompose` binds exactly such a bare agent
    // below, and the ACP, SDK-server, and headless entry points all create one.
    // The invariant companion is the check that fails loud, at assembly. Why an
    // unjoined agent matters at all has one home: the [Agent
    // Note](../../../../.agents/notes/implemented/architecture/2026-08-10-host-plane-ownership-after-presets.md).
    //
    // Known false positive: a session created bare and bound later by
    // `recompose` is warned about once, before its first bind. No shipped flow
    // does that today — the Web surface mounts in `setup` and children join
    // through `composeFrom` before publication.
    ctx.on('agent/created', ({ agent }) => {
      if (this.resolvedRoots.length === 0) return
      if (this.composedPreset(agent.ctx) !== undefined) return
      ctx.logger.warn(
        `agent "${agent.id}" was published without joining an agent preset; `
        + 'its tools, prompt sections, and skill catalog resolve against the empty global layer '
        + '(join through AgentPresets.mount() or composeFrom() in the agent factory setup)',
      )
    })

  }

  /**
   * The preset id mounted when a caller names none.
   *
   * Read per call rather than cached: the settings document is hot-reloaded, so
   * changing the default takes effect on the next session created and leaves
   * every running session on the preset it was composed from.
   */
  get defaultId(): string {
    return this.settings?.get().default ?? this.config.default
  }

  /**
   * Every preset the configured roots currently supply.
   * @returns the presets, first-root-wins per id.
   */
  async list(): Promise<AgentPreset[]> {
    const presets = await discoverPresets(this.resolvedRoots)
    const signature = await discoveredRosterSignature(presets)
    if (signature !== this.rosterSignature) {
      this.rosterSignature = signature
      this.notifyChange()
    }
    return presets
  }

  /**
   * Resolve one preset by id.
   *
   * A broken preset resolves — deleting one, reading one, and reporting one
   * all need the row — and the mounting paths refuse it AFTER resolution
   * through {@link resolveMountable}.
   * @param id - the preset id, or `undefined` for {@link defaultId}.
   * @returns the resolved preset.
   * @throws when no configured root supplies that id.
   */
  async resolve(id?: string): Promise<AgentPreset> {
    const wanted = id ?? this.defaultId
    const presets = await this.list()
    const found = presets.find(preset => preset.id === wanted)
    if (found === undefined) {
      throw new UnknownPresetError(wanted, presets.map(preset => preset.id))
    }
    return found
  }

  /**
   * Resolve one preset that is about to compose an agent, refusing a broken
   * one with its discovery-reported reason. Failing here rather than inside
   * the loader keeps the answer the same for every unloadable shape — ghost
   * directory, unparsable YAML, rowless list — and spends no mount attempt
   * on a composition discovery already read as unusable.
   * @param id - the preset id, or `undefined` for {@link defaultId}.
   * @returns the resolved, mountable preset.
   * @throws when the preset is unknown or discovery reports it broken.
   */
  private async resolveMountable(id?: string): Promise<AgentPreset> {
    const preset = await this.resolve(id)
    if (preset.broken !== undefined) {
      throw new PresetMountError(preset.id, preset.broken)
    }
    return preset
  }

  /**
   * Standing mounts by preset id, single-flight so two agents racing the
   * first use of one preset share one composition. A settled failure is
   * removed so a later session retries a preset whose file has been fixed; a
   * settled success serves until the composition FILE visibly changes — each
   * generation records its file stamp, and a stale stamp starts the next
   * generation for sessions created afterwards. Sessions already joined keep
   * the generation they run on; a superseded one is never disposed while the
   * process lives (reclaimed only by whole-tree teardown), so editing files
   * is bounded by how often compositions change, not by session count.
   */
  private readonly standing = new Map<string, Promise<StandingMount>>()
  private readonly generations = new Map<string, number>()

  /**
   * Creation choices by the standing scope key they were declared in, in
   * declaration order. Keyed by scope rather than by preset id because a row
   * declares from its context, and a superseded generation's declarations
   * must not answer for the generation that replaced them.
   */
  private readonly choiceDeclarations = new Map<ScopeKey, AgentPresetChoice[]>()

  /** The preset each standing scope key was mounted for, for the messages this service words. */
  private readonly presetOfKey = new Map<ScopeKey, string>()

  /**
   * The preset id of every standing scope key whose mount has settled, so a
   * synchronous join can tell a composed generation from one still mounting
   * or one that failed. Weak: a superseded generation stays a valid join
   * target for as long as it lives, and is forgotten when it is gone.
   */
  private readonly settledKeys = new WeakMap<ScopeKey, string>()

  /**
   * Compose one agent from a preset: ensure the preset's standing mount, then
   * parent the agent's scope key to it so the mount's registrations and
   * listeners cover this agent.
   *
   * Call from the agent factory's `setup(agentCtx)`; a rejection there rolls
   * the agent creation back, so a broken preset never yields a half-composed
   * session.
   * @param agentCtx - the agent's scope context.
   * @param id - the preset id, or `undefined` for {@link defaultId}.
   * @returns the preset that was composed, for the caller to record.
   * @throws when the preset is unknown or its composition is unusable.
   */
  async mount(agentCtx: Context, id?: string): Promise<AgentPreset> {
    const agentKey = scopeOf(agentCtx)
    if (agentKey === undefined) {
      throw new Error('agent-presets: refusing to compose an unscoped context; the scope key is what joins an agent to its preset')
    }
    const preset = await this.resolveMountable(id)
    const standing = await this.ensureStanding(preset)
    bindScopeParent(agentKey, standing.key)
    return preset
  }

  /**
   * Join one agent to the SAME standing composition another already runs on.
   *
   * This is how a child agent inherits its parent's capabilities. It is a bind,
   * not a mount: the parent's generation is already composed, so the child gets
   * that exact instance — the same plugin objects, the same tool registrations,
   * the same prompt sections. Re-resolving the parent's preset by id instead
   * would re-read the roster, and a composition file edited since the parent
   * started would hand the child a DIFFERENT generation than the one its
   * parent's history was produced under (and a preset deleted since would fail
   * the child outright while its parent keeps running).
   *
   * Synchronous, and with no composition failure mode of its own — it reads no
   * roster, mounts nothing, and touches no file — which is what lets a child
   * creation window use it: the two in-process subagent drivers compose their
   * children inside a synchronous `setup`. It still rejects a caller error, as
   * the `@throws` below record.
   *
   * A parent that joined no preset — a rosterless deployment — yields no join
   * and no error: there, the model-facing rows sit in the host composition and
   * the child already sees them through the global layer.
   * @param agentCtx - the joining agent's scope context.
   * @param parentCtx - the scope context of the agent whose composition to join.
   * @returns the preset id joined, or undefined when the parent joined none.
   * @throws when `agentCtx` carries no scope, or has already joined a preset.
   */
  composeFrom(agentCtx: Context, parentCtx: Context): string | undefined {
    const agentKey = scopeOf(agentCtx)
    if (agentKey === undefined) {
      throw new Error('agent-presets: refusing to compose an unscoped context; the scope key is what joins an agent to its preset')
    }
    const standing = standingMountFor(parentCtx)
    if (standing === undefined) return undefined
    bindScopeParent(agentKey, standing.key)
    return standing.presetId
  }

  /**
   * Join one agent to the standing composition {@link standingKeyFor} handed
   * out, synchronously.
   *
   * A delegation that runs its child on another preset than its parent's
   * cannot await inside the child's creation window, where a join must be
   * installed. The caller therefore ensures the mount first — `await
   * standingKeyFor(id)` — and binds to that exact generation here: the same
   * plugin instances, tool registrations, and prompt sections every other
   * agent on that generation runs on, and nothing mounted anew.
   *
   * Only a key whose mount has settled is accepted. One from a mount still in
   * flight would publish the agent before its composition exists, and one
   * from a mount that failed would publish it on an empty scope.
   * @param agentCtx - the joining agent's scope context.
   * @param key - the standing scope key an awaited {@link standingKeyFor} returned.
   * @returns the preset id joined, for the caller to record.
   * @throws when `agentCtx` carries no scope, when `key` is not the key of a
   *   settled standing mount, or when the agent already joined a preset.
   */
  joinStanding(agentCtx: Context, key: ScopeKey): string {
    const agentKey = scopeOf(agentCtx)
    if (agentKey === undefined) {
      throw new Error('agent-presets: refusing to compose an unscoped context; the scope key is what joins an agent to its preset')
    }
    const presetId = this.settledKeys.get(key)
    if (presetId === undefined) {
      throw new Error('agent-presets: refusing to join a scope key that is not a settled standing mount; await standingKeyFor(id) before the creation window')
    }
    bindScopeParent(agentKey, key)
    return presetId
  }

  /**
   * The preset one live agent runs on.
   *
   * Read from the live scope chain rather than from the session, so it answers
   * for an agent whose session has not recorded a preset yet — a child agent
   * whose durable header is being built from its parent's composition.
   * @param agentCtx - the agent's scope context.
   * @returns the preset id, or undefined when the agent joined none.
   */
  composedPreset(agentCtx: Context): string | undefined {
    return standingMountFor(agentCtx)?.presetId
  }

  /**
   * The roots this roster scans, which is not `config.roots`: it is every
   * configured root in order, then the harness-home user root unless
   * `includeUserRoot` is false. Read this — not the config field — to answer
   * whether a roster is composed at all, so one derivation decides it.
   */
  get roots(): readonly PresetRoot[] {
    return this.resolvedRoots
  }

  /** Whether this deployment has a root locally authored presets go to. */
  get authorable(): boolean {
    return this.resolvedRoots.some(root => root.trust === 'user')
  }

  /**
   * Read one preset's composition text.
   * @param id - the preset id.
   * @returns the composition exactly as stored.
   * @throws when no configured root supplies that id.
   */
  async read(id: string): Promise<string> {
    return await readComposition(await this.resolve(id))
  }

  /**
   * Create a locally authored preset by copying an existing one whole.
   *
   * Copy is the only authoring write. Composition text never crosses this
   * seam: the source is named by id and its directory is copied as it stands,
   * so the copy is exactly as loadable as its source and authoring grants no
   * capability the roster did not already carry. The copy is NOT mounted to
   * validate — a source that mounts today yields a copy that mounts today.
   * @param from - the preset the copy starts from; shipped presets are the
   * primary source, so any trust is accepted.
   * @param id - the new preset's id, which becomes its directory name.
   * @param name - display name for the copy; absent falls back to the id.
   * @throws when the source is unknown, the id is unusable or already taken,
   * or the deployment configures no writable root.
   */
  async copy(from: string, id: string, name?: string): Promise<void> {
    const source = await this.resolve(from)
    // The roster check refuses ids any root supplies — shipped ones included,
    // since a user directory named like a shipped preset is shadowed by it.
    // The disk check inside copyComposition only sees the writable root.
    if ((await this.list()).some(preset => preset.id === id)) {
      throw new PresetExistsError(id)
    }
    await copyComposition(this.resolvedRoots, source, id, name)
    // A settled mount under this id can only be stale (its preset was deleted
    // from disk outside `remove`); the new preset must not inherit it. Every
    // session already joined keeps the generation it runs on regardless.
    this.standing.delete(id)
    await this.list()
  }

  /**
   * Delete a locally authored preset.
   * @param id - the preset id.
   * @throws when the preset is unknown or ships with the deployment.
   */
  async remove(id: string): Promise<void> {
    await deleteComposition(this.resolvedRoots, await this.resolve(id))
    // Sessions on the deleted preset keep their standing mount; only new
    // sessions see the roster without it.
    this.standing.delete(id)
    await this.list()
    // Storing a default that does not exist YET is deliberate — the roster is a
    // live directory, so a name absent now may exist by the time a session asks
    // for it, and `resolve` reports it then. A default this call just deleted is
    // not that case: nothing will ever supply it again, and left in place every
    // session created without an explicit pick would fail to start. Clearing it
    // exposes the deployment's own default underneath, which is the layering.
    if (this.settings?.get().default !== id) return
    await this.settingsService?.mutate(
      settingsNamespace(SETTINGS_NAMESPACE),
      [{ op: 'unset', path: ['default'] }],
    )
  }

  /**
   * One agent's instance of a service its preset mounted.
   *
   * A preset publishes services behind `isolate` realms, which are invisible
   * outside the group that declares them — including to the host. This is how a
   * caller holding the agent reads one anyway: a request that is ABOUT a
   * session but arrives from outside it, which is every browser RPC.
   *
   * Read addressing only. A host row that `inject`s a service cannot use this,
   * because injection resolves before any session exists and has no agent to
   * key by; such a service belongs on the host plane instead.
   * @param agent - the agent whose composition to look inside.
   * @param name - the service name as the preset's rows resolve it.
   * @returns the agent's instance, or undefined when its preset mounts none.
   */
  serviceFor<K extends string & keyof Context>(agent: { ctx: Context }, name: K): Context[K] | undefined {
    return serviceForAgent(this.ctx, agent, name)
  }

  /**
   * Read native assembly recipes without mounting any Profile.
   * @param id - target Profile whose source rows provide native defaults; omission builds global defaults.
   * @returns deployment-wide descriptors plus Host-only native rows for generation compilation.
   */
  async capabilityCatalog(id?: string): Promise<PresetCompositionCatalog> {
    if (id !== undefined) await this.resolve(id)
    return readCompositionCatalog(await this.list(), id)
  }

  /**
   * Runtime assembly captured by the immutable generation one Agent joined.
   * @param agentCtx - scoped context of the Agent whose standing generation is inspected.
   * @returns immutable generation identity and assembly results, or undefined for a bare Agent.
   */
  compositionRuntime(agentCtx: Context): {
    readonly agentProfile: string
    readonly generation?: string
    readonly capabilities: readonly CapabilityRuntimeEntry[]
  } | undefined {
    const mount = standingMountFor(agentCtx)
    if (mount === undefined) return undefined
    return {
      agentProfile: mount.presetId,
      ...mount.generation === undefined ? {} : { generation: mount.generation },
      capabilities: mount.capabilities ?? [],
    }
  }

  /**
   * The standing scope key of one preset, for a host reader with no agent.
   *
   * A cold transcript read resolves tool presenters against the composition
   * the session recorded, and the standing mount makes that possible without
   * resuming anything: ensuring the mount composes plugins but starts no
   * agent, no session, and no turn.
   * @param id - the preset id, or `undefined` for {@link defaultId}.
   * @returns the standing scope key readers pass as a registry view scope.
   * @throws when the preset is unknown or its composition is unusable.
   */
  async   standingKeyFor(id?: string): Promise<ScopeKey> {
    const preset = await this.resolveMountable(id)
    return (await this.ensureStanding(preset)).key
  }

  /**
   * The creation choices one preset's rows declare, with their values read.
   *
   * Ensuring the standing mount is what composes the rows that declare, and
   * starts no agent, session, or turn — the same stance as
   * {@link standingKeyFor}. Values are read on every call, so what a picker
   * offers follows the host as it stands.
   * @param id - the preset id, or `undefined` for {@link defaultId}.
   * @returns the choices in declaration order; empty for a preset that asks nothing more.
   * @throws when the preset is unknown or its composition is unusable.
   */
  async choices(id?: string): Promise<readonly AgentPresetChoiceView[]> {
    const preset = await this.resolveMountable(id)
    const { key } = await this.ensureStanding(preset)
    return Promise.all((this.choiceDeclarations.get(key) ?? []).map(async (choice) => {
      const values = await choice.values()
      return {
        id: choice.id,
        label: choice.label,
        ...choice.default === undefined ? {} : { default: choice.default },
        values,
      }
    }))
  }

  /**
   * Declare one creation choice for the preset the caller stands in.
   *
   * A preset row calls this from its own context, so the choice is filed
   * under that preset's standing scope and offered for that preset alone. A
   * row the deployment composes outside every preset declares nothing — there
   * is no preset to offer the choice for — and gets a disposer that does
   * nothing. One preset declares each choice id once.
   * @param choice - the choice, the values it offers, and where a pick is recorded.
   * @returns the disposer that withdraws the declaration.
   * @throws when the id is declared for the caller's preset already.
   */
  declareChoice(choice: AgentPresetChoice): () => void {
    const ctx = this.ctx
    const key = scopeOf(ctx)
    if (key === undefined) return () => {}
    const dispose = ctx.effect(function* (this: AgentPresets) {
      const declared = this.choiceDeclarations.get(key) ?? []
      if (declared.some(existing => existing.id === choice.id)) {
        throw new Error(`agent-presets: choice "${choice.id}" is already declared for preset "${this.presetOfKey.get(key) ?? 'this scope'}"; one preset declares each choice once`)
      }
      this.choiceDeclarations.set(key, declared)
      declared.push(choice)
      yield () => {
        declared.splice(declared.indexOf(choice), 1)
        if (declared.length === 0) this.choiceDeclarations.delete(key)
      }
    }.bind(this), 'agentPresets.declareChoice()')
    return () => void dispose()
  }

  /**
   * Hand the person's picks to the rows that declared them, for one agent
   * just composed from its preset.
   *
   * Call from the agent factory's `setup(agentCtx)`, after {@link mount}: a
   * pick that names no declared choice, a value the choice does not offer, or
   * one that cannot start a session fails right there, so no session is
   * published half-decided. A request that names nothing reaches no row, and
   * each declaring row keeps the value it stands on.
   * @param agentCtx - the agent's scope context, already mounted on its preset.
   * @param picks - the person's picks, by choice id.
   * @throws when a pick names no declared choice, an unoffered value, or an
   *   unavailable one — or when the context carries no agent to record it for.
   */
  async applyChoices(agentCtx: Context, picks: AgentPresetChoices): Promise<void> {
    const entries = Object.entries(picks)
    if (entries.length === 0) return
    const standing = standingMountFor(agentCtx)
    const presetId = standing?.presetId ?? 'none'
    const declared = standing === undefined ? [] : this.choiceDeclarations.get(standing.key) ?? []
    for (const [choiceId, value] of entries) {
      const choice = declared.find(candidate => candidate.id === choiceId)
      if (choice === undefined) throw new UnknownPresetChoiceError(presetId, choiceId, declared.map(candidate => candidate.id))
      const values = await choice.values()
      const offered = values.find(candidate => candidate.id === value)
      if (offered === undefined) {
        throw new PresetChoiceValueError(presetId, choiceId, value, `is not offered (offered: ${values.map(candidate => candidate.id).join(', ') || 'none'})`)
      }
      if (!offered.available) {
        throw new PresetChoiceValueError(presetId, choiceId, value, `cannot start a session on this host: ${offered.unavailableReason ?? 'it is unavailable'}`)
      }
      const agent: Agent | undefined = agentCtx.agent
      if (agent === undefined) throw new Error('agent-presets: a choice is recorded for an agent, and this context carries none')
      await choice.apply(agent, value)
    }
  }


  /**
   * Runtime assembly of one preset's standing generation, for a reader holding
   * no Agent. Same values {@link compositionRuntime} reports for a joined
   * Agent: ensuring the standing mount composes plugins but starts no agent,
   * session, or turn, so a cold Session reads the composition it recorded.
   * @param id - the preset id, or `undefined` for {@link defaultId}.
   * @returns immutable generation identity and assembly results.
   * @throws when the preset is unknown or its composition is unusable.
   */
  async standingCompositionRuntime(id?: string): Promise<{
    readonly agentProfile: string
    readonly generation: string
    readonly capabilities: readonly CapabilityRuntimeEntry[]
  }> {
    const preset = await this.resolveMountable(id)
    const mount = await this.ensureStanding(preset)
    return { agentProfile: preset.id, generation: mount.generation, capabilities: mount.capabilities }
  }

  /** Resolve (or create, single-flight) the standing mount of one preset. */
  private async ensureStanding(preset: AgentPreset): Promise<StandingMount> {
    const pending = this.standing.get(preset.id)
    if (pending !== undefined) {
      const mounted = await pending
      // Files are the only composition editor (authoring is copy/delete), so
      // the stamp is what notices an edit: a changed file starts the next
      // generation here, for this and later sessions. An unreadable stamp
      // serves the current generation — a mount must survive its file
      // disappearing, and failing the session over a stat would not.
      const current = await compositionStamps(preset, await this.list())
      if (current === undefined) return mounted
      const composition = await this.resolveComposition(preset)
      if (sameStamp(mounted.stamp, current) && mounted.composition === composition.signature) return mounted
      // TODO: reclaim the superseded generation once the last agent joined to
      // it is gone. The subtree is not inert — `dsh-skill-filesystem` watches its
      // roots — and the settings-page authoring flow turns "a composition
      // changed" into a per-save event. This needs a joined-agent count on
      // StandingMount, incremented in `mount`/`composeFrom`/`recompose` and
      // decremented when the agent's scope key dies.
      // Guarded delete: a caller that raced this one may have already started
      // the next generation, and dropping THAT pointer would fork a third.
      if (this.standing.get(preset.id) === pending) this.standing.delete(preset.id)
      return this.ensureStanding(preset)
    }
    const created = (async (): Promise<StandingMount> => {
      const key: ScopeKey = { agentPreset: preset.id }
      const scope = createScope(this.selfCtx, key)
      this.presetOfKey.set(key, preset.id)
      try {
        // Stamped before the file is read: an edit racing the mount makes the
        // stamp stale rather than silently current, so the next session
        // refreshes instead of trusting a composition older than its stamp.
        const roster = await this.list()
        const stamp = await compositionStamps(preset, roster)
        if (stamp === undefined) {
          throw new PresetMountError(preset.id, `composition file is unreadable: ${compositionFiles(preset, roster).join(', ')}`)
        }
        const composition = await this.resolveComposition(preset)
        const generation = this.nextGeneration(preset.id)
        const runtimeEntries = composition.entries.map(runtimeEntry)
        composition.capture?.mount(scope.ctx, composition.entries)
        const source = await compositionSource(preset, roster)
        await mountPreset(scope.ctx, preset, source, composition.patches, { generation, capabilities: runtimeEntries })
        this.selfCtx.get('capabilities')?.mountComposition(scope.ctx, composition.entries)
        this.settledKeys.set(key, preset.id)
        return { key, scope, stamp, composition: composition.signature, generation, capabilities: runtimeEntries }
      } catch (error) {
        this.standing.delete(preset.id)
        await scope.dispose()
        throw error
      }
    })()
    this.standing.set(preset.id, created)
    return created
  }

  private async resolveComposition(preset: AgentPreset): Promise<{
    readonly signature: string
    readonly entries: readonly CapabilityCatalogEntry[]
    readonly patches: ReturnType<typeof compositionPatches>
    readonly capture?: import('@deepseek-ai/dsh-capabilities').CapabilityGenerationCapture
  }> {
    const catalog: PresetCompositionCatalog = await readCompositionCatalog(await this.list(), preset.id)
    const capabilities = this.selfCtx.get('capabilities')
    if (capabilities === undefined) return { signature: '', entries: [], patches: [] }
    const target = { kind: 'agent-profile', agentProfile: preset.id } as const
    for (let attempt = 0; attempt < 3; attempt++) {
      const capture = capabilities.captureGeneration({ agentProfile: preset.id })
      const revision = capabilities.composition(target).revision
      const snapshot = await capabilities.snapshot(target, { agentProfile: preset.id })
      // An asynchronous adapter may observe a settings replacement during discovery.
      if (revision !== snapshot.revision || revision !== capabilities.composition(target).revision
        || capture.signature !== capabilities.captureGeneration({ agentProfile: preset.id }).signature) continue
      return {
        signature: JSON.stringify([capabilities.compositionSignature(preset.id, snapshot.entries), capture.signature]),
        capture,
        entries: snapshot.entries,
        patches: compositionPatches(catalog, snapshot.entries),
      }
    }
    throw new PresetMountError(preset.id, 'configuration changed repeatedly during composition; retry assembly')
  }

  private nextGeneration(presetId: string): string {
    const next = (this.generations.get(presetId) ?? 0) + 1
    this.generations.set(presetId, next)
    return `${presetId}@${String(next)}`
  }

  /** Notify topology observers without allowing one listener to veto discovery or authoring. */
  private notifyChange(): void {
    for (const callback of this.selfCtx.events.dispatch('emit', ['agent-presets/change'])) {
      try {
        const returned: unknown = callback()
        void Promise.resolve(returned).catch((error: unknown) => {
          this.selfCtx.logger.warn('agent-presets/change listener rejected', error)
        })
      } catch (error) {
        this.selfCtx.logger.warn('agent-presets/change listener threw', error)
      }
    }
  }
}

/** The combined identity of every composition file a preset mounts; undefined when any is unreadable. */
async function compositionStamps(preset: AgentPreset, roster: readonly AgentPreset[]): Promise<CompositionStamp | undefined> {
  const files = compositionFiles(preset, roster)
  const stamps = (await Promise.all(files.map(path => compositionStamp(path))))
    .filter((stamp): stamp is CompositionStamp => stamp !== undefined)
  // Discovery read every file on the chain moments earlier; one that no longer stats is a race, not a composition.
  /* v8 ignore next 3 -- the window between list() and stat() cannot be staged */
  if (stamps.length !== files.length) {
    return undefined
  }
  return {
    mtimeMs: Math.max(...stamps.map(stamp => stamp.mtimeMs)),
    size: stamps.reduce((total, stamp) => total + stamp.size, 0),
  }
}

/** Stable discovery fingerprint, including external composition-file replacement. */
async function discoveredRosterSignature(presets: readonly AgentPreset[]): Promise<string> {
  return JSON.stringify(await Promise.all(presets.map(async (preset) => {
    let stamp: readonly [number, number] | undefined
    try {
      const value = await stat(preset.path)
      stamp = [value.mtimeMs, value.size]
    } catch {
      stamp = undefined
    }
    return [preset.id, preset.trust, preset.path, preset.name, preset.description, preset.order,
      preset.permissionPreset, preset.supervisionMode, preset.broken, stamp]
  })))
}

/** The composition file identity one standing generation was mounted from. */
interface CompositionStamp {
  /** Modification time in milliseconds, as `stat` reports it. */
  readonly mtimeMs: number
  /** File size in bytes, the tiebreak for edits within one mtime tick. */
  readonly size: number
}

/** Read one composition file's stamp, or undefined when it cannot be statted. */
async function compositionStamp(path: string): Promise<CompositionStamp | undefined> {
  try {
    const { mtimeMs, size } = await stat(path)
    return { mtimeMs, size }
  } catch {
    // Deleted, replaced by an unreadable entry, or otherwise unstattable all
    // mean the same to the caller: the file offers no identity to compare.
    return undefined
  }
}

/** Whether two stamps name the same file state. */
function sameStamp(a: CompositionStamp, b: CompositionStamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size
}

/** One preset's standing composition. */
interface StandingMount {
  /** Scope key agents are parented to; also the mount's registration scope. */
  readonly key: ScopeKey
  /** Disposal boundary; held for whole-tree teardown, never per-session. */
  readonly scope: Scope
  /** Stamp of the composition file this generation was mounted from. */
  readonly stamp: CompositionStamp
  /** Effective Profile composition this generation installed. */
  readonly composition: string
  /** Stable process-local generation identity. */
  readonly generation: string
  /** Immutable assembly result shown for Sessions joined to this generation. */
  readonly capabilities: readonly CapabilityRuntimeEntry[]
}

function runtimeEntry(entry: CapabilityCatalogEntry): CapabilityRuntimeEntry {
  if (!entry.selected) return { ...entry, status: 'not-loaded' }
  if (!entry.available) {
    return { ...entry, status: 'load-failed', reason: 'The selected implementation was unavailable at generation startup.' }
  }
  return { ...entry, status: 'loaded' }
}

export default AgentPresets
