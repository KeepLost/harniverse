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

  it('declines a file outside the Workspace, the root itself, and an empty path', () => {
    expect(documentPath('/projects/a', '/projects/a', '../b/README.md')).toBeUndefined()
    expect(documentPath('/projects/a', '/tmp/other', 'notes.md')).toBeUndefined()
    // A sibling sharing the root's prefix is outside.
    expect(documentPath('/projects/a', '/projects/a', '/projects/ab/README.md')).toBeUndefined()
    expect(documentPath('/projects/a', '/projects/a', '/other/README.md')).toBeUndefined()
    expect(documentPath('/projects/a', '/projects/a', '.')).toBeUndefined()
    expect(documentPath('/projects/a', '/projects/a', '')).toBeUndefined()
    // Climbing above the root clamps there, which is still outside the file set.
    expect(documentPath('/projects/a', '/projects/a', '../../lib/x.so')).toBeUndefined()
  })

  it('folds case and both separators on Windows-style roots and stays exact on POSIX ones', () => {
    expect(documentPath('C:\\Projects\\A', 'c:/projects/a/packages', 'src\\index.ts')).toBe('packages/src/index.ts')
    expect(documentPath('C:/Projects/A', 'C:\\Projects\\A', 'D:\\other\\file.txt')).toBeUndefined()
    expect(documentPath('\\\\host\\share\\repo', '\\\\host\\share\\repo\\src', 'main.ts')).toBe('src/main.ts')
    expect(documentPath('/projects/a', '/projects/a', '/Projects/a/README.md')).toBeUndefined()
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
