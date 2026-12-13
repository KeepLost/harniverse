/** The generated Client Cordis API catalog: what a Client inspect query reads for an exact contract. */

import { describe, expect, it } from 'vitest'
import { SERVICE_API, TYPE_API, queryServiceApi, queryTypeApi } from '../src/client/api-catalog.ts'
import type { ServiceApiEntry } from '../src/client/api-catalog.ts'

const word = (name: string): RegExp => new RegExp(`\\b${name}\\b`)

function referencedTypeNames(value: object): string[] {
  return (value as { referencedTypes: readonly { name: string }[] }).referencedTypes.map(entry => entry.name)
}

describe('generated Client Cordis API catalog', () => {
  it('returns the type declarations an exact Service contract references', () => {
    const references = (signatures: readonly string[]): string[] =>
      TYPE_API.filter(type => signatures.some(text => word(type.name).test(text))).map(type => type.name)
    const signatures = (entry: ServiceApiEntry): string[] => entry.methods.map(m => m.signature)
    const service = SERVICE_API.find(entry => references(signatures(entry)).length > 0)
    expect(service).toBeDefined()
    const direct = references(signatures(service!))
    const names = referencedTypeNames(queryServiceApi(service!.key))
    for (const name of direct) expect(names).toContain(name)
  })

  it('bounds the referenced types of an exact contract and reads one left-out type by name', () => {
    // A synthetic Service whose one signature names every catalogued type has the whole catalog as its closure.
    const first = SERVICE_API[0]!
    const synthetic: ServiceApiEntry = {
      ...first,
      methods: [{ ...first.methods[0]!, signature: `m(value: ${TYPE_API.map(type => type.name).join(' | ')}): void` }],
    }
    const bounded = queryServiceApi(synthetic.key, [synthetic]) as {
      referencedTypes: readonly { name: string; declaration: string }[]
      omittedTypes?: string[]
    }
    expect(bounded.omittedTypes?.length ?? 0).toBeGreaterThan(0)
    expect(bounded.referencedTypes.length + bounded.omittedTypes!.length).toBe(TYPE_API.length)
    const bytes = bounded.referencedTypes.reduce((sum, entry) => sum + entry.name.length + entry.declaration.length, 0)
    expect(bytes).toBeLessThanOrEqual(16_384)
    const omitted = bounded.omittedTypes![0]!
    const type = TYPE_API.find(entry => entry.name === omitted)!
    expect(queryTypeApi(omitted)).toEqual({ mode: 'type', type: { name: omitted, declaration: type.declaration } })
    expect(() => queryTypeApi('NoSuchTypeAnywhere')).toThrow('no catalogued type named "NoSuchTypeAnywhere"')
  })
})
