/** `question` namespace dictionaries. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'error.incomplete': '请先完成这道问题。',
  'error.unanswered': '请选择一个选项或填写自定义答案。',
  'nav.prev': '上一题',
  'nav.next': '下一题',
  'nav.cancel': '放弃整组问题',
  'option.recommended': '推荐',
  'custom.placeholder': '输入你的答案',
  'action.skip': '跳过本题',
  'action.next': '下一题',
  'text.expand': '展开',
  'text.collapse': '收起',
  'reply.label': '问题与回答',
  'reply.answerLabel': '回答：',
  'reply.skipped': '已跳过',
  'plan.header': '计划待审',
  'plan.approve': '确认执行',
  'plan.decline': '拒绝',
  'plan.discuss': '去聊天里说',
  'card.collapse': '收起提问',
  'card.collapsed': '提问已收起，仍在等待你的回答',
  'plan.collapse': '收起计划审阅',
  'plan.collapsed': '计划审阅已收起，仍在等待你的决定',
} satisfies Record<string, string>

/** The question namespace key union. */
export type QuestionKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'error.incomplete': 'Please complete this question first.',
  'error.unanswered': 'Please select an option or enter a custom answer.',
  'nav.prev': 'Previous question',
  'nav.next': 'Next question',
  'nav.cancel': 'Dismiss all questions',
  'option.recommended': 'Recommended',
  'custom.placeholder': 'Type your answer',
  'action.skip': 'Skip this question',
  'action.next': 'Next',
  'text.expand': 'Expand',
  'text.collapse': 'Collapse',
  'reply.label': 'Questions and answers',
  'reply.answerLabel': 'Answer: ',
  'reply.skipped': 'Skipped',
  'plan.header': 'Plan review',
  'plan.approve': 'Approve',
  'plan.decline': 'Refuse',
  'plan.discuss': 'Chat about it',
  'card.collapse': 'Collapse question',
  'card.collapsed': 'Question collapsed, still waiting for your answer',
  'plan.collapse': 'Collapse plan review',
  'plan.collapsed': 'Plan review collapsed, still waiting for your decision',
} satisfies Record<QuestionKey, string>
