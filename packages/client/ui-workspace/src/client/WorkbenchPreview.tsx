/** The document view's surface: document tabs over one rendered document (WorkbenchPreview.module.css owns the geometry). */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import {
  CodeBlock, IconCloseOutline16, IconFolderOpen16, IconRightUpOutline16, MarkdownText,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PreviewDocumentOwnerProps, WorkspaceDocumentProps } from './contract/slots.ts'
import { splitFrontMatter } from './front-matter.ts'
import type { WorkbenchPreviewMode, WorkbenchTab } from './stores.ts'
import { parseCsvPreview } from './preview-kind.ts'
import { focusTargetForPath } from './workbench-focus.ts'
import { isAbsolutePath } from './workbench-tab.ts'
import css from './WorkbenchPreview.module.css'

type WorkbenchTranslate = WorkspaceDocumentProps['t']

const FOCUSABLE_SELECTOR = 'iframe, button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])'

function visibleFocusableDescendants(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => {
    let current: HTMLElement | null = element
    while (current !== null) {
      if (current.hidden || current.hasAttribute('inert') || current.getAttribute('aria-hidden') === 'true') return false
      const style = window.getComputedStyle(current)
      if (style.display === 'none' || style.visibility === 'hidden') return false
      if (current === root) break
      current = current.parentElement
    }
    return true
  })
}

function canRestoreFocus(element: HTMLElement): boolean {
  if (!element.isConnected || !element.matches(FOCUSABLE_SELECTOR)) return false
  let current: HTMLElement | null = element
  while (current !== null) {
    if (current.hidden || current.hasAttribute('inert') || current.getAttribute('aria-hidden') === 'true') return false
    const style = window.getComputedStyle(current)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    current = current.parentElement
  }
  return true
}

interface ObjectUrlState {
  tabId: string
  dataBase64: string
  mediaType: string
  url: string
}

function useObjectUrl(tab: WorkbenchTab | undefined): ObjectUrlState | undefined {
  const [state, setState] = useState<ObjectUrlState>()
  useEffect(() => {
    if (tab?.dataBase64 === undefined || tab.mediaType === undefined || typeof URL.createObjectURL !== 'function') {
      setState(undefined)
      return
    }
    let binary: string
    try {
      binary = atob(tab.dataBase64)
    } catch {
      setState(undefined)
      return
    }
    const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
    const next = URL.createObjectURL(new Blob([bytes], { type: tab.mediaType }))
    setState({ tabId: tab.id, dataBase64: tab.dataBase64, mediaType: tab.mediaType, url: next })
    return () => { URL.revokeObjectURL(next) }
  }, [tab?.dataBase64, tab?.id, tab?.mediaType])
  return state
}

/** Delimited-table family the bounded preview renders (delimiter and copy derive from it). */
export type CsvFamily = 'csv' | 'tsv'

/** Package-internal bounded delimited (CSV/TSV) presentation, exported for direct component accounting. */
export function CsvTable({ content, family, t }: { content: string; family: CsvFamily; t: WorkbenchTranslate }) {
  const parsed = parseCsvPreview(content, undefined, undefined, family === 'tsv' ? '\t' : ',')
  const [header, ...body] = parsed.rows
  if (header === undefined) {
    return <div className={css.emptyPreview}>{t('workbench.tableEmpty', { format: family.toUpperCase() })}</div>
  }
  return (
    <div className={css.csvWrap}>
      <table className={css.csvTable}>
        <thead><tr>{header.map((cell, index) => <th key={index}>{cell}</th>)}</tr></thead>
        <tbody>{body.map((row, rowIndex) => (
          <tr key={rowIndex}>{row.map((cell, columnIndex) => <td key={columnIndex}>{cell}</td>)}</tr>
        ))}</tbody>
      </table>
      {parsed.truncated && <div className={css.previewNotice}>{t('workbench.csvTruncated')}</div>}
    </div>
  )
}

