/**
 * The model-facing `peer` tool: run one prompt on a paired Harniverse instance and
 * return the settled reply, or continue an existing delegated session. It owns the
 * model-facing schema and result rendering; target resolution, request proofs, and
 * transport dialing live in `@deepseek-ai/dsh-peer-client`, so the pairing channel
 * hardens without touching what the model sees. A turn still running past the budget
 * returns continuation guidance naming the session id; when the initiator outbox
 * service is composed, the turn is also tracked there and its settled reply arrives
 * later as a queued message in the calling session.
 * @module @deepseek-ai/dsh-tool-peer
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import {
  ensureInstanceIdentity,
  peerCallTimeoutMs,
  peerSettleBudget,
  PEER_SETTLE_DEFAULT_MS,
  PEER_SETTLE_MAX_MS,
  PeerError,
} from '@deepseek-ai/dsh-peer-protocol'
import {
  downloadPeerFile,
  ensurePeerIdentityKey,
  findPeerTargetBySelector,
  peerFailureMessage,
  readPeerTargets,
  runPeerDelegate,
  runPeerFollowup,
  withPeerTransport,
} from '@deepseek-ai/dsh-peer-client'
import type { RemotePeersProvider } from '@deepseek-ai/dsh-remote-peers'
// Declaration merge only: types the optional remote-peers service that pairs configured remote hosts on demand.
import type {} from '@deepseek-ai/dsh-remote-peers'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PeerTarget } from '@deepseek-ai/dsh-peer-protocol'
// Declaration merge only: makes ctx.systemPrompt visible for the section registration.
import type {} from '@deepseek-ai/dsh-system-prompt'
// Declaration merge only: types the optional peerOutbox service consumed after a running turn.
import type {} from '@deepseek-ai/dsh-peer-outbox'

/** Hard prompt bound shared with the accepting host's payload validation. */
const PROMPT_MAX_LENGTH = 32_768

/** Stable Cordis plugin name. */
export const name = 'tool-peer'

/** Tool registration plus the usage-policy prompt section. */
export const inject = ['tools', 'systemPrompt']

/** Peer tool configuration. */
export interface Config {
  /** The model-facing tool name to register (default `peer`). */
  toolName?: string
  /** Harness home of this instance holding the pairing target store. */
  dshHome?: string
  /** Default settlement budget per turn, in milliseconds (default 120000). */
  defaultTimeoutMs?: number
  /** Rendered-reply ceiling, in characters: a longer reply is truncated with a notice (default 50000). */
  maxResultChars?: number
}

/** Loader validation for the tool row. */
export const Config: z<Config> = z.object({
  toolName: z.string().default('peer'),
  dshHome: z.string(),
  defaultTimeoutMs: z.natural().min(1_000).max(PEER_SETTLE_MAX_MS).default(PEER_SETTLE_DEFAULT_MS),
  maxResultChars: z.natural().min(1).default(50_000),
})

type ResolvedConfig = Required<Pick<Config, 'toolName' | 'defaultTimeoutMs' | 'maxResultChars'>> & Pick<Config, 'dshHome'>

type PeerCallArgs = {
  target: string
  prompt: string
  session?: string
  timeoutMs?: number
  attachFiles?: string[]
  fetchFiles?: string[]
}

/** The structured outcome the loop records and the renderer narrates. */
interface PeerToolValue {
  sessionId: string
  state: 'settled' | 'running'
  /** Whether the initiator outbox watches this turn for queued delivery. */
  tracked: boolean
  reply?: string
  endReason?: string
  /** Local paths of workspace files fetched back from the peer, when any were requested. */
  fetched?: string[]
}

/** The model-facing contract, embedded in the tool description. */
const DESCRIPTION = `Run a prompt on another Harniverse instance — a paired instance, or an SSH remote host this deployment configured — and return its settled reply. Use this when the user asks to delegate work to a paired instance or a remote host by name, or to continue a delegated conversation started earlier.

Pass \`target\` as the instance's display name or its instance id, or the configured name of a remote host; an exact instance id always wins. A remote host that is not connected is connected first: its runtime is deployed and started when needed, which can take minutes on the first connection, and this instance pairs with it automatically.

The first call starts a fresh delegated session and returns its \`sessionId\`; continue that conversation by passing \`session\` with the next prompt. Each turn waits up to \`timeoutMs\` (default and maximum 120000) for settlement — a turn still running past the budget reports \`running\` with the \`sessionId\`, and the result says whether its settled reply will arrive later as a queued message in this session or whether to re-check by continuing that session with a short status prompt.

Pass \`attachFiles\` as absolute paths of readable files on this machine to deliver with the prompt (at most 4; a longer list fails the call); the peer's model reads them through its own attachment pipeline. Pass \`fetchFiles\` as paths inside the peer's delegated workspace to copy back after the turn; each lands under this home's \`peer-downloads/<target>\` and the reply names the local copy.

The reply mirrors what the delegated instance's model produced. Failures name the closed peer reason (for example SESSION_NOT_FOUND for unknown sessions, TRANSPORT_FAILED when the instance is unreachable).`

