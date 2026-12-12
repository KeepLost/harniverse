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
import { ensureInstanceIdentity, PeerError } from '@deepseek-ai/dsh-peer-protocol'
import {
  downloadPeerFile,
  ensurePeerIdentityKey,
  peerFailureMessage,
  readPeerTargets,
  runPeerDelegate,
  runPeerFollowup,
  selectPeerTarget,
  withPeerTransport,
} from '@deepseek-ai/dsh-peer-client'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
// Declaration merge only: makes ctx.systemPrompt visible for the section registration.
import type {} from '@deepseek-ai/dsh-system-prompt'
// Declaration merge only: types the optional peerOutbox service consumed after a running turn.
import type {} from '@deepseek-ai/dsh-peer-outbox'

/** Hard prompt bound shared with the accepting host's payload validation. */
const PROMPT_MAX_LENGTH = 32_768
/** Hard settlement-budget ceiling the accepting host enforces. */
const SETTLE_MAX_MS = 900_000
/** Per-call transport timeout ceiling keeping long budgets usable. */
const CALL_MAX_MS = 120_000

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
  defaultTimeoutMs: z.natural().min(1_000).default(120_000),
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
const DESCRIPTION = `Run a prompt on a paired Harniverse instance — another machine this deployment is paired with — and return its settled reply. Use this when the user asks to delegate work to a paired instance by name, or to continue a delegated conversation started earlier.

Pass \`target\` as the instance's display name or its instance id; an exact instance id always wins. The first call starts a fresh delegated session and returns its \`sessionId\`; continue that conversation by passing \`session\` with the next prompt. Each turn waits up to \`timeoutMs\` (default 120000, max 900000) for settlement — a turn still running past the budget reports \`running\` with the \`sessionId\`, and the result says whether its settled reply will arrive later as a queued message in this session or whether to re-check by continuing that session with a short status prompt.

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
    text: `Use the ${toolName} tool ONLY when the user explicitly asks to delegate work to a paired instance. Do not use it for local work, and do not pick a target the user did not name.`,
  })
  ctx.tools.register(defineTool({
    name: toolName,
    description: DESCRIPTION,
    parameters: {
      target: {
        type: 'string',
        required: true,
        description: 'The paired instance to address: its display name or exact instance id.',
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
        description: 'Settlement budget for this turn in milliseconds (default 120000, max 900000).',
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
      const target = selectPeerTarget(await readPeerTargets(home), args.target)
      const identity = await ensureInstanceIdentity(home)
      const key = await ensurePeerIdentityKey(home)
      const budget = Math.min(Math.max(args.timeoutMs ?? defaultTimeoutMs, 1_000), SETTLE_MAX_MS)
      const callTimeout = Math.min(Math.max(budget, 1_000), CALL_MAX_MS)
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