/** Package-internal unified-diff presentation, exported for direct component accounting. */
export function DiffPreview({ content }: { content: string }) {
  return (
    <pre className={css.diffPreview}>
      {content.split('\n').map((line, index) => {
        const kind = line.startsWith('+++') || line.startsWith('---')
          ? 'header'
          : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'delete' : line.startsWith('@@') ? 'range' : undefined
        return <span key={index} data-kind={kind}>{line}{'\n'}</span>
      })}
    </pre>
  )
}

/**
 * One front matter value in GitHub's YAML shape: a mapping is a table headed
 * by its keys above a row of values, a list is a one-row table of its items,
 * and a scalar is its text (an empty cell when null).
 */
function FrontMatterValue({ value }: { value: unknown }): ReactNode {
  if (Array.isArray(value)) {
    const items = value as unknown[]
    return (
      <table>
        <tbody><tr>{items.map((item, index) => <td key={index}><FrontMatterValue value={item} /></td>)}</tr></tbody>
      </table>
    )
  }
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value !== 'object' || value === null) return ''
  const entries = Object.entries(value as Record<string, unknown>)
  return (
    <table>
      <thead><tr>{entries.map(([key]) => <th key={key} scope="col">{key}</th>)}</tr></thead>
      <tbody><tr>{entries.map(([key, item]) => <td key={key}><FrontMatterValue value={item} /></td>)}</tr></tbody>
    </table>
  )
}

