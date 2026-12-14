/**
 * YAML front matter at the top of a Markdown document, recognized the way
 * GitHub's file view recognizes it: a `---` first line, closed by the next
 * `---` line, holding a YAML mapping. Any other opening — an unclosed or
 * unparsable block, a scalar or a sequence — is Markdown, not front matter.
 */
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml'

/** A recognized front matter block: its mapping and the Markdown that follows. */
export interface FrontMatter {
  /** Top-level keys in document order. */
  data: Record<string, unknown>
  /** The document after the closing delimiter. */
  body: string
}

const DELIMITER = '---'

/**
 * Split a Markdown document's leading YAML front matter from its body. The
 * block parses under the JSON schema: numbers, booleans, and nulls are typed,
 * and a date or a version stays the text its author wrote.
 * @param text - the document text, LF or CRLF.
 * @returns the parsed mapping and the body, or `undefined` when the document
 *   does not open with a `---` line, never closes it, or the block is not a
 *   YAML mapping.
 */
export function splitFrontMatter(text: string): FrontMatter | undefined {
  const lines = text.split('\n')
  const bare = (line: string | undefined): boolean => line === DELIMITER || line === `${DELIMITER}\r`
  if (!bare(lines[0])) return undefined
  const closing = lines.findIndex((line, index) => index > 0 && bare(line))
  if (closing === -1) return undefined
  let data: unknown
  try {
    data = loadYaml(lines.slice(1, closing).join('\n'), { schema: JSON_SCHEMA })
  } catch {
    // YAML rejects the block (duplicate keys, tab indentation, an unresolved alias): not front matter.
    return undefined
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return undefined
  return { data: data as Record<string, unknown>, body: lines.slice(closing + 1).join('\n') }
}
