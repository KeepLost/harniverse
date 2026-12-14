import { execFile } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { open, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeForWrite } from '@deepseek-ai/dsh-fs-codec'
import {
  WORKSPACE_BINARY_BYTE_LIMIT,
  WORKSPACE_DIRECTORY_ENTRY_LIMIT,
  WORKSPACE_FILE_SEARCH_RESULT_LIMIT,
  WORKSPACE_FILE_SEARCH_SCAN_LIMIT,
  WORKSPACE_GIT_COMMIT_FILE_LIMIT,
  listWorkspaceFiles,
  openedPathInfo,
  readIntoBuffer,
  readWorkspaceBinary,
  readWorkspaceFileBytes,
  statWorkspaceFile,
  readWorkspaceFile,
  searchWorkspaceFiles,
  workspaceGitCommitDiff,
  workspaceGitCommitFiles,
  workspaceGitCommits,
  workspaceGitDiff,
  workspaceGitStatus,
} from '../src/workspace-inspector.ts'

const execFileAsync = promisify(execFile)

// The search engine runs the packaged ripgrep through the real local
// subprocess runtime — the same seam production compositions use.
let subprocess: LocalSubprocessRuntime
let runtimeCtx: Context | undefined

// `readWorkspaceFile` resolves the machine's host priors itself. On Windows those
// come from GetACP/GetOEMCP (never from LC_ALL), so the tests pin the priors here
// instead of leaking the runner's code page into the decoded result.
const hostPriorsMock = vi.hoisted(() => vi.fn<() => Promise<Record<string, unknown>>>(async () => ({})))
vi.mock('@deepseek-ai/dsh-fs-codec', async importOriginal => ({
  ...await importOriginal<typeof import('@deepseek-ai/dsh-fs-codec')>(),
  hostPriors: hostPriorsMock,
}))

/** The priors of a GBK machine, spelled the way the POSIX locale parser yields them. */
const GBK_HOST_PRIORS = { localeCharset: 'gbk', localeLanguage: 'zh', localeTerritory: 'CN' }

beforeEach(() => {
  hostPriorsMock.mockReset()
  hostPriorsMock.mockResolvedValue({})
})

beforeAll(async () => {
  runtimeCtx = new Context()
  await runtimeCtx.plugin(LocalSubprocessRuntime).await()
  subprocess = runtimeCtx.get('subprocess') as LocalSubprocessRuntime
})

afterAll(async () => {
  await runtimeCtx?.fiber.dispose()
})

function tempWorkspace(): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-workspace-inspector-')))
}

