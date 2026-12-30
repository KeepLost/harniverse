/** Searchable read-only listing of the shortcuts in effect on this device. */
import { Fragment, useMemo } from 'react'
import { IconCloseOutline16, IconSearchOutline16, Input, Modal, ShortcutKeys } from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, InjectFace, PropsLocale, PropsStore, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { ShortcutCatalogEntry, ShortcutFixedEntry, ShortcutPlatform, ShortcutRuntime } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { createShortcutsStore } from './store.ts'
import { filterShortcuts } from './search.ts'
import type { ShortcutRow } from './search.ts'
import css from './ShortcutSheet.module.css'

/** Catalog and device facts delivered through renderer-bound hooks. */
export interface ShortcutSheetInjected {
  platform: ShortcutPlatform
  runtime: ShortcutRuntime
  hooks: {
    catalog: HostObservable<readonly ShortcutCatalogEntry[]>
    fixedCatalog: HostObservable<readonly ShortcutFixedEntry[]>
  }
}

type Props = PropsRuntime<'shell.overlay'> & PropsStore<ReturnType<typeof createShortcutsStore>>
  & InjectFace<ShortcutSheetInjected> & PropsLocale<'shortcuts'>

/** One catalog row with the section it belongs to. */
type SheetRow = ShortcutRow & { readonly group: ShortcutCatalogEntry['group'] }

/**
 * Render the cheat-sheet modal: a search field over action names and keycaps, then one section per group.
 * @param props - open and query state, the effective catalogs, the device facts, and localized copy.
 * @returns the modal, or null while closed.
 */
export function ShortcutSheet({ useStore, actions, useCatalog, useFixedCatalog, platform, runtime, t }: Props) {
  const { open, query } = useStore(state => state)
  const catalog = useCatalog(state => state)
  const fixedCatalog = useFixedCatalog(state => state)
  const rows = useMemo(() => filterShortcuts<SheetRow>([
    ...catalog.map(row => ({ ...row, group: row.group })),
    ...fixedCatalog.map(row => ({ ...row, group: row.group })),
  ], query), [catalog, fixedCatalog, query])
  return (
    <Modal open={open} onClose={() => { actions.close() }} title={t('title')} headless shortcutModal="shortcuts"
      className={css.dialog as string}>
      <div className={css.contents}>
        <div className={css.top} data-shortcut-sheet-top="">
          <header className={css.header}>
            <div className={css.heading}>
              <h2 className={css.title}>{t('title')}</h2>
              <p className={css.subtitle}>{t('platform', { platform: t(`platform.${platform}`), client: t(`runtime.${runtime}`) })}</p>
            </div>
            <button type="button" className={css.close} aria-label={t('close')} onClick={() => { actions.close() }}>
              <IconCloseOutline16 size={14} />
            </button>
          </header>
          <Input className={css.search} data-modal-autofocus type="search" aria-label={t('search')} placeholder={t('search')}
            icon={<IconSearchOutline16 size={14} />} value={query} onChange={(event) => { actions.search(event.target.value) }} />
        </div>
        <div className={css.list}>
          {rows.length === 0 && <p className={css.empty} role="status">{t('empty')}</p>}
          {rows.map((row, index) => (
            <Fragment key={row.id}>
              {(index === 0 || rows.at(index - 1)?.group !== row.group) && <h3 className={css.group}>{t(`group.${row.group}`)}</h3>}
              <div className={css.row} role="listitem">
                <span className={css.label}>{row.label}</span>
                {row.keys.length === 0
                  ? <span className={css.unbound}>{t('unbound')}</span>
                  : <ShortcutKeys keys={row.keys} variant="tooltip" />}
              </div>
            </Fragment>
          ))}
        </div>
      </div>
    </Modal>
  )
}
