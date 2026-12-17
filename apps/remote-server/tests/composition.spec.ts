import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { assertGovernanceComposed, composeEntries, composeGovernance, type BootAdmission } from '@deepseek-ai/dsh-app-boot'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { Placeholder, StartVerdict } from '@deepseek-ai/dsh-network-host-admission'
import { expect, it } from 'vitest'
import { composeRemoteServer } from '../src/composition.ts'

it('composes the shipped plugin layers into an authenticated loopback-only locked server', async () => {
  const rows = new Map(composeEntries([composeRemoteServer()]).map(row => [row.id, row]))
  expect(rows.get('credentials')?.disabled).toBe(true)
  expect(rows.get('credentials-encrypted')?.name).toBe('@deepseek-ai/dsh-credentials-encrypted')
  expect(rows.get('authentication')?.config).toMatchObject({ mode: 'authenticated' })
  expect(rows.get('webserver')?.config).toMatchObject({ host: '127.0.0.1', port: 0 })
  expect(rows.get('remote-runtime')?.name).toBe('@deepseek-ai/dsh-remote-runtime')
  expect(rows.get('agent-loop')?.inject).toContain('remoteRuntime')
  expect(rows.get('harness-source')?.disabled).toBe(true)
  expect(rows.get('client-hmr')?.disabled).toBe(true)
  expect(rows.get('web-runtime')?.config).toMatchObject({ surfaceContext: false })
  expect(rows.get('directory-picker')?.disabled).toBe(true)
  expect(rows.get('directory-picker-browse')?.name).toBe('@deepseek-ai/dsh-host-directory-picker-browse')
  expect(rows.get('remote-hosts')?.config).toMatchObject({
    dshHome: dshHomePath(),
    artifactsRoot: dshHomePath('artifacts'),
  })
  const preset = rows.get('agent-presets')?.config as { default: string; roots: Array<{ path: string; trust: string }> }
  expect(preset.default).toBe('standard')
  expect(preset.roots).toHaveLength(1)
  expect(preset.roots[0]?.trust).toBe('system')
  expect(await realpath(preset.roots[0]!.path)).toBe(await realpath(fileURLToPath(new URL('../../cli/config/agent-presets/', import.meta.url))))
})

it('reports the installed release digest to the remote runtime and nothing outside a release', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'remote-server-release-'))
  try {
    const app = join(temp, 'app')
    await mkdir(app)
    for (const name of ['package.json', 'cordis.patch.yml']) await copyFile(new URL(`../${name}`, import.meta.url), join(app, name))
    await symlink(resolve(import.meta.dirname, '../node_modules'), join(app, 'node_modules'), 'junction')
    const manifest = '{"formatVersion":1}\n'
    await writeFile(join(temp, 'manifest.json'), manifest)
    const compose = () => new Map(composeEntries([composeRemoteServer(join(app, 'package.json'))]).map(row => [row.id, row]))
    expect(compose().get('remote-runtime')?.config).toEqual({ release: createHash('sha256').update(manifest).digest('hex') })
    await rm(join(temp, 'manifest.json'))
    expect(compose().get('remote-runtime')?.config).toBeUndefined()
  } finally { await rm(temp, { recursive: true, force: true }) }
})

it('retains the CLI package as the shipped preset and plugin dependency closure', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
    dsh: { profile: { bundles: string[] } }
  }
  expect(manifest.dependencies['@deepseek-ai/dsh']).toBe('workspace:^')
  expect(manifest.dependencies['@deepseek-ai/dsh-authentication-local']).toBe('workspace:^')
  expect(manifest.dsh.profile.bundles).toEqual([
    '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-remote-server',
  ])
})

const domain = { kind: 'landlock', readOnly: [], readWrite: [] } as const

/** An adjudicated start; composition reads its verdict and never its client. */
function admitted(verdict: StartVerdict): Extract<BootAdmission, { kind: 'admitted' }> {
  return {
    kind: 'admitted', verdict, client: {} as Extract<BootAdmission, { kind: 'admitted' }>['client'],
    registration: { version: 1, socketRoot: '/', hostKey: 'k', generation: 'g', accounts: [] },
  }
}

it('composes the governance rows for a managed start alone, over the storage domain the authority injects', async () => {
  const home = dshHomePath()
  const registration = '/etc/dsh/host-admission.json'
  const governed = admitted({ kind: 'managed', placeholder: {} as Placeholder, executionDomain: domain })
  // The composed rows by id; a row without one is no part of this composition.
  const rowsOf = (patches: PatchOptions[]) => new Map(
    composeEntries([patches]).flatMap(row => row.id === undefined ? [] : [[row.id, row] as const]),
  )
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
    dependencies: Record<string, string>
  }
  expect(manifest.dependencies['@deepseek-ai/dsh-network-authority']).toBe('workspace:^')
  expect(manifest.dependencies['@deepseek-ai/dsh-network-host-admission']).toBe('workspace:^')
  const bundles = composeRemoteServer()
  // The layer configures the authority row the web-app bundle holds and inserts the client row it lacks.
  const managed = rowsOf(composeGovernance(bundles, governed, home, registration, composeEntries([bundles])))
  expect(managed.get('network-authority')).toMatchObject({ name: '@deepseek-ai/dsh-network-authority', config: { dshHome: home } })
  expect(managed.get('network-host-admission')).toEqual({
    id: 'network-host-admission', name: '@deepseek-ai/dsh-network-host-admission', config: { registration },
  })
  expect(() => { assertGovernanceComposed(governed, [...managed.values()]) }).not.toThrow()
  // The authority injects storageDomain; the web-app bundle's enabled hub, backend, and domain form serve it.
  for (const [id, name] of [
    ['storage', '@deepseek-ai/dsh-storage'], ['storage-json', '@deepseek-ai/dsh-storage-json'],
    ['storage-domain', '@deepseek-ai/dsh-storage-domain'],
  ]) {
    expect(managed.get(id)?.name, id).toBe(name)
    expect(managed.get(id)?.disabled, id).toBeUndefined()
  }
  expect(managed.get('storage-domain')?.config).toEqual({ backend: 'json' })
  for (const start of [
    admitted({ kind: 'free', launchId: 'launch' }),
    admitted({ kind: 'exception', launchId: 'launch', executionDomain: domain }),
    { kind: 'unmanaged' } as const,
  ]) {
    const patches = composeRemoteServer()
    expect(composeGovernance(patches, start, home, registration, composeEntries([patches]))).toBe(patches)
    const rows = rowsOf(patches)
    // The web-app bundle mounts its own unconfigured authority row; no other start adds the client or names the home.
    expect(rows.has('network-host-admission')).toBe(false)
    expect(rows.get('network-authority')?.config).toBeUndefined()
  }
})
