/** Peer tool behavior: target resolution, budgeting, result rendering, and error mapping. */

import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { peerInstanceId } from '@deepseek-ai/dsh-peer-protocol'
import type { PeerRunResult, PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import { readPeerTargets, writePeerTargets } from '@deepseek-ai/dsh-peer-client'
import type { RemotePeersProvider } from '@deepseek-ai/dsh-remote-peers'
import * as toolPeer from '../src/index.ts'

const ID_A = peerInstanceId('3f2a8f9e-1111-4222-8333-444455556666')
const ID_B = peerInstanceId('7c1d2e3f-4444-5555-8666-777788889999')

/** One captured peer RPC request. */
interface CapturedCall {
  url: string
  request: Record<string, unknown>
}

/** Scripted pairing target: token exchange plus queued delegate/followup readbacks. */
class ScriptedTarget {
  /** Reachable origin once the target is started. */
  origin = ''
  readonly requests: CapturedCall[] = []
  delegateRuns: PeerRunResult[] = []
  followupRuns: PeerRunResult[] = []
  wireError: { reason: string } | undefined
  failWith: { status: number } | undefined
  /** Bytes appended across all staged uploads, for asserting chunked delivery. */
  uploadedBytes = 0
  /** Total manifest bytes the scripted upload accepts before sealing a slot. */
  manifestBytes = 0
  /** One-shot wire error raised by the download route only. */
  downloadError: { reason: string } | undefined
  private readonly server: Server

  constructor() {
    this.server = createServer((req, response) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => { chunks.push(chunk as Buffer) })
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { rpcId?: string; payload?: { args?: { request?: Record<string, unknown> } } }
        const url = req.url ?? ''
        const send = (value: unknown, ok = true): void => {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify(ok
            ? { type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }
            : { type: 'server-response', rpcId: body.rpcId, result: { ok: false, error: { code: 'peer-failed', details: { reason: this.wireError?.reason }, message: `peer: ${String(this.wireError?.reason)}` } } }))
        }
        if (url === '/auth/challenge') {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ id: 'cha', payload: 'c2lnbg', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
          return
        }
        if (url === '/auth/token') {
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ accessToken: 'tok', expiresAt: new Date(Date.now() + 60_000).toISOString() }))
          return
        }
        const request = body.payload?.args?.request ?? {}
        this.requests.push({ url, request })
        if (this.failWith !== undefined) {
          response.statusCode = this.failWith.status
          response.setHeader('content-type', 'text/plain')
          response.end('boom')
          return
        }
        if (this.wireError !== undefined) { send(undefined, false); return }
        if (url.endsWith('/api/peer/upload')) {
          send({ uploadId: '00000000-0000-4000-8000-00000000000a', maxChunkBytes: 1024, maxFileBytes: 4096 })
          return
        }
        if (url.endsWith('/api/peer/append')) {
          const chunk = Buffer.from(String(request.dataBase64), 'base64')
          this.uploadedBytes += chunk.byteLength
          send({ received: this.uploadedBytes, ready: this.uploadedBytes === this.manifestBytes })
          return
        }
        if (url.endsWith('/api/peer/download')) {
          if (this.downloadError !== undefined) {
            this.wireError = this.downloadError
            send(undefined, false)
            this.wireError = undefined
            return
          }
          const data = Buffer.from('artifact bytes')
          send({ name: 'out.bin', bytes: data.byteLength, sha256: createHash('sha256').update(data).digest('base64url'), dataBase64: data.toString('base64') })
          return
        }
        if (url.endsWith('/api/peer/delegate')) {
          if (typeof request.manifestBytes === 'number') this.manifestBytes = request.manifestBytes
          send(this.delegateRuns.shift() ?? { sessionId: 'peer-0', messageId: 'm', state: 'settled', reply: 'ok', endReason: 'completed' })
          return
        }
        send(this.followupRuns.shift() ?? { sessionId: 'peer-0', messageId: 'm', state: 'settled', reply: 'ok', endReason: 'completed' })
      })
    })
  }

  /** Start listening and return the reachable origin. */
  async start(): Promise<string> {
    await new Promise<void>((resolve) => { this.server.listen(0, '127.0.0.1', () => { resolve() }) })
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('scripted target: no listen address')
    this.origin = `http://127.0.0.1:${String(address.port)}`
    return this.origin
  }

  /** Stop the server. */
  async stop(): Promise<void> {
    await new Promise<void>((resolve) => { this.server.close(() => { resolve() }) })
  }
}

