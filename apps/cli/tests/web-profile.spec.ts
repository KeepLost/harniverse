/** Development-only rows of the shipped web profile. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeEntries, loadProfile } from '@deepseek-ai/dsh-app-boot'
import { afterEach, expect, it, vi } from 'vitest'
import { evaluate, isJsExpr } from '../../../vendor/loader/src/config/utils.ts'

const anchor = fileURLToPath(new URL('../package.json', import.meta.url))

afterEach(() => { vi.unstubAllEnvs() })

async function clientHmrDisabled(): Promise<boolean | undefined> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-web-profile-'))
  try {
    const profile = loadProfile('dsh', 'web', anchor, home, { userLayer: false })
    const disabled = composeEntries(profile.layers.map(layer => layer.patches)).find(entry => entry.id === 'client-hmr')?.disabled
    if (disabled === undefined || disabled === null) return undefined
    // A Loader entry evaluates a `!!js` flag against its scope; `process` is a global there as here.
    return isJsExpr(disabled) ? Boolean(evaluate({}, disabled.__jsExpr)) : disabled
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

it('mounts the client-plugin reload chain only when the Host opts in', async () => {
  vi.stubEnv('DSH_CLIENT_HMR', '')
  expect(await clientHmrDisabled()).toBe(true)
  vi.stubEnv('DSH_CLIENT_HMR', '1')
  expect(await clientHmrDisabled()).toBe(false)
})
