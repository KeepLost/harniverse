/** The generated Cordis API catalog: what `cordis_inspect_query` reads for an exact contract. */

import { describe, expect, it } from 'vitest'
import { EVENT_API, SERVICE_API, TYPE_API, queryEventApi, queryServiceApi, queryTypeApi } from '../src/api-catalog.ts'

const word = (name: string): RegExp => new RegExp(`\\b${name}\\b`)

interface Contract {
  referencedTypes: readonly { name: string; declaration: string }[]
  omittedTypes?: string[]
}

function referencedTypeNames(value: object): string[] {
  return (value as Contract).referencedTypes.map(entry => entry.name)
}

/** The full closure of one contract, computed here as the oracle for the bound. */
function closureOf(seeds: readonly string[]): string[] {
  const included = new Set<string>()
  let frontier = [...seeds]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const entry of TYPE_API) {
      if (included.has(entry.name)) continue
      if (!frontier.some(text => word(entry.name).test(text))) continue
      included.add(entry.name)
      next.push(entry.declaration)
    }
    frontier = next
  }
  return TYPE_API.filter(entry => included.has(entry.name)).map(entry => entry.name)
}

function bytesOf(types: Contract['referencedTypes']): number {
  return types.reduce((sum, entry) => sum + entry.name.length + entry.declaration.length, 0)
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

  it('bounds the referenced types of an exact contract and names what it left out', () => {
    const subagents = SERVICE_API.find(entry => entry.key === 'subagents')!
    const bounded = queryServiceApi(subagents.key) as Contract

    // The widest Service is the one that must hit the ceiling, losing nothing: every
    // type of its closure is either kept or named.
    expect(bounded.omittedTypes?.length ?? 0).toBeGreaterThan(0)
    expect([...bounded.referencedTypes.map(entry => entry.name), ...bounded.omittedTypes!].sort())
      .toEqual(closureOf(subagents.methods.map(method => method.signature)).sort())
    expect(bytesOf(bounded.referencedTypes)).toBeLessThanOrEqual(16_384)
    const firstOmitted = TYPE_API.find(type => type.name === bounded.omittedTypes![0])!
    expect(bytesOf(bounded.referencedTypes) + firstOmitted.name.length + firstOmitted.declaration.length).toBeGreaterThan(16_384)
    for (const name of bounded.omittedTypes!) {
      const type = TYPE_API.find(entry => entry.name === name)!
      expect(queryTypeApi(name)).toEqual({ mode: 'type', type: { name, declaration: type.declaration } })
    }
  })

  it('adds no omitted list to a contract that fits, and rejects an unknown type name', () => {
    const fitting = SERVICE_API
      .map(service => [service, queryServiceApi(service.key) as Contract] as const)
      .find(([, contract]) => contract.omittedTypes === undefined && contract.referencedTypes.length > 0)!
    expect(bytesOf(fitting[1].referencedTypes)).toBeLessThanOrEqual(16_384)
    expect('omittedTypes' in fitting[1]).toBe(false)
    expect(() => queryTypeApi('NoSuchTypeAnywhere')).toThrow('no catalogued type named "NoSuchTypeAnywhere"')
  })
})
