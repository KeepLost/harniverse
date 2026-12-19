/** The gateway reviewer: a governed instance spends the permit a forwarded business call carries, and refuses a
 * coordinator's call without one. */
import { TypertGatewayError, type InvokeRemoteRequest, type TypertGatewayReviewer } from '@deepseek-ai/dsh-api-gateway'
import type {} from '@deepseek-ai/dsh-network-authority'
import { resourceDigestOf, NetworkError } from '@deepseek-ai/dsh-network-governance'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SELF, ScriptedAuthority } from './support/authority.ts'
import { cleanup, mountGate } from './support/gate.ts'

afterEach(cleanup)

const PERMIT = { permitId: 'permit-1', actorId: '44444444-4444-4444-8444-444444444444' }
type Grant = Extract<NonNullable<InvokeRemoteRequest['principal']>, { readonly kind: 'grant' }>

/** One approved Grant as the gateway attaches it to an invocation. */
function grant(name: string | undefined, capabilities: Grant['capabilities']): Grant {
  return {
    kind: 'grant', grantId: 'grant-1' as Grant['grantId'], ...(name === undefined ? {} : { name }), grantRevision: 1,
    capabilities, expiresAt: '2999-01-01T00:00:00.000Z',
  }
}

/** The Grant of a connected remote host, which forwards business calls to the instances behind it. */
const COORDINATOR = grant('remote-host-lab', ['harniverse.administer'])

/** One invocation as the gateway hands it to the reviewer. */
function invocation(init: { readonly principal?: InvokeRemoteRequest['principal']; readonly permit?: string } = {}): InvokeRemoteRequest {
  return {
    namespace: 'goals', method: 'list', args: {},
    ...(init.principal === undefined ? {} : { principal: init.principal }),
    ...(init.permit === undefined ? {} : { headers: new Headers({ 'x-dsh-network-permit': init.permit }) }),
  }
}

/** The reviewer the mounted gate provided. */
function reviewerOf(ctx: Awaited<ReturnType<typeof mountGate>>['ctx']): TypertGatewayReviewer {
  const reviewer = ctx.get('typertGatewayReviewer')
  if (reviewer === undefined) throw new Error('the gate provided no gateway reviewer')
  return reviewer
}

/** The refusal a review ended with; throws naming the case when it did not. */
async function refusalOf(run: () => Promise<unknown>): Promise<TypertGatewayError> {
  try {
    await run()
  } catch (error) {
    return error as TypertGatewayError
  }
  throw new Error('the review was not refused')
}

