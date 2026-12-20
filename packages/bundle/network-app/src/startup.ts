/** Network maintenance command-line provider: `dsh network [status|create|topology|hand-over|resolve|follow|entries|endpoint ...]`. */

import { Command } from 'commander'
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import { normalizeOrigin } from '@deepseek-ai/dsh-network-governance'

/** Stable Cordis plugin name. */
export const name = 'network-startup'

/** Services required before the command can be resolved. */
export const inject = ['cmdlineArgs']

/** Service provided to the network composition. */
export const NETWORK_STARTUP_SERVICE = 'networkStartup'

/** What one `dsh network` invocation does. */
export type NetworkOperation = 'status' | 'create' | 'topology' | 'hand-over' | 'resolve' | 'follow' | 'entries' | 'endpoint.register' | 'endpoint.release'

/** One host admission service the root honors, as `--host <account>=<key>` names it. */
export interface HostValues {
  /** Kernel account of the host admission service. */
  readonly hostAccountId: string
  /** Base64url DER SubjectPublicKeyInfo of the service's P-256 key. */
  readonly hostKey: string
}

/** One parsed `dsh network` invocation. */
export interface NetworkStartupValues {
  /** Selected operation; a bare `dsh network` reports the status. */
  operation: NetworkOperation
  /** Bare origin nodes reach this root's governance API on; `create` only. */
  controlOrigin?: string
  /** Host admission services whose reservations the root honors; `create` only. */
  hosts?: HostValues[]
  /** The network that takes this home's tree over; `hand-over` only. */
  networkId?: string
  /** The root of the taking network; `hand-over` only. */
  rootId?: string
  /** The taking root's pinned key; `hand-over` only. */
  rootKey?: string
  /** How long the handover's consent stays redeemable, in milliseconds; `hand-over` only. */
  ttlMs?: number
  /** Unix milliseconds the period of `entries` opens at; the beginning of the log when absent. */
  from?: number
  /** Unix milliseconds the period of `entries` closes at, included; the current time when absent. */
  to?: number
  /** The business address `endpoint register` or `endpoint release` names. */
  endpointId?: string
  /** The registered node that serves the endpoint; `endpoint register` only. */
  instanceId?: string
  /** Why the endpoint is released; `endpoint release` only. */
  reason?: string
}

/** Split `<account>=<key>` into its two non-empty halves. */
function hostOf(program: Command, value: string): HostValues {
  const separator = value.indexOf('=')
  const account = separator === -1 ? '' : value.slice(0, separator)
  const key = separator === -1 ? '' : value.slice(separator + 1)
  if (account === '' || key === '') program.error(`error: --host takes <account>=<key>, got "${value}"`)
  return { hostAccountId: account, hostKey: key }
}

/** Normalize `--control-origin` the way the authority's own configuration takes it. */
function controlOriginOf(program: Command, value: string): string {
  try {
    return normalizeOrigin(value)
  } catch {
    // Swallows normalizeOrigin's refusal only: the diagnostic below names the rule and the offending value.
    program.error(`error: invalid --control-origin: a bare http or https origin without a path is required, got "${value}"`)
  }
}

/** Read `--from` and `--to` as an ISO 8601 time or a count of Unix milliseconds. */
function instantOf(program: Command, flag: string, value: string): number {
  const instant = /^\d+$/u.test(value) ? Number(value) : Date.parse(value)
  if (!Number.isSafeInteger(instant) || instant < 0) program.error(`error: ${flag} takes an ISO 8601 time or Unix milliseconds, got "${value}"`)
  return instant
}

/** Read `--ttl-ms` as a positive whole number of milliseconds. */
function ttlMsOf(program: Command, value: string): number {
  const ttlMs = Number(value)
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) program.error(`error: --ttl-ms takes a positive whole number of milliseconds, got "${value}"`)
  return ttlMs
}

/**
 * Build this app's command tree.
 * @param ctx - plugin context that receives the selected invocation.
 * @returns a fresh command tree.
 */
