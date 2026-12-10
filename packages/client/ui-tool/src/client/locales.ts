/**
 * `tool` namespace dictionaries: preparation copy for atomic Tool views, and
 * the titles of a program call's header row. The conversation namespace is
 * frozen to the conversation owner, so the Tool layer's own keys live here and
 * reach views through the owner's `tTool` seat.
 */

/** Dictionary namespace owned by this plugin. */
export const NS = 'tool'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'row.preparing': '正在准备调用',
  'tool.preparing.content': '正在准备内容 {kilobytes}KB',
  'tool.title.generic': '工具调用',
  'tool.activity.read': '读取文件',
  'tool.activity.search': '查找文本',
  'tool.activity.edit': '编辑文件',
  'tool.activity.commands': '运行命令',
  'tool.activity.web': '联网',
  'tool.activity.agents': '子智能体',
  'tool.activity.plan': '计划',
  'tool.activity.questions': '提问',
  'tool.activity.tasks': '管理任务',
  'tool.activity.sessions': '管理会话',
  'tool.activity.skills': '加载技能',
  'tool.activity.deliverables': '交付文件',
  'tool.activity.plugins': '管理插件',
  'tool.activity.workflows': '工作流',
  'tool.row.subCallsOmitted': '显示更多（已折叠 {count} 项）',
} satisfies Record<string, string>

/** The tool namespace key union. */
export type ToolKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'row.preparing': 'Preparing tool call',
  'tool.preparing.content': 'Preparing content {kilobytes}KB',
  'tool.title.generic': 'Tool call',
  'tool.activity.read': 'Read file',
  'tool.activity.search': 'Find text',
  'tool.activity.edit': 'Edit file',
  'tool.activity.commands': 'Run command',
  'tool.activity.web': 'Web',
  'tool.activity.agents': 'Subagent',
  'tool.activity.plan': 'Plan',
  'tool.activity.questions': 'Ask question',
  'tool.activity.tasks': 'Manage tasks',
  'tool.activity.sessions': 'Manage sessions',
  'tool.activity.skills': 'Load skill',
  'tool.activity.deliverables': 'Present file',
  'tool.activity.plugins': 'Manage plugin',
  'tool.activity.workflows': 'Workflow',
  'tool.row.subCallsOmitted': 'Show more ({count} hidden)',
} satisfies Record<ToolKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Atomic Tool view preparation copy and program call header titles. */
    tool: ToolKey
  }
}
