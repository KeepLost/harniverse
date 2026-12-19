/** `trajectory` namespace dictionaries (view tab label, toolbar strings, and the request inspector's reasoning-drop lines). */

/** Dictionary namespace owned by this plugin. */
export const NS = 'trajectory'

/** The trajectory dictionary key set (the source of truth for both locales). */
export type TrajectoryKey =
  | 'view.trajectory'
  | 'toolbar.aria'
  | 'toolbar.duration'
  | 'toolbar.useActualDuration'
  | 'toolbar.useEqualWidth'
  | 'toolbar.actualTime'
  | 'toolbar.turns'
  | 'toolbar.expandTurns'
  | 'toolbar.collapseTurns'
  | 'toolbar.calls'
  | 'toolbar.expandCalls'
  | 'toolbar.collapseCalls'
  | 'toolbar.search'
  | 'toolbar.searchPlaceholder'
  | 'context.strip'
  | 'context.empty'
  | 'context.locate'
  | 'context.compaction'
  | 'context.replaced'
  | 'request.reasoningDrop'
  | 'request.reasoningDrop.route.one'
  | 'request.reasoningDrop.route.other'
  | 'request.reasoningDrop.provider.one'
  | 'request.reasoningDrop.provider.other'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The trajectory view tab label and toolbar strings. */
    'trajectory': TrajectoryKey
  }
}

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh: Record<TrajectoryKey, string> = {
  'view.trajectory': '轨迹',
  'toolbar.aria': '轨迹工具栏',
  'toolbar.duration': 'Duration',
  'toolbar.useActualDuration': 'Use actual duration',
  'toolbar.useEqualWidth': 'Use equal-width operations',
  'toolbar.actualTime': '实际时间',
  'toolbar.turns': 'Turns',
  'toolbar.expandTurns': 'Expand turns',
  'toolbar.collapseTurns': 'Collapse turns',
  'toolbar.calls': 'Calls',
  'toolbar.expandCalls': 'Expand calls',
  'toolbar.collapseCalls': 'Collapse calls',
  'toolbar.search': '搜索轨迹',
  'toolbar.searchPlaceholder': '搜索',
  'context.strip': '当前上下文',
  'context.empty': '暂无上下文内容',
  'context.locate': '定位消息',
  'context.compaction': '压缩摘要',
  'context.replaced': '覆盖条目',
  'request.reasoningDrop': '推理链丢弃',
  'request.reasoningDrop.route.one': '{count} 段更早的推理链未在此线路上回传（已降级为文本）',
  'request.reasoningDrop.route.other': '{count} 段更早的推理链未在此线路上回传（已降级为文本）',
  'request.reasoningDrop.provider.one': '提供方移除了 {count} 段推理链{reasons}',
  'request.reasoningDrop.provider.other': '提供方移除了 {count} 段推理链{reasons}',
}

/** English dictionary. */
export const en: Record<TrajectoryKey, string> = {
  'view.trajectory': 'Trajectory',
  'toolbar.aria': 'Trajectory toolbar',
  'toolbar.duration': 'Duration',
  'toolbar.useActualDuration': 'Use actual duration',
  'toolbar.useEqualWidth': 'Use equal-width operations',
  'toolbar.actualTime': 'Actual time',
  'toolbar.turns': 'Turns',
  'toolbar.expandTurns': 'Expand turns',
  'toolbar.collapseTurns': 'Collapse turns',
  'toolbar.calls': 'Calls',
  'toolbar.expandCalls': 'Expand calls',
  'toolbar.collapseCalls': 'Collapse calls',
  'toolbar.search': 'Search trajectory',
  'toolbar.searchPlaceholder': 'Search',
  'context.strip': 'Current context',
  'context.empty': 'No live context',
  'context.locate': 'Locate message',
  'context.compaction': 'Compaction summary',
  'context.replaced': 'replaced items',
  'request.reasoningDrop': 'Reasoning drop',
  'request.reasoningDrop.route.one': '{count} earlier reasoning chain not replayed on this route (sent as plain text)',
  'request.reasoningDrop.route.other': '{count} earlier reasoning chains not replayed on this route (sent as plain text)',
  'request.reasoningDrop.provider.one': 'Provider removed {count} reasoning chain{reasons}',
  'request.reasoningDrop.provider.other': 'Provider removed {count} reasoning chains{reasons}',
}
