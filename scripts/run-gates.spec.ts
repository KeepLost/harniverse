import { describe, expect, it, vi } from 'vitest'
import {
  defaultConcurrency,
  formatGateResultReason,
  gatesForMode,
  isVitestTeardownRace,
  runGate,
  runGates,
  type Gate,
  type GateResult,
} from './run-gates.ts'

function gate(id: string, options: Partial<Gate> = {}): Gate {
  return {
    id,
    label: id,
    displayCommand: `run ${id}`,
    command: process.execPath,
    args: ['-e', ''],
    ...options,
  }
}

function resultFor(subject: Gate, status: GateResult['status'] = 'passed'): GateResult {
  return {
    gate: subject,
    status,
    durationMs: 10,
    output: [],
    exitCode: status === 'passed' ? 0 : 1,
    signalCode: null,
  }
}

function withPnpmEntrypoint<T>(action: () => T): T {
  const previous = process.env.npm_execpath
  process.env.npm_execpath = '/private/pnpm.cjs'
  try {
    return action()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, 'npm_execpath')
    else process.env.npm_execpath = previous
  }
}

function withEnv<T>(name: string, value: string | undefined, action: () => T): T {
  const previous = process.env[name]
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  else process.env[name] = value
  try {
    return action()
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = previous
  }
}

describe('gate graph validation', () => {
  it.each([
    'ci-primary',
    'ci-linux-primary',
    'ci-static',
    'ci-lint-contracts-ready',
    'ci-coverage',
    'ci-snapshot',
    'ci-artifacts',
    'ci-consumers',
    'ci-windows-blocking',
    'ci-windows-complete',
    'ci-windows-observational',
    'node-compat',
    'check-all',
    'doc-sync',
  ] as const)('constructs and executes preflight for a valid non-empty %s graph', async (mode) => {
    const subject = withPnpmEntrypoint(() => gatesForMode(mode))
    const execute = vi.fn(async (item: Gate) => resultFor(item))

    await expect(runGates(subject, subject.length, execute)).resolves.toHaveLength(subject.length)
  })

  it('keeps the public repository link policy in the documentation gate', () => {
    const ids = withPnpmEntrypoint(() => gatesForMode('doc-sync').map(subject => subject.id))

    expect(ids).toContain('public-repository-links')
  })

  it.each(['ci-primary', 'ci-static', 'check-all'] as const)(
    'keeps the DSH package license policy in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('dsh-package-licenses')
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all'] as const)(
    'keeps the client domain layering policy in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('client-domain-graph')
    },
  )

  it.each(['ci-primary', 'ci-static', 'check-all'] as const)(
    'keeps the client CSS class guard beside the token guard in %s',
    (mode) => {
      const ids = withPnpmEntrypoint(() => gatesForMode(mode).map(subject => subject.id))

      expect(ids).toContain('client-css-tokens')
      expect(ids).toContain('client-css-classes')
    },
  )

  it('runs the local complete test suite only after the build gate', () => {
    const gates = withPnpmEntrypoint(() => gatesForMode('check-all'))
    const test = gates.find(subject => subject.id === 'test')

    expect(test?.displayCommand).toBe('pnpm run test:unit (after pnpm run build)')
    expect(test?.needs).toEqual(['build'])
  })

  it('keeps native Windows coverage blocking while portability inventory remains observational', () => {
    const gates = withPnpmEntrypoint(() => gatesForMode('ci-windows-complete'))
    const byId = new Map(gates.map(subject => [subject.id, subject]))

    expect(byId.get('coverage')?.allowFailure).not.toBe(true)
    expect(byId.get('coverage-exempt-heavy')?.allowFailure).not.toBe(true)
    expect(byId.get('duplication')?.allowFailure).toBe(true)
  })

  it('serializes instrumented coverage after the uninstrumented heavy lane', () => {
    const gates = withPnpmEntrypoint(() => gatesForMode('ci-coverage'))
    const coverage = gates.find(subject => subject.id === 'coverage')
    expect(coverage?.needs).toEqual(['coverage-exempt-heavy'])
  })

  it.each([
    ['empty', [], /gate graph has no gates/],
    ['duplicate ids', [gate('same'), gate('same')], /duplicate gate id "same"/],
    ['unknown dependencies', [gate('subject', { needs: ['missing'] })], /depends on unknown gate "missing"/],
    ['cycles', [gate('first', { needs: ['second'] }), gate('second', { needs: ['first'] })], /dependency cycle: first -> second -> first/],
  ] as const)('rejects %s before starting a child', async (_label, invalid, message) => {
    const execute = vi.fn(async (subject: Gate) => resultFor(subject))

    await expect(runGates([...invalid], 1, execute)).rejects.toThrow(message)
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects an invalid worker count before starting a child', async () => {
    const execute = vi.fn(async (subject: Gate) => resultFor(subject))

    await expect(runGates([gate('subject')], 0, execute)).rejects.toThrow('max concurrency must be a positive integer')
    expect(execute).not.toHaveBeenCalled()
  })

  it('skips dependents after their prerequisite fails', async () => {
    const dependent = gate('dependent', { needs: ['root'] })
    const root = gate('root')
    const execute = vi.fn(async (subject: Gate) => resultFor(subject, 'failed'))

    const results = await runGates([dependent, root], 1, execute)

    expect(execute).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenCalledWith(root)
    expect(results[0]).toMatchObject({ gate: dependent, status: 'skipped', error: 'dependency failed or skipped: root' })
  })

  it('retries once when the classified failure signature matches', async () => {
    const teardownRace = resultFor(gate('subject'), 'failed')
    teardownRace.output = [
      { stream: 'stderr', text: 'Test Files  1309 passed | 5 skipped (1315)\n' },
      { stream: 'stderr', text: 'Error: [vitest-pool]: Worker forks emitted error.\nCaused by: Error: Worker exited unexpectedly\n' },
    ]
    const subject = gate('subject', { retryOn: isVitestTeardownRace })
    let attempt = 0
    const execute = vi.fn(async (item: Gate) => {
      attempt += 1
      return attempt === 1 ? teardownRace : resultFor(item)
    })

    const results = await runGates([subject], 1, execute)

    expect(execute).toHaveBeenCalledTimes(2)
    expect(results[0]).toMatchObject({ gate: subject, status: 'passed' })
  })

  it('does not retry a teardown race after the retry budget is spent', async () => {
    const teardownRace = resultFor(gate('subject'), 'failed')
    teardownRace.output = [
      { stream: 'stderr', text: 'Test Files  1309 passed | 5 skipped (1315)\n' },
      { stream: 'stderr', text: 'Worker exited unexpectedly\n' },
    ]
    const subject = gate('subject', { retryOn: isVitestTeardownRace })
    const execute = vi.fn(async (item: Gate) => resultFor(item, 'failed'))

    const results = await runGates([subject], 1, async (item) => {
      await execute(item)
      return { ...teardownRace, gate: item }
    })

    expect(execute).toHaveBeenCalledTimes(2)
    expect(results[0]).toMatchObject({ gate: subject, status: 'failed' })
  })

  it('does not retry a coverage failure that reports failed tests', async () => {
    const realFailure = resultFor(gate('subject'), 'failed')
    realFailure.output = [
      { stream: 'stderr', text: 'Test Files  1 failed | 1308 passed (1315)\n' },
      { stream: 'stderr', text: 'Worker exited unexpectedly\n' },
    ]
    const subject = gate('subject', { retryOn: isVitestTeardownRace })
    const execute = vi.fn(async (item: Gate) => ({ ...realFailure, gate: item }))

    const results = await runGates([subject], 1, execute)

    expect(execute).toHaveBeenCalledOnce()
    expect(results[0]).toMatchObject({ gate: subject, status: 'failed' })
  })
})