/** Render the settled or running narration, truncating oversized replies.
 * @param args - the validated call arguments.
 * @param value - the structured outcome.
 * @param maxChars - rendered-reply ceiling.
 * @returns the model-visible text.
 */
function renderValue(args: PeerCallArgs, value: PeerToolValue, maxChars: number): string {
  const fetched = value.fetched === undefined || value.fetched.length === 0
    ? ''
    : `\n\nFetched workspace files into:\n${value.fetched.map(path => `- ${path}`).join('\n')}`
  if (value.state === 'running') {
    return value.tracked
      ? `Delegated session ${value.sessionId} on ${args.target} is still running. Its settled reply will arrive as a queued message in this session; keep working and address it when it arrives. You can also continue that conversation by calling this tool with session ${JSON.stringify(value.sessionId)}.${fetched}`
      : `Delegated session ${value.sessionId} on ${args.target} is still running. Continue it later by calling this tool with session ${JSON.stringify(value.sessionId)} and a short status prompt.${fetched}`
  }
  const reply = value.reply ?? ''
  const clipped = reply.length > maxChars
    ? `${reply.slice(0, maxChars)}\n… [truncated: ${reply.length - maxChars} more characters]`
    : reply
  return `Delegated session ${value.sessionId} on ${args.target} replied:\n\n${clipped}${fetched}`
}

/**
 * Resolve the target one call addresses. A recorded pairing with its own
 * transport is returned as recorded. A recorded or named remote host goes
 * through the pairing service, which reconnects the host on demand, so the
 * model can address a configured host by name before any pairing exists.
 * @param ctx - caller context the optional pairing service resolves from.
 * @param home - initiator Harness home.
 * @param selector - caller-provided target selector.
 * @returns the active target record to address.
 * @throws an `Error` naming the miss plus both catalogs when neither holds a match, or the pairing service's own failure.
 */
async function resolveTarget(ctx: Context, home: string, selector: string): Promise<PeerTarget> {
  const stored = await readPeerTargets(home)
  const recorded = findPeerTargetBySelector(stored, selector)
  const hostId = recorded?.transport.kind === 'remote-host' ? recorded.transport.host : undefined
  // A pairing carried by its own transport needs neither the service nor a live host record.
  if (recorded !== undefined && hostId === undefined) return recorded
  const service: RemotePeersProvider | undefined = ctx.get('remotePeers')
  const views = service === undefined ? [] : await service.list()
  if (service !== undefined && views.some(view => view.id === selector || view.name === selector)) {
    return await service.resolve(selector)
  }
  if (service !== undefined && hostId !== undefined && views.some(view => view.id === hostId)) {
    return await service.resolve(hostId)
  }
  const paired = stored.filter(target => target.status === 'active')
  const catalog = paired.length === 0
    ? 'no paired instances are recorded'
    : `paired instances: ${paired.map(target => `${target.displayName} (${target.targetInstanceId})`).join(', ')}`
  if (paired.filter(target => target.displayName === selector).length > 1) {
    throw new Error(`peer: ${JSON.stringify(selector)} matches several instances; pass an exact instance id — ${catalog}`)
  }
  const hosts = views.map(view => view.name)
  const remote = service === undefined
    ? 'remote hosts are not served in this composition'
    : hosts.length === 0 ? 'no remote hosts are configured' : `remote hosts: ${hosts.join(', ')}`
  throw new Error(`peer: no paired instance or remote host matches ${JSON.stringify(selector)} — ${catalog}; ${remote}`)
}

/** The pending-state card: a generic card titled by the selected target. */
function presentPeerCall(args: PeerCallArgs): ToolCallView {
  return {
    card: 'generic',
    title: `peer: ${args.target}`,
    rawInput: args.prompt,
  }
}

/** The completed-state card: keep the pending title. */
function presentPeerResult(): ToolResultView {
  return { card: 'generic' }
}

