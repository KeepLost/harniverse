/**
 * The model list of one pi-ai provider profile, plus the action that asks the
 * provider what it serves.
 *
 * The list is the profile's `models` array as the card holds it: an empty list
 * means "serve this route's built-in catalog", and any entry replaces that
 * catalog, so a row is only ever added deliberately. Fetching asks the
 * form **as it currently shows** — including a key typed but not yet saved —
 * so adding a provider is one pass instead of save-then-return; the reply is
 * candidates the user picks from, never configuration written behind them.
 * The picker opens on that list, checked where the list already names a
 * candidate, and searches the candidates with **Select all** / **Deselect
 * all** for the ones the search leaves visible. **Update list** makes the
 * list what the picker shows: an unchecked candidate leaves it, a checked one
 * joins or stays as tuned, and a row the listing never named stays untouched.
 * An update that would leave no model behind is refused, because an empty
 * list restores the built-in catalog instead of removing the unchecked.
 *
 * A route the adapter already ships answers from its installed catalog, which
 * is the better first answer (no network, no key); a second action forces the
 * live endpoint for the models the catalog cannot see — a proxy façade, a
 * deployment-added model. Candidates say where they came from, and each row
 * can name a wire protocol of its own when the route serves mixed ones.
 *
 * A provider that cannot be interrogated (an unreachable endpoint, a protocol
 * with no readable listing) is not a dead end: the failure is shown next to the
 * rows the user can still fill in by hand.
 */

import { useState } from 'react'
import type { ReactNode } from 'react'
import type { DiscoveredModelView, IApiClient } from '@deepseek-ai/dsh-api-remotes/client'
import { Button, Modal, Select } from '@deepseek-ai/dsh-client-ui-primitives'
import { formatCapacity, parseCapacity } from './DeepSeekModelsEditor.tsx'
import type { DeepSeekModelDraft } from './DeepSeekModelsEditor.tsx'
import { ModelCapabilities } from './ModelCapabilities.tsx'
import { messageOf } from './store.ts'
import type { en } from './locales.ts'
import styles from './ModelsSection.module.css'

/**
 * One configured model row. Structurally open, exactly like the DeepSeek
 * catalog editor's rows: a profile field this card does not edit — one a future
 * schema adds, or one hand-written in `settings.yaml` — has to survive being
 * edited here rather than being dropped by a rebuild.
 */
export type ModelDraft = DeepSeekModelDraft

/** A row's text field, or the empty string when unset or not a string. */
function textOf(model: ModelDraft, key: string): string {
  const value = model[key]
  return typeof value === 'string' ? value : ''
}

/** A row's numeric field, or `undefined` when unset or not a number. */
function numberOf(model: ModelDraft, key: string): number | undefined {
  const value = model[key]
  return typeof value === 'number' ? value : undefined
}

/** What an interrogation needs, taken from the live form. */
export interface ProbeTarget {
  /** Settings namespace whose adapter family answers. */
  settingsNs: string
  /**
   * Route being edited, when the card edits one. An adapter that already
   * describes it answers from its own registry, so such a card can ask without
   * an endpoint at all.
   */
  provider?: string
  /** Endpoint as the form currently shows it. */
  baseURL?: string
  /** Wire protocol the form names, when it names one. */
  api?: string
  /** Key typed into the form and not yet stored, when there is one. */
  apiKey?: string
}

/** Props of {@link ModelListEditor}. */
export interface ModelListEditorProps {
  /** The rows as currently drafted. */
  models: readonly ModelDraft[]
  /** Whether the user layer currently owns the whole array; absent on a create. */
  overridden?: boolean
  /** Replace the drafted rows. */
  onChange: (models: ModelDraft[]) => void
  /** Remove the user-owned array and return to inheritance; absent on a create. */
  onReset?: () => void
  /** Endpoint facts for the fetch action. */
  probe: ProbeTarget
  /**
   * Copy key naming why the fetch action is unavailable, or `undefined` when
   * it is. The card owns this because the key it would send is judged there:
   * asking with a key the form has already refused spends a round trip to be
   * told what the field already says.
   */
  probeBlocked?: keyof typeof en | undefined
  /** Wire face the fetch action calls. */
  api: Pick<IApiClient, 'llm'>
  /**
   * Wire protocols a row may name for itself, from the adapter's own
   * `Config`. Absent when the owning card offers no per-row choice.
   */
  protocols?: readonly string[]
  /** Section copy. */
  t: (key: keyof typeof en) => string
  /** Disable every control (read-only deployment or a pending write). */
  disabled: boolean
}

