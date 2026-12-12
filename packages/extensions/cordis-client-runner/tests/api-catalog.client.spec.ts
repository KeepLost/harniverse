/** The generated Client Cordis API catalog: what a Client inspect query reads for an exact contract. */

import { describe, expect, it } from 'vitest'
import { SERVICE_API, TYPE_API, queryServiceApi } from '../src/client/api-catalog.ts'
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
})
