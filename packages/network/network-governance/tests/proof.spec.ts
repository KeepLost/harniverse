import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { applyNetworkCommand, approvalMessage, commandMessage, signMessage, type NetworkCommand, type NetworkEnvelope } from '../src/index.ts'
import { NOW, birth, command, host, identity, network, newOpId, no, send } from './harness.ts'

function envelope(root: ReturnType<typeof identity>, value: NetworkCommand, message = commandMessage(value)): NetworkEnvelope {
  return { command: value, proof: { signature: signMessage(root.privateKeyPem, message) } }
}

describe('command proofs', () => {
  it('accepts the actor signature over the domain-labelled command digest', () => {
    const root = identity()
    expect(send(network(root), root, birth(root.nodeId, identity())).ok).toBe(true)
  })

  it('rejects a command edited after signing', () => {
    const root = identity()
    const state = network(root)
    const op = birth(root.nodeId, identity())
    const value = command(state, root, op)
    const tampered: NetworkCommand = { ...value, operation: { ...op, hostAccountId: host() } }
    const rejection = no(applyNetworkCommand(state, envelope(root, tampered, commandMessage(value)), NOW))
    expect(rejection).toMatchObject({ reason: 'INVALID_PROOF', retry: 'never' })
  })

  it('rejects a signature made under the approval label', () => {
    const root = identity()
    const state = network(root)
    const op = birth(root.nodeId, identity())
    const value = command(state, root, op)
    const message = approvalMessage(state.network.networkId, op, 'approver', 1)
    expect(no(applyNetworkCommand(state, envelope(root, value, message), NOW)).reason).toBe('INVALID_PROOF')
  })

  it('refuses to sign with a malformed key', () => {
    expect(() => signMessage('not a key', 'message')).toThrow()
  })

  it('refuses an actor the network never registered', () => {
    const root = identity()
    const state = network(root)
    const stranger = identity()
    const value = command(state, root, birth(root.nodeId, identity()), { actorId: stranger.nodeId })
    expect(no(applyNetworkCommand(state, envelope(stranger, value), NOW)).reason).toBe('INVALID_PROOF')
  })

  it('refuses a signature over a different operation id', () => {
    const root = identity()
    const state = network(root)
    const value = command(state, root, birth(root.nodeId, identity()))
    const other = command(state, root, birth(root.nodeId, identity()), { opId: newOpId() })
    expect(no(applyNetworkCommand(state, envelope(root, value, commandMessage(other)), NOW)).reason).toBe('INVALID_PROOF')
  })

  it('refuses an actor whose identity was destroyed', () => {
    const root = identity()
    const state = network(root)
    const after = send(state, root, { type: 'node.destroy', nodeId: root.nodeId, reason: 'retired' })
    if (!after.ok) throw new Error(after.rejection.detail)
    const value = command(state, root, birth(root.nodeId, identity()))
    expect(no(applyNetworkCommand(after.state, envelope(root, value), NOW)).reason).toBe('INVALID_PROOF')
  })

  it('refuses a child key that is not an EC key', () => {
    const root = identity()
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    const operation = birth(root.nodeId, identity())
    expect(no(send(network(root), root, { ...operation, childKey: rsa }))).toMatchObject({ reason: 'INVALID_COMMAND', retry: 'never' })
  })
})