export function apply(ctx: Context, config: Config): void {
  // schemastery (the exported Config schema) has already filled the defaulted
  // fields; the assertion records that resolution, not a hidden fallback.
  const { toolName, defaultTimeoutMs, maxResultChars } = config as ResolvedConfig
  const home = resolveDshHome(config.dshHome)
  // Usage policy ships with the tool (the master convention: tool guidance
  // lives in tool plugins as prompt sections, not in the deployment persona).
  ctx.systemPrompt.section({
    name: `tool:${toolName}`,
    order: 117,
    tools: [toolName],
    text: `Use the ${toolName} tool ONLY when the user explicitly asks to delegate work to a paired instance or a remote host. Do not use it for local work, and do not pick a target the user did not name.`,
  })
  ctx.tools.register(defineTool({
    name: toolName,
    sdk: { module: 'network' },
    description: DESCRIPTION,
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'The paired instance or remote host to address: its display name, configured host name, or exact instance id.',
      },
      prompt: {
        type: 'string',
        required: true,
        description: 'The prompt to run on the paired instance (at most 32768 characters).',
      },
      session: {
        type: 'string',
        description: 'Existing delegated session id to continue; omit to start a fresh session.',
      },
      timeoutMs: {
        type: 'integer',
        description: 'Settlement budget for this turn in milliseconds (default and maximum 120000).',
      },
      attachFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Absolute paths of readable files on this machine to deliver with the prompt (at most 4; a longer list fails the call).',
      },
      fetchFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Workspace-relative paths on the paired instance to copy back after the turn.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          state: { type: 'string', required: true },
          tracked: { type: 'boolean', required: true },
          reply: { type: 'string' },
          endReason: { type: 'string' },
          fetched: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (args: PeerCallArgs, value: PeerToolValue): ContentBlock[] => [{
        type: 'text',
        text: renderValue(args, value, maxResultChars),
      }],
    },
    async execute(args: PeerCallArgs, exec): Promise<PeerToolValue> {
      if (args.prompt.length > PROMPT_MAX_LENGTH) {
        throw new Error(`peer: prompt exceeds ${String(PROMPT_MAX_LENGTH)} characters`)
      }
      const target = await resolveTarget(ctx, home, args.target)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const budget = peerSettleBudget(Math.max(args.timeoutMs ?? defaultTimeoutMs, 1_000))
      const callTimeout = peerCallTimeoutMs(budget)
      const call = { instanceId: identity.instanceId, key }
      if (args.attachFiles !== undefined && args.attachFiles.length > 4) {
        throw new Error('peer: attach at most 4 files')
      }
      const attachments = args.attachFiles === undefined || args.attachFiles.length === 0
        ? undefined
        : await Promise.all(args.attachFiles.map(async (path) => {
          let data: Uint8Array
          try {
            data = new Uint8Array(await readFile(path))
          } catch {
            throw new Error(`peer: attach file ${JSON.stringify(path)} cannot be read`)
          }
          return { name: basename(path), data }
        }))
      const run = async (origin: string) => args.session === undefined
        ? runPeerDelegate(
          { target, home, origin, timeoutMs: callTimeout }, call, args.prompt,
          { timeoutMs: budget, ...attachments === undefined ? {} : { files: attachments } },
        )
        : runPeerFollowup(
          { target, home, origin, timeoutMs: callTimeout }, call, args.session, args.prompt, budget, attachments,
        )
      let result
      try {
        result = await withPeerTransport(ctx, home, target, run)
      } catch (error: unknown) {
        if (error instanceof PeerError) {
          // PeerError messages always read `peer: <REASON>` plus an optional detail in parentheses.
          throw new Error(peerFailureMessage(error))
        }
        throw error as Error
      }
      if (result.state === 'settled' && result.endReason !== undefined && result.endReason !== 'completed') {
        throw new Error(`peer: delegated turn ${result.sessionId} ended ${result.endReason}`)
      }
      let fetched: string[] | undefined
      const wanted = args.fetchFiles
      if (wanted !== undefined && wanted.length > 0) {
        const download = async (origin: string) => {
          const copies: string[] = []
          for (const path of wanted) {
            const file = await downloadPeerFile({ target, home, origin, timeoutMs: callTimeout }, call, path)
            const local = join(home, 'peer-downloads', target.targetInstanceId, file.name)
            await mkdir(dirname(local), { recursive: true })
            await writeFile(local, file.data)
            copies.push(local)
          }
          return copies
        }
        try {
          fetched = await withPeerTransport(ctx, home, target, download)
        } catch (error: unknown) {
          /* v8 ignore start -- every fetch failure maps through the same peer-reason wording as the delegate path */
          if (error instanceof PeerError) {
            throw new Error(peerFailureMessage(error).replace('peer call failed', 'peer fetch failed'))
          }
          throw error as Error
          /* v8 ignore stop */
        }
      }
      let tracked = false
      if (result.state === 'running' && exec.agent !== undefined) {
        // The initiator outbox, when this deployment composes one, watches the
        // accepted turn and delivers the settled reply as a queued message.
        const outbox = ctx.get('peerOutbox')
        if (outbox !== undefined) {
          await outbox.track({
            targetInstanceId: target.targetInstanceId,
            targetDisplayName: target.displayName,
            peerSessionId: result.sessionId,
            messageId: result.messageId,
            ownerSessionId: exec.agent.session.id,
            // v8 ignore next 1 -- split always yields one element; the fallback names the impossible
            label: args.prompt.split('\n', 1)[0] ?? args.prompt,
          })
          tracked = true
        }
      }
      return {
        sessionId: result.sessionId,
        state: result.state,
        tracked,
        ...result.reply !== undefined ? { reply: result.reply } : {},
        ...result.endReason !== undefined ? { endReason: result.endReason } : {},
        ...fetched === undefined ? {} : { fetched },
      }
    },
    presentCall: args => presentPeerCall(args),
    presentResult: () => presentPeerResult(),
  }))
}
