/** Authorization requests rebuilt from untrusted JSON, and the endpoint targets a rule or a request may name. */

import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  authorize,
  issuePermit,
  parseAuthorizationInput,
  parseEnvelope,
  requestApprovalMessage,
  resourceDigestOf,
  scopeWithin,
  signMessage,
  targetCovers,
  type AuthorizationInput,
  type AuthorizationVerdict,
  type NetworkAction,
  type NetworkNodeId,
  type NetworkEnvelope,
  type NetworkOutcome,
  type NetworkSigner,
  type NetworkState,
  type RuleScope,
  type ScopeTarget,
} from '../src/index.ts'
import {
  BIRTH_ACCOUNT,
  command,
  create,
  delegated,
  failure,
  grant,
  identity,
  issue,
  type Identity,
  LATER,
  network,
  no,
  NOW,
  ok,
  send,
  signed,
} from './harness.ts'

const ORIGIN = 'https://orders.example'
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T
const unique = (): string => randomUUID()

/** One well-formed authorization request: a bare endpoint target, a canonical resource, and one approval. */
function request(): AuthorizationInput {
  const networkId = network(identity()).network.networkId
  const actor = identity()
  const approver = identity()
  const resource = { via: 'forward', nested: [1, 'two', true, null, { deep: [] }], attempts: 0 }
  const expiresAt = LATER
  const message = requestApprovalMessage(networkId, actor.nodeId, 'rest.call', resourceDigestOf(resource), expiresAt)
  return {
    actorId: actor.nodeId,
    action: 'rest.call',
    targets: [{ kind: 'node', id: actor.nodeId }, { kind: 'endpoint', id: 'http://127.0.0.1:8080' }],
    resource,
    approvals: [{ approverId: approver.nodeId, expiresAt, signature: signMessage(approver.privateKeyPem, message) }],
  }
}

/** One well-formed request as untrusted JSON that a test corrupts field by field. */
function shape(): Record<string, unknown> {
  return { ...wire(request()) }
}

/** The well-formed request with some members replaced. */
const corrupted = (patch: Record<string, unknown>): unknown => ({ ...shape(), ...patch })

/** One record without one member. */
function without(record: Record<string, unknown>, member: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== member))
}

/** Assert one value is refused with `INVALID_COMMAND` and the given detail. */
function refuses(value: unknown, detail: RegExp | string): void {
  const refusal = failure(() => parseAuthorizationInput(value))
  expect(refusal.reason).toBe('INVALID_COMMAND')
  if (typeof detail === 'string') expect(refusal.detail).toBe(detail)
  else expect(refusal.detail).toMatch(detail)
}

/** One resource nested `depth` arrays deep, the innermost holding `null`. */
function nestedArrays(depth: number): unknown {
  let value: unknown = null
  for (let level = 0; level < depth; level += 1) value = [value]
  return value
}

/** One resource nested `depth` objects deep, the innermost holding `null`. */
function nestedObjects(depth: number): unknown {
  let value: unknown = null
  for (let level = 0; level < depth; level += 1) value = { level: value }
  return value
}

/** R → A → B; A's rule is redelegable, so A may issue rules to B and B stands on an open path. */
function linked(): { root: Identity; a: Identity; b: Identity; state: NetworkState } {
  const { root, a, state: granted, ruleId } = delegated({ redelegable: true })
  const b = identity()
  return { root, a, b, state: create(granted, a, b, { basis: ruleId }).state }
}

const signerOf = (who: Identity): NetworkSigner => ({ sign: message => signMessage(who.privateKeyPem, message) })

/** Assert one submission was refused with `reason`, no retry, and exactly `detail`. */
function refusal(outcome: NetworkOutcome, reason: string, detail: string): void {
  expect(no(outcome)).toMatchObject({ reason, retry: 'never', detail })
}

/** One endpoint request target naming the concrete path it asks for. */
const on = (path: string): ScopeTarget => ({ kind: 'endpoint', id: ORIGIN, path })

