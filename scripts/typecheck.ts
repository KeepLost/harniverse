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

/** The two compiler aggregates: each `tsc -b` command and its cold fallback. */
export interface AggregateCommands {
  readonly host: PlannedCommand
  readonly client: PlannedCommand
  /** The two aggregates built cold, for a tree whose build state stays stale. */
  readonly hostCold: PlannedCommand
  readonly clientCold: PlannedCommand
}

/** The complete typecheck plan: two concurrent producers, one consumer, and the cold fallback. */
export interface TypecheckPlan extends AggregateCommands {
  readonly typert: PlannedCommand
}

/** Builds after the first one that may follow a stale project; the last of them is cold. */
export const MAX_RECHECK_PASSES = 3

/**
 * Name the `tsc -b` command of each compiler aggregate under one repository root.
 * @param root - repository root.
 * @returns the aggregate commands and their labels.
 */
export function aggregateCommands(root: string): AggregateCommands {
  const tsc = resolve(root, 'node_modules/typescript/bin/tsc')
  const hostArgs = [process.execPath, '--max-old-space-size=6144', tsc, '-b', 'tsconfig.host.json']
  const clientArgs = [process.execPath, tsc, '-b', 'tsconfig.client.json']
  return {
    host: { label: 'host tsc', args: hostArgs },
    client: { label: 'client tsc', args: clientArgs },
    hostCold: { label: 'host tsc, cold', args: [...hostArgs, '--force'] },
    clientCold: { label: 'client tsc, cold', args: [...clientArgs, '--force'] },
  }
}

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
  return {
    ...aggregateCommands(root),
    typert: {
      label: 'typert generation',
      args: [process.execPath, packageManager, 'run', 'generate-typert'],
    },
  }
}

/**
 * Build again while a project stays stale, the last pass cold.
 * @param pass - runs one build pass; `true` selects the cold commands.
 * @param invalidate - build-state seam; returns the projects whose state it
 *   deleted, each time it is asked.
 * @param subject - the command that names the failure.
 * @returns the first nonzero exit code, or 0.
 * @throws when the tree is still stale after the cold build.
 */
export async function rebuildWhileStale(
  pass: (cold: boolean) => Promise<number>,
  invalidate: () => readonly string[],
  subject: string,
): Promise<number> {
  for (let index = 0; ; index++) {
    if (invalidate().length === 0) return 0
    if (index > MAX_RECHECK_PASSES) throw new Error(`${subject}: build state stayed stale after a cold build`)
    const code = await pass(index === MAX_RECHECK_PASSES)
    if (code !== 0) return code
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
  const code = await run(plan.client.label)
  if (code !== 0) return code
  return rebuildWhileStale(async (cold) => {
    const host = await run(cold ? plan.hostCold.label : plan.host.label)
    return host === 0 ? run(cold ? plan.clientCold.label : plan.client.label) : host
  }, invalidate, 'typecheck')
}

/**
 * Delete the build state of every stale project under the configurations and
 * name what was deleted.
 * @param options - the configurations whose reference closure is read, the
 *   repository root that relativizes their names, the command that names the
 *   report, and the build-state seam.
 * @returns the configurations of the projects whose build state was deleted.
 */
export function invalidateReporting(options: {
  readonly configs: readonly string[]
  readonly root: string
  readonly subject: string
  readonly invalidate?: (configs: readonly string[]) => readonly string[]
}): readonly string[] {
  const stale = (options.invalidate ?? invalidateStaleProjects)(options.configs)
  if (stale.length > 0) {
    const names = stale.slice(0, 3).map(config => relative(options.root, config)).join(', ')
    console.log(`${options.subject}: ${stale.length} project(s) hold build state older than a file they read; rebuilding ${names}${stale.length > 3 ? ', …' : ''}`)
  }
  return stale
}

/**
 * Spawn one planned command with its output inherited.
 * @param root - directory the command runs in.
 * @param command - the command to spawn.
 * @param subject - the command that names the step in its output.
 * @returns the exit code, or 1 when the process ended by a signal.
 */
export function spawnCommand(root: string, command: PlannedCommand, subject: string): Promise<number> {
  console.log(`${subject}: ${command.label} (${command.args.join(' ')})`)
  return new Promise((resolvePromise, rejectPromise) => {
    const [entry, ...rest] = command.args
    if (entry === undefined) throw new Error(`${subject}: ${command.label} has no command`)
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
  const configs = [resolve(root, 'tsconfig.host.json'), resolve(root, 'tsconfig.client.json')]
  const invalidate = (): readonly string[] => invalidateReporting({ configs, root, subject: 'typecheck' })
  const code = await runTypecheck(plan, (label) => {
    const command = commands.get(label)
    if (command === undefined) throw new Error(`typecheck: unknown step ${JSON.stringify(label)}`)
    return spawnCommand(root, command, 'typecheck')
  }, invalidate)
  if (code !== 0) process.exitCode = code
}

if (import.meta.main) {
  await main()
}
