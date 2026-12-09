/**
 * Build one compiler aggregate for `build:lib`, the way `typecheck` builds:
 * the build state is read before the build and after it, a stale project makes
 * the aggregate build once more, and a tree that stays stale is built cold.
 * Bundling stays with the caller's `tsdown` step.
 */

import { resolve } from 'node:path'

import { aggregateCommands, invalidateReporting, rebuildWhileStale, spawnCommand } from './typecheck.ts'
import type { AggregateCommands, PlannedCommand } from './typecheck.ts'

/** One compiler aggregate of `build:lib`. */
export type BuildAggregate = 'host' | 'client'

/** The commands that build one aggregate: its own, and its cold fallback. */
export interface BuildLibCommands {
  readonly build: PlannedCommand
  readonly cold: PlannedCommand
}

/**
 * Select the commands that build one aggregate.
 * @param commands - the aggregates' commands.
 * @param aggregate - the aggregate to build.
 * @returns the aggregate's build and its cold fallback.
 */
export function buildLibPlan(commands: AggregateCommands, aggregate: BuildAggregate): BuildLibCommands {
  return aggregate === 'host'
    ? { build: commands.host, cold: commands.hostCold }
    : { build: commands.client, cold: commands.clientCold }
}

/**
 * Build one aggregate until its build state is current.
 * @param commands - the aggregate's build and its cold fallback.
 * @param run - spawn seam receiving one command's label.
 * @param invalidate - build-state seam; returns the projects whose state it
 *   deleted, each time it is asked.
 * @returns the first nonzero exit code, or 0.
 * @throws when the tree is still stale after the cold build.
 */
export async function runBuildLib(
  commands: BuildLibCommands,
  run: (label: string) => Promise<number>,
  invalidate: () => readonly string[] = () => [],
): Promise<number> {
  invalidate()
  const code = await run(commands.build.label)
  if (code !== 0) return code
  return rebuildWhileStale(cold => run((cold ? commands.cold : commands.build).label), invalidate, 'build:lib')
}

function parseAggregate(value: string | undefined): BuildAggregate {
  if (value === 'host' || value === 'client') return value
  throw new Error('build:lib: name the aggregate to build, host or client')
}

async function main(value: string | undefined): Promise<void> {
  const aggregate = parseAggregate(value)
  const root = resolve(import.meta.dirname, '..')
  const commands = buildLibPlan(aggregateCommands(root), aggregate)
  const planned = new Map<string, PlannedCommand>([
    [commands.build.label, commands.build],
    [commands.cold.label, commands.cold],
  ])
  const invalidate = (): readonly string[] => invalidateReporting({
    configs: [resolve(root, aggregate === 'host' ? 'tsconfig.host.json' : 'tsconfig.client.json')],
    root,
    subject: 'build:lib',
  })
  const code = await runBuildLib(commands, (label) => {
    const command = planned.get(label)
    if (command === undefined) throw new Error(`build:lib: unknown step ${JSON.stringify(label)}`)
    return spawnCommand(root, command, 'build:lib')
  }, invalidate)
  if (code !== 0) process.exitCode = code
}

if (import.meta.main) {
  await main(process.argv[2])
}
