import { afterEach, describe, expect, it, vi } from 'vitest'
import { HOST_SLOT_OPERATIONS, parseDshArgs } from '../src/args.ts'

const parse = (argv: string[]) => parseDshArgs(argv, '1.2.3')

/** Return the requested exit code while muting Commander's output and rejecting `process.exit`. */
function exitCode(argv: string[]): number {
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('unexpected process.exit') })
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    const invocation = parse(argv)
    expect(exit).not.toHaveBeenCalled()
    if (invocation.mode !== 'exit') {
      throw new Error(`expected ${JSON.stringify(argv)} to return mode "exit", got ${JSON.stringify(invocation)}`)
    }
    return invocation.exitCode
  } finally {
    vi.restoreAllMocks()
  }
}

afterEach(() => { vi.restoreAllMocks() })

describe('parseDshArgs', () => {
  it('routes profile boots and the web alias, handing the rest to the app', () => {
    expect(parse(['--profile', 'tui'])).toEqual({ mode: 'profile', profile: 'tui', patches: [], args: [] })
    expect(parse(['--profile', 'tui', '--patch', 'a.yml', '--patch', 'b.yml']))
      .toEqual({ mode: 'profile', profile: 'tui', patches: ['a.yml', 'b.yml'], args: [] })
    expect(parse(['web'])).toEqual({ mode: 'profile', profile: 'web', patches: [], args: [] })
    expect(parse(['web', '--patch', 'web.yml']))
      .toEqual({ mode: 'profile', profile: 'web', patches: ['web.yml'], args: [] })
  })

  it('ends the launcher flags at the first token it does not own', () => {
    // App flags, including its -h, and positionals reach the app verbatim.
    expect(parse(['--profile', 'tui', '--resume', 'abc']))
      .toEqual({ mode: 'profile', profile: 'tui', patches: [], args: ['--resume', 'abc'] })
    expect(parse(['--profile', 'web', '-h']))
      .toEqual({ mode: 'profile', profile: 'web', patches: [], args: ['-h'] })
    expect(parse(['web', '--host', '127.0.0.1', '--port', '8080', '--dev']))
      .toEqual({ mode: 'profile', profile: 'web', patches: [], args: ['--host', '127.0.0.1', '--port', '8080', '--dev'] })
    expect(parse(['--profile', 'headless', 'run', 'the', 'tests']))
      .toEqual({ mode: 'profile', profile: 'headless', patches: [], args: ['run', 'the', 'tests'] })
    // Launcher flags placed after that boundary belong to the app too.
    expect(parse(['--profile', 'tui', '--patch', 'a.yml', '--resume', 'b', '--patch', 'late.yml']))
      .toEqual({ mode: 'profile', profile: 'tui', patches: ['a.yml'], args: ['--resume', 'b', '--patch', 'late.yml'] })
  })

  it('routes the plugin pnpm forwarder', () => {
    expect(parse(['plugin', '--profile', 'tui', 'add', 'turtle-ui']))
      .toEqual({ mode: 'plugin', profile: 'tui', args: ['add', 'turtle-ui'] })
    expect(parse(['plugin', '--profile', 'tui', 'remove', 'turtle-ui']))
      .toEqual({ mode: 'plugin', profile: 'tui', args: ['remove', 'turtle-ui'] })
    expect(parse(['plugin', '--profile', 'tui', 'why', '@deepseek-ai/cordis']))
      .toEqual({ mode: 'plugin', profile: 'tui', args: ['why', '@deepseek-ai/cordis'] })
    // Unknown pnpm flags forward verbatim.
    expect(parse(['plugin', '--profile', 'tui', 'add', '--save-dev', 'x']))
      .toEqual({ mode: 'plugin', profile: 'tui', args: ['add', '--save-dev', 'x'] })
  })

  it('routes the host admission service with its own required options', () => {
    expect(parse(['host-admission', '--state-dir', '/var/lib/dsh-host', '--socket-root', '/run/dsh-host', '--registration', '/etc/dsh/host-admission.json', '--account', 'uid:1001', '--account', 'uid:1002']))
      .toEqual({ mode: 'host-admission', stateDir: '/var/lib/dsh-host', socketRoot: '/run/dsh-host', registration: '/etc/dsh/host-admission.json', accounts: ['uid:1001', 'uid:1002'] })
    // A missing required option is a usage diagnostic, never a service with a guessed path.
    expect(parse(['host-admission', '--state-dir', '/var/lib/dsh-host']).mode).toBe('exit')
    expect(parse(['--profile', 'web', 'host-admission', '--state-dir', '/a', '--socket-root', '/b', '--registration', '/c', '--account', 'uid:1']).mode).toBe('exit')
  })

  it('routes one host slot operation per invocation and rejects every other shape', () => {
    for (const operation of HOST_SLOT_OPERATIONS) {
      expect(parse(['host-slot', operation])).toEqual({ mode: 'host-slot', operation })
    }
    // An unknown or missing operation, an extra token, an unknown option, and a parent option are usage diagnostics.
    expect(exitCode(['host-slot', 'birth'])).toBe(1)
    expect(exitCode(['host-slot'])).toBe(1)
    expect(exitCode(['host-slot', 'reserve', 'abort'])).toBe(1)
    expect(exitCode(['host-slot', 'reserve', '--account', 'uid:1'])).toBe(1)
    expect(exitCode(['--profile', 'web', 'host-slot', 'reserve'])).toBe(1)
  })

  it('routes the auth alias without interpreting the app grammar', () => {
    expect(parse(['auth', 'device', 'approve', 'request-id', '--profile', 'owner']))
      .toEqual({ mode: 'profile', profile: 'auth', patches: [], args: ['device', 'approve', 'request-id', '--profile', 'owner'] })
    expect(parse(['auth', 'grant', 'list']))
      .toEqual({ mode: 'profile', profile: 'auth', patches: [], args: ['grant', 'list'] })
    expect(parse(['auth', 'client', 'revoke', 'grant-id']))
      .toEqual({ mode: 'profile', profile: 'auth', patches: [], args: ['client', 'revoke', 'grant-id'] })
    expect(parse(['auth', '--help']))
      .toEqual({ mode: 'profile', profile: 'auth', patches: [], args: ['--help'] })
  })

  it('routes the chat alias without interpreting the app grammar', () => {
    expect(parse(['chat']))
      .toEqual({ mode: 'profile', profile: 'chat', patches: [], args: [] })
    expect(parse(['chat', 'init']))
      .toEqual({ mode: 'profile', profile: 'chat', patches: [], args: ['init'] })
    expect(parse(['chat', 'status', '--origin', 'http://127.0.0.1:4000']))
      .toEqual({ mode: 'profile', profile: 'chat', patches: [], args: ['status', '--origin', 'http://127.0.0.1:4000'] })
    expect(parse(['chat', '--help']))
      .toEqual({ mode: 'profile', profile: 'chat', patches: [], args: ['--help'] })
  })

  it('routes the network alias without interpreting the app grammar', () => {
    expect(parse(['network']))
      .toEqual({ mode: 'profile', profile: 'network', patches: [], args: [] })
    expect(parse(['network', 'create', '--control-origin', 'https://root.example:8443', '--host', 'uid:1000=KEY']))
      .toEqual({ mode: 'profile', profile: 'network', patches: [], args: ['create', '--control-origin', 'https://root.example:8443', '--host', 'uid:1000=KEY'] })
    expect(parse(['network', 'hand-over', 'id', 'id', 'key', '--ttl-ms', '5000']))
      .toEqual({ mode: 'profile', profile: 'network', patches: [], args: ['hand-over', 'id', 'id', 'key', '--ttl-ms', '5000'] })
    expect(parse(['network', '-h']))
      .toEqual({ mode: 'profile', profile: 'network', patches: [], args: ['-h'] })
  })

  it('routes profile and web config dumps', () => {
    expect(parse(['--profile', 'web', '--dump-config']))
      .toEqual({ mode: 'dump-config', profile: 'web', defaultOnly: false, patches: [] })
    expect(parse(['--profile', 'web', '--dump-default-config']))
      .toEqual({ mode: 'dump-config', profile: 'web', defaultOnly: true, patches: [] })
    expect(parse(['--profile', 'tui', '--dump-config', '--patch', 'x.yml']))
      .toEqual({ mode: 'dump-config', profile: 'tui', defaultOnly: false, patches: ['x.yml'] })
    expect(parse(['web', '--dump-config']))
      .toEqual({ mode: 'dump-config', profile: 'web', defaultOnly: false, patches: [] })
    expect(parse(['web', '--dump-default-config']))
      .toEqual({ mode: 'dump-config', profile: 'web', defaultOnly: true, patches: [] })
  })

  it('routes schema dumps with ordered overlays', () => {
    expect(parse(['--profile', 'web', '--dump-config-schema']))
      .toEqual({ mode: 'dump-config-schema', profile: 'web', patches: [] })
    expect(parse(['--profile', 'tui', '--patch', 'first.yml', '--dump-config-schema', '--patch', 'second.json']))
      .toEqual({ mode: 'dump-config-schema', profile: 'tui', patches: ['first.yml', 'second.json'] })
    expect(parse(['web', '--dump-config-schema']))
      .toEqual({ mode: 'dump-config-schema', profile: 'web', patches: [] })
    // A launcher flag after the first app-owned token belongs to the app.
    expect(parse(['web', '--port', '8080', '--dump-config-schema']))
      .toMatchObject({ mode: 'profile', args: ['--port', '8080', '--dump-config-schema'] })
  })

  it('rejects missing profile, removed flags, and contradictory inputs', () => {
    expect(exitCode([])).toBe(1)
    expect(exitCode(['tui'])).toBe(1) // an app argument without --profile has no app to reach
    expect(exitCode(['--config', 'c.yml'])).toBe(1) // removed
    expect(exitCode(['-p', 'task'])).toBe(1) // removed
    expect(exitCode(['run', 'task'])).toBe(1) // app-owned task replaced the launcher subcommand
    expect(exitCode(['--profile', ''])).toBe(1)
    expect(exitCode(['--profile', 'x', '--patch='])).toBe(1)
    expect(exitCode(['--dump-config'])).toBe(1)
    expect(exitCode(['--dump-config-schema'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-config', '--dump-default-config'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-config', '--dump-config-schema'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-config-schema', '--dump-default-config'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-default-config', '--dump-config', '--dump-config-schema'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-default-config', '--patch', 'p.yml'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-config', 'task'])).toBe(1)
    expect(exitCode(['--profile', 'x', '--dump-config-schema', 'task'])).toBe(1)
    expect(exitCode(['web', '--dump-config-schema', '--help'])).toBe(1)
    expect(exitCode(['web', '--dump-config-schema', '--', '--patch', 'late.yml'])).toBe(1)
    expect(exitCode(['web', '--dump-config-schema', '--patch='])).toBe(1)
    expect(exitCode(['--dump-config-schema', 'plugin', 'add', 'x'])).toBe(1)
    expect(exitCode(['--bogus'])).toBe(1)
    expect(exitCode(['--profile', 'x', 'web'])).toBe(1)
    expect(exitCode(['web', '--dump-config', '--dump-default-config'])).toBe(1)
    expect(exitCode(['web', '--dump-default-config', '--patch', 'w.yml'])).toBe(1)
    expect(exitCode(['web', '--patch='])).toBe(1)
    // A dump never runs app command-line providers, so it cannot show what
    // those flags would decide; printing a tree that differs from the same
    // invocation's boot would mislead.
    expect(exitCode(['web', '--dump-config', '--port', '8080'])).toBe(1)
    expect(exitCode(['--profile', 'web', '--dump-config', '-h'])).toBe(1)
    expect(exitCode(['plugin', 'add', 'x'])).toBe(1) // --profile required
    expect(exitCode(['plugin', '--profile', 'tui'])).toBe(1) // nothing to forward
    expect(exitCode(['plugin', '--profile', ''])).toBe(1)
    expect(exitCode(['--profile', 'x', 'plugin', 'add', 'y'])).toBe(1)
    expect(exitCode(['--profile', 'x', 'auth', 'grant', 'list'])).toBe(1)
    expect(exitCode(['--profile', 'x', 'chat', 'status'])).toBe(1)
    expect(exitCode(['--profile', 'x', 'network', 'status'])).toBe(1)
  })

  it('keeps its own help for an invocation with no app to hand it to', () => {
    expect(exitCode(['--help'])).toBe(0)
    expect(exitCode(['-h'])).toBe(0)
  })

  it.each(['-V', '--version'])('prints the launcher version and returns exit 0 for %s', (flag) => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('unexpected process.exit') })
    for (const argv of [[flag], ['--profile', 'web', '--dump-default-config', flag]]) {
      stdout.mockClear()
      expect(parse(argv)).toEqual({ mode: 'exit', exitCode: 0 })
      expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).toBe('1.2.3\n')
    }
    expect(exit).not.toHaveBeenCalled()
  })
})