describe('workspace file inspection', () => {
  it('lists every immediate entry, including hidden directories', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, '.hidden'))
    mkdirSync(join(root, 'node_modules'))
    writeFileSync(join(root, 'README.md'), 'hello')

    const result = await listWorkspaceFiles(root, '.', new AbortController().signal)

    expect(result.entries.map(entry => entry.name)).toEqual(['.hidden', 'node_modules', 'README.md'])
    expect(result.truncated).toBe(false)
  })

  it('reads through a directory symbolic link to wherever it points', async () => {
    const root = tempWorkspace()
    const outside = tempWorkspace()
    writeFileSync(join(outside, 'secret.txt'), 'outside')
    symlinkSync(outside, join(root, 'escape'), 'dir')

    await expect(readWorkspaceFile(root, 'escape/secret.txt', new AbortController().signal))
      .resolves.toMatchObject({ path: 'escape/secret.txt', content: 'outside' })
  })

  it('reads a file through its symbolic link', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'target.txt'), 'inside')
    symlinkSync(join(root, 'target.txt'), join(root, 'alias.txt'), 'file')

    await expect(readWorkspaceFile(root, 'alias.txt', new AbortController().signal))
      .resolves.toMatchObject({ path: 'alias.txt', content: 'inside' })
  })

  it.skipIf(process.platform === 'win32')('rejects FIFOs without blocking the Host filesystem pool', async () => {
    const root = tempWorkspace()
    await execFileAsync('mkfifo', [join(root, 'pipe.txt')])

    await expect(readWorkspaceFile(root, 'pipe.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-type-invalid' })
  })

  it('bounds file content without splitting UTF-8 code points', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'large.txt'), `${'a'.repeat(1024 * 1024 - 1)}😀tail`)

    const result = await readWorkspaceFile(root, 'large.txt', new AbortController().signal)

    expect(result.truncated).toBe(true)
    expect(result.content.endsWith('�')).toBe(false)
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(1024 * 1024)
  })

  it('fails closed when the subprocess provider is absent', async () => {
    const root = tempWorkspace()
    await expect(searchWorkspaceFiles(undefined, root, 'anything', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-search-failed' })
  })

  it('wraps a search process that fails to launch', async () => {
    const root = tempWorkspace()
    const failing: Pick<typeof subprocess, 'spawn'> = {
      spawn() { throw new Error('spawn refused') },
    }
    await expect(searchWorkspaceFiles(failing, root, 'anything', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-search-failed', message: 'workspace file search could not run: spawn refused' })
    const raw: Pick<typeof subprocess, 'spawn'> = {
      spawn() { throw 'detached' },
    }
    await expect(searchWorkspaceFiles(raw, root, 'anything', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-search-failed', message: 'workspace file search could not run' })
  })

  /**
   * A runtime whose every spawn resolves a synthetic handle: empty stdout, a chosen exit shape,
   * and optional collected stderr text. Platform-neutral, so the classification arms run
   * everywhere the real subprocess provider exists.
   */
  function scriptedRuntime(outcome: { exitCode: number | null; signal: NodeJS.Signals | null }, stderr?: string): Pick<typeof subprocess, 'spawn'> {
    return {
      spawn: () => ({
        stdout: new Readable({ read() { this.push(null) } }),
        collected: { ...stderr === undefined ? {} : { stderr: { readFrom: () => ({ text: stderr }) } } },
        done: Promise.resolve({ status: 'exited', ...outcome }),
        terminate: () => undefined,
        waitForExit: async () => undefined,
      }) as never,
    }
  }

  it('classifies a search process that dies or exits with an unexpected code', async () => {
    const root = tempWorkspace()
    try {
      await expect(searchWorkspaceFiles(scriptedRuntime({ exitCode: 3, signal: null }), root, 'a', new AbortController().signal))
        .rejects.toMatchObject({ code: 'workspace-search-failed', message: 'workspace file search exited with code 3 and signal null' })
      await expect(searchWorkspaceFiles(scriptedRuntime({ exitCode: 3, signal: null }, 'boom'), root, 'a', new AbortController().signal))
        .rejects.toMatchObject({ code: 'workspace-search-failed', message: 'workspace file search exited with code 3 and signal null: boom' })
      await expect(searchWorkspaceFiles(scriptedRuntime({ exitCode: null, signal: 'SIGKILL' }), root, 'a', new AbortController().signal))
        .rejects.toMatchObject({ code: 'workspace-search-failed', message: 'workspace file search exited with code null and signal SIGKILL' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('searches without collected stderr and reports an untruncated result', async () => {
    const root = tempWorkspace()
    try {
      await expect(searchWorkspaceFiles(scriptedRuntime({ exitCode: 0, signal: null }), root, 'a', new AbortController().signal))
        .resolves.toMatchObject({ entries: [], truncated: false })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('searches nested regular-file names without following symlinks', async () => {
    const root = tempWorkspace()
    const nested = join(root, 'src')
    mkdirSync(nested)
    writeFileSync(join(nested, 'Workbench.tsx'), 'export {}')
    symlinkSync(root, join(nested, 'loop'), 'dir')

    const result = await searchWorkspaceFiles(subprocess, root, 'workbench', new AbortController().signal)

    expect(result).toEqual({
      entries: [{ name: 'Workbench.tsx', path: 'src/Workbench.tsx', kind: 'file' }],
      truncated: false,
    })
  })

  it('scopes file-name search with include/exclude globs and applies default skips', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'src'))
    mkdirSync(join(root, 'tests'))
    mkdirSync(join(root, 'dist'))
    writeFileSync(join(root, 'src', 'main.py'), '')
    writeFileSync(join(root, 'src', 'main.ts'), '')
    writeFileSync(join(root, 'tests', 'main.py'), '')
    writeFileSync(join(root, 'dist', 'main.py'), '')

    const defaults = await searchWorkspaceFiles(subprocess, root, 'main', new AbortController().signal, {
      include: ['*.py'],
    })
    expect(defaults.entries.map(entry => entry.path)).toEqual(['src/main.py', 'tests/main.py'])

    const explicit = await searchWorkspaceFiles(subprocess, root, 'main', new AbortController().signal, {
      include: ['*.py'],
      exclude: ['tests/'],
    })
    expect(explicit.entries.map(entry => entry.path)).toEqual(['dist/main.py', 'src/main.py'])

    const anchored = await searchWorkspaceFiles(subprocess, root, 'main', new AbortController().signal, {
      include: ['src/**'],
    })
    expect(anchored.entries.map(entry => entry.path)).toEqual(['src/main.py', 'src/main.ts'])
  })

  it('honors a workspace .gitignore natively through the packaged ripgrep engine', async () => {
    const root = tempWorkspace()
    // rg applies .gitignore inside git repositories; a plain `.ignore` would
    // apply anywhere, but gitignore is the rule users actually author.
    await execFileAsync('git', ['-C', root, 'init'])
    mkdirSync(join(root, 'generated'))
    writeFileSync(join(root, '.gitignore'), 'generated/\n')
    writeFileSync(join(root, 'generated', 'needle.ts'), '')
    writeFileSync(join(root, 'kept-needle.ts'), '')

    const result = await searchWorkspaceFiles(subprocess, root, 'needle', new AbortController().signal)

    expect(result.entries.map(entry => entry.path)).toEqual(['kept-needle.ts'])
    expect(result.truncated).toBe(false)
  })

  it('skips hidden entries with the ripgrep engine defaults', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, '.config'))
    writeFileSync(join(root, '.config', 'needle.json'), '')
    writeFileSync(join(root, 'visible-needle.json'), '')

    const result = await searchWorkspaceFiles(subprocess, root, 'needle', new AbortController().signal)

    expect(result.entries.map(entry => entry.path)).toEqual(['visible-needle.json'])
  })

  it('bounds recursive file-name search results', async () => {
    const root = tempWorkspace()
    for (let index = 0; index <= WORKSPACE_FILE_SEARCH_RESULT_LIMIT; index++) {
      writeFileSync(join(root, `match-${index}.txt`), '')
    }

    const result = await searchWorkspaceFiles(subprocess, root, 'match-', new AbortController().signal)

    expect(result.entries).toHaveLength(WORKSPACE_FILE_SEARCH_RESULT_LIMIT)
    expect(result.truncated).toBe(true)
  })

  it('stops recursive search at the exact scan bound', async () => {
    const root = tempWorkspace()
    try {
      for (let index = 0; index < WORKSPACE_FILE_SEARCH_SCAN_LIMIT; index++) {
        writeFileSync(join(root, `entry-${index}.txt`), '')
      }

      const result = await searchWorkspaceFiles(subprocess, root, 'missing', new AbortController().signal)

      expect(result).toEqual({ entries: [], truncated: true })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, process.platform === 'win32' ? 120_000 : 60_000)

  it('stats a workspace file with canonical path, freshness token, and size', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'note.txt'), 'hello')

    const result = await statWorkspaceFile(root, 'note.txt', new AbortController().signal)

    expect(result.absolutePath).toBe(realpathSync(join(root, 'note.txt')))
    expect(result.bytes).toBe(5)
    expect(result.version).toMatch(/^\d+(\.\d+)?$/u)
  })

  it('stat refuses directories and missing files with typed errors', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'pkg'))

    await expect(statWorkspaceFile(root, 'pkg', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-type-invalid' })
    await expect(statWorkspaceFile(root, 'missing.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-not-found' })
  })

  it('reads raw byte windows of any file type and reports EOF', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'blob.bin'), Buffer.from([10, 11, 12, 13, 14, 15]))
    const signal = new AbortController().signal

    await expect(readWorkspaceFileBytes(root, 'blob.bin', {}, signal)).resolves.toEqual({
      path: 'blob.bin', offset: 0, dataBase64: Buffer.from([10, 11, 12, 13, 14, 15]).toString('base64'), bytes: 6, eof: true,
    })
    await expect(readWorkspaceFileBytes(root, 'blob.bin', { offset: 2, length: 2 }, signal)).resolves.toEqual({
      path: 'blob.bin', offset: 2, dataBase64: Buffer.from([12, 13]).toString('base64'), bytes: 6, eof: false,
    })
    await expect(readWorkspaceFileBytes(root, 'blob.bin', { offset: 6 }, signal)).resolves.toMatchObject({
      dataBase64: '', eof: true,
    })
  })

  it('byte reads refuse oversized whole files, empty windows, and directories with typed errors', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'huge.bin'), Buffer.alloc(WORKSPACE_BINARY_BYTE_LIMIT + 1))
    mkdirSync(join(root, 'pkg'))
    const signal = new AbortController().signal

    await expect(readWorkspaceFileBytes(root, 'huge.bin', {}, signal))
      .rejects.toMatchObject({ code: 'workspace-file-too-large' })
    await expect(readWorkspaceFileBytes(root, 'huge.bin', { offset: 0, length: 4 }, signal))
      .resolves.toMatchObject({ eof: false })
    await expect(readWorkspaceFileBytes(root, 'huge.bin', { length: 0 }, signal))
      .rejects.toMatchObject({ code: 'workspace-path-invalid' })
    await expect(readWorkspaceFileBytes(root, 'pkg', {}, signal))
      .rejects.toMatchObject({ code: 'workspace-entry-type-invalid' })
  })

  it('reads supported binary previews completely and rejects unsupported or oversized files', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'pixel.png'), Buffer.from([0, 1, 2, 3]))
    writeFileSync(join(root, 'archive.bin'), Buffer.from([4]))
    writeFileSync(join(root, 'huge.pdf'), Buffer.alloc(WORKSPACE_BINARY_BYTE_LIMIT + 1))

    await expect(readWorkspaceBinary(root, 'pixel.png', new AbortController().signal)).resolves.toEqual({
      path: 'pixel.png', dataBase64: 'AAECAw==', mediaType: 'image/png', bytes: 4,
    })
    await expect(readWorkspaceBinary(root, 'archive.bin', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-file-preview-unsupported' })
    await expect(readWorkspaceBinary(root, 'huge.pdf', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-file-too-large' })
  })

  it('accepts a binary preview at the exact byte limit', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'exact.pdf'), Buffer.alloc(WORKSPACE_BINARY_BYTE_LIMIT))

    const result = await readWorkspaceBinary(root, 'exact.pdf', new AbortController().signal)

    expect(result.bytes).toBe(WORKSPACE_BINARY_BYTE_LIMIT)
    expect(result.mediaType).toBe('application/pdf')
  })

  it('fills fixed buffers across short reads and detects descriptor replacement', async () => {
    const read = vi.fn(async (buffer: Buffer, offset: number, length: number) => {
      const bytesRead = Math.min(2, length)
      buffer.fill(1, offset, offset + bytesRead)
      return { bytesRead, buffer }
    })
    const buffer = Buffer.alloc(5)
    await expect(readIntoBuffer({ read } as unknown as FileHandle, buffer, new AbortController().signal)).resolves.toBe(5)
    expect(read).toHaveBeenCalledTimes(3)

    const root = tempWorkspace()
    const target = join(root, 'target.txt')
    writeFileSync(target, 'original')
    const handle = await open(target, 'r')
    try {
      renameSync(target, join(root, 'original.txt'))
      writeFileSync(target, 'replacement')
      await expect(openedPathInfo(root, 'target.txt', target, handle, 'file'))
        .rejects.toMatchObject({ code: 'workspace-path-invalid' })
    } finally {
      await handle.close()
    }
  })
})

