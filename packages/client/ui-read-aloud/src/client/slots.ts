/**
 * The read-aloud entry's injected face. The target
 * 'conversation.chat.assistant-actions' slot is declared and typed by
 * ui-conversation; this package only contributes the entry, so no SlotMap
 * merge lives here. The reading state and the Host's readiness arrive through
 * the `reader` and `readAloudStatus` hooks (the framework binds them into
 * `useReader` and `useReadAloudStatus`); inject carries the two verbs.
 * @module @deepseek-ai/dsh-client-ui-read-aloud/client/slots
 */

import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ReadAloudStatus } from '@deepseek-ai/dsh-api-remotes/client'
import type { MessageId } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls this package's LocaleNamespaceMap merge (the 'read-aloud' seat).
import type {} from './locales.ts'
import type { ReaderState } from './reader.ts'

/** Injected business face of one assistant-message read-aloud entry. */
export interface ReadAloudInjected {
  hooks: {
    /** The plugin's one reading, shared by every message control. */
    reader: HostObservable<ReaderState>
    /** The Host's latest read-aloud status; undefined until the first answer. */
    readAloudStatus: HostObservable<ReadAloudStatus | undefined>
  }
  /**
   * Start reading this message, or stop its reading in progress.
   * @param messageId - message of the clicked control.
   */
  toggle: (messageId: MessageId) => void
  /**
   * Stop the reading of this message once its control leaves the screen.
   * @param messageId - message whose control unmounted.
   */
  leave: (messageId: MessageId) => void
}

/** Full props of one assistant-message read-aloud entry. */
export type ReadAloudActionProps =
  PropsRuntime<'conversation.chat.assistant-actions'>
  & InjectFace<ReadAloudInjected>
  & PropsLocale<'read-aloud'>
