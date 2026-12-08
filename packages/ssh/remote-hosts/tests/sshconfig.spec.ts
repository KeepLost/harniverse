import { exec } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listSshConfigHosts, parseSshConfig } from '../src/sshconfig.ts'
import { bridgeCommand } from '../src/platform.ts'
import { echoServer } from '../../remote-hosts-ssh/tests/forwarding-fixture.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => { vi.unstubAllEnvs(); while (cleanups.length) await cleanups.pop()!() })

it('reads concrete aliases outside Match blocks and follows plain and globbed includes', async () => {
  expect(parseSshConfig(`
# comment
Include config.d/*.conf ~/.ssh/extra.conf
Host *.example.test !skipped concrete-one
  HostName 10.0.0.1
  Include nested.conf
Match host "matched" all
  HostName ignored.test
Host concrete-two
  HostName = spaced.test
  ProxyJump none
Host -leading-dash
  HostName dash.test
`)).toEqual({ aliases: ['concrete-one', 'concrete-two'], includes: ['config.d/*.conf', '~/.ssh/extra.conf'] })

  // The system client resolves every alias without any network traffic.
  const home = await mkdtemp(join(tmpdir(), 'ssh-config-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const ssh = join(home, '.ssh')
  await mkdir(join(ssh, 'config.d'), { recursive: true })
  await mkdir(join(home, 'elsewhere'), { recursive: true })
  const config = join(ssh, 'config')
  await writeFile(config, [
    `Include ${join(ssh, 'config.d/extra.conf')}`,
    `Include ${join(home, 'elsewhere/extra.conf')}`,
    '',
    'Host fixture-a',
    '  HostName 127.0.0.1',
    '  Port 2222',
    '  User runner',
    '  IdentityFile ~/.ssh/id_a',
    '  IdentityFile ~/.ssh/id_b',
    '',
    'Match host fixture-b',
    '  HostName ignored.test',
    '',
    'Host *.wild',
    '  HostName example.test',
    '  ProxyJump bastion',
    '',
  ].join('\n'))
  await writeFile(join(ssh, 'config.d/extra.conf'), 'Host fixture-d\n  HostName other.test\n  User ops\n  Port 2200\n  ProxyJump bastion\n')
  await writeFile(join(ssh, 'config.d/skip.txt'), 'Host fixture-text\n  HostName never.test\n')
  await writeFile(join(home, 'elsewhere/extra.conf'), 'Host fixture-e\n  User ops\n')
  const hosts = await listSshConfigHosts(config)
  expect(hosts.map(host => [host.alias, host.host, host.port, host.username, host.proxyJump])).toEqual([
    ['fixture-a', '127.0.0.1', 2222, 'runner', undefined],
    ['fixture-d', 'other.test', 2200, 'ops', 'bastion'],
    ['fixture-e', 'fixture-e', 22, 'ops', undefined],
  ])
  expect(hosts[0]?.identityFiles.filter(path => /id_[ab]$/u.test(path))).toHaveLength(2)
  // A missing configuration is an empty picker rather than an error.
  expect(await listSshConfigHosts(join(home, 'missing', 'config'))).toEqual([])
})

it('offers no alias the client cannot resolve and bounds the picker', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ssh-config-broken-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const config = join(home, 'config')
  await writeFile(config, 'Host fixture-a\n  HostName 127.0.0.1\n  BadDirective yes\n')
  expect(await listSshConfigHosts(config)).toEqual([])
  await writeFile(config, Array.from({ length: 300 }, (_, index) => `Host many-${String(index).padStart(3, '0')}\n`).join(''))
  expect((await listSshConfigHosts(config)).length).toBeLessThanOrEqual(256)
  // A globbed include with no match, a recursive include, and a directory instead of a file all stay empty.
  await writeFile(config, 'Include *.none\nInclude config\nHost links\n  HostName link.test\n')
  expect((await listSshConfigHosts(config)).map(host => host.alias)).toEqual(['links'])
}, 30_000)


it('keeps every bridge socket joined to one remote loopback port under the verified Node', async () => {
  const release = await mkdtemp(join(tmpdir(), 'remote-bridge-'))
  cleanups.push(() => rm(release, { recursive: true, force: true }))
  await symlink(process.execPath, join(release, 'node'))
  const echo = await echoServer()
  cleanups.push(() => echo.close())
  const command = bridgeCommand(process.platform === 'win32' ? 'win32' : 'linux', release, release, echo.port)
  if (process.platform === 'win32') {
    // The stream bypasses PowerShell's console decoding: the verified Node inherits the channel handles.
    expect(command).toContain('node.exe')
    expect(command).toContain('--input-type=module -e')
  } else {
    expect(command).toContain(`port:${echo.port}`)
    // The real script joins stdin and stdout to the echo server through the verified Node.
    const run = promisify(exec)
    const source = join(release, 'input.txt')
    await writeFile(source, 'bridged bytes')
    await expect(run(`${command} < ${source}`)).resolves.toMatchObject({ stdout: 'bridged bytes' })
  }
  expect(() => { bridgeCommand('linux', release, release, 0) }).toThrow('INVALID_REMOTE_PORT')
  expect(() => { bridgeCommand('linux', release, release, 80.5) }).toThrow('INVALID_REMOTE_PORT')
})

describe.skipIf(process.platform === 'win32')('a scripted client', () => {
  /** A fake `ssh` on PATH whose `-G` answers come from one table. */
  async function scripted(body: string, config: string): Promise<void> {
    const bin = await mkdtemp(join(tmpdir(), 'ssh-bin-'))
    cleanups.push(() => rm(bin, { recursive: true, force: true }))
    await writeFile(join(bin, 'ssh'), `#!/bin/sh\n${body}\n`, { mode: 0o700 })
    vi.stubEnv('PATH', `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env.PATH ?? ''}`)
    // The file exists only while the test runs; nothing reads the operator's own configuration.
    cleanups.push(() => writeFile(config, ''))
  }

  it('maps the resolved fields, drops `none` identities and jump hosts, and skips unusable aliases', async () => {
    const config = join(tmpdir(), `ssh-scripted-${randomUUID()}.conf`)
    await writeFile(config, 'Host fixture-one fixture-two fixture-three fixture-four fixture-five\n')
    await scripted(`
case "$4" in
  fixture-one) printf 'host fixture-one\\nhostname 10.0.0.9\\nuser ops\\nport 2200\\nidentityfile ~/.ssh/id_one\\nidentityfile none\\nidentityfile ~/.ssh/id_two\\nproxyjump none\\n';;
  fixture-two) printf 'hostname 10.0.0.9\\nuser ops\\nport 2200\\nproxyjump bastion\\n';;
  fixture-three) printf 'hostname 10.0.0.9\\nport 22\\n';;
  fixture-four) printf 'hostname 10.0.0.9\\nuser ops\\nport abc\\n';;
  fixture-five) exit 255;;
esac`, config)
    expect(await listSshConfigHosts(config)).toEqual([
      { alias: 'fixture-one', host: '10.0.0.9', port: 2200, username: 'ops', identityFiles: [`${homedir()}/.ssh/id_one`, `${homedir()}/.ssh/id_two`] },
      { alias: 'fixture-two', host: '10.0.0.9', port: 2200, username: 'ops', identityFiles: [], proxyJump: 'bastion' },
    ])
  })

  it('follows includes to their depth bound and ignores include targets it cannot read', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ssh-depth-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const chain = Array.from({ length: 7 }, (_, index) => `Include ${join(home, `depth-${String(index + 1)}.conf`)}\nHost depth-${String(index)}\n  HostName 10.0.0.1\n`)
    for (const [index, text] of chain.entries()) await writeFile(join(home, `depth-${String(index)}.conf`), text)
    await writeFile(join(home, 'depth-0.conf'), `Include ${join(home, 'adirectory')}\nInclude ${join(home, 'nodir')}/*.conf\n${chain[0]}`)
    await mkdir(join(home, 'adirectory'))
    const config = join(home, 'depth-0.conf')
    await scripted('printf \'hostname 10.0.0.1\\nuser ops\\nport 22\\n\'', config)
    // The root and its four nested includes contribute; the deeper files never open.
    expect((await listSshConfigHosts(config)).map(host => host.alias)).toEqual(['depth-0', 'depth-1', 'depth-2', 'depth-3', 'depth-4'])
  })
})

