import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { logPath } from '../src/format.ts'

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function writeMessage(session: Session, text: string): void {
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

describe('JsonlSessionPersistence listing header cache', () => {
  it.each(['none', 'zstd'] as const)(
    'reads each header once per %s log identity across repeated listings',
    async (compression) => {
      const root = await mkdtemp(join(tmpdir(), 'dsh-jsonl-headers-'))
      roots.push(root)
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root, compression })
      const first = ctx.sessions.create(SessionId('cached-first'), { meta: { cwd: '/work' } })
      const second = ctx.sessions.create(SessionId('cached-second'), { meta: { cwd: '/work' } })
      writeMessage(first, 'first message')
      writeMessage(second, 'second message')
      await ctx.sessions.flush(first)
      await ctx.sessions.flush(second)

      const firstLog = logPath(root, '/work', first.id, compression)
      const secondLog = logPath(root, '/work', second.id, compression)
      const readers = ctx.sessionPersistence as unknown as Record<string, (path: string) => Promise<string | undefined>>
      const reads = vi.spyOn(readers, compression === 'zstd' ? 'readFirstZstdLine' : 'readFirstLine')
      const headerReads = (): string[] => reads.mock.calls
        .map(call => call[0])
        .filter(path => path === firstLog || path === secondLog)
      const listed = async (): Promise<string[]> => {
        const ids = (await ctx.sessionPersistence.listSnapshots()).map(snapshot => snapshot.header.id).sort()
        await ctx.sessionPersistence.list()
        return ids
      }

      // The write path's own listings may predate the final bytes; one listing
      // warms the cache for the logs as they stand.
      await listed()
      reads.mockClear()
      expect(await listed()).toEqual([first.id, second.id])
      expect(await listed()).toEqual([first.id, second.id])
      expect(headerReads()).toEqual([])

      writeMessage(second, 'appended message')
      await ctx.sessions.flush(second)
      reads.mockClear()
      expect(await listed()).toEqual([first.id, second.id])
      expect(headerReads()).toEqual([secondLog])
      expect(await listed()).toEqual([first.id, second.id])
      expect(headerReads()).toEqual([secondLog])

      await rm(secondLog)
      expect(await listed()).toEqual([first.id])
      expect((ctx.sessionPersistence as unknown as { listedHeaders: Map<string, unknown> }).listedHeaders.has(secondLog))
        .toBe(false)
    },
  )
})
