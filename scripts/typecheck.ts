/**
 * Complete repository typecheck: the Host aggregate build and the source-only
 * Typert generation run concurrently, then the Client aggregate build runs
 * once both have passed. Bundling stays in `build:lib:*`; this path checks
 * types and produces the generated declarations the Client program reads.
 *
 * Build mode can read a project as current after a change it never compared
 * (see `build-state.ts`), so the build states are examined before the first
 * build and after every build. A stale project makes the aggregates build once
 * more, and a tree that stays stale is built cold.
 */

import { spawn } from 'node:child_process'
import { relative, resolve } from 'node:path'

import { invalidateStaleProjects } from './build-state.ts'

/** One spawnable step of the typecheck plan. */
export interface PlannedCommand {
  readonly label: string
  readonly args: readonly string[]
}

/** The complete typecheck plan: two concurrent producers, one consumer, and the cold fallback. */
export interface TypecheckPlan {
  readonly host: PlannedCommand
  readonly typert: PlannedCommand
  readonly client: PlannedCommand
  /** The two aggregates built cold, for a tree whose build state stays stale. */
  readonly hostCold: PlannedCommand
  readonly clientCold: PlannedCommand
}

/** Builds after the first one that may follow a stale project; the last of them is cold. */
export const MAX_RECHECK_PASSES = 3

/**
 * Build the plan against one repository root. The Typert step spawns through
 * the invoking package manager (`npm_execpath`, as `build.ts` does) so the
 * same command works on every platform without a shell.
 * @param root - repository root.
 * @param packageManager - the package-manager CLI path; defaults to the
 *   invoking `npm_execpath`, which every package script provides.
 * @returns the commands and their labels.
 */
export function typecheckPlan(root: string, packageManager = process.env.npm_execpath): TypecheckPlan {
  if (packageManager === undefined || packageManager === '') {
    throw new Error('typecheck: npm_execpath is unavailable; invoke the check through a package script')
  }
  const tsc = resolve(root, 'node_modules/typescript/bin/tsc')
  const hostArgs = [process.execPath, '--max-old-space-size=6144', tsc, '-b', 'tsconfig.host.json']
  const clientArgs = [process.execPath, tsc, '-b', 'tsconfig.client.json']
  return {
    host: { label: 'host tsc', args: hostArgs },
    typert: {
      label: 'typert generation',
      args: [process.execPath, packageManager, 'run', 'generate-typert'],
    },
    client: { label: 'client tsc', args: clientArgs },
    hostCold: { label: 'host tsc, cold', args: [...hostArgs, '--force'] },
    clientCold: { label: 'client tsc, cold', args: [...clientArgs, '--force'] },
  }
}

/**
 * Orchestrate the plan: host and typert run concurrently; the client runs
 * only after both succeed, so its diagnostics never cascade over a failed
 * producer. The build states are read before the first build and after every
 * build; a stale project makes the aggregates build once more, and a tree that
 * is still stale after {@link MAX_RECHECK_PASSES} more builds is built cold.
 * @param plan - the commands to run.
 * @param run - spawn seam receiving one command's label.
 * @param invalidate - build-state seam; returns the projects whose state it
 *   deleted, each time it is asked.
 * @returns the first nonzero exit code, or 0.
 * @throws when the tree is still stale after the cold build.
 */
export async function runTypecheck(
  plan: TypecheckPlan,
  run: (label: string) => Promise<number>,
  invalidate: () => readonly string[] = () => [],
): Promise<number> {
  invalidate()
  const [hostCode, typertCode] = await Promise.all([run(plan.host.label), run(plan.typert.label)])
  if (hostCode !== 0) return hostCode
  if (typertCode !== 0) return typertCode
  let code = await run(plan.client.label)
  for (let pass = 0; code === 0; pass++) {
    if (invalidate().length === 0) break
    if (pass > MAX_RECHECK_PASSES) throw new Error('typecheck: build state stayed stale after a cold build')
    const cold = pass === MAX_RECHECK_PASSES
    const host = await run(cold ? plan.hostCold.label : plan.host.label)
    code = host === 0 ? await run(cold ? plan.clientCold.label : plan.client.label) : host
  }
  return code
}

function spawnCommand(root: string, command: PlannedCommand): Promise<number> {
  console.log(`typecheck: ${command.label} (${command.args.join(' ')})`)
  return new Promise((resolvePromise, rejectPromise) => {
    const [entry, ...rest] = command.args
    if (entry === undefined) throw new Error(`typecheck: ${command.label} has no command`)
    const child = spawn(entry, rest, { cwd: root, stdio: 'inherit' })
    child.on('error', rejectPromise)
    child.on('close', (code: number | null) => { resolvePromise(code ?? 1) })
  })
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, '..')
  const plan = typecheckPlan(root)
  const commands = new Map<string, PlannedCommand>([
    [plan.host.label, plan.host],
    [plan.typert.label, plan.typert],
    [plan.client.label, plan.client],
    [plan.hostCold.label, plan.hostCold],
    [plan.clientCold.label, plan.clientCold],
  ])
  const invalidate = (): readonly string[] => {
    const stale = invalidateStaleProjects([resolve(root, 'tsconfig.host.json'), resolve(root, 'tsconfig.client.json')])
    if (stale.length > 0) {
      const names = stale.slice(0, 3).map(config => relative(root, config)).join(', ')
      console.log(`typecheck: ${stale.length} project(s) hold build state older than a file they read; rebuilding ${names}${stale.length > 3 ? ', …' : ''}`)
    }
    return stale
  }
  const code = await runTypecheck(plan, (label) => {
    const command = commands.get(label)
    if (command === undefined) throw new Error(`typecheck: unknown step ${JSON.stringify(label)}`)
    return spawnCommand(root, command)
  }, invalidate)
  if (code !== 0) process.exitCode = code
}

if (import.meta.main) {
  await main()
}
