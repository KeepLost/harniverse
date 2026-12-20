/** The network profile through the real Loader: the shipped patch over an isolated Harness home, driven by `provideCmdline`. */

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { brandString } from '@deepseek-ai/dsh-brand'
import { internals as cmdlineInternals, provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import * as Authority from '@deepseek-ai/dsh-network-authority'
import { NetworkError, type NetworkId, type NetworkNodeId, type NetworkOpId } from '@deepseek-ai/dsh-network-governance'
import Storage from '@deepseek-ai/dsh-storage'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import { admit, boot, cleanup, commit, envelope, rooted } from '../../../network/network-authority/tests/harness.ts'
import type { Identity } from '../../../network/network-governance/tests/harness.ts'
import { internals } from '../src/internals.ts'
import * as Runner from '../src/index.ts'
import * as Startup from '../src/startup.ts'

const PATCH = new URL('../cordis.patch.yml', import.meta.url)
const directories: string[] = []
const originalHome = process.env.DSH_HOME

afterEach(async () => {
  if (originalHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = originalHome
  cmdlineInternals.stdout = process.stdout
  cmdlineInternals.stderr = process.stderr
  internals.stdout = process.stdout
  internals.stderr = process.stderr
  await cleanup()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })))
})

async function temporary(prefix: string): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), prefix))
  directories.push(path)
  return path
}

function publicKey(): string {
  return generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
}

/** The host binding of a start the host admission service admitted for this account without placing a slot. */
const ADMITTED = { networkHost: { hostAccountId: 'uid:1000', launch: 'exception' } }

interface Boot {
  ctx: Context
  code: number
  out: string
  err: string
}

/** The one JSON document an invocation printed on stdout. */
function document(result: Boot): Record<string, unknown> {
  expect(result.out.split('\n').filter(line => line !== '')).toHaveLength(1)
  return JSON.parse(result.out) as Record<string, unknown>
}

const MODULES = new Map<string, unknown>([
  ['@deepseek-ai/dsh-network-app/startup', Startup],
  ['@deepseek-ai/dsh-network-app', Runner],
  ['@deepseek-ai/dsh-storage', Storage],
  ['@deepseek-ai/dsh-storage-json', StorageJson],
  ['@deepseek-ai/dsh-storage-domain', StorageDomain],
  ['@deepseek-ai/dsh-network-authority', Authority],
])

/** Mount the shipped patch over an empty root with `args` as the command line and `services` published before any row. */
async function mount(
  args: string[],
  home: string,
  extraPatches: unknown[] = [],
  services: Record<string, unknown> = {},
): Promise<{ ctx: Context; exited: Promise<number>; capture: () => { out: string; err: string } }> {
  process.env.DSH_HOME = home
  let out = ''
  let err = ''
  const stdout = { write: (chunk: string) => { out += chunk; return true } }
  const stderr = { write: (chunk: string) => { err += chunk; return true } }
  cmdlineInternals.stdout = stdout
  cmdlineInternals.stderr = stderr
  internals.stdout = stdout
  internals.stderr = stderr
  const root = await temporary('dsh-network-app-root-')
  await writeFile(join(root, 'cordis.yml'), '[]\n')
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  ctx.provide('dshHomePath', dshHomePath)
  for (const [name, service] of Object.entries(services)) ctx.provide(name, service as never)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!MODULES.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return MODULES.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  const exited = new Promise<number>((resolve) => { provideCmdline(ctx, { args, exit: resolve }) })
  const patches = [...loadOverlayPatches('network-app test', fileURLToPath(PATCH)), ...extraPatches]
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(join(root, 'cordis.yml')).href, patches } })
  await ctx.loader.await()
  return { ctx, exited, capture: () => ({ out, err }) }
}

/** Run one operation to completion. */
async function invoke(args: string[], home: string, services: Record<string, unknown> = {}): Promise<Boot> {
  const { ctx, exited, capture } = await mount(args, home, [], services)
  const code = await exited
  const { out, err } = capture()
  await ctx.fiber.dispose()
  return { ctx, code, out, err }
}

/** Register one home as the root of a new network through the shipped command; returns its status. */
async function createHome(): Promise<{ home: string; status: Record<string, string> }> {
  const home = await temporary('dsh-network-app-home-')
  const result = await invoke(['create'], home, ADMITTED)
  expect(result).toMatchObject({ code: 0, err: '' })
  return { home, status: document(result) as Record<string, string> }
}

describe('dsh network status', () => {
  it('reports a home bound to no network, by name and as the default', async () => {
    const home = await temporary('dsh-network-app-home-')
    for (const args of [[], ['status']]) {
      const result = await invoke(args, home)
      expect(result).toMatchObject({ code: 0, err: '' })
      expect(result.out).toBe('{"mode":"none","revision":0,"offlineLeaseMaxMs":0,"acks":[]}\n')
    }
  })
})

