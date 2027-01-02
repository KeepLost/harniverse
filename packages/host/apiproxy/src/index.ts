/**
 * @deepseek-ai/dsh-host-apiproxy — the API gateway every client shape shares:
 * the ApiProxy contract (api/: types + zod schemas, browser-safe), the fetch
 * carrier pair (fetch/: toFetchHandler on the host side, AbstractApiClient +
 * platform subclasses on the client side), and the host-side implementation
 * (api-proxy.ts: createApiProxy + the ApiProxyService gateway plugin providing
 * `ctx.apiProxy`). Transport-agnostic by design: this package registers no
 * routes — physical carriers wrap `ctx.apiProxy` themselves.
 *
 * The gateway consumes `ctx.agentDefaultModel`, the transport-independent default
 * shared with direct entry points. Switching models persists through that
 * service; sessions that have already logged a selection remain unchanged.
 */

import { homedir } from 'node:os'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { ApiProxy } from './api/index.ts'
import {
  createApiProxy, DEFAULT_COLD_BLANK_PROBE_MAX_BYTES, DEFAULT_STREAM_QUEUE_MAX_FRAMES,
} from './api-proxy.ts'
import {
  DEFAULT_FILE_WATCH_DEBOUNCE_MS, DEFAULT_FILE_WATCH_MAX_PER_WORKSPACE,
} from './workspace-watcher.ts'
import {
  DEFAULT_SESSION_LOG_COMPRESSION_LEVEL,
  type SessionLogCompressionLevel,
} from './session-export.ts'
import { DEFAULT_PLUGIN_EXPORT_MAX_BYTES } from './plugin-export.ts'

export type * from './api/index.ts'
export { RpcId } from './api/rpc.ts'
export { toFetchHandler } from './fetch/handler.ts'
export { AbstractApiClient, InProcessApiClient } from './fetch/client.ts'
export type { IApiClient } from './fetch/client.ts'
export { createApiProxy } from './api-proxy.ts'
export type { ApiProxyDefaults } from './api-proxy.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The host-side ApiProxy implementation (the transport-agnostic gateway face). */
    apiProxy: ApiProxy
  }
}

/** Gateway plugin configuration. */
export interface Config {
  /**
   * Whether this deployment can hand paths to a native desktop opener —
   * the `hasDocument` capability the agent-preset roster reports. Absent,
   * the platform is asked (macOS/Windows/WSL yes; Linux only with a display
   * server); set it explicitly where detection misleads, e.g. `false` in a
   * container whose DISPLAY points nowhere a user can see.
   */
  nativeOpen?: boolean
  /**
   * DEFLATE level for every session-log ZIP entry: `0` stores without
   * compression, `1` favors CPU/latency, and `9` favors archive size.
   * @default 6
   */
  sessionExportCompressionLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  /**
   * Maximum served size of one plugin-export tarball. A larger pack is
   * deleted and refused before any byte is served.
   * @default 134217728
   */
  pluginExportMaxBytes?: number
  /**
   * Maximum physical size of a cold Session artifact eligible for blankness
   * verification. Zero disables probes.
   * @default 1024
   */
  coldBlankProbeMaxBytes?: number
  /** Maximum retained frames per live stream before it fails for resumable reconnect. @default 1024 */
  streamQueueMaxFrames?: number
  /**
   * Trailing coalescing window in milliseconds for one workspace file watch
   * burst: raw watcher events inside the window collapse into one change
   * frame. Protocol cadence stays fixed; this tunes host-side watcher noise.
   * @default 50
   */
  fileWatchDebounceMs?: number
  /**
   * Maximum concurrent workspace file watch subscriptions one workspace may
   * hold; an additional open fails with `workspace-watch-limit-reached`.
   * @default 64
   */
  fileWatchMaxPerWorkspace?: number
}

/**
 * The API gateway service: implements the ApiProxy contract over the composed
 * host context and provides it as `ctx.apiProxy`. The OS user home directory
 * is the default project directory, whatever user the Host runs as.
 */
export class ApiProxyService extends Service implements ApiProxy {
  static inject = [
    'agentDefaultModel', 'modelPolicy', 'agents', 'attachments', 'directoryPicker', 'llm', 'sessions', 'subagents', 'sessionQuery',
    'tools', 'userQuestions', 'workspaceRegistry',
  ]

  static Config: z<Config> = z.object({
    nativeOpen: z.boolean(),
    sessionExportCompressionLevel: z.number().step(1).min(0).max(9)
      .default(DEFAULT_SESSION_LOG_COMPRESSION_LEVEL) as z<SessionLogCompressionLevel>,
    pluginExportMaxBytes: z.natural().min(1).default(DEFAULT_PLUGIN_EXPORT_MAX_BYTES),
    coldBlankProbeMaxBytes: z.natural().default(DEFAULT_COLD_BLANK_PROBE_MAX_BYTES),
    streamQueueMaxFrames: z.natural().min(1).default(DEFAULT_STREAM_QUEUE_MAX_FRAMES),
    fileWatchDebounceMs: z.natural().min(1).default(DEFAULT_FILE_WATCH_DEBOUNCE_MS),
    fileWatchMaxPerWorkspace: z.natural().min(1).default(DEFAULT_FILE_WATCH_MAX_PER_WORKSPACE),
  })

