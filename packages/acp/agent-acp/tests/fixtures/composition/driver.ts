#!/usr/bin/env node
/** Test driver: one ACP-mode turn carrying an image, through a headless Loader composition. */

/** A valid 1x1 PNG, as the protocol's image block carries it. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

import { writeFileSync } from 'node:fs'
import type {} from '@deepseek-ai/dsh-attachment'
import { boot, resolveConfigPath } from '@deepseek-ai/dsh-app-boot'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

const configPath = process.argv[2]
const report = process.env.DSH_TEST_REPORT
if (configPath === undefined || report === undefined) throw new Error('the ACP composition driver needs a config path and DSH_TEST_REPORT')
// The agent a person picks before the session starts; absent starts on the preset's default.
const pick = process.env.DSH_TEST_PICK

const ctx = await boot('agent-acp-composition', resolveConfigPath(configPath, undefined))
try {
  const offered = (await ctx.agentPresets.choices('acp')).map(choice => ({
    id: choice.id,
    ...choice.default === undefined ? {} : { default: choice.default },
    values: choice.values.map(value => ({ id: value.id, label: value.label, available: value.available })),
  }))
  let handle
  try {
    handle = await ctx.agentLoop.createAgent(ctx, {
      sessionId: SessionId('acp-main'),
      meta: { cwd: process.cwd(), agentProfile: 'acp' },
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'acp')
        if (pick !== undefined) await ctx.agentPresets.applyChoices(agentCtx, { agent: pick })
      },
    })
  } catch (error) {
    // A pick the preset refuses publishes no session: the report says why.
    writeFileSync(report, JSON.stringify({
      choices: offered,
      refusal: error instanceof Error ? error.message : String(error),
    }))
    await ctx.fiber.dispose()
    process.exit(0)
  }
  // The person's image is a durable attachment the composition's own store holds.
  const attachment = await ctx.attachments.saveImage({ data: Buffer.from(PNG, 'base64'), mediaType: 'image/png', name: 'shot.png' })
  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'hello from the harness' }, { type: 'image', attachment }],
    source: { kind: 'user' },
  }))
  await handle.agent.whenIdle()
  const events = handle.agent.session.events
  writeFileSync(report, JSON.stringify({
    types: events.filter(event => !event.type.startsWith('agent/inbox/')).map(event => event.type),
    messages: events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content),
    results: events.filter(event => event.type === 'tool/result').map(event => event.data.message.content[0]?.content.map(block => block.type)),
    entered: events.filter(event => event.type === 'user/message').map(event => event.data.source.kind),
    choices: offered,
    chosen: events.filter(event => event.type === 'acp/agent').map(event => (event as { data: { agent: string } }).data.agent),
    replies: events.filter(event => event.type === 'assistant/message')
      .map(event => (event.data.message.content as { type: string; text?: string }[]).map(block => block.text ?? '').join('')),
  }))
} finally {
  await ctx.fiber.dispose()
}
