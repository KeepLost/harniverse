/**
 * The model-facing `remote_host` tool of the remote-peer pairing service: list
 * the configured SSH remote hosts, connect one and pair this instance with its
 * runtime, disconnect one, and, where the deployment allows it, adopt an
 * OpenSSH client alias as a new host. The service owns connecting, pairing,
 * and adoption; this module owns the model-facing schema and result rendering.
 * Agent presets mount it as the `tool-remote-host` plugin; a composition without
 * presets asks the service itself to register it through `registerTool`.
 * @module @deepseek-ai/dsh-remote-peers/tool
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { RemotePeersError, RemotePeersErrorReason } from './errors.ts'
import type { RemotePeerView, RemotePeersProvider } from './types.ts'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
// Declaration merge only: types the pairing service the row injects.
import type {} from './index.ts'

/** Stable Cordis plugin name. */
export const name = 'tool-remote-host'

/** Tool registration plus the usage-policy prompt section; the pairing service is required. */
export const inject = ['tools', 'systemPrompt', 'remotePeers']

/** Remote-host tool configuration. */
export interface Config {
  /** The model-facing tool name to register (default `remote_host`). */
  toolName?: string
}

/** Loader validation for the tool row. */
export const Config: z<Config> = z.object({
  toolName: z.string().default('remote_host'),
})

/** The closed set of actions the tool performs. */
const ACTIONS = ['list', 'connect', 'disconnect', 'add'] as const

type Action = (typeof ACTIONS)[number]

type RemoteHostArgs = {
  action: Action
  host?: string
  alias?: string
  name?: string
}

/** One remote host as the canonical result carries it; the state alone reports deployment progress. */
type RemoteHostRow = Omit<RemotePeerView, 'progress'>

/** The structured outcome the loop records and the renderer narrates. */
interface RemoteHostValue {
  action: Action
  /** The hosts the action concerns: every configured one for `list`, otherwise exactly one. */
  hosts: RemoteHostRow[]
}

/** What the model should do about each closed failure of the pairing service. */
const RECOVERY: Record<RemotePeersErrorReason, string> = {
  COORDINATOR_UNAVAILABLE: 'this composition serves no remote hosts; tell the user the web app is needed to reach one:',
  HOST_NOT_FOUND: 'no configured remote host matches',
  AMBIGUOUS_HOST: 'names several remote hosts; pass the exact host id the list action reports for',
  ADOPTION_DISABLED: 'adopting an OpenSSH alias is disabled in this deployment; ask the user to add the host in the Remote hosts view:',
  ALIAS_NOT_FOUND: 'is not an alias of this machine\'s OpenSSH client configuration',
  ALIAS_NEEDS_IDENTITY_FILE: 'resolves to no identity file; ask the user to add the host in the Remote hosts view:',
}

/** The model-facing contract, embedded in the tool description. */
const DESCRIPTION = `Manage the SSH remote hosts this deployment configured, each running its own Harniverse runtime on another machine.

Pass \`action\` as one of:
- \`list\`: every configured remote host with its connection state and whether this instance is paired with its runtime. Start here when the user names a machine and you need its configured name.
- \`connect\`: bring one host's runtime up and pair this instance with it, so the \`peer\` tool can run prompts there under the host's name. The first connection to a machine deploys the runtime, which can take minutes. Connecting copies this instance's model settings and credentials to the remote runtime.
- \`disconnect\`: close this instance's session with one host. Its runtime exits once it is idle, and an idle delegated conversation can resume after a later connect.
- \`add\`: adopt one alias of this machine's OpenSSH client configuration as a new host, pinning the host key that connection presents. Available only where the deployment enabled it.

Pass \`host\` as the remote host's configured name or its exact id for \`connect\` and \`disconnect\`. The \`peer\` tool connects a configured host by itself when you name it as the target, so \`connect\` is needed only to see deployment progress or failures first. Failures name the coordinator's reason, for example ARTIFACT_NOT_FOUND when no remote-server artifact is installed for the machine's platform.`

/** Project one pairing-service view onto the canonical row.
 * @param view - pairing service view of one remote host.
 * @returns the canonical row.
 */
function row(view: RemotePeerView): RemoteHostRow {
  return {
    id: view.id,
    name: view.name,
    platform: view.platform,
    architecture: view.architecture,
    state: view.state,
    ...(view.error === undefined ? {} : { error: view.error }),
    ...(view.instanceId === undefined ? {} : { instanceId: view.instanceId }),
  }
}

/** Name the action's subject for the pending card.
 * @param args - the validated call arguments.
 * @returns the subject text, or an empty string for the list action.
 */
function subjectOf(args: RemoteHostArgs): string {
  return args.host ?? args.alias ?? ''
}

/** Render one sentence about one host under one action.
 * @param action - the performed action.
 * @param host - canonical row the action concerns.
 * @param alias - OpenSSH client alias an added host was adopted from.
 * @returns the model-visible sentence; the list action renders one indented row.
 */
function renderHost(action: Action, host: RemoteHostRow, alias: string): string {
  switch (action) {
    case 'list': {
      const diagnosis = host.error === undefined ? '' : `: ${host.error}`
      const pairing = host.instanceId === undefined ? 'not paired' : `paired with ${host.instanceId}`
      return `- ${host.name} (${host.platform}/${host.architecture}) — ${host.state}${diagnosis}; ${pairing}`
    }
    case 'connect':
      return `Connected ${host.name} (${host.platform}/${host.architecture}). This instance is paired with its runtime; the peer tool addresses it as ${JSON.stringify(host.name)}.`
    case 'disconnect':
      return `Disconnected ${host.name}. Its runtime exits once it is idle.`
    case 'add':
      return `Added ${host.name} from the OpenSSH alias ${alias} (${host.platform}/${host.architecture}), pinning the host key that connection presented. The host is offline until it is connected.`
  }
}

