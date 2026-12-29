/** `shortcuts` namespace dictionaries. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'shortcuts'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'open': '打开快捷键速查',
  'title': '快捷键',
  'platform': '{platform} · {client}',
  'platform.macos': 'macOS',
  'platform.windows': 'Windows',
  'platform.linux': 'Linux',
  'runtime.web': '网页端',
  'runtime.desktop': '桌面端',
  'search': '搜索操作或按键',
  'close': '关闭',
  'empty': '没有匹配的操作',
  'unbound': '未绑定',
  'group.session': '会话与工作区',
  'group.terminal': '用户终端',
  'group.help': '设置与帮助',
  'group.conversation': '会话操作',
  'group.navigation': '导航',
  'group.management': '会话管理',
  'group.workspace': '工作区与浏览器',
  'group.select': '选择器与常用操作',
  'group.existing': '已有操作',
} as const

/** Dictionary key union. */
export type ShortcutsKey = keyof typeof zh

/** English dictionary. */
export const en: Record<ShortcutsKey, string> = {
  'open': 'Open shortcut cheat sheet',
  'title': 'Keyboard shortcuts',
  'platform': '{platform} · {client}',
  'platform.macos': 'macOS',
  'platform.windows': 'Windows',
  'platform.linux': 'Linux',
  'runtime.web': 'Web',
  'runtime.desktop': 'Desktop',
  'search': 'Search by action or key',
  'close': 'Close',
  'empty': 'No matching action',
  'unbound': 'Unbound',
  'group.session': 'Session and workspace',
  'group.terminal': 'User terminal',
  'group.help': 'Settings and help',
  'group.conversation': 'Session actions',
  'group.navigation': 'Navigation',
  'group.management': 'Session management',
  'group.workspace': 'Workspace and browser',
  'group.select': 'Selectors and common actions',
  'group.existing': 'Existing actions',
}
