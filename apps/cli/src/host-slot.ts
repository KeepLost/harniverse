/**
 * `dsh host-slot <operation>`: the one command a carrier runs under the target account to ask that account's
 * host admission service for one slot operation. The socket directory is owner-only, so no other account
 * can reach it. The request is exactly one JSON document on stdin; the answer is exactly one JSON document
 * on stdout; a refusal, a usage failure, and a transport failure are reported on stderr. `rebind` moves a
 * confirmed slot to the network a split or a hand-over named; `custody` hands a sealed destruction record
 * to the host before a root destroys itself.
 * @module @deepseek-ai/dsh/host-slot
 */

import type { HostAccountId, HostMethod } from '@deepseek-ai/dsh-network-host-admission'
import { currentAccount, HostClient, HostRefused, readRegistration, registrationPath, socketPath } from '@deepseek-ai/dsh-network-host-admission/boot'
import type { HostSlot } from './args.ts'

const PREFIX = 'dsh host-slot'

/** The host method each operation performs. */
export const HOST_SLOT_METHODS: Readonly<Record<HostSlot, HostMethod>> = {
  reserve: 'host.reserve',
  abort: 'host.abortReservation',
  activate: 'host.activate',
  'prepare-join': 'host.prepareJoin',
  'confirm-join': 'host.confirmJoin',
  release: 'host.release',
  rebind: 'host.rebind',
  custody: 'host.custody',
}

/** The JSON kind a request field must have; `object` excludes arrays and `null`. */
type FieldKind = 'object' | 'array' | 'string'

/**
 * The request fields each operation sends, by JSON kind. The document of `abort` is the ticket itself,
 * and `release` may name another `account` as a string than the one this command runs under.
 */
const REQUEST_FIELDS: Readonly<Record<HostSlot, Readonly<Record<string, FieldKind>>>> = {
  reserve: { account: 'string', request: 'object' },
  abort: {},
  activate: { ticket: 'object', decision: 'object' },
  'prepare-join': { placeholder: 'object', expectedLaunches: 'array', freeExceptions: 'array', opId: 'string' },
  'confirm-join': { decision: 'object' },
  release: { decision: 'object' },
  rebind: { decision: 'object', successor: 'object', proof: 'object' },
  custody: { rootKey: 'string', decision: 'object' },
}

/** A JSON object. */
type JsonObject = Record<string, unknown>

/** Whether `value` is a JSON object. */
function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether `value` carries the JSON kind an operation sends for a request field. */
function hasKind(value: unknown, kind: FieldKind): boolean {
  if (kind === 'array') return Array.isArray(value)
  return kind === 'object' ? isObject(value) : typeof value === 'string'
}

/** The message of a thrown value. */
function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

/**
 * Read the request document of one operation.
 * The document is exactly one JSON object carrying every field the operation sends, each with the JSON kind it sends.
 * @param operation - the operation the request is for.
 * @param input - everything the standard input delivered.
 * @returns the request document.
 * @throws an `Error` naming the first defect of the input.
 */
function parseHostSlotRequest(operation: HostSlot, input: string): JsonObject {
  if (input.trim().length === 0) throw new Error('stdin carried no JSON document; pass the request through a pipe or a redirection')
  let document: unknown
  try {
    document = JSON.parse(input)
  } catch (error) {
    throw new Error(`stdin is not exactly one JSON document: ${messageOf(error)}`, { cause: error })
  }
  if (!isObject(document)) throw new Error('the request must be a JSON object')
  for (const [field, kind] of Object.entries(REQUEST_FIELDS[operation])) {
    const value = document[field]
    if (value === undefined) throw new Error(`${operation} needs the request field ${JSON.stringify(field)}`)
    if (!hasKind(value, kind)) throw new Error(`the request field ${JSON.stringify(field)} must be a JSON ${kind}`)
  }
  if (operation === 'release' && document.account !== undefined && !hasKind(document.account, 'string')) {
    throw new Error('the request field "account" must be a JSON string')
  }
  return document
}

/**
 * The parameters one operation sends the host for a request document.
 * @param operation - the operation the request is for.
 * @param request - the validated request document.
 * @param account - the kernel account this command runs under.
 * @returns the parameters of the operation's host method.
 */
