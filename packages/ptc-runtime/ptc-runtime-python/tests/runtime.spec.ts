import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import type { PtcBindingFunction, PtcBindingNamespace, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SubprocessHandle, SubprocessSpawnSpec, SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import { PythonPtcRuntime } from '../src/index.ts'
import type { Config } from '../src/index.ts'

/** A remote-world provider: only its locality fact is ever observed here. */
class RemoteWorldRuntime extends SubprocessRuntime {
  override get locality(): 'local' | 'remote' { return 'remote' }

  override resolveExecutable(command: string): Promise<string> {
    return Promise.resolve(`/machine/${command}`)
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    throw new Error(`unexpected spawn: ${spec.argv.join(' ')}`)
  }

  override spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return Promise.reject(new Error(`unexpected terminal: ${spec.argv.join(' ')}`))
  }
}

const execFileAsync = promisify(execFile)

async function hasPython3(): Promise<boolean> {
  try {
    await execFileAsync('python3', ['-c', 'import sys; raise SystemExit(sys.version_info < (3, 10))'])
    return true
  } catch {
    return false
  }
}

async function realPython3Path(): Promise<string> {
  const { stdout } = await execFileAsync('python3', ['-c', 'import sys; print(sys.executable)'])
  return stdout.trim()
}

const python3Available = await hasPython3()
const runtimeTestTimeoutMs = process.platform === 'win32' ? 30_000 : 5_000
const extendedRuntimeTestTimeoutMs = process.platform === 'win32' ? 45_000 : 15_000
const heavyRuntimeTestTimeoutMs = process.platform === 'win32' ? 60_000 : 20_000

async function setup(config: Config = {}) {
  const ctx = new Context()
  const fiber = await ctx.plugin(PythonPtcRuntime, config)
  return { ctx, fiber, runtime: ctx.ptcRuntime as PythonPtcRuntime }
}

function tools(functions: Record<string, (args: unknown) => Promise<unknown>>): PtcBindingNamespace[] {
  return [{
    global: 'tools',
    functions: functions as Record<string, PtcBindingFunction>,
    errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
  }]
}