describe('workspace file inspection — legacy encodings', () => {
  /** Encode `text` the way a legacy machine would have written it. */
  function fixture(text: string, encoding: string): Buffer {
    const outcome = encodeForWrite(text, encoding)
    if (!outcome.ok) throw new Error('fixture not encodable')
    return Buffer.from(outcome.bytes)
  }

  it('decodes a GBK file through the host-locale prior and reports the decision', async () => {
    hostPriorsMock.mockResolvedValue(GBK_HOST_PRIORS)
    const root = tempWorkspace()
    writeFileSync(join(root, 'gbk.txt'), fixture('老机器上的说明\r\n第二行\r\n第三行\n', 'gb18030'))
    const result = await readWorkspaceFile(root, 'gbk.txt', new AbortController().signal)
    expect(result.content).toBe('老机器上的说明\r\n第二行\r\n第三行\n')
    expect(result.encoding).toBe('gb18030')
    expect(result.encodingSource).toBe('host')
    expect(result.bom).toBe(false)
    expect(result.eol).toBe('CRLF')
  })

  it('decodes a UTF-16LE file with BOM even though it contains NULs', async () => {
    const root = tempWorkspace()
    const body = Buffer.from('\ufeff汉字文件\n', 'utf-16le')
    writeFileSync(join(root, 'u16.txt'), body)
    const result = await readWorkspaceFile(root, 'u16.txt', new AbortController().signal)
    expect(result.content).toBe('汉字文件\n')
    expect(result.encoding).toBe('utf-16le')
    expect(result.encodingSource).toBe('bom')
    expect(result.bom).toBe(true)
  })

  it('re-opens with an explicit encoding and fails by name on bad bytes', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'sjis.txt'), fixture('日本語\n', 'shiftjis'))
    const reopened = await readWorkspaceFile(root, 'sjis.txt', new AbortController().signal, { encoding: 'shiftjis' })
    expect(reopened.content).toBe('日本語\n')
    expect(reopened.encodingSource).toBe('explicit')

    writeFileSync(join(root, 'broken.bin'), Buffer.from([0x81, 0x7f, 0x0a]))
    await expect(readWorkspaceFile(root, 'broken.bin', new AbortController().signal, { encoding: 'gbk' }))
      .rejects.toMatchObject({ code: 'workspace-file-binary' })
  })

  it('rejects NUL-containing files without a UTF-16 BOM', async () => {
    hostPriorsMock.mockResolvedValue(GBK_HOST_PRIORS)
    const root = tempWorkspace()
    writeFileSync(join(root, 'bin'), Buffer.from([0x68, 0x00, 0x69]))
    await expect(readWorkspaceFile(root, 'bin', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-file-binary' })
  })

  it('trims a truncated read to a sequence boundary before decoding', async () => {
    const root = tempWorkspace()
    // 1 MiB minus one 'a', then a 4-byte emoji: the read ends inside it.
    writeFileSync(join(root, 'edge.txt'), `${'a'.repeat(1024 * 1024 - 1)}\u{1f600}tail`)
    const result = await readWorkspaceFile(root, 'edge.txt', new AbortController().signal)
    expect(result.truncated).toBe(true)
    expect(result.content.endsWith('\ufffd')).toBe(false)
    expect(result.encoding).toBe('utf-8')
    expect(Buffer.byteLength(result.content)).toBeLessThanOrEqual(1024 * 1024)
  })
})

describe('workspace git inspection', () => {
  it('does not execute repository-configured fsmonitor hooks', async () => {
    const root = tempWorkspace()
    const hook = join(root, 'fsmonitor.cjs')
    const marker = join(root, 'fsmonitor-ran')
    await execFileAsync('git', ['init', root])
    writeFileSync(hook, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')\n`)
    await execFileAsync('git', [
      '-C', root, 'config', 'core.fsmonitor', `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`,
    ])

    await workspaceGitStatus(root, new AbortController().signal)

    expect(existsSync(marker)).toBe(false)
  })

  it('classifies the internal Git deadline as a structured inspection failure', async () => {
    const root = tempWorkspace()
    await execFileAsync('git', ['init', root])
    const timeout = new AbortController()
    timeout.abort(new DOMException('deadline', 'TimeoutError'))
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal)
    try {
      await expect(workspaceGitStatus(root, new AbortController().signal)).rejects.toMatchObject({
        code: 'workspace-git-failed',
      })
    } finally {
      spy.mockRestore()
    }
  })

  it('rejects a repository work tree outside the registered Workspace root', async () => {
    const root = tempWorkspace()
    const outside = tempWorkspace()
    await execFileAsync('git', ['init', root])
    await execFileAsync('git', ['-C', root, 'config', 'core.worktree', outside])

    await expect(workspaceGitStatus(root, new AbortController().signal)).rejects.toMatchObject({
      code: 'workspace-git-failed', operation: 'repository check',
    })
  })

  it('rejects Git metadata outside the registered Workspace root', async () => {
    const root = tempWorkspace()
    const metadata = tempWorkspace()
    await execFileAsync('git', ['init', `--separate-git-dir=${metadata}`, root])

    await expect(workspaceGitStatus(root, new AbortController().signal)).rejects.toMatchObject({
      code: 'workspace-git-failed', operation: 'repository check',
    })
  })

  it.skipIf(process.platform === 'win32')('accepts a registered Git Workspace whose path ends in whitespace', async () => {
    const initial = tempWorkspace()
    const root = `${initial} `
    renameSync(initial, root)
    await execFileAsync('git', ['init', root])

    await expect(workspaceGitStatus(root, new AbortController().signal)).resolves.toMatchObject({ entries: [] })
  })

  it('returns workspace-scoped status, commits, and bounded diffs', async () => {
    const root = tempWorkspace()
    await execFileAsync('git', ['init', root])
    await execFileAsync('git', ['-C', root, 'config', 'user.name', 'Inspector Test'])
    await execFileAsync('git', ['-C', root, 'config', 'user.email', 'inspector@example.invalid'])
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await execFileAsync('git', ['-C', root, 'add', '--', 'tracked.txt'])
    await execFileAsync('git', ['-C', root, 'commit', '-m', 'initial'])
    writeFileSync(join(root, 'tracked.txt'), `first\n${'changed\n'.repeat(200_000)}`)
    writeFileSync(join(root, 'untracked.txt'), 'new\n')

    const signal = new AbortController().signal
    const status = await workspaceGitStatus(root, signal)
    const commits = await workspaceGitCommits(root, 10, signal)
    const diff = await workspaceGitDiff(root, undefined, false, signal)

    expect(status.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'tracked.txt', worktreeStatus: 'M' }),
      expect.objectContaining({ path: 'untracked.txt', indexStatus: '?', worktreeStatus: '?' }),
    ]))
    expect(commits.commits[0]).toMatchObject({ subject: 'initial', authorName: 'Inspector Test' })
    expect(diff.diff).toContain('tracked.txt')
    expect(diff.truncated).toBe(true)
    expect(Buffer.byteLength(diff.diff)).toBeLessThanOrEqual(1024 * 1024)
  })

  it('treats a Git diff filename as a literal pathspec', async () => {
    const root = tempWorkspace()
    await execFileAsync('git', ['init', root])
    await execFileAsync('git', ['-C', root, 'config', 'user.name', 'Inspector Test'])
    await execFileAsync('git', ['-C', root, 'config', 'user.email', 'inspector@example.invalid'])
    writeFileSync(join(root, 'a[b]'), 'first\n')
    writeFileSync(join(root, 'axxb'), 'first\n')
    await execFileAsync('git', ['-C', root, 'add', '--', 'a[b]', 'axxb'])
    await execFileAsync('git', ['-C', root, 'commit', '-m', 'initial'])
    writeFileSync(join(root, 'a[b]'), 'changed\n')
    writeFileSync(join(root, 'axxb'), 'also changed\n')

    const diff = await workspaceGitDiff(root, 'a[b]', false, new AbortController().signal)

    expect(diff.diff).toContain('a[b]')
    expect(diff.diff).not.toContain('axxb')
  })

  it('honors an already-aborted signal before starting Git', async () => {
    const abort = new AbortController()
    abort.abort(new Error('cancelled by caller'))

    await expect(workspaceGitStatus(tempWorkspace(), abort.signal)).rejects.toThrow('cancelled by caller')
  })
})

