/** Document-tab identity and path helpers shared by the workbench entries. */
import type { IWorkspaces } from '@deepseek-ai/dsh-client-runtime/client'
import type { WorkbenchTab } from './stores.ts'
import { previewType } from './preview-kind.ts'

type TextRead = Awaited<ReturnType<IWorkspaces['readFile']>>

/**
 * The last segment of a path, whichever separator an absolute Host path uses.
 * @param path - workspace-relative or absolute path.
 * @returns the file or directory name.
 */
export function basename(path: string): string {
  /* v8 ignore next -- split always returns at least one element, including for an empty string. */
  return path.split(/[\\/]/).pop() ?? path
}

/**
 * Whether a path addresses a location on the Host by its absolute spelling
 * (POSIX, drive, or UNC) rather than a file inside the Workspace, which the
 * workbench addresses relatively.
 * @param path - a tab, entry, or request path.
 * @returns true for an absolute path.
 */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[/\\]/.test(path) || path.startsWith('\\\\')
}

/**
 * The tab id the workbench gives one opened file.
 * @param path - workspace-relative file path.
 * @returns the tab id.
 */
export function fileTabId(path: string): string {
  return `file:${path}`
}

/**
 * Directory-prefix of one path: `a/b/c.md` yields `a/b`, a root file yields `''`.
 * @param path - workspace-relative or absolute path.
 * @returns the parent directory path, or the empty string for the root.
 */
export function parentDirectory(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index === -1 ? '' : path.slice(0, index)
}

/**
 * The tab a finished text read of one file yields, with the decode facts the read reported.
 * @param path - workspace-relative file path.
 * @param value - the finished read.
 * @returns the tab carrying the decoded content.
 */
export function readTab(path: string, value: TextRead): WorkbenchTab {
  const descriptor = previewType(path)
  return {
    id: fileTabId(path), path, title: basename(path), kind: descriptor.kind, loading: false,
    ...(descriptor.language === undefined ? {} : { language: descriptor.language }),
    content: value.content, bytes: value.bytes, truncated: value.truncated,
    encoding: value.encoding, encodingSource: value.encodingSource, bom: value.bom, eol: value.eol,
  }
}