describe('dsh network create', () => {
  it('refuses to register a root whose kernel account nothing names', async () => {
    const home = await temporary('dsh-network-app-home-')
    const result = await invoke(['create'], home)
    expect(result).toMatchObject({ code: 2, out: '' })
    expect(result.err).toBe('{"reason":"DENIED","detail":"name the kernel account this root runs under"}\n')
  })

  it('registers the root with its control origin and hosts, then answers the status alone', async () => {
    const home = await temporary('dsh-network-app-home-')
    const [first, second] = [publicKey(), publicKey()]
    const result = await invoke([
      'create', '--control-origin', 'https://Root.Example:443', '--host', `uid:1000=${first}`, '--host', `uid:1001=${second}`,
    ], home, ADMITTED)
    expect(result).toMatchObject({ code: 0, err: '' })
    const created = document(result)
    expect(created).toMatchObject({ mode: 'normal', revision: 0, acks: [] })
    expect(created.networkId).toMatch(/^[0-9a-f-]{36}$/)
    expect(created.rootId).toMatch(/^[0-9a-f-]{36}$/)
    expect(created.rootKey).toMatch(/^[A-Za-z0-9_-]+$/)
    // The control origin configures the authority of one invocation; the hosts are records of the network.
    const { controlOrigin, ...registered } = created
    expect(controlOrigin).toBe('https://root.example')
    const status = await invoke(['status'], home)
    expect(document(status)).toStrictEqual(registered)
    const stored = JSON.parse(await readFile(join(home, 'storages', 'network_authority.json'), 'utf8')) as { global: { hosts: unknown[] } }
    expect(stored.global.hosts).toEqual([{ hostAccountId: 'uid:1000', hostKey: first }, { hostAccountId: 'uid:1001', hostKey: second }])
  })

  it('is idempotent: an already-registered home prints its status and changes nothing', async () => {
    const { home, status } = await createHome()
    const again = await invoke(['create', '--host', `uid:1000=${publicKey()}`], home, ADMITTED)
    expect(again).toMatchObject({ code: 0, err: '' })
    expect(document(again)).toEqual(status)
    expect((await invoke(['topology'], home)).out).toContain(status.networkId!)
  })

  it('refuses a host key that is not an EC public key', async () => {
    const home = await temporary('dsh-network-app-home-')
    const result = await invoke(['create', '--host', 'uid:1000=not-a-key'], home, ADMITTED)
    expect(result).toMatchObject({ code: 2, out: '' })
    expect(result.err).toBe('{"reason":"INVALID_COMMAND","detail":"host.hostKey must be a base64url SPKI EC public key"}\n')
  })
})

describe('dsh network topology', () => {
  /** A rooted home whose tree holds one attached, one withdrawn, and one destroyed child, an endpoint, and a queue. */
  async function seeded(): Promise<{ home: string; networkId: string; rootId: string; children: string[] }> {
    const rig = await rooted()
    const members = [await admit(rig), await admit(rig), await admit(rig)]
    const opened = members[1]!.decision.decision.delta
    if (opened.kind !== 'admission.opened') throw new Error('the birth opened no admission')
    await commit(rig, { type: 'admission.withdraw', admissionId: opened.admission.admissionId, reason: 'withdrawn by the root' })
    await commit(rig, { type: 'node.destroy', nodeId: members[2]!.child.nodeId, reason: 'retired' })
    await commit(rig, { type: 'endpoint.register', endpointId: 'https://api.example', ownerId: members[0]!.child.nodeId })
    await commit(rig, { type: 'queue.register', queueId: 'orders', basis: 'root', approvals: [] })
    await rig.ctx.fiber.dispose()
    return {
      home: rig.home, networkId: rig.networkId, rootId: rig.root.nodeId, children: members.map(member => member.child.nodeId),
    }
  }

  it('fails for a home bound to no network', async () => {
    const home = await temporary('dsh-network-app-home-')
    const result = await invoke(['topology'], home)
    expect(result).toMatchObject({ code: 1, out: '' })
    expect(result.err).toBe('dsh network: this home is bound to no network\n')
  })

  it('prints each node under its parent edge, with its life, account, and admission', async () => {
    const { home, networkId, rootId, children } = await seeded()
    const [attached, withdrawn, destroyed] = children as [string, string, string]
    const result = await invoke(['topology'], home)
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(document(result)).toEqual({
      networkId, rootId, asOfRevision: 7,
      nodes: [
        { nodeId: rootId, parentId: null, life: 'live', hostAccountId: 'uid:1000', admission: 'none' },
        { nodeId: attached, parentId: rootId, life: 'live', hostAccountId: 'uid:9000', admission: 'attached' },
        { nodeId: withdrawn, parentId: rootId, life: 'live', hostAccountId: 'uid:9000', admission: 'withdrawn' },
        { nodeId: destroyed, parentId: null, life: 'destroyed', hostAccountId: 'uid:9000', admission: 'none' },
      ],
      endpoints: [{ endpointId: 'https://api.example', ownerId: attached, instanceId: attached, registeredRevision: 6 }],
      registrations: [{ networkId, brokerId: rootId, queueId: 'orders', registeredRevision: 7 }],
    })
  })
})

