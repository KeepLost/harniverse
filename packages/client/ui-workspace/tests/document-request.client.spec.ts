import { describe, expect, it } from 'vitest'
import type { WorkspaceView } from '@deepseek-ai/dsh-client-runtime/client'
import { documentPath } from '../src/client/document-path.ts'
import { accountingWorkspace } from '../src/client/workbench-account.ts'

const workspace = (id: string, path: string, sessionIds: string[] = []): WorkspaceView => ({
  workspaceId: id as never, path, title: id, sessionIds: sessionIds as never[],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
})

describe('documentPath', () => {
  it('resolves cwd-relative and absolute paths against the Workspace root, wherever the Session cwd sits under it', () => {
    expect(documentPath('/projects/a', '/projects/a', 'src/README.md')).toBe('src/README.md')
    expect(documentPath('/projects/a', '/projects/a/packages/core', 'src/index.ts')).toBe('packages/core/src/index.ts')
    expect(documentPath('/projects/a', '/projects/a/packages/core', '../../README.md')).toBe('README.md')
    expect(documentPath('/projects/a', '/projects/a', '/projects/a/notes/guide.md')).toBe('notes/guide.md')
    expect(documentPath('/projects/a/', '/projects/a/', './notes/./guide.md')).toBe('notes/guide.md')
    // A Session naming no cwd resolves a relative path against the root.
    expect(documentPath('/projects/a', undefined, 'README.md')).toBe('README.md')
  })

  it('addresses a file outside the Workspace by its absolute path, and declines only the root itself', () => {
    expect(documentPath('/projects/a', '/projects/a', '../b/README.md')).toBe('/projects/b/README.md')
    expect(documentPath('/projects/a', '/tmp/other', 'notes.md')).toBe('/tmp/other/notes.md')
    // A sibling sharing the root's prefix is outside.
    expect(documentPath('/projects/a', '/projects/a', '/projects/ab/README.md')).toBe('/projects/ab/README.md')
    expect(documentPath('/projects/a', '/projects/a', '/other/README.md')).toBe('/other/README.md')
    // Climbing above the root clamps there.
    expect(documentPath('/projects/a', '/projects/a', '../../lib/x.so')).toBe('/lib/x.so')
    expect(documentPath('/projects/a', '/projects/a', '../../../../lib/x.so')).toBe('/lib/x.so')
    expect(documentPath('/projects/a', '/projects/a', '.')).toBeUndefined()
    expect(documentPath('/projects/a', '/projects/a', '')).toBeUndefined()
    expect(documentPath('/projects/a', '/projects/a', '..')).toBe('/projects')
  })

  it('folds case and both separators on Windows-style roots and stays exact on POSIX ones', () => {
    expect(documentPath('C:\\Projects\\A', 'c:/projects/a/packages', 'src\\index.ts')).toBe('packages/src/index.ts')
    expect(documentPath('C:/Projects/A', 'C:\\Projects\\A', 'D:\\other\\file.txt')).toBe('D:/other/file.txt')
    expect(documentPath('\\\\host\\share\\repo', '\\\\host\\share\\repo\\src', 'main.ts')).toBe('src/main.ts')
    expect(documentPath('/projects/a', '/projects/a', '/Projects/a/README.md')).toBe('/Projects/a/README.md')
    // Another share of the same host is outside, and keeps its UNC head.
    expect(documentPath('\\\\host\\share\\repo', '\\\\host\\share\\repo', '\\\\host\\other\\file.txt')).toBe('//host/other/file.txt')
    expect(documentPath('C:\\Projects\\A', 'C:\\Projects\\A', 'C:\\')).toBe('C:/')
  })
})

describe('accountingWorkspace', () => {
  const items = [workspace('a', '/projects/a', ['s-a']), workspace('b', '/projects/b', ['s-b'])]

  it('prefers explicit Session membership over a cwd match and falls back to the cwd', () => {
    expect(accountingWorkspace(items, 's-b' as never, '/projects/a')?.workspaceId).toBe('b')
    expect(accountingWorkspace(items, 's-c' as never, '/projects/b')?.workspaceId).toBe('b')
    expect(accountingWorkspace(items, 's-c' as never, '/projects/c')).toBeUndefined()
    expect(accountingWorkspace(items, 's-c' as never, undefined)).toBeUndefined()
    expect(accountingWorkspace([], 's-a' as never, '/projects/a')).toBeUndefined()
  })
})
