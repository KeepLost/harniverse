/** `deliverables` namespace dictionaries. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'deliverables'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'produced.label': '产物',
  'produced.moreOne': '+ 1 个文件',
  'produced.more': '+ {count} 个文件',
  'produced.open': '打开 {name}',
  'produced.showInFolder': '在文件夹中显示',
  'presented.label': '交付',
  'presented.open': '打开 {name}',
  'edits.summary': '编辑 {edits} 次 · {files} 个文件',
  'edits.partial': '本轮较早的记录未加载，文件修改统计不完整',
  'edits.count': '{count} 次',
  'edits.locate': '定位到 {name} 的第 {index} 次编辑',
  'edits.more': '更多编辑（{count}）',
  'edits.moreFiles': '更多文件（{count}）',
  'edits.unlocated': '这次编辑不在当前视图中',
}

/** English dictionary (same key set). */
export const en: Record<DeliverablesKey, string> = {
  'produced.label': 'Produced',
  'produced.moreOne': '+ 1 file',
  'produced.more': '+ {count} files',
  'produced.open': 'Open {name}',
  'produced.showInFolder': 'Show in folder',
  'presented.label': 'Presented',
  'presented.open': 'Open {name}',
  'edits.summary': 'Edits: {edits} · Files: {files}',
  'edits.partial': 'Earlier records of this turn are not loaded; the edit summary is incomplete',
  'edits.count': '× {count}',
  'edits.locate': 'Locate edit {index} of {name}',
  'edits.more': 'More edits ({count})',
  'edits.moreFiles': 'More files ({count})',
  'edits.unlocated': 'That edit is not in the current view',
}

/** Union of this namespace's dictionary keys. */
export type DeliverablesKey = keyof typeof zh
