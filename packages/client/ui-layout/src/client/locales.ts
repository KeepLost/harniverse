/** Simplified Chinese layout accessibility copy. */
export const zh = {
  'resize.sidebar': '调整侧栏宽度',
  'resize.right': '调整右侧面板宽度',
  'resize.jobs': '调整后台任务栏宽度',
  'drawer.jobs': '后台任务',
  'drawer.details': '会话详情',
  'drawer.workbench': '工作区工作台',
  'sidebar.dismiss': '关闭侧栏遮罩',
  'sidebar.open': '打开侧边栏',
  'shortcut.sidebarToggle': '开关左侧会话栏',
  'shortcut.workbenchToggle': '开关右侧工作台',
} as const

/** English layout accessibility copy. */
export const en: Record<keyof typeof zh, string> = {
  'resize.sidebar': 'Resize sidebar',
  'resize.right': 'Resize right panel',
  'resize.jobs': 'Resize background jobs column',
  'drawer.jobs': 'Background jobs',
  'drawer.details': 'Session details',
  'drawer.workbench': 'Workspace workbench',
  'sidebar.dismiss': 'Dismiss sidebar overlay',
  'sidebar.open': 'Open sidebar',
  'shortcut.sidebarToggle': 'Toggle session sidebar',
  'shortcut.workbenchToggle': 'Toggle workbench',
}

/** Closed key set for the layout locale namespace. */
export type LayoutKey = keyof typeof zh
