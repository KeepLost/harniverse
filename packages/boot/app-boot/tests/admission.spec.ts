/** Host account admission at boot: the entry asks the provider before any lease and stays unmanaged where none is installed. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { dshHomePath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { Placeholder, StartVerdict } from '@deepseek-ai/dsh-network-host-admission'
import { REGISTRATION_ENV } from '@deepseek-ai/dsh-network-host-admission/boot'
import { afterEach, describe, expect, it } from 'vitest'
import {
  admitBoot, assertGovernanceComposed, bindAdmission, composeGovernance, GOVERNANCE_ROW, type BootAdmission,
} from '../src/admission.ts'
import * as Index from '../src/index.ts'

const directories: string[] = []
const previousHome = process.env.DSH_HOME

afterEach(async () => {
  Reflect.deleteProperty(process.env, REGISTRATION_ENV)
  if (previousHome === undefined) Reflect.deleteProperty(process.env, 'DSH_HOME')
  else process.env.DSH_HOME = previousHome
  while (directories.length) await rm(directories.pop() as string, { recursive: true, force: true })
})

describe('boot admission', () => {
  it('leaves a start unmanaged where no provider is registered, and names the row a governed start must compose', async () => {
    const home = await mkdtemp(join(tmpdir(), 'boot-admission-'))
    directories.push(home)
    process.env[REGISTRATION_ENV] = join(home, 'absent.json')
    expect(await admitBoot({ home })).toEqual({ kind: 'unmanaged' })
    expect(await admitBoot({ home, registration: join(home, 'absent.json'), installAnchor: join(home, 'package.json') })).toEqual({ kind: 'unmanaged' })
    expect(await admitBoot()).toEqual({ kind: 'unmanaged' })
    const ctx = new Context()
    expect(() =>{  bindAdmission(ctx, { kind: 'unmanaged' }) }).not.toThrow()
    expect(ctx.get('networkHost')).toBeUndefined()
    expect(() =>{  assertGovernanceComposed({ kind: 'unmanaged' }, []) }).not.toThrow()
    expect(Index.admitBoot).toBe(admitBoot)
    expect(GOVERNANCE_ROW).toBe('network-authority')
  })

  // The registration names this process's numeric account; Windows has no numeric identity to match.
  it.skipIf(process.platform === 'win32')('refuses a start whose registered provider cannot be reached, before any lease exists', async () => {
    const home = await mkdtemp(join(tmpdir(), 'boot-admission-'))
    directories.push(home)
    const registration = join(home, 'host-admission.json')
    await writeFile(registration, JSON.stringify({ version: 1, socketRoot: join(home, 'void'), hostKey: 'k', generation: 'g', accounts: [`uid:${String(process.getuid?.())}`] }))
    await expect(admitBoot({ home, registration })).rejects.toThrow(/HOST_UNAVAILABLE/)
  })
})

const domain = { kind: 'landlock', readOnly: [], readWrite: [] } as const
const REGISTRATION = '/etc/dsh/host-admission.json'
const WEB_APP_PATCH = fileURLToPath(new URL('../../../bundle/web-app/cordis.patch.yml', import.meta.url))
const STORAGE_IDS = ['storage', 'storage-json', 'storage-domain']

type Admitted = Extract<BootAdmission, { kind: 'admitted' }>

/** An adjudicated start; the composition reads its verdict and never its client. */
function admitted(verdict: StartVerdict): Admitted {
  return {
    kind: 'admitted', verdict, client: {} as Admitted['client'],
    registration: { version: 1, socketRoot: '/', hostKey: 'k', generation: 'g', accounts: [] },
  }
}

const managed = (): Admitted => admitted({ kind: 'managed', placeholder: {} as Placeholder, executionDomain: domain })

/** One composed row as `composeEntries` answers it. */
type Composed = ReturnType<typeof Index.composeEntries>[number]

/** The rows a patch list composes, by id. */
function rowsOf(patches: PatchOptions[]): Map<string, Composed> {
  return new Map(Index.composeEntries([patches]).map((row): [string, Composed] => [row.id, row]))
}

/** The id each patch of a layer addresses: its own, or the one row it inserts. */
const idsOf = (patches: readonly PatchOptions[]): string[] => patches.map(patch => patch.id ?? (patch.insert?.[0]?.id as string))