const roots: string[] = []
const targets: ScriptedTarget[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  await Promise.all(targets.splice(0).map(target => target.stop()))
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** One recorded target as a test patches it; an explicitly absent field reads as absent. */
type RecordPatch = { [K in keyof PeerTarget]?: PeerTarget[K] | undefined }

/** Boot the tool against one scripted target and a home carrying the given target records. */
async function setup(records: readonly RecordPatch[], config: toolPeer.Config = {}): Promise<{
  ctx: Context
  target: ScriptedTarget
  home: string
  fiber: { dispose(): Promise<void> }
  execute: (args: unknown) => Promise<{ isError?: boolean; text: string }>
}> {
  const target = new ScriptedTarget()
  const origin = await target.start()
  targets.push(target)
  const home = await mkdtemp(join(tmpdir(), 'peer-tool-'))
  roots.push(home)
  // A JSON round trip drops the fields a patch leaves explicitly absent.
  await writePeerTargets(home, records.map(record => JSON.parse(JSON.stringify({
    targetInstanceId: ID_A,
    displayName: 'Build workstation',
    endpoint: { origin },
    transport: { kind: 'direct' },
    grantName: `peer-${ID_A}`,
    grantId: 'grant-1',
    status: 'active',
    addedAt: '2026-01-01T00:00:00.000Z',
    ...record,
  })) as PeerTarget))
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(toolPeer, Object.assign({ dshHome: home }, config))
  return {
    ctx, target, home, fiber,
    execute: async (args) => {
      const result = await ctx.tools.execute({ signal: new AbortController().signal, callId: CallId('call-1'), name: 'peer', arguments: args })
      return {
        isError: result.isError,
        text: result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join(''),
      }
    },
  }
}

const settled = (reply: string): PeerRunResult => ({ sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', messageId: 'm1', state: 'settled', reply, endReason: 'completed' })

it('delegates a prompt and renders the settled reply naming the session', async () => {
  const rig = await setup([{}])
  rig.target.delegateRuns = [settled('done: audit')]
  const result = await rig.execute({ target: ID_A, prompt: 'audit the build' })
  expect(result.isError).toBeFalsy()
  expect(result.text).toContain('Delegated session peer-01234567-89ab-cdef-0123-456789abcdef on ' + ID_A + ' replied:')
  expect(result.text).toContain('done: audit')
  expect(rig.target.requests.at(-1)?.url).toContain('/api/peer/delegate')
  expect(rig.target.requests.at(-1)?.request).toMatchObject({ prompt: 'audit the build', timeoutMs: 120_000 })
})

it('resolves targets by display name and prefers an exact instance id', async () => {
  const rig = await setup([
    { targetInstanceId: ID_A, displayName: 'Build workstation' },
    { targetInstanceId: ID_B, displayName: 'Build workstation' },
  ])
  rig.target.delegateRuns = [settled('by id')]
  const byName = await setup([{}])
  byName.target.delegateRuns = [settled('by name')]
  expect((await byName.execute({ target: 'Build workstation', prompt: 'p' })).text).toContain('by name')
  const result = await rig.execute({ target: ID_B, prompt: 'p' })
  expect(result.text).toContain('by id')
  const ambiguous = await rig.execute({ target: 'Build workstation', prompt: 'p' })
  expect(ambiguous.isError).toBe(true)
  expect(ambiguous.text).toContain('matches several instances')
  expect(ambiguous.text).toContain(ID_A)
})

it('names the recorded catalog when no target matches', async () => {
  const rig = await setup([{}])
  const unknown = await rig.execute({ target: 'nobody', prompt: 'p' })
  expect(unknown.isError).toBe(true)
  expect(unknown.text).toContain('no paired instance or remote host matches "nobody"')
  expect(unknown.text).toContain(`Build workstation (${ID_A})`)
  const inactive = await setup([{ status: 'revoked' }])
  const empty = await inactive.execute({ target: 'nobody', prompt: 'p' })
  expect(empty.text).toContain('no paired instances are recorded')
})

it('continues an existing session through followup', async () => {
  const rig = await setup([{}])
  rig.target.followupRuns = [settled('next turn')]
  const result = await rig.execute({ target: ID_A, session: 'peer-01234567-89ab-cdef-0123-456789abcdef', prompt: 'next' })
  expect(result.text).toContain('next turn')
  expect(rig.target.requests.at(-1)?.url).toContain('/api/peer/followup')
  expect(rig.target.requests.at(-1)?.request).toMatchObject({ sessionId: 'peer-01234567-89ab-cdef-0123-456789abcdef', prompt: 'next' })
})

it('reports a still-running turn with continuation guidance', async () => {
  const rig = await setup([{}])
  rig.target.delegateRuns = [{ sessionId: 'peer-run-1', messageId: 'm', state: 'running' }]
  const result = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(result.isError).toBeFalsy()
  expect(result.text).toContain('still running')
  expect(result.text).toContain('"peer-run-1"')
  expect(result.text).not.toContain('queued message')
})

it('tracks a running turn with the outbox service and points at the queued delivery', async () => {
  const rig = await setup([{}])
  const tracked: Array<Record<string, unknown>> = []
  rig.ctx.provide('peerOutbox', {
    track: async (input: Record<string, unknown>) => {
      tracked.push(input)
      return { id: 'entry-1', ...input, state: 'watching', submittedAt: 0 }
    },
  } as never)
  rig.target.delegateRuns = [{ sessionId: 'peer-run-2', messageId: 'm2', state: 'running' }]
  const result = await rig.ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId('call-2'),
    name: 'peer',
    arguments: { target: ID_A, prompt: 'slow job' },
    agent: { session: { id: 'owner-session' } } as never,
  })
  expect(result.isError).toBeFalsy()
  const text = result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
  expect(text).toContain('still running')
  expect(text).toContain('queued message')
  expect(text).toContain('"peer-run-2"')
  expect(tracked).toMatchObject([{
    targetInstanceId: ID_A,
    targetDisplayName: 'Build workstation',
    peerSessionId: 'peer-run-2',
    messageId: 'm2',
    ownerSessionId: 'owner-session',
    label: 'slow job',
  }])
  rig.target.delegateRuns = [{ sessionId: 'peer-run-3', messageId: 'm3', state: 'running' }]
  const withoutAgent = await rig.ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId('call-3'),
    name: 'peer',
    arguments: { target: ID_A, prompt: 'p' },
  })
  expect(withoutAgent.isError).toBeFalsy()
  expect(tracked).toHaveLength(1)
  const agentNoOutbox = await setup([{}])
  agentNoOutbox.target.delegateRuns = [{ sessionId: 'peer-run-4', messageId: 'm4', state: 'running' }]
  const bare = await agentNoOutbox.ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId('call-4'),
    name: 'peer',
    arguments: { target: ID_A, prompt: 'p' },
    agent: { session: { id: 'owner-session' } } as never,
  })
  expect(bare.isError).toBeFalsy()
  const bareText = bare.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
  expect(bareText).not.toContain('queued message')
})

