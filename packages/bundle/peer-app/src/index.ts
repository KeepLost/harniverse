/** One-shot peer pairing runner. */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  issueEnrollmentInvitation,
  listAuthenticationGrants,
  revokeAuthenticationGrant,
} from '@deepseek-ai/dsh-authentication-local'
import { authenticationGrantId } from '@deepseek-ai/dsh-authentication'
import type {} from '@deepseek-ai/dsh-cmdline'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { NetworkAuthority } from '@deepseek-ai/dsh-network-authority'
import {
  PEER_CAPABILITY,
  PEER_ENROLLMENT_KIND,
  PeerError,
  decodePeerInvite,
  ensureInstanceIdentity,
  encodePeerInvite,
  peerCallTimeoutMs,
  peerGrantName,
  peerInstanceId,
  peerSettleBudget,
  validateOrigin,
} from '@deepseek-ai/dsh-peer-protocol'
import type { PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
import {
  downloadPeerFile,
  ensurePeerIdentityKey,
  pairWithPeer,
  readPeerTargets,
  runPeerDelegate,
  runPeerCancel,
  runPeerFollowup,
  runPeerResult,
  runPeerSessions,
  runPeerSurface,
  withPeerOrigin,
  withPeerTransport,
  writePeerTargets,
} from '@deepseek-ai/dsh-peer-client'
import { peerOutboxDomainSpec } from '@deepseek-ai/dsh-peer-outbox/spec'
// Declaration merge only: makes ctx.storageDomain visible for the outbox read.
import type {} from '@deepseek-ai/dsh-storage-domain'
import { findPeer, readPeerStore, revokeStoredPeer, writePeerStore } from '@deepseek-ai/dsh-peer-host/store'
import { internals } from './internals.ts'
import type { PeerOperation, PeerStartupValues } from './startup.ts'

/** The root's `peer.close` operation, as the composed authority's `command` submits it. */
type PeerCloseOperation = Extract<Parameters<NetworkAuthority['command']>[0], { readonly type: 'peer.close' }>

/** Stable Cordis plugin name. */
export const name = 'peer-runner'

/** Parsed app invocation plus the ledger store required before pairing starts. */
export const inject = ['peerStartup', 'remoteHostSsh', 'storageDomain']

/** Peer pairing runner configuration. */
export interface Config extends PeerStartupValues {
  /** Harness home holding the pairing records, the identity, and the Grant registry; defaults to `$DSH_HOME`, then `~/.dsh`. */
  dshHome?: string
}

/** Loader validation for the runner row. */
export const Config: z<Config> = z.object({
  operation: z.union([
    z.const('invite'), z.const('add'), z.const('list'),
    z.const('remove'), z.const('revoke'), z.const('targets'), z.const('forget'),
    z.const('cancel'), z.const('run'), z.const('send'), z.const('sessions'),
    z.const('result'), z.const('surface'), z.const('fetch'), z.const('outbox'),
  ]).required(),
  uri: z.string(),
  endpoint: z.string(),
  displayName: z.string(),
  ttl: z.string(),
  fingerprint: z.string(),
  sshHost: z.string(),
  instanceId: z.string(),
  timeoutMs: z.natural(),
  prompt: z.string(),
  sessionId: z.string(),
  cwd: z.string(),
  profile: z.string(),
  messageId: z.string(),
  surface: z.object({ delegate: z.boolean(), message: z.boolean(), list: z.boolean(), artifacts: z.boolean() }),
  async: z.boolean(),
  attach: z.array(z.string()),
  path: z.string(),
  out: z.string(),
  dshHome: z.string(),
})

/**
 * Parse one invitation lifetime expression.
 * @param value - `<n>s`, `<n>m`, `<n>h`, `<n>d`, or bare milliseconds.
 * @returns the lifetime in milliseconds.
 */
function parseDurationMs(value: string): number {
  const match = /^(\d+)(s|m|h|d)?$/.exec(value)
  if (match === null) {
    throw new Error('peer-runner: --ttl accepts <n>s, <n>m, <n>h, <n>d, or milliseconds')
  }
  const scale = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] ?? 'ms'] ?? 1
  return Number(match[1]) * scale
}

/** Read the invocation's attach files, when any, as local artifacts.
 * @param config - the parsed runner configuration.
 * @returns complete local artifacts, or `undefined` when the call carries none.
 */
