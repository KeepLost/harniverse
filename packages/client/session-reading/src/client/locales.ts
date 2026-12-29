/** `sessionReading` namespace dictionaries. */

/** Dictionary namespace owned by this plugin. */
export const NS = 'sessionReading'

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'shortcut.toggleRead': '切换已读或未读',
} as const

/** Dictionary key union. */
export type SessionReadingKey = keyof typeof zh

/** English dictionary. */
export const en: Record<SessionReadingKey, string> = {
  'shortcut.toggleRead': 'Toggle read or unread',
}
