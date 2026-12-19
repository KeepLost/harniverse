/**
 * Harness request-history conversion into pi-ai's Context vocabulary.
 *
 * @module dsh-llm-pi-ai/context
 */

import { CallId, contentHasImage, LlmError } from '@deepseek-ai/dsh-llm'
import { limitRequestImages, projectImageOmissions } from '@deepseek-ai/dsh-llm/request-images'
import type { ImageWireLocation, RequestImageBudgetLimits, RequestImageOccurrence } from '@deepseek-ai/dsh-llm/request-images'
import type { ContentBlock, GenerateOptions, Message } from '@deepseek-ai/dsh-llm'
import type { AttachmentStore, ImageAttachmentRef, ImageRequestPolicy, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import type { AssistantMessage, Context as PiContext, ImageContent, Message as PiMessage, TextContent, Tool as PiTool } from '@earendil-works/pi-ai'
import { toPiAssistant } from './replay.ts'

/** Join the text blocks of a harness message. */
function flattenText(message: Message): string {
  return message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
}


/** Flatten text recursively inside one tool result. */
function toolResultText(blocks: readonly ContentBlock[]): string {
  return blocks.map(block => block.type === 'text'
    ? block.text
    : block.type === 'tool-result' ? toolResultText(block.content) : '').join('')
}

async function userContent(
  blocks: readonly ContentBlock[],
  requestImages: ReadonlyMap<ImageAttachmentRef['attachmentId'], RequestImageAttachment>,
): Promise<string | (TextContent | ImageContent)[]> {
  const content: (TextContent | ImageContent)[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) content.push({ type: 'text', text: block.text })
        break
      case 'image': {
        // Request images project under the routed model's budgets instead of
        // shipping stored originals; the prepared version carries the scaling.
        const projected = requestImages.get(block.attachment.attachmentId)
        /* v8 ignore next 1 -- occurrences are collected from these same messages before projection. */
        if (projected === undefined) throw new LlmError('pi-ai request image was not prepared.', 'INVALID_REQUEST')
        content.push({
          type: 'image',
          data: Buffer.from(projected.data).toString('base64'),
          mimeType: projected.mediaType,
        })
        break
      }
      case 'tool-result':
        {
          const nested = await userContent(block.content, requestImages)
          if (typeof nested === 'string') {
            if (nested.length > 0) content.push({ type: 'text', text: nested })
          } else {
            content.push(...nested)
          }
        }
        break
      default:
        // Other merge-extensible blocks are not user-input vocabulary for pi-ai.
        break
    }
  }
  if (content.every(block => block.type === 'text')) return content.map(block => block.text).join('')
  return content
}

function toolsOf(options: GenerateOptions): PiTool[] | undefined {
  return options.tools?.map(tool => ({
    name: tool.name,
    description: tool.description,
    // ToolSchema.parameters is a JSON Schema object; pi-ai's TSchema
    // (TypeBox) is structurally JSON Schema, so it assigns directly.
    parameters: tool.parameters,
  }))
}

/** Assemble the request-level pi-ai context envelope shared by both conversion paths. */
function piContext(options: GenerateOptions, messages: PiMessage[]): PiContext {
  const tools = toolsOf(options)
  return {
    ...options.system !== undefined ? { systemPrompt: options.system } : {},
    messages,
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
  }
}

type ReplayDegradeHandler = (reason: string) => void

/**
 * One bounded model-visible notice, appended to the request history when an
 * earlier assistant reasoning chain could not be carried onto this route.
 * Deterministically derived from logged message sources, so the request stays
 * reconstructable from the Session log. Appending it is also what reports the
 * drop, through {@link GenerateOptions.onReasoningDrop}.
 */
const REASONING_DEGRADE_NOTICE = [
  '<system-reminder>',
  'An earlier assistant turn in this conversation reasoned under a different model route, and its reasoning chain cannot be replayed here. Only the recorded reasoning text above survives; treat it as an incomplete record and do not assume the reasoning behind earlier decisions is fully preserved.',
  '</system-reminder>',
].join('\n')

