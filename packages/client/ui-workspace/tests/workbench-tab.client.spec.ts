import { describe, expect, it } from 'vitest'
import { previewType } from '../src/client/preview-kind.ts'
import { basename, isAbsolutePath, parentDirectory } from '../src/client/workbench-tab.ts'

describe('workbench path helpers', () => {
  it('tells an absolute Host path from a workspace-relative one', () => {
    expect(isAbsolutePath('/etc/hosts')).toBe(true)
    expect(isAbsolutePath('C:\\Windows\\win.ini')).toBe(true)
    expect(isAbsolutePath('D:/other/file.txt')).toBe(true)
    expect(isAbsolutePath('\\\\host\\share\\file.txt')).toBe(true)
    expect(isAbsolutePath('src/README.md')).toBe(false)
    expect(isAbsolutePath('')).toBe(false)
  })

  it('names and parents a path in either separator spelling', () => {
    expect(basename('/etc/hosts')).toBe('hosts')
    expect(basename('C:\\Windows\\win.ini')).toBe('win.ini')
    expect(parentDirectory('/etc/hosts')).toBe('/etc')
    expect(parentDirectory('C:\\Windows\\win.ini')).toBe('C:\\Windows')
    expect(parentDirectory('README.md')).toBe('')
    expect(previewType('C:\\docs\\v1.2\\notes.MD')).toEqual({ kind: 'markdown' })
  })
})