it('maps settled non-completed turns and closed peer reasons onto errors', async () => {
  const rig = await setup([{}])
  rig.target.delegateRuns = [{ sessionId: 'peer-err', messageId: 'm', state: 'settled', endReason: 'error' }]
  const failed = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(failed.isError).toBe(true)
  expect(failed.text).toContain('peer: delegated turn peer-err ended error')
  rig.target.wireError = { reason: 'SESSION_NOT_FOUND' }
  const mapped = await rig.execute({ target: ID_A, session: 'peer-x', prompt: 'p' })
  expect(mapped.isError).toBe(true)
  expect(mapped.text).toContain('peer call failed (SESSION_NOT_FOUND)')
})

it('bounds the prompt and clamps the requested budget', async () => {
  const rig = await setup([{}])
  const oversized = await rig.execute({ target: ID_A, prompt: 'x'.repeat(32_769) })
  expect(oversized.isError).toBe(true)
  expect(oversized.text).toContain('prompt exceeds 32768 characters')
  rig.target.delegateRuns = [settled('clamped low')]
  await rig.execute({ target: ID_A, prompt: 'p', timeoutMs: 5 })
  expect(rig.target.requests.at(-1)?.request).toMatchObject({ timeoutMs: 1_000 })
  rig.target.delegateRuns = [settled('clamped high')]
  await rig.execute({ target: ID_A, prompt: 'p', timeoutMs: 2_000_000 })
  expect(rig.target.requests.at(-1)?.request).toMatchObject({ timeoutMs: 120_000 })
})

