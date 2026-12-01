/** Mention grammar of plugin references: `@[label](dsh-plugin:<package>)`, with the bare package name as the payload. */
import type { PluginReferenceInput } from './types.ts'

export type { PluginReferenceInput } from './types.ts'

/** URI scheme reserved for plugin references. */
export const PLUGIN_REFERENCE_SCHEME = 'dsh-plugin:'
/** An npm package name: an optional scope, then a name of lower-case letters, digits, and `._~-`. */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
/** One Markdown mention; the label may escape `\` and `]` with a backslash. */
const MENTION = /@\[((?:\\.|[^\\\]])*)\]\(dsh-plugin:([^\s)]+)\)/gu

/** Result of extracting plugin mentions from one text value. */
export interface ParsedPluginReferenceText {
  /** Text with each mention replaced by a readable `@label` span. */
  readonly text: string
  /** Mentions in appearance order, before deduplication. */
  readonly references: readonly PluginReferenceInput[]
}

/** Escape `\` and `]` so a label cannot end its mention early. */
function escapeLabel(label: string): string {
  return label.replace(/[\\]/gu, char => `\\${char}`).replace(/\]/gu, '\\]')
}

/** Undo {@link escapeLabel}. */
function unescapeLabel(raw: string): string {
  return raw.replace(/\\(.)/gu, '$1')
}

/**
 * Whether a value is an npm package name.
 * @param value - candidate name.
 * @returns whether the name is well-formed.
 */
export function isPluginPackageName(value: string): boolean {
  return PACKAGE_NAME.test(value)
}

/**
 * The display label of a package: its name without the scope and the `dsh-`, `dsh-host-`, or `dsh-client-` prefix.
 * @param packageName - an npm package name.
 * @returns the label the menu and the context show.
 */
export function pluginLabel(packageName: string): string {
  const unscoped = packageName.startsWith('@') ? packageName.slice(packageName.indexOf('/') + 1) : packageName
  return unscoped.replace(/^dsh-(?:host-|client-)?/u, '')
}

/**
 * Render the canonical mention of a package.
 * @param reference - package name and the label to show.
 * @returns the `@[label](dsh-plugin:<package>)` mention.
 * @throws `Error` when the package name is not well-formed.
 */
export function formatPluginMention(reference: PluginReferenceInput): string {
  if (!isPluginPackageName(reference.packageName)) throw new Error(`invalid plugin package name ${JSON.stringify(reference.packageName)}`)
  return `@[${escapeLabel(reference.label)}](${PLUGIN_REFERENCE_SCHEME}${reference.packageName})`
}

/**
 * Extract Markdown mentions from one text value. A mention whose payload is not a bare package name is ordinary text.
 * @param text - user text carrying zero or more mentions.
 * @returns readable text and the cited packages in appearance order.
 */
export function parsePluginReferenceText(text: string): ParsedPluginReferenceText {
  const references: PluginReferenceInput[] = []
  const rendered = text.replace(MENTION, (match: string, rawLabel: string, packageName: string): string => {
    if (!isPluginPackageName(packageName)) return match
    // An empty label shows the package name.
    const label = unescapeLabel(rawLabel) || packageName
    references.push({ packageName, label })
    return `@${label}`
  })
  return { text: rendered, references }
}