/** Render the action's narration from the canonical value and the call that produced it.
 * @param args - the validated call arguments.
 * @param value - the structured outcome.
 * @returns the model-visible text.
 */
function renderValue(args: RemoteHostArgs, value: RemoteHostValue): string {
  const lines = value.hosts.map(host => renderHost(value.action, host, String(args.alias)))
  if (value.action !== 'list') return lines.join('\n')
  return lines.length === 0 ? 'No remote hosts are configured.' : `Remote hosts:\n${lines.join('\n')}`
}

/**
 * Whether one failure is a closed failure of the pairing service.
 * The check is structural: the service and this tool load from separate module
 * instances, so a class identity would never match.
 * @param error - the failure the service raised.
 * @returns whether the failure carries one of the closed reasons.
 */
function isServiceFailure(error: unknown): error is RemotePeersError {
  if (typeof error !== 'object' || error === null) return false
  const { reason, subject } = error as { reason?: unknown; subject?: unknown }
  return typeof reason === 'string' && Object.hasOwn(RECOVERY, reason) && typeof subject === 'string'
}

/** Surface one closed failure of the pairing service with its recovery.
 * @param error - the failure the service raised.
 * @returns the error the model sees, or the original when it is not the service's own.
 */
function recover(error: unknown): unknown {
  if (!isServiceFailure(error)) return error
  const unsubjected = error.reason === 'ADOPTION_DISABLED' || error.reason === 'COORDINATOR_UNAVAILABLE'
  const tail = unsubjected ? '' : ` ${JSON.stringify(error.subject)}`
  return new Error(`remote_host: ${RECOVERY[error.reason]}${tail}`)
}

/** The pending-state card: a generic card titled by the action and its subject. */
function presentCall(args: RemoteHostArgs): ToolCallView {
  return {
    card: 'generic',
    title: `remote host: ${[args.action, subjectOf(args)].filter(part => part !== '').join(' ')}`,
  }
}

/** The completed-state card: keep the pending title. */
function presentResult(): ToolResultView {
  return { card: 'generic' }
}

/**
 * Register the `remote_host` tool and its usage-policy prompt section.
 * @param ctx - context carrying the tool registry and the system prompt.
 * @param service - the pairing service the tool calls.
 * @param toolName - the model-facing tool name.
 */
export function registerRemoteHostTool(ctx: Context, service: RemotePeersProvider, toolName: string): void {
  // Usage policy ships with the tool (the master convention: tool guidance
  // lives in tool plugins as prompt sections, not in the deployment persona).
  ctx.systemPrompt.section({
    name: `tool:${toolName}`,
    order: 118,
    tools: [toolName],
    text: `Use the ${toolName} tool only when the user asks about, connects to, or names a remote host. Never adopt a host the user did not name, and never disconnect a host the user is still working on.`,
  })
  ctx.tools.register(defineTool({
    name: toolName,
    sdk: { module: 'network' },
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ACTIONS,
        description: 'list, connect, disconnect, or add.',
      },
      host: {
        type: 'string',
        description: 'Remote host to connect or disconnect: its configured name or exact id.',
      },
      alias: {
        type: 'string',
        description: 'Alias of this machine\'s OpenSSH client configuration to adopt as a new host.',
      },
      name: {
        type: 'string',
        description: 'Configured name for an adopted host; defaults to the alias.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          hosts: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                name: { type: 'string', required: true },
                platform: { type: 'string', required: true },
                architecture: { type: 'string', required: true },
                state: { type: 'string', required: true },
                error: { type: 'string' },
                instanceId: { type: 'string' },
              },
            },
          },
        },
      },
      render: (args: RemoteHostArgs, value: RemoteHostValue): ContentBlock[] => [{
        type: 'text',
        text: renderValue(args, value),
      }],
    },
    async execute(args: RemoteHostArgs): Promise<RemoteHostValue> {
      try {
        switch (args.action) {
          case 'list':
            return { action: 'list', hosts: (await service.list()).map(row) }
          case 'connect':
          case 'disconnect': {
            if (args.host === undefined) throw new Error(`remote_host: ${args.action} needs host`)
            const host = args.action === 'connect' ? await service.connect(args.host) : await service.disconnect(args.host)
            return { action: args.action, hosts: [row(host)] }
          }
          case 'add': {
            if (args.alias === undefined) throw new Error('remote_host: add needs alias')
            return { action: 'add', hosts: [row(await service.adopt(args.alias, args.name))] }
          }
        }
      } catch (error) {
        throw recover(error)
      }
    },
    presentCall: args => presentCall(args),
    presentResult: () => presentResult(),
  }))
}

/**
 * Register the tool for one agent scope.
 * @param ctx - context carrying the tool registry, the system prompt, and the injected pairing service.
 * @param config - the validated row configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery (the exported Config schema) has already filled the defaulted
  // field; the assertion records that resolution, not a hidden fallback.
  const { toolName } = config as Required<Config>
  registerRemoteHostTool(ctx, ctx.remotePeers, toolName)
}
