/**
 * Paced read-aloud of finalized assistant replies. The Client asks for one segment of a reply at a time, so text the
 * listener has not reached is never submitted for synthesis. Read-aloud calls never activate, read from, or submit to an
 * Agent, and append no Session event.
 * @module @deepseek-ai/dsh-read-aloud
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SpeechSynthesisError } from '@deepseek-ai/dsh-text-to-speech'
import type { SynthesisAvailability, SynthesisProvider, SynthesisProviderId, SynthesisSpec } from '@deepseek-ai/dsh-text-to-speech'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { DEFAULT_PROVIDER_ID } from './config.ts'
import type { Config } from './config.ts'
import { findReply, type ReplyPageReader, type StoredReply } from './message.ts'
import { segmentSpeech, type SegmentRule } from './segments.ts'
import { speechText } from './speech-text.ts'
import type { ReadAloudStatus, ReadingPlan, ReadingTarget, SegmentAudio, SegmentRequest } from './types.ts'

export type * from './types.ts'
export type { Config } from './config.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Read-aloud Remote controller. */
    readAloud: ReadAloudController
  }
}

const UNAVAILABLE: ReadAloudStatus = { state: 'unavailable' }
const READY: SynthesisAvailability = { phase: 'ready' }

/** Read-aloud calls never activate, read from, or submit to an Agent, and append no Session event. */
export default class ReadAloudController extends TypertRemoteService {
  static inject = ['textToSpeech', 'sessions', 'sessionPersistence']

  /** Loader validation of the provider choice and the pacing. */
  static Config: z<Partial<Config>, Config> = z.object({
    providerId: z.string().min(1).default(DEFAULT_PROVIDER_ID),
    voice: z.string(),
    segmentSeconds: z.number().min(5).max(300).default(30),
    dispatchBelowSeconds: z.number().min(1).max(300).default(15),
  })

  private readonly config: Config

  /**
   * @param ctx - Host context carrying the synthesis registry, the Session store, and persistence.
   * @param config - validated deployment configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'readAloud')
    this.config = config
  }

  /**
   * Report whether a reading can start now and what it speaks with, so the Client offers the action only while it can.
   * @returns `ready` with the provider's voices, the configured voice, and the sample rate; `unavailable` otherwise.
   */
  @Remote({ requiredCapability: 'harniverse.observe' })
  async status(): Promise<ReadAloudStatus> {
    const provider = this.ctx.textToSpeech.provider(this.providerId())
    if (provider === undefined) return UNAVAILABLE
    const availability = await provider.availability?.() ?? READY
    if (availability.phase !== 'ready') return UNAVAILABLE
    const voice = this.voice(provider)
    if (voice === undefined) return UNAVAILABLE
    return { state: 'ready', voices: provider.info.voices, voice, sampleRate: provider.info.audio.sampleRate }
  }

  /**
   * Locate one finalized assistant message and cut its readable text into segments. No text leaves the Host.
   * @param target - Session and message to read.
   * @param signal - Client cancellation of the storage reads.
   * @returns the message's segments, the voice, and the pacing and audio facts.
   */
  @Remote({ requiredCapability: 'harniverse.observe' })
  async plan(target: ReadingTarget, signal: AbortSignal): Promise<ReadingPlan> {
    signal.throwIfAborted()
    const provider = this.provider()
    const text = speechText((await this.reply(target, signal)).markdown)
    return {
      segments: segmentSpeech(text, this.rule(provider)),
      dispatchBelowMs: this.config.dispatchBelowSeconds * 1000,
      sampleRate: provider.info.audio.sampleRate,
      voice: this.pin(provider, '').voice,
    }
  }