describe('parseAuthorizationInput', () => {
  it('rebuilds a request with its targets, its canonical resource, and its approvals unchanged', () => {
    const input = request()
    expect(parseAuthorizationInput(wire(input))).toStrictEqual(input)
    expect(resourceDigestOf(parseAuthorizationInput(wire(input)).resource)).toBe(resourceDigestOf(input.resource))
    const bare = wire({ ...shape(), targets: [{ kind: 'endpoint', id: 'HTTP://127.0.0.1:80' }] })
    expect(parseAuthorizationInput(bare).targets).toStrictEqual([{ kind: 'endpoint', id: 'http://127.0.0.1' }])
  })

  it('refuses an unknown field, a missing one, a value that is no object, and an actor that is no node id', () => {
    const exactly = 'authorization must carry exactly actorId, action, targets, resource, approvals'
    refuses(corrupted({ extra: 1 }), exactly)
    refuses(without(shape(), 'approvals'), exactly)
    refuses('request', 'authorization must be an object')
    refuses(null, 'authorization must be an object')
    refuses([], 'authorization must be an object')
    refuses(corrupted({ actorId: 'me' }), 'actorId must be a lowercase UUID')
    refuses(corrupted({ actorId: '' }), 'actorId must be a string of 1 to 36 characters')
  })

  it('refuses an action outside the closed set', () => {
    const closed = /^action must be one of child\.create, child\.join, free\.start, peer\.open, peer\.use, .*file\.import, queue\.create$/
    for (const action of ['peer.delete', 'peer.close', 'rest', 'REST.CALL', 'child.create ']) {
      refuses(corrupted({ action }), closed)
    }
    refuses(corrupted({ action: '' }), 'action must be a string of 1 to 64 characters')
  })

  it('refuses a target of another kind, one without its id, or an endpoint origin it cannot normalize', () => {
    refuses(corrupted({ targets: [{ kind: 'service', id: ORIGIN }] }), 'target.kind must be one of node, subtree, host, endpoint')
    refuses(corrupted({ targets: [{ kind: 'node' }] }), 'target must carry exactly kind, id')
    refuses(corrupted({ targets: [{ kind: 'node', id: 'me' }] }), 'target.id must be a lowercase UUID')
    refuses(corrupted({ targets: [{ kind: 'host', id: 'u\u00efd:1' }] }), 'target.id must be visible ASCII')
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: `${ORIGIN}/api` }] }),
      'an endpoint is a bare http or https origin without a path')
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: 'orders.example' }] }), 'an endpoint is an absolute origin')
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: '' }] }), 'target.id must be a string of 1 to 2048 characters')
    refuses(corrupted({ targets: 'node' }), 'targets must be an array of at most 64 items')
    refuses(corrupted({ targets: [null] }), 'target must be an object')
  })

  it('refuses more than sixty-four targets or more than sixteen approvals', () => {
    const node: ScopeTarget = { kind: 'node', id: unique() as NetworkNodeId }
    const many = <T>(item: T, count: number): T[] => Array.from({ length: count }, () => item)
    refuses(corrupted({ targets: many(node, 65) }), 'targets must be an array of at most 64 items')
    expect(parseAuthorizationInput(wire({ ...shape(), targets: many(node, 64) })).targets).toHaveLength(64)
    const approval = { approverId: unique(), expiresAt: LATER, signature: 'AAAA' }
    const approvalsOf = (count: number): AuthorizationInput =>
      parseAuthorizationInput(wire({ ...shape(), approvals: many(approval, count) }))
    expect(approvalsOf(0).approvals).toStrictEqual([])
    expect(approvalsOf(1).approvals).toStrictEqual([approval])
    expect(approvalsOf(16).approvals).toHaveLength(16)
    refuses(corrupted({ approvals: many(approval, 17) }), 'approvals must be an array of at most 16 items')
  })

  it('refuses an approval in any shape but its own three fields', () => {
    const exactly = 'approval must carry exactly approverId, expiresAt, signature'
    const approval = (patch: unknown): unknown => ({ ...shape(), approvals: [patch] })
    refuses(approval({ approverId: unique(), expiresAt: LATER, signature: 'AAAA', role: 'approver' }), exactly)
    refuses(approval({ expiresAt: LATER, signature: 'AAAA' }), exactly)
    refuses(approval({ approverId: 'me', expiresAt: LATER, signature: 'AAAA' }), 'approval.approverId must be a lowercase UUID')
    refuses(approval({ approverId: unique(), expiresAt: -1, signature: 'AAAA' }),
      'approval.expiresAt must be a non-negative safe integer')
    refuses(approval({ approverId: unique(), expiresAt: LATER, signature: '' }),
      'approval.signature must be a string of 1 to 512 characters')
    refuses(approval({ approverId: unique(), expiresAt: LATER, signature: 'not+base64' }), 'approval.signature must be base64url')
    refuses(approval('AAAA'), 'approval must be an object')
  })

  it('refuses a resource that is not canonical JSON', () => {
    for (const resource of [undefined, (): void => {}, Symbol('resource'), 1n]) refuses(corrupted({ resource }), 'resource must be JSON')
    const fractional = [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, { nested: [0, [0.25]] }]
    for (const resource of fractional) refuses(corrupted({ resource }), 'resource must hold safe integers only')
    refuses(corrupted({ resource: Array.from({ length: 4097 }, () => 0) }), 'resource must be an array of at most 4096 items')
    refuses(corrupted({ resource: [undefined] }), 'resource must be JSON')
    refuses(corrupted({ resource: { nested: [undefined] } }), 'resource must be JSON')
  })

  it('bounds the resource at sixteen levels of nesting', () => {
    const resourceOf = (depth: number, nested: (depth: number) => unknown): unknown =>
      parseAuthorizationInput(wire({ ...shape(), resource: nested(depth) })).resource
    expect(resourceOf(16, nestedArrays)).toStrictEqual(nestedArrays(16))
    expect(resourceOf(16, nestedObjects)).toStrictEqual(nestedObjects(16))
    refuses(corrupted({ resource: nestedArrays(17) }), 'resource must be JSON')
    refuses(corrupted({ resource: nestedObjects(17) }), 'resource must be JSON')
  })

  it('keeps every scalar and array of a resource and drops the members that are undefined', () => {
    for (const resource of ['text', 7, 0, false, null, [], [1, 'a', [true, null]]]) {
      expect(parseAuthorizationInput(wire({ ...shape(), resource })).resource).toStrictEqual(resource)
    }
    const kept = { keep: 1, nested: { keep: 'x' }, list: [1, 'a'] }
    const parsed = parseAuthorizationInput(corrupted({
      resource: { keep: 1, drop: undefined, nested: { drop: undefined, keep: 'x' }, list: [1, 'a'] },
    }))
    expect(parsed.resource).toStrictEqual(kept)
    expect(resourceDigestOf(parsed.resource)).toBe(resourceDigestOf(kept))
  })
})