/** Whether one assistant message carries reasoning content at all. */
function hasReasoning(message: Message): boolean {
  return message.role === 'assistant' && message.content.some(block => block.type === 'reasoning')
}

/** Whether one assistant message's reasoning cannot replay on the request's route. */
function reasoningUnreplayableOnRoute(message: Message, options: GenerateOptions): boolean {
  const source = message.source
  return source.kind !== 'model'
    || source.replayState === undefined
    || source.provider !== options.provider
    || source.model !== options.model
}

/**
 * Wrap the caller's degrade handler for one assistant message: a reasoning
 * message that degrades because its stored replay state is unusable records
 * that this request drops a reasoning chain. Non-reasoning degrades still
 * report through unchanged.
 */
function degradeTrackerFor(
  message: Message,
  onReplayDegrade: ReplayDegradeHandler | undefined,
  record: () => void,
): ReplayDegradeHandler {
  return (reason: string) => {
    if (hasReasoning(message)) record()
    onReplayDegrade?.(reason)
  }
}

/**
 * The route drops of one request: the assistant messages whose reasoning
 * cannot reach the model as reasoning on the request's route.
 */
class RouteDrops {
  private dropped = 0

  /**
   * Convert one assistant message, counting it when its reasoning is dropped:
   * its stored route differs from the request's, or its replay state was
   * rejected as unusable.
   */
  convert(message: Message, options: GenerateOptions, onReplayDegrade: ReplayDegradeHandler | undefined): AssistantMessage {
    let dropped = hasReasoning(message) && reasoningUnreplayableOnRoute(message, options)
    const assistant = toPiAssistant(message, degradeTrackerFor(message, onReplayDegrade, () => { dropped = true }))
    if (dropped) this.dropped += 1
    return assistant
  }

  /** Append the degrade notice and report one drop when any reasoning was dropped. */
  settle(options: GenerateOptions, messages: PiMessage[]): void {
    if (this.dropped === 0) return
    messages.push({ role: 'user', content: REASONING_DEGRADE_NOTICE, timestamp: 0 })
    options.onReasoningDrop?.({ origin: 'route', count: this.dropped })
  }
}

function textOnlyContext(options: GenerateOptions, onReplayDegrade?: ReplayDegradeHandler): PiContext {
  const toolNames = new Map<CallId, string>()
  const messages: PiMessage[] = []
  const routeDrops = new RouteDrops()
  for (const message of options.messages) {
    if (contentHasImage(message.content)) {
      throw new LlmError('pi-ai image conversion requires the durable attachment service', 'UNSUPPORTED_CONTENT')
    }
    if (message.role === 'system') {
      messages.push({ role: 'user', content: flattenText(message), timestamp: 0 })
      continue
    }
    if (message.role === 'assistant') {
      const assistant = routeDrops.convert(message, options, onReplayDegrade)
      for (const block of assistant.content) if (block.type === 'toolCall') toolNames.set(CallId(block.id), block.name)
      messages.push(assistant)
      continue
    }
    const text = flattenText(message)
    const results = message.content.filter(block => block.type === 'tool-result')
    // Results first: pi-ai's history transform treats any user message between
    // an assistant tool call and its result as an interruption, answering the
    // call with a synthetic "No result provided" before the real one arrives.
    // The user's own text follows the results instead of preceding them.
    for (const result of results) {
      messages.push({
        role: 'toolResult',
        toolCallId: result.toolCallId,
        toolName: toolNames.get(result.toolCallId) ?? 'unknown',
        content: [{
          type: 'text',
          text: toolResultText(result.content) || '(no output)',
        }],
        isError: result.isError ?? false,
        timestamp: 0,
      })
    }
    if (text.length > 0 || results.length === 0) messages.push({ role: 'user', content: text, timestamp: 0 })
  }
  routeDrops.settle(options, messages)
  return piContext(options, messages)
}

