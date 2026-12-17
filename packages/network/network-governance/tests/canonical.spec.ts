import { describe, expect, it } from 'vitest'
import { canonicalJson, commandDigest, commandMessage, type NetworkCommand } from '../src/index.ts'
import { birth, command, identity, network, newOpId } from './harness.ts'

const quoted = JSON.stringify('s"\\')

function reordered(value: NetworkCommand): NetworkCommand {
  return {
    audience: value.audience,
    operation: value.operation,
    actorId: value.actorId,
    expectedRevision: value.expectedRevision,
    opId: value.opId,
    networkId: value.networkId,
    v: 1,
    initiation: value.initiation,
  }
}

describe('canonicalJson', () => {
  it('sorts object keys by UTF-16 code unit and keeps array order', () => {
    expect(canonicalJson({ b: 1, a: [2, 3], '€': 'x', z: 'y' })).toBe('{"a":[2,3],"b":1,"z":"y","€":"x"}')
  })

  it('serializes every primitive of the command subset', () => {
    expect(canonicalJson([null, true, false, 's"\\', 0, -0, -5])).toBe(`[null,true,false,${quoted},0,0,-5]`)
  })
})

describe('command digest', () => {
  it('depends on content, not on the order the author wrote the fields', () => {
    const root = identity()
    const first = command(network(root), root, birth(root.nodeId, identity()), { opId: newOpId() })
    const second = reordered(first)
    expect(commandDigest(second)).toBe(commandDigest(first))
    expect(commandDigest({ ...first, expectedRevision: 2 })).not.toBe(commandDigest(first))
  })

  it('prefixes the digest with the command domain label', () => {
    const root = identity()
    const value = command(network(root), root, birth(root.nodeId, identity()))
    expect(commandMessage(value)).toBe(`harniverse-network-command/1:${commandDigest(value)}`)
  })
})
