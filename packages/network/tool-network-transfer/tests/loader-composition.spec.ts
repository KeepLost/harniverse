/**
 * The transfer tool booted through the real Loader: its rows mount on a bare root and beside the app's transfer rows,
 * the model-visible output follows the service the composition holds, and the rows unload with their fiber.
 */
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it } from 'vitest'
import * as ToolNetworkTransfer from '@deepseek-ai/dsh-tool-network-transfer'
import { CallId } from '@deepseek-ai/dsh-llm'
import { boot, cleanup } from './harness.ts'

const MISSING = 'Error: network_transfer: this composition mounts no network transfer service (networkTransfer)'
const UNKNOWN = '11111111-2222-4333-8444-555555555555'
const ROOT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const CHILD = '99999999-8888-4777-8666-555555555555'

const REQUEST = {
  operation: 'request', sourceId: ROOT, exportCollection: 'exports', exportPath: 'a.bin', destId: CHILD, importCollection: 'incoming', name: 'a.bin',
}

afterEach(async () => {
  await cleanup()
})

/** One model call through the booted tool. */
async function call(ctx: Context, args: unknown): Promise<{ isError: boolean; text: string }> {
  const result = await ctx.tools.execute({
    signal: new AbortController().signal, callId: CallId('call-loader'), name: 'network_transfer', arguments: args,
  })
  return { isError: result.isError, text: result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') }
}

/** The section names of the assembled prompt, in prompt order. */
async function sections(ctx: Context): Promise<string[]> {
  return (await ctx.systemPrompt.assemble()).sections.map(section => section.name)
}

it('mounts its rows on a bare root through the Loader and names the missing transfer service', async () => {
  // A function plugin must keep its named exports: a default export would make the Loader discard them.
  expect('default' in ToolNetworkTransfer).toBe(false)
  const ctx = await boot()
  expect(ctx.tools.has('network_transfer')).toBe(true)
  expect(await sections(ctx)).toContain('tool:network_transfer')
  const result = await call(ctx, { operation: 'status', transferId: UNKNOWN })
  expect(result.isError).toBe(true)
  expect(result.text).toBe(MISSING)
})

it('honours the tool name its row configures and unregisters its tool and policy when its row unloads', async () => {
  const ctx = await boot({ config: ['    toolName: move_file'] })
  expect(ctx.tools.has('move_file')).toBe(true)
  expect(await sections(ctx)).toContain('tool:move_file')
  const row = [...ctx.loader.entries()].find(entry => entry.options.name === '@deepseek-ai/dsh-tool-network-transfer')
  if (row?.fiber === undefined) throw new Error('the tool row has no fiber')
  await row.fiber.dispose()
  expect(ctx.tools.has('move_file')).toBe(false)
  expect(await sections(ctx)).not.toContain('tool:move_file')
})

it('reaches the app\'s transfer service through the Loader, hands it the ids the model named, and relays its refusals as they stand', async () => {
  const ctx = await boot({ app: true })
  expect(ctx.get('networkTransfer')).toBeDefined()
  // The service parsed the whole request before it found no network registered here.
  const request = await call(ctx, REQUEST)
  expect(request.isError).toBe(true)
  expect(request.text).toBe('Error: network: AUTHORITY_UNAVAILABLE (no network is registered here)')
  const malformed = await call(ctx, { ...REQUEST, sourceId: 'root' })
  expect(malformed.text).toBe('Error: network: INVALID_COMMAND (request.sourceId must be a lowercase UUID)')
  const status = await call(ctx, { operation: 'status', transferId: UNKNOWN })
  expect(status.text).toBe(`Error: network: NOT_FOUND (transfer ${UNKNOWN} is not recorded here)`)
  const cancel = await call(ctx, { operation: 'cancel', transferId: 'not-an-id' })
  expect(cancel.text).toBe('Error: network: INVALID_COMMAND (transferId must be a lowercase UUID)')
})