describe('endpoint targets', () => {
  const root = identity()
  const state = network(root)
  const covers = (outer: ScopeTarget, inner: ScopeTarget): boolean => targetCovers(state, outer, inner)
  const endpoint = (id = ORIGIN): ScopeTarget => ({ kind: 'endpoint', id })
  const get = { kind: 'endpoint', id: ORIGIN, method: 'GET' } as const
  const api = { kind: 'endpoint', id: ORIGIN, prefix: '/api' } as const

  it('cover only the very same origin, and no target of another kind', () => {
    expect(covers(endpoint(), endpoint())).toBe(true)
    const others = [
      'http://orders.example', 'https://orders.example:443', 'https://orders.example:8443',
      'https://api.orders.example', 'https://orders.example.evil', 'http://127.0.0.1:8080',
    ]
    for (const other of others) expect(covers(endpoint(), endpoint(other))).toBe(false)
    const node = { kind: 'node', id: root.nodeId } as const
    const kinds: readonly ScopeTarget[] = [node, { kind: 'subtree', id: root.nodeId }, { kind: 'host', id: BIRTH_ACCOUNT }]
    for (const other of kinds) {
      expect(covers(other, endpoint())).toBe(false)
      expect(covers(endpoint(), other)).toBe(false)
    }
    expect(covers(node, node)).toBe(true)
    expect(covers({ kind: 'subtree', id: root.nodeId }, node)).toBe(true)
  })

  it('cover only the method they are bound to, and never a request that carries no method', () => {
    const posted = { kind: 'endpoint', id: ORIGIN, method: 'POST', path: '/x' } as const
    expect(covers(get, { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/x' })).toBe(true)
    expect(covers(get, posted)).toBe(false)
    expect(covers(get, on('/x'))).toBe(false)
    expect(covers(get, endpoint())).toBe(false)
    expect(covers(endpoint(), { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/x' })).toBe(true)
  })

  it('cover the paths under their prefix segment by segment, never a look-alike, and never an unbound request', () => {
    for (const path of ['/api', '/api/', '/api/v1', '/api/v1/orders/1']) {
      expect(covers(api, on(path))).toBe(true)
      expect(covers(api, { kind: 'endpoint', id: ORIGIN, method: 'POST', path })).toBe(true)
    }
    for (const path of ['/xyz', '/', '/apix', '/api-v2', '/v1/api', 'api']) {
      expect(covers(api, on(path))).toBe(false)
    }
    expect(covers(api, { kind: 'endpoint', id: ORIGIN, prefix: '/api/v1' })).toBe(true)
    expect(covers(api, { kind: 'endpoint', id: ORIGIN, prefix: '/apix' })).toBe(false)
    expect(covers(api, endpoint())).toBe(false)
    expect(covers({ kind: 'endpoint', id: ORIGIN, prefix: '/' }, on('/anything'))).toBe(true)
  })

  it('bind the method and the prefix together', () => {
    const posts = { kind: 'endpoint', id: ORIGIN, method: 'POST', prefix: '/api' } as const
    expect(covers(posts, { kind: 'endpoint', id: ORIGIN, method: 'POST', path: '/api/v1' })).toBe(true)
    expect(covers(posts, { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1' })).toBe(false)
    expect(covers(posts, { kind: 'endpoint', id: ORIGIN, method: 'POST', path: '/other' })).toBe(false)
    expect(covers(posts, { kind: 'endpoint', id: ORIGIN, method: 'POST' })).toBe(false)
  })

  it('of a child rule lie inside its basis only when the basis covers the same origin, method, and path', () => {
    const bound: ScopeTarget = { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api' }
    const outer: RuleScope = { actions: ['rest.call'], targets: [bound] }
    const within = (actions: readonly NetworkAction[], targets: readonly ScopeTarget[]): boolean =>
      scopeWithin(state, { actions, targets }, outer)
    expect(within(['rest.call'], [bound])).toBe(true)
    expect(within(['rest.call'], [{ kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api/v1' }])).toBe(true)
    expect(within(['rest.call'], [{ kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1' }])).toBe(true)
    expect(within(['file.export'], [bound])).toBe(false)
    const beyond = [
      [{ kind: 'node', id: root.nodeId }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/apix' }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'POST', prefix: '/api' }],
      [{ kind: 'endpoint', id: ORIGIN, prefix: '/api' }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'GET' }],
      [{ kind: 'endpoint', id: ORIGIN }],
      [{ kind: 'endpoint', id: 'https://evil.example', method: 'GET', prefix: '/api' }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/v1' }, { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api/v1' }],
    ] as const
    for (const targets of beyond) expect(within(['rest.call'], targets)).toBe(false)
  })
})

describe('narrowed endpoint targets on the wire', () => {
  const bounds: readonly ScopeTarget[] = [
    { kind: 'endpoint', id: ORIGIN, method: 'PATCH', prefix: '/api' },
    { kind: 'endpoint', id: ORIGIN, method: 'get', prefix: '/api' },
    { kind: 'endpoint', id: ORIGIN, path: '/api/v1' },
    { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1' },
    { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api', path: '/api/v1' },
  ]
  /** The same targets as the parsers rebuild them. */
  const expected: readonly ScopeTarget[] = [
    { kind: 'endpoint', id: ORIGIN, method: 'PATCH', prefix: '/api' },
    { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api' },
    { kind: 'endpoint', id: ORIGIN, path: '/api/v1' },
    { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1' },
    { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api', path: '/api/v1' },
  ]
  const ruleBounds = bounds.filter(target => !('path' in target))
  /** GET on everything under `/api`, the bound most tests issue. */
  const gets: ScopeTarget = { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api' }

  it('are normalized by parseAuthorizationInput, which accepts the ones carrying a path', () => {
    expect(parseAuthorizationInput(wire({ ...shape(), targets: bounds })).targets).toStrictEqual(expected)
  })

  it('are normalized the same way inside a rule, which never accepts one carrying a path', () => {
    const { root: issuer, a, state: granted } = delegated()
    const rule = (targets: readonly ScopeTarget[]): NetworkEnvelope =>
      signed(issuer, command(granted, issuer, grant(a.nodeId, { actions: ['rest.call'], targets })))
    const ruleOnly = 'target must carry kind, id and only method, prefix'
    expect(failure(() => parseEnvelope(wire(rule(bounds)))).detail).toBe(ruleOnly)
    const carryingPath = grant(a.nodeId, { actions: ['rest.call'], targets: bounds })
    refusal(send(granted, issuer, carryingPath), 'INVALID_COMMAND', ruleOnly)
    // The parser rebuilds the bounds a rule may carry in their normalized form.
    const rebuilt = parseEnvelope(wire(rule(ruleBounds)))
    if (rebuilt.command.operation.type !== 'rule.delegate') throw new Error('expected a rule')
    expect(rebuilt.command.operation.rule.scope.targets).toStrictEqual(expected.slice(0, 2))
    // An author signs the command the root rebuilds, so a signature over the un-normalized text verifies nothing.
    const unnormalized = grant(a.nodeId, { actions: ['rest.call'], targets: ruleBounds })
    refusal(send(granted, issuer, unnormalized), 'INVALID_PROOF', 'signature or audience does not match the actor')
    const normalized = ok(send(granted, issuer, grant(a.nodeId, { actions: ['rest.call'], targets: expected.slice(0, 2) })))
    expect(normalized.rules.at(-1)?.scope.targets).toStrictEqual(expected.slice(0, 2))
  })

  it('refuse a field no request target names, or a bound no normalizer accepts', () => {
    const only = 'target must carry kind, id and only method, prefix, path'
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: ORIGIN, query: 'x=1' }] }), only)
    refuses(corrupted({ targets: [{ kind: 'endpoint', path: '/api' }] }), only)
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: ORIGIN, method: 'GET POST' }] }), 'a method is an HTTP token')
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: ORIGIN, method: '' }] }),
      'target.method must be a string of 1 to 32 characters')
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: ORIGIN, prefix: '/api/' }] }),
      'a path prefix starts with a slash and carries no query, fragment, or trailing slash')
    refuses(corrupted({ targets: [{ kind: 'endpoint', id: ORIGIN, path: '/api?x=1' }] }),
      'a request path starts with a slash and carries no query or fragment')
  })

  it('are issued normalized inside a rule, which then matches a request only inside its bounds', () => {
    const { root: issuer, a, state: granted } = delegated()
    const bounded = issue(granted, issuer, a.nodeId, { actions: ['rest.call'], targets: [gets] })
    expect(bounded.state.rules.at(-1)?.scope.targets).toStrictEqual([gets])
    const ask = (target: ScopeTarget): AuthorizationVerdict =>
      authorize(bounded.state, { actorId: a.nodeId, action: 'rest.call', targets: [target], now: NOW })
    const allowed: AuthorizationVerdict = { kind: 'delegated', rules: [bounded.ruleId] }
    expect(ask({ kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1' })).toEqual(allowed)
    expect(ask({ kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api' })).toEqual(allowed)
    const outside = [
      { kind: 'endpoint', id: ORIGIN, method: 'POST', path: '/api/v1' },
      { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/apix' },
      { kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/' },
      { kind: 'endpoint', id: ORIGIN, method: 'GET' },
      { kind: 'endpoint', id: ORIGIN },
      { kind: 'endpoint', id: 'https://evil.example', method: 'GET', path: '/api/v1' },
    ] as const
    for (const target of outside) expect(ask(target)).toEqual({ kind: 'none' })
  })

  it('let a deny rule on the endpoint win over an allow beside it', () => {
    const { root: issuer, a, state: granted } = delegated()
    const toApi: ScopeTarget = { kind: 'endpoint', id: ORIGIN, prefix: '/api' }
    const posts: ScopeTarget = { kind: 'endpoint', id: ORIGIN, method: 'POST' }
    const allowed = issue(granted, issuer, a.nodeId, { actions: ['rest.call'], targets: [toApi] })
    const denied = issue(allowed.state, issuer, a.nodeId, { actions: ['rest.call'], targets: [posts], effect: 'deny' })
    const ask = (target: ScopeTarget): AuthorizationVerdict =>
      authorize(denied.state, { actorId: a.nodeId, action: 'rest.call', targets: [target], now: NOW })
    expect(ask({ kind: 'endpoint', id: ORIGIN, method: 'POST', path: '/api/v1' })).toEqual({ kind: 'deny' })
    expect(ask({ kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1' })).toEqual({ kind: 'delegated', rules: [allowed.ruleId] })
  })

  it('carry a concrete path on an authorization request, which rides on to its permit', async () => {
    const { root: issuer, a, b, state: granted } = linked()
    const bounded = issue(granted, issuer, a.nodeId, { actions: ['rest.call'], targets: [gets] })
    const parsed = (target: ScopeTarget): AuthorizationInput =>
      parseAuthorizationInput(wire({
        actorId: a.nodeId,
        action: 'rest.call',
        targets: [target],
        resource: { via: 'forward' },
        approvals: [],
      }))
    const withPath = parsed({ kind: 'endpoint', id: ORIGIN, method: 'get', path: '/api/v1/' })
    expect(withPath.targets).toStrictEqual([{ kind: 'endpoint', id: ORIGIN, method: 'GET', path: '/api/v1/' }])
    const issued = await issuePermit(bounded.state, withPath, b.nodeId, signerOf(issuer), NOW)
    expect(issued).toMatchObject({
      kind: 'permit',
      permit: {
        actorId: a.nodeId,
        executorId: b.nodeId,
        action: 'rest.call',
        resourceDigest: resourceDigestOf(withPath.resource),
      },
    })
    const rejected = await issuePermit(bounded.state, parsed(on('/other')), b.nodeId, signerOf(issuer), NOW)
    expect(rejected).toMatchObject({
      kind: 'rejected',
      rejection: { reason: 'DENIED', retry: 'never', detail: 'no rule allows this action' },
    })
  })

  it('stay inside the endpoint bounds of their basis when a rule is delegated further', () => {
    const { root: issuer, a, b, state: granted } = linked()
    const bounded = issue(granted, issuer, a.nodeId, { actions: ['rest.call'], targets: [gets], redelegable: true })
    const child = (targets: readonly ScopeTarget[]): NetworkOutcome =>
      send(bounded.state, a, grant(b.nodeId, { actions: ['rest.call'], targets, basis: bounded.ruleId }))
    const narrow: ScopeTarget = { kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/api/v1' }
    expect(ok(child([narrow])).rules.at(-1)).toMatchObject({ holder: b.nodeId, issuer: a.nodeId, basis: bounded.ruleId })
    const beyond = [
      [{ kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/apix' }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'POST', prefix: '/api' }],
      [{ kind: 'endpoint', id: ORIGIN, prefix: '/api' }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'GET' }],
      [{ kind: 'endpoint', id: ORIGIN }],
      [{ kind: 'endpoint', id: 'https://evil.example', method: 'GET', prefix: '/api' }],
      [{ kind: 'endpoint', id: ORIGIN, method: 'GET', prefix: '/v1' }, narrow],
    ] as const
    for (const targets of beyond) {
      refusal(child(targets), 'SCOPE_VIOLATION', 'the rule exceeds its basis scope')
    }
  })
})