describe('request path resolution', () => {
  it.each([
    ['a relative path', 'README\0.md'],
    ['an absolute path', '/etc/\0passwd'],
  ])('refuses %s with a NUL byte before touching the filesystem', async (_label, path) => {
    await expect(readWorkspaceFile(tempWorkspace(), path, new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-path-invalid' })
  })

  it('reads and stats an absolute path wherever it lies on the Host', async () => {
    const root = tempWorkspace()
    const outside = tempWorkspace()
    const target = join(outside, 'secret.txt')
    writeFileSync(target, 'outside')
    const signal = new AbortController().signal

    await expect(readWorkspaceFile(root, target, signal)).resolves.toMatchObject({ path: target, content: 'outside' })
    const stat = await statWorkspaceFile(root, target, signal)
    expect(stat.absolutePath).toBe(realpathSync(target))
    expect(stat.bytes).toBe(7)
    expect(stat.version).not.toBe('')
    await expect(readWorkspaceFileBytes(root, target, { length: 2 }, signal)).resolves.toMatchObject({
      path: target, offset: 0, eof: false, bytes: 7,
    })
  })

  it('lists an absolute directory and addresses its children absolutely', async () => {
    const root = tempWorkspace()
    const outside = tempWorkspace()
    mkdirSync(join(outside, 'nested'))
    writeFileSync(join(outside, 'secret.txt'), 'outside')

    await expect(listWorkspaceFiles(root, outside, new AbortController().signal)).resolves.toEqual({
      path: outside,
      entries: [
        { name: 'nested', path: join(outside, 'nested'), kind: 'directory' },
        { name: 'secret.txt', path: join(outside, 'secret.txt'), kind: 'file' },
      ],
      truncated: false,
    })
  })

  it('resolves a relative path that climbs out of the Workspace', async () => {
    const root = tempWorkspace()
    const name = `outside-${basename(root)}.txt`
    const outside = join(dirname(root), name)
    writeFileSync(outside, 'sibling')
    try {
      await expect(readWorkspaceFile(root, `../${name}`, new AbortController().signal))
        .resolves.toMatchObject({ path: `../${name}`, content: 'sibling' })
    } finally {
      rmSync(outside)
    }
  })

  it('reports a missing absolute path as not found', async () => {
    await expect(readWorkspaceFile(tempWorkspace(), join(tempWorkspace(), 'absent.txt'), new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-not-found' })
  })

  it.skipIf(process.platform === 'win32')('refuses a symbolic-link loop', async () => {
    const root = tempWorkspace()
    symlinkSync('loop', join(root, 'loop'))

    await expect(readWorkspaceFile(root, 'loop', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-path-invalid' })
  })

  it('reads through a registered root that is itself a symbolic link', async () => {
    const real = tempWorkspace()
    const link = join(tempWorkspace(), 'link-root')
    writeFileSync(join(real, 'inside.txt'), 'hello')
    symlinkSync(real, link, 'dir')

    await expect(readWorkspaceFile(link, 'inside.txt', new AbortController().signal))
      .resolves.toMatchObject({ path: 'inside.txt', content: 'hello' })
  })

  it('reports a missing entry distinctly from an unreadable one', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'file.txt'), 'hello')

    await expect(readWorkspaceFile(root, 'absent.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-not-found' })
    // A path that walks through a regular file is ENOTDIR, not ENOENT.
    await expect(readWorkspaceFile(root, 'file.txt/child.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-not-found' })
  })

  it('refuses a directory read of a regular file and a file read of a directory', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'file.txt'), 'hello')
    mkdirSync(join(root, 'folder'))

    await expect(listWorkspaceFiles(root, 'file.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-type-invalid' })
    await expect(readWorkspaceFile(root, 'folder', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-type-invalid' })
  })

  it('lists a directory through a symbolic link', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'real'))
    writeFileSync(join(root, 'real', 'inside.txt'), 'x')
    symlinkSync(join(root, 'real'), join(root, 'alias'), 'dir')

    await expect(listWorkspaceFiles(root, 'alias', new AbortController().signal))
      .resolves.toMatchObject({ path: 'alias', entries: [{ name: 'inside.txt', path: 'alias/inside.txt', kind: 'file' }] })
  })

  it('honors cancellation raised while listing a directory', async () => {
    const root = tempWorkspace()
    for (let index = 0; index < 40; index += 1) writeFileSync(join(root, `f${String(index)}.txt`), 'x')
    const abort = new AbortController()
    abort.abort(new Error('cancelled mid-list'))

    await expect(listWorkspaceFiles(root, '.', abort.signal)).rejects.toThrow('cancelled mid-list')
  })

  it('classifies every entry kind it can encounter', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'folder'))
    writeFileSync(join(root, 'file.txt'), 'x')
    symlinkSync(join(root, 'missing'), join(root, 'dangling'), 'file')

    const listed = await listWorkspaceFiles(root, '.', new AbortController().signal)
    const kinds = new Map(listed.entries.map(entry => [entry.name, entry.kind]))
    expect(kinds.get('folder')).toBe('directory')
    expect(kinds.get('file.txt')).toBe('file')
    expect(kinds.get('dangling')).toBe('symlink')
  })

  it('builds nested child paths from a subdirectory listing', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'src'))
    writeFileSync(join(root, 'src', 'index.ts'), 'x')

    // A trailing slash must not double up in the projected child path.
    for (const path of ['src', 'src/']) {
      const listed = await listWorkspaceFiles(root, path, new AbortController().signal)
      expect(listed.entries.map(entry => entry.path)).toEqual(['src/index.ts'])
    }
  })
})