describe.skipIf(process.platform === 'win32')('a scripted client with includes', () => {
  it('follows globbed includes and skips oversized ones', async () => {
    const home = await mkdtemp(join(tmpdir(), 'ssh-glob-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const bin = await mkdtemp(join(tmpdir(), 'ssh-bin-'))
    cleanups.push(() => rm(bin, { recursive: true, force: true }))
    await writeFile(join(bin, 'ssh'), '#!/bin/sh\nprintf \'hostname 10.0.0.7\\nuser ops\\nuser again\\nport 22\\n\'\n', { mode: 0o700 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`)
    const config = join(home, 'config')
    await writeFile(config, `Include ${join(home, 'parts/*.c?nf')}\nInclude ${join(home, 'huge.conf')}\nHost local\n`)
    await mkdir(join(home, 'parts'))
    await writeFile(join(home, 'parts/one.conf'), 'Host globbed\n  HostName ignored.test\n')
    await writeFile(join(home, 'parts/two.txt'), 'Host skipped\n')
    await writeFile(join(home, 'huge.conf'), `# ${'x'.repeat(1024 * 1024)}\nHost huge\n`)
    expect((await listSshConfigHosts(config)).map(host => [host.alias, host.username])).toEqual([['globbed', 'ops'], ['local', 'ops']])
  })
})