function paramsOf(operation: HostSlot, request: JsonObject, account: HostAccountId): JsonObject {
  if (operation === 'abort') return { ticket: request }
  const params = Object.fromEntries(Object.keys(REQUEST_FIELDS[operation]).map(field => [field, request[field]]))
  if (operation !== 'release') return params
  const named = request.account
  return { account: typeof named === 'string' ? named : account, ...params }
}

/** The host client of one account as far as this command reads it: one call. */
interface HostSlotClient {
  call(method: HostMethod, params: unknown): Promise<unknown>
}

/** A connected account. */
export interface HostSlotConnection {
  readonly client: HostSlotClient
  /** The kernel account whose socket the client is bound to. */
  readonly account: HostAccountId
  /** Refuse further calls on the client. */
  close(): void
}

/** Opens the host connection of the account a process runs under for one registration file. */
export type HostSlotConnect = (registration: string) => Promise<HostSlotConnection>

/**
 * Open the host connection of the account this process runs under.
 * The registration is read the way a boot reads it, and the client is bound to this account's socket.
 * @param registration - the registration file to read.
 * @returns the connection.
 * @throws an `Error` where the platform has no numeric account identity, where no provider is installed for this account,
 *   and the error an unreadable registration raised.
 */
export async function connectHostSlot(registration: string): Promise<HostSlotConnection> {
  const account = currentAccount()
  if (account === undefined) throw new Error('this platform has no numeric account identity, so no account socket can be reached')
  const provider = await readRegistration(registration)
  if (provider === undefined || !provider.accounts.includes(account)) {
    throw new Error(`no host admission provider is installed for account ${account}; ${registration} is absent or does not list this account`)
  }
  const client = new HostClient(socketPath(provider.socketRoot, account))
  return { client, account, close: () => { client.close() } }
}

/** The standard input a request is read from. */
export interface HostSlotInput {
  /** Whether a terminal owns the stream; a request arrives through a pipe or a file. */
  readonly isTTY?: boolean | undefined
  [Symbol.asyncIterator](): AsyncIterableIterator<string | Buffer>
}

/**
 * Read everything a standard input stream delivers before it ends.
 * @param stdin - the stream to drain.
 * @returns its complete text.
 * @throws an `Error` when a terminal owns the stream.
 */
async function readRequest(stdin: HostSlotInput): Promise<string> {
  if (stdin.isTTY === true) throw new Error('stdin is a terminal; pass the request through a pipe or a redirection')
  const chunks: Buffer[] = []
  for await (const chunk of stdin) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/** Options steering {@link runHostSlotCommand}; every field defaults to this process. */
export interface HostSlotRunOptions {
  /** The standard input the request is read from. */
  stdin?: HostSlotInput
  /** The registration file to read; absent means the system path or `$DSH_HOST_ADMISSION`. */
  registration?: string
  /** Opens the host connection of the account this process runs under. */
  connect?: HostSlotConnect
}

/**
 * Perform one operation and print the host's answer; every failure propagates to {@link runHostSlotCommand}.
 * @param operation - the operation to perform.
 * @param options - the input stream, the registration file, and how the connection is opened.
 * @returns `0`.
 */
async function performHostSlot(operation: HostSlot, options: HostSlotRunOptions): Promise<number> {
  const request = parseHostSlotRequest(operation, await readRequest(options.stdin ?? process.stdin))
  const connection = await (options.connect ?? connectHostSlot)(options.registration ?? registrationPath())
  try {
    const value = await connection.client.call(HOST_SLOT_METHODS[operation], paramsOf(operation, request, connection.account))
    process.stdout.write(`${JSON.stringify(value)}\n`)
    return 0
  } finally {
    connection.close()
  }
}

/**
 * Run one `dsh host-slot <operation>` invocation and report its exit status.
 * The host's answer is the only text written to stdout.
 * @param operation - the operation to perform.
 * @param options - the input stream, the registration file, and how the connection is opened.
 * @returns `0` once the answer is on stdout, `2` for a typed refusal from the host, `1` for a usage or transport failure.
 */
export async function runHostSlotCommand(operation: HostSlot, options: HostSlotRunOptions = {}): Promise<number> {
  try {
    return await performHostSlot(operation, options)
  } catch (error) {
    if (error instanceof HostRefused) {
      process.stderr.write(`${JSON.stringify(error.rejection)}\n`)
      return 2
    }
    process.stderr.write(`${PREFIX}: ${messageOf(error)}\n`)
    return 1
  }
}
