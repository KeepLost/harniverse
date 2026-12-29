/**
 * Deliverables plugin, browser half: registers the produced-files row into
 * the chat view's turn-tail chain, and provides the `chatFileMentions`
 * service that links inline-code mentions of produced files in the closing
 * prose. All policy lives here — the derivation from the mutation tools'
 * `locations`, the mention matching, the chip cap, and the copy — so
 * composing this plugin out of cordis.yml removes both surfaces entirely;
 * the owning view renders an empty chain and inert prose at zero cost.
 */
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ClientContext, SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import type { ChatFileMentions } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import { ProducedFiles } from './ProducedFiles.tsx'
import { en, NS, zh, type DeliverablesKey } from './locales.ts'
import {
  deliverablesDefinition, deliverablesFileMentions, selectDeliverables,
} from './turn-deliverables.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Produced-files row copy. */
    'deliverables': DeliverablesKey
  }
}

export { ProducedFiles, type ProducedFilesProps } from './ProducedFiles.tsx'
export { producedForClosing } from './turn-deliverables.ts'

/** Required services for the tail-slot registration and its dictionaries. */
export const inject = ['slots', 'locale', 'conversationEvents', 'connection']

/**
 * The workbench's document view for one produced file, read at click time so
 * composing the workbench in or out takes effect live; absent, every file
 * falls to the opener the tool rows use.
 * @param ctx - client root context.
 * @param sessionId - the Session whose Workspace accounts the file.
 * @param path - the produced path, as the Turn recorded it.
 * @param fallback - the opener that answers when the document view declines
 * or cannot show the file.
 */
function openDocument(ctx: ClientContext, sessionId: SessionId, path: string, fallback: (path: string) => void): void {
  if (ctx.get('chatDocumentOpener')?.open(sessionId, path, () => { fallback(path) }) !== true) fallback(path)
}

/**
 * Client plugin body: register the dictionaries and the turn-tail entry.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const connection = ctx.get('connection') as ConnectionHandle
  ctx.conversationEvents.register(deliverablesDefinition)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ui-deliverables: dictionaries')
  ctx.slots.inject(
    'conversation.chat.turnTail',
    () => ctx.slots.register({
      name: 'conversation.chat.turnTail',
      select: selectDeliverables,
      locale: NS,
      inject: () => ({
        isLoopback: connection.isLoopback,
        openDocument: (sessionId: SessionId, path: string, fallback: () => void): boolean =>
          ctx.get('chatDocumentOpener')?.open(sessionId, path, fallback) === true,
        hooks: { hostDescription: connection.hostDescription },
      }),
    }, ProducedFiles),
  )
  // The prose side of the same vocabulary: the chat view reaches this face
  // via ctx.get, so its absence — this plugin composed out — is the off state.
  const t = ctx.locale.bind(NS)
  const mentions: ChatFileMentions = {
    forClosing(owner) {
      // Same claim test the turn-tail chain entry runs: no deliverables, no
      // vocabulary — the two surfaces agree by construction. A partly loaded
      // turn owns no complete vocabulary either.
      const match = selectDeliverables(owner)
      if (match === null || match.partial) return undefined
      const paths = [...new Set([
        ...match.produced,
        ...match.presented.map(file => file.path),
      ])]
      return deliverablesFileMentions(
        paths,
        (path) => { openDocument(ctx, owner.sessionId, path, owner.openFile) },
        path => t('produced.open', { name: path }),
      )
    },
  }
  ctx.provide('chatFileMentions', mentions)
}