async function readAttachFiles(config: Config): Promise<{ name: string; data: Uint8Array }[] | undefined> {
  if (config.attach === undefined || config.attach.length === 0) return undefined
  const files: { name: string; data: Uint8Array }[] = []
  for (const path of config.attach.slice(0, 4)) {
    let data: Uint8Array
    try {
      data = new Uint8Array(await readFile(path))
    } catch {
      throw new Error(`peer-runner: attach file ${JSON.stringify(path)} cannot be read`)
    }
    files.push({ name: basename(path), data })
  }
  return files
}

function required(value: string | undefined, operation: PeerOperation, field: string): string {
  if (value === undefined) throw new Error(`peer-runner: ${operation} requires ${field}`)
  return value
}

/** Execute one operation and request bounded process exit. */
async function run(config: Config, ctx: Context, exit: (code: number) => void): Promise<void> {
  const home = resolveDshHome(config.dshHome)
  switch (config.operation) {
    case 'invite': {
      const origin = validateOrigin({ origin: required(config.endpoint, config.operation, '--endpoint') })
      const identity = await ensureInstanceIdentity(home)
      const ttlMs = parseDurationMs(config.ttl ?? '10m')
      const tlsFingerprint = config.fingerprint === undefined ? undefined : fingerprintValue(config.fingerprint)
      const invitation = await issueEnrollmentInvitation({
        capabilities: [PEER_CAPABILITY],
        kind: PEER_ENROLLMENT_KIND,
        ttlMs,
      }, { dshHome: home })
      const uri = encodePeerInvite({
        version: 1,
        instanceId: identity.instanceId,
        displayName: identity.displayName,
        endpoint: { origin },
        ...(tlsFingerprint !== undefined && { tlsFingerprint }),
        token: invitation.token,
      })
      internals.stdout.write(`${uri}\n`)
      internals.stdout.write(`expires\t${invitation.expiresAt}\n`)
      break
    }
    case 'add': {
      const invite = decodePeerInvite(required(config.uri, config.operation, 'an invitation URI'))
      /* v8 ignore next -- commander owns the 30000 default; direct API callers always pass a timeout */
      const timeoutMs = config.timeoutMs ?? 30_000
      if (config.sshHost === undefined) {
        const result = await pairWithPeer({ invite, home, origin: invite.endpoint.origin, timeoutMs })
        internals.stdout.write(`paired\t${result.hello.displayName}\t${result.hello.instanceId}\t${result.grantId}\n`)
      } else {
        const route = { kind: 'ssh', host: config.sshHost } as const
        const result = await withPeerOrigin(ctx, home, route, invite.endpoint.origin,
          origin => pairWithPeer({ invite, home, origin, timeoutMs, transport: route }))
        internals.stdout.write(`paired\t${result.hello.displayName}\t${result.hello.instanceId}\t${result.grantId}\n`)
      }
      break
    }
    case 'list': {
      for (const peer of await readPeerStore(home)) {
        internals.stdout.write(`${peer.instanceId}\t${peer.displayName}\t${peer.platform}/${peer.arch}\t${peer.status}\t${peer.lastSeenAt}\n`)
      }
      break
    }
    case 'remove': {
      const id = peerInstanceId(required(config.instanceId, config.operation, 'an instance id'))
      const peers = await readPeerStore(home)
      const existing = findPeer(peers, id)
      if (existing === undefined) throw new PeerError('RECORD_NOT_FOUND')
      await writePeerStore(home, peers.filter(peer => peer.instanceId !== id))
      const grants = await listAuthenticationGrants({ dshHome: home })
      const grant = grants.find(entry => entry.name === peerGrantName(id))
      if (grant !== undefined) await revokeAuthenticationGrant(authenticationGrantId(grant.id), { dshHome: home })
      internals.stdout.write(`removed\t${id}\n`)
      break
    }
    case 'revoke': {
      const id = peerInstanceId(required(config.instanceId, config.operation, 'an instance id'))
      const closed = await revokeStoredPeer(home, id, new Date())
      await reportClosedLink(ctx, closed.link.linkId)
      internals.stdout.write(`revoked\t${id}\t${closed.link.linkId}\n`)
      break
    }
    case 'targets': {
      for (const target of await readPeerTargets(home)) {
        const endpoint = target.endpoint === undefined ? `remote host ${carriedBy(target.transport)}` : target.endpoint.origin
        internals.stdout.write(`${target.targetInstanceId}\t${target.displayName}\t${endpoint}\t${target.transport.kind}\t${target.status}\n`)
      }
      break
    }
    case 'forget': {
      const id = peerInstanceId(required(config.instanceId, config.operation, 'an instance id'))
      const targets = await readPeerTargets(home)
      const existing = targets.find(target => target.targetInstanceId === id)
      if (existing === undefined) throw new PeerError('RECORD_NOT_FOUND')
      await writePeerTargets(home, targets.filter(target => target.targetInstanceId !== id))
      internals.stdout.write(`forgot\t${id}\n`)
      break
    }
    case 'run': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const budget = config.async === true ? 1 : peerSettleBudget(config.timeoutMs)
      const files = await readAttachFiles(config)
      const result = await withPeerTransport(ctx, home, target, origin => runPeerDelegate(
        { target, home, origin, timeoutMs: peerCallTimeoutMs(budget) },
        { instanceId: identity.instanceId, key },
        required(config.prompt, config.operation, 'a prompt'),
        { ...(config.cwd !== undefined && { cwd: config.cwd }), ...(config.profile !== undefined && { profile: config.profile }),
          timeoutMs: budget, ...files === undefined ? {} : { files } },
      ))
      writeRunResult(result)
      writeReceiptHint(config, result)
      break
    }
    case 'send': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const sessionId = required(config.sessionId, config.operation, 'a session id')
      const budget = config.async === true ? 1 : peerSettleBudget(config.timeoutMs)
      const files = await readAttachFiles(config)
      const result = await withPeerTransport(ctx, home, target, origin => runPeerFollowup(
        { target, home, origin, timeoutMs: peerCallTimeoutMs(budget) },
        { instanceId: identity.instanceId, key },
        sessionId,
        required(config.prompt, config.operation, 'a prompt'),
        budget,
        files,
      ))
      writeRunResult(result)
      writeReceiptHint(config, result)
      break
    }
    case 'cancel': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const result = await withPeerTransport(ctx, home, target, origin => runPeerCancel(
        { target, home, origin },
        { instanceId: identity.instanceId, key },
        required(config.sessionId, config.operation, 'a session id'),
      ))
      writeRunResult(result)
      break
    }
    case 'result': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const result = await withPeerTransport(ctx, home, target, origin => runPeerResult(
        { target, home, origin },
        { instanceId: identity.instanceId, key },
        required(config.sessionId, config.operation, 'a session id'),
        required(config.messageId, config.operation, 'a message id'),
      ))
      writeRunResult(result)
      break
    }
    case 'surface': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      /* v8 ignore next 3 -- the CLI flags and the zod schema both guarantee the surface; the guard names loader-direct misconfiguration */
      if (config.surface === undefined) {
        throw new Error(`peer surface: ${config.operation} needs a complete surface`)
      }
      const desired = config.surface
      const outcome = await withPeerTransport(ctx, home, target, origin => runPeerSurface(
        { target, home, origin },
        { instanceId: identity.instanceId, key },
        desired,
      ))
      const grants = `${outcome.surface.delegate ? 'delegate' : 'no-delegate'}, ${outcome.surface.message ? 'message' : 'no-message'}, ${outcome.surface.list ? 'list' : 'no-list'}, ${outcome.surface.artifacts ? 'artifacts' : 'no-artifacts'}`
      internals.stdout.write(outcome.pending
        ? `pending owner approval (current: ${grants})\n`
        : `committed (${grants})\n`)
      break
    }
    case 'fetch': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const path = required(config.path, config.operation, 'a workspace path')
      const file = await withPeerTransport(ctx, home, target, origin => downloadPeerFile(
        { target, home, origin },
        { instanceId: identity.instanceId, key },
        path,
      ))
      const directory = config.out ?? join(home, 'peer-downloads', target.targetInstanceId)
      const local = join(directory, file.name)
      await mkdir(dirname(local), { recursive: true })
      await writeFile(local, file.data)
      internals.stdout.write(`fetched ${file.name} (${String(file.bytes)} bytes) to ${local}\n`)
      break
    }
    case 'outbox': {
      const domain = await ctx.storageDomain.open(peerOutboxDomainSpec)
      try {
        const entries = [...domain.table('entries').entries()].map(([, entry]) => entry)
          .sort((a, b) => a.submittedAt - b.submittedAt)
        for (const entry of entries) {
          internals.stdout.write(`${entry.id}\t${entry.state}\t${entry.targetDisplayName}\t${entry.peerSessionId}\t${entry.label}\n`)
        }
      } finally {
        await domain.close()
      }
      break
    }
    case 'sessions': {
      const target = await resolveTarget(config)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const sessions = await withPeerTransport(ctx, home, target, origin => runPeerSessions(
        { target, home, origin },
        { instanceId: identity.instanceId, key },
      ))
      for (const entry of sessions) {
        internals.stdout.write(`${entry.sessionId}\t${entry.state}\t${entry.lastActivityAt}\t${entry.label}\n`)
      }
      break
    }
  }
  exit(0)
}

