/**
 * `dsh host-slot`: one request from stdin, one call to this account's host admission socket, one answer on stdout.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import type { HostAccountId, HostMethod } from '@deepseek-ai/dsh-network-host-admission'
import { currentAccount, HostClient, HostRefused, REGISTRATION_ENV } from '@deepseek-ai/dsh-network-host-admission/boot'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOST_SLOT_OPERATIONS, type HostSlot } from '../src/args.ts'
import { connectHostSlot, HOST_SLOT_METHODS, runHostSlotCommand, type HostSlotConnect, type HostSlotInput } from '../src/host-slot.ts'

const ticket = { reservation: { reservationId: 'r1' }, signature: 'sig' }
const decision = { decision: { kind: 'edge.ended' }, signature: 'sig' }

/** A request document each operation accepts. */
const REQUESTS = {
  reserve: { account: 'uid:7', request: { networkId: 'net' } },
  abort: ticket,
  activate: { ticket, decision },
  'prepare-join': { placeholder: { instanceId: 'i' }, expectedLaunches: ['launch'], freeExceptions: [], opId: 'op' },
  'confirm-join': { decision },
  release: { decision },
  rebind: { decision, successor: { networkId: 'net', rootId: 'r', rootKey: 'k', parentId: 'p', parentKey: 'pk' }, proof: decision },
  custody: { rootKey: 'key', decision },
} satisfies Record<HostSlot, object>

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (roots.length) await rm(roots.pop() as string, { recursive: true, force: true })
})

/** A standard input stream delivering `text`, either as one Buffer chunk or as string chunks. */
function stdinOf(text: string, chunks: 'buffer' | 'string' = 'buffer'): HostSlotInput {
  return chunks === 'buffer' ? Readable.from([Buffer.from(text, 'utf8')], { objectMode: false }) : Readable.from([text])
}

/** Run one operation over a request and collect everything it wrote. */
async function run(operation: HostSlot, stdin: HostSlotInput, connect: HostSlotConnect): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const stdout: string[] = []
  const stderr: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout.push(String(chunk)); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr.push(String(chunk)); return true })
  const exitCode = await runHostSlotCommand(operation, { stdin, connect })
  return { exitCode, stdout: stdout.join(''), stderr: stderr.join('') }
}

/** A connector whose client records every call, answers as `answer` says, and counts how often it closed. */
function fakeHost(answer: (method: HostMethod, params: unknown) => Promise<unknown> = async () => ({ ok: true })) {
  const calls: Array<{ method: HostMethod; params: unknown }> = []
  const close = vi.fn(() => {})
  const connect: HostSlotConnect = async () => ({
    account: 'uid:4242' as HostAccountId,
    client: { call: async (method: HostMethod, params: unknown) => {
      calls.push({ method, params })
      return await answer(method, params)
    } },
    close,
  })
  return { calls, close, connect }
}

/** One request as a host admission socket receives it. */
interface WireRequest {
  id: number
  method: string
  params: unknown
}

/** The socket of one account under a socket root: the path the client plugin derives from a registration. */
function socketOf(socketRoot: string, account: HostAccountId): string {
  return join(socketRoot, account.replace(/[^A-Za-z0-9_-]/gu, '_'), 'admission.sock')
}

/** A fake host admission service on this account's socket, described by one registration file. */
async function serving(
  answer: (request: WireRequest) => object,
  accounts?: readonly HostAccountId[],
): Promise<{ registration: string; requests: WireRequest[]; close(): Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), 'hs-'))
  roots.push(directory)
  const account = currentAccount()
  if (account === undefined) throw new Error('this platform has no numeric account identity')
  const socketRoot = join(directory, 's')
  const path = socketOf(socketRoot, account)
  await mkdir(join(path, '..'), { recursive: true })
  const requests: WireRequest[] = []
  const server = createServer((socket) => {
    let buffer = ''
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const end = buffer.indexOf('\n')
      if (end < 0) return
      const request = JSON.parse(buffer.slice(0, end)) as WireRequest
      requests.push(request)
      socket.end(`${JSON.stringify(answer(request))}\n`)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => { server.off('error', reject); resolve() })
  })
  const registration = join(directory, 'registration.json')
  await writeFile(registration, JSON.stringify({ version: 1, socketRoot, hostKey: 'k', generation: 'g', accounts: accounts ?? [account] }))
  return {
    registration,
    requests,
    close: async () => {
      await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
    },
  }
}

