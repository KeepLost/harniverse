/** The boot-time client: find the host admission provider, ask it about this start, and confine the process when it says so. */
import { execFileSync } from 'node:child_process'
import { createPublicKey, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { canonicalizeWatchPath, resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { readInstanceIdentity } from '@deepseek-ai/dsh-peer-protocol'
import { CONFINED_ENV, confine } from './landlock.ts'
import { HostClient, socketPath } from './protocol.ts'
import type { NetworkNodeId } from '@deepseek-ai/dsh-network-governance'
import type { ExecutionDomain, HostAccountId, ProcessGeneration, StartRequest, StartVerdict } from './types.ts'

/** What the host admission service publishes for every account on this machine. */
export interface HostRegistration {
  readonly version: 1
  readonly socketRoot: string
  /** Base64url DER SubjectPublicKeyInfo of the host's signing key. */
  readonly hostKey: string
  /** Generation of the host service that wrote the registration. */
  readonly generation: string
  /** Accounts the provider records launches for; a process under any other account boots unmanaged. */
  readonly accounts: readonly string[]
}

/** Environment variable naming the registration file; the system path is the default. */
export const REGISTRATION_ENV = 'DSH_HOST_ADMISSION'
/** Where a machine administrator installs the registration. */
export const DEFAULT_REGISTRATION = '/etc/dsh/host-admission.json'

const BOOT_NONCE = randomUUID()

/**
 * The registration file this process reads.
 * @param env - the environment to read the override from; defaults to `process.env`.
 * @returns the configured path, the environment override, or the system default.
 */
export function registrationPath(env: NodeJS.ProcessEnv = process.env): string {
  return env[REGISTRATION_ENV] || DEFAULT_REGISTRATION
}

/**
 * Rebuild the registration from its JSON.
 * @param value - the parsed file.
 * @returns the validated registration.
 * @throws an `Error` naming the first malformed field.
 */
export function parseRegistration(value: unknown): HostRegistration {
  if (typeof value !== 'object' || value === null) throw new Error('host admission registration: not an object')
  const record = value as Record<string, unknown>
  const { version, socketRoot, hostKey, generation, accounts } = record
  if (version !== 1 || typeof socketRoot !== 'string' || socketRoot.length === 0 || typeof hostKey !== 'string' || hostKey.length === 0
    || typeof generation !== 'string' || !Array.isArray(accounts) || accounts.some(account => typeof account !== 'string')) {
    throw new Error('host admission registration: a field is malformed')
  }
  return { version: 1, socketRoot, hostKey, generation, accounts: accounts as string[] }
}

/**
 * Read the registration a boot must honor.
 * @param path - the registration file; an absent file means this installation has no provider.
 * @returns the registration, or `undefined` when none is installed.
 * @throws the filesystem error of an unreadable present file, and an `Error` for a malformed one.
 */
export async function readRegistration(path: string = registrationPath()): Promise<HostRegistration | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return parseRegistration(JSON.parse(text))
}

/**
 * The kernel account this process runs under.
 * @returns `uid:<n>`, or `undefined` where the platform has no numeric identity.
 */
export function currentAccount(): HostAccountId | undefined {
  /* v8 ignore next -- only a platform without a numeric identity takes this branch */
  if (process.getuid === undefined) return undefined
  return brandString<HostAccountId>(`uid:${String(process.getuid())}`)
}

/**
 * The kernel's start identity of one pid: its start time on the proc filesystem or, on macOS, from `ps`.
 * Absent where the kernel publishes neither, or where the pid is gone.
 */
export function startIdentity(pid: number): string | undefined {
  /* v8 ignore next 2 -- only macOS reads the start time from ps */
  if (process.platform === 'darwin') return macStartIdentity(pid)
  /* v8 ignore next -- only a platform without a proc filesystem takes this branch */
  if (process.platform !== 'linux') return undefined
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  } catch {
    // Swallows the missing proc entry only: a pid without one has no start identity.
    return undefined
  }
}

/* v8 ignore next -- the start time macOS publishes for one pid */
function macStartIdentity(pid: number): string | undefined {
  const started = psStart(pid)
  return started.length === 0 ? undefined : started
}

/* v8 ignore next 3 -- the ps lookup; a pid out of the kernel's range makes ps fail */
function psStart(pid: number): string {
  try {
    // `LC_ALL` fixes the spelling of the date: the reader and the host need not share a locale.
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim()
  } catch {
    // Swallows the failed lookup only: a pid ps cannot list has no start identity.
    return ''
  }
}