/** Disclosure chevron; rotates to point down while its row is open. */
function IconChevron({ open }: { open: boolean }): ReactNode {
  return (
    <svg
      width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden
      style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 120ms ease' }}
    >
      <path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Removal glyph for one model row. */
function IconTrash(): ReactNode {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <path
        d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9a1 1 0 001 .9h4.6a1 1 0 001-.9L12 4M6.5 6.8v4.4M9.5 6.8v4.4"
        stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"
      />
    </svg>
  )
}

/** The two token counts edited as K/M-suffixed text behind a row's disclosure. */
type CapacityField = 'contextWindow' | 'maxTokens'

/**
 * What an empty capacity field is worth, shown as its placeholder so a row left
 * blank does not read as a model with no capacity at all.
 *
 * The magnitudes are the adapter's own route-level fallbacks (`llm-pi-ai`'s
 * `defaultContextWindow` and `defaultMaxTokens`), spelled the way a person
 * would say them. They are a hint, not a mirror: this page counts `K` as 1000,
 * so typing `256K` stores 256000 while leaving the field blank keeps the
 * adapter's 262144. A deployment that overrides those defaults is not
 * reflected here — nothing on this page can read them.
 */
const CAPACITY_HINT: Readonly<Record<CapacityField, string>> = {
  contextWindow: '256K',
  maxTokens: '32K',
}

/**
 * Spell a stored count for a field that may be unset. The spelling itself is
 * {@link formatCapacity}, shared with the DeepSeek catalog editor so both
 * surfaces read and write one K/M vocabulary.
 * @param value - stored capacity, or `undefined` for an unset field.
 * @returns the field text, empty when unset.
 */
function capacitySpelling(value: number | undefined): string {
  return value === undefined ? '' : formatCapacity(value)
}

/** Adopt a candidate, keeping whatever capacities the provider disclosed. */
function adopt(candidate: DiscoveredModelView): ModelDraft {
  return {
    id: candidate.id,
    ...candidate.name === undefined ? {} : { name: candidate.name },
    ...candidate.contextWindow === undefined ? {} : { contextWindow: candidate.contextWindow },
    ...candidate.maxTokens === undefined ? {} : { maxTokens: candidate.maxTokens },
  }
}

/**
 * Whether a candidate shows every whitespace-separated term of `query` in its
 * id or display name, ignoring case.
 */
function matchesQuery(candidate: DiscoveredModelView, query: string): boolean {
  const shown = `${candidate.id} ${candidate.name ?? ''}`.toLocaleLowerCase()
  return query.toLocaleLowerCase().trim().split(/\s+/u).every(term => shown.includes(term))
}

/**
 * Render the model list with its fetch action.
 * @param props - the drafted rows, probe target, wire face, and copy.
 * @returns the model-list editor.
 */
export function ModelListEditor(props: ModelListEditorProps): ReactNode {
  const { models, onChange, probe, api, t, disabled } = props
  // Which fetch action is in flight, so only the invoked button reads busy.
  const [busy, setBusy] = useState<'default' | 'endpoint' | undefined>(undefined)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [candidates, setCandidates] = useState<readonly DiscoveredModelView[] | undefined>(undefined)
  // Candidates whose checkbox the user flipped from its default. The default
  // is read from the list at render, so a row drafted while the fetch was in
  // flight opens checked rather than being removed by a stale selection.
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set())
  // What the picker's search box holds; the checkboxes and the bulk toggle
  // act on the candidates it leaves visible.
  const [candidateQuery, setCandidateQuery] = useState('')
  // Rows carry an id and a name; capacities are the exception, so they stay
  // folded until asked for rather than crowding every row with four inputs.
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set())
  // Capacities are edited as text, so a field's keystrokes are held here rather
  // than re-derived from the parsed count on every change — that would rewrite
  // `1000` to `1K` mid-word. Unreadable text is kept past blur so the refusal
  // names a row the user can still see, which is why this is one entry PER
  // FIELD: a single buffer would be displaced by editing any other field, and
  // the abandoned one would render its stored NaN as the literal `NaN`.
  const [editing, setEditing] = useState<ReadonlyMap<string, string>>(new Map())

  /** Buffer key for one capacity field; the row half moves when rows do. */
  const bufferKey = (index: number, field: CapacityField): string => `${String(index)}:${field}`

  const editCapacity = (index: number, field: CapacityField, text: string): void => {
    setEditing(current => new Map(current).set(bufferKey(index, field), text))
    patch(index, { [field]: parseCapacity(text) })
  }

  /** What a capacity field shows: the buffer while typing, else the stored count. */
  const capacityText = (model: ModelDraft, index: number, field: CapacityField): string =>
    editing.get(bufferKey(index, field)) ?? capacitySpelling(numberOf(model, field))

  /**
   * Move the remaining rows' fold and text state onto the positions they take
   * once the rows in `removed` leave, dropping the state of the removed rows.
   * Both stores are keyed by position, so a row after a removed one would
   * otherwise inherit its neighbour's state — a different row's capacities
   * popping open, or its half-typed text appearing in another row's field.
   */
  const compactRows = (removed: ReadonlySet<number>): void => {
    const landed = (at: number): number | undefined => {
      if (removed.has(at)) return undefined
      let before = 0
      for (const gone of removed) {
        if (gone < at) before += 1
      }
      return at - before
    }
    setExpanded((current) => {
      const next = new Set<number>()
      for (const at of current) {
        const to = landed(at)
        if (to !== undefined) next.add(to)
      }
      return next
    })
    setEditing((current) => {
      const next = new Map<string, string>()
      for (const [key, value] of current) {
        const colon = key.indexOf(':')
        // Only the row number moves; the field half of the key is untouched.
        const to = landed(Number(key.slice(0, colon)))
        if (to !== undefined) next.set(`${String(to)}${key.slice(colon)}`, value)
      }
      return next
    })
  }

  const toggleExpanded = (index: number): void => {
    setExpanded((current) => {
      const next = new Set(current)
      if (!next.delete(index)) next.add(index)
      return next
    })
  }

  const patch = (index: number, next: Record<string, unknown>): void => {
    onChange(models.map((model, at) => {
      if (at !== index) return model
      // Rebuilt rather than spread over: an emptied optional field has to leave
      // the profile, not be stored as a value its schema would reject.
      // Spread first so a field this card does not edit survives; an emptied
      // optional field is then dropped rather than stored as a value its
      // schema would reject.
      const cleared = new Set(
        Object.entries(next).filter(([, value]) => value === undefined || value === '').map(([key]) => key),
      )
      return Object.fromEntries(
        Object.entries({ ...model, ...next }).filter(([key]) => !cleared.has(key)),
      )
    }))
  }

  const fetchModels = async (mode?: 'endpoint'): Promise<void> => {
    setBusy(mode === 'endpoint' ? 'endpoint' : 'default')
    setFailure(undefined)
    try {
      const response = await api.llm.discoverModels({
        settingsNs: probe.settingsNs,
        ...probe.provider === undefined ? {} : { provider: probe.provider },
        ...probe.baseURL === undefined || probe.baseURL.length === 0 ? {} : { baseURL: probe.baseURL },
        ...probe.api === undefined ? {} : { api: probe.api },
        ...probe.apiKey === undefined ? {} : { apiKey: probe.apiKey },
        ...mode === undefined ? {} : { mode },
      })
      if (!response.result.ok) {
        setFailure(response.result.error.message)
        return
      }
      const found = response.result.value.models
      if (found.length === 0) {
        setFailure(t('fetchEmpty'))
        return
      }
      setCandidateQuery('')
      setFlipped(new Set())
      // A listing may repeat an id; the picker and the list hold each model once.
      setCandidates([...new Map(found.map(model => [model.id, model])).values()])
    } catch (error) {
      // The transport rejected rather than answering; without this the button
      // would stay busy with nothing shown.
      setFailure(messageOf(error))
    } finally {
      setBusy(undefined)
    }
  }

  const closePicker = (): void => {
    setCandidates(undefined)
    setFlipped(new Set())
    setCandidateQuery('')
  }

  // The picker opens on the current list so a few models can be added or
  // removed in one place. A list with no identified model serves the whole
  // catalog or nothing yet, so every candidate starts checked.
  const configuredIds = new Set(models.map(model => textOf(model, 'id')).filter(id => id.length > 0))
  const pickedByDefault = (id: string): boolean => configuredIds.size === 0 || configuredIds.has(id)
  const isPicked = (id: string): boolean => pickedByDefault(id) !== flipped.has(id)

  const activeCandidates = candidates ?? []
  const visibleCandidates = activeCandidates.filter(candidate => matchesQuery(candidate, candidateQuery))
  const allVisibleCandidatesPicked = visibleCandidates.length > 0
    && visibleCandidates.every(candidate => isPicked(candidate.id))

  const listed = new Set(activeCandidates.map(candidate => candidate.id))
  // An unchecked candidate leaves the list. A row the listing does not name,
  // including a half-typed row without an id, is outside the picker and stays.
  const removedRows = new Set<number>()
  models.forEach((model, at) => {
    const id = textOf(model, 'id')
    if (listed.has(id) && !isPicked(id)) removedRows.add(at)
  })
  // A kept row the user already tuned wins over the provider's own numbers.
  const keptRows = models.filter((_model, at) => !removedRows.has(at))
  const keptIds = new Set(keptRows.map(model => textOf(model, 'id')))
  const addedRows = activeCandidates
    .filter(candidate => isPicked(candidate.id) && !keptIds.has(candidate.id))
    .map(adopt)
  // An empty list serves the whole catalog, so emptying a non-empty list
  // would restore every model instead of removing the unchecked ones.
  const emptiesList = models.length > 0 && keptRows.length === 0 && addedRows.length === 0

  const adoptPicked = (): void => {
    onChange([...keptRows, ...addedRows])
    compactRows(removedRows)
    closePicker()
  }

  const toggle = (id: string): void => {
    setFlipped((current) => {
      const next = new Set(current)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }

  const toggleVisibleCandidates = (): void => {
    // Only the visible candidates change: a hidden checked one may be a
    // configured model, and clearing it would remove that model unseen.
    const target = !allVisibleCandidatesPicked
    setFlipped((current) => {
      const next = new Set(current)
      for (const candidate of visibleCandidates) {
        if (pickedByDefault(candidate.id) === target) next.delete(candidate.id)
        else next.add(candidate.id)
      }
      return next
    })
  }

  // A route the adapter already describes answers without an endpoint; only a
  // draft with neither has nothing to ask about.
  const askable = probe.provider !== undefined || (probe.baseURL !== undefined && probe.baseURL.length > 0)
  // Forcing the endpoint is a real network call to the form's endpoint, so it
  // needs one even on a route the adapter describes.
  const endpointAskable = probe.baseURL !== undefined && probe.baseURL.length > 0
  return (
    <section className={styles['modelCatalog']} aria-label={t('models')}>
      <div className={styles['modelListHead']}>
        <div className={styles['modelCatalogHeading']}>
          <span className={styles['modelCatalogTitle']}>{t('models')}</span>
          {props.overridden === undefined
            ? null
            : (
              <span className={styles['modelCatalogMeta']}>
                {props.overridden ? t('modelsCustomized') : t('modelsInherited')}
              </span>
            )}
        </div>
        {props.overridden === true && props.onReset !== undefined
          ? (
            <button
              type="button"
              className={styles['linkButton']}
              disabled={disabled}
              onClick={props.onReset}
            >
              {t('resetModels')}
            </button>
          )
          : null}
        {/* The default ask: the adapter answers from its own registry when it
            describes this route, else from the form's endpoint. */}
        <button
          type="button"
          className={styles['linkButton']}
          disabled={disabled || busy !== undefined || !askable || props.probeBlocked !== undefined}
          title={props.probeBlocked !== undefined
            ? t(props.probeBlocked)
            : askable ? undefined : t('fetchNeedsBaseUrl')}
          onClick={() => { void fetchModels() }}
        >
          {busy === 'default' ? t('fetching') : t('fetchModels')}
        </button>
        {/* Only a route the adapter may describe needs the escape hatch: on a
            create there is no registry to prefer, so the one action already
            asks the endpoint. */}
        {probe.provider === undefined ? null : (
          <button
            type="button"
            className={styles['linkButton']}
            disabled={disabled || busy !== undefined || !endpointAskable || props.probeBlocked !== undefined}
            title={props.probeBlocked !== undefined
              ? t(props.probeBlocked)
              : endpointAskable ? undefined : t('fetchNeedsBaseUrl')}
            onClick={() => { void fetchModels('endpoint') }}
          >
            {busy === 'endpoint' ? t('fetching') : t('fetchFromEndpoint')}
          </button>
        )}
      </div>
      {models.length === 0 ? <p className={styles['modelEmpty']}>{t('modelsEmpty')}</p> : null}
      {models.map((model, index) => (
        <div key={index} className={styles['modelEntry']}>
          <div className={styles['modelRow']}>
            <input
              className={styles['input']}
              type="text"
              value={textOf(model, 'id')}
              placeholder={t('modelId')}
              aria-label={`${t('modelId')} ${index + 1}`}
              disabled={disabled}
              onChange={(event) => { patch(index, { id: event.target.value }) }}
            />
            <input
              className={styles['input']}
              type="text"
              value={textOf(model, 'name')}
              placeholder={t('modelName')}
              aria-label={`${t('modelName')} ${index + 1}`}
              disabled={disabled}
              onChange={(event) => { patch(index, { name: event.target.value === '' ? undefined : event.target.value }) }}
            />
            <button
              type="button"
              className={styles['iconButton']}
              aria-label={`${t('modelAdvanced')} ${index + 1}`}
              aria-expanded={expanded.has(index)}
              title={t('modelAdvanced')}
              onClick={() => { toggleExpanded(index) }}
            >
              <IconChevron open={expanded.has(index)} />
            </button>
            <button
              type="button"
              className={`${styles['iconButton']} ${styles['iconButtonDanger']}`}
              aria-label={`${t('removeModel')} ${index + 1}`}
              title={t('removeModel')}
              disabled={disabled}
              onClick={() => {
                onChange(models.filter((_model, at) => at !== index))
                compactRows(new Set([index]))
              }}
            >
              <IconTrash />
            </button>
          </div>
          {expanded.has(index)
            ? (
              <div className={styles['modelAdvanced']}>
                <label className={styles['modelField']}>
                  <span className={styles['modelFieldLabel']}>{t('modelContextWindow')}</span>
                  <input
                    className={styles['input']}
                    type="text"
                    inputMode="numeric"
                    value={capacityText(model, index, 'contextWindow')}
                    placeholder={CAPACITY_HINT.contextWindow}
                    aria-label={`${t('modelContextWindow')} ${index + 1}`}
                    disabled={disabled}
                    onChange={(event) => { editCapacity(index, 'contextWindow', event.target.value) }}
                  />
                </label>
                <label className={styles['modelField']}>
                  <span className={styles['modelFieldLabel']}>{t('modelMaxTokens')}</span>
                  <input
                    className={styles['input']}
                    type="text"
                    inputMode="numeric"
                    value={capacityText(model, index, 'maxTokens')}
                    placeholder={CAPACITY_HINT.maxTokens}
                    aria-label={`${t('modelMaxTokens')} ${index + 1}`}
                    disabled={disabled}
                    onChange={(event) => { editCapacity(index, 'maxTokens', event.target.value) }}
                  />
                </label>
                {/* The route's protocol is the default; a row naming its own
                    serves a mixed-protocol façade without splitting the
                    route. Absent choice = inherit, and `patch` drops the key
                    so the row stops carrying an override at all. */}
                {props.protocols !== undefined && props.protocols.length > 0
                  ? (
                    <label className={styles['modelField']}>
                      <span className={styles['modelFieldLabel']}>{t('modelApi')}</span>
                      <Select
                        className={styles['selectField']}
                        value={textOf(model, 'api')}
                        aria-label={`${t('modelApi')} ${index + 1}`}
                        disabled={disabled}
                        onChange={(event) => {
                          patch(index, { api: event.target.value === '' ? undefined : event.target.value })
                        }}
                      >
                        <option value="">{t('modelApiInherit')}</option>
                        {props.protocols.map(choice => <option key={choice} value={choice}>{choice}</option>)}
                      </Select>
                    </label>
                  )
                  : null}
                <ModelCapabilities
                  model={model}
                  patch={(next) => { patch(index, next) }}
                  t={t}
                  disabled={disabled}
                  api={textOf(model, 'api') === '' ? probe.api : textOf(model, 'api')}
                />
              </div>
            )
            : null}
        </div>
      ))}
      <button
        type="button"
        className={styles['addModelButton']}
        disabled={disabled}
        onClick={() => { onChange([...models, { id: '' }]) }}
      >
        {t('addModel')}
      </button>
      {failure !== undefined ? <p className={styles['error']}>{failure}</p> : null}
      <Modal
        open={candidates !== undefined}
        onClose={closePicker}
        title={t('fetchTitle')}
        closeLabel={t('close')}
        description={t('fetchDescription')}
        className={styles['fetchDialog'] as string}
        footer={(
          <>
            <Button variant="outline" onClick={closePicker}>{t('cancel')}</Button>
            <Button
              variant="outline"
              disabled={emptiesList}
              title={emptiesList ? t('fetchKeepOne') : undefined}
              onClick={adoptPicked}
            >
              {t('fetchAdopt')}
            </Button>
          </>
        )}
      >
        <div className={styles['candidateToolbar']}>
          <input
            className={`${styles['input']} ${styles['candidateSearch']}`}
            type="search"
            value={candidateQuery}
            placeholder={t('fetchSearch')}
            aria-label={t('fetchSearch')}
            onChange={(event) => { setCandidateQuery(event.target.value) }}
          />
          <Button
            variant="ghost"
            size="sm"
            disabled={visibleCandidates.length === 0}
            onClick={toggleVisibleCandidates}
          >
            {t(allVisibleCandidatesPicked ? 'fetchDeselectAll' : 'fetchSelectAll')}
          </Button>
        </div>
        {visibleCandidates.length === 0
          ? <p className={styles['candidateEmpty']} role="status">{t('fetchNoMatches')}</p>
          : (
            <ul className={styles['candidateList']}>
              {visibleCandidates.map(candidate => (
                <li key={candidate.id} className={styles['candidate']}>
                  <label className={styles['candidateLabel']}>
                    <input
                      type="checkbox"
                      checked={isPicked(candidate.id)}
                      onChange={() => { toggle(candidate.id) }}
                    />
                    {/* The id alone: it is the string the list stores, and the
                      capacities the endpoint reported join the row that
                      appears when the candidate is new. Rows the installed
                      catalog answered wear its tag: those numbers came from
                      the adapter's own registry, not the endpoint. */}
                    <span className={styles['candidateId']}>{candidate.id}</span>
                    {candidate.source === 'catalog'
                      ? <span className={styles['candidateSource']}>{t('sourceCatalog')}</span>
                      : null}
                  </label>
                </li>
              ))}
            </ul>
          )}
      </Modal>
    </section>
  )
}