describe('the operation a subcommand performs', () => {
  it('maps every operation onto its one host method', async () => {
    expect(HOST_SLOT_METHODS).toEqual({
      reserve: 'host.reserve',
      abort: 'host.abortReservation',
      activate: 'host.activate',
      'prepare-join': 'host.prepareJoin',
      'confirm-join': 'host.confirmJoin',
      release: 'host.release',
      rebind: 'host.rebind',
      custody: 'host.custody',
    })
    for (const operation of HOST_SLOT_OPERATIONS) {
      const host = fakeHost()
      const result = await run(operation, stdinOf(JSON.stringify(REQUESTS[operation])), host.connect)
      expect(result, operation).toEqual({ exitCode: 0, stdout: '{"ok":true}\n', stderr: '' })
      expect(host.calls.map(call => call.method), operation).toEqual([HOST_SLOT_METHODS[operation]])
      expect(host.close, operation).toHaveBeenCalledOnce()
    }
  })

  it('sends each operation exactly the parameters its host method takes', async () => {
    const joinRequest = { placeholder: { instanceId: 'i' }, expectedLaunches: ['launch'], freeExceptions: [], opId: 'op' }
    const cases: Record<HostSlot, { document: object; params: unknown }> = {
      reserve: { document: { account: 'uid:7', request: { networkId: 'net' }, stray: 'dropped' }, params: { account: 'uid:7', request: { networkId: 'net' } } },
      abort: { document: ticket, params: { ticket } },
      activate: { document: { ticket, decision }, params: { ticket, decision } },
      'prepare-join': { document: joinRequest, params: joinRequest },
      'confirm-join': { document: { decision }, params: { decision } },
      release: { document: { decision }, params: { account: 'uid:4242', decision } },
      rebind: { document: { decision, successor: { networkId: 'net' }, proof: decision, stray: 'dropped' }, params: { decision, successor: { networkId: 'net' }, proof: decision } },
      custody: { document: { rootKey: 'key', decision }, params: { rootKey: 'key', decision } },
    }
    for (const operation of HOST_SLOT_OPERATIONS) {
      const host = fakeHost()
      const expected = cases[operation]
      expect(await run(operation, stdinOf(JSON.stringify(expected.document)), host.connect), operation).toMatchObject({ exitCode: 0 })
      expect(host.calls, operation).toEqual([{ method: HOST_SLOT_METHODS[operation], params: expected.params }])
    }
  })

  it('addresses a release to the account the request names', async () => {
    const host = fakeHost()
    expect(await run('release', stdinOf('{"account":"uid:9","decision":{"decision":{},"signature":"s"}}'), host.connect)).toMatchObject({ exitCode: 0 })
    expect(host.calls[0]?.params).toEqual({ account: 'uid:9', decision: { decision: {}, signature: 's' } })
  })

  it('reads a request split across chunks without corrupting a multibyte character', async () => {
    const bytes = Buffer.from('{"account":"uid:é","request":{}}', 'utf8')
    const split = bytes.indexOf(0xc3) + 1
    const host = fakeHost()
    expect(await run('reserve', Readable.from([bytes.subarray(0, split), bytes.subarray(split)], { objectMode: false }), host.connect)).toMatchObject({ exitCode: 0 })
    expect(host.calls[0]?.params).toEqual({ account: 'uid:é', request: {} })
    const strings = fakeHost()
    expect(await run('abort', stdinOf(JSON.stringify(ticket), 'string'), strings.connect)).toMatchObject({ exitCode: 0 })
    expect(strings.calls[0]?.params).toEqual({ ticket })
  })
})

