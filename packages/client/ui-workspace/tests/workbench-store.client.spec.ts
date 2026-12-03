import { describe, expect, it } from 'vitest'
import { createWorkspaceWorkbenchStore } from '../src/client/stores.ts'

describe('createWorkspaceWorkbenchStore', () => {
  it('isolates navigation, documents, search, and Git state by Workspace', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.ensureWorkspace('a')
    actions.setDirectory('a', '', { entries: [], truncated: false, loading: false })
    actions.openTab('a', { id: 'file:a.ts', path: 'a.ts', title: 'a.ts', kind: 'code', loading: false, content: 'a' })
    actions.setSearch('a', {
      query: 'a', include: '*.ts', exclude: 'dist/', filtersOpen: true,
      entries: [], truncated: false, loading: false,
    })
    actions.setGit('a', { branch: 'main', upstream: null, ahead: null, behind: null, entries: [], commits: [], truncated: false, historyTruncated: false, loading: false })
    actions.ensureWorkspace('a')
    actions.ensureWorkspace('b')

    expect(store.getSnapshot().byWorkspace.a).toMatchObject({
      activeTabId: 'file:a.ts',
      search: { query: 'a', include: '*.ts', exclude: 'dist/', filtersOpen: true }, git: { branch: 'main' },
    })
    expect(store.getSnapshot().byWorkspace.b).toMatchObject({
      tabs: [], activeTabId: null, git: null,
    })
  })

  it('selects a neighboring tab on close and prunes only retired Workspaces', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', { id: 'one', path: 'one', title: 'one', kind: 'text', loading: false })
    actions.openTab('a', { id: 'two', path: 'two', title: 'two', kind: 'text', loading: false })
    actions.openTab('a', { id: 'three', path: 'three', title: 'three', kind: 'text', loading: false })
    actions.selectTab('a', 'two')
    actions.updateTab('a', { id: 'missing', path: 'missing', title: 'missing', kind: 'text', loading: false })
    actions.closeTab('a', 'missing')
    actions.closeTab('a', 'two')
    actions.selectTab('a', 'three')
    actions.ensureWorkspace('b')
    actions.retainWorkspaces(['a'])

    expect(store.getSnapshot().byWorkspace.a?.tabs.map(tab => tab.id)).toEqual(['one', 'three'])
    expect(store.getSnapshot().byWorkspace.a?.activeTabId).toBe('three')
    expect(store.getSnapshot().byWorkspace.b).toBeUndefined()
  })

  it('drops interrupted loading records when a Workspace becomes active again', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.setDirectory('a', '', { entries: [], truncated: false, loading: true })
    actions.setDirectory('a', 'src', { entries: [], truncated: false, loading: true })
    actions.setDirectoryExpanded('a', 'src', true)
    actions.openTab('a', { id: 'loading', path: 'loading', title: 'loading', kind: 'text', loading: true })
    actions.setSearch('a', {
      query: 'x', include: '*.py', exclude: '', filtersOpen: true,
      entries: [], truncated: false, loading: true,
    })
    actions.setGit('a', { branch: null, upstream: null, ahead: null, behind: null, entries: [], commits: [], truncated: false, historyTruncated: false, loading: true })
    actions.setCommitFiles('a', 'h1', { files: [], truncated: false, loading: true })
    actions.setCommitExpanded('a', 'h1', true)

    actions.ensureWorkspace('a')

    expect(store.getSnapshot().byWorkspace.a).toMatchObject({
      directories: {}, tabs: [], activeTabId: null,
      expandedDirectories: {},
      search: { query: 'x', include: '*.py', filtersOpen: true, loading: false }, git: null,
      commitFiles: {},
    })
    expect(store.getSnapshot().byWorkspace.a?.expandedCommits).toEqual({ h1: true })
  })

  it('prunes cached commit files to the visible history on refresh', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    const keep = {
      hash: 'h-keep', shortHash: 'hk', authorName: 'a', authorEmail: 'a@x', authoredAt: 't',
      subject: 's', parents: [], refs: [],
    }
    actions.setCommitFiles('a', 'h-keep', { files: [], truncated: false, loading: false })
    actions.setCommitFiles('a', 'h-load', { files: [], truncated: false, loading: true })
    actions.setCommitFiles('a', 'h-gone', { files: [], truncated: false, loading: false })

    actions.setGit('a', {
      branch: null, upstream: null, ahead: null, behind: null,
      entries: [], commits: [keep], truncated: false, historyTruncated: false, loading: false,
    })

    expect(Object.keys(store.getSnapshot().byWorkspace.a?.commitFiles ?? {})).toEqual(['h-keep', 'h-load'])
  })

  it('prunes expanded directories at and under a non-root interrupted directory', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.setDirectory('a', 'src', { entries: [], truncated: false, loading: true })
    actions.setDirectoryExpanded('a', '', true)
    actions.setDirectoryExpanded('a', 'src', true)
    actions.setDirectoryExpanded('a', 'src/deep', true)
    actions.setDirectoryExpanded('a', 'other', true)

    actions.ensureWorkspace('a')

    expect(store.getSnapshot().byWorkspace.a?.directories).toEqual({})
    expect(store.getSnapshot().byWorkspace.a?.expandedDirectories).toEqual({ '': true, other: true })
  })

  it('closes the final tab and clears the selection with it', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', { id: 'one', path: 'one', title: 'one', kind: 'text', loading: false })
    expect(store.getSnapshot().byWorkspace.a).toMatchObject({ tabs: [{ id: 'one' }], activeTabId: 'one' })
    actions.selectTab('a', 'one')
    actions.closeTab('a', 'one')
    expect(store.getSnapshot().byWorkspace.a).toMatchObject({ tabs: [], activeTabId: null })
  })

  it('carries a renamed file tab, its mode, its unsaved-edit fact, and its selection to the new path', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', { id: 'file:src/old.md', path: 'src/old.md', title: 'old.md', kind: 'markdown', loading: false, content: '#' })
    actions.openTab('a', { id: 'file:other.md', path: 'other.md', title: 'other.md', kind: 'markdown', loading: false, content: '#' })
    actions.selectTab('a', 'file:src/old.md')
    actions.setPreviewMode('a', 'file:src/old.md', 'edit')
    actions.setDocumentDirty('a', 'file:src/old.md', true)

    actions.renameFileTab('a', 'src/old.md', 'src/new-name.md', 'new-name.md')

    const account = store.getSnapshot().byWorkspace.a
    expect(account?.tabs.map(tab => [tab.id, tab.path, tab.title])).toEqual([
      ['file:src/new-name.md', 'src/new-name.md', 'new-name.md'],
      ['file:other.md', 'other.md', 'other.md'],
    ])
    expect(account?.activeTabId).toBe('file:src/new-name.md')
    expect(account?.previewMode).toEqual({ 'file:src/new-name.md': 'edit' })
    expect(account?.documentDirty).toEqual({ 'file:src/new-name.md': true })
    // A file without an open tab renames without touching the account.
    actions.renameFileTab('a', 'unopened.md', 'renamed.md', 'renamed.md')
    expect(store.getSnapshot().byWorkspace.a).toBe(account)
    // A clean tab carries no mode or dirty fact over.
    actions.renameFileTab('a', 'other.md', 'other-renamed.md', 'other-renamed.md')
    const after = store.getSnapshot().byWorkspace.a
    expect(after?.tabs[1]).toMatchObject({ id: 'file:other-renamed.md', title: 'other-renamed.md' })
    expect(after?.previewMode).toEqual({ 'file:src/new-name.md': 'edit' })
    expect(after?.documentDirty).toEqual({ 'file:src/new-name.md': true })
  })

  it('carries everything under a renamed directory over to its new path', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.ensureWorkspace('a')
    actions.setDirectory('a', 'notes', { entries: [{ name: 'guide.md', path: 'notes/guide.md', kind: 'file' }], truncated: false, loading: false })
    actions.setDirectory('a', 'notes/images', { entries: [], truncated: false, loading: false })
    actions.setDirectory('a', 'notes-old', { entries: [], truncated: false, loading: false })
    actions.setDirectoryExpanded('a', 'notes', true)
    actions.setDirectoryExpanded('a', 'notes/images', false)
    actions.setDirectoryExpanded('a', 'notes-old', true)
    actions.openTab('a', { id: 'file:notes/guide.md', path: 'notes/guide.md', title: 'guide.md', kind: 'markdown', loading: false, content: '# Guide' })
    actions.openTab('a', { id: 'diff:worktree:notes/guide.md', path: 'notes/guide.md', title: 'guide.md', kind: 'diff', loading: false })
    actions.openTab('a', { id: 'file:notes/images/logo.png', path: 'notes/images/logo.png', title: 'logo.png', kind: 'image', loading: false })
    actions.openTab('a', { id: 'file:notes-old/note.md', path: 'notes-old/note.md', title: 'note.md', kind: 'text', loading: false })
    actions.setPreviewMode('a', 'file:notes/guide.md', 'edit')
    actions.setDocumentDirty('a', 'file:notes/images/logo.png', true)
    actions.selectTab('a', 'file:notes/images/logo.png')

    actions.renameDirectory('a', 'notes', 'content/v2/manual')

    const account = store.getSnapshot().byWorkspace.a
    expect(account?.tabs.map(tab => [tab.id, tab.path, tab.title])).toEqual([
      ['file:content/v2/manual/guide.md', 'content/v2/manual/guide.md', 'guide.md'],
      // A diff tab is an immutable snapshot of the path it opened at.
      ['diff:worktree:notes/guide.md', 'notes/guide.md', 'guide.md'],
      ['file:content/v2/manual/images/logo.png', 'content/v2/manual/images/logo.png', 'logo.png'],
      ['file:notes-old/note.md', 'notes-old/note.md', 'note.md'],
    ])
    expect(account?.tabs[0]?.content).toBe('# Guide')
    expect(account?.activeTabId).toBe('file:content/v2/manual/images/logo.png')
    expect(account?.previewMode).toEqual({ 'file:content/v2/manual/guide.md': 'edit' })
    expect(account?.documentDirty).toEqual({ 'file:content/v2/manual/images/logo.png': true })
    expect(account?.expandedDirectories).toEqual({
      '': true, 'content/v2/manual': true, 'content/v2/manual/images': false, 'notes-old': true,
    })
    expect(Object.keys(account?.directories ?? {})).toEqual(['content/v2/manual', 'content/v2/manual/images', 'notes-old'])
    expect(account?.directories['content/v2/manual']?.entries).toEqual([
      { name: 'guide.md', path: 'content/v2/manual/guide.md', kind: 'file' },
    ])
  })

  it('keeps retained accounts and reconciles tab edits, selection and activity', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.ensureWorkspace('a')
    actions.retainWorkspaces(['a'])
    actions.openTab('a', { id: 'one', path: 'one', title: 'one', kind: 'text', loading: false })
    actions.openTab('a', { id: 'one', path: 'one', title: 'reopened', kind: 'text', loading: false })
    actions.updateTab('a', { id: 'one', path: 'one', title: 'updated', kind: 'text', loading: false })
    actions.closeTab('a', 'one')
    actions.setGitArea('a', 'staged')
    actions.setSyncedActivity('a', 12)
    expect(store.getSnapshot().byWorkspace.a).toMatchObject({
      tabs: [], activeTabId: null, gitArea: 'staged', syncedActivity: 12,
    })
  })

  it('defaults accounts to automatic file watching and records the manual drop', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.ensureWorkspace('a')
    expect(store.getSnapshot().byWorkspace.a?.fileWatch).toBe('auto')
    actions.setFileWatch('a', 'manual')
    expect(store.getSnapshot().byWorkspace.a?.fileWatch).toBe('manual')
  })

  it('reselects the previous tab after closing the active last tab', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', { id: 'one', path: 'one', title: 'one', kind: 'text', loading: false })
    actions.openTab('a', { id: 'two', path: 'two', title: 'two', kind: 'text', loading: false })
    actions.closeTab('a', 'one')
    expect(store.getSnapshot().byWorkspace.a).toMatchObject({ activeTabId: 'two' })
    actions.openTab('a', { id: 'one', path: 'one', title: 'one', kind: 'text', loading: false })
    actions.selectTab('a', 'two')
    actions.closeTab('a', 'two')
    expect(store.getSnapshot().byWorkspace.a).toMatchObject({ activeTabId: 'one' })
  })
})

