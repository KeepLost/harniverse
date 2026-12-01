/**
 * Read-aloud plugin, browser half: the speaker toggle in the
 * conversation.chat.assistant-actions strip. One reader and one status mirror
 * back every message control of the plugin; readings go through the generated
 * readAloud Remote, one segment per call as playback advances.
 * @module @deepseek-ai/dsh-client-ui-read-aloud/client
 */

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the generated Remote API and ctx.remote merge through the Client assembly boundary.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// Type-only: pulls the ui-conversation SlotMap merge (the assistant-actions entry).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { ReadAloudStatus, SegmentAudio } from '@deepseek-ai/dsh-api-remotes/client'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'
import { ReadAloudAction } from './ReadAloudAction.tsx'
import { en, zh } from './locales.ts'
import { createPcmPlayer } from './player.ts'
import { Reader, ReadingError } from './reader.ts'
import type { ReadAloudInjected } from './slots.ts'

export type { ReadAloudActionProps, ReadAloudInjected } from './slots.ts'
export type { ReadAloudKey } from './locales.ts'
export type { PcmPlayer, ReaderPorts, ReaderState } from './reader.ts'

/** Dictionary namespace owned by this plugin. */
const NS = 'read-aloud'

/** Required services: the slot registry, the Remote namespace, and the copy. */
export const inject = ['slots', 'remote', 'remote.readAloud', 'locale']

/** The Host's latest status; undefined until the first answer and while a re-check is pending. */
class ReadAloudStatusMirror implements HostObservable<ReadAloudStatus | undefined> {
  private current: ReadAloudStatus | undefined
  private readonly listeners = new Set<() => void>()

  getSnapshot = (): ReadAloudStatus | undefined => this.current

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * Ask the Host once; the control hides until the answer says synthesis is ready.
   * @param status - the Remote call, folded into the carrier envelope.
   */
  refresh(status: () => Promise<RemoteResult<ReadAloudStatus>>): void {
    this.publish(undefined)
    void status().then(
      (result) => { this.publish(result.ok ? result.value : { state: 'unavailable' }) },
      () => { this.publish({ state: 'unavailable' }) },
    )
  }

  private publish(next: ReadAloudStatus | undefined): void {
    this.current = next
    for (const listener of this.listeners) listener()
  }
}

/**
 * Client plugin body: the per-message speaker toggle over one reader and one status mirror.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-read-aloud: dictionaries')

  const status = new ReadAloudStatusMirror()
  const check = (): void => { status.refresh(() => ctx.remote.readAloud.status()) }
  check()
  // A reconnect may reach a restarted Host, so the readiness is asked for again.
  ctx.on('connection/reset', check)

  const reader = new Reader({
    plan: async (target, signal) => {
      const result = await ctx.remote.readAloud.plan(target, signal)
      if (!result.ok) throw new ReadingError(result.error.code, result.error.message)
      return result.value
    },
    synthesize: async (request, signal): Promise<SegmentAudio> => {
      const result = await ctx.remote.readAloud.synthesize(request, signal)
      if (!result.ok) throw new ReadingError(result.error.code, result.error.message)
      return result.value
    },
    createPlayer: () => createPcmPlayer(),
  })
  ctx.effect(() => () => { reader.dispose() }, 'ui-read-aloud: reader')

  ctx.slots.inject('conversation.chat.assistant-actions', () => {
    const dispose = ctx.slots.register({
      name: 'conversation.chat.assistant-actions',
      id: 'read-aloud',
      order: 20,
      locale: NS,
      inject: (sessionId): ReadAloudInjected => ({
        hooks: { reader, readAloudStatus: status },
        toggle: (messageId) => { reader.toggle({ sessionId, messageId }) },
        leave: (messageId) => { reader.leave({ sessionId, messageId }) },
      }),
    }, ReadAloudAction)
    return () => {
      dispose()
      reader.dispose()
    }
  })
}