describe('the gateway reviewer', () => {
  it('changes nothing for a home bound to no network', async () => {
    const authority = new ScriptedAuthority()
    authority.governed = false
    const { ctx } = await mountGate({ authority })
    const proceed = vi.fn(async () => 'result')
    const request = invocation({ principal: COORDINATOR })
    await expect(reviewerOf(ctx).review(request, 'goals/list', proceed)).resolves.toBe('result')
    expect(proceed).toHaveBeenCalledOnce()
    expect(authority.consumed).toEqual([])
  })

  it('lets a caller that is not a Grant through, the owner of a bypass-mode instance included', async () => {
    const { ctx, authority } = await mountGate()
    const proceed = vi.fn(async () => 'result')
    const owner: NonNullable<InvokeRemoteRequest['principal']> = { kind: 'bypass', capabilities: ['harniverse.administer'] }
    await expect(reviewerOf(ctx).review(invocation(), 'goals/list', proceed)).resolves.toBe('result')
    await expect(reviewerOf(ctx).review(invocation({ principal: owner }), 'goals/list', proceed)).resolves.toBe('result')
    await expect(reviewerOf(ctx).review(invocation({ principal: owner, permit: 'not-json' }), 'goals/list', proceed)).resolves.toBe('result')
    expect(proceed).toHaveBeenCalledTimes(3)
    expect(authority.consumed).toEqual([])
  })

  it('refuses a coordinator Grant that forwards a business endpoint without a network permit', async () => {
    const { ctx, authority } = await mountGate()
    const proceed = vi.fn(async () => 'result')
    const refusal = await refusalOf(() => reviewerOf(ctx).review(invocation({ principal: COORDINATOR }), 'goals/list', proceed))
    expect(refusal).toBeInstanceOf(TypertGatewayError)
    expect(refusal).toMatchObject({ code: 'authorization-denied', endpoint: 'goals/list' })
    expect(refusal.message).toBe('typert gateway: goals/list: a forwarded business call carries no network permit')
    expect(proceed).not.toHaveBeenCalled()
    expect(authority.consumed).toEqual([])
  })

  it.each(['remoteRuntime/unlock', 'network/authorize', 'peer/challenge', 'peer/hello'])('lets a coordinator Grant forward the control endpoint %s without a permit', async (endpoint) => {
    const { ctx, authority } = await mountGate()
    const proceed = vi.fn(async () => 'result')
    await expect(reviewerOf(ctx).review(invocation({ principal: COORDINATOR }), endpoint, proceed)).resolves.toBe('result')
    expect(proceed).toHaveBeenCalledOnce()
    expect(authority.consumed).toEqual([])
  })

  it.each([
    ['a local owner', grant('owner', ['harniverse.administer'])],
    ['a Grant of another name', grant('network-node-11111111-1111-4111-8111-111111111111', ['harniverse.administer'])],
    ['a remote-host Grant without the administrative capability', grant('remote-host-lab', ['harniverse.network'])],
    ['a Grant whose name the provider did not supply', grant(undefined, ['harniverse.administer'])],
  ])('keeps the checks of %s on a business endpoint', async (_case, principal) => {
    const { ctx, authority } = await mountGate()
    const proceed = vi.fn(async () => 'result')
    await expect(reviewerOf(ctx).review(invocation({ principal }), 'goals/list', proceed)).resolves.toBe('result')
    expect(proceed).toHaveBeenCalledOnce()
    expect(authority.consumed).toEqual([])
  })

  it('verifies a presented permit against the exact call and runs the invocation inside its consumption', async () => {
    const { ctx, authority } = await mountGate()
    const proceed = vi.fn(async () => 'result')
    const request = invocation({ principal: COORDINATOR, permit: JSON.stringify(PERMIT) })
    await expect(reviewerOf(ctx).review(request, 'goals/list', proceed)).resolves.toBe('result')
    expect(authority.consumed).toEqual([{
      token: PERMIT,
      expected: {
        executorId: SELF, actorId: PERMIT.actorId, action: 'rest.call',
        resourceDigest: resourceDigestOf({ via: 'ssh-forward', instanceId: SELF, action: 'POST /api/goals/list' }),
      },
      ran: true,
    }])
    expect(proceed).toHaveBeenCalledOnce()
    expect(authority.asked).toEqual([])
  })

  it('verifies a permit presented to a control endpoint as well', async () => {
    const { ctx, authority } = await mountGate()
    authority.refusal = new NetworkError('EXPIRED', 'the permit has expired')
    const proceed = vi.fn(async () => 'result')
    const refusal = await refusalOf(() => reviewerOf(ctx).review(invocation({ principal: COORDINATOR, permit: JSON.stringify(PERMIT) }), 'remoteRuntime/unlock', proceed))
    expect(refusal).toMatchObject({ code: 'authorization-denied', endpoint: 'remoteRuntime/unlock' })
    expect(proceed).not.toHaveBeenCalled()
  })

  it('refuses a permit the authority refuses, carrying its reason, and runs nothing', async () => {
    const { ctx, authority } = await mountGate()
    authority.refusal = new NetworkError('EXPIRED', 'the permit has expired')
    const proceed = vi.fn(async () => 'result')
    const refusal = await refusalOf(() => reviewerOf(ctx).review(invocation({ principal: COORDINATOR, permit: JSON.stringify(PERMIT) }), 'goals/list', proceed))
    expect(refusal).toBeInstanceOf(TypertGatewayError)
    expect(refusal).toMatchObject({ code: 'authorization-denied', endpoint: 'goals/list' })
    expect(refusal.message).toBe('typert gateway: goals/list: EXPIRED: the permit has expired')
    expect(proceed).not.toHaveBeenCalled()
    expect(authority.consumed[0]).toMatchObject({ token: PERMIT, ran: false })
  })

  it.each([
    ['text that is not JSON', 'not-json', 'INVALID_PROOF: the permit is malformed'],
    ['a JSON document that names no actor', 'null', 'EXPIRED: the permit has expired'],
    ['an empty header', '', 'INVALID_PROOF: the permit is malformed'],
  ])('refuses %s as a permit', async (_case, header, message) => {
    const { ctx, authority } = await mountGate()
    authority.refusal = new NetworkError('EXPIRED', 'the permit has expired')
    const proceed = vi.fn(async () => 'result')
    const refusal = await refusalOf(() => reviewerOf(ctx).review(invocation({ principal: COORDINATOR, permit: header }), 'goals/list', proceed))
    expect(refusal).toMatchObject({ code: 'authorization-denied', message: `typert gateway: goals/list: ${message}` })
    expect(proceed).not.toHaveBeenCalled()
  })

  it('lets a failure outside the authority vocabulary and the invocation own failure keep their identity', async () => {
    const { ctx, authority } = await mountGate()
    const proceed = vi.fn(async () => {
      throw new Error('the business method failed')
    })
    authority.defect = new Error('the ledger is unreadable')
    await expect(reviewerOf(ctx).review(invocation({ principal: COORDINATOR, permit: JSON.stringify(PERMIT) }), 'goals/list', proceed)).rejects.toThrow('the ledger is unreadable')
    expect(proceed).not.toHaveBeenCalled()
    authority.defect = undefined
    await expect(reviewerOf(ctx).review(invocation({ principal: COORDINATOR, permit: JSON.stringify(PERMIT) }), 'goals/list', proceed)).rejects.toThrow('the business method failed')
    expect(proceed).toHaveBeenCalledOnce()
  })
})