describe('Oxlint gate', () => {
  it('uses the package script when no worker bound is configured', () => {
    const subject = withEnv('DSH_OXLINT_THREADS', undefined, () =>
      withPnpmEntrypoint(() => gatesForMode('ci-lint-contracts-ready')[0]))

    expect(subject).toMatchObject({
      id: 'lint',
      displayCommand: 'pnpm run lint:contracts-ready',
      command: process.execPath,
      args: ['/private/pnpm.cjs', 'run', 'lint:contracts-ready'],
    })
  })

  it('surfaces the configured worker bound on the shared package script', () => {
    const subject = withEnv('DSH_OXLINT_THREADS', '4', () =>
      withPnpmEntrypoint(() => gatesForMode('ci-lint-contracts-ready')[0]))

    expect(subject).toMatchObject({
      id: 'lint',
      displayCommand: 'DSH_OXLINT_THREADS=4 pnpm run lint:contracts-ready',
      command: process.execPath,
      args: ['/private/pnpm.cjs', 'run', 'lint:contracts-ready'],
    })
  })
})

describe('Typert contract preparation', () => {
  it('prepares primary source consumers once before they run', () => {
    const subject = withEnv('DSH_OXLINT_THREADS', undefined, () =>
      withPnpmEntrypoint(() => gatesForMode('ci-primary')))

    expect(subject.find(item => item.id === 'typert-contracts')).toMatchObject({
      displayCommand: 'pnpm run build:lib:host',
      args: ['/private/pnpm.cjs', 'run', 'build:lib:host'],
    })
    for (const [id, script] of [
      ['typecheck', 'typecheck:contracts-ready'],
      ['lint', 'lint:contracts-ready'],
      ['doc-typecheck', 'doc-typecheck:contracts-ready'],
    ] as const) {
      expect(subject.find(item => item.id === id)).toMatchObject({
        displayCommand: `pnpm run ${script}`,
        args: ['/private/pnpm.cjs', 'run', script],
        needs: ['typert-contracts'],
      })
    }
    expect(subject.find(item => item.id === 'build')?.needs).toEqual([
      'typecheck',
      'lint',
      'doc-typecheck',
    ])
  })

  it('reuses contracts from the validated consumer build', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-consumers'))

    expect(subject.find(item => item.id === 'lint-and-duplication')).toMatchObject({
      displayCommand: 'pnpm run check:ci:lint:contracts-ready',
      args: ['/private/pnpm.cjs', 'run', 'check:ci:lint:contracts-ready'],
    })
    expect(subject.find(item => item.id === 'doc-typecheck')).toMatchObject({
      displayCommand: 'pnpm run doc-typecheck:contracts-ready',
      args: ['/private/pnpm.cjs', 'run', 'doc-typecheck:contracts-ready'],
    })
  })

  it('keeps standalone doc sync responsible for preparation', () => {
    const docTypecheck = withPnpmEntrypoint(() =>
      gatesForMode('doc-sync').find(item => item.id === 'doc-typecheck'))

    expect(docTypecheck?.displayCommand).toBe('pnpm run doc-typecheck')
  })
})

