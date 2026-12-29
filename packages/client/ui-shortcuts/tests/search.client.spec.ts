import { describe, expect, it } from 'vitest'
import { filterShortcuts } from '../src/client/search.ts'
import type { ShortcutRow } from '../src/client/search.ts'

const rows: readonly ShortcutRow[] = [
  { id: 'session.search', label: '搜索会话', names: { zh: '搜索会话', en: 'Search sessions' }, keys: ['Alt', '+', 'Shift', '+', 'K'] },
  { id: 'shortcuts.open', label: '打开快捷键速查', names: { zh: '打开快捷键速查', en: 'Open shortcut cheat sheet' }, keys: ['Ctrl', '+', '/'] },
  { id: 'terminal.toggle', label: '打开或收起终端', names: { zh: '打开或收起终端', en: 'Toggle terminal' }, keys: ['Ctrl', '+', '`'] },
  { id: 'input.send', label: '发送', names: { zh: '发送', en: 'Send' }, keys: ['Enter'] },
  { id: 'linux.none', label: '未绑定', names: { zh: '未绑定', en: 'Unbound here' }, keys: [] },
]

describe('shortcut cheat-sheet search', () => {
  it('lists every row for a blank query', () => {
    expect(filterShortcuts(rows, '')).toEqual(rows)
    expect(filterShortcuts(rows, '   ')).toEqual(rows)
  })

  it('matches the Chinese or English action name case-insensitively', () => {
    expect(filterShortcuts(rows, '搜索').map(row => row.id)).toEqual(['session.search'])
    expect(filterShortcuts(rows, 'SHORTCUT').map(row => row.id)).toEqual(['shortcuts.open'])
    expect(filterShortcuts(rows, 'toggle Terminal').map(row => row.id)).toEqual(['terminal.toggle'])
  })

  it('matches keycaps with or without separators and with every term present', () => {
    expect(filterShortcuts(rows, 'alt+shift+k').map(row => row.id)).toEqual(['session.search'])
    expect(filterShortcuts(rows, 'altshiftk').map(row => row.id)).toEqual(['session.search'])
    expect(filterShortcuts(rows, 'Ctrl').map(row => row.id)).toEqual(['shortcuts.open', 'terminal.toggle'])
    expect(filterShortcuts(rows, 'alt 搜索').map(row => row.id)).toEqual(['session.search'])
    expect(filterShortcuts(rows, 'Enter').map(row => row.id)).toEqual(['input.send'])
  })

  it('returns nothing when no row satisfies the query', () => {
    expect(filterShortcuts(rows, 'F13')).toEqual([])
  })
})
