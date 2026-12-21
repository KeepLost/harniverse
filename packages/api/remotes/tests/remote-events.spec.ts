/** The forwarded-Host-event allowlist: the one control point over what a consumer can receive. */

import { expect, it } from 'vitest'
import { API_REMOTE_FORWARDED_EVENTS } from '../src/remote-events.ts'

it('forwards every paired-peer record transition, the revocation beside the pairing and the removal', () => {
  const forwarded: readonly string[] = API_REMOTE_FORWARDED_EVENTS
  expect(forwarded.filter(event => event.startsWith('peer/'))).toEqual(['peer/paired', 'peer/removed', 'peer/revoked'])
  expect(forwarded.indexOf('peer/revoked')).toBe(forwarded.indexOf('peer/removed') + 1)
  expect(new Set(forwarded).size).toBe(forwarded.length)
})

it('forwards the network authority decisions and acknowledgements in name order', () => {
  const forwarded: readonly string[] = API_REMOTE_FORWARDED_EVENTS
  expect(forwarded.filter(event => event.startsWith('network/'))).toEqual(['network/ack', 'network/decision'])
  expect(forwarded.indexOf('network/decision')).toBe(forwarded.indexOf('network/ack') + 1)
  expect(new Set(forwarded).size).toBe(forwarded.length)
})