describe('document preview mode and unsaved-edit facts', () => {
  const tab = (id: string) => ({ id, path: id.slice(5), title: id.slice(5), kind: 'markdown' as const, loading: false, content: '#' })

  it('records a per-tab mode that defaults to absent and survives tab selection', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', tab('file:one.md'))
    expect(store.getSnapshot().byWorkspace.a?.previewMode).toEqual({})
    actions.setPreviewMode('a', 'file:one.md', 'edit')
    actions.openTab('a', tab('file:two.md'))
    actions.selectTab('a', 'file:one.md')
    expect(store.getSnapshot().byWorkspace.a?.previewMode).toEqual({ 'file:one.md': 'edit' })
    actions.setPreviewMode('a', 'file:one.md', 'preview')
    expect(store.getSnapshot().byWorkspace.a?.previewMode).toEqual({ 'file:one.md': 'preview' })
  })

  it('tracks unsaved-edit facts per tab and only writes when the fact changes', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', tab('file:one.md'))
    const before = store.getSnapshot()
    actions.setDocumentDirty('a', 'file:one.md', false)
    expect(store.getSnapshot()).toBe(before)
    actions.setDocumentDirty('a', 'file:one.md', true)
    expect(store.getSnapshot().byWorkspace.a?.documentDirty).toEqual({ 'file:one.md': true })
    actions.setDocumentDirty('a', 'file:one.md', false)
    expect(store.getSnapshot().byWorkspace.a?.documentDirty).toEqual({})
  })

  it('drops the mode and the dirty fact with the closed tab only', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', tab('file:one.md'))
    actions.openTab('a', tab('file:two.md'))
    actions.setPreviewMode('a', 'file:one.md', 'edit')
    actions.setPreviewMode('a', 'file:two.md', 'edit')
    actions.setDocumentDirty('a', 'file:one.md', true)
    actions.setDocumentDirty('a', 'file:two.md', true)
    actions.closeTab('a', 'file:one.md')
    expect(store.getSnapshot().byWorkspace.a?.previewMode).toEqual({ 'file:two.md': 'edit' })
    expect(store.getSnapshot().byWorkspace.a?.documentDirty).toEqual({ 'file:two.md': true })
  })

  it('prunes mode and dirty facts of tabs that no longer exist when a Workspace becomes active again', () => {
    const { store, actions } = createWorkspaceWorkbenchStore().create()
    actions.openTab('a', tab('file:kept.md'))
    actions.openTab('a', { ...tab('file:gone.md'), loading: true })
    actions.setPreviewMode('a', 'file:kept.md', 'edit')
    actions.setPreviewMode('a', 'file:gone.md', 'edit')
    actions.setDocumentDirty('a', 'file:kept.md', true)
    actions.setDocumentDirty('a', 'file:gone.md', true)
    actions.ensureWorkspace('a')
    expect(store.getSnapshot().byWorkspace.a?.previewMode).toEqual({ 'file:kept.md': 'edit' })
    expect(store.getSnapshot().byWorkspace.a?.documentDirty).toEqual({ 'file:kept.md': true })
  })
})
