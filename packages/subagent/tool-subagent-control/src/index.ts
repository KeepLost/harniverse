/**
 * The globally named `subagent_message` and `subagent_interrupt` tools: thin
 * model-facing adapters over `ctx.subagents.followup()` and
 * `ctx.subagents.interrupt()`. They perform no lifecycle routing of their own —
 * residency, cold resume, and interrupt authorization belong to the subagent
 * service — and they live apart from the provider-bound
 * `@deepseek-ai/dsh-tool-subagent` instances so multiple delegation tools share
 * one control API. Reading a child stays with the session tools.
 * @module @deepseek-ai/dsh-tool-subagent-control
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'

export const name = 'tool-subagent-control'
export const inject = ['tools', 'subagents']

/**
 * Register the `subagent_message` and `subagent_interrupt` tools.
 * @param ctx - context carrying the tool registry and subagent service.
 */
export function apply(ctx: Context): void {
  ctx.tools.register(defineTool({
    name: 'subagent_message',
    sdk: {
      module: 'subagents', name: 'send',
      overview: 'To redirect a running child, send it a message or interrupt its turn by session ID.',
    },
    description:
      'Send a message to a background subagent you started, by its session id. A working subagent reads it at '
      + 'its next step, so the message can redirect the turn already running; an idle one starts a new turn with '
      + 'it. This call returns no answer from the subagent — only confirmation that the message was delivered; '
      + 'its reply arrives later as a notice. A failure means the message was NOT delivered. Only a direct '
      + 'child of the calling agent can be addressed; a nested descendant is refused.',
    parameters: {
      subagent_id: {
        type: 'string',
        required: true,
        description: 'The session id of a background subagent this agent started, as the delegation returned it; a nested descendant is refused.',
      },
      message: {
        type: 'string',
        required: true,
        description: 'The message to deliver to the subagent.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          messageId: { type: 'string', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `message delivered to subagent ${args.subagent_id}`,
      }],
    },
    async execute(args, exec) {
      const parent = exec.agent
      if (!parent) {
        // Parent authority requires an exact live calling agent.
        throw new Error('subagent_message requires a calling agent (exec.agent was undefined)')
      }
      const message: ContentBlock[] = [{ type: 'text', text: args.message }]
      const messageId = await ctx.subagents.followup(
        parent,
        SessionId(args.subagent_id),
        message,
        {
          source: { kind: 'coordinator', form: 'relay', senderSessionId: parent.id },
          signal: exec.signal,
          delivery: 'next-step',
        },
      )
      return { messageId }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'subagent_interrupt',
    sdk: {
      module: 'subagents', name: 'interrupt',
      guide: 'Request cancellation of a child turn by session ID. Queued messages stay parked until you send another message; descendants keep running.',
    },
    description:
      'Request cancellation of a background subagent\'s current turn by its session id. The target may be your '
      + 'direct child or a deeper agent created under you. Only the current turn stops: messages already '
      + 'queued for it stay parked until a later subagent_message, agents it started keep running, and '
      + 'the subagent itself stays available for follow-ups. This call returns as soon as the stop request is '
      + 'accepted, so the target may keep running briefly; interrupting a subagent that already finished is '
      + 'an accepted no-op.',
    parameters: {
      subagent_id: {
        type: 'string',
        required: true,
        description: 'The session id of the running subagent to interrupt.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
        },
      },
      render: (args, _value) => [{
        type: 'text',
        text: `interrupt requested for subagent ${args.subagent_id}`,
      }],
    },
    execute(args, exec) {
      const caller = exec.agent
      if (!caller) {
        // Ancestor authority requires an exact live calling agent.
        throw new Error('subagent_interrupt requires a calling agent (exec.agent was undefined)')
      }
      // The service authorizes the exact live caller against the target's
      // recorded lineage; the tool adds no authority of its own.
      ctx.subagents.interrupt(SessionId(args.subagent_id), { kind: 'ancestor', agent: caller })
      return Promise.resolve({ accepted: true })
    },
  }))
}
