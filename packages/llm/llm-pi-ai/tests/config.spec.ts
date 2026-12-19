import { describe, expect, it } from 'vitest'
import { assertServiceable, Config, resolveProfiles } from '../src/config.ts'

/** Validate one hand-declared route, with the caller's fields layered onto it. */
const routeWith = (profile: Record<string, unknown>): (() => unknown) =>
  () => Config({
    providers: {
      'acme-gateway': {
        api: 'openai-completions',
        baseURL: 'https://acme.test',
        models: [{ id: 'm' }],
        ...profile,
      },
    },
  })

/** Validate that route with the caller's fields on its single model entry. */
const configWith = (model: Record<string, unknown>): (() => unknown) =>
  routeWith({ models: [{ id: 'm', ...model }] })

describe('reasoning schema boundary', () => {
  it('rejects a level pi-ai does not know at the write that produced it', () => {
    expect(configWith({ reasoningEfforts: { ultra: 'x' } })).toThrow(/"off"/)
    expect(configWith({ reasoningEfforts: { high: 42 } })).toThrow()
  })

  it('keeps false distinguishable from an absent declaration', () => {
    type Materialized = { providers: Record<string, { models?: { reasoningEfforts?: unknown }[] }> }
    const withFalse = configWith({ reasoningEfforts: false })() as Materialized
    expect(withFalse.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBe(false)
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBeUndefined()
  })

  it('rejects an invalid request-image budget field at the write', () => {
    // The schema refuses fractions, zero, and negatives; an unsafe integer
    // passes the schema and falls to resolution validation.
    expect(routeWith({ maxRequestImageBytes: 0 })).toThrow()
    expect(routeWith({ maxRequestImages: 1.5 })).toThrow()
    expect(routeWith({ imageOffloadByteQuantum: -1 })).toThrow()
    expect(routeWith({ imageOffloadCountQuantum: Number.NaN })).toThrow()
    expect(() => resolveProfiles({ 'acme-gateway': { api: 'openai-completions', baseURL: 'https://acme.test', models: [{ id: 'm' }], maxRequestImageBytes: 2 ** 53 } })).toThrow(/maxRequestImageBytes must be a positive safe integer/)
  })

  it('rejects a thinking format outside the offered set', () => {
    expect(configWith({ compat: { thinkingFormat: 'quantum' } })).toThrow(/expected/)
  })

  it('types supportsMidConvoEffort as a boolean, leaving its protocol fit to resolution', () => {
    // The schema is also the shape a configuration surface renders, so it
    // states the value's type only; which protocols may carry the switch is
    // decided where the route and model can be named.
    expect(configWith({ compat: { supportsMidConvoEffort: 'yes' } })).toThrow(/expected/)
    expect(configWith({ compat: { supportsMidConvoEffort: true } })).not.toThrow()
    expect(() => { assertServiceable(configWith({ compat: { supportsMidConvoEffort: true } })() as Config) })
      .toThrow(/model "m" sets compat.supportsMidConvoEffort.*exists only on anthropic-messages/)
  })

  it('rejects a thinking budget the wire would refuse, naming the route and level', () => {
    expect(() => {
      assertServiceable(routeWith({ thinkingBudgets: { low: 1 } })() as Config)
    }).toThrow(/thinkingBudgets.low must be an integer of at least 1024/)
    expect(() => {
      assertServiceable(routeWith({ thinkingBudgets: { high: 1024.5 } })() as Config)
    }).toThrow(/thinkingBudgets.high must be an integer of at least 1024/)
    // The floor itself is serviceable: exactly 1024 fits the wire minimum.
    expect(() => {
      assertServiceable(routeWith({ thinkingBudgets: { low: 1024 } })() as Config)
    }).not.toThrow()
  })
})

describe('modality schema boundary', () => {
  it('rejects a modality pi-ai does not know, at either level', () => {
    expect(configWith({ input: ['audio'] })).toThrow(/expected/)
    expect(routeWith({ defaultInput: ['text', 'audio'] })).toThrow(/expected/)
  })

  it('refuses a route whose models could accept nothing', () => {
    // The pair the settings seam runs: the schema accepts the empty list as
    // well-typed, and the namespace validator is what refuses it. Asserting
    // only the schema would report this route as writable.
    expect(routeWith({ defaultInput: [] })).not.toThrow()
    expect(() => { assertServiceable(routeWith({ defaultInput: [] })() as Config) })
      .toThrow(/defaultInput must name at least one modality/)
  })

  type Materialized = {
    providers: Record<string, { defaultInput?: unknown; models?: { input?: unknown }[] }>
  }

  it('materializes an absent entry list as empty and an absent route list as text', () => {
    // The empty-list inheritance rule exists because of exactly this: an entry
    // that declares nothing reaches resolution as `[]`, not as `undefined`.
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.input).toEqual([])
    expect(absent.providers['acme-gateway']?.defaultInput).toEqual(['text'])
  })
})