describe('the rows a managed start composes', () => {
  it('layers the storage rows the authority injects and the governance rows over a composition that holds neither', async () => {
    const home = await mkdtemp(join(tmpdir(), 'boot-admission-'))
    directories.push(home)
    process.env.DSH_HOME = home
    expect(composeGovernance([], managed(), resolveDshHome(), REGISTRATION, [])).toEqual([
      { insert: [{ id: 'storage', name: '@deepseek-ai/dsh-storage' }] },
      { insert: [{ id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: dshHomePath('storages') } }] },
      { insert: [{ id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } }] },
      { insert: [{ id: GOVERNANCE_ROW, name: '@deepseek-ai/dsh-network-authority', config: { dshHome: home } }] },
      { insert: [{ id: 'network-gate', name: '@deepseek-ai/dsh-network-gate', config: { dshHome: home } }] },
      { insert: [{ id: 'network-host-admission', name: '@deepseek-ai/dsh-network-host-admission', config: { registration: REGISTRATION } }] },
    ])
  })

  it('mounts the gate beside the authority for a managed start alone', () => {
    const home = '/home/agent/.dsh'
    const patches = composeGovernance([], managed(), home, REGISTRATION, [])
    const layered = rowsOf(patches)
    expect(layered.get('network-gate')).toEqual({ id: 'network-gate', name: '@deepseek-ai/dsh-network-gate', config: { dshHome: home } })
    expect(layered.get(GOVERNANCE_ROW)?.config).toEqual({ dshHome: home })
    // A bundle that already holds the gate row keeps its plugin and takes the resolved home.
    const standing = [{ id: 'network-gate', name: 'user/gate', config: { dshHome: '/elsewhere' } }]
    const configured = composeGovernance([], managed(), home, REGISTRATION, standing)
    expect(configured.filter(patch => patch.id === 'network-gate')).toEqual([{ id: 'network-gate', config: { dshHome: home } }])
    expect(standing).toEqual([{ id: 'network-gate', name: 'user/gate', config: { dshHome: '/elsewhere' } }])
    for (const start of [admitted({ kind: 'free', launchId: 'launch' }), { kind: 'unmanaged' } as const]) {
      const untouched = composeGovernance([], start, home, REGISTRATION, [])
      expect(rowsOf(untouched).has('network-gate')).toBe(false)
    }
  })

  it('names, configures, and orders the storage rows exactly as the web-app bundle does', () => {
    const bundle = rowsOf(Index.loadOverlayPatches('test', WEB_APP_PATCH))
    const layered = rowsOf(composeGovernance([], managed(), '/home/agent/.dsh', REGISTRATION, []))
    // The bundle's `root` is the `!!js` expression the include parses it into; the layer resolves it to the same path.
    expect(bundle.get('storage')).toEqual({ id: 'storage', name: '@deepseek-ai/dsh-storage' })
    expect(bundle.get('storage-json')).toEqual({
      id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: { __jsExpr: "dshHomePath('storages')" } },
    })
    expect(bundle.get('storage-domain')).toEqual({ id: 'storage-domain', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } })
    expect([...layered.keys()].slice(0, STORAGE_IDS.length)).toEqual(STORAGE_IDS)
    for (const id of STORAGE_IDS) expect(layered.get(id)?.name, id).toBe(bundle.get(id)?.name)
    expect(layered.get('storage')).toEqual(bundle.get('storage'))
    expect(layered.get('storage-domain')).toEqual(bundle.get('storage-domain'))
    expect(layered.get('storage-json')).toEqual({
      id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: join('/home/agent/.dsh', 'storages') },
    })
  })

  it('leaves every storage row the composition already holds untouched and inserts only the missing ones', () => {
    const standing = [{ id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: '/elsewhere/storages' }, disabled: true }]
    const patches = composeGovernance([], managed(), '/home/agent/.dsh', REGISTRATION, standing)
    expect(idsOf(patches)).toEqual(['storage', 'storage-domain', GOVERNANCE_ROW, 'network-gate', 'network-host-admission'])
    expect(standing).toEqual([
      { id: 'storage-json', name: '@deepseek-ai/dsh-storage-json', config: { root: '/elsewhere/storages' }, disabled: true },
    ])
    const webApp = Index.loadOverlayPatches('test', WEB_APP_PATCH)
    expect(idsOf(composeGovernance([], managed(), '/home/agent/.dsh', REGISTRATION, [...Index.composeEntries([webApp])])))
      .toEqual([GOVERNANCE_ROW, 'network-gate', 'network-host-admission'])
  })

  it.each([
    ['free', admitted({ kind: 'free', launchId: 'launch' })],
    ['exception', admitted({ kind: 'exception', launchId: 'launch', executionDomain: domain })],
    ['unmanaged', { kind: 'unmanaged' } as const],
  ])('hands a %s start its patches back unchanged, storage rows included', (_start, admission) => {
    const patches: PatchOptions[] = [{ id: 'user-row', config: { keep: 'yes' } }]
    const before = structuredClone(patches)
    expect(composeGovernance(patches, admission, '/home/agent/.dsh', REGISTRATION, [{ id: 'user-row' }])).toBe(patches)
    expect(patches).toEqual(before)
  })
})
