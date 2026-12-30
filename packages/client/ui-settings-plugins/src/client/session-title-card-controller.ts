/** The session-title card's staged form over the `session-title-llm` settings namespace. */

import type { IApiClient, ModelProviderGroup, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { SettingsScope, SnapshotStore } from '@deepseek-ai/dsh-client-runtime/client'
import type { SettingsDescribeFace } from '@deepseek-ai/dsh-client-ui-settings/client'
import { CardForm, type CardActions, type CardFieldState, type CardShell, type CardUnitSpec, type CardUnitWrite } from './card-form.ts'
import type { SelectFieldGroup } from './fields.tsx'

/** Host-owned title settings namespace, mirrored without a Host value import. */
export const SESSION_TITLE_NS = 'session-title-llm'
/** The Model Policy namespace, read for the provider new sessions start on. */
export const MODEL_POLICY_NS = 'model-policy'

/** The two section fields this card edits; both or neither. */
export interface SessionTitleSettings {
  provider?: string
  model?: string
}

/** One concrete provider/model target, as the policy document stores it. */
interface PolicySelection {
  readonly provider: string
  readonly model: string
}

/** The Model Policy fields this card reads to learn the provider new sessions start on. */
export interface ModelPolicySection {
  /** Profile id new sessions start on; the policy document always carries one. */
  readonly defaultProfile: string
  readonly profiles?: Readonly<Record<string, {
    readonly defaultTarget?:
      | { readonly kind: 'model'; readonly selection: PolicySelection }
      | { readonly kind: 'route'; readonly route: string }
  }>>
  readonly routes?: Readonly<Record<string, { readonly targets?: readonly PolicySelection[] }>>
}

/** What the session-title card renders. */
export interface SessionTitleCardState extends CardShell {
  /** The fixed-model selector; empty text follows the session model. */
  model: CardFieldState
  /** Catalog models grouped by provider, in catalog order. */
  groups: readonly SelectFieldGroup[]
  /**
   * Provider name of the other provider a fixed model would send the first user
   * message to; undefined when it matches the session model's provider or when
   * the policy document names no default session model.
   */
  crossProvider: string | undefined
  /** Whether no model catalog could be read, so the selector offers only the current setting. */
  catalogFailed: boolean
}

/** The registration-side face the session-title card's slot entry injects. */
export interface SessionTitleCardFace extends CardActions {
  hooks: {
    /** Card snapshot bound by the renderer as useSessionTitleCard. */
    sessionTitleCard: SnapshotStore<SessionTitleCardState>
  }
}

/** The scopes, wire faces, and shared description the card reads and writes through. */
export interface SessionTitleCardDeps {
  /** The bound settings scope for the `session-title-llm` namespace. */
  scope: SettingsScope<SessionTitleSettings>
  /** The bound settings scope for the `model-policy` namespace. */
  policy: SettingsScope<ModelPolicySection>
  /** Wire face used for the paired two-field write and the model catalog. */
  api: Pick<IApiClient, 'settings' | 'llm'>
  /** Shared authorized settings description the write response folds back into. */
  describe: SettingsDescribeFace
}

/**
 * Encode one provider/model pair as the selector's draft text.
 * @param provider - registered provider route.
 * @param model - provider-owned model id.
 * @returns the JSON array text that names the pair unambiguously.
 */
export function encodeSelection(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

/**
 * Decode a selector draft text back into its pair.
 * @param text - draft text; the empty text follows the session model.
 * @returns the provider/model pair, or undefined when the text names none.
 */
export function decodeSelection(text: string): { provider: string; model: string } | undefined {
  if (text === '') return undefined
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return undefined
    return { provider: parsed[0], model: parsed[1] }
  } catch (_malformedSelection) {
    // Only the options this card renders reach here; anything else names no model.
    return undefined
  }
}

/** The paired `provider`/`model` one settings layer carries, when it carries both. */
function pairedSelection(layer: Record<string, unknown> | undefined): { provider: string; model: string } | undefined {
  return typeof layer?.provider === 'string' && typeof layer.model === 'string'
    ? { provider: layer.provider, model: layer.model }
    : undefined
}

/** The provider of the default session model when the policy document names one. */
function sessionProviderOf(section: ModelPolicySection | undefined): string | undefined {
  const target = section?.profiles?.[section.defaultProfile]?.defaultTarget
  if (target === undefined) return undefined
  if (target.kind === 'model') return target.selection.provider
  return section?.routes?.[target.route]?.targets?.[0]?.provider
}

/** The two set operations that store one pair. */
function setOps(selection: { provider: string; model: string }): SettingsPathOpView[] {
  return [
    { op: 'set', path: ['provider'], value: selection.provider },
    { op: 'set', path: ['model'], value: selection.model },
  ]
}

/**
 * Bridges the `session-title-llm` scope onto the card's staged selector and
 * lists the model catalog the selector offers.
 */
export class SessionTitleCardController {
  private readonly form: CardForm<SessionTitleSettings>
  private readonly store: SnapshotStore<SessionTitleCardState>
  private groups: readonly SelectFieldGroup[] = []
  private catalogFailed = false

  /**
   * @param deps - the title and policy scopes, the wire faces, and the shared settings description.
   */
  constructor(private readonly deps: SessionTitleCardDeps) {
    const unit: CardUnitSpec = {
      field: 'model',
      format: (layer) => {
        const pair = pairedSelection(layer)
        return pair === undefined ? '' : encodeSelection(pair.provider, pair.model)
      },
      write: write => this.write(write),
    }
    this.form = new CardForm(deps.scope, [], [], [unit])
    this.store = this.form.bind(() => this.projection())
    deps.policy.subscribe(() => { this.publish() })
    void this.readCatalog()
  }

  /** Re-read the model catalog; the selector re-composes from the next publish. */
  catalogChanged(): void {
    void this.readCatalog()
  }

  /**
   * Build the card snapshot and staged form actions.
   * @returns the injected card store and mutation actions.
   */
  inject(): SessionTitleCardFace {
    return { hooks: { sessionTitleCard: this.store }, ...this.form.actions() }
  }

  /**
   * Write every staged edit, then re-seed from what the Host accepted.
   * @returns settlement after the write and the read-back.
   */
  async save(): Promise<void> {
    await this.form.save()
  }

  private async readCatalog(): Promise<void> {
    let groups: readonly ModelProviderGroup[]
    let ok: boolean
    try {
      const response = await this.deps.api.llm.models({})
      ok = response.result.ok
      groups = response.result.ok ? response.result.value.groups : []
    } catch (_catalogUnavailable) {
      // Keep the last good listing; the current setting stays selectable.
      return
    }
    if (ok) {
      this.groups = groups.map(group => ({
        id: group.id,
        label: group.name,
        options: group.models.map(model => ({ value: encodeSelection(group.id, model.id), label: model.name })),
      }))
      this.catalogFailed = false
    } else if (this.groups.length === 0) {
      this.catalogFailed = true
    }
    this.publish()
  }

  /**
   * Set or clear the pair in one mutation: the Host refuses a half pair, so the
   * two fields never cross the wire as separate writes.
   */
  private async write(write: CardUnitWrite): Promise<boolean> {
    const selection = write.kind === 'set' ? decodeSelection(write.text) : undefined
    const ops: SettingsPathOpView[] | undefined = write.kind === 'clear'
      ? [{ op: 'unset', path: ['provider'] }, { op: 'unset', path: ['model'] }]
      : selection === undefined ? undefined : setOps(selection)
    if (ops === undefined) return false
    const fence = this.deps.describe.writeFence()
    const revision = this.deps.scope.getSnapshot().revision
    let response: Awaited<ReturnType<IApiClient['settings']['mutate']>>
    try {
      response = await this.deps.api.settings.mutate({
        ns: SESSION_TITLE_NS,
        ops,
        ...revision === undefined ? {} : { expectedRevision: revision },
      })
    } catch (_writeFailure) {
      // The draft stays for a retry; the Host's next document push re-syncs the scope.
      return false
    }
    if (!this.deps.describe.acceptResponse(response, fence)) return false
    if (!response.result.ok) return false
    return this.deps.describe.acceptView(response.result.value, fence, response.authentication)
  }

  private projection(): SessionTitleCardState {
    const model = this.form.field('model')
    const selection = decodeSelection(model.text)
    const sessionProvider = sessionProviderOf(this.deps.policy.getSnapshot().value)
    const crossProvider = selection === undefined || sessionProvider === undefined || selection.provider === sessionProvider
      ? undefined
      : this.groups.find(group => group.id === selection.provider)?.label ?? selection.provider
    return {
      ...this.form.shell(),
      model,
      groups: this.groups,
      crossProvider,
      catalogFailed: this.catalogFailed,
    }
  }

  private publish(): void {
    this.store.set(this.projection())
  }
}
