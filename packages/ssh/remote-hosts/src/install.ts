/** Verify a supplied remote-server artifact and install it under the local artifacts root. */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { inspectArtifact } from './artifact.ts'
import type { InstalledArtifact, RemoteArchitecture, RemotePlatform } from './types.ts'
import { RemoteHostsError } from './validation.ts'

const exec = promisify(execFile)
const TARGET = /^(linux|darwin|win32)-(x64|arm64)$/u
/** Listing bound of one archive: the artifact manifest admits at most 200000 files. */
const MAX_ENTRIES = 200_000
/** Expanded byte bound of one archive; a deployed closure is far smaller. */
const MAX_BYTES = 8 * 1024 * 1024 * 1024
const LISTING_BYTES = 32 * 1024 * 1024
/* v8 ignore next -- the Windows tar binary is resolved only on Windows. */
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar'
/* v8 ignore next -- macOS bsdtar has no GNU permission switch; its root default keeps modes, which the install never executes. */
const EXTRACTION_FLAGS = process.platform === 'linux' ? ['--no-same-permissions'] : []

function targetOf(name: string): { platform: RemotePlatform; architecture: RemoteArchitecture } {
  const match = TARGET.exec(name)
  /* v8 ignore next -- every caller tests the name against the same expression first. */
  if (!match) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  return { platform: match[1] as RemotePlatform, architecture: match[2] as RemoteArchitecture }
}

/** Sum the expanded bytes of a `tar -tvf` listing and refuse members outside the archive's own directory tree.
 * @param listing - GNU tar or bsdtar verbose table of contents.
 * @returns the bytes every member expands to.
 */
export function archiveEntries(listing: string): number {
  let total = 0
  let entries = 0
  for (const line of listing.split('\n')) {
    if (line.trim() === '') continue
    if (++entries > MAX_ENTRIES) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
    const columns = line.trim().split(/\s+/u)
    // GNU tar prints `owner/group`; bsdtar prints a link count, owner, and group.
    const wide = columns[1] !== undefined && !columns[1].includes('/')
    const size = Number(columns[wide ? 4 : 2])
    const name = columns.slice(wide ? 8 : 5).join(' ').replace(/ -> .*$/u, '').trim()
    if (!Number.isSafeInteger(size) || size < 0 || name === '' || name.startsWith('/') || name.split('/').includes('..')) {
      throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
    }
    total += size
    if (total > MAX_BYTES) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  }
  return total
}

async function archiveBytes(source: string): Promise<number> {
  try {
    return archiveEntries((await exec(tar, ['-tvf', source], { maxBuffer: LISTING_BYTES, timeout: 120_000 })).stdout)
  } catch {
    // An unreadable archive and a missing tar binary are the same operator-facing failure.
    throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  }
}

type Staged = { directory: string; artifact: Awaited<ReturnType<typeof inspectArtifact>> }

/** Whether anything below the staged directory is a file the artifact does not account for; a deploy would reject it remotely. */
async function hasExtras(directory: string, known: ReadonlySet<string>, relative = ''): Promise<boolean> {
  for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
    const path = relative === '' ? entry.name : `${relative}/${entry.name}`
    if (entry.isDirectory()) { if (await hasExtras(directory, known, path)) return true } else if (!known.has(path)) return true
  }
  return false
}

/** Refuse a staged artifact that carries files beyond its manifest. */
async function sealed(staged: Staged): Promise<Staged> {
  const known = new Set(['manifest.json', 'manifest.sha256', ...staged.artifact.files.map(file => file.path), ...staged.artifact.links])
  if (await hasExtras(staged.directory, known)) throw new RemoteHostsError('INVALID_ARTIFACT')
  return staged
}

/** Extract one archive into a private directory and verify the single target it holds.
 * @returns the staged target directory and the verified artifact.
 */
async function stageArchive(source: string, staging: string): Promise<Staged> {
  await archiveBytes(source)
  try {
    await exec(tar, ['-xf', source, '-C', staging, '--no-same-owner', ...EXTRACTION_FLAGS], { timeout: 600_000, maxBuffer: 1024 * 1024 })
    const entries = await readdir(staging)
    const only = entries.length === 1 ? entries[0] : undefined
    if (only === undefined) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
    const info = await lstat(join(staging, only))
    if (!info.isDirectory() || info.isSymbolicLink()) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
    const { platform, architecture } = targetOf(only)
    return await sealed({ directory: join(staging, only), artifact: await inspectArtifact(staging, platform, architecture) })
  } catch (error) {
    throw error instanceof RemoteHostsError ? error : new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  }
}

/** Copy one artifact directory into the staging area, keeping its links relative.
 * @returns the staged target directory and the verified artifact.
 */
async function stageDirectory(source: string, staging: string): Promise<Staged> {
  const name = basename(source)
  if (!TARGET.test(name)) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  const { platform, architecture } = targetOf(name)
  const artifact = await inspectArtifact(dirname(source), platform, architecture)
  await cp(source, join(staging, name), { recursive: true, verbatimSymlinks: true, dereference: false })
  return sealed({ directory: join(staging, name), artifact })
}

/**
 * Verify one artifact and publish it as the root's build for its target, replacing the previous one.
 * @param root - absolute directory containing platform/architecture folders.
 * @param source - absolute host-local artifact directory or `.tar`, `.tgz`, or `.tar.gz` archive holding one.
 * @returns the installed artifact's target, version, and digest.
 */
export async function installArtifact(root: string, source: string): Promise<InstalledArtifact> {
  if (!isAbsolute(root)) throw new RemoteHostsError('ARTIFACT_ROOT_NOT_ABSOLUTE')
  if (!isAbsolute(source)) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  const info = await lstat(source).catch(() => undefined)
  if (info === undefined) throw new RemoteHostsError('ARTIFACT_SOURCE_NOT_FOUND')
  const archive = !info.isDirectory() && /\.(?:tar|tgz|tar\.gz)$/iu.test(basename(source))
  if (!info.isDirectory() && !archive) throw new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const staging = join(root, `.import-${randomUUID()}`)
  const replaced = join(root, `.replaced-${randomUUID()}`)
  await mkdir(staging, { mode: 0o700 })
  try {
    const staged = info.isDirectory() ? await stageDirectory(source, staging) : await stageArchive(source, staging)
    const { platform, architecture } = targetOf(basename(staged.directory))
    const destination = join(root, basename(staged.directory))
    let previous = false
    try { await rename(destination, replaced); previous = true } catch (error) {
      /* v8 ignore next -- any failure but a missing previous build is a filesystem fault of the artifacts root. */
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    try { await rename(staged.directory, destination) } catch (error) {
      /* v8 ignore next -- a rejected rename within one directory is a filesystem fault; the previous build returns. */
      if (previous) await rename(replaced, destination)
      /* v8 ignore next -- the fault then surfaces through the caller's fixed diagnosis. */
      throw error
    }
    await rm(replaced, { recursive: true, force: true })
    return { platform, architecture, version: staged.artifact.version, digest: staged.artifact.digest }
  } catch (error) {
    /* v8 ignore next -- only the ignored filesystem faults above arrive here without their fixed diagnosis. */
    throw error instanceof RemoteHostsError ? error : new RemoteHostsError('INVALID_ARTIFACT_SOURCE')
  } finally { await rm(staging, { recursive: true, force: true }) }
}
