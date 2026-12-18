/**
 * A managed start composes the governance rows above every profile layer; every other start composes what it always did.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { admitBoot, boot, composeEntries, type BootAdmission } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { createLaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { Placeholder, StartVerdict } from '@deepseek-ai/dsh-network-host-admission'
import { REGISTRATION_ENV } from '@deepseek-ai/dsh-network-host-admission/boot'
import { afterEach, expect, it, vi } from 'vitest'
import { runProfile } from '../src/profile-boot.ts'

vi.mock('@deepseek-ai/dsh-app-boot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@deepseek-ai/dsh-app-boot')>()
  return { ...actual, boot: vi.fn(actual.boot), admitBoot: vi.fn(actual.admitBoot) }
})
vi.mock('@deepseek-ai/dsh-http-proxy', () => ({
  installOutboundTransport: vi.fn(async () => async () => {}),
}))

const previousHome = process.env.DSH_HOME
const previousRegistration = process.env[REGISTRATION_ENV]
let root: string | undefined

afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  if (previousRegistration === undefined) Reflect.deleteProperty(process.env, REGISTRATION_ENV)
  else process.env[REGISTRATION_ENV] = previousRegistration
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
  vi.mocked(admitBoot).mockReset()
  vi.mocked(boot).mockReset()
  vi.restoreAllMocks()
})

type Admitted = Extract<BootAdmission, { kind: 'admitted' }>
const domain = { kind: 'landlock', readOnly: [], readWrite: [] } as const

/** An adjudicated start; the composition reads its verdict and never its client. */
function admitted(verdict: StartVerdict): Admitted {
  return {
    kind: 'admitted', verdict, client: {} as Admitted['client'],
    registration: { version: 1, socketRoot: '/', hostKey: 'k', generation: 'g', accounts: [] },
  }
}
const managed = (): Admitted => admitted({ kind: 'managed', placeholder: {} as Placeholder, executionDomain: domain })

/** One captured composition: the patches `runProfile` handed the boot, and the home they serve. */
interface Composed {
  readonly patches: PatchOptions[]
  readonly home: string
}

/** The profile a captured composition boots: its bundles, and whether a `--patch` overlay rides above them. */
interface Composition {
  readonly bundles?: string[]
  readonly overlay?: boolean
}

/** Boot a profile for one adjudicated start and capture what would have mounted. */
async function composed(admission: BootAdmission, options: Composition = {}): Promise<Composed> {
  root = await mkdtemp(join(tmpdir(), 'dsh-governance-'))
  const home = join(root, 'home')
  process.env.DSH_HOME = home
  const dir = join(home, 'profiles', 'empty')
  await mkdir(dir, { recursive: true })
  const manifest = options.bundles === undefined ? {} : { dsh: { profile: { bundles: options.bundles } } }
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest))
  const patchFiles: string[] = []
  if (options.overlay) {
    await writeFile(join(root, 'overlay.yml'), '- insert:\n    - id: user-row\n      name: user-plugin\n')
    patchFiles.push(join(root, 'overlay.yml'))
  }
  vi.mocked(admitBoot).mockResolvedValueOnce(admission)
  let patches: PatchOptions[] | undefined
  vi.mocked(boot).mockImplementationOnce(async (_name, _config, overlays) => {
    patches = overlays
    throw new Error('composition captured')
  })
  await expect(runProfile({ environment: createLaunchEnvironmentSnapshot([]), profile: 'empty', patchFiles, args: [] }))
    .rejects.toThrow('composition captured')
  if (patches === undefined) throw new Error('the boot was never handed a composition')
  return { patches, home }
}

/**
 * The governance layer of a captured composition: the patch that configures the authority row and the insert
 * that adds the client row. A bundle's own unconfigured authority row is not part of it.
 */
function governanceOf(patches: readonly PatchOptions[]): PatchOptions[] {
  return patches.filter((patch) => {
    if (patch.id === 'network-authority') return true
    return (patch.insert ?? []).some(entry => entry.id === 'network-host-admission'
      || (entry.id === 'network-authority' && entry.config !== undefined))
  })
}

/** The rows a captured composition mounts, by id. */
const rowsOf = (patches: readonly PatchOptions[]) => new Map(
  composeEntries([structuredClone(patches) as PatchOptions[]]).map(row => [row.id, row] as const),
)

const AUTHORITY = '@deepseek-ai/dsh-network-authority'
const CLIENT = '@deepseek-ai/dsh-network-host-admission'

it('composes the governance rows for a managed start over a profile that holds neither, above every user layer', async () => {
  process.env[REGISTRATION_ENV] = '/under-test/host-admission.json'
  const { patches, home } = await composed(managed(), { overlay: true })
  expect(home).toBe(resolveDshHome())
  expect(governanceOf(patches)).toEqual([
    { insert: [{ id: 'network-authority', name: AUTHORITY, config: { dshHome: home } }] },
    { insert: [{ id: 'network-host-admission', name: CLIENT, config: { registration: '/under-test/host-admission.json' } }] },
  ])
  expect(patches.findIndex(patch => patch.id === 'user-row' || patch.insert?.some(entry => entry.id === 'user-row')))
    .toBeLessThan(patches.findIndex(patch => patch.id === 'network-authority' || patch.insert?.some(entry => entry.id === 'network-authority')))
  const rows = rowsOf(patches)
  expect(rows.get('network-authority')).toEqual({ id: 'network-authority', name: AUTHORITY, config: { dshHome: home } })
  expect(rows.get('network-host-admission')).toEqual({ id: 'network-host-admission', name: CLIENT, config: { registration: '/under-test/host-admission.json' } })
})

it('configures the authority row a bundle already holds, names the system registration by default, and still inserts the client', async () => {
  const { patches, home } = await composed(managed(), { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] })
  expect(governanceOf(patches)).toEqual([
    { id: 'network-authority', config: { dshHome: home } },
    { insert: [{ id: 'network-host-admission', name: CLIENT, config: { registration: '/etc/dsh/host-admission.json' } }] },
  ])
  const authorities = [...rowsOf(patches).values()].filter(row => row.id === 'network-authority')
  expect(authorities).toHaveLength(1)
  expect(authorities[0]).toMatchObject({ name: AUTHORITY })
  expect(authorities[0]?.config).toEqual({ dshHome: home })
})

it.each([
  ['free', admitted({ kind: 'free', launchId: 'launch' })],
  ['exception', admitted({ kind: 'exception', launchId: 'launch', executionDomain: domain })],
  ['unmanaged', { kind: 'unmanaged' } as const],
] as const)('composes neither governance row for a %s start', async (_start, admission) => {
  const { patches } = await composed(admission, { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] })
  expect(governanceOf(patches)).toEqual([])
  const rows = rowsOf(patches)
  expect(rows.has('network-host-admission')).toBe(false)
  expect(rows.get('network-authority')?.config).toBeUndefined()
  expect(patches.length).toBeGreaterThan(0)
})