describe('dsh network hand-over', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

  it('refuses from a home that is not a root', async () => {
    const home = await temporary('dsh-network-app-home-')
    const result = await invoke(['hand-over', 'a', 'b', 'c'], home, ADMITTED)
    expect(result).toMatchObject({ code: 2, out: '' })
    expect(result.err).toBe('{"reason":"DENIED","detail":"only the root hands its network over"}\n')
  })

  it('freezes the root for the named network and hands its tree over under a ten-minute consent', async () => {
    const source = await createHome()
    const target = await createHome()
    const before = Date.now()
    const result = await invoke(['hand-over', target.status.networkId!, target.status.rootId!, target.status.rootKey!], source.home, ADMITTED)
    expect(result).toMatchObject({ code: 0, err: '' })
    const handover = document(result)
    expect(handover).toMatchObject({
      networkId: source.status.networkId, rootId: source.status.rootId, rootKey: source.status.rootKey,
      snapshot: {
        networkId: source.status.networkId,
        nodes: [{ nodeId: source.status.rootId, identityKey: source.status.rootKey, hostAccountId: 'uid:1000', life: 'live' }],
        edges: [],
      },
      consent: { approverId: source.status.rootId, role: 'child', expiresAt: handover.expiresAt },
    })
    expect(handover.opId).toMatch(UUID)
    expect(handover.digest).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(handover.expiresAt).toBeGreaterThan(before)
    expect(handover.expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
    const frozen = document(await invoke(['status'], source.home, ADMITTED))
    expect(frozen.revision).toBe(1)
    expect(frozen.successor).toEqual({
      networkId: target.status.networkId, rootId: target.status.rootId, rootKey: target.status.rootKey,
      opId: handover.opId, digest: handover.digest, phase: 'frozen',
    })
  })

  it('bounds the consent with --ttl-ms and refuses a second hand-over', async () => {
    const source = await createHome()
    const target = await createHome()
    const targetIds = [target.status.networkId!, target.status.rootId!, target.status.rootKey!]
    const handed = await invoke(['hand-over', ...targetIds, '--ttl-ms', '1000'], source.home, ADMITTED)
    expect(handed).toMatchObject({ code: 0, err: '' })
    expect(document(handed).expiresAt).toBeLessThanOrEqual(Date.now() + 1_000)
    const again = await invoke(['hand-over', ...targetIds], source.home, ADMITTED)
    expect(again).toMatchObject({ code: 2, out: '' })
    expect(again.err).toBe('{"reason":"NETWORK_FROZEN","detail":"this network is frozen for a merge; nothing else commits here"}\n')
  })
})

describe('dsh network resolve', () => {
  it('is idle for a home that is not a frozen root', async () => {
    const home = await temporary('dsh-network-app-home-')
    expect(document(await invoke(['resolve'], home))).toEqual({ kind: 'idle' })
    const rooted = await createHome()
    expect(document(await invoke(['resolve'], rooted.home, ADMITTED))).toEqual({ kind: 'idle' })
  })

  it('waits while the frozen root reaches no host admission service that would answer', async () => {
    const source = await createHome()
    const target = await createHome()
    await invoke(['hand-over', target.status.networkId!, target.status.rootId!, target.status.rootKey!], source.home, ADMITTED)
    expect(document(await invoke(['resolve'], source.home, ADMITTED))).toEqual({ kind: 'waiting', reason: 'no host admission service answers for this account' })
    expect(document(await invoke(['status'], source.home, ADMITTED))).toMatchObject({ successor: { phase: 'frozen' } })
  })

  it('restores the root once its host holds the target network\'s seal of the merge', async () => {
    const source = await createHome()
    const target = await createHome()
    const handover = document(await invoke(['hand-over', target.status.networkId!, target.status.rootId!, target.status.rootKey!], source.home, ADMITTED))
    const seal = await sealOf(target, handover.opId as string)
    // The host client the launcher composes for a managed start, answering with the sealed termination alone.
    const host = {
      networkHost: { hostAccountId: 'uid:1000', launch: 'managed' },
      networkHostClient: {
        call: async (method: string, _params: unknown) => {
          expect(method).toBe('host.status')
          return { account: { hostAccountId: 'uid:1000', terminated: { opId: handover.opId, decision: seal } } }
        },
      },
    }
    const result = await invoke(['resolve'], source.home, host)
    expect(result).toMatchObject({ code: 0, err: '' })
    const resolution = document(result)
    expect(resolution).toMatchObject({
      kind: 'restored',
      record: { decision: { networkId: source.status.networkId, revision: 2, operation: 'subtree.restore', actor: source.status.rootId } },
    })
    expect((resolution.record as { signature: unknown }).signature).toMatch(/^[A-Za-z0-9_-]+$/)
    expect((resolution.record as { decision: { delta: { termination: unknown } } }).decision.delta.termination).toEqual(seal)
    const status = document(await invoke(['status'], source.home, ADMITTED))
    expect(status.revision).toBe(2)
    expect('successor' in status).toBe(false)
  })
})

