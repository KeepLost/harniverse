/**
 * JSON-safe inputs and results of the read-aloud Remote namespace. This module
 * contains types only, so the Client face and generated Remote clients consume
 * it without importing Host runtime code.
 * @module @deepseek-ai/dsh-read-aloud/types
 */

import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/**
 * Whether a reading can start now, and what it speaks with. `ready` while the
 * configured provider is registered, synthesizes, and offers the configured
 * voice; `unavailable` otherwise, for example while no API key is stored.
 */
export type ReadAloudStatus =
  | {
    readonly state: 'ready'
    /** Voice ids of the configured provider in menu order. */
    readonly voices: readonly string[]
    /** Voice a reading started now uses; one of `voices`. */
    readonly voice: string
    /** Samples per second of the 16-bit mono PCM that `synthesize` returns. */
    readonly sampleRate: number
  }
  | { readonly state: 'unavailable' }

/** One finalized assistant message of one Session. */
export interface ReadingTarget {
  readonly sessionId: SessionId
  readonly messageId: MessageId
}

/** A half-open range of UTF-16 code units in the message's read-aloud text; one synthesis request speaks it. */
export interface ReadingSegment {
  readonly start: number
  readonly end: number
}

/** How to read one message: its segments, the pacing, and the audio facts. */
export interface ReadingPlan {
  /** Segments in reading order; empty when the message holds no readable text. */
  readonly segments: readonly ReadingSegment[]
  /** The next segment is requested once this many milliseconds of received audio, or fewer, remain unplayed. */
  readonly dispatchBelowMs: number
  /** Samples per second of the 16-bit mono PCM that `synthesize` returns. */
  readonly sampleRate: number
  /** Voice that speaks every segment of this reading, fixed when the plan is made. */
  readonly voice: string
}

/** One segment of a plan, in the plan's voice. */
export interface SegmentRequest {
  /** Session whose stored log holds the message. */
  readonly sessionId: SessionId
  /** Finalized assistant message to read. */
  readonly messageId: MessageId
  /** Start of the segment, in UTF-16 code units of the message's read-aloud text. */
  readonly start: number
  /** End of the segment, exclusive. */
  readonly end: number
  /** `ReadingPlan.voice` of the plan the segment came from. */
  readonly voice: string
}

/** The audio of one segment: a run of whole 16-bit little-endian mono samples. */
export interface SegmentAudio {
  /** Base64 of the segment's complete PCM. */
  readonly pcm: string
}