/** Name the remote-hosts record whose coordinator session carries an endpoint-less target.
 * @param transport - transport of a target that records no origin.
 * @returns the record identity; the store parser guarantees a remote-host transport for such a target.
 */
function carriedBy(transport: PeerTarget['transport']): string {
  /* v8 ignore next -- the store parser guarantees the transport kind */
  if (transport.kind !== 'remote-host') throw new Error('peer-runner: a target without an endpoint names a remote host')
  return transport.host
}

/** Report one closed link to the root of a governed home, best effort: the close is already durable in this home.
 * @param ctx - runner context, where the composed `networkAuthority` is an optional service.
 * @param linkId - relation id of the closed link.
 */
async function reportClosedLink(ctx: Context, linkId: string): Promise<void> {
  const authority = ctx.get('networkAuthority')
  if (authority?.governed !== true) return
  try {
    await authority.command({
      type: 'peer.close', linkId: linkId as PeerCloseOperation['linkId'], reason: 'revoked by the accepting endpoint',
    })
  } catch {
    // Swallows the root's refusal or unreachability only: the close is already durable in this home.
  }
}

/** Resolve the paired target record one delegation operation addresses.
 * @param config - runner configuration naming the target instance.
 * @returns the stored active target record.
 */
async function resolveTarget(config: Config): Promise<PeerTarget> {
  const id = peerInstanceId(required(config.instanceId, config.operation, 'an instance id'))
  const target = (await readPeerTargets(resolveDshHome(config.dshHome)))
    .find(entry => entry.targetInstanceId === id && entry.status === 'active')
  if (target === undefined) throw new PeerError('RECORD_NOT_FOUND', 'no active pairing target')
  return target
}