/**
 * Convert text-only harness history to a synchronous pi-ai Context while
 * reporting unusable provider replay metadata. Tool result names are recovered
 * from preceding assistant tool calls. Reasoning that cannot replay on the
 * request's route appends the degrade notice and reports one `route` drop
 * through `options.onReasoningDrop`.
 * @param options - the harness request; `options.system` maps to pi-ai's single `systemPrompt` slot.
 * @param onReplayDegrade - called when one assistant message falls back to neutral history.
 * @returns the pi-ai context; `tools` is omitted when the request declares none.
 */
export function toPiContext(options: GenerateOptions, onReplayDegrade?: ReplayDegradeHandler): PiContext
/**
 * Convert harness history to a pi-ai Context while resolving durable images.
 * Tool result names are recovered from preceding assistant tool calls.
 * Reasoning that cannot replay on the request's route appends the degrade
 * notice and reports one `route` drop through `options.onReasoningDrop`.
 * @param options - the harness request; `options.system` maps to pi-ai's single `systemPrompt` slot.
 * @param attachments - durable byte resolver for image references.
 * @param onReplayDegrade - called when one assistant message falls back to neutral history.
 * @returns the asynchronously resolved pi-ai context.
 */
export function toPiContext(
  options: GenerateOptions,
  attachments: AttachmentStore,
  onReplayDegrade?: ReplayDegradeHandler,
): Promise<PiContext>
/**
 * Convert harness history to a pi-ai Context while resolving durable images
 * through the per-model {@link ImageRequestPolicy} projection budget and, when
 * `budget` is supplied, keeping the retained occurrences inside the route's
 * aggregate byte and count budgets: the oldest occurrences drop first and
 * settle through the request owner's `onImagesOmitted` hook, or local
 * omission stubs without one.
 * Tool result names are recovered from preceding assistant tool calls.
 * Reasoning that cannot replay on the request's route appends the degrade
 * notice and reports one `route` drop through `options.onReasoningDrop`.
 * @param options - the harness request; `options.system` maps to pi-ai's single `systemPrompt` slot.
 * @param attachments - durable byte resolver for image references.
 * @param policy - projection budget applied by `attachments.readImageRequest`.
 * @param onReplayDegrade - called when one assistant message falls back to neutral history.
 * @param budget - aggregate request-image budgets; omitted leaves the retained set unchecked.
 * @returns the asynchronously resolved pi-ai context.
 */
export function toPiContext(
  options: GenerateOptions,
  attachments: AttachmentStore,
  policy: ImageRequestPolicy,
  onReplayDegrade?: ReplayDegradeHandler,
  budget?: RequestImageBudgetLimits,
): Promise<PiContext>
export function toPiContext(
  options: GenerateOptions,
  attachmentsOrReplayDegrade?: AttachmentStore | ReplayDegradeHandler,
  policyOrReplayDegrade?: ImageRequestPolicy | ReplayDegradeHandler,
  onReplayDegrade?: ReplayDegradeHandler,
  budget?: RequestImageBudgetLimits,
): PiContext | Promise<PiContext> {
  const attachments = typeof attachmentsOrReplayDegrade === 'function' ? undefined : attachmentsOrReplayDegrade
  const policy = typeof policyOrReplayDegrade === 'function' ? undefined : policyOrReplayDegrade
  const replayDegrade = typeof attachmentsOrReplayDegrade === 'function'
    ? attachmentsOrReplayDegrade
    : typeof policyOrReplayDegrade === 'function' ? policyOrReplayDegrade : onReplayDegrade
  return attachments === undefined
    ? textOnlyContext(options, replayDegrade)
    : toPiContextWithImages(options, attachments, policy, replayDegrade, budget)
}

/**
 * Read one prepared request version per unique retained attachment, then
 * select the occurrences one request may carry under `budget` (oldest drop
 * first) and commit the dropped coordinates through
 * {@link projectImageOmissions} before the walk observes any message.
 * @param options - the harness request whose images are being prepared.
 * @param attachments - durable byte resolver for image references.
 * @param requestPolicy - projection budget applied by `attachments.readImageRequest`.
 * @param budget - aggregate budgets; omitted retains every occurrence.
 * @returns the projected request and the prepared version per kept attachment.
 */