/** The target root's seal of one operation id: the `op.abort` record it commits under that very id. */
async function sealOf(target: { home: string; status: Record<string, string> }, opId: string): Promise<unknown> {
  const root: Identity = {
    nodeId: brandString<NetworkNodeId>(target.status.rootId!),
    publicKey: target.status.rootKey!,
    privateKeyPem: await readFile(join(target.home, 'peers', 'identity.pem'), 'utf8'),
  }
  const back = await boot(target.home, { authority: { hostAccountId: 'uid:1000' } })
  try {
    const answer = await back.networkAuthority.apply({
      envelope: envelope(
        brandString<NetworkId>(target.status.networkId!), 0, root,
        { type: 'op.abort', reason: 'sealed without a merge' }, { opId: brandString<NetworkOpId>(opId) },
      ),
    })
    if (!answer.ok) throw new Error(`the target refused its seal: ${answer.rejection.detail}`)
    const seal = back.networkAuthority.recordAt(1)
    if (seal === undefined) throw new Error('the target committed no seal')
    return seal
  } finally {
    await back.fiber.dispose()
  }
}

describe('dsh network follow', () => {
  it('reports that nothing moved, with the status that stands', async () => {
    const home = await temporary('dsh-network-app-home-')
    const unbound = await invoke(['follow'], home)
    expect(unbound).toMatchObject({ code: 0, err: '' })
    expect(document(unbound)).toEqual({ moved: false, status: { mode: 'none', revision: 0, offlineLeaseMaxMs: 0, acks: [] } })
    const rooted = await createHome()
    expect(document(await invoke(['follow'], rooted.home, ADMITTED))).toEqual({ moved: false, status: rooted.status })
  })
})

describe('dsh network endpoint', () => {
  const OUTSIDE = 'instance:1f1e1d1c-1b1a-4918-8716-151413121100'

  it('registers the addresses this home serves and releases one, keeping its record', async () => {
    const { home, status } = await createHome()
    const registered = await invoke(['endpoint', 'register', 'https://api.example'], home, ADMITTED)
    expect(registered).toMatchObject({ code: 0, err: '' })
    const receipt = document(registered)
    expect(receipt).toMatchObject({ revision: 1, affectedIds: ['https://api.example'] })
    expect(receipt.opId).toMatch(/^[0-9a-f]{8}-[0-9a-f-]{27}$/)
    // A serving node may be named for an origin; an outside endpoint is its runtime's id alone.
    const served = await invoke(['endpoint', 'register', 'https://served.example', '--instance', status.rootId!], home, ADMITTED)
    expect(document(served)).toMatchObject({ revision: 2, affectedIds: ['https://served.example'] })
    const outside = await invoke(['endpoint', 'register', OUTSIDE], home, ADMITTED)
    expect(document(outside)).toMatchObject({ revision: 3, affectedIds: [OUTSIDE] })
    const released = await invoke(['endpoint', 'release', 'https://api.example', '--reason', 'retired'], home, ADMITTED)
    expect(released).toMatchObject({ code: 0, err: '' })
    expect(document(released)).toMatchObject({ revision: 4, affectedIds: ['https://api.example'] })
    expect(document(await invoke(['topology'], home, ADMITTED)).endpoints).toEqual([
      { endpointId: 'https://api.example', ownerId: status.rootId, instanceId: status.rootId, registeredRevision: 1, releasedRevision: 4 },
      { endpointId: 'https://served.example', ownerId: status.rootId, instanceId: status.rootId, registeredRevision: 2 },
      { endpointId: OUTSIDE, ownerId: status.rootId, registeredRevision: 3 },
    ])
  })

  it('refuses an endpoint that is already registered, a serving node that is not live, and an unknown release', async () => {
    const { home } = await createHome()
    await invoke(['endpoint', 'register', 'https://api.example'], home, ADMITTED)
    const again = await invoke(['endpoint', 'register', 'https://api.example'], home, ADMITTED)
    expect(again).toMatchObject({ code: 2, out: '' })
    expect(again.err).toBe('{"reason":"INVALID_COMMAND","detail":"the endpoint is already registered"}\n')
    const unserved = await invoke(['endpoint', 'register', 'https://other.example', '--instance', OUTSIDE.slice('instance:'.length)], home, ADMITTED)
    expect(unserved).toMatchObject({ code: 2, out: '' })
    expect(unserved.err).toBe('{"reason":"NOT_FOUND","detail":"the serving node is not a live node"}\n')
    const unknown = await invoke(['endpoint', 'release', 'https://missing.example', '--reason', 'retired'], home, ADMITTED)
    expect(unknown).toMatchObject({ code: 2, out: '' })
    expect(unknown.err).toBe('{"reason":"NOT_FOUND","detail":"unknown endpoint"}\n')
  })

  it('refuses from a home bound to no network', async () => {
    const home = await temporary('dsh-network-app-home-')
    const result = await invoke(['endpoint', 'register', 'https://api.example'], home)
    expect(result).toMatchObject({ code: 2, out: '' })
    expect(result.err).toBe('{"reason":"AUTHORITY_UNAVAILABLE","detail":"no network is registered here"}\n')
  })
})