it('gives the transport a grace beyond the budget so a running turn answers in time', async () => {
  const rig = await setup([{}])
  const deadlines = vi.spyOn(AbortSignal, 'timeout')
  rig.target.delegateRuns = [settled('done')]
  await rig.execute({ target: ID_A, prompt: 'p', timeoutMs: 30_000 })
  expect(rig.target.requests.at(-1)?.request).toMatchObject({ timeoutMs: 30_000 })
  expect(deadlines).toHaveBeenLastCalledWith(35_000)
  deadlines.mockRestore()
})

it('truncates oversized replies at the configured ceiling', async () => {
  const rig = await setup([{}], { maxResultChars: 10 })
  rig.target.delegateRuns = [settled('0123456789abcdef')]
  const result = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(result.text).toContain('0123456789')
  expect(result.text).toContain('… [truncated: 6 more characters]')
})

it('maps transport faults from an unreachable target and rethrows raw ssh faults', async () => {
  const rig = await setup([{}])
  await rig.target.stop()
  const result = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('peer call failed (TRANSPORT_FAILED): fetch failed')
  // An ssh route without the remote-hosts-ssh service fails before the peer envelope,
  // so the raw (non-PeerError) throw surfaces verbatim.
  await writePeerTargets(rig.home, (await readPeerTargets(rig.home))
    .map(record => ({ ...record, transport: { kind: 'ssh', host: 'keybox' } })))
  const raw = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(raw.isError).toBe(true)
  expect(raw.text).toContain('the ssh target needs the remote-hosts-ssh service')
})

it('renders a settled turn without a reply and a transport fault with its message', async () => {
  const rig = await setup([{}])
  rig.target.delegateRuns = [{ sessionId: 'peer-quiet', messageId: 'm', state: 'settled', endReason: 'completed' }]
  const quiet = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(quiet.isError).toBeFalsy()
  expect(quiet.text).toContain('Delegated session peer-quiet on ' + ID_A + ' replied:')
  expect(quiet.text.endsWith('replied:\n\n')).toBe(true)
  rig.target.failWith = { status: 500 }
  const fault = await rig.execute({ target: ID_A, prompt: 'p' })
  expect(fault.isError).toBe(true)
  expect(fault.text).toContain('peer call failed (TRANSPORT_FAILED): HTTP 500')
})

it('validates its own arguments via the schema DSL and presents cards', async () => {
  const rig = await setup([{}])
  const missing = await rig.execute({ target: ID_A })
  expect(missing.isError).toBe(true)
  const tool = rig.ctx.tools.get('peer')
  expect(tool).toBeDefined()
  expect(tool?.presentCall?.({ target: 'Build workstation', prompt: 'p' })).toMatchObject({ card: 'generic', title: 'peer: Build workstation' })
  expect(tool?.presentResult?.({ target: 'Build workstation', prompt: 'p' }, { content: [], isError: false })).toMatchObject({ card: 'generic' })
})

it('unregisters with its fiber', async () => {
  const rig = await setup([{}])
  expect(rig.ctx.tools.get('peer')).toBeDefined()
  await rig.fiber.dispose()
  expect(rig.ctx.tools.get('peer')).toBeUndefined()
})