async function prepareRequestImages(
  options: GenerateOptions,
  attachments: AttachmentStore,
  requestPolicy: ImageRequestPolicy,
  budget: RequestImageBudgetLimits | undefined,
): Promise<{ options: GenerateOptions; requestImages: ReadonlyMap<ImageAttachmentRef['attachmentId'], RequestImageAttachment> }> {
  const versions = new Map<ImageAttachmentRef['attachmentId'], RequestImageAttachment>()
  const pairs: RequestImageOccurrence[] = []
  for (const [message, entry] of options.messages.entries()) {
    let image = 0
    const visit = async (blocks: readonly ContentBlock[]): Promise<void> => {
      for (const block of blocks) {
        if (block.type === 'tool-result') await visit(block.content)
        else if (block.type === 'image') {
          let version = versions.get(block.attachment.attachmentId)
          if (version === undefined) {
            version = await attachments.readImageRequest(block.attachment, requestPolicy)
            versions.set(block.attachment.attachmentId, version)
          }
          pairs.push({ ref: block.attachment, version, location: { message, image: image++ } satisfies ImageWireLocation })
        }
      }
    }
    await visit(entry.content)
  }
  if (budget === undefined) return { options, requestImages: versions }
  const limited = limitRequestImages(pairs, budget)
  return {
    options: projectImageOmissions(options, limited.omittedOccurrences),
    requestImages: limited.requestImages,
  }
}

async function toPiContextWithImages(
  options: GenerateOptions,
  attachments: AttachmentStore,
  policy: ImageRequestPolicy | undefined,
  onReplayDegrade?: ReplayDegradeHandler,
  budget?: RequestImageBudgetLimits,
): Promise<PiContext> {
  const requestPolicy: ImageRequestPolicy = policy ?? { maxPixels: 2_048 * 2_048, maxBytes: 1024 * 1024 }
  const prepared = await prepareRequestImages(options, attachments, requestPolicy, budget)
  const toolNames = new Map<CallId, string>()
  const messages: PiMessage[] = []
  const routeDrops = new RouteDrops()

  for (const message of prepared.options.messages) {
    if (message.role === 'system') {
      if (contentHasImage(message.content)) {
        throw new LlmError('pi-ai cannot represent an image in an in-history system message', 'UNSUPPORTED_CONTENT')
      }
      // pi-ai has a single systemPrompt slot; in-history system messages are
      // folded into user messages to preserve order (rare in practice — the
      // harness sends the system prompt via options.system).
      messages.push({ role: 'user', content: flattenText(message), timestamp: 0 })
      continue
    }
    if (message.role === 'assistant') {
      const assistant = routeDrops.convert(message, options, onReplayDegrade)
      for (const block of assistant.content) {
        if (block.type === 'toolCall') toolNames.set(CallId(block.id), block.name)
      }
      messages.push(assistant)
      continue
    }
    // user role: text + tool results (each result becomes its own message).
    const regular = message.content.filter(block => block.type !== 'tool-result')
    const content = await userContent(regular, prepared.requestImages)
    const results = message.content.filter(block => block.type === 'tool-result')
    // Results first, for the same reason as the text-only path: a user message
    // between an assistant tool call and its result makes pi-ai answer the
    // call synthetically before the real result arrives.
    for (const result of results) {
      const resultContent = await userContent(result.content, prepared.requestImages)
      messages.push({
        role: 'toolResult',
        toolCallId: result.toolCallId,
        toolName: toolNames.get(result.toolCallId) ?? 'unknown',
        content: typeof resultContent === 'string'
          ? [{ type: 'text', text: resultContent || '(no output)' }]
          : resultContent,
        isError: result.isError ?? false,
        timestamp: 0,
      })
    }
    if (content.length > 0 || results.length === 0) {
      messages.push({ role: 'user', content, timestamp: 0 })
    }
  }
  routeDrops.settle(options, messages)

  return piContext(options, messages)
}
