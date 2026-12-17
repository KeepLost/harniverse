#!/usr/bin/env node
/**
 * dsh — command-line entry. Dynamic imports per mode keep unrelated modes out
 * of each dispatch path; the adapter prints help, the version, and usage
 * diagnostics itself and hands back the exit status, so only a valid mode or
 * an `exit` reaches the switch.
 * @module @deepseek-ai/dsh/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

// The app-boot import is first, before anything can touch the filesystem:
// its root entry raises the libuv threadpool floor so one stalled mount
// cannot starve every client's I/O.
import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseDshArgs } from './args.ts'

// Both the source tree (apps/cli/src) and the bundled bin (apps/cli/lib) sit
// one directory under apps/cli, so the checked-in manifest resolves with the
// same relative hop from either artifact.
/** This app's version, read from its checked-in package.json. */
function readVersion(): string {
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
  ) as { version?: unknown }
  return typeof manifest.version === 'string' ? manifest.version : '0.0.0'
}

const invocation = parseDshArgs(process.argv.slice(2), readVersion())

switch (invocation.mode) {
  case 'exit':
    process.exitCode = invocation.exitCode
    break
  case 'profile': {
    const { runProfile } = await import('./profile-boot.ts')
    await runProfile({
      environment: loadLayeredEnv('dsh'),
      profile: invocation.profile,
      patchFiles: invocation.patches,
      args: invocation.args,
    })
    break
  }
  case 'plugin': {
    const { runPlugin } = await import('./plugin.ts')
    process.exitCode = runPlugin(invocation.profile, invocation.args)
    break
  }
  case 'dump-config': {
    const { runDumpConfig } = await import('./dump-config.ts')
    runDumpConfig(invocation.profile, invocation.defaultOnly, invocation.patches)
    break
  }
  case 'host-admission': {
    const { runHostAdmissionCommand } = await import('./host-admission.ts')
    await runHostAdmissionCommand(invocation)
    break
  }
  case 'host-slot': {
    const { runHostSlotCommand } = await import('./host-slot.ts')
    process.exitCode = await runHostSlotCommand(invocation.operation)
    break
  }
  case 'dump-config-schema': {
    const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
    await runDumpConfigSchema(invocation.profile, invocation.patches)
    break
  }
  default:
    invocation satisfies never
    throw new Error(`dsh: unhandled invocation mode ${JSON.stringify(invocation)}`)
}