describe('the request on stdin', () => {
  it.each([
    ['malformed JSON', '{"account":'],
    ['data after the document', '{"account":"uid:7"} {"request":{}}'],
    ['a second document', '{"account":"uid:7"}\n{"account":"uid:8"}'],
    ['a JSON array', '[]'],
    ['a JSON string', '"reserve"'],
    ['JSON null', 'null'],
  ])('refuses %s before any connection is opened', async (_defect, text) => {
    const connect = vi.fn<HostSlotConnect>()
    const result = await run('reserve', stdinOf(text), connect)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toMatch(/^dsh host-slot: (stdin is not exactly one JSON document: .+|the request must be a JSON object)\n$/u)
    expect(connect).not.toHaveBeenCalled()
  })

  it('names an empty stream, a non-object, and the position of trailing data', async () => {
    const connect = vi.fn<HostSlotConnect>()
    const document = '{"account":"uid:7"}'
    const results = [
      await run('reserve', stdinOf(''), connect),
      await run('reserve', stdinOf(' \n'), connect),
      await run('reserve', stdinOf('[]'), connect),
      await run('reserve', stdinOf(`${document} {"request":{}}`), connect),
    ]
    expect(results.map(result => result.stderr)).toEqual([
      'dsh host-slot: stdin carried no JSON document; pass the request through a pipe or a redirection\n',
      'dsh host-slot: stdin carried no JSON document; pass the request through a pipe or a redirection\n',
      'dsh host-slot: the request must be a JSON object\n',
      `dsh host-slot: stdin is not exactly one JSON document: Unexpected non-whitespace character after JSON at position ${document.length + 1} (line 1 column ${document.length + 2})\n`,
    ])
    for (const result of results) {
      expect(result.exitCode).toBe(1)
      expect(result.stdout).toBe('')
    }
    expect(connect).not.toHaveBeenCalled()
  })

  it('refuses a terminal rather than waiting for a person to type a request', async () => {
    const connect = vi.fn<HostSlotConnect>()
    const result = await run('release', Object.assign(Readable.from(['{}']), { isTTY: true }), connect)
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: 'dsh host-slot: stdin is a terminal; pass the request through a pipe or a redirection\n' })
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    ['reserve', 'account', {}],
    ['reserve', 'account', { request: {} }],
    ['reserve', 'request', { account: 'uid:7' }],
    ['activate', 'decision', { ticket }],
    ['activate', 'ticket', { decision }],
    ['prepare-join', 'placeholder', { expectedLaunches: [], freeExceptions: [], opId: 'op' }],
    ['prepare-join', 'expectedLaunches', { placeholder: {}, freeExceptions: [], opId: 'op' }],
    ['prepare-join', 'freeExceptions', { placeholder: {}, expectedLaunches: [], opId: 'op' }],
    ['prepare-join', 'opId', { placeholder: {}, expectedLaunches: [], freeExceptions: [] }],
    ['confirm-join', 'decision', {}],
    ['release', 'decision', {}],
    ['rebind', 'decision', { successor: {}, proof: decision }],
    ['rebind', 'successor', { decision, proof: decision }],
    ['rebind', 'proof', { decision, successor: {} }],
    ['custody', 'rootKey', { decision }],
    ['custody', 'decision', { rootKey: 'key' }],
  ] as const)('refuses a %s request without %s', async (operation, field, document) => {
    const connect = vi.fn<HostSlotConnect>()
    const result = await run(operation, stdinOf(JSON.stringify(document)), connect)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(`dsh host-slot: ${operation} needs the request field "${field}"\n`)
    expect(connect).not.toHaveBeenCalled()
  })

  it.each([
    ['reserve', 'request', 'object', { account: 'uid:7', request: [] }],
    ['reserve', 'account', 'string', { account: 7, request: {} }],
    ['activate', 'ticket', 'object', { ticket: 'sig', decision }],
    ['confirm-join', 'decision', 'object', { decision: [] }],
    ['prepare-join', 'expectedLaunches', 'array', { placeholder: {}, expectedLaunches: 'none', freeExceptions: [], opId: 'op' }],
    ['prepare-join', 'freeExceptions', 'array', { placeholder: {}, expectedLaunches: [], freeExceptions: {}, opId: 'op' }],
    ['prepare-join', 'opId', 'string', { placeholder: {}, expectedLaunches: [], freeExceptions: [], opId: 7 }],
    ['release', 'account', 'string', { account: 7, decision }],
    ['rebind', 'successor', 'object', { decision, successor: 'elsewhere', proof: decision }],
    ['rebind', 'proof', 'object', { decision, successor: {}, proof: 'sig' }],
    ['custody', 'rootKey', 'string', { rootKey: 7, decision }],
    ['custody', 'decision', 'object', { rootKey: 'key', decision: 'sig' }],
  ] as const)('refuses a %s request whose %s is not a JSON %s', async (operation, field, kind, document) => {
    const connect = vi.fn<HostSlotConnect>()
    const result = await run(operation, stdinOf(JSON.stringify(document)), connect)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(`dsh host-slot: the request field "${field}" must be a JSON ${kind}\n`)
    expect(connect).not.toHaveBeenCalled()
  })
})

