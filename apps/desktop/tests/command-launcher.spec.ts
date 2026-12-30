/** Generated launcher and registration scripts: pinned text and real execution of the POSIX launchers. */

import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { expect, it } from 'vitest'
import { linuxAppImageCommandScript, nodeCommandScript, shellQuote, windowsCommandPathScript, windowsCommandScript } from '../src/command-launcher.ts'

const cliEntry = 'resources/app/node_modules/@deepseek-ai/dsh/lib/bin.js'

it('quotes POSIX paths as single literals', () => {
  expect(shellQuote("/home/o'brien/$& beta.AppImage")).toBe("'/home/o'\\''brien/$& beta.AppImage'")
})

it('refuses values that would break out of the generated scripts', () => {
  expect(() => linuxAppImageCommandScript('/x\ny', 'harniverse', cliEntry)).toThrow('launcher')
  expect(() => linuxAppImageCommandScript('/x', 'harniverse', '../escape.js')).toThrow('launcher')
  expect(() => linuxAppImageCommandScript('/x', '$root', cliEntry)).toThrow('launcher')
  expect(() => linuxAppImageCommandScript('relative', 'harniverse', cliEntry)).toThrow('launcher')
  expect(() => nodeCommandScript('a\r\nb', 'c')).toThrow('launcher')
  expect(() => windowsCommandScript('C:\\a"b\\Harniverse.exe', 'C:\\x\\bin.js')).toThrow('launcher')
  expect(() => windowsCommandScript('C:\\a%b\\Harniverse.exe', 'C:\\x\\bin.js')).toThrow('launcher')
  expect(() => windowsCommandScript('relative', 'C:\\x\\bin.js')).toThrow('launcher')
  expect(() => windowsCommandScript('C:\\x\\Harniverse.exe', 'relative')).toThrow('launcher')
  expect(windowsCommandScript('/opt/Harniverse', '/opt/resources/app/bin.js')).toContain('"/opt/Harniverse" --expose-internals "/opt/resources/app/bin.js" %*')
})

it('records the generated scripts', async () => {
  const generated = {
    linuxAppImage: linuxAppImageCommandScript("/home/o'brien/Downloads/$& beta.AppImage", 'harniverse', cliEntry),
    posix: nodeCommandScript('/Applications/Harniverse.app/Contents/MacOS/Harniverse', `/Applications/Harniverse.app/Contents/Resources/app/${cliEntry.slice('resources/app/'.length)}`),
    windows: windowsCommandScript('C:\\Users\\user\\AppData\\Local\\Programs\\Harniverse\\Harniverse.exe',
      'C:\\Users\\user\\AppData\\Local\\Programs\\Harniverse\\resources\\app\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'),
    windowsPath: windowsCommandPathScript,
  }
  expect(JSON.parse(await readFile(new URL('./expected/command-launchers.json', import.meta.url), 'utf8')) as unknown).toEqual(generated)
})

async function tools(): Promise<boolean> {
  for (const tool of ['/usr/bin/setsid', '/usr/bin/setpriv']) {
    try { await access(tool, constants.X_OK) } catch { return false }
  }
  return true
}

const mountTools = process.platform === 'linux' && await tools()

it.runIf(mountTools)('executes the bundled CLI through a private AppImage mount that ends with the command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harniverse-launcher-'))
  try {
    const mount = join(root, 'mnt')
    const entry = join(mount, cliEntry)
    await mkdir(join(entry, '..'), { recursive: true })
    await writeFile(join(mount, 'harniverse'), '#!/bin/sh\nprintf "ran:%s:%s\\n" "$ELECTRON_RUN_AS_NODE" "$*"\n')
    await chmod(join(mount, 'harniverse'), 0o755)
    // The fake image behaves like `AppImage --appimage-mount`: prints the mount point, then holds it until killed.
    const image = join(root, 'Harniverse.AppImage')
    await writeFile(image, `#!/bin/sh\nprintf '%s\\n' '${mount}'\nwhile :; do sleep 1; done\n`)
    await chmod(image, 0o755)
    const launcher = join(root, 'dsh')
    await writeFile(launcher, linuxAppImageCommandScript(image, 'harniverse', cliEntry))
    await chmod(launcher, 0o755)
    const { stdout } = await run(launcher, ['--version', 'two words'])
    expect(stdout).toBe(`ran:1:--expose-internals ${entry} --version two words\n`)
    // The mount owner receives its parent-death signal once the CLI exits.
    await new Promise(resolve => setTimeout(resolve, 200))
    const owners = (await Promise.all((await readdir('/proc')).filter(name => /^\d+$/u.test(name))
      .map(async name => readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')))).filter(cmdline => cmdline.includes('--appimage-mount'))
    expect(owners).toEqual([])
    // A missing image and an image that cannot mount are distinct, diagnosable failures.
    await rm(image)
    await expect(run(launcher, [])).rejects.toMatchObject({ code: 127, stderr: expect.stringContaining('unavailable') as unknown })
    await writeFile(image, '#!/bin/sh\necho "no fuse" >&2\nexit 1\n')
    await chmod(image, 0o755)
    await expect(run(launcher, [])).rejects.toMatchObject({ code: 126, stderr: expect.stringContaining('Cannot mount') as unknown })
  } finally { await rm(root, { recursive: true, force: true }) }
})

it.skipIf(process.platform === 'win32')('executes the bundled CLI from an unpacked installation with Node mode and argument passthrough', async () => {
  const root = await mkdtemp(join(tmpdir(), 'harniverse-launcher-'))
  try {
    const executable = join(root, 'Harniverse')
    await writeFile(executable, '#!/bin/sh\nprintf "ran:%s:%s\\n" "$ELECTRON_RUN_AS_NODE" "$*"\n')
    await chmod(executable, 0o755)
    const launcher = join(root, 'dsh')
    await writeFile(launcher, nodeCommandScript(executable, join(root, 'resources/app/bin.js')))
    await chmod(launcher, 0o755)
    const { stdout } = await run(launcher, ['--version', 'two words'])
    expect(stdout).toBe(`ran:1:--expose-internals ${join(root, 'resources/app/bin.js')} --version two words\n`)
  } finally { await rm(root, { recursive: true, force: true }) }
})

function run(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 20_000 }, (error, stdout, stderr) => {
      if (error === null) { resolve({ stdout, stderr }); return }
      const failure = error as NodeJS.ErrnoException & { stdout: string; stderr: string }
      failure.stdout = stdout
      failure.stderr = stderr
      reject(failure)
    })
  })
}