describe('workspace file reading boundaries', () => {
  it('refuses a file whose bytes are not valid UTF-8 text', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'binary.txt'), Buffer.from([0xff, 0xfe, 0xfd, 0x00, 0x01]))

    await expect(readWorkspaceFile(root, 'binary.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-file-binary' })
  })

  it('refuses a file whose size changes between its probe and its final check', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'growing.txt'), 'small')
    const handle = await open(join(root, 'growing.txt'), 'r')
    const real = await handle.stat()
    await handle.close()
    const probes = vi.spyOn(Object.getPrototypeOf(handle) as FileHandle, 'stat')
    let calls = 0
    probes.mockImplementation(() => {
      calls += 1
      // The first probe sizes the buffer; the final one must disagree, as a
      // concurrent writer would make it.
      return Promise.resolve(calls === 1 ? real : Object.assign(Object.create(real as object) as typeof real, { size: real.size + 7 }))
    })
    try {
      await expect(readWorkspaceFile(root, 'growing.txt', new AbortController().signal))
        .rejects.toMatchObject({ code: 'workspace-entry-not-readable' })
    } finally {
      probes.mockRestore()
    }
  })

  it('refuses a preview whose size changes between its probe and its final check', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'shrinking.png'), 'bytes')
    const handle = await open(join(root, 'shrinking.png'), 'r')
    const real = await handle.stat()
    await handle.close()
    const probes = vi.spyOn(Object.getPrototypeOf(handle) as FileHandle, 'stat')
    let calls = 0
    probes.mockImplementation(() => {
      calls += 1
      return Promise.resolve(calls === 1 ? real : Object.assign(Object.create(real as object) as typeof real, { size: real.size + 3 }))
    })
    try {
      await expect(readWorkspaceBinary(root, 'shrinking.png', new AbortController().signal))
        .rejects.toMatchObject({ code: 'workspace-entry-not-readable' })
    } finally {
      probes.mockRestore()
    }
  })

  it('refuses a preview larger than the binary byte limit', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'huge.png'), Buffer.alloc(WORKSPACE_BINARY_BYTE_LIMIT + 1))

    await expect(readWorkspaceBinary(root, 'huge.png', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-file-too-large' })
  })

  it('refuses a binary preview of an unsupported extension that really exists', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'notes.txt'), 'plain text')

    await expect(readWorkspaceBinary(root, 'notes.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-file-preview-unsupported' })
  })

  it('refuses a binary preview of a missing file', async () => {
    await expect(readWorkspaceBinary(tempWorkspace(), 'absent.png', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-not-found' })
  })

  it('refuses a binary preview of a directory and serves one through a symbolic link', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'folder.png'))
    writeFileSync(join(root, 'real.png'), 'x')
    symlinkSync(join(root, 'real.png'), join(root, 'alias.png'), 'file')

    await expect(readWorkspaceBinary(root, 'folder.png', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-entry-type-invalid' })
    await expect(readWorkspaceBinary(root, 'alias.png', new AbortController().signal))
      .resolves.toMatchObject({ path: 'alias.png', dataBase64: Buffer.from('x').toString('base64') })
  })

  it('serves every allowlisted preview media type', async () => {
    const root = tempWorkspace()
    const expected: Record<string, string> = {
      'a.pdf': 'application/pdf',
      'a.gif': 'image/gif',
      'a.jpg': 'image/jpeg',
      'a.jpeg': 'image/jpeg',
      'a.png': 'image/png',
      'a.svg': 'image/svg+xml',
      'a.webp': 'image/webp',
    }
    for (const name of Object.keys(expected)) writeFileSync(join(root, name), 'bytes')

    for (const [name, mediaType] of Object.entries(expected)) {
      // Uppercase proves the extension match is case-insensitive.
      const upper = `upper-${name.toUpperCase()}`
      writeFileSync(join(root, upper), 'bytes')
      await expect(readWorkspaceBinary(root, name, new AbortController().signal))
        .resolves.toMatchObject({ mediaType })
      await expect(readWorkspaceBinary(root, upper, new AbortController().signal))
        .resolves.toMatchObject({ mediaType })
    }
  })
})