describe.skipIf(!python3Available)('PythonPtcRuntime real subprocess', { timeout: runtimeTestTimeoutMs }, () => {
  it('refuses to run in a remote execution world (host child_process must not execute there)', async () => {
    const { ctx, runtime } = await setup()
    await ctx.plugin(RemoteWorldRuntime)
    // The interpreter would run on this host under another world's decisions,
    // so the runtime fails closed before any child exists.
    await expect(runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [] })).rejects.toThrow('remote execution world')
    await ctx.fiber.dispose()
  })

  it('runs Python with top-level await/return and exposes its descriptors', async () => {
    const { runtime } = await setup()
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'import asyncio\nawait asyncio.sleep(0)\nreturn {"answer": 40 + 2}',
      bindings: [],
    })
    expect(runtime.language).toBe('python')
    expect(runtime.isolation).toBe('process')
    expect(result).toEqual({ output: [], value: { answer: 42 } })
    expect(await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return None', bindings: [] })).toEqual({ output: [], value: null })
    expect(await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return chr(0xD800)', bindings: [] }))
      .toEqual({ output: [], value: String.fromCharCode(0xd800) })
  })

  it('discards a lossy completion without validating it when discardCompletion is set', async () => {
    const { runtime } = await setup()
    const result = await runtime.run({ cwd: '/test', timeoutMs: null,
      program: 'print("selected")\nreturn chr(0xD800) + "tail"', bindings: [], discardCompletion: true })
    expect(result.error).toBeUndefined()
    expect(result.value).toBeUndefined()
    expect(result.output).toEqual([{ type: 'text', text: 'selected' }, { type: 'text', text: '\n' }])
  })

  it('captures Python stdout, stderr, and console-style output in order', async () => {
    const { runtime } = await setup()
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'import sys\nsys.stdout.write("one")\nsys.stderr.write("two")\nconsole.log("three", 3)\nreturn "done"',
      bindings: [],
    })
    expect(result.error).toBeUndefined()
    expect(result.output).toEqual([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }, { type: 'text', text: 'three 3' }])
  })

  it('passes the ambient environment minus DSH_* names and captures native stdout as a bounded backstop', async () => {
    vi.stubEnv('PTC_PYTHON_CREDENTIAL_PROBE_TOKEN', 'ambient-credential')
    vi.stubEnv('DSH_PTC_PYTHON_PROBE', 'managed')
    try {
      const { runtime } = await setup()
      const environment = await runtime.run({ cwd: '/test', timeoutMs: null,
        program: 'import os\nreturn {"credential": os.environ.get("PTC_PYTHON_CREDENTIAL_PROBE_TOKEN"), "managed": "DSH_PTC_PYTHON_PROBE" in os.environ}', bindings: [] })
      expect(environment.value).toEqual({ credential: 'ambient-credential', managed: false })
      const native = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'import os\nos.write(1, b"native-out")\nreturn 1', bindings: [] })
      expect(native.error).toBeUndefined()
      expect(native.output.filter(block => block.type === 'text').map(block => block.text).join('')).toContain('native-out')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('bridges binding results and typed binding rejections', async () => {
    const { runtime } = await setup()
    const calls: unknown[] = []
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: [
      'value = await tools.echo({"n": 21})',
      'try:',
      '    await tools.fail({})',
      'except ToolCallError as error:',
      '    failure = {"typed": isinstance(error, ToolCallError), "name": type(error).__name__, "toolName": error.toolName, "message": str(error)}',
      'return {"value": value, "failure": failure}',
    ].join('\n'),
    bindings: tools({
      echo: async (args) => { calls.push(args); return { doubled: (args as { n: number }).n * 2 } },
      fail: async () => { throw new Error('host path /private/credential should not cross') },
    }),
    })
    expect(calls).toEqual([{ n: 21 }])
    expect(result.value).toEqual({
      value: { doubled: 42 },
      failure: { typed: true, name: 'ToolCallError', toolName: 'fail', message: 'binding call failed' },
    })
  })

  it('bridges a deeply nested lossless JSON value without substituting text', async () => {
    const { runtime } = await setup()
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'value = "leaf"\nfor _ in range(3000):\n    value = [value]\nreturn await tools.echo(value)',
      bindings: tools({ echo: async args => args }),
    })
    expect(result.error).toBeUndefined()
    let cursor = result.value
    for (let depth = 0; depth < 3_000; depth++) {
      expect(Array.isArray(cursor)).toBe(true)
      cursor = Array.isArray(cursor) ? cursor[0] : undefined
    }
    expect(cursor).toBe('leaf')
  }, extendedRuntimeTestTimeoutMs)

  it('drops malformed and duplicate child frames without crashing or duplicate dispatch', async () => {
    const { runtime } = await setup()
    let calls = 0
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: [
      'import os',
      'os.write(3, b"not-json\\n")',
      'os.write(3, b"\\xff\\n")',
      'frame = b\'{"type":"call","id":777,"global":"tools","name":"count","args":null}\\n\'',
      'os.write(3, frame)',
      'os.write(3, frame)',
      'return await tools.real({})',
    ].join('\n'),
    bindings: tools({
      count: async () => { calls += 1; return null },
      real: async () => 'still-running',
    }),
    })
    expect(calls).toBe(1)
    expect(result).toEqual({ output: [], value: 'still-running' })
  })

  it('reports invalid completion values without string substitution', async () => {
    const { runtime } = await setup()
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return {1, 2, 3}', bindings: [] })
    expect(result).toEqual({
      output: [],
      error: { kind: 'invalid-output', message: 'program completion must be lossless JSON' },
    })
    const exotic = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'class Sneaky(list):\n    pass\nreturn Sneaky([1])', bindings: [] })
    expect(exotic.error?.kind).toBe('invalid-output')
  })

  it('enforces CPU and wall-clock limits', async () => {
    if (process.platform !== 'win32') {
      const cpu = await setup({ cpuSeconds: 1, maxWallMs: 5_000 })
      const cpuResult = await cpu.runtime.run({ cwd: '/test', timeoutMs: null, program: 'while True:\n    pass', bindings: [] })
      expect(cpuResult.error?.kind).toBe('timeout')
      expect(cpuResult.error?.message).toContain('CPU')
    }

    const wall = await setup({ cpuSeconds: 30, maxWallMs: 300 })
    const wallResult = await wall.runtime.run({ cwd: '/test', timeoutMs: null, program: 'import asyncio\nawait asyncio.sleep(60)', bindings: [] })
    expect(wallResult.error).toEqual({ kind: 'timeout', message: 'wall-clock ceiling reached (300ms)' })
  }, process.platform === 'win32' ? runtimeTestTimeoutMs : extendedRuntimeTestTimeoutMs)

  it('applies the address-space bound only where it means address space', async () => {
    const { runtime } = await setup({ maxAddressSpaceMb: 1 })
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1 + 1', bindings: [] })
    if (process.platform === 'linux') {
      // Linux enforces RLIMIT_AS as address space, so a 1 MiB ceiling is fatal
      // to the interpreter itself and surfaces as a process outcome.
      expect(result.error?.kind).toBe('worker-exit')
    } else {
      // Darwin aliases RLIMIT_AS onto RLIMIT_RSS and Windows has no rlimits,
      // so the bound is not applied and the run completes normally.
      expect(result).toEqual({ output: [], value: 2 })
    }
  })

  it('aborts a running process and bounds output', async () => {
    const aborted = await setup()
    const controller = new AbortController()
    setTimeout(() => { controller.abort('sensitive reason') }, 150)
    const abortResult = await aborted.runtime.run({ cwd: '/test', timeoutMs: null, program: 'import asyncio\nawait asyncio.sleep(60)',
      bindings: [],
      signal: controller.signal,
    })
    expect(abortResult.error).toEqual({ kind: 'abort', message: 'run aborted' })

    const capped = await setup({ maxOutputBytes: 128 })
    const outputResult = await capped.runtime.run({ cwd: '/test', timeoutMs: null, program: 'print("x" * 1000)\nreturn 1', bindings: [] })
    expect(outputResult.value).toBeUndefined()
    expect(outputResult.error?.kind).toBe('output-limit')
    const resultBytes = Buffer.byteLength(JSON.stringify(outputResult.output))
      + Buffer.byteLength(JSON.stringify(outputResult.error?.message))
    expect(resultBytes).toBeLessThanOrEqual(128)
  }, extendedRuntimeTestTimeoutMs)

  it('uses serialized UTF-8 bytes at the exact completion boundary', async () => {
    const exact = await setup({ maxOutputBytes: 7 })
    expect(await exact.runtime.run({ cwd: '/test', timeoutMs: null, program: 'return "€"', bindings: [] }))
      .toEqual({ output: [], value: '€' })
    const over = await setup({ maxOutputBytes: 6 })
    expect((await over.runtime.run({ cwd: '/test', timeoutMs: null, program: 'return "€"', bindings: [] })).error?.kind).toBe('output-limit')
  })

  it('re-caps a forged oversized log at the Host boundary without retaining the full string', async () => {
    const { runtime } = await setup({ maxOutputBytes: 128 })
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: [
      'import json, os',
      'text = "start-" + ("😀\\\"" * 10000)',
      'os.write(3, (json.dumps({"type": "log", "text": text}) + "\\n").encode())',
    ].join('\n'),
    bindings: [],
    })
    expect(result.error).toBeUndefined()
    expect(result.outputTruncated).toBe(true)
    expect(result.output[0]?.type === 'text' && result.output[0].text.startsWith('start-')).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(result.output.map(block => block.type === 'text' ? block.text : block)))).toBeLessThanOrEqual(128)
  }, heavyRuntimeTestTimeoutMs)

  it('reports pre-abort and rejects unusable configured executables at load', async () => {
    const { runtime } = await setup()
    const controller = new AbortController()
    controller.abort('/private/reason')
    expect(await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [], signal: controller.signal }))
      .toEqual({ output: [], error: { kind: 'abort', message: 'run aborted' } })

    await expect(setup({ pythonExecutable: 'dsh-python-does-not-exist' }))
      .rejects.toThrow(/does not resolve to an executable file on PATH/)
  })

  it('fails runs, not loads, when the interpreter disappears after the load probe', async () => {
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'dsh-python-wrapper-'))
    try {
      const wrapper = join(dir, 'python3-wrapper')
      writeFileSync(wrapper, `#!/bin/sh\nexec "${await realPython3Path()}" "$@"\n`)
      chmodSync(wrapper, 0o755)
      const { runtime, fiber } = await setup({ pythonExecutable: wrapper })
      rmSync(dir, { recursive: true, force: true })
      expect(await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [] }))
        .toEqual({ output: [], error: { kind: 'worker-exit', message: 'python process could not start' } })
      await fiber.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects non-CPython, outdated, and probe-failing interpreters at load', async () => {
    await expect(setup({ pythonExecutable: process.execPath })).rejects.toThrow(/failed the CPython version probe/)
    if (process.platform === 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'dsh-python-probe-'))
    try {
      let count = 0
      const wrapper = (body: string): string => {
        const path = join(dir, `probe-${count += 1}`)
        writeFileSync(path, `#!/bin/sh\n${body}\n`)
        chmodSync(path, 0o755)
        return path
      }
      await expect(setup({ pythonExecutable: '/bin/echo' })).rejects.toThrow(/did not report a CPython version/)
      await expect(setup({ pythonExecutable: wrapper('echo "pypy 3 10 0"') })).rejects.toThrow(/must be CPython, got pypy/)
      await expect(setup({ pythonExecutable: wrapper('echo "cpython 3 9 6"') })).rejects.toThrow(/must be CPython 3\.10 or newer, got cpython 3\.9\.6/)
      await expect(setup({ pythonExecutable: wrapper('exit 7') })).rejects.toThrow(/failed the CPython version probe/)
      const future = await setup({ pythonExecutable: wrapper('echo "cpython 4 0 0"') })
      await future.fiber.dispose()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('settles worker-exit when hostile frames exceed the in-flight call bound', async () => {
    const { runtime, fiber } = await setup({ maxWallMs: 15_000 })
    const result = await runtime.run({ cwd: '/test', timeoutMs: null, program: [
      'import os',
      'frame = b\'{"type":"call","id":%d,"global":"tools","name":"hang","args":null}\\n\'',
      'for i in range(5000):',
      '    os.write(3, frame % i)',
      'return 1',
    ].join('\n'),
    bindings: tools({ hang: async () => new Promise<unknown>(() => {}) }),
    })
    expect(result).toEqual({
      output: [],
      error: { kind: 'worker-exit', message: 'call backlog exceeded 1024 in-flight binding calls (a binding never settled)' },
    })
    await fiber.dispose()
  }, heavyRuntimeTestTimeoutMs)

  it('uses a fresh process for every run', async () => {
    const { runtime } = await setup()
    await runtime.run({ cwd: '/test', timeoutMs: null, program: 'global leaked\nleaked = "value"\nreturn 1', bindings: [] })
    const second = await runtime.run({ cwd: '/test', timeoutMs: null, program: 'return "leaked" in globals()', bindings: [] })
    expect(second.value).toBe(false)
  }, heavyRuntimeTestTimeoutMs)

  it('disposes to quiescence and rejects later service misuse', async () => {
    const { fiber, runtime } = await setup()
    const inflight: Promise<PtcRunResult> = runtime.run({ cwd: '/test', timeoutMs: null, program: 'while True:\n    pass', bindings: [] })
    await new Promise(resolve => setTimeout(resolve, 150))
    await fiber.dispose()
    expect((await inflight).error).toEqual({ kind: 'abort', message: 'runtime disposed' })
    await expect(runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [] })).rejects.toThrow(/after disposal/)
  }, 15_000)

  it('removes ctx.ptcRuntime when its fiber disposes', async () => {
    const { ctx, fiber } = await setup()
    expect(ctx.get('ptcRuntime')).toBeInstanceOf(PythonPtcRuntime)
    await fiber.dispose()
    expect(ctx.get('ptcRuntime')).toBeUndefined()
  })
})

describe('PythonPtcRuntime service contract validation', () => {
  it('rejects invalid config and portable binding names', async () => {
    const ctx = new Context()
    await expect(ctx.plugin(PythonPtcRuntime, { pythonExecutable: '' })).rejects.toThrow(/pythonExecutable/)
    await expect(ctx.plugin(PythonPtcRuntime, { cpuSeconds: 0 })).rejects.toThrow(/cpuSeconds/)

    if (!python3Available) return
    const { runtime } = await setup()
    await expect(runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [{ global: '$tools', functions: {} }] })).rejects.toThrow(/usable identifier/)
    await expect(runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [{ global: 'lambda', functions: {} }] })).rejects.toThrow(/usable identifier/)
    await expect(runtime.run({ cwd: '/test', timeoutMs: null, program: 'return 1', bindings: [{ global: '__dsh_main__', functions: {} }] })).rejects.toThrow(/reserved binding global/)
  })
})
