/** Concrete `Host` aliases of the operator's OpenSSH client configuration, resolved by the client itself. */
import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { SshConfigHost } from './types.ts'

const exec = promisify(execFile)
/** Listing bound of the picker: an operator rarely keeps more concrete hosts. */
const MAX_ALIASES = 256
const MAX_DEPTH = 4
const MAX_FILE_BYTES = 1024 * 1024
const RESOLVE_TIMEOUT_MS = 10_000
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const GLOB = /[*?[]/u

/** Translate one shell-style pattern with `*` and `?` into a regular expression.
 * @param pattern - pattern without path separators.
 * @returns an anchored expression.
 */
function expression(pattern: string): RegExp {
  return new RegExp(`^${pattern.split('').map(char => char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('')}$`, 'u')
}

/** Concrete aliases and global include targets of one configuration file.
 * @param text - content of one OpenSSH client configuration file.
 * @returns aliases of its `Host` lines outside `Match` blocks, and the paths of the `Include` lines above the first block.
 */
export function parseSshConfig(text: string): { aliases: string[]; includes: string[] } {
  const aliases: string[] = []
  const includes: string[] = []
  // From the first `Host` or `Match` line on, every option belongs to a block: a nested include is conditional and never global.
  let block = false
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/u, '').trim()
    const separator = line.search(/[=\s]/u)
    if (separator < 1) continue
    const keyword = line.slice(0, separator).toLowerCase()
    const value = line.slice(separator).replace(/^=?\s*/u, '').trim()
    if (keyword === 'match') { block = true; continue }
    if (keyword === 'host') {
      block = true
      // Patterns never name one machine; only concrete aliases do.
      for (const alias of value.split(/\s+/u)) if (ALIAS.test(alias)) aliases.push(alias)
    } else if (keyword === 'include' && !block) includes.push(...value.split(/\s+/u))
  }
  return { aliases, includes }
}

async function collect(path: string, sshDirectory: string, depth: number, seen: Set<string>): Promise<string[]> {
  const absolute = resolve(sshDirectory, path.replace(/^~(?=$|\/)/u, homedir()))
  if (depth > MAX_DEPTH || seen.has(absolute)) return []
  seen.add(absolute)
  let text: string
  try {
    const bytes = await readFile(absolute)
    if (bytes.length > MAX_FILE_BYTES) return []
    text = bytes.toString('utf8')
  } catch { return [] }
  const { aliases, includes } = parseSshConfig(text)
  const found = [...aliases]
  for (const include of includes) {
    const expanded = include.replace(/^~(?=$|\/)/u, homedir())
    const directory = isAbsolute(expanded) ? dirname(expanded) : sshDirectory
    // A globbed include lists its directory; a plain path is read as it is.
    const pattern = basename(expanded)
    const names = GLOB.test(pattern) ? await readdir(directory).catch(() => [] as string[]) : [pattern]
    const targets = names.filter(name => expression(pattern).test(name)).sort().map(name => join(directory, name))
    for (const target of targets) found.push(...await collect(target, sshDirectory, depth + 1, seen))
  }
  return found
}

/**
 * List the concrete `Host` aliases of an OpenSSH client configuration with the fields the client resolves them to.
 * @param config - client configuration file; defaults to the operator's `~/.ssh/config`.
 * @returns aliases sorted by name; empty when the file does not exist.
 */
export async function listSshConfigHosts(config = join(homedir(), '.ssh', 'config')): Promise<SshConfigHost[]> {
  const aliases = [...new Set(await collect(config, dirname(config), 0, new Set<string>()))].sort().slice(0, MAX_ALIASES)
  const hosts: SshConfigHost[] = []
  for (const alias of aliases) {
    let resolved: string
    try {
      // The client resolves the alias exactly as a later connection would, without any network traffic.
      resolved = (await exec('ssh', ['-G', '-F', config, alias], { timeout: RESOLVE_TIMEOUT_MS, maxBuffer: 1024 * 1024 })).stdout
    } catch {
      // An alias the client cannot resolve is not offered.
      continue
    }
    const values = new Map<string, string[]>()
    for (const line of resolved.split('\n')) {
      const separator = line.indexOf(' ')
      if (separator < 1) continue
      const keyword = line.slice(0, separator)
      const value = line.slice(separator + 1)
      const known = values.get(keyword)
      if (known === undefined) values.set(keyword, [value])
      else if (keyword === 'identityfile') known.push(value)
    }
    const host = values.get('hostname')?.[0]
    const username = values.get('user')?.[0]
    const port = Number(values.get('port')?.[0])
    if (host === undefined || host === '' || username === undefined || !Number.isInteger(port) || port < 1 || port > 65535) continue
    const proxyJump = values.get('proxyjump')?.[0]
    hosts.push({ alias, host, port, username,
      identityFiles: (values.get('identityfile') ?? []).filter(path => path !== 'none').map(path => path.replace(/^~(?=$|\/)/u, homedir())),
      ...(proxyJump === undefined || proxyJump === 'none' ? {} : { proxyJump }) })
  }
  return hosts
}