describe('dsh network entries', () => {
  /** The kernel account the test process runs under, as the runner records every command it submits. */
  const ACCOUNT = process.getuid === undefined ? userInfo().username : `uid:${String(process.getuid())}`

  it('prints an empty page for a home whose log holds nothing, which only that can produce', async () => {
    const { home } = await createHome()
    const result = await invoke(['entries'], home)
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(document(result)).toMatchObject({ from: 0, entries: [], gaps: [] })
  })

  it('prints each local entry of the period with the account and lease it was recorded under, and cuts the period at --from and --to', async () => {
    const { home, status } = await createHome()
    const before = Date.now()
    const registered = await invoke(['endpoint', 'register', 'https://api.example'], home, ADMITTED)
    const receipt = document(registered)
    const released = await invoke(['endpoint', 'release', 'https://api.example', '--reason', 'retired'], home, ADMITTED)
    const after = Date.now()
    const result = await invoke(['entries'], home)
    expect(result).toMatchObject({ code: 0, err: '' })
    const page = document(result) as { from: number; to: number; entries: (Record<string, unknown> & { at: number })[]; gaps: unknown[] }
    expect(page.from).toBe(0)
    expect(page.to).toBeGreaterThanOrEqual(after)
    expect(page.gaps).toEqual([])
    expect(page.entries).toHaveLength(2)
    expect(page.entries[0]).toMatchObject({
      kind: 'entry', seq: 1, networkId: status.networkId, principal: ACCOUNT, auth: 'home-lease',
      opId: receipt.opId, request: { type: 'endpoint.register', ids: { endpointId: 'https://api.example' } },
    })
    expect(page.entries[0]?.at).toBeGreaterThanOrEqual(before)
    expect(page.entries[0]?.at).toBeLessThanOrEqual(after)
    expect(page.entries[1]).toMatchObject({ seq: 2, principal: ACCOUNT, auth: 'home-lease', opId: document(released).opId, request: { type: 'endpoint.release' } })
    // The reason text is not part of what the log records.
    expect(result.out).not.toContain('retired')
    const later = document(await invoke(['entries', '--from', String(after + 60_000)], home))
    expect(later).toMatchObject({ from: after + 60_000, entries: [], gaps: [] })
    const bounded = document(await invoke(['entries', '--to', String(after)], home)) as { entries: unknown[] }
    expect(bounded.entries).toHaveLength(2)
  })

  it('names the principal after the numeric identity where the platform has one, and after the user name otherwise', async () => {
    const { home } = await createHome()
    const held = Object.getOwnPropertyDescriptor(process, 'getuid')
    try {
      Object.defineProperty(process, 'getuid', { value: (): number => 4242, configurable: true })
      await invoke(['endpoint', 'register', 'https://api.example'], home, ADMITTED)
      Object.defineProperty(process, 'getuid', { value: undefined, configurable: true })
      await invoke(['endpoint', 'release', 'https://api.example', '--reason', 'retired'], home, ADMITTED)
    } finally {
      if (held === undefined) Reflect.deleteProperty(process, 'getuid')
      else Object.defineProperty(process, 'getuid', held)
    }
    const page = document(await invoke(['entries'], home)) as { entries: { principal: string }[] }
    expect(page.entries.map(entry => entry.principal)).toEqual(['uid:4242', userInfo().username])
  })

  it('prints a gap where the medium lost or cannot read records, never an empty history', async () => {
    const { home } = await createHome()
    await invoke(['endpoint', 'register', 'https://api.example'], home, ADMITTED)
    await invoke(['endpoint', 'release', 'https://api.example', '--reason', 'retired'], home, ADMITTED)
    // The second record becomes unreadable while no authority holds the home.
    const path = join(home, 'storages', 'network_authority.json')
    const stored = JSON.parse(await readFile(path, 'utf8')) as { tables: { entries: Record<string, unknown> } }
    stored.tables.entries['2'] = { kind: 'entry', seq: 'unreadable' }
    await writeFile(path, JSON.stringify(stored))
    const result = await invoke(['entries'], home)
    expect(result).toMatchObject({ code: 0, err: '' })
    const page = document(result) as { entries: { seq: number }[]; gaps: { from: number; to: number; cause: string; detail: string }[] }
    expect(page.entries.map(entry => entry.seq)).toEqual([1])
    expect(page.gaps).toMatchObject([{ cause: 'damaged', detail: 'records 2 are missing or unreadable' }])
    expect(page.gaps[0]?.from).toBeLessThanOrEqual(page.gaps[0]?.to as number)
  })
})

