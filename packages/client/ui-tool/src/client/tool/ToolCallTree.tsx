/** Root/subcall Tool composition with one keyed atomic dispatch path. */
import { memo, useMemo, useState, type KeyboardEvent } from 'react'
import type { ToolCallBlock } from '@deepseek-ai/dsh-client-runtime/client'
import type { SentTextMask } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { DisclosureRow, IconEllipsisOutline16 } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallOwnerProps, ToolTreeProps, ToolWireApi } from '../contract/slots.ts'
import { ProgramCallRow } from './components/ProgramCallRow.tsx'
import { classifyTool } from './models/tool-call-model.ts'
import { GenericToolCard } from './toolviews/GenericToolCard.tsx'
import css from './ToolCallTree.module.css'

/** Sub-calls above which a call lists only its first rows, followed by an omission row. */
const SUB_CALL_LIST_LIMIT = 24
/** Sub-calls a long list shows until its omission row is first activated; each activation doubles the count. */
const SUB_CALL_LIST_INITIAL = 20

const OMISSION_ICON = <IconEllipsisOutline16 size={14} />

/** Resolve a Tool call's wire name from either lifecycle form. */
function callName(node: ToolCallBlock): string {
  return 'kind' in node ? node.call?.name ?? '' : node.name
}

/** Owner-currency shares every branch of the call tree threads down unchanged. */
type BranchShares = Pick<ToolTreeProps, 'renderSlot' | 'openFile' | 'cwd' | 'inspectCall' | 'loadModelImage' | 't' | 'tTool' | 'sessionId'> & {
  /** The conversation's display mask: every view draws its text through it. */
  maskText: SentTextMask
  /** The connection's wire face: the fallback row's complete-result footer reads through it. */
  api: ToolWireApi
}

/** What every branch of one call receives: the owner shares and the selection state. */
type BranchProps = BranchShares & Pick<ToolTreeProps, 'selectedCallId'> & {
  block: ToolCallBlock
}

/** One atomic call dispatched through the Tool-owned keyed slot. */
const ToolCallView = memo(function ToolCallView({
  renderSlot, callId, toolName, block, openFile, cwd, inspectCall, loadModelImage, t, tTool, maskText, api, sessionId, withoutSummary,
}: BranchShares & {
  callId: string
  toolName: string
  block: ToolCallBlock
  /** A header row above already names the call's description, so the generic row does not repeat it. */
  withoutSummary?: boolean
}) {
  // The owner carries the block as it ran — a view answers from it (a path to
  // open, an option to submit) — and draws through `maskText` separately.
  const owner: ToolCallOwnerProps = useMemo(() => ({
    callId,
    toolName,
    block,
    openFile,
    cwd,
    inspect: () => { inspectCall(callId) },
    loadModelImage,
    tTool,
    maskText,
  }), [callId, toolName, block, openFile, cwd, inspectCall, loadModelImage, tTool, maskText])
  return renderSlot('tool.call.toolview', owner, {
    entryKey: toolName,
    fallback: <GenericToolCard {...owner} t={t} api={api} sessionId={sessionId} withoutSummary={withoutSummary} />,
  })
})

/**
 * Render a call's sub-call rows. Above {@link SUB_CALL_LIST_LIMIT} the list
 * mounts only its first {@link SUB_CALL_LIST_INITIAL} sub-calls followed by an
 * omission row; each activation of that row doubles the listed count, up to every
 * sub-call. The listed count is local state, so remounting the list — a program
 * row closed and reopened — returns to the initial count.
 */
