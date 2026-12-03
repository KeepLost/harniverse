/** Register the Tool call tree, details renderer, and built-in atomic views. */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ToolDetailsInjected, ToolTreeInjected } from './contract/slots.ts'
import { ToolCallTree } from './tool/ToolCallTree.tsx'
import { ToolDetails } from './tool/ToolDetails.tsx'
import { ToolImagesDefault } from './tool/ToolImagesDefault.tsx'
import { CONVERSATION_NS as NS } from './locale.ts'
import { en, NS as TOOL_NS, zh } from './locales.ts'
import { askQuestionToolview } from './tool/toolviews/ask-question-row.tsx'
import { bashToolviewSample } from './tool/toolviews/bash-sample.tsx'
import { fileMutationToolview } from './tool/toolviews/file-mutation-row.tsx'
import { readToolview } from './tool/toolviews/read-row.tsx'
import { searchToolview } from './tool/toolviews/search-row.tsx'
import { todoToolview } from './tool/toolviews/todo-row.tsx'
import { webToolview } from './tool/toolviews/web-row.tsx'

/** Required services: the slot registry, the locale plugin, and the conversation's display-rule face. */
export const inject = ['slots', 'locale', 'conversation']

/**
 * Mount the whole-Tool renderers and built-in atomic Tool registrations.
 * @param ctx - Client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(TOOL_NS, { zh, en }), 'ui-tool: tool dictionaries')
  // The conversation page's text mask: what a card draws goes through it, so a
  // credential the display rules recognize is concealed in the chat flow and
  // the details panel alike, while the frozen call stays as it ran.
  const textMask = ctx.conversation.sentUserText.mask

  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'tool-call',
    locale: NS,
    children: {
      'tool.call.toolview': { kind: 'keyed', scope: 'session' },
    },
    // The bound Tool-namespace translate is stable per namespace, so the
    // inject face never breaks the tree's memoization.
    inject: (): ToolTreeInjected => ({ tTool: ctx.locale.bind(TOOL_NS), hooks: { textMask } }),
  }, ToolCallTree))

  ctx.slots.inject('conversation.details.tool', () => ctx.slots.register({
    name: 'conversation.details.tool',
    locale: NS,
    children: { 'conversation.details.tool.images': { kind: 'single', scope: 'session' } },
    inject: (): ToolDetailsInjected => ({ hooks: { textMask } }),
  }, ToolDetails))

  // Shipped occupant of the details result-image seat: priority 100 leaves
  // room below for a replacement, and disposal restores the shipped gallery.
  ctx.slots.inject('conversation.details.tool.images', () => ctx.slots.register({
    name: 'conversation.details.tool.images',
    priority: 100,
    locale: NS,
  }, ToolImagesDefault))

  ctx.plugin(bashToolviewSample)
  ctx.plugin(readToolview)
  ctx.plugin(fileMutationToolview)
  ctx.plugin(searchToolview)
  ctx.plugin(webToolview)
  ctx.plugin(todoToolview)
  ctx.plugin(askQuestionToolview)
}