describe('CI web shard graph', () => {
  it('builds once and runs the env-assigned browser share', () => {
    const subject = withPnpmEntrypoint(() => {
      process.env.DSH_CI_WEB_SHARD = '2/3'
      try {
        return gatesForMode('ci-web-shard')
      } finally {
        Reflect.deleteProperty(process.env, 'DSH_CI_WEB_SHARD')
      }
    })

    expect(subject.map(item => item.id)).toEqual(['build', 'web-snapshot'])
    const web = subject.find(item => item.id === 'web-snapshot')
    expect(web?.args).toEqual([
      '/private/pnpm.cjs',
      'exec', 'vitest', 'run', '--config', 'vitest.web.config.ts', '--shard=2/3', '--exclude',
      'apps/web/tests/long-session-send.e2e.ts',
    ])
    expect(web?.displayCommand).toBe(
      'DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.web.config.ts --shard=2/3',
    )
    expect(web?.env).toEqual({ DSH_SNAPSHOT: 'replay' })
    expect(web?.needs).toEqual(['build'])
  })

  it('runs the long session scenario alone under a bounded heap', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-long-session'))

    expect(subject.map(item => item.id)).toEqual(['build', 'web-long-session'])
    const gate = subject.find(item => item.id === 'web-long-session')
    expect(gate?.args).toEqual([
      '/private/pnpm.cjs',
      'exec', 'vitest', 'run', '--config', 'vitest.web.config.ts', '--silent=false', 'apps/web/tests/long-session-send.e2e.ts',
    ])
    expect(gate?.env).toEqual({ DSH_SNAPSHOT: 'replay', NODE_OPTIONS: '--max-old-space-size=3072' })
    expect(gate?.allowFailure).toBeFalsy()
    expect(gate?.needs).toEqual(['build'])
  })

  it('rejects a missing or out-of-range shard assignment', () => {
    withPnpmEntrypoint(() => {
      Reflect.deleteProperty(process.env, 'DSH_CI_WEB_SHARD')
      expect(() => gatesForMode('ci-web-shard')).toThrow('DSH_CI_WEB_SHARD')
      process.env.DSH_CI_WEB_SHARD = '4/3'
      try {
        expect(() => gatesForMode('ci-web-shard')).toThrow('exceeds total')
      } finally {
        Reflect.deleteProperty(process.env, 'DSH_CI_WEB_SHARD')
      }
    })
  })
})

describe('Node compatibility graph', () => {
  it('runs the jsdom environment smoke on every advertised Node line', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('node-compat'))

    expect(subject.find(item => item.id === 'vitest-jsdom-smoke')).toMatchObject({
      label: 'Vitest jsdom smoke',
      args: [
        '/private/pnpm.cjs',
        'exec',
        'vitest',
        'run',
        'scripts/vitest-environment.compat.spec.ts',
      ],
    })
  })
})