describe('the answer', () => {
  it('is the one JSON document on stdout, and the connection closes after it', async () => {
    const host = fakeHost(async () => ({ released: false }))
    expect(await run('release', stdinOf('{"decision":{"decision":{},"signature":"s"}}'), host.connect))
      .toEqual({ exitCode: 0, stdout: '{"released":false}\n', stderr: '' })
    expect(host.close).toHaveBeenCalledOnce()
  })

  it('reports the host\'s own typed refusal as its record on stderr and exits 2', async () => {
    const host = fakeHost(async () => { throw new HostRefused('INVALID_PROOF', 'the decision is malformed', 'never') })
    expect(await run('confirm-join', stdinOf(JSON.stringify({ decision })), host.connect))
      .toEqual({ exitCode: 2, stdout: '', stderr: '{"reason":"INVALID_PROOF","detail":"the decision is malformed","retry":"never"}\n' })
    expect(host.close).toHaveBeenCalledOnce()
  })

  it('reports a transport failure as one diagnostic line and exits 1', async () => {
    const host = fakeHost(async () => { throw new Error('HOST_UNAVAILABLE (the host admission socket is unreachable)') })
    expect(await run('abort', stdinOf(JSON.stringify(ticket)), host.connect)).toEqual({
      exitCode: 1, stdout: '', stderr: 'dsh host-slot: HOST_UNAVAILABLE (the host admission socket is unreachable)\n',
    })
    expect(host.close).toHaveBeenCalledOnce()
  })

  it('treats every failure that is not the host\'s own refusal as a transport failure', async () => {
    for (const rejection of [{ reason: 7, detail: 'd', retry: 'never' }, { reason: 'DENIED' }, 'DENIED']) {
      const host = fakeHost(async () => { throw Object.assign(new Error('odd answer'), { rejection }) })
      const result = await run('release', stdinOf(JSON.stringify({ decision })), host.connect)
      expect(result, JSON.stringify(rejection)).toEqual({ exitCode: 1, stdout: '', stderr: 'dsh host-slot: odd answer\n' })
      expect(host.close).toHaveBeenCalledOnce()
    }
  })

  it('closes the connection after a failure too', async () => {
    const host = fakeHost(async () => { throw new Error('connection reset') })
    expect((await run('activate', stdinOf(JSON.stringify({ ticket, decision })), host.connect)).exitCode).toBe(1)
    expect(host.close).toHaveBeenCalledOnce()
  })

  it('reports a thrown value that is not an Error by its text', async () => {
    const host = fakeHost(async () => { throw 'connection reset by the peer' })
    expect(await run('abort', stdinOf(JSON.stringify(ticket)), host.connect)).toEqual({
      exitCode: 1, stdout: '', stderr: 'dsh host-slot: connection reset by the peer\n',
    })
  })

  it('reports a connection that could not be opened without touching any client', async () => {
    const connect = vi.fn<HostSlotConnect>(async () => { throw new Error('no host admission provider is installed for account uid:4242') })
    const result = await run('release', stdinOf(JSON.stringify({ decision })), connect)
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: 'dsh host-slot: no host admission provider is installed for account uid:4242\n' })
  })
})

// A host admission socket belongs to one numeric account, and Windows has neither.
describe.skipIf(process.platform === 'win32')('the account connection', () => {
  it('binds the client this account’s socket answers and closes it with the connection', async () => {
    const host = await serving(request => ({ id: request.id, ok: true, value: { method: request.method } }))
    const connection = await connectHostSlot(host.registration)
    expect(connection.account).toBe(currentAccount())
    expect(connection.client).toBeInstanceOf(HostClient)
    expect(await connection.client.call('host.release', { account: connection.account })).toEqual({ method: 'host.release' })
    expect(host.requests).toEqual([{ id: 1, method: 'host.release', params: { account: currentAccount() } }])
    connection.close()
    await expect(connection.client.call('host.release', {})).rejects.toThrow(/closed/u)
  })

  it('publishes no client where the registration is absent, malformed, or lists another account', async () => {
    const host = await serving(() => ({}))
    const absent = join(host.registration, '..', 'absent.json')
    await expect(connectHostSlot(absent)).rejects.toThrow(`no host admission provider is installed for account ${currentAccount()}; ${absent} is absent or does not list this account`)
    const malformed = join(host.registration, '..', 'malformed.json')
    await writeFile(malformed, '{"version":2}')
    await expect(connectHostSlot(malformed)).rejects.toThrow(/a field is malformed/u)
    const other = await serving(() => ({}), ['uid:4242' as HostAccountId])
    await expect(connectHostSlot(other.registration)).rejects.toThrow(/is absent or does not list this account/u)
  })

  it('refuses on a platform without a numeric account identity', async () => {
    const getuid = process.getuid
    Reflect.set(process, 'getuid', undefined)
    try {
      await expect(connectHostSlot('/etc/dsh/host-admission.json')).rejects.toThrow('this platform has no numeric account identity, so no account socket can be reached')
    } finally {
      Reflect.set(process, 'getuid', getuid)
    }
  })

  it('reads the request from the real standard input and the registration from the environment when no option names them', async () => {
    const host = await serving(request => ({ id: request.id, ok: true, value: { method: request.method, params: request.params } }))
    process.env[REGISTRATION_ENV] = host.registration
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')
    Object.defineProperty(process, 'stdin', { configurable: true, value: stdinOf('{"decision":{"decision":{},"signature":"s"}}') })
    try {
      const stdout: string[] = []
      const stderr: string[] = []
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout.push(String(chunk)); return true })
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr.push(String(chunk)); return true })
      expect(await runHostSlotCommand('release', {})).toBe(0)
      const params = { account: currentAccount(), decision: { decision: {}, signature: 's' } }
      expect(stdout.join('')).toBe(`{"method":"host.release","params":${JSON.stringify(params)}}\n`)
      expect(stderr).toEqual([])
      expect(host.requests.map(request => request.method)).toEqual(['host.release'])
    } finally {
      if (stdin === undefined) Reflect.deleteProperty(process, 'stdin')
      else Object.defineProperty(process, 'stdin', stdin)
      Reflect.deleteProperty(process.env, REGISTRATION_ENV)
    }
  })
})

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const sourceBin = join(repoRoot, 'apps/cli/src/bin.ts')

