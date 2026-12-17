/** Host account admission at boot: the entry asks the provider before any lease and stays unmanaged where none is installed. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { REGISTRATION_ENV } from '@deepseek-ai/dsh-network-host-admission/boot'
import { afterEach, describe, expect, it } from 'vitest'
import { admitBoot, assertGovernanceComposed, bindAdmission, GOVERNANCE_ROW } from '../src/admission.ts'
import * as Index from '../src/index.ts'

const directories: string[] = []

afterEach(async () => {
  Reflect.deleteProperty(process.env, REGISTRATION_ENV)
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
    expect(() =>{  assertGovernanceComposed({ kind: 'unmanaged' }, new Set()) }).not.toThrow()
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