describe('Node 24 lane ownership', () => {
  it('keeps the static lane source-only', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-static'))

    expect(subject.map(item => item.id)).not.toContain('build')
    expect(subject.map(item => item.id)).not.toContain('doc-typecheck')
  })

  it('runs the compaction contract as a blocking source gate', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-static'))
    const gate = subject.find(item => item.id === 'compaction-contract')

    expect(gate?.label).toBe('compaction contract')
    expect(gate?.args).toEqual(expect.arrayContaining([
      'scripts/compaction-config.spec.ts',
      'packages/compaction/compaction-basic/tests/compaction-basic.spec.ts',
      'packages/host/apiproxy/tests/rpc-schemas.spec.ts',
      'packages/client/runtime/tests/session.client.spec.ts',
      'packages/client/ui-conversation/tests/compaction-progress-item.client.spec.tsx',
    ]))
    expect(gate?.allowFailure).not.toBe(true)
  })

  it('runs the session control contract as a blocking source gate', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-static'))
    const gate = subject.find(item => item.id === 'session-control-contract')

    expect(gate?.label).toBe('session control contract')
    expect(gate?.args).toEqual(expect.arrayContaining([
      'packages/host/apiproxy/tests/api-proxy-status.spec.ts',
      'packages/host/apiproxy/tests/api-proxy-cold.spec.ts',
      'packages/host/apiproxy/tests/fetch-carrier.spec.ts',
      'packages/client/runtime/tests/queue-store.client.spec.ts',
      'packages/client/ui-conversation/tests/input-bar.client.spec.tsx',
      'packages/client/ui-conversation/tests/service-orchestration.client.spec.ts',
    ]))
    expect(gate?.allowFailure).not.toBe(true)
  })

  it('owns the build and orders its artifact consumers', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-consumers'))

    expect(defaultConcurrency('ci-consumers', subject.length, 4)).toEqual({
      workers: 9,
      source: 'ci-consumers gate count',
    })
    expect(subject.map(item => item.id)).toEqual([
      'build',
      'node-compat',
      'publint',
      'built-package-invariants',
      'lint-and-duplication',
      'snapshot',
      'doc-typecheck',
      'node-next-types',
      'built-bin-smoke',
    ])
    expect(subject.find(item => item.id === 'publint')?.needs).toEqual(['build'])
    expect(subject.find(item => item.id === 'build')?.env).toEqual({
      DSH_BUILD_CLIENT_PROFILE: 'harniverse',
    })
    expect(subject.find(item => item.id === 'node-compat')?.env).toEqual({
      DSH_BUILD_CLIENT_PROFILE: 'harniverse',
    })
    expect(subject.find(item => item.id === 'built-package-invariants')?.needs).toEqual(['publint'])
    expect(subject.find(item => item.id === 'lint-and-duplication')?.needs).toEqual(['built-package-invariants'])
    for (const id of [
      'snapshot',
      'doc-typecheck',
      'node-next-types',
      'built-bin-smoke',
    ]) {
      expect(subject.find(item => item.id === id)?.needs).toEqual(['built-package-invariants'])
    }
    expect(subject.find(item => item.id === 'snapshot')?.env).toEqual({
      DSH_EXAMPLE_MODE: 'lib',
      DSH_SNAPSHOT_MAX_CONCURRENCY: '1',
    })
    expect(subject.find(item => item.id === 'doc-typecheck')?.env).toEqual({
      DSH_DOC_TYPECHECK_USE_BUILD_OUTPUT: '1',
    })
    expect(subject.find(item => item.id === 'built-bin-smoke')?.args).toEqual(
      expect.arrayContaining([
        'apps/cli/tests/source-launch.e2e.ts',
        'packages/subagent/subagent-codex/tests/loader-composition.e2e.ts',
        'packages/subagent/subagent-claude-code/tests/loader-composition.e2e.ts',
      ]),
    )
    // The browser e2e inventory itself lives in the sharded ci-web-shard jobs;
    // this lane keeps only the non-browser consumers of the validated build.
    expect(subject.find(item => item.id === 'web-snapshot')).toBeUndefined()
  })
})

describe('Linux primary graph', () => {
  it('adds the same compare-only web gate after built client artifacts', () => {
    const subject = withPnpmEntrypoint(() => gatesForMode('ci-linux-primary'))
    const web = subject.find(item => item.id === 'web-snapshot')

    expect(web).toMatchObject({
      displayCommand: 'DSH_SNAPSHOT=replay pnpm exec vitest run --config vitest.web.config.ts',
      env: { DSH_SNAPSHOT: 'replay' },
      needs: ['built-package-invariants'],
    })
  })
})

describe('gate process outcomes', () => {
  it.skipIf(process.platform === 'win32')('reports signal termination independently from exit status', async () => {
    const result = await runGate(gate('terminated', {
      args: ['-e', "process.kill(process.pid, 'SIGTERM')"],
    }))

    expect(result.status).toBe('failed')
    expect(result.exitCode).toBeNull()
    expect(result.signalCode).toBe('SIGTERM')
    expect(formatGateResultReason(result)).toBe('signal SIGTERM')
  })
})