it('delivers local attachments with the prompt and fetches workspace files back', async () => {
  const scene = await setup([{}])
  const local = join(scene.home, 'brief.txt')
  await writeFile(local, 'peer artifact payload')
  scene.target.manifestBytes = Buffer.byteLength('peer artifact payload')
  await scene.execute({ target: 'Build workstation', prompt: 'read the brief', attachFiles: [local] })

  const upload = scene.target.requests.find(call => call.url.endsWith('/api/peer/upload'))!
  expect((upload.request.manifest as { name: string }).name).toBe('brief.txt')
  expect(scene.target.uploadedBytes).toBe(Buffer.byteLength('peer artifact payload'))
  const delegate = scene.target.requests.find(call => call.url.endsWith('/api/peer/delegate'))!
  expect(Array.isArray(delegate.request.uploads)).toBe(true)
  const fetched = await scene.execute({ target: 'Build workstation', prompt: 'fetch the artifact', fetchFiles: ['out.bin'] })
  expect(fetched.isError).not.toBe(true)
  expect(fetched.text).toContain('Fetched workspace files into:')
  expect(fetched.text).toContain(join(scene.home, 'peer-downloads', ID_A, 'out.bin'))
  expect(await readFile(join(scene.home, 'peer-downloads', ID_A, 'out.bin'), 'utf8')).toBe('artifact bytes')
})

it('maps fetch failures onto the closed peer reason', async () => {
  const scene = await setup([{}])
  scene.target.downloadError = { reason: 'ATTACHMENT_TOO_LARGE' }
  const result = await scene.execute({ target: 'Build workstation', prompt: 'fetch', fetchFiles: ['huge.bin'] })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('peer fetch failed (ATTACHMENT_TOO_LARGE)')
})

it('delivers attachments on a follow-up turn into an existing session', async () => {
  const scene = await setup([{}])
  const local = join(scene.home, 'second.txt')
  await writeFile(local, 'more payload')
  scene.target.manifestBytes = Buffer.byteLength('more payload')
  const result = await scene.execute({ target: 'Build workstation', prompt: 'next', session: 'peer-0', attachFiles: [local] })
  expect(result.isError).not.toBe(true)
  const followup = scene.target.requests.find(call => call.url.endsWith('/api/peer/followup'))!
  expect(Array.isArray(followup.request.uploads)).toBe(true)
})

it('skips the fetch loop for an explicitly empty fetch list', async () => {
  const scene = await setup([{}])
  const result = await scene.execute({ target: 'Build workstation', prompt: 'x', fetchFiles: [] })
  expect(result.isError).not.toBe(true)
  expect(result.text).not.toContain('Fetched workspace files')
  expect(scene.target.requests.some(call => call.url.endsWith('/api/peer/download'))).toBe(false)
})

it('refuses more than four attach files before any wire call', async () => {
  const scene = await setup([{}])
  const files = ['a', 'b', 'c', 'd', 'e'].map(name => join(scene.home, `${name}.txt`))
  await Promise.all(files.map(path => writeFile(path, 'payload')))
  const result = await scene.execute({ target: 'Build workstation', prompt: 'read', attachFiles: files })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('attach at most 4 files')
  expect(scene.target.requests.filter(call => call.url.endsWith('/api/peer/upload'))).toHaveLength(0)
})

it('reports unreadable attach files as tool errors before any wire call', async () => {
  const scene = await setup([{}])
  const result = await scene.execute({ target: 'Build workstation', prompt: 'read', attachFiles: [join(scene.home, 'missing.bin')] })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('cannot be read')
  expect(scene.target.requests.filter(call => call.url.endsWith('/api/peer/upload'))).toHaveLength(0)
})

/** Identity of the remote-hosts record the remote-host pairing tests configure. */
const HOST = '84fbdabb-7814-4d13-a19a-5afeb7b1eb50'

/** One remote host as the pairing service lists it. */
const hostView = { id: HOST, name: 'Build box', platform: 'linux', architecture: 'x64', state: 'connected' as const }

/** A scripted pairing service that records the selectors it resolves and answers them as one remote host. */
function pairingService(options: { views?: unknown[]; fail?: Error } = {}) {
  const resolved: string[] = []
  return {
    resolved,
    service: {
      async list() { return options.views ?? [hostView] },
      async resolve(selector: string) {
        resolved.push(selector)
        if (options.fail !== undefined) throw options.fail
        return {
          targetInstanceId: ID_A, displayName: 'Build box',
          transport: { kind: 'remote-host', host: HOST }, grantName: `peer-${ID_A}`, grantId: 'grant-1',
          status: 'active', addedAt: '2026-01-01T00:00:00.000Z',
        }
      },
    } as unknown as RemotePeersProvider,
  }
}

