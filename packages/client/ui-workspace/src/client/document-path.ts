/**
 * The path arithmetic behind a document request: a file the conversation
 * names in the Host's spelling (absolute, or relative to the Session cwd)
 * becomes the path the workbench's reads accept — relative to the Workspace
 * for a file inside it, absolute for one anywhere else. Pure string work,
 * so it lives apart from the components and the apply world that both call
 * it.
 */
import { resolveWorkspacePath } from '@deepseek-ai/dsh-client-runtime/client'

/** Whether a path uses a Windows drive or UNC prefix, whose segments fold case and accept both separators. */
function isWindowsStylePath(value: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\')
}

/** One absolute path split for comparison: its anchor and its resolved segments, in their original case. */
interface Parts {
  /** The POSIX root (`/`), a drive (`C:`), or a UNC head (`//host/share`), empty segments included. */
  anchor: string[]
  /** Segments below the anchor: `.` dropped, `..` resolved without climbing above the anchor. */
  segments: string[]
}

/**
 * Split one absolute path into comparing parts: separators unified to `/`,
 * `.` dropped, and `..` resolved without climbing above the anchor.
 * @param absolute - the path to split, in either separator spelling.
 * @param windowsStyle - whether both separators apply.
 * @returns the anchor and the segments.
 */
function parts(absolute: string, windowsStyle: boolean): Parts {
  const pieces = absolute.split(windowsStyle ? /[/\\]/ : /\//)
  const drive = windowsStyle && /^[A-Za-z]:$/.test(pieces[0] as string)
  // The anchor is the POSIX root, a drive, or a UNC head: two empties, host, and share.
  const anchorLength = windowsStyle ? (drive ? 1 : 4) : 1
  const segments: string[] = []
  for (const piece of pieces.slice(anchorLength)) {
    if (piece === '' || piece === '.') continue
    if (piece === '..') {
      if (segments.length > 0) segments.pop()
      continue
    }
    segments.push(piece)
  }
  return { anchor: pieces.slice(0, anchorLength), segments }
}

/**
 * The workbench's spelling of a file path the conversation names.
 * @param workspacePath - the Workspace root, in the Host's spelling.
 * @param sessionCwd - the Session working directory a relative path resolves
 * against; the Workspace root stands in for a Session naming none.
 * @param path - absolute, or relative to the Session cwd.
 * @returns the path relative to the Workspace root with `/` separators for a
 * file inside it, otherwise its absolute path; undefined when the path names
 * the Workspace root itself.
 */
export function documentPath(workspacePath: string, sessionCwd: string | undefined, path: string): string | undefined {
  const windowsStyle = isWindowsStylePath(workspacePath)
  // Windows-style roots compare case-insensitively; POSIX ones stay exact.
  const fold = (piece: string): string => (windowsStyle ? piece.toLowerCase() : piece)
  const root = parts(workspacePath, windowsStyle)
  const target = parts(resolveWorkspacePath(sessionCwd === undefined || sessionCwd === '' ? workspacePath : sessionCwd, path), windowsStyle)
  const same = (left: readonly string[], right: readonly string[]): boolean =>
    left.length === right.length && left.every((piece, index) => fold(piece) === fold(right[index] as string))
  const inside = same(root.anchor, target.anchor) && target.segments.length >= root.segments.length
    && root.segments.every((segment, index) => fold(segment) === fold(target.segments[index] as string))
  if (!inside) {
    // An absolute path keeps its spelling: the anchor, a separator, then the segments.
    return target.segments.length === 0 ? `${target.anchor.join('/')}/` : `${target.anchor.join('/')}/${target.segments.join('/')}`
  }
  // The root itself, however it was spelled, is no document.
  return target.segments.length === root.segments.length ? undefined : target.segments.slice(root.segments.length).join('/')
}