  /**
   * Synthesize one planned segment in the plan's voice. The range must be a segment of the message under the current
   * configuration and the voice one the provider offers, so a Client cannot have other text spoken.
   * @param request - the message, one segment of its plan, and the plan's voice.
   * @param signal - Client cancellation; it ends the provider request.
   * @returns the segment's complete audio as base64 PCM.
   */
  @Remote({ requiredCapability: 'harniverse.operate' })
  async synthesize(request: SegmentRequest, signal: AbortSignal): Promise<SegmentAudio> {
    signal.throwIfAborted()
    const provider = this.provider()
    const text = speechText((await this.reply(request, signal)).markdown)
    if (!segmentSpeech(text, this.rule(provider)).some(segment => segment.start === request.start && segment.end === request.end)) {
      throw new RemoteError('readAloud/stale-plan', 'The range is not a segment of this message', { reason: 'range-mismatch' })
    }
    if (!provider.info.voices.includes(request.voice)) {
      throw new RemoteError('readAloud/stale-plan', 'The provider does not offer the voice of this plan', { reason: 'voice-not-offered' })
    }
    const chunks: Uint8Array[] = []
    try {
      const spec = this.ctx.textToSpeech.resolve({
        provider: provider.info.id, text: text.slice(request.start, request.end), voice: request.voice,
      })
      for await (const chunk of this.ctx.textToSpeech.synthesize(spec, signal)) chunks.push(chunk)
    } catch (error) {
      signal.throwIfAborted()
      throw synthesisFailure(error)
    }
    return { pcm: Buffer.concat(chunks).toString('base64') }
  }

  /** The configured provider id, branded the way the registry keys it. */
  private providerId(): SynthesisProviderId {
    return this.config.providerId as SynthesisProviderId
  }

  /** The configured provider, or a synthesis failure while none is registered under that id. */
  private provider(): SynthesisProvider {
    const provider = this.ctx.textToSpeech.provider(this.providerId())
    if (provider === undefined) {
      throw synthesisFailure(new SpeechSynthesisError('service-unavailable', `Speech synthesis provider is unavailable: ${this.config.providerId}`))
    }
    return provider
  }

  /** The configured voice, or the provider's first voice; undefined while the provider offers neither. */
  private voice(provider: SynthesisProvider): string | undefined {
    const voice = this.config.voice ?? provider.info.voices[0]
    return voice !== undefined && provider.info.voices.includes(voice) ? voice : undefined
  }

  /** Resolve one text through the registry, which pins the provider and refuses a voice it does not offer. */
  private pin(provider: SynthesisProvider, text: string): SynthesisSpec {
    try {
      return this.ctx.textToSpeech.resolve({
        provider: provider.info.id, text, ...this.config.voice === undefined ? {} : { voice: this.config.voice },
      })
    } catch (error) {
      throw synthesisFailure(error)
    }
  }

  private rule(provider: SynthesisProvider): SegmentRule {
    return { targetMs: this.config.segmentSeconds * 1000, maxCharacters: provider.info.maxCharacters }
  }

  /**
   * Read the message from storage. A live Session is flushed first, because its newest events may not be stored yet;
   * a Session that is neither live nor catalogued holds no message.
   */
  private async reply(target: ReadingTarget, signal: AbortSignal): Promise<StoredReply> {
    const live = this.ctx.sessions.get(target.sessionId)
    if (live !== undefined) await this.ctx.sessions.flush(live)
    else if (!(await this.ctx.sessionPersistence.listSnapshots(signal)).some(snapshot => snapshot.header.id === target.sessionId)) {
      throw messageNotFound()
    }
    const reader: ReplyPageReader = {
      read: (request, readSignal) => this.ctx.sessionPersistence.readRawEventPage(target.sessionId, request, readSignal),
    }
    const reply = await findReply(reader, target.messageId, signal)
    if (reply === undefined) throw messageNotFound()
    return reply
  }
}

function messageNotFound(): RemoteError {
  return new RemoteError('readAloud/message-not-found', 'The Session holds no such assistant message', { reason: 'message-not-found' })
}

/** One synthesis failure; `code` is present when the provider classified it. */
function synthesisFailure(error: unknown): RemoteError {
  const reason = error instanceof Error ? error.message : String(error)
  return new RemoteError('readAloud/synthesis-failed', reason, error instanceof SpeechSynthesisError ? { reason, code: error.code } : { reason })
}