/** The real command, fed one request on stdin and told where the registration lives; its result carries no exit code when it was killed. */
function carried(operation: string, input: string, registration: string) {
  return execa(process.execPath, ['--import', import.meta.resolve('tsx/esm'), sourceBin, 'host-slot', operation], {
    input,
    env: { TSX_TSCONFIG_PATH: join(repoRoot, 'tsconfig.json'), [REGISTRATION_ENV]: registration },
    reject: false, timeout: 20_000, killSignal: 'SIGKILL', stripFinalNewline: false,
  })
}

// The real command reaches the same sockets under the same account.
describe.skipIf(process.platform === 'win32')('the real command', () => {
  it('carries a request from stdin to this account’s socket and the answer back to stdout', async () => {
    const refusal = { reason: 'INVALID_PROOF', detail: 'the reservation ticket is malformed or not the host\'s signature', retry: 'never' }
    const host = await serving(request => request.method === 'host.release'
      ? { id: request.id, ok: true, value: { released: false } }
      : { id: request.id, ok: false, rejection: refusal })
    try {
      const released = await carried('release', '{"decision":{"decision":{},"signature":"s"}}\n', host.registration)
      expect(released.exitCode, released.stderr).toBe(0)
      expect(released.stdout).toBe('{"released":false}\n')
      expect(released.stderr).toBe('')
      const refused = await carried('abort', '{"reservation":{},"signature":"s"}', host.registration)
      expect(refused.exitCode).toBe(2)
      expect(refused.stdout).toBe('')
      expect(refused.stderr).toBe(`${JSON.stringify(refusal)}\n`)
      expect(host.requests.map(request => request.method)).toEqual(['host.release', 'host.abortReservation'])
    } finally {
      await host.close()
    }
  }, 60_000)

  it('reports a malformed request, a missing field, and an unknown operation as usage failures with empty stdout', async () => {
    const host = await serving(request => ({ id: request.id, ok: true, value: request.params }))
    try {
      const malformed = await carried('reserve', '{"account":', host.registration)
      expect(malformed.exitCode).toBe(1)
      expect(malformed.stderr).toMatch(/^dsh host-slot: stdin is not exactly one JSON document: /u)
      const missing = await carried('activate', '{"ticket":{}}', host.registration)
      expect(missing.exitCode).toBe(1)
      expect(missing.stderr).toContain('dsh host-slot: activate needs the request field "decision"')
      for (const result of [malformed, missing]) expect(result.stdout).toBe('')
      expect(host.requests).toEqual([])
    } finally {
      await host.close()
    }
    const unknown = await carried('birth', '{}', '/unused/host-admission.json')
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stdout).toBe('')
    expect(unknown.stderr).toContain('unknown host-slot operation "birth"')
  }, 60_000)

  it('refuses under an account no provider is installed for', async () => {
    const result = await carried('release', '{"decision":{}}', '/nowhere/host-admission.json')
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toBe(
      `dsh host-slot: no host admission provider is installed for account uid:${String(process.getuid?.())};`
      + ' /nowhere/host-admission.json is absent or does not list this account\n',
    )
  }, 60_000)
})