/**
 * This process's generation: its pid, the kernel's start identity, and the nonce this boot generated.
 * @returns the generation a boot reports to the host.
 */
export function processGeneration(): ProcessGeneration {
  const startedAt = startIdentity(process.pid)
  /* v8 ignore next -- on Linux this process always has a start identity */
  return { pid: process.pid, ...(startedAt === undefined ? {} : { startedAt }), bootNonce: BOOT_NONCE }
}

/**
 * Whether a recorded launch is still the process it was recorded as.
 * A generation the host cannot verify never counts as alive: a reused pid is never mistaken for the original.
 * @param generation - the recorded generation.
 * @returns whether that exact process is running.
 */
export function isAlive(generation: ProcessGeneration): boolean {
  if (generation.startedAt === undefined || startIdentity(generation.pid) !== generation.startedAt) return false
  try {
    process.kill(generation.pid, 0)
    return true
  } catch {
    /* v8 ignore next 2 -- a pid that passed the start-identity check is alive; only a race between the two checks lands here */
    return false
  }
}

/** The home's existing identity and public key, read only; a boot never mints either. */
async function identityOf(home: string): Promise<NonNullable<StartRequest['identity']> | undefined> {
  try {
    const identity = await readInstanceIdentity(home)
    const pem = await readFile(join(home, 'peers', 'identity.pem'), 'utf8')
    const identityKey = createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64url')
    return { instanceId: brandString<NetworkNodeId>(identity.instanceId), identityKey }
  } catch {
    // Swallows a missing or unreadable identity only: a home without one reports none and mints nothing here.
    return undefined
  }
}

/**
 * Describe this boot for the host.
 * @param home - the configured Harness home.
 * @param process - where the process runs from, for the execution domain's grants.
 * @returns the start request.
 */
export async function startRequest(home: string, process?: StartRequest['process']): Promise<StartRequest> {
  const canonicalHome = await canonicalizeWatchPath(resolveDshHome(home))
  const identity = await identityOf(canonicalHome)
  return {
    canonicalHome,
    ...(identity === undefined ? {} : { identity }),
    generation: processGeneration(),
    ...(process === undefined ? {} : { process }),
  }
}

/** What a boot learned from the host before taking any lease. */
export type BootAdmission =
  | { readonly kind: 'unmanaged' }
  | { readonly kind: 'admitted'; readonly verdict: StartVerdict; readonly client: HostClient; readonly registration: HostRegistration }

/**
 * Adjudicate this start against the host admission provider.
 * @param options - the home, the registration file to read, and where the process runs from.
 * @returns `unmanaged` when no provider is installed for this account, else the verdict.
 * @throws `HostRefused` when the host refused the start, and an error naming `HOST_UNAVAILABLE` when it cannot be reached.
 */
export async function admitStart(options: {
  home: string
  registration?: string
  process?: StartRequest['process']
  /** The free-start ticket a parent signed for this launch, when the account is governed and this is an exception. */
  freeStart?: unknown
}): Promise<BootAdmission> {
  const registration = await readRegistration(options.registration)
  const account = currentAccount()
  if (registration === undefined || account === undefined || !registration.accounts.includes(account)) return { kind: 'unmanaged' }
  const client = new HostClient(socketPath(registration.socketRoot, account))
  const request = await startRequest(options.home, options.process)
  const verdict = await client.call('host.start', options.freeStart === undefined ? request : { ...request, freeStart: options.freeStart }) as StartVerdict
  return { kind: 'admitted', verdict, client, registration }
}

/** The execution domain a verdict demands, when it demands one. */
export function executionDomainOf(verdict: StartVerdict): ExecutionDomain | undefined {
  return verdict.kind === 'free' ? undefined : verdict.executionDomain
}

/**
 * Confine this process to the domain the verdict issued, unless it already runs inside one.
 * Never returns in the unconfined parent: the parent exits with the confined child's status.
 * @param admission - the adjudicated start.
 * @param env - the environment the confined child inherits.
 */
export function confineIfNeeded(admission: BootAdmission, env: NodeJS.ProcessEnv = process.env): void {
  if (admission.kind !== 'admitted') return
  const domain = executionDomainOf(admission.verdict)
  /* v8 ignore next 3 -- the confining branch replaces the process; the admission suite exercises it in a child process */
  if (domain !== undefined && env[CONFINED_ENV] === undefined) confine(domain, env)
}
