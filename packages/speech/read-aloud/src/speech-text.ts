/**
 * Reply Markdown reduced to the plain text that is read aloud. A compact deterministic line-based extraction: code
 * blocks, tables, images, HTML blocks, rules, and footnote definitions are dropped; headings, paragraphs, quotes, and
 * list items become one line each; emphasis, links, and inline code keep their text.
 * @module @deepseek-ai/dsh-read-aloud/speech-text
 */

/** Opening fence of a fenced code block: three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/
/** Indented code block: four spaces or a tab at the start of a block. */
const INDENTED = /^(?: {4}|\t)/
/** Block-level tag names; a line opening with one of them starts an HTML block. */
const HTML_BLOCK_TAGS = ['address', 'article', 'aside', 'base', 'basefont', 'blockquote', 'body', 'caption', 'center', 'col',
  'colgroup', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame',
  'frameset', 'h[1-6]', 'head', 'header', 'hr', 'html', 'iframe', 'legend', 'li', 'link', 'main', 'menu', 'menuitem', 'nav',
  'noframes', 'ol', 'optgroup', 'option', 'p', 'param', 'search', 'section', 'summary', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'title', 'tr', 'track', 'ul', 'script', 'pre', 'style', 'textarea']
/** Start of an HTML block: a comment, a declaration, or a block-level tag; CommonMark ends it at the next blank line. */
const HTML_BLOCK = new RegExp(`^ {0,3}<(?:!--|\\?|![A-Za-z]|\\/?(?:${HTML_BLOCK_TAGS.join('|')}))(?=[\\s/>])`, 'i')
/** ATX heading; the capture is everything after the hashes, trimmed in code since trailing hashes are not read. */
const HEADING = /^ {0,3}#{1,6}(.*)$/
/** Thematic break, or a setext underline, which is never read. */
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|=+[ \t]*)$/
/** Table delimiter row, such as `| --- | :---: |`. */
const TABLE_DELIMITER = /^ {0,3}\|?(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*:?-+:?[ \t]*\|?[ \t]*$/
/** Link reference definition or footnote definition. */
const DEFINITION = /^ {0,3}\[[^\]]+\]:[ \t]/
/** Blockquote marker, stripped once per pass. */
const QUOTE = /^ {0,3}>[ \t]?/
/** List item marker; the capture is the item text. */
const LIST = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/
/** Task list marker. */
const TASK = /^\[(?: |x|X)\][ \t]+/
/** Backslash-escaped ASCII punctuation, which the parser must not read as markup. */
const ESCAPE = /\\([!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~])/g
/** Placeholder that stands for one escaped character while inline markup is stripped. */
const ESCAPED = '\u0001'
/** Hard line break: two or more trailing spaces, or a trailing backslash. */
const HARD_BREAK = /(?:[ \t]{2,}|\\)$/
const IMAGE = /!\[[^\]]*\](?:\([^)]*\)|\[[^\]]*\])/g
const LINK = /\[([^\]\n]+)\](?:\([^)]*\)|\[[^\]]*\])/g
const SHORTCUT_REFERENCE = /\[([^\]\n]+)\](?!\()/g
const FOOTNOTE_REFERENCE = /\[\^[^\]]*\]/g
const INLINE_TAG = /<\/?[A-Za-z][^>]*>|<!--.*?-->/g
const INLINE_CODE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g
const STRONG_OR_DELETE = /\*\*|~~/g
const EMPHASIS = /\*([^\s*](?:[^*]*[^\s*])?)\*(?!\*)|(?<![\w*])_([^\s_](?:[^_]*[^\s_])?)_(?![\w*])/g

/**
 * Convert reply Markdown to the text a voice reads.
 * @param markdown - reply text as the model wrote it.
 * @returns plain text with one line per heading, paragraph, quote, or list item, or an empty string when nothing is
 *   readable prose.
 */
export function speechText(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  const output: string[] = []
  let paragraph: string[] = []
  let fence: { readonly char: string; readonly length: number } | undefined
  let html = false
  let code = false
  let table = false
  let previousBlank = true
  const flush = (): void => {
    if (paragraph.length > 0) output.push(paragraph.join(' '))
    paragraph = []
  }
  for (const [index, line] of lines.entries()) {
    const blank = line.trim() === ''
    const trimmed = line.trim()
    if (fence !== undefined) {
      if (new RegExp(`^ {0,3}${fence.char}{${String(fence.length)},}[ \t]*$`).test(line)) fence = undefined
      continue
    }
    if (html) {
      if (blank) html = false
      continue
    }
    if (code) {
      if (blank) code = false
      continue
    }
    if (table) {
      if (blank || !line.includes('|')) table = false
      continue
    }
    if (blank) {
      flush()
      previousBlank = true
      continue
    }
    const next = lines[index + 1]
    if (next !== undefined && line.includes('|') && TABLE_DELIMITER.test(next)) {
      flush()
      table = true
      continue
    }
    const opened = FENCE.exec(line)
    if (opened?.[1] !== undefined) {
      flush()
      fence = { char: opened[1][0] as string, length: opened[1].length }
      continue
    }
    if (HTML_BLOCK.test(line)) {
      flush()
      html = true
      continue
    }
    if (previousBlank && INDENTED.test(line)) {
      flush()
      code = true
      continue
    }
    previousBlank = false
    if (RULE.test(trimmed) || DEFINITION.test(line)) {
      flush()
      continue
    }
    const heading = HEADING.exec(line)
    if (heading !== null) {
      flush()
      // The capture always exists: the pattern matches the whole rest of the line.
      output.push(inline(heading[1] as string).trim().replace(/[ \t]+#+[ \t]*$/, ''))
      continue
    }
    let body = line
    for (let quote = QUOTE.exec(body); quote !== null; quote = QUOTE.exec(body)) body = body.slice(quote[0].length)
    const item = LIST.exec(body)
    if (item !== null) {
      flush()
      output.push(inline((item[1] as string).replace(TASK, '')))
      continue
    }
    const text = inline(body.replace(HARD_BREAK, ''))
    // A hard break ends the paragraph line here, so the next text line is read as a new one.
    if (text !== '') paragraph.push(text)
    if (text === '' || HARD_BREAK.test(body)) flush()
  }
  flush()
  return output.join('\n').replace(/[ \t]{2,}/g, ' ').trim()
}

/** Strip inline markup: escapes, code delimiters, emphasis markers, link targets, images, footnote marks, and tags. */
function inline(source: string): string {
  const escaped: string[] = []
  const protectedText = source.replace(ESCAPE, (_match, char: string) => {
    escaped.push(char)
    return ESCAPED
  })
  return protectedText
    .replace(IMAGE, '')
    .replace(FOOTNOTE_REFERENCE, '')
    .replace(LINK, '$1')
    .replace(SHORTCUT_REFERENCE, '$1')
    .replace(INLINE_CODE, '$2')
    .replace(INLINE_TAG, '')
    .replace(STRONG_OR_DELETE, '')
    .replace(EMPHASIS, (_match, star: string | undefined, underscore: string | undefined) => star ?? underscore as string)
    .replace(new RegExp(ESCAPED, 'g'), () => escaped.shift() as string)
    .trim()
}