  readonly sessions: ApiProxy['sessions']
  readonly usage: NonNullable<ApiProxy['usage']>
  readonly api: NonNullable<ApiProxy['api']>
  readonly operations: NonNullable<ApiProxy['operations']>
  readonly jobs: NonNullable<ApiProxy['jobs']>
  readonly artifacts: NonNullable<ApiProxy['artifacts']>
  readonly speech: NonNullable<ApiProxy['speech']>
  readonly globalRules: NonNullable<ApiProxy['globalRules']>
  readonly subagents: ApiProxy['subagents']
  readonly workspace: ApiProxy['workspace']
  readonly workspaceFiles: NonNullable<ApiProxy['workspaceFiles']>
  readonly workspaceGit: NonNullable<ApiProxy['workspaceGit']>
  readonly host: ApiProxy['host']
  readonly goals: ApiProxy['goals']
  readonly skills: ApiProxy['skills']
  readonly agentPresets: ApiProxy['agentPresets']
  readonly tools: ApiProxy['tools']
  readonly settings: ApiProxy['settings']
  readonly credentials: ApiProxy['credentials']
  readonly llm: ApiProxy['llm']
  readonly events: ApiProxy['events']
  readonly downloads: ApiProxy['downloads']
  readonly respond: ApiProxy['respond']

  constructor(ctx: Context, config: Config) {
    super(ctx, 'apiProxy')
    const api = createApiProxy(ctx, {
      defaultModelSelection: () => ctx.agentDefaultModel.currentSelection(),
      saveDefaultModelSelection: selection => ctx.agentDefaultModel.saveSelection(selection),
      cwd: homedir(),
      ...config.nativeOpen === undefined ? {} : { canOpenPath: () => config.nativeOpen as boolean },
      ...(config.sessionExportCompressionLevel === undefined
        ? {}
        : { sessionExportCompressionLevel: config.sessionExportCompressionLevel }),
      ...(config.pluginExportMaxBytes === undefined
        ? {}
        : { pluginExportMaxBytes: config.pluginExportMaxBytes }),
      ...(config.coldBlankProbeMaxBytes === undefined
        ? {}
        : { coldBlankProbeMaxBytes: config.coldBlankProbeMaxBytes }),
      ...(config.streamQueueMaxFrames === undefined
        ? {}
        : { streamQueueMaxFrames: config.streamQueueMaxFrames }),
      ...(config.fileWatchDebounceMs === undefined
        ? {}
        : { fileWatchDebounceMs: config.fileWatchDebounceMs }),
      ...(config.fileWatchMaxPerWorkspace === undefined
        ? {}
        : { fileWatchMaxPerWorkspace: config.fileWatchMaxPerWorkspace }),
    })
    this.sessions = api.sessions
    if (api.api === undefined || api.operations === undefined) throw new Error('api-proxy: contract and operation surfaces were not created')
    this.api = api.api
    this.operations = api.operations
    if (api.jobs === undefined) throw new Error('api-proxy: the job follow/stop surface was not created')
    this.jobs = api.jobs
    if (api.artifacts === undefined) throw new Error('api-proxy: the artifact read surface was not created')
    this.artifacts = api.artifacts
    if (api.speech === undefined) throw new Error('api-proxy: the speech surface was not created')
    this.speech = api.speech
    if (api.globalRules === undefined) throw new Error('api-proxy: the global rules surface was not created')
    this.globalRules = api.globalRules
    if (api.usage === undefined) throw new Error('api-proxy: the usage ledger surface was not created')
    this.usage = api.usage
    this.subagents = api.subagents
    this.workspace = api.workspace
    if (api.workspaceFiles === undefined || api.workspaceGit === undefined) {
      throw new Error('api-proxy: workspace inspection surfaces were not created')
    }
    this.workspaceFiles = api.workspaceFiles
    this.workspaceGit = api.workspaceGit
    this.host = api.host
    this.goals = api.goals
    this.skills = api.skills
    this.agentPresets = api.agentPresets
    this.tools = api.tools
    this.settings = api.settings
    this.credentials = api.credentials
    this.llm = api.llm
    this.events = api.events
    this.downloads = api.downloads
    // createApiProxy returns closures (no `this` capture), so the bind is
    // behavior-neutral.
    this.respond = api.respond.bind(api)
  }
}

export default ApiProxyService
