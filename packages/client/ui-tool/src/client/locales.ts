/**
 * `tool` namespace dictionaries: preparation copy for atomic Tool views, the
 * titles of a program call's header row, the bash row's command-first chrome
 * (status words, stop, and the complete-output footers), the job_output card,
 * and the terminal card's opt-in controls. The conversation namespace is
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
  'terminal.copyCommand': '复制命令',
  'terminal.commandCopied': '命令已复制',
  'terminal.wrap': '自动换行',
  'terminal.unwrap': '不换行',
  'terminal.searchAria': '搜索输出',
  'terminal.searchPlaceholder': '搜索输出',
  'terminal.searchCount': '{matched} 行匹配',
  'terminal.searchEmpty': '无匹配行',
  'bash.moreLines': '+{count} 行',
  'bash.latest': '最近: {line}',
  'bash.background': '后台',
  'bash.jobFailed': '已失败',
  'bash.stop': '停止',
  'bash.stopConfirm': '确认停止',
  'bash.stopFailed': '停止失败：{message}',
  'bash.outputError': '输出读取失败：{message}',
  'bash.elapsed': '已运行 {duration}',
  'bash.duration': '耗时 {duration}',
  'bash.artifactRetained': '完整结果已保留',
  'bash.outputTruncated': '输出已截断',
  'bash.viewFull': '查看完整',
  'bash.viewFullOutput': '查看完整输出',
  'size.bytes': '{bytes} 字节',
  'jobOutput.readTitle': '读取后台任务输出',
  'jobOutput.extractTitle': '已提取后台任务输出',
  'jobOutput.lines': '{lines} 行',
  'jobOutput.copyPath': '复制路径',
  'jobOutput.pathCopied': '路径已复制',
  'jobOutput.open': '打开',
  'viewer.close': '关闭',
  'viewer.wrap': '自动换行',
  'viewer.unwrap': '不换行',
  'viewer.loadMore': '加载更多',
  'viewer.loading': '加载中…',
  'viewer.error': '加载失败：{message}',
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
  'terminal.copyCommand': 'Copy command',
  'terminal.commandCopied': 'Command copied',
  'terminal.wrap': 'Wrap',
  'terminal.unwrap': 'No wrap',
  'terminal.searchAria': 'Search output',
  'terminal.searchPlaceholder': 'Search output',
  'terminal.searchCount': '{matched} matching lines',
  'terminal.searchEmpty': 'No matching lines',
  'bash.moreLines': '+{count} lines',
  'bash.latest': 'Latest: {line}',
  'bash.background': 'Background',
  'bash.jobFailed': 'Failed',
  'bash.stop': 'Stop',
  'bash.stopConfirm': 'Confirm stop',
  'bash.stopFailed': 'Stop failed: {message}',
  'bash.outputError': 'Failed to read output: {message}',
  'bash.elapsed': 'Running for {duration}',
  'bash.duration': 'Took {duration}',
  'bash.artifactRetained': 'Full result retained',
  'bash.outputTruncated': 'Output truncated',
  'bash.viewFull': 'View full',
  'bash.viewFullOutput': 'View full output',
  'size.bytes': '{bytes} bytes',
  'jobOutput.readTitle': 'Read background job output',
  'jobOutput.extractTitle': 'Extracted background job output',
  'jobOutput.lines': '{lines} lines',
  'jobOutput.copyPath': 'Copy path',
  'jobOutput.pathCopied': 'Path copied',
  'jobOutput.open': 'Open',
  'viewer.close': 'Close',
  'viewer.wrap': 'Wrap',
  'viewer.unwrap': 'No wrap',
  'viewer.loadMore': 'Load more',
  'viewer.loading': 'Loading…',
  'viewer.error': 'Load failed: {message}',
} satisfies Record<ToolKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Atomic Tool view preparation copy and program call header titles. */
    tool: ToolKey
  }
}
