// GenericToolCard: the default tool row — classifies the tool into a visual
// variant and renders the summary row. Supplied by the Tool call tree as the
// keyed atomic-view slot's render-site fallback (an
// unregistered tool name lands here); registrants may also compose it as a
// base, feeding the same owner payload through.

import type { ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-client-runtime/client'
import {
  IconApiOutline14, IconBrowseOutline16, IconCodeOutline16, IconEditOutline16, IconSearchOutline16, IconSparkle16,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallOwnerProps, ToolTreeProps, ToolWireApi } from '../../contract/slots.ts'
import { readCardModel } from '../models/read-card-model.ts'
import { diffCardModel } from '../models/diff-card-model.ts'
import { searchCardModel } from '../models/search-card-model.ts'
import { terminalCardModel, terminalFailed } from '../models/terminal-card-model.ts'
import { webCardModel } from '../models/web-card-model.ts'
import { toolRowModel, type ToolRowVariant } from '../models/tool-call-model.ts'
import { TerminalFooters } from '../components/TerminalFooters.tsx'
import { ToolRow } from '../components/ToolRow.tsx'

/** Variant leading icons (figma table); all glyphs render at 14 inside the 16px leading box. */
const VARIANT_ICONS: Record<ToolRowVariant, ReactNode> = {
  search: <IconSearchOutline16 size={14} />,
  read: <IconBrowseOutline16 size={14} />,
  bash: <IconApiOutline14 size={14} />,
  write: <IconEditOutline16 size={14} />,
  edit: <IconEditOutline16 size={14} />,
  code: <IconCodeOutline16 size={14} />,
  others: <IconSparkle16 size={14} />,
}

/** Card props: the owner payload plus the render site's locale seat (plain prop). */
export interface GenericToolCardProps extends ToolCallOwnerProps {
  t: ToolTreeProps['t']
  /**
   * A header row above this one already shows the call's summary (a program
   * call's source row under its program header), so the row carries none.
   */
  withoutSummary?: boolean | undefined
  /**
   * Wire face a terminal result's complete-artifact footer reads through.
   * Absent when the render site has no connection; the row then draws no
   * footer.
   */
  api?: ToolWireApi | undefined
  /** Session the footer's reads authorize through; absent with `api` draws no footer either. */
  sessionId?: SessionId | undefined
}

export function GenericToolCard({
  toolName, block, cwd, openFile, inspect, loadModelImage, t, tTool, maskText, withoutSummary, api, sessionId,
}: GenericToolCardProps) {
  const model = toolRowModel(toolName, block, cwd, maskText)
  const terminal = terminalCardModel(block, cwd, maskText)
  const read = readCardModel(block, cwd, maskText)
  const diff = diffCardModel(block, maskText)
  const search = searchCardModel(block, maskText)
  const web = webCardModel(block, maskText)
  // A failing exit status is the terminal card's own error signal (the call
  // itself settles isError:false), surfaced as the row's red state dot.
  const state = model.state === 'ok' && terminal !== null && terminalFailed(terminal)
    ? 'error'
    : model.state
  const singleFile = model.filePath !== undefined
  // A terminal result that an artifact took over keeps a complete-output
  // footer under its card. The generic row reads the job mirror nowhere, so
  // the truncation bar belongs to the keyed bash row alone.
  const footer = terminal?.artifact !== undefined && api !== undefined && sessionId !== undefined
    ? (
      <TerminalFooters
        artifact={terminal.artifact}
        truncatedPaths={[]}
        jobId={undefined}
        api={api}
        sessionId={sessionId}
        title={terminal.card.command}
        t={t}
        tTool={tTool}
      />
    )
    : undefined
  return (
    <ToolRow
      t={t}
      variant={model.variant}
      toolName={toolName}
      icon={VARIANT_ICONS[model.variant]}
      title={model.title}
      // A terminal presenter's description is the contract's above-card text, so
      // it outranks the args-derived summary here exactly as it does in BashRow;
      // a search result view's replacement title outranks it the same way.
      summary={withoutSummary ? '' : terminal?.description ?? search?.title ?? model.summary}
      // Single-file tools never expose an args body — the path link is the only
      // args interaction. A card is not an args body: a read/write/edit row is
      // single-file AND carries a card, so the card expands under the path link.
      body={singleFile ? null : model.body}
      output={model.output}
      images={model.images}
      loadModelImage={loadModelImage}
      errorSummary={model.errorSummary}
      terminal={terminal}
      diff={diff}
      read={read}
      search={search}
      web={web}
      state={state}
      preparingLabel={state === 'preparing' ? tTool('row.preparing') : undefined}
      filePath={model.filePath}
      onOpenFile={singleFile ? openFile : undefined}
      inspect={inspect}
      footer={footer}
    />
  )
}
