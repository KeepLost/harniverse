/** The generated Cordis API catalog: what `cordis_inspect_query` reads for an exact contract. */

import { describe, expect, it } from 'vitest'
import { EVENT_API, SERVICE_API, TYPE_API, queryEventApi, queryServiceApi } from '../src/api-catalog.ts'

const word = (name: string): RegExp => new RegExp(`\\b${name}\\b`)

function referencedTypeNames(value: object): string[] {
  return (value as { referencedTypes: readonly { name: string }[] }).referencedTypes.map(entry => entry.name)
}

describe('generated Cordis API catalog', () => {
  it('returns every type an exact Service contract references, and only those', () => {
    const service = SERVICE_API.find(entry => entry.key === 'agentLoop')!
    const direct = TYPE_API.filter(type => service.methods.some(method => word(type.name).test(method.signature))).map(type => type.name)
    expect(direct).toContain('SessionId')
    const names = referencedTypeNames(queryServiceApi(service.key))
    for (const name of direct) expect(names).toContain(name)
    for (const name of names) {
      const others = TYPE_API.filter(type => names.includes(type.name) && type.name !== name).map(type => type.declaration)
      expect([...service.methods.map(method => method.signature), ...others].some(text => word(name).test(text))).toBe(true)
    }
  })

  it('returns every type an exact Event contract references', () => {
    const event = EVENT_API.find(entry => entry.name === 'agent-loop/config-start-failed')!
    const direct = TYPE_API.filter(type => word(type.name).test(event.signature)).map(type => type.name)
    expect(direct).toContain('SessionId')
    const names = referencedTypeNames(queryEventApi(event.name))
    for (const name of direct) expect(names).toContain(name)
    for (const name of names) {
      const others = TYPE_API.filter(type => names.includes(type.name) && type.name !== name).map(type => type.declaration)
      expect([event.signature, ...others].some(text => word(name).test(text))).toBe(true)
    }
  })
})
