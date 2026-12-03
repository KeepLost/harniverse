/**
 * The path arithmetic behind a document request: a file the conversation
 * names in the Host's spelling (absolute, or relative to the Session cwd)
 * becomes the Workspace-relative path the workbench's reads accept. Pure
 * string work, so it lives apart from the components and the apply world
 * that both call it.
 */
import { resolveWorkspacePath } from '@deepseek-ai/dsh-client-runtime/client'

/** Whether a path uses a Windows drive or UNC prefix, whose segments fold case and accept both separators. */
function isWindowsStylePath(value: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(value) || value.startsWith('\\\\')
}

/**
 * Normalize one absolute path into comparing segments: separators unified,
 * `.` dropped, `..` resolved without climbing above the root, and case folded
 * where the root is Windows-style.
 * @param absolute - the path to split, in either separator spelling.
 * @param windowsStyle - whether both separators and case folding apply.
 * @returns the normalized segments, root first.
 */
function segments(absolute: string, windowsStyle: boolean): string[] {
  const fold = (segment: string): string => (windowsStyle ? segment.toLowerCase() : segment)
  const result: string[] = []
  for (const raw of absolute.split(windowsStyle ? /[/\\]/ : /\//)) {
    const segment = fold(raw)
    if (segment === '' || segment === '.') continue
    if (segment === '..') result.pop()
    else result.push(segment)
  }
  return result
}

/**
 * The workbench-relative spelling of a file path the conversation names.
 * @param workspacePath - the Workspace root, in the Host's spelling.
 * @param sessionCwd - the Session working directory a relative path resolves
 * against; the Workspace root stands in for a Session naming none.
 * @param path - absolute, or relative to the Session cwd.
 * @returns the path relative to the Workspace root with `/` separators, or
 * undefined when the file lies outside the Workspace or is the root itself.
 */
export function documentPath(workspacePath: string, sessionCwd: string | undefined, path: string): string | undefined {
  const windowsStyle = isWindowsStylePath(workspacePath)
  const root = segments(workspacePath, windowsStyle)
  const target = segments(resolveWorkspacePath(sessionCwd === undefined || sessionCwd === '' ? workspacePath : sessionCwd, path), windowsStyle)
  if (target.length <= root.length) return undefined
  if (!root.every((segment, index) => target[index] === segment)) return undefined
  return target.slice(root.length).join('/')
}