/** A Markdown document's YAML front matter as GitHub's file view shows it: one row per key, above the body. */
function FrontMatterTable({ data }: { data: Record<string, unknown> }) {
  return (
    <table className={css.frontMatterTable}>
      <tbody>
        {Object.entries(data).map(([key, value]) => (
          <tr key={key}>
            <th scope="row">{key}</th>
            <td><div className={css.frontMatterValue}><FrontMatterValue value={value} /></div></td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** One Markdown document: its YAML front matter table, when it has one, above the rendered body. */
function MarkdownPreview({ content }: { content: string }) {
  const frontMatter = useMemo(() => splitFrontMatter(content), [content])
  return (
    <article className={css.markdownPreview}>
      {frontMatter !== undefined && <FrontMatterTable data={frontMatter.data} />}
      <MarkdownText text={frontMatter === undefined ? content : frontMatter.body} />
    </article>
  )
}

/** Edge kept around the active chip so it does not sit flush against the strip's clip edge. */
const STRIP_EDGE_INSET = 8

/** Move the strip to `left` at once, overriding the stylesheet's smooth `scroll-behavior` for this one call. */
function jumpStripTo(element: HTMLElement, left: number): void {
  element.style.scrollBehavior = 'auto'
  element.scrollTo({ left })
  element.style.removeProperty('scroll-behavior')
}

/**
 * Left offset that brings `chip` fully into `strip`'s view, clamped to the
 * scrollable range; the strip's own offset while the chip is already in view.
 */
function activeChipScrollTarget(strip: HTMLElement, chip: HTMLElement): number {
  const visibleStart = strip.scrollLeft + STRIP_EDGE_INSET
  const visibleEnd = strip.scrollLeft + strip.clientWidth - STRIP_EDGE_INSET
  let left = strip.scrollLeft
  if (chip.offsetLeft < visibleStart) left = chip.offsetLeft - STRIP_EDGE_INSET
  else if (chip.offsetLeft + chip.offsetWidth > visibleEnd) left = chip.offsetLeft + chip.offsetWidth + STRIP_EDGE_INSET - strip.clientWidth
  return Math.max(0, Math.min(left, strip.scrollWidth - strip.clientWidth))
}

/**
 * Bring the active tab's chip into the strip's view whenever the active tab or
 * the row of tabs changes: a chip past the strip's edge scrolls to it on the
 * stylesheet's glide; one already in view moves nothing. A newly mounted strip
 * jumps straight to its chip, so it never glides in from the row's start.
 */
function useActiveTabInView(
  strip: RefObject<HTMLDivElement | null>,
  tabs: readonly WorkbenchTab[],
  activeTabId: string | null,
): void {
  const placed = useRef(false)
  useLayoutEffect(() => {
    const element = strip.current
    /* v8 ignore next -- the strip div is rendered unconditionally with the preview. */
    if (element === null) return
    const chip = element.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    if (chip === null) return
    const first = !placed.current
    placed.current = true
    const target = activeChipScrollTarget(element, chip)
    if (target === element.scrollLeft) return
    if (first) jumpStripTo(element, target)
    else element.scrollTo({ left: target })
  }, [strip, tabs, activeTabId])
}

/** Package-internal document-tab presentation, exported for direct component accounting. */
export function TabStrip(props: {
  tabs: WorkbenchTab[]
  activeTabId: string | null
  onSelect: (id: string) => void
  onClose: (id: string) => void
  t: WorkbenchTranslate
}) {
  const strip = useRef<HTMLDivElement | null>(null)
  useActiveTabInView(strip, props.tabs, props.activeTabId)
  return (
    <div ref={strip} className={css.tabStrip} role="tablist" tabIndex={-1} aria-label={props.t('workbench.tabsAria')}>
      {props.tabs.map((tab, index) => (
        <div
          key={tab.id}
          className={css.documentTab}
          data-active={props.activeTabId === tab.id || undefined}
        >
          <button
            type="button"
            id={`workspace-workbench-tab-${encodeURIComponent(tab.id)}`}
            role="tab"
            aria-controls="workspace-workbench-panel"
            aria-selected={props.activeTabId === tab.id}
            tabIndex={props.activeTabId === tab.id ? 0 : -1}
            className={css.tabSelect}
            onClick={() => { props.onSelect(tab.id) }}
            onKeyDown={(event) => {
              let next = index
              if (event.key === 'ArrowLeft') next = (index + props.tabs.length - 1) % props.tabs.length
              else if (event.key === 'ArrowRight') next = (index + 1) % props.tabs.length
              else if (event.key === 'Home') next = 0
              else if (event.key === 'End') next = props.tabs.length - 1
              else return
              event.preventDefault()
              const nextTab = props.tabs[next]
              /* v8 ignore next -- navigation derives an in-range index from the rendered non-empty tab list. */
              if (nextTab === undefined) throw new Error('tab navigation produced an invalid index')
              props.onSelect(nextTab.id)
              event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus()
            }}
          >
            <span>{tab.title}</span>
            {tab.loading && <span className={css.loadingDot} aria-label={props.t('workbench.tabLoading')} />}
          </button>
          <button
            type="button"
            aria-label={props.t('workbench.tabClose', { name: tab.title })}
            className={css.tabClose}
            onClick={(event) => {
              const tablist = event.currentTarget.closest<HTMLElement>('[role="tablist"]') as HTMLElement
              const active = props.activeTabId === tab.id
              const nextIndex = active ? Math.min(index, props.tabs.length - 2) : -1
              props.onClose(tab.id)
              queueMicrotask(() => {
                if (nextIndex >= 0) tablist.querySelectorAll<HTMLElement>('[role="tab"]')[nextIndex]?.focus()
                else if (!active) tablist.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()
                else {
                  const currentTablist = tablist.parentElement?.querySelector<HTMLElement>('[role="tablist"]')
                  if (currentTablist?.isConnected === true && currentTablist.closest('[inert]') === null) currentTablist.focus()
                }
              })
            }}
          ><IconCloseOutline16 size={12} /></button>
        </div>
      ))}
    </div>
  )
}

/** Encodings offered by the "reopen with encoding" selector, iconv names as values. */
const REOPEN_ENCODINGS: readonly { value: string; label: string }[] = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'gb18030', label: 'GB18030 / GBK' },
  { value: 'big5', label: 'Big5' },
  { value: 'shiftjis', label: 'Shift_JIS' },
  { value: 'eucjp', label: 'EUC-JP' },
  { value: 'cp949', label: 'EUC-KR' },
  { value: 'windows-1251', label: 'Windows-1251' },
  { value: 'windows-1252', label: 'Windows-1252' },
]

/** Preview families an editing occupant may take over; every other family stays read-only. */
const EDITABLE_KINDS: ReadonlySet<WorkbenchTab['kind']> = new Set(['markdown', 'html', 'code', 'text', 'csv', 'tsv'])

/** Editor-occupant wiring the preview threads from its entry's renderSlot seat. */
export interface EditorSeat {
  /** Workspace owning the previewed documents. */
  workspaceId: string
  /** Render the preview-document occupant for one document, or null while the hole is empty. */
  render: (owner: PreviewDocumentOwnerProps) => ReactNode
  /** Whether a document holds unsaved edits (the preview then shows the saved version with a notice). */
  isDirty: (path: string) => boolean
  /** Report a document's dirty fact; the entry confirms before closing a dirty document. */
  onDirtyChange: (path: string, dirty: boolean) => void
  /** The occupant saved a document; the entry re-reads it so the preview shows the saved text. */
  onSaved: (path: string) => void
  /** The occupant requested the preview to close after its own Escape handling; a dirty document confirms first. */
  onRequestClose: (path: string, title: string) => void
}

/**
 * Package-internal preview dispatcher, exported for direct component
 * accounting. An editable family shows its rendered preview unless the owner's
 * mode selects the editor seat; the header toggle appears exactly while that
 * choice exists.
 */
export function FilePreview({ tab, onDismiss, t, onFrameLoad, onOpenExternal, onReopenEncoding, editor, mode = 'preview', onModeChange }: {
  tab: WorkbenchTab | undefined
  onDismiss: () => void
  t: WorkbenchTranslate
  onFrameLoad?: (frame: HTMLIFrameElement) => void
  /** Open the previewed file with the Host's default application; absent hides the action. */
  onOpenExternal?: () => void
  /** Re-read the previewed file with an explicit encoding (`undefined` re-detects); text tabs only. */
  onReopenEncoding?: (encoding: string | undefined) => void
  /** Editor-occupant wiring; absent keeps every family on its read-only renderer. */
  editor?: EditorSeat
  /** Surface the tab shows while editor-eligible; absent means its rendered preview. */
  mode?: WorkbenchPreviewMode | undefined
  /** Switch the tab's surface; absent hides the Preview / Edit toggle and keeps the preview. */
  onModeChange?: (mode: WorkbenchPreviewMode) => void
}) {
  const objectUrlState = useObjectUrl(tab)
  const objectUrl = objectUrlState !== undefined && tab !== undefined
    && objectUrlState.tabId === tab.id
    && objectUrlState.dataBase64 === tab.dataBase64
    && objectUrlState.mediaType === tab.mediaType
    ? objectUrlState.url
    : undefined
  if (tab === undefined) {
    return (
      <div className={css.emptyPreview}>
        <div className={css.emptyMark}>W</div>
        <strong>{t('workbench.previewEmptyTitle')}</strong>
        <span>{t('workbench.previewEmptyDescription')}</span>
      </div>
    )
  }
  // The Preview / Edit toggle exists only where an occupant could take the
  // document: the editor saves inside the Workspace, so a document outside
  // it stays in Preview, and so does an explicit-encoding re-open because
  // the editor cannot reproduce its bytes.
  const editable = editor !== undefined && onModeChange !== undefined && tab.content !== undefined
    && EDITABLE_KINDS.has(tab.kind) && tab.truncated !== true && !isAbsolutePath(tab.path)
  const explicit = tab.encodingSource === 'explicit'
  const editing = editable && mode === 'edit' && !explicit
  let body
  if (tab.loading) body = <div className={css.emptyPreview}>{t('workbench.previewReading', { name: tab.title })}</div>
  else if (tab.error !== undefined) body = <div className={css.previewError}>{tab.error}</div>
  else if (tab.content === undefined && objectUrl === undefined) body = <div className={css.emptyPreview}>{t('workbench.previewUnavailable')}</div>
  else {
    const content = tab.content as string
    const editorNode = editing
      ? editor.render({
        workspaceId: editor.workspaceId as PreviewDocumentOwnerProps['workspaceId'],
        path: tab.path,
        // EDITABLE_KINDS gated the render; the cast only satisfies the union.
        kind: tab.kind as PreviewDocumentOwnerProps['kind'],
        ...(tab.language === undefined ? {} : { language: tab.language }),
        active: true,
        onDirtyChange: (dirty) => { editor.onDirtyChange(tab.path, dirty) },
        onSaved: () => { editor.onSaved(tab.path) },
        onRequestClose: () => { editor.onRequestClose(tab.path, tab.title) },
      })
      : null
    if (editorNode != null) body = editorNode
    else switch (tab.kind) {
      case 'markdown': body = <MarkdownPreview content={content} />; break
      case 'html': body = <iframe className={css.htmlPreview} title={tab.title} sandbox="allow-same-origin" referrerPolicy="no-referrer" srcDoc={content} onLoad={event => onFrameLoad?.(event.currentTarget)} />; break
      case 'code': body = <div className={css.codePreview}><CodeBlock code={content} lang={tab.language} /></div>; break
      case 'text': body = <pre className={css.textPreview}>{tab.content}</pre>; break
      case 'csv': body = <CsvTable content={content} family="csv" t={t} />; break
      case 'tsv': body = <CsvTable content={content} family="tsv" t={t} />; break
      case 'diff': body = <DiffPreview content={content} />; break
      case 'image': body = <div className={css.imagePreview}><img src={objectUrl} alt={tab.title} /></div>; break
      case 'pdf': body = <iframe className={css.pdfPreview} title={tab.title} sandbox="allow-same-origin" src={objectUrl} onLoad={event => onFrameLoad?.(event.currentTarget)} />; break
    }
  }
  const surface = (
    <div
      id="workspace-workbench-panel"
      className={css.previewPane}
      role="tabpanel"
      aria-labelledby={`workspace-workbench-tab-${encodeURIComponent(tab.id)}`}
    >
      <div className={css.previewHeader}>
        {/* Right-to-left ellipsis keeps the filename visible on a long path;
            the bidi isolate stops the base direction from reordering it. */}
        <span className={css.previewPath} title={tab.path}>&#8296;{tab.path}&#8297;</span>
        {editable && (
          <div className={css.modeToggle} role="group" aria-label={t('workbench.modeAria')}>
            <button
              type="button"
              data-active={!editing || undefined}
              aria-pressed={!editing}
              onClick={() => { onModeChange('preview') }}
            >
              {t('workbench.modePreview')}
            </button>
            <button
              type="button"
              data-active={editing || undefined}
              aria-pressed={editing}
              disabled={explicit}
              title={explicit ? t('workbench.editorUnavailableExplicit') : undefined}
              onClick={() => { onModeChange('edit') }}
            >
              {t('workbench.modeEdit')}
            </button>
          </div>
        )}
        {onOpenExternal !== undefined && tab.error === undefined && (
          <button
            type="button"
            className={css.closeButton}
            aria-label={t('workbench.previewOpenExternal')}
            onClick={onOpenExternal}
          >
            <IconRightUpOutline16 />
          </button>
        )}
        <button type="button" className={css.closeButton} aria-label={t('workbench.previewClose')} onClick={onDismiss}>
          <IconCloseOutline16 />
        </button>
      </div>
      {editable && !editing && editor.isDirty(tab.path) && (
        <div className={css.staleNotice} role="status">{t('workbench.previewStale')}</div>
      )}
      <div className={css.previewBody}>{body}</div>
      {tab.truncated && <div className={css.previewNotice}>{t('workbench.previewTruncated')}</div>}
      {/* The document facts sit on a status line under the body, where they
          never compete with the path for the header's width. */}
      {(tab.encoding !== undefined || onReopenEncoding !== undefined || tab.bytes !== undefined) && (
        <div className={css.statusLine}>
          {tab.encoding !== undefined && (
            <small>
              {t('workbench.encodingLabel')}: {tab.encoding}
              {tab.bom ? ' · BOM' : ''} · {tab.eol}
            </small>
          )}
          {onReopenEncoding !== undefined && (
            <select
              className={css.encodingSelect}
              aria-label={t('workbench.encodingReopen')}
              value={tab.encodingSource === 'explicit' ? tab.encoding : ''}
              onChange={(event) => {
                onReopenEncoding(event.currentTarget.value === '' ? undefined : event.currentTarget.value)
              }}
            >
              <option value="">{t('workbench.encodingAuto')}</option>
              {REOPEN_ENCODINGS.map(entry => (
                <option key={entry.value} value={entry.value}>{entry.label}</option>
              ))}
            </select>
          )}
          {tab.bytes !== undefined && <small>{tab.bytes.toLocaleString()} B</small>}
        </div>
      )}
    </div>
  )
  return surface
}

/** The document surface: tab strip over one rendered document. */
export function WorkbenchPreview(props: {
  tabs: WorkbenchTab[]
  activeTabId: string | null
  /** Workspace-relative path of the opener row, so focus can return to it after a dismiss. */
  focusReturnPath?: string
  /** Open the previewed file with the Host's default application; absent hides the action. */
  onOpenExternal?: () => void
  /** Whether the workbench column shows beside the document view; with the toggle it seats the strip's leading control. */
  workbenchOpen?: boolean
  /** Show or hide the workbench column; absent renders no toggle. */
  onToggleWorkbench?: () => void
  t: WorkbenchTranslate
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onDismiss: () => void
  /** Re-read the active file tab with an explicit encoding; absent hides the selector. */
  onReopenEncoding?: (path: string, encoding: string | undefined) => void
  /** Editor-occupant wiring; absent keeps every family on its read-only renderer. */
  editor?: EditorSeat
  /** Surface the active tab shows; absent means its rendered preview. */
  mode?: WorkbenchPreviewMode | undefined
  /** Switch one tab's surface; absent hides the Preview / Edit toggle. */
  onModeChange?: (tabId: string, mode: WorkbenchPreviewMode) => void
}) {
  const ref = useRef<HTMLDivElement | null>(null)
  const restoreFocus = useRef<HTMLElement | null>(null)
  const frameCleanups = useRef(new Map<HTMLIFrameElement, () => void>())
  const onDismiss = useRef(props.onDismiss)
  onDismiss.current = props.onDismiss
  // The opener row is read when the surface mounts and unmounts; a later
  // tab switch must not re-run the hand-off.
  const returnPath = useRef(props.focusReturnPath)
  returnPath.current = props.focusReturnPath
  const activeTab = props.tabs.find(tab => tab.id === props.activeTabId)
  const clearFrameListeners = (): void => {
    for (const cleanup of frameCleanups.current.values()) cleanup()
    frameCleanups.current.clear()
  }
  const bindFrame = (frame: HTMLIFrameElement): void => {
    if (ref.current?.contains(frame) !== true) return
    frameCleanups.current.get(frame)?.()
    try {
      const contentWindow = frame.contentWindow
      if (contentWindow === null) return
      const onFrameKeyDown = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        event.stopImmediatePropagation()
        onDismiss.current()
      }
      contentWindow.addEventListener('keydown', onFrameKeyDown, true)
      frameCleanups.current.set(frame, () => { contentWindow.removeEventListener('keydown', onFrameKeyDown, true) })
    } catch {
      // Opaque sandboxed frames remain parent-level focus targets but cannot
      // accept a listener from the outer document.
      return
    }
  }
  useEffect(() => clearFrameListeners, [
    activeTab?.content, activeTab?.dataBase64, activeTab?.error, activeTab?.id,
    activeTab?.kind, activeTab?.loading, activeTab?.mediaType, props.mode,
  ])
  useEffect(() => {
    const panel = ref.current
    /* v8 ignore next -- the surface div is attached whenever this mounted component's effect runs. */
    if (panel === null) return
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    restoreFocus.current = (returnPath.current === undefined ? null : focusTargetForPath(returnPath.current))
      ?? (active !== null && !panel.contains(active) ? active : null)
    // The surface is new to the document, so focus always lands on its
    // selected tab (the strip's own chip), never on a control it carried over.
    const focusable = visibleFocusableDescendants(panel)
    const selected = panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
    const first = selected !== null && focusable.includes(selected) ? selected : focusable[0]
    ;(first ?? panel).focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // The preview-document occupant owns Escape while focus is inside it
      // (its search panel, multi-cursor dismissal, its own close request);
      // the event reaches the occupant's keymap only when this capture
      // listener lets it pass. The workbench tree's inline create input has
      // the same ownership while it exists.
      if (event.target instanceof Element && event.target.closest('[data-workspace-editor], [data-workbench-create]') !== null) return
      event.preventDefault()
      // Stop the frame's own Escape listeners from also acting on the key.
      event.stopImmediatePropagation()
      onDismiss.current()
    }
    // Capture at Window so this runs before the shell drawer's Document
    // listener even when the preview opens after that drawer mounted.
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      const target = restoreFocus.current
      restoreFocus.current = null
      if (target !== null && canRestoreFocus(target)) target.focus()
      else if (target !== null && target.isConnected && returnPath.current !== undefined && target.closest('[inert]') === null) {
        // The opener row is mounted but not focusable yet (its directory is
        // collapsed or loading): leave focus where it is rather than jump.
      } else if (target !== null || (document.activeElement instanceof HTMLElement && panel.contains(document.activeElement))) {
        visibleFocusableDescendants(document.body).find(element => !panel.contains(element))?.focus()
      }
    }
  }, [])
  return (
    <div
      ref={ref}
      data-preview-host
      className={css.host}
      role="region"
      aria-label={props.t('workbench.previewAria')}
      tabIndex={-1}
    >
      <div className={css.stripRow}>
        {props.onToggleWorkbench !== undefined && (
          <button
            type="button"
            className={css.treeToggle}
            aria-label={props.t('workbench.treeToggle')}
            aria-pressed={props.workbenchOpen === true}
            title={props.t('workbench.treeToggle')}
            onClick={props.onToggleWorkbench}
          >
            <IconFolderOpen16 />
          </button>
        )}
        <TabStrip
          tabs={props.tabs}
          activeTabId={props.activeTabId}
          t={props.t}
          onSelect={props.onSelect}
          onClose={props.onClose}
        />
      </div>
      <FilePreview
        tab={activeTab}
        t={props.t}
        onDismiss={props.onDismiss}
        onFrameLoad={bindFrame}
        mode={props.mode}
        {...(props.editor === undefined ? {} : { editor: props.editor })}
        {...(props.onModeChange === undefined || activeTab === undefined ? {} : {
          onModeChange: (mode: WorkbenchPreviewMode) => { props.onModeChange?.(activeTab.id, mode) },
        })}
        {...(props.onOpenExternal === undefined ? {} : { onOpenExternal: props.onOpenExternal })}
        {...(props.onReopenEncoding === undefined || activeTab === undefined ? {} : {
          onReopenEncoding: (encoding: string | undefined) => { props.onReopenEncoding?.(activeTab.path, encoding) },
        })}
      />
    </div>
  )
}
