/** Tool UI slot declarations and their composed component props. */
import type { HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SentTextMask } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { IApiClient } from '@deepseek-ai/dsh-client-connection/client'
import type { SessionId, ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * Keyed atomic Tool call view, dispatched by the wire Tool name. Register
     * with `key: '<tool name>'` to own how one tool's calls render inside a
     * turn — the key domain is open (any wire tool name, including a tool your
     * own package registered), so there is no compile-time key set to pick
     * from and a typo simply never renders.
     *
     * A key the shipped composition already covers is replaced, not shared;
     * an unclaimed key falls back to the generic tool row, so registering is
     * additive for your own tool and a takeover for a shipped one. The owner
     * passes the call's identity, its frozen running-or-settled node, the
     * preparation locale seat, and the expansion state (see
     * ToolCallOwnerProps), so the view stays a pure function of what the turn
     * already knows. A `preparing` phase block has no dispatched arguments;
     * `useToolCallArgumentsPartial` optionally subscribes to its raw prefix.
     */
    'tool.call.toolview': { kind: 'keyed'; scope: 'session'; owner: ToolCallOwnerProps }
    /**
     * The result-image gallery position inside the Tool details panel —
     * declared by this package's details entry. The shipped occupant renders
     * the shared `ui-attachment` gallery over the model-side view at priority
     * 100; register at a lower priority to replace, dispose to restore. The
     * chat-row gallery inside tool rows is not this seat — it renders within
     * the keyed toolview entries' own layout and keeps the direct gallery.
     */
    'conversation.details.tool.images': { kind: 'single'; scope: 'session'; owner: ToolImagesOwnerProps }
  }
}

/** Owner currency of the details result-image seat: the refs and the model-side loader. */
export interface ToolImagesOwnerProps {
  /** Settled result image references in presentation order. */
  readonly images: readonly ImageAttachmentRef[]
  /** Resolve each image the way the model route received it. */
  load: (attachment: ImageAttachmentRef) => Promise<string>
}

/** Standard owner currency supplied to every atomic Tool view. */
export interface ToolCallOwnerProps {
  /** Tool call identity, stable across running and settled forms. */
  callId: string
  /** Wire Tool name and keyed dispatch value. */
  toolName: string
  /** Frozen running call or settled result node. */
  block: ToolCallBlock
  /** Session workspace root for relative summaries. */
  cwd?: string | undefined
  /** Open a Tool argument path through the Host. */
  openFile: (path: string) => void
  /** Inspect this call in the trajectory view when available. */
  inspect?: (() => void) | undefined
  /**
   * Resolve a result image the way the model route received it (projected
   * request-image bytes; the stored original when unresolvable) for inline
   * display.
   */
  loadModelImage: (attachment: ImageAttachmentRef) => Promise<string>
  /**
   * Tool-namespace translate for preparation copy (`row.preparing`,
   * `tool.preparing.content`); the conversation locale seat cannot carry the
   * Tool layer's own keys.
   */
  tTool: TranslateNS<'tool'>
  /**
   * Draw one piece of Tool text as the conversation page shows it: a credential
   * the display rules recognize is concealed. Applied to what a view draws —
   * never to `block`, the call exactly as it ran and as the model read it.
   * Absent draws as written (a host that renders this slot without the
   * conversation's mask).
   */
  maskText?: SentTextMask | undefined
}

/**
 * The wire face a Tool view reads the Host through: a job's output ring and
 * complete stream, the human stop, and paged artifact reads — narrowed to
 * what the Tool layer calls.
 */
export type ToolWireApi = Pick<IApiClient, 'jobs' | 'artifacts'>

/** Inject face of a keyed Tool view that follows and stops its call's job. */
export interface ToolWireInjected {
  /** Job follow/kill/output paging and artifact reads for the current Host. */
  api: ToolWireApi
}

/**
 * Inject face of a keyed Tool view that opens a file it produced as a
 * document of the workbench.
 */
export interface ToolDocumentInjected {
  /**
   * Ask the workbench to open one Host file as a document tab.
   * @param sessionId - the Session whose workbench takes the request.
   * @param path - the file's absolute path.
   * @param fallback - the requester's own opener, for a workbench that cannot show the file.
   * @returns true once the workbench took the request; false when none did.
   */
  openDocument: (sessionId: SessionId, path: string, fallback: () => void) => boolean
}

/**
 * Inject face of the Tool call-tree registration: the bound tool dictionary,
 * the connection's wire face, and the conversation's display mask, bound to
 * the `useTextMask` hook.
 */
export interface ToolTreeInjected {
  /** Stable Tool-namespace translate (see `locales.ts`). */
  tTool: TranslateNS<'tool'>
  /** Wire face the render-site fallback row's complete-result footer reads through. */
  api: ToolWireApi
  hooks: {
    /**
     * The conversation's combined text mask over its display rules. Riding the
     * hooks compartment, a rule registered after the tree mounted (a plugin
     * composed in) reaches every drawn card without a remount.
     */
    textMask: HostObservable<SentTextMask>
  }
}

/**
 * Inject face of the details output renderer: the conversation's display mask,
 * bound to the `useTextMask` hook.
 */
export interface ToolDetailsInjected {
  hooks: {
    /** The conversation's combined text mask over its display rules. */
    textMask: HostObservable<SentTextMask>
  }
}

/** Full props of a registered atomic Tool view. */
export type ToolCallViewProps = PropsRuntime<'tool.call.toolview'>

/** Full props of the Tool call-tree renderer registered as a `tool-call` Chat Node. */
export type ToolTreeProps = PropsRuntime<'conversation.chat.node', 'tool-call'>
  & PropsRenderSlots<'tool.call.toolview'>
  & PropsLocale<'conversation'>
  & InjectFace<ToolTreeInjected>

/** Full props of the selected Tool output renderer in the details panel. */
export type ToolDetailsProps = PropsRuntime<'conversation.details.tool'>
  & PropsRenderSlots<'conversation.details.tool.images'>
  & PropsLocale<'conversation'>
  & InjectFace<ToolDetailsInjected>