const SubCallList = memo(function SubCallList({ subCalls, tTool, ...branch }: BranchShares
  & Pick<ToolTreeProps, 'selectedCallId'> & { subCalls: readonly ToolCallBlock[] }) {
  const [limit, setLimit] = useState(SUB_CALL_LIST_INITIAL)
  const listed = subCalls.length > SUB_CALL_LIST_LIMIT ? subCalls.slice(0, limit) : subCalls
  const omitted = subCalls.length - listed.length
  const reveal = () => { setLimit(count => count * 2) }
  const revealFromKeyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    event.preventDefault()
    reveal()
  }
  return (
    <div className={css.subCalls} data-subcalls>
      {listed.map(child => <ToolCallBranch key={child.callId} {...branch} tTool={tTool} block={child} />)}
      {omitted > 0 && (
        <div
          className={css.omission}
          data-subcalls-omitted={omitted}
          role="button"
          tabIndex={0}
          onClick={reveal}
          onKeyDown={revealFromKeyboard}
        >
          {/* The wrapper is the button: the shared row only draws the chrome. */}
          <DisclosureRow
            icon={OMISSION_ICON}
            title={tTool('tool.row.subCallsOmitted', { count: omitted })}
            open={false}
            expandable={false}
            onToggle={reveal}
          />
        </div>
      )}
    </div>
  )
})

/**
 * Render a program call: a header row naming what its sub-calls do, then the
 * program's own source row and its sub-call rows. The row starts open; the
 * reader's choice is local here and resets when the branch remounts.
 */
const ProgramCallBranch = memo(function ProgramCallBranch({ block, selectedCallId, ...shares }: BranchProps) {
  const [expanded, setExpanded] = useState(true)
  const callId = block.callId
  const toolName = callName(block)
  return (
    <div
      className={css.callRow}
      data-chat-anchor-key={`call:${callId}`}
      data-chat-call-id={callId}
      data-selected={block.callId === selectedCallId || undefined}
    >
      <ProgramCallRow
        t={shares.t}
        tTool={shares.tTool}
        toolName={toolName}
        block={block}
        maskText={shares.maskText}
        open={expanded}
        onToggle={() => { setExpanded(v => !v) }}
      >
        <div className={css.nested}>
          <ToolCallView {...shares} callId={callId} toolName={toolName} block={block} withoutSummary />
          {block.subCalls.length > 0 && <SubCallList {...shares} selectedCallId={selectedCallId} subCalls={block.subCalls} />}
        </div>
      </ProgramCallRow>
    </div>
  )
})

/** One call's rows: its dispatched view and its sub-calls, under a header row when the call runs a program. */
const ToolCallBranch = memo(function ToolCallBranch(props: BranchProps) {
  const { block, selectedCallId, ...shares } = props
  if (classifyTool(callName(block)) === 'code') return <ProgramCallBranch {...props} />
  return (
    <div
      className={css.callRow}
      data-chat-anchor-key={`call:${block.callId}`}
      data-chat-call-id={block.callId}
      data-selected={block.callId === selectedCallId || undefined}
    >
      <ToolCallView {...shares} callId={block.callId} toolName={callName(block)} block={block} />
      {block.subCalls.length > 0 && (
        <div className={css.nested}>
          <SubCallList {...shares} selectedCallId={selectedCallId} subCalls={block.subCalls} />
        </div>
      )}
    </div>
  )
})

/**
 * Render one root Tool call and its recursive children through the same
 * atomic keyed dispatch.
 * @param props - whole-Tool owner data and the Tool-owned child-slot share.
 * @returns the Tool call tree.
 */
export function ToolCallTree({
  renderSlot, node, selectedCallId, cwd, openFile, inspectCall, loadModelImage, t, tTool, useTextMask, api, sessionId,
}: ToolTreeProps) {
  const block = node.data.root
  const maskText = useTextMask(mask => mask)
  return (
    <ToolCallBranch
      renderSlot={renderSlot}
      block={block}
      selectedCallId={selectedCallId}
      cwd={cwd}
      openFile={openFile}
      inspectCall={inspectCall}
      loadModelImage={loadModelImage}
      t={t}
      tTool={tTool}
      maskText={maskText}
      api={api}
      sessionId={sessionId}
    />
  )
}