describe('command line', () => {
  const IDS = ['0f0e0d0c-0b0a-4908-8706-050403020100', '1f1e1d1c-1b1a-4918-8716-151413121100', 'KEY'] as const
  const KEY = publicKey()

  /** Mount `args` and read the published startup values once the invocation settled. */
  async function operation(args: string[], home: string): Promise<Record<string, unknown>> {
    const { ctx, exited } = await mount(args, home)
    const values = { ...ctx.get('networkStartup') as Record<string, unknown> }
    await exited
    await ctx.fiber.dispose()
    return values
  }

  it('reports by default, by name, and selects every operation with its arguments', async () => {
    const home = await temporary('dsh-network-app-home-')
    expect(await operation([], home)).toEqual({ operation: 'status' })
    for (const name of ['status', 'topology', 'resolve', 'follow', 'entries']) {
      expect(await operation([name], home)).toEqual({ operation: name })
    }
    expect(await operation(['entries', '--from', '2027-01-15T08:00:00.000Z', '--to', '1800000000000'], home))
      .toEqual({ operation: 'entries', from: Date.parse('2027-01-15T08:00:00.000Z'), to: 1_800_000_000_000 })
    expect(await operation(['create', '--control-origin', 'https://Root.Example:443', '--host', `uid:1000=${KEY}`, '--host', `uid:1001=${KEY}`], home))
      .toEqual({
        operation: 'create', controlOrigin: 'https://root.example',
        hosts: [{ hostAccountId: 'uid:1000', hostKey: KEY }, { hostAccountId: 'uid:1001', hostKey: KEY }],
      })
    expect(await operation(['hand-over', ...IDS], home)).toEqual({ operation: 'hand-over', networkId: IDS[0], rootId: IDS[1], rootKey: IDS[2] })
    expect(await operation(['hand-over', ...IDS, '--ttl-ms', '5000'], home))
      .toEqual({ operation: 'hand-over', networkId: IDS[0], rootId: IDS[1], rootKey: IDS[2], ttlMs: 5000 })
    expect(await operation(['endpoint', 'register', 'https://api.example', '--instance', IDS[1]], home))
      .toEqual({ operation: 'endpoint.register', endpointId: 'https://api.example', instanceId: IDS[1] })
    expect(await operation(['endpoint', 'release', 'https://api.example', '--reason', 'retired'], home))
      .toEqual({ operation: 'endpoint.release', endpointId: 'https://api.example', reason: 'retired' })
  })

  it('prints help without mounting the authority or the runner', async () => {
    const home = await temporary('dsh-network-app-home-')
    const { ctx, exited, capture } = await mount(['--help'], home)
    expect(await exited).toBe(0)
    const { out, err } = capture()
    expect(err).toBe('')
    expect(out).toContain('Usage: dsh network')
    for (const name of ['status', 'create', 'topology', 'hand-over', 'resolve', 'follow', 'entries', 'endpoint']) expect(out).toContain(name)
    expect(ctx.get('networkStartup')).toBeUndefined()
    expect(ctx.get('networkAuthority')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('rejects a malformed invocation as a usage error before the authority mounts', async () => {
    const home = await temporary('dsh-network-app-home-')
    const origin = await invoke(['create', '--control-origin', 'ftp://root.example/path'], home)
    expect(origin).toMatchObject({ code: 1, out: '' })
    expect(origin.err).toContain('error: invalid --control-origin: a bare http or https origin without a path is required, got "ftp://root.example/path"')
    const host = await invoke(['create', '--host', 'uid:1000'], home)
    expect(host.code).toBe(1)
    expect(host.err).toContain('error: --host takes <account>=<key>, got "uid:1000"')
    for (const ttl of ['0', 'abc', '1.5']) {
      const result = await invoke(['hand-over', ...IDS, '--ttl-ms', ttl], home)
      expect(result.code).toBe(1)
      expect(result.err).toContain(`error: --ttl-ms takes a positive whole number of milliseconds, got "${ttl}"`)
    }
    const unknown = await invoke(['frobnicate'], home)
    expect(unknown.code).toBe(1)
    expect(unknown.err).toContain('error: too many arguments. Expected 0 arguments but got 1: frobnicate')
    const missing = await invoke(['hand-over', ...IDS.slice(0, 1)], home)
    expect(missing.code).toBe(1)
    expect(missing.err).toContain("required argument 'rootId'")
    const reasonless = await invoke(['endpoint', 'release', 'https://api.example'], home)
    expect(reasonless.code).toBe(1)
    expect(reasonless.err).toContain("required option '--reason <text>' not specified")
    const bare = await invoke(['endpoint'], home)
    expect(bare.code).toBe(1)
    expect(bare.err).toContain('Usage: dsh network endpoint')
    for (const flag of ['--from', '--to']) {
      const period = await invoke(['entries', flag, 'yesterday'], home)
      expect(period.code).toBe(1)
      expect(period.err).toContain(`error: ${flag} takes an ISO 8601 time or Unix milliseconds, got "yesterday"`)
    }
    expect(origin.ctx.get('networkAuthority')).toBeUndefined()
  })

  it('bridges every startup field into the rows of the shipped patch', async () => {
    const home = await temporary('dsh-network-app-home-')
    const fields = new Set<string>()
    const invocations = [
      [], ['create', '--control-origin', 'http://127.0.0.1:4000', '--host', `uid:1000=${KEY}`], ['hand-over', ...IDS, '--ttl-ms', '5000'],
      ['entries', '--from', '1800000000000', '--to', '1800000001000'],
      ['endpoint', 'register', 'https://api.example', '--instance', IDS[1]], ['endpoint', 'release', 'https://api.example', '--reason', 'retired'],
    ]
    for (const args of invocations) {
      for (const field of Object.keys(await operation(args, home))) fields.add(field)
    }
    expect(fields).toEqual(new Set([
      'operation', 'controlOrigin', 'hosts', 'networkId', 'rootId', 'rootKey', 'ttlMs', 'from', 'to', 'endpointId', 'instanceId', 'reason',
    ]))
    const shipped = await readFile(PATCH, 'utf8')
    const authorityRow = shipped.slice(shipped.indexOf('id: network-authority'), shipped.indexOf('id: network-runner'))
    expect(authorityRow).toContain('inject: [networkStartup]')
    expect(authorityRow).toContain('!!js ctx.networkStartup.controlOrigin')
    const runnerRow = shipped.slice(shipped.indexOf('id: network-runner'))
    for (const field of fields) {
      expect(runnerRow, `cordis.patch.yml must bridge networkStartup.${field} into the runner row`).toContain(`!!js ctx.networkStartup.${field}`)
    }
  })
})

describe('runner without a Loader', () => {
  /** A launcher-less context publishing one authority, recording every exit code and every line the runner writes. */
  function launcher(authority: unknown): { ctx: Context; codes: number[]; out: () => string; err: () => string } {
    const codes: number[] = []
    let out = ''
    let err = ''
    internals.stdout = { write: (chunk: string) => { out += chunk; return true } }
    internals.stderr = { write: (chunk: string) => { err += chunk; return true } }
    const ctx = new Context()
    ctx.provide('appExit', (code: number) => { codes.push(code) })
    ctx.provide('networkAuthority', authority as never)
    return { ctx, codes, out: () => out, err: () => err }
  }

  it('refuses when the launcher provided no exit request', () => {
    const ctx = { get: () => undefined } as unknown as Context
    expect(() => { Runner.apply(ctx, { operation: 'status' }) }).toThrow('the launcher must provide ctx.appExit')
  })

  it('names an argument a row configured outside the commander tree left out', async () => {
    const run = launcher({})
    Runner.apply(run.ctx, { operation: 'hand-over' })
    await vi.waitFor(() => { expect(run.codes).toEqual([1]) })
    expect(run.out()).toBe('')
    expect(run.err()).toBe('dsh network: hand-over requires a network id\n')
    const release = launcher({})
    Runner.apply(release.ctx, { operation: 'endpoint.release', endpointId: 'https://api.example' })
    await vi.waitFor(() => { expect(release.codes).toEqual([1]) })
    expect(release.err()).toBe('dsh network: endpoint.release requires a reason\n')
    await Promise.all([run, release].map(one => one.ctx.fiber.dispose()))
  })

  it('prints a typed refusal as JSON on stderr and exits 2', async () => {
    const run = launcher({ status: () => Promise.reject(new NetworkError('DENIED', 'only the root hands its network over')) })
    Runner.apply(run.ctx, { operation: 'status' })
    await vi.waitFor(() => { expect(run.codes).toEqual([2]) })
    expect(run.out()).toBe('')
    expect(run.err()).toBe('{"reason":"DENIED","detail":"only the root hands its network over"}\n')
    await run.ctx.fiber.dispose()
  })

  it('reads the refusal the Remote guard of create carries, keeping a message of another shape as it came', async () => {
    const carried = launcher({
      create: () => Promise.reject(new RemoteError('network-failed', 'network: DENIED (name the kernel account this root runs under)', { reason: 'DENIED', retry: 'never' })),
    })
    Runner.apply(carried.ctx, { operation: 'create' })
    await vi.waitFor(() => { expect(carried.codes).toEqual([2]) })
    expect(carried.err()).toBe('{"reason":"DENIED","detail":"name the kernel account this root runs under"}\n')
    const kept = launcher({ create: () => Promise.reject(new RemoteError('network-failed', 'kept as it came', { reason: 'DENIED' })) })
    Runner.apply(kept.ctx, { operation: 'create' })
    await vi.waitFor(() => { expect(kept.codes).toEqual([2]) })
    expect(kept.err()).toBe('{"reason":"DENIED","detail":"kept as it came"}\n')
    await Promise.all([carried, kept].map(run => run.ctx.fiber.dispose()))
  })

  it('reports a Remote failure that is no network refusal, or names no reason, as any other failure', async () => {
    const other = launcher({ status: () => Promise.reject(new RemoteError('other-failed', 'not the network', { reason: 'DENIED' })) })
    Runner.apply(other.ctx, { operation: 'status' })
    await vi.waitFor(() => { expect(other.codes).toEqual([1]) })
    expect(other.err()).toBe('dsh network: not the network\n')
    const nameless = launcher({ status: () => Promise.reject(new RemoteError('network-failed', 'network: made up', {})) })
    Runner.apply(nameless.ctx, { operation: 'status' })
    await vi.waitFor(() => { expect(nameless.codes).toEqual([1]) })
    expect(nameless.err()).toBe('dsh network: network: made up\n')
    await Promise.all([other, nameless].map(run => run.ctx.fiber.dispose()))
  })

  it('reports a rejection that is not an Error and one that is, each with exit 1', async () => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the runner must also report a rejection that carries no Error
    const plain = launcher({ status: () => Promise.reject('plain failure') })
    Runner.apply(plain.ctx, { operation: 'status' })
    await vi.waitFor(() => { expect(plain.codes).toEqual([1]) })
    expect(plain.err()).toBe('dsh network: plain failure\n')
    const failed = launcher({ follow: () => Promise.reject(new Error('the host did not answer')) })
    Runner.apply(failed.ctx, { operation: 'follow' })
    await vi.waitFor(() => { expect(failed.codes).toEqual([1]) })
    expect(failed.out()).toBe('')
    expect(failed.err()).toBe('dsh network: the host did not answer\n')
    await Promise.all([plain.ctx, failed.ctx].map(ctx => ctx.fiber.dispose()))
  })

  it('prints the outcome a settlement reports as it stands', async () => {
    const record = { decision: { revision: 2 }, signature: 'record' }
    const outcomes = [
      [{ kind: 'moved' }, '{"kind":"moved"}\n'],
      [{ kind: 'restored', record }, `{"kind":"restored","record":${JSON.stringify(record)}}\n`],
      [{ kind: 'waiting', reason: 'the host holds neither a confirmed slot nor a sealed termination' }, '{"kind":"waiting","reason":"the host holds neither a confirmed slot nor a sealed termination"}\n'],
    ] as const
    for (const [outcome, output] of outcomes) {
      const run = launcher({ resolve: async () => outcome })
      Runner.apply(run.ctx, { operation: 'resolve' })
      await vi.waitFor(() => { expect(run.codes).toEqual([0]) })
      expect(run.out()).toBe(output)
      await run.ctx.fiber.dispose()
    }
    const rejected = launcher({ resolve: () => Promise.reject(new Error('the host did not answer')) })
    Runner.apply(rejected.ctx, { operation: 'resolve' })
    await vi.waitFor(() => { expect(rejected.codes).toEqual([1]) })
    expect(rejected.out()).toBe('')
    expect(rejected.err()).toBe('dsh network: the host did not answer\n')
    const followed = launcher({ follow: async () => true, status: async () => ({ mode: 'normal' }) })
    Runner.apply(followed.ctx, { operation: 'follow' })
    await vi.waitFor(() => { expect(followed.codes).toEqual([0]) })
    expect(followed.out()).toBe('{"moved":true,"status":{"mode":"normal"}}\n')
    await followed.ctx.fiber.dispose()
  })
})
