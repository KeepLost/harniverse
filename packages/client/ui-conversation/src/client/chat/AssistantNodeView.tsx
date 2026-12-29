import { memo, useMemo } from 'react'
import type { ReactNode } from 'react'
import type { ChatNodeViewProps, TurnTailOwnerProps } from '../contract/slots.ts'
import type { AssistantMetaOwnerProps, ChatImagesOwnerProps, ReasoningBodyOwnerProps } from '../contract/slots.ts'
import type { MarkdownDelegateFenceInfo } from '@deepseek-ai/dsh-client-ui-primitives'
import { AssistantMarkdown } from './AssistantMarkdown.tsx'

/** Streaming, settled, and interrupted Assistant states share one keyed renderer instance. */
export const AssistantNodeView = memo(function AssistantNodeView({
  node, sessionId, useTurnData, openFile, revealCall, loadImage, fileMentions, externalLinks, renderImages, renderBody,
  renderMeta, renderFence, t,
}: ChatNodeViewProps<'assistant-step'> & {
  /** Seat-bound gallery renderer; supplied by the assistant-step seat bridge. */
  renderImages?: ((owner: ChatImagesOwnerProps) => ReactNode) | undefined
  /** Seat-bound reasoning-body renderer; supplied by the assistant-step seat bridge. */
  renderBody?: ((owner: ReasoningBodyOwnerProps) => ReactNode) | undefined
  /** Seat-bound meta renderer; supplied by the assistant-step seat bridge. */
  renderMeta?: ((owner: AssistantMetaOwnerProps) => ReactNode) | undefined
  /** Seat-bound fence renderer; supplied by the assistant-step seat bridge. */
  renderFence?: ((owner: MarkdownDelegateFenceInfo) => ReactNode) | undefined
}) {
  const data = node.data
  const turn = node.location.kind === 'turn' || node.location.kind === 'step'
    ? node.location.turn
    : undefined
  const tail = useTurnData('turn-tail')
  const owner = useMemo<TurnTailOwnerProps | undefined>(() => {
    if (turn?.status !== 'closed' || data.finalNode === undefined) return undefined
    if (tail?.closing?.finalNode.seq !== data.finalNode.seq) return undefined
    return { turn, seq: data.finalNode.seq, sessionId, openFile, revealCall }
  }, [data.finalNode, openFile, revealCall, sessionId, tail, turn])
  const mentions = useMemo(
    () => owner === undefined ? undefined : fileMentions(owner),
    [fileMentions, owner],
  )
  return (
    <AssistantMarkdown
      blocks={data.blocks}
      streaming={data.status === 'running'}
      interrupted={data.status === 'interrupted'}
      loadImage={loadImage}
      mentions={mentions}
      externalLinks={externalLinks}
      provenance={data.finalNode?.provenance}
      renderImages={renderImages}
      renderBody={renderBody}
      renderMeta={renderMeta}
      renderFence={renderFence}
      t={t}
    />
  )
})
