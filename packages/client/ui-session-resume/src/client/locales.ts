/** `resume` namespace dictionaries: the /resume picker options and the restart question card. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'resume'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'mode.off': '不续跑',
  'mode.off.detail': 'Host 重启后不续跑此会话（默认）',
  'mode.ask': '询问后续跑',
  'mode.ask.detail': 'Host 重启后在此会话中询问是否继续',
  'mode.on': '自动续跑',
  'mode.on.detail': 'Host 重启后自动向此会话发送继续指令',
  'ask.title': 'Harness 在此会话工作时重启了。要继续吗？',
  'ask.continue': '继续',
  'ask.dismiss': '不继续',
} satisfies Record<string, string>

/** The resume namespace key union. */
export type ResumeKey = keyof typeof zh

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'mode.off': "Don't resume",
  'mode.off.detail': 'Do nothing in this session after a Host restart (default)',
  'mode.ask': 'Ask before resuming',
  'mode.ask.detail': 'Ask in this session whether to continue after a Host restart',
  'mode.on': 'Resume automatically',
  'mode.on.detail': 'Send the continuation request to this session automatically after a Host restart',
  'ask.title': 'The Harness was restarted while this session was working. Continue?',
  'ask.continue': 'Continue',
  'ask.dismiss': 'Dismiss',
} satisfies Record<ResumeKey, string>
