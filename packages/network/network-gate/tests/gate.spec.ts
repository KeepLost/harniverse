/** The plugin: what it exports, what it mounts for one home, and what leaves with it. */
import { join } from 'node:path'
import { outboundPolicy, setOutboundPolicy, type OutboundPolicy } from '@deepseek-ai/dsh-http-proxy'
import type {} from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-network-authority'
import type { SignedDecision } from '@deepseek-ai/dsh-network-governance'
import { peerCallGateFor } from '@deepseek-ai/dsh-peer-client'
import type {} from '@deepseek-ai/dsh-peer-host'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Gate from '../src/index.ts'
import { ScriptedAuthority } from './support/authority.ts'
import { cleanup, mountGate, temporary } from './support/gate.ts'

const previousHome = process.env.DSH_HOME

afterEach(async () => {
  await cleanup()
  if (previousHome === undefined) Reflect.deleteProperty(process.env, 'DSH_HOME')
  else process.env.DSH_HOME = previousHome
})

describe('the network gate plugin', () => {
  it('is a function plugin the Loader mounts as its namespace', () => {
    expect(Gate.name).toBe('network-gate')
    expect('default' in Gate).toBe(false)
    expect(Object.keys(Gate).sort()).toEqual(['Config', 'apply', 'name'])
    expect(Gate.Config({ dshHome: '/home/agent/.dsh' })).toEqual({ dshHome: '/home/agent/.dsh' })
    expect(Gate.Config({})).toEqual({})
    expect(() => { Gate.Config({ dshHome: 5 } as never) }).toThrow()
  })

  it('installs the peer call gate, the outbound policy, and the gateway reviewer for the home it is configured with', async () => {
    const home = await temporary()
    const { ctx } = await mountGate({ config: { dshHome: join(home, 'under', '..') } })
    expect(peerCallGateFor(home)?.linkRequired).toBe(true)
    expect(outboundPolicy()).toBeDefined()
    expect(ctx.get('typertGatewayReviewer')).toBeDefined()
  })

  it('serves the home the environment names when the row names none', async () => {
    const home = await temporary()
    process.env.DSH_HOME = home
    await mountGate({ config: {} })
    expect(peerCallGateFor(home)?.linkRequired).toBe(true)
  })

  it('withdraws everything it contributed when its fiber is disposed', async () => {
    const previous: OutboundPolicy = { decide: async () => ({ kind: 'allow' }) }
    const restore = setOutboundPolicy(previous)
    const home = await temporary()
    const closeLink = vi.fn(async () => undefined)
    const { ctx, fiber } = await mountGate({
      config: { dshHome: home },
      provide: (ctx) => { ctx.provide('peerHost', { closeLink } as never) },
    })
    expect(outboundPolicy()).not.toBe(previous)
    await fiber.dispose()
    expect(peerCallGateFor(home)).toBeUndefined()
    expect(outboundPolicy()).toBe(previous)
    expect(ctx.get('typertGatewayReviewer')).toBeUndefined()
    const link = { linkId: '33333333-3333-4333-8333-333333333333', left: '22222222-2222-4222-8222-222222222222', right: 'self' }
    ctx.emit('network/decision', { decision: { delta: { kind: 'peerLink.closed', link } }, signature: 's' } as unknown as SignedDecision)
    expect(closeLink).not.toHaveBeenCalled()
    restore()
  })

  it('serves an ungoverned home without changing what it sends or who reviews it', async () => {
    const authority = new ScriptedAuthority()
    authority.governed = false
    const { ctx } = await mountGate({ authority })
    await expect(outboundPolicy()?.decide({ kind: 'http', url: new URL('https://orders.example/v1'), method: 'GET' })).resolves.toEqual({ kind: 'allow' })
    const proceed = vi.fn(async () => 'result')
    await expect(ctx.get('typertGatewayReviewer')?.review({ namespace: 'goals', method: 'list', args: {} }, 'goals/list', proceed)).resolves.toBe('result')
    expect(authority.asked).toEqual([])
  })
})
