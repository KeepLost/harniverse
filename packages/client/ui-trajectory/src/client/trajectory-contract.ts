import type {
  AssistantMessageNode, CompactionSummaryNode, ConversationLocation, ConversationNode,
  ConversationPromptSnapshot, ConversationViewNode, PartialAssistant,
  RequestPromptChange, RequestView, RunningToolCall, ToolCallBlock,
} from '@deepseek-ai/dsh-client-runtime/client'

/** Request-header facts retained by the Trajectory target. */
export interface TrajectoryRequestHeaderState {
  readonly seq: number
  readonly time: number
  readonly prompt: ConversationPromptSnapshot
  readonly change?: RequestPromptChange
  readonly location: ConversationLocation
}

/**
 * One reasoning-chain drop a request reported, as the `llm/reasoning-drop`
 * event records it: `route` when the adapter could not replay earlier
 * reasoning on the request's model route and sent it as plain text,
 * `provider` when the provider removed reasoning items and said so.
 */
export interface TrajectoryReasoningDrop {
  /** Sequence of the `llm/reasoning-drop` event. */
  readonly seq: number
  /** Turn and step of the request that reported the drop. */
  readonly turn: number
  readonly step: number
  readonly origin: 'route' | 'provider'
  /** How many reasoning chains were dropped. */
  readonly count: number
  /** The provider's reason code per dropped item that named one, verbatim; absent for a route drop and when the provider named none. */
  readonly reasons?: readonly string[]
}

/** One independently assembled contribution to the legacy Trajectory ledger. */
export type TrajectoryContribution =
  | {
    readonly kind: 'node'
    readonly node: ConversationNode
  }
  | {
    readonly kind: 'assistant'
    readonly node?: AssistantMessageNode
    readonly partial: PartialAssistant | null
    readonly request?: Extract<RequestView, { purpose: 'assistant' }>
    /** Reasoning chains dropped while serving this step's requests, in log order. */
    readonly reasoningDrops?: readonly TrajectoryReasoningDrop[]
  }
  | {
    readonly kind: 'tool'
    readonly root: ToolCallBlock
  }
  | {
    readonly kind: 'request-header'
    readonly header: TrajectoryRequestHeaderState
  }
  | {
    readonly kind: 'compaction'
    readonly request: Extract<RequestView, { purpose: 'compaction' }>
    /** The landed marker at the checkpoint's own position; present only once the checkpoint landed. */
    readonly marker?: CompactionSummaryNode
  }
  | {
    readonly kind: 'session-end'
    readonly seq: number
    readonly time: number
  }
  | {
    readonly kind: 'turn-end'
    readonly turn: number
    readonly time: number
    readonly error?: string
  }

/** Target envelope consumed by the Trajectory snapshot builder. */
export interface TrajectoryConversationViewNode extends ConversationViewNode {
  readonly target: 'trajectory'
  readonly anchorSeq: number
  readonly location: ConversationLocation
  readonly data: TrajectoryContribution
}

/** Stage-oriented Trajectory data assembled from registered business Contexts. */
export interface TrajectorySnapshot {
  readonly eventNodes: readonly ConversationNode[]
  readonly eventLocations: ReadonlyMap<number, ConversationLocation>
  readonly requests: readonly RequestView[]
  /** Every reasoning-chain drop recorded in the loaded window, by event sequence. */
  readonly reasoningDrops: readonly TrajectoryReasoningDrop[]
  readonly callSchemas: ReadonlyMap<string, ConversationPromptSnapshot['tools'][number]>
  readonly partial: PartialAssistant | null
  readonly runningCalls: readonly RunningToolCall[]
}

declare module '@deepseek-ai/dsh-client-runtime/client' {
  interface ConversationViewSnapshotMap {
    /** Independently assembled data consumed by the Trajectory view. */
    trajectory: TrajectorySnapshot
  }
}