function networkCommand(ctx: Context): Command {
  const program = new Command()
    .name('dsh network')
    .description("Maintain this home's instance network: status, create, topology, hand-over, resolve, follow, entries, and endpoint.")
    .helpOption('-h, --help', 'show this help')
  const publish = (values: NetworkStartupValues): void => {
    ctx.provide(NETWORK_STARTUP_SERVICE, values satisfies NetworkStartupValues)
  }
  program.command('status').description("print the authority's status as JSON (the default)")
    .action(() => { publish({ operation: 'status' }) })
  program.command('create').description('register this home as the root of a new network; an already-registered home prints its status')
    .option('--control-origin <url>', "bare http or https origin nodes reach this root's governance API on")
    .option('--host <account=key>', 'host admission service whose reservations the root honors (repeatable)',
      (value: string, previous: string[]) => [...previous, value], [])
    .action((options: { controlOrigin?: string; host: string[] }) => {
      publish({
        operation: 'create',
        ...(options.controlOrigin === undefined ? {} : { controlOrigin: controlOriginOf(program, options.controlOrigin) }),
        ...(options.host.length === 0 ? {} : { hosts: options.host.map(value => hostOf(program, value)) }),
      })
    })
  program.command('topology').description('print the tree this home reads as JSON').action(() => { publish({ operation: 'topology' }) })
  program.command('hand-over <networkId> <rootId> <rootKey>')
    .description('freeze this home\'s network for a merge into the named network and print the handover')
    .option('--ttl-ms <n>', 'how long the consent stays redeemable, in milliseconds')
    .action((networkId: string, rootId: string, rootKey: string, options: { ttlMs?: string }) => {
      publish({
        operation: 'hand-over', networkId, rootId, rootKey,
        ...(options.ttlMs === undefined ? {} : { ttlMs: ttlMsOf(program, options.ttlMs) }),
      })
    })
  program.command('resolve').description('settle a pending merge on a frozen root').action(() => { publish({ operation: 'resolve' }) })
  program.command('follow').description("apply what this home's projection says about itself").action(() => { publish({ operation: 'follow' }) })
  program.command('entries')
    .description("print this home's entry log of one period: every local entry outside agent runs, and every gap in it")
    .option('--from <time>', 'where the period opens: an ISO 8601 time or Unix milliseconds; the beginning of the log')
    .option('--to <time>', 'where the period closes, included: an ISO 8601 time or Unix milliseconds; the current time')
    .action((options: { from?: string; to?: string }) => {
      publish({
        operation: 'entries',
        ...(options.from === undefined ? {} : { from: instantOf(program, '--from', options.from) }),
        ...(options.to === undefined ? {} : { to: instantOf(program, '--to', options.to) }),
      })
    })
  const endpoint = program.command('endpoint').description('register or release one business address of this home')
  endpoint.command('register <endpointId>')
    .description('register the origin this home serves business routes on, or instance:<uuid> for a runtime outside the network')
    .option('--instance <nodeId>', 'the registered node that serves the endpoint; defaults to this home')
    .action((endpointId: string, options: { instance?: string }) => {
      publish({
        operation: 'endpoint.register', endpointId,
        ...(options.instance === undefined ? {} : { instanceId: options.instance }),
      })
    })
  endpoint.command('release <endpointId>')
    .description('stop carrying traffic to a registered endpoint; its record stays')
    .requiredOption('--reason <text>', 'why the endpoint is released')
    .action((endpointId: string, options: { reason: string }) => { publish({ operation: 'endpoint.release', endpointId, reason: options.reason }) })
  // A bare `dsh network` reports the status; every operation mounts the same rows, so no row is gated on the argv.
  program.action(() => { publish({ operation: 'status' }) })
  return program
}

/**
 * Parse the network command and provide its selected operation.
 * @param ctx - plugin context carrying the launcher command line.
 */
export function apply(ctx: Context): void {
  parseCmdline(ctx, networkCommand(ctx))
}
