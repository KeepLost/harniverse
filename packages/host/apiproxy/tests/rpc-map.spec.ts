import { describe, expect, it } from 'vitest'
import { isMutatingRpcMethod, legacyRpcCapability } from '../src/api/rpc-map.ts'

describe('legacy RPC capability map', () => {
  it.each([
    ['session.list', 'harniverse.observe'],
    ['events.mux', 'harniverse.observe'],
    ['events.host', 'harniverse.observe'],
    ['session.export', 'harniverse.observe'],
    ['session.markdown', 'harniverse.observe'],
    ['plugin.export', 'harniverse.administer'],
    ['respond', 'harniverse.operate'],
    ['workspace.git.commitFiles', 'harniverse.observe'],
    ['workspace.git.commitDiff', 'harniverse.observe'],
    // Reading a job's complete output serves the same viewer as following its ring.
    ['jobs.output.read', 'harniverse.operate'],
    ['artifacts.read', 'harniverse.observe'],
  ])('resolves %s to %s', (endpoint, capability) => {
    expect(legacyRpcCapability(endpoint)).toBe(capability)
  })

  it('leaves unknown endpoints without a capability claim', () => {
    expect(legacyRpcCapability('unknown.endpoint')).toBeUndefined()
  })

  it.each([
    ['session.create', true],
    ['session.list', false],
    ['workspace.git.commitFiles', false],
    ['workspace.git.commitDiff', false],
    ['jobs.output.read', false],
    ['artifacts.read', false],
  ] as const)('reports whether %s mutates state', (method, mutates) => {
    expect(isMutatingRpcMethod(method)).toBe(mutates)
  })
})
