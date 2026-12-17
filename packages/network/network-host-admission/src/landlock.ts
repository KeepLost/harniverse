/** The Linux execution-domain backend: the official entry confines itself with the Landlock launcher before any plugin mounts. */
import { spawnSync } from 'node:child_process'
import { grantArgs, launcherPath, probe } from '@deepseek-ai/node-addon-landlock-run'
import type { ExecutionDomain } from './types.ts'

/** Environment variable a confined process carries; its presence stops the entry from confining itself twice. */
export const CONFINED_ENV = 'DSH_EXECUTION_DOMAIN'

/** Read-only grants every confined launch needs to start Node and read the system. */
export const SYSTEM_GRANTS: readonly string[] = ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc', '/proc', '/sys', '/dev']

/**
 * Whether this host can confine an execution domain.
 * Only Linux with a launcher the kernel enforces qualifies; everywhere else no account can be governed.
 * @returns whether a governed start can be confined here.
 */
export function confinementAvailable(): boolean {
  /* v8 ignore next 3 -- only a non-Linux platform or a broken launcher takes these branches */
  if (process.platform !== 'linux') return false
  try {
    return probe(launcherPath()) !== 'unusable'
  } catch {
    // Swallows a missing launcher only: without one the kernel enforces nothing.
    /* v8 ignore next -- probe reports an unusable launcher instead of throwing */
    return false
  }
}

/**
 * Run one command inside the domain and return its exit status.
 * The ruleset is inherited across `exec`, so the command and everything it spawns stay confined while this parent stays unrestricted.
 * A launcher that cannot enforce exits 125 without running the command.
 * @param domain - the grants the host admission service issued for this launch.
 * @param env - the environment the child inherits, marked as confined.
 * @param command - the argv to run; defaults to this process's own.
 * @returns the command's exit status, or 125 when the launcher refused.
 */
export function confinedStatus(
  domain: ExecutionDomain, env: NodeJS.ProcessEnv, command: readonly string[] = [process.execPath, ...process.argv.slice(1)],
): number {
  const child = spawnSync(launcherPath(), [
    ...grantArgs({ readOnly: [...domain.readOnly], readWrite: [...domain.readWrite] }),
    '--',
    ...command,
  ], { stdio: 'inherit', env: { ...env, [CONFINED_ENV]: domain.kind } })
  /* v8 ignore next -- a launcher that cannot exec is the only path to a missing status; the suite covers it */
  return child.status ?? 125
}

/**
 * Run this process again inside the domain and leave with the child's status; the unconfined parent never returns.
 * @param domain - the grants the host admission service issued for this launch.
 * @param env - the environment the child inherits, marked as confined.
 * @returns never; the parent exits with the child's status.
 */
/* v8 ignore next -- replaces the process; the admission suite exercises it in a child process */
export function confine(domain: ExecutionDomain, env: NodeJS.ProcessEnv): never {
  process.exit(confinedStatus(domain, env))
}
