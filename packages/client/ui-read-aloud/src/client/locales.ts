/** `read-aloud` namespace dictionaries. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  'read': '朗读',
  'stop': '停止朗读',
  'loading': '正在加载…',
} satisfies Record<string, string>

/** The read-aloud namespace key union. */
export type ReadAloudKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The read-aloud control's copy. */
    'read-aloud': ReadAloudKey
  }
}

/** English dictionary, checked complete against the zh key set. */
export const en = {
  'read': 'Read aloud',
  'stop': 'Stop reading',
  'loading': 'Loading…',
} satisfies Record<ReadAloudKey, string>
