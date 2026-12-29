import { memo, useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { JsonBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatNodeOwnerProps, ChatViewSlotProps } from '../contract/slots.ts'
import type { ChatNode } from '../contract/chat-nodes.ts'
import css from './ChatView.module.css'

interface ChatNodeSeatProps extends ChatNodeOwnerProps {
  readonly nodeKey: string
  /**
   * Nonce of the reveal flash this seat's Node owns; undefined for every
   * other seat. A new nonce remounts the flash, so repeating a request for
   * the same Node replays it.
   */
  readonly reveal?: number | undefined
  readonly useSession: ChatViewSlotProps['useSession']
  readonly renderSlot: ChatViewSlotProps['renderSlot']
  readonly t: ChatViewSlotProps['t']
}

type RoutedChatNodeOwner = {
  [Kind in ChatNode['kind']]: ChatNodeOwnerProps & { readonly node: ChatNode<Kind> }
}[ChatNode['kind']]

/** Subscribe and dispatch one stable Context key without observing sibling Nodes. */
export const ChatNodeSeat = memo(function ChatNodeSeat({
  nodeKey, selectedCallId, cwd, openFile, inspectCall, revealCall, forkAt,
  loadImage, loadModelImage, fileMentions, externalLinks, reveal, useSession, renderSlot, t,
}: ChatNodeSeatProps) {
  const node = useSession(snapshot => snapshot.chat.nodes.get(nodeKey))
  const routedNode = node as ChatNode | undefined
  // The flash overlay leaves when its animation ends. The ended nonce
  // suppresses only its own run, so a later nonce for the same Node flashes
  // again.
  const [endedNonce, setEndedNonce] = useState<number>()
  const nonce = reveal === undefined || reveal === endedNonce ? undefined : reveal
  const flashRef = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (nonce === undefined) return
    /* v8 ignore next -- the flash span renders in the commit that assigns its nonce. */
    if (flashRef.current === null) return
    const flash = flashRef.current
    const onEnd = (): void => { setEndedNonce(nonce) }
    flash.addEventListener('animationend', onEnd)
    return () => { flash.removeEventListener('animationend', onEnd) }
  }, [nonce])
  const owner = useMemo<ChatNodeOwnerProps | null>(() => node === undefined
    ? null
    : {
      selectedCallId,
      cwd,
      openFile,
      inspectCall,
      revealCall,
      forkAt,
      loadImage,
      loadModelImage,
      fileMentions,
      externalLinks,
    }, [node, selectedCallId, cwd, openFile, inspectCall, revealCall, forkAt, loadImage, loadModelImage, fileMentions, externalLinks])
  if (routedNode === undefined || owner === null) return null
  // Runtime dispatch owns the correlation: every Node's discriminant is the
  // keyed-slot entry passed alongside that same Node. TypeScript does not
  // distribute an object containing a union into a union of objects itself.
  const routedOwner = { ...owner, node: routedNode } as RoutedChatNodeOwner
  return (
    <div
      className={clsx(css.flowItem, nonce !== undefined && css.flowItemFlashing)}
      data-chat-anchor-key={routedNode.key}
      data-chat-flow-key={routedNode.key}
      data-chat-flow-kind={routedNode.kind}
    >
      {nonce !== undefined && <span key={nonce} ref={flashRef} className={css.reveal} aria-hidden="true" />}
      {renderSlot('conversation.chat.node', routedOwner, {
        entryKey: routedNode.kind,
        hookContext: nodeKey,
        fallback: (
          <JsonBlock
            label={t('message.unknownSurface', { type: routedNode.kind })}
            payload={routedNode.data}
            truncatedLabel={total => t('json.truncated', { total })}
          />
        ),
      })}
    </div>
  )
})