/** Print one delegation run result as tab-separated fields plus the settled reply body.
 * @param result - run result from the target.
 */
function writeRunResult(result: Awaited<ReturnType<typeof runPeerDelegate>>): void {
  internals.stdout.write(`session\t${result.sessionId}\t${result.state}${result.endReason !== undefined ? `\t${result.endReason}` : ''}\n`)
  if (result.reply !== undefined) internals.stdout.write(`${result.reply}\n`)
}

/** Print one async submission receipt naming the settlement-read command.
 * @param config - runner configuration carrying the async flag.
 * @param result - the accepted turn's run result.
 */
function writeReceiptHint(config: Config, result: Awaited<ReturnType<typeof runPeerDelegate>>): void {
  if (config.async !== true) return
  internals.stdout.write(`receipt\t${result.sessionId}\t${result.messageId}\tread with: dsh peer result <instance-id> ${result.sessionId} ${result.messageId}\n`)
}

/**
 * Map one raw CLI fingerprint value onto the payload shape after validation.
 * @param value - base64 SHA-256 certificate fingerprint.
 * @returns the validated fingerprint.
 */
function fingerprintValue(value: string): string {
  if (!/^[A-Za-z0-9+/]{43}$/.test(value)) throw new Error('peer-runner: --fingerprint must be base64 SHA-256 (43 characters)')
  return value
}

/**
 * Register the runner and execute the selected operation.
 * @param ctx - plugin context carrying the launcher's exit request.
 * @param config - runner configuration from the startup service.
 */
export function apply(ctx: Context, config: Config): void {
  const exit = ctx.get('appExit')
  if (exit === undefined) throw new Error('peer-runner: the launcher must provide ctx.appExit before the tree mounts')
  void run(config, ctx, exit).catch((error: unknown) => {
    // Every run failure is an Error; the String fallback names non-Error throws.
    /* v8 ignore next */
    const message = error instanceof Error ? error.message : String(error)
    internals.stderr.write(`${message}\n`)
    exit(1)
  })
}
