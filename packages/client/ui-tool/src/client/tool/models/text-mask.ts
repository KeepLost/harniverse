/**
 * The display-only text mask a Tool presenter draws through: the identity until
 * the conversation's display rules conceal something (a recognized credential).
 * It is applied to the strings a card draws and never to the frozen block —
 * what the tool ran and the model read stays as it is logged.
 * @module
 */
import type { SentTextMask } from '@deepseek-ai/dsh-client-ui-conversation/client'

export type { SentTextMask }

/**
 * Draw text as written; the default of every presenter that has not been handed a mask.
 * @param text - the text a presenter is about to draw.
 * @returns the same text.
 */
export const unmaskedText: SentTextMask = text => text