/** Boot the tool beside a reachable coordinator origin and the given pairing service. */
async function remoteRig(records: readonly RecordPatch[], service?: unknown) {
  const rig = await setup(records)
  rig.ctx.provide('remoteHosts', { origin: async () => rig.target.origin })
  if (service !== undefined) rig.ctx.provide('remotePeers', service)
  return rig
}

it('addresses a configured remote host by name before any pairing exists', async () => {
  const pairing = pairingService()
  const rig = await remoteRig([], pairing.service)
  rig.target.delegateRuns = [settled('built on the remote host')]
  const result = await rig.execute({ target: 'Build box', prompt: 'run the build' })
  expect(result.isError).toBeFalsy()
  expect(result.text).toContain('Delegated session peer-01234567-89ab-cdef-0123-456789abcdef on Build box replied:')
  expect(result.text).toContain('built on the remote host')
  expect(pairing.resolved).toEqual(['Build box'])
})

it('routes a recorded remote-host pairing through the pairing service before the call', async () => {
  const pairing = pairingService()
  const rig = await remoteRig([{ displayName: 'Build box', endpoint: undefined, transport: { kind: 'remote-host', host: HOST } }], pairing.service)
  rig.target.delegateRuns = [settled('again')]
  const result = await rig.execute({ target: 'Build box', prompt: 'once more' })
  expect(result.isError).toBeFalsy()
  expect(pairing.resolved).toEqual(['Build box'])
})

it('returns a recorded pairing on its own transport without consulting the pairing service', async () => {
  const rig = await remoteRig([{}], {
    list: async () => { throw new Error('the service must not be consulted') },
    resolve: async () => { throw new Error('the service must not be consulted') },
  })
  rig.target.delegateRuns = [settled('direct')]
  const result = await rig.execute({ target: 'Build workstation', prompt: 'p' })
  expect(result.isError).toBeFalsy()
  expect(result.text).toContain('direct')
})

it('names both catalogs when neither a pairing nor a remote host matches the selector', async () => {
  const served = await remoteRig([{}], pairingService({ views: [hostView, { ...hostView, id: '99999999-1111-4222-8333-444455556666', name: 'Lab box' }] }).service)
  const miss = await served.execute({ target: 'nope', prompt: 'p' })
  expect(miss.isError).toBe(true)
  expect(miss.text).toContain(`peer: no paired instance or remote host matches "nope" — paired instances: Build workstation (${ID_A}); remote hosts: Build box, Lab box`)
  const empty = await remoteRig([], pairingService({ views: [] }).service)
  const none = await empty.execute({ target: 'nope', prompt: 'p' })
  expect(none.text).toContain('no paired instances are recorded; no remote hosts are configured')
  const bare = await remoteRig([])
  const unserved = await bare.execute({ target: 'nope', prompt: 'p' })
  expect(unserved.text).toContain('remote hosts are not served in this composition')
})

it('surfaces the pairing service failure for a named remote host and a recorded host that left the registry', async () => {
  const failing = await remoteRig([], pairingService({ fail: new Error('remote host "Build box": remote-hosts: ARTIFACT_NOT_FOUND') }).service)
  const result = await failing.execute({ target: 'Build box', prompt: 'p' })
  expect(result.isError).toBe(true)
  expect(result.text).toContain('remote host "Build box": remote-hosts: ARTIFACT_NOT_FOUND')
  const gone = await remoteRig([{ displayName: 'Build box', endpoint: undefined, transport: { kind: 'remote-host', host: HOST } }], pairingService({ views: [] }).service)
  const stale = await gone.execute({ target: 'Build box', prompt: 'p' })
  expect(stale.isError).toBe(true)
  expect(stale.text).toContain(`paired instances: Build box (${ID_A}); no remote hosts are configured`)
})

it('keeps addressing the recorded host of a remote-host pairing when its own name is no longer configured', async () => {
  const pairing = pairingService({ views: [{ ...hostView, name: 'Renamed box' }] })
  const rig = await remoteRig([{ displayName: 'Build box', endpoint: undefined, transport: { kind: 'remote-host', host: HOST } }], pairing.service)
  rig.target.delegateRuns = [settled('renamed')]
  const result = await rig.execute({ target: 'Build box', prompt: 'p' })
  expect(result.isError).toBeFalsy()
  expect(pairing.resolved).toEqual([HOST])
})
