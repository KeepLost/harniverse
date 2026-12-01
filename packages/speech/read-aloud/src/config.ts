/** Deployment configuration and pacing of the read-aloud Remote. */

/** Registration id of the provider a row speaks through when it names none. */
export const DEFAULT_PROVIDER_ID = 'deepseek-tts'

/** Pacing of one reading and the provider it speaks through. */
export interface Config {
  /** Registration id in `ctx.textToSpeech` of the provider that speaks every segment. */
  readonly providerId: string
  /** Voice of that provider; absent selects its first voice. */
  readonly voice?: string
  /** Estimated spoken length, in seconds, of the text one synthesis request carries. */
  readonly segmentSeconds: number
  /** The Client requests the next segment once this many seconds of received audio, or fewer, remain unplayed. */
  readonly dispatchBelowSeconds: number
}