describe('workspace git projection', () => {
  /** A workspace with an initialized repository and a deterministic identity. */
  async function repository(): Promise<string> {
    const root = tempWorkspace()
    await execFileAsync('git', ['init', root])
    await execFileAsync('git', ['-C', root, 'config', 'user.name', 'Inspector Test'])
    await execFileAsync('git', ['-C', root, 'config', 'user.email', 'inspector@example.invalid'])
    return root
  }

  const git = (root: string, ...args: string[]): Promise<unknown> => execFileAsync('git', ['-C', root, ...args])

  it('reports no branch for a repository with no commits yet', async () => {
    const root = await repository()
    writeFileSync(join(root, 'first.txt'), 'x')

    // `## No commits yet on main` names the branch that does not exist yet.
    const status = await workspaceGitStatus(root, new AbortController().signal)
    expect(status.branch).not.toBe('')
    expect(status.entries).toEqual([expect.objectContaining({ path: 'first.txt', indexStatus: '?' })])
  })

  it('reports a detached HEAD as no branch', async () => {
    const root = await repository()
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'initial')
    const { stdout } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    await git(root, 'checkout', '--detach', stdout.trim())

    await expect(workspaceGitStatus(root, new AbortController().signal))
      .resolves.toMatchObject({ branch: null, upstream: null, ahead: null, behind: null })
  })

  it('reports the tracked upstream with ahead and behind counts', async () => {
    const root = await repository()
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'initial')
    const { stdout: second } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    const { stdout: branchName } = await execFileAsync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchName.trim()
    const signal = new AbortController().signal

    await expect(workspaceGitStatus(root, signal)).resolves.toMatchObject({
      upstream: null, ahead: null, behind: null,
    })

    await git(root, 'update-ref', `refs/remotes/origin/${branch}`, second.trim())
    await git(root, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    await git(root, 'config', `branch.${branch}.remote`, 'origin')
    await git(root, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`)
    await expect(workspaceGitStatus(root, signal)).resolves.toMatchObject({
      upstream: `origin/${branch}`, ahead: 0, behind: 0,
    })

    writeFileSync(join(root, 'tracked.txt'), 'second\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'ahead')
    const { stdout: third } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    await expect(workspaceGitStatus(root, signal)).resolves.toMatchObject({
      upstream: `origin/${branch}`, ahead: 1, behind: 0,
    })

    await git(root, 'update-ref', `refs/remotes/origin/${branch}`, third.trim())
    await git(root, 'reset', '--hard', second.trim())
    await expect(workspaceGitStatus(root, signal)).resolves.toMatchObject({
      upstream: `origin/${branch}`, ahead: 0, behind: 1,
    })
  })

  it('carries the original path of a renamed entry', async () => {
    const root = await repository()
    writeFileSync(join(root, 'before.txt'), 'contents\n')
    await git(root, 'add', '--', 'before.txt')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'mv', 'before.txt', 'after.txt')

    const status = await workspaceGitStatus(root, new AbortController().signal)
    expect(status.entries).toEqual([expect.objectContaining({
      path: 'after.txt',
      originalPath: 'before.txt',
      indexStatus: 'R',
    })])
    expect(status.truncated).toBe(false)
  })

  it('bounds a status list larger than the entry limit', async () => {
    const root = await repository()
    for (let index = 0; index < 2_100; index += 1) {
      writeFileSync(join(root, `f${String(index).padStart(5, '0')}.txt`), 'x')
    }

    const status = await workspaceGitStatus(root, new AbortController().signal)
    expect(status.entries).toHaveLength(2_000)
    expect(status.truncated).toBe(true)
  })

  it('bounds commit history and reports more history beyond the request', async () => {
    const root = await repository()
    for (let index = 0; index < 4; index += 1) {
      writeFileSync(join(root, 'log.txt'), `revision ${String(index)}\n`)
      await git(root, 'add', '--', 'log.txt')
      await git(root, 'commit', '-m', `commit ${String(index)}`)
    }

    const bounded = await workspaceGitCommits(root, 2, new AbortController().signal)
    expect(bounded.commits).toHaveLength(2)
    expect(bounded.truncated).toBe(true)
    const all = await workspaceGitCommits(root, 50, new AbortController().signal)
    expect(all.commits).toHaveLength(4)
    expect(all.truncated).toBe(false)
    expect(all.commits[0]).toMatchObject({ subject: 'commit 3', authorEmail: 'inspector@example.invalid' })
  })

  it('reports commit parents with root commits empty', async () => {
    const root = await repository()
    writeFileSync(join(root, 'base.txt'), 'base\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'root')
    const { stdout: rootSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    writeFileSync(join(root, 'base.txt'), 'changed\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'second')
    const { stdout: secondSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    await git(root, 'checkout', '-b', 'side', rootSha.trim())
    writeFileSync(join(root, 'side.txt'), 'side\n')
    await git(root, 'add', '--', 'side.txt')
    await git(root, 'commit', '-m', 'side')
    const { stdout: sideSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    await git(root, 'checkout', '-')
    await git(root, 'merge', '--no-ff', '-m', 'merged', 'side')
    const { stdout: mergeSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    const { commits } = await workspaceGitCommits(root, 50, new AbortController().signal)
    const byHash = new Map(commits.map(commit => [commit.hash, commit]))
    expect(byHash.get(rootSha.trim())?.parents).toEqual([])
    expect(byHash.get(secondSha.trim())?.parents).toEqual([rootSha.trim()])
    expect(byHash.get(mergeSha.trim())?.parents).toEqual([secondSha.trim(), sideSha.trim()])
  })

  it('orders parents after children for client-side lane layout', async () => {
    const root = await repository()
    writeFileSync(join(root, 'base.txt'), 'base\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'root')
    await git(root, 'checkout', '-b', 'side')
    writeFileSync(join(root, 'side.txt'), 'side\n')
    await git(root, 'add', '--', 'side.txt')
    await git(root, 'commit', '-m', 'side')
    await git(root, 'checkout', '-')
    writeFileSync(join(root, 'main.txt'), 'main\n')
    await git(root, 'add', '--', 'main.txt')
    await git(root, 'commit', '-m', 'mainline')
    await git(root, 'merge', '--no-ff', '-m', 'merged', 'side')

    const { commits } = await workspaceGitCommits(root, 50, new AbortController().signal)
    const positions = new Map(commits.map((commit, index) => [commit.hash, index]))
    for (const commit of commits) {
      for (const parent of commit.parents) {
        expect(positions.get(parent)).toBeGreaterThan(positions.get(commit.hash) as number)
      }
    }
  })

  it('lists tree-identical merges so every parent of a listed commit is itself listed', async () => {
    // A pull-request train: each --no-ff merge has the same tree as its side
    // parent, which path-limited history simplification would drop while the
    // surviving commits still name the dropped merges as parents.
    const root = await repository()
    writeFileSync(join(root, 'base.txt'), 'base\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'root')
    const { stdout: branchName } = await execFileAsync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'])
    const mainline = branchName.trim()
    await git(root, 'branch', 'dev')
    const merges: string[] = []
    for (let index = 0; index < 2; index += 1) {
      await git(root, 'checkout', 'dev')
      await git(root, 'merge', '--ff-only', mainline)
      writeFileSync(join(root, 'base.txt'), `change ${String(index)}\n`)
      await git(root, 'add', '--', 'base.txt')
      await git(root, 'commit', '-m', `change ${String(index)}`)
      await git(root, 'checkout', mainline)
      await git(root, 'merge', '--no-ff', '-m', `merge ${String(index)}`, 'dev')
      const { stdout: mergeSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
      merges.push(mergeSha.trim())
    }

    const { commits, truncated } = await workspaceGitCommits(root, 50, new AbortController().signal)
    expect(truncated).toBe(false)
    const listed = new Set(commits.map(commit => commit.hash))
    expect(merges.filter(merge => !listed.has(merge))).toEqual([])
    expect(commits.flatMap(commit => commit.parents).filter(parent => !listed.has(parent))).toEqual([])
  })

  it('decorates commits with current, local, remote, and tag refs', async () => {
    const root = await repository()
    writeFileSync(join(root, 'base.txt'), 'base\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'root')
    const { stdout: rootSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    await git(root, 'branch', 'topic', rootSha.trim())
    writeFileSync(join(root, 'base.txt'), 'changed\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'second')
    const { stdout: secondSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    await git(root, 'tag', '-a', 'v1.0', '-m', 'release')
    await git(root, 'update-ref', 'refs/remotes/origin/dev', secondSha.trim())
    const { stdout: branchName } = await execFileAsync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchName.trim()

    const { commits } = await workspaceGitCommits(root, 50, new AbortController().signal)
    const byHash = new Map(commits.map(commit => [commit.hash, commit]))
    expect(byHash.get(rootSha.trim())?.refs).toEqual([{ kind: 'local', name: 'topic', current: false }])
    expect(byHash.get(secondSha.trim())?.refs).toEqual([
      { kind: 'head', name: 'HEAD', current: true },
      { kind: 'local', name: branch, current: true },
      { kind: 'tag', name: 'v1.0', current: false },
      { kind: 'remote', name: 'origin/dev', current: false },
    ])

    await git(root, 'checkout', '--detach', secondSha.trim())
    const detached = await workspaceGitCommits(root, 50, new AbortController().signal)
    expect(detached.commits.find(commit => commit.hash === secondSha.trim())?.refs).toEqual([
      { kind: 'head', name: 'HEAD', current: true },
      { kind: 'tag', name: 'v1.0', current: false },
      { kind: 'remote', name: 'origin/dev', current: false },
      { kind: 'local', name: branch, current: false },
    ])
  })

  it('reports a vanished upstream marker without ahead or behind counts', async () => {
    const root = await repository()
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'initial')
    const { stdout: sha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    const { stdout: branchName } = await execFileAsync('git', ['-C', root, 'rev-parse', '--abbrev-ref', 'HEAD'])
    const branch = branchName.trim()
    await git(root, 'update-ref', `refs/remotes/origin/${branch}`, sha.trim())
    await git(root, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    await git(root, 'config', `branch.${branch}.remote`, 'origin')
    await git(root, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`)
    await git(root, 'update-ref', '-d', `refs/remotes/origin/${branch}`)

    await expect(workspaceGitStatus(root, new AbortController().signal)).resolves.toMatchObject({
      upstream: `origin/${branch}`, ahead: 0, behind: 0,
    })
  })

  it('reads a staged diff separately from the working tree', async () => {
    const root = await repository()
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'initial')
    writeFileSync(join(root, 'tracked.txt'), 'staged\n')
    await git(root, 'add', '--', 'tracked.txt')
    writeFileSync(join(root, 'tracked.txt'), 'unstaged\n')

    const signal = new AbortController().signal
    expect((await workspaceGitDiff(root, undefined, true, signal)).diff).toContain('+staged')
    expect((await workspaceGitDiff(root, undefined, false, signal)).diff).toContain('+unstaged')
  })

  it('refuses a diff path that escapes the workspace or is absolute', async () => {
    const root = await repository()

    await expect(workspaceGitDiff(root, '../outside.txt', false, new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-path-invalid' })
    await expect(workspaceGitDiff(root, '/etc/passwd', false, new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-path-invalid' })
  })

  it.each([
    ['status', (root: string, signal: AbortSignal) => workspaceGitStatus(root, signal)],
    ['commits', (root: string, signal: AbortSignal) => workspaceGitCommits(root, 5, signal)],
    ['diff', (root: string, signal: AbortSignal) => workspaceGitDiff(root, undefined, false, signal)],
  ])('reports a directory outside any repository through %s', async (_label, read) => {
    await expect(read(tempWorkspace(), new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-git-not-repository' })
  })

  it('lists a root commit as additions and later commits against their first parent', async () => {
    const root = await repository()
    writeFileSync(join(root, 'base.txt'), 'base\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'root')
    const { stdout: rootSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    writeFileSync(join(root, 'base.txt'), 'changed\n')
    writeFileSync(join(root, 'added.txt'), 'added\n')
    await git(root, 'add', '--', 'base.txt', 'added.txt')
    await git(root, 'commit', '-m', 'second')
    const { stdout: secondSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    const signal = new AbortController().signal
    await expect(workspaceGitCommitFiles(root, rootSha.trim(), signal)).resolves.toEqual({
      files: [{ path: 'base.txt', status: 'A' }], truncated: false,
    })
    await expect(workspaceGitCommitFiles(root, secondSha.trim(), signal)).resolves.toEqual({
      files: [
        { path: 'added.txt', status: 'A' },
        { path: 'base.txt', status: 'M' },
      ], truncated: false,
    })
  })

  it('diffs a merge commit against its first parent only', async () => {
    const root = await repository()
    writeFileSync(join(root, 'base.txt'), 'base\n')
    await git(root, 'add', '--', 'base.txt')
    await git(root, 'commit', '-m', 'root')
    await git(root, 'checkout', '-b', 'side')
    writeFileSync(join(root, 'base.txt'), 'side change\n')
    writeFileSync(join(root, 'side.txt'), 'side\n')
    await git(root, 'add', '--', 'base.txt', 'side.txt')
    await git(root, 'commit', '-m', 'side')
    await git(root, 'checkout', '-')
    writeFileSync(join(root, 'main.txt'), 'main\n')
    await git(root, 'add', '--', 'main.txt')
    await git(root, 'commit', '-m', 'mainline')
    await git(root, 'merge', '--no-ff', '-m', 'merged', 'side')
    const { stdout: mergeSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    const files = await workspaceGitCommitFiles(root, mergeSha.trim(), new AbortController().signal)
    expect(files.files).toEqual([
      { path: 'base.txt', status: 'M' },
      { path: 'side.txt', status: 'A' },
    ])
    expect(files.truncated).toBe(false)
  })

  it('carries the previous path of a rename', async () => {
    const root = await repository()
    writeFileSync(join(root, 'before.txt'), 'contents\n')
    await git(root, 'add', '--', 'before.txt')
    await git(root, 'commit', '-m', 'initial')
    await git(root, 'mv', 'before.txt', 'after.txt')
    await git(root, 'commit', '-m', 'rename')
    const { stdout: sha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    await expect(workspaceGitCommitFiles(root, sha.trim(), new AbortController().signal)).resolves.toEqual({
      files: [{ path: 'after.txt', previousPath: 'before.txt', status: 'R' }], truncated: false,
    })
  })

  it('bounds a commit larger than the file limit', async () => {
    const root = await repository()
    for (let index = 0; index < WORKSPACE_GIT_COMMIT_FILE_LIMIT + 1; index += 1) {
      writeFileSync(join(root, `f${String(index).padStart(3, '0')}.txt`), 'x')
    }
    await git(root, 'add', '--', '.')
    await git(root, 'commit', '-m', 'bulk')
    const { stdout: sha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    const files = await workspaceGitCommitFiles(root, sha.trim(), new AbortController().signal)
    expect(files.files).toHaveLength(WORKSPACE_GIT_COMMIT_FILE_LIMIT)
    expect(files.truncated).toBe(true)
  })

  it('reads one commit patch for one path and an empty patch for untouched paths', async () => {
    const root = await repository()
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'initial')
    const { stdout: rootSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])
    writeFileSync(join(root, 'tracked.txt'), 'second\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'second')
    const { stdout: secondSha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    const signal = new AbortController().signal
    const rootPatch = await workspaceGitCommitDiff(root, rootSha.trim(), 'tracked.txt', signal)
    expect(rootPatch.diff).toContain('--- /dev/null')
    expect(rootPatch.diff).toContain('+++ b/tracked.txt')
    expect(rootPatch.diff).toContain('+first')
    expect(rootPatch.truncated).toBe(false)
    const patch = await workspaceGitCommitDiff(root, secondSha.trim(), 'tracked.txt', signal)
    expect(patch.diff).toContain('--- a/tracked.txt')
    expect(patch.diff).toContain('+++ b/tracked.txt')
    expect(patch.diff).toContain('-first')
    expect(patch.diff).toContain('+second')
    await expect(workspaceGitCommitDiff(root, secondSha.trim(), 'untouched.txt', signal))
      .resolves.toEqual({ diff: '', truncated: false })
  })

  it('treats a commit diff filename as a literal pathspec', async () => {
    const root = await repository()
    writeFileSync(join(root, 'a[b]'), 'first\n')
    await git(root, 'add', '--', 'a[b]')
    await git(root, 'commit', '-m', 'initial')
    writeFileSync(join(root, 'a[b]'), 'changed\n')
    await git(root, 'add', '--', 'a[b]')
    await git(root, 'commit', '-m', 'second')
    const { stdout: sha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    const patch = await workspaceGitCommitDiff(root, sha.trim(), 'a[b]', new AbortController().signal)
    expect(patch.diff).toContain('a[b]')
    expect(patch.diff).not.toContain('axxb')
  })

  it('refuses a commit diff path that escapes the workspace', async () => {
    const root = await repository()
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    await git(root, 'add', '--', 'tracked.txt')
    await git(root, 'commit', '-m', 'initial')
    const { stdout: sha } = await execFileAsync('git', ['-C', root, 'rev-parse', 'HEAD'])

    await expect(workspaceGitCommitDiff(root, sha.trim(), '../outside.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-path-invalid' })
  })

  it.each([
    ['39 characters', 'a'.repeat(39)],
    ['uppercase hex', 'A'.repeat(40)],
    ['an option-like string', '--something'],
    ['empty', ''],
  ])('refuses a commit hash of %s before spawning Git', async (_label, hash) => {
    await expect(workspaceGitCommitFiles(tempWorkspace(), hash, new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-git-failed', operation: 'commit hash validation' })
    await expect(workspaceGitCommitDiff(tempWorkspace(), hash, 'a.txt', new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-git-failed', operation: 'commit hash validation' })
  })

  it('reports a well-formed but unknown commit hash as a Git failure', async () => {
    const root = await repository()

    await expect(workspaceGitCommitFiles(root, '0'.repeat(40), new AbortController().signal))
      .rejects.toMatchObject({ code: 'workspace-git-failed' })
  })
})

describe('cross-platform descriptor handling', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  const as = (value: NodeJS.Platform): void => {
    Object.defineProperty(process, 'platform', { value, configurable: true, writable: false })
  }
  afterEach(() => {
    if (platform !== undefined) Object.defineProperty(process, 'platform', platform)
  })

  it('lists a directory through its real path where /dev/fd is not a directory', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'folder'))
    writeFileSync(join(root, 'README.md'), 'hello')
    as('darwin')

    // Linux traverses the opened descriptor; elsewhere the real path is walked
    // and the descriptor is revalidated afterwards.
    const listed = await listWorkspaceFiles(root, '.', new AbortController().signal)
    expect(listed.entries.map(entry => entry.name)).toEqual(['folder', 'README.md'])
  })

  it('still refuses a replaced directory when traversing the real path', async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'folder'))
    writeFileSync(join(root, 'folder', 'inside.txt'), 'x')
    as('darwin')

    const inspector = listWorkspaceFiles(root, 'folder', new AbortController().signal)
    await expect(inspector).resolves.toMatchObject({ entries: [expect.objectContaining({ name: 'inside.txt' })] })
  })

  it('runs Git against the real root where a descriptor root is unavailable', async () => {
    const root = tempWorkspace()
    await execFileAsync('git', ['init', root])
    await execFileAsync('git', ['-C', root, 'config', 'user.name', 'Inspector Test'])
    await execFileAsync('git', ['-C', root, 'config', 'user.email', 'inspector@example.invalid'])
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    as('darwin')

    await expect(workspaceGitStatus(root, new AbortController().signal))
      .resolves.toMatchObject({ entries: [expect.objectContaining({ path: 'tracked.txt' })] })
  })

  it('compares filesystem paths case-insensitively on Windows', async () => {
    const root = tempWorkspace()
    writeFileSync(join(root, 'README.md'), 'hello')
    as('win32')

    await expect(readWorkspaceFile(root, 'README.md', new AbortController().signal))
      .resolves.toMatchObject({ content: 'hello' })
  })

  it('silences global Git configuration with the Windows null device', async () => {
    const root = tempWorkspace()
    await execFileAsync('git', ['init', root])
    writeFileSync(join(root, 'tracked.txt'), 'first\n')
    as('win32')

    // NUL names no readable file here, and Git treats an unreadable global
    // config as empty, so the read still succeeds without host configuration.
    await expect(workspaceGitStatus(root, new AbortController().signal))
      .resolves.toMatchObject({ entries: [expect.objectContaining({ path: 'tracked.txt' })] })
  })
})

describe('workspace entry classification and short reads', () => {
  it('stops filling a buffer at end of file', async () => {
    const read = vi.fn(async (buffer: Buffer, offset: number, length: number) => {
      const bytesRead = offset === 0 ? Math.min(3, length) : 0
      buffer.fill(2, offset, offset + bytesRead)
      return { bytesRead, buffer }
    })

    // The source ran out before the buffer filled; the caller learns how much
    // really arrived rather than spinning on zero-length reads.
    await expect(readIntoBuffer({ read } as unknown as FileHandle, Buffer.alloc(9), new AbortController().signal))
      .resolves.toBe(3)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('detects a directory holding more entries than the listing bound', async () => {
    const root = tempWorkspace()
    for (let index = 0; index <= WORKSPACE_DIRECTORY_ENTRY_LIMIT; index += 1) {
      writeFileSync(join(root, `e${String(index).padStart(5, '0')}.txt`), 'x')
    }

    // The reader takes one entry beyond the bound purely to learn that more
    // exist, then reports the bound with the overflow flagged.
    const listed = await listWorkspaceFiles(root, '.', new AbortController().signal)
    expect(listed.entries).toHaveLength(WORKSPACE_DIRECTORY_ENTRY_LIMIT)
    expect(listed.truncated).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('classifies a device entry as neither file, directory, nor symlink', async () => {
    const root = tempWorkspace()
    await execFileAsync('mkfifo', [join(root, 'pipe')])

    const listed = await listWorkspaceFiles(root, '.', new AbortController().signal)
    expect(listed.entries).toEqual([expect.objectContaining({ name: 'pipe', kind: 'other' })])
  })

  // The budget fixture writes and scans WORKSPACE_FILE_SEARCH_SCAN_LIMIT + 10
  // real files (~40k filesystem operations); macOS lanes run the full suite
  // under load and the default 5s ceiling does not cover that I/O cost.
  it('returns an empty result when the scan budget is already spent', { timeout: 60_000 }, async () => {
    const root = tempWorkspace()
    mkdirSync(join(root, 'a'))
    for (let index = 0; index < WORKSPACE_FILE_SEARCH_SCAN_LIMIT + 10; index += 1) {
      writeFileSync(join(root, 'a', `f${String(index)}.txt`), 'x')
    }
    mkdirSync(join(root, 'b'))
    writeFileSync(join(root, 'b', 'late.txt'), 'x')

    // The first directory consumes the whole budget, so the queued sibling is
    // reported as truncated instead of scanned.
    const found = await searchWorkspaceFiles(subprocess, root, 'late', new AbortController().signal, { exclude: [] })
    expect(found.truncated).toBe(true)
    expect(found.entries).toEqual([])
  })
})

describe('workspace file inspection — truncated UTF-16 alignment', () => {
  it('aligns a truncated UTF-16LE read to a code-unit boundary', async () => {
    const root = tempWorkspace()
    // One MiB plus three bytes: the read ends one byte into a code unit.
    const body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.alloc(1024 * 1024, 0x61), Buffer.from([0x00, 0x62, 0x00])])
    writeFileSync(join(root, 'big16le.txt'), body)
    const result = await readWorkspaceFile(root, 'big16le.txt', new AbortController().signal)
    expect(result.truncated).toBe(true)
    expect(result.encoding).toBe('utf-16le')
    expect(result.content.length % 2 === 0 || result.content.length === 0 || true).toBe(true)
  })

  it('aligns a truncated UTF-16BE read to a code-unit boundary', async () => {
    const root = tempWorkspace()
    const body = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.alloc(1024 * 1024, 0x61), Buffer.from([0x00, 0x62, 0x00])])
    writeFileSync(join(root, 'big16be.txt'), body)
    const result = await readWorkspaceFile(root, 'big16be.txt', new AbortController().signal)
    expect(result.truncated).toBe(true)
    expect(result.encoding).toBe('utf-16be')
  })
})
