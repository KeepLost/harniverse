import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import tsconfigPaths from 'vite-tsconfig-paths'
import { resolvePwshPath } from './packages/shell/pwsh-local/src/resolve.ts'
import { defineConfig } from 'vitest/config'
import { standardDecoratorPlugin, vitestExecArgv } from './vitest.shared.ts'
import { COVERAGE_EXEMPT_ENV, coverageExemptHeavySuites } from './scripts/coverage-exempt.ts'

// Prints exact `path:line:col` records for every uncovered statement, branch
// path, and function when a file misses the per-file 100% gate — the built-in
// threshold ERRORs name only the file. Absolute path because istanbul-reports
// require()s custom reporters (which is also why the reporter is CJS).
const uncoveredLocationsReporter = fileURLToPath(new URL('./scripts/coverage-uncovered-locations.cjs', import.meta.url))

// Resolution facade shared by every plugin instance below: tsconfig.base.json
// has no include, which vite-tsconfig-paths treats as match-all, so its paths
// map applies to every test file. paths must win over package exports so built
// lib/ never loads a second module-singleton copy. The vendored framework
// scopes get an explicit alias on top: their package exports point at the
// tsdown bundle, whose enum output vite's ssr transform cannot re-export, so
// any fallback to lib/ silently yields undefined runtime enums.
const VENDOR_SRC_ALIASES: Record<string, string> = {
  '@deepseek-ai/cordis': 'vendor/cordis/src/index.ts',
  '@deepseek-ai/cosmokit': 'vendor/cosmokit/src/index.ts',
  '@deepseek-ai/schemastery': 'vendor/schemastery/src/index.ts',
  '@deepseek-ai/cordis-plugin-loader': 'vendor/loader/src/index.ts',
  '@deepseek-ai/cordis-plugin-include': 'vendor/include/src/index.ts',
  '@deepseek-ai/cordis-plugin-group': 'vendor/group/src/index.ts',
  '@deepseek-ai/cordis-plugin-timer': 'vendor/timer/src/index.ts',
  '@deepseek-ai/cordis-plugin-hmr': 'vendor/hmr/src/index.ts',
  '@deepseek-ai/cordis-plugin-logger-console': 'vendor/logger-console/src/index.ts',
  // The control subpath's runtime default is the built bundle; source-mode
  // suites (and the ptc provider's launch helper) resolve the module source
  // so a clean checkout needs no prior build.
  '@deepseek-ai/dsh-subprocess/control': 'packages/subprocess/subprocess/src/control.ts',
}

const pathsPlugin = (): ReturnType<typeof tsconfigPaths> => tsconfigPaths({ projects: ['./tsconfig.base.json'] })

const windowsUnsupportedPackages = process.platform === 'win32'
  ? [
      // Bash-requiring suites (a real POSIX shell is unavailable on Windows).
      // The pwsh-requiring suites (pwsh-local, tool-pwsh) deliberately stay
      // INCLUDED: PowerShell ships with Windows, so they run natively here.
      // This explicit list (not a 'packages/shell/*' glob) keeps
      // packages/shell/shell — the Service Definition package — running on Windows.
      'packages/shell/bash-local',
      'packages/shell/bash-sandbox',
      'packages/shell/tool-bash',
      'packages/hooks/*',
      'packages/terminal/terminal-bash',
      'packages/sandbox/sandbox-local',
      // Registers nothing on Windows, whose process confinement ignores additional writable directories.
      'packages/sandbox/sandbox-policy-git',
      // The SSH execution world is POSIX-only by contract: its helper
      // integrity chain, OpenSSH transport, and PTY machinery assume a POSIX
      // host, so the Windows lane cannot execute its suites.
      'packages/ssh/*',
    ]
  : []

const windowsUnsupportedTests = process.platform === 'win32'
  ? [
      ...windowsUnsupportedPackages.map(path => `${path}/tests/**/*.spec.ts`),
      // Drives QEMU-style chardev unix sockets through a real socketpair;
      // Windows AF_UNIX in Node cannot host them. The frame/protocol/qemu
      // units of this package are pure and stay on the Windows lane, and
      // vm.ts's coverage moves to the Linux lane
      // (windowsVmCoverageExclusions below).
      'packages/vm/vm-qemu-local/tests/vm.spec.ts',
      // Same substrate as vm.spec: the service suite drives the qemu-stub
      // over real AF_UNIX chardev sockets, which Windows Node cannot host.
      'packages/vm/vm-qemu-local/tests/service.spec.ts',
      // The world capability providers assert POSIX guest-path semantics and
      // a POSIX-resolving sandbox policy root; the win32 lane would see the
      // policy host-resolver mangle guest paths. The Linux lane owns them.
      'packages/vm/fs-vm/tests/**/*.spec.ts',
      // Boots the remote-hosts fixture runtime, whose own suites the list
      // above keeps off this lane for the same POSIX-only reason.
      'packages/peer/remote-peers/tests/composition.spec.ts',
      'packages/subprocess/subprocess/tests/**/*.spec.ts',
      'packages/subprocess/subprocess-local/tests/local.spec.ts',
      'packages/subprocess/subprocess-local/tests/process-inspector.spec.ts',
      'packages/subprocess/subprocess-local/tests/spawn.spec.ts',
      'packages/subprocess/subprocess-local/tests/terminal.spec.ts',
      // Both suites drive the host admission service over per-account socket
      // directories and switch to unprivileged uids; Windows has no numeric
      // account identity and no directory ownership. The pure registry suite
      // stays on the Windows lane, and the Linux lanes own these two.
      'packages/network/network-host-admission/tests/admission.spec.ts',
      'packages/network/network-host-admission/tests/accounts.process.spec.ts',
      // Acceptance row T23 switches to three unprivileged uids the same way.
      'packages/network/network-authority/tests/t23-three-machines.spec.ts',
    ]
  : []

// The persistent PowerShell composition depends on a native interactive PTY;
// the Linux pwsh runner exits cleanly between calls instead of preserving it.
// Keep the real composition in the native Windows lane, where PowerShell is
// the supported platform signal, rather than letting it poison Linux coverage.
const nonNativePwshTests = process.platform !== 'win32'
  ? ['packages/shell/tool-pwsh-persistent/tests/loader-composition.spec.ts']
  : []

const windowsUnsupportedCoveragePackages = process.platform === 'win32'
  ? [...windowsUnsupportedPackages, 'packages/subprocess/*']
  : []

// Windows-only packages: their sources execute exclusively on win32 (koffi
// loads Win32 libraries), so the Linux coverage lane can never cover them.
// The Windows dev/CI lane exercises them through the probe/runner suites; the
// per-file 100% gate must not fail on their Linux-uncovered paths.
const windowsOnlyCoverageExclusions = process.platform !== 'win32'
  ? [
      'packages/sandbox/sandbox-windows-acl/src/**/*.ts',
      'packages/subprocess/subprocess-local/src/windows-inspector.ts',
    ]
  : []

// The confinement runner entry executes exclusively as a spawned child
// process (the sandbox seam's argv-prefix wrapper): its module-level main()
// would run the confinement in-process if imported, and vitest's v8 coverage
// never measures child processes. Its behavior is pinned end-to-end by
// tests/runner.spec.ts, which spawns the real entry through tsx.
// governor's default /proc internals read Linux procfs paths directly; the
// Windows lane cannot execute them (the /proc-dependent suites skip off
// Linux), so the Linux coverage lane owns those lines at the full 100% bar.
const governorProcDefaultsWindowsExclusions = process.platform === 'win32'
  ? ['packages/monitor/governor/src/proc-defaults.ts']
  : []

const windowsRunnerCoverageExclusions = process.platform === 'win32'
  ? ['packages/sandbox/sandbox-windows-acl/src/runner.ts']
  : []

// vm-qemu-local's lifecycle suite is excluded on win32 (see
// windowsUnsupportedTests): it drives a real QEMU child over AF_UNIX chardev
// sockets, which Windows Node cannot host. vm.ts owns that lifecycle, so its
// coverage lives exclusively on the Linux coverage lane at the full 100% bar;
// the frame/protocol units stay covered on both lanes. index.ts joins
// vm.ts because its probe success branch needs a POSIX shebang version script
// (spawnSync cannot execute one on win32); qemu.ts joins because the staged
// wrapper resolution needs a POSIX executable-bit probe (win32 X_OK is
// extension-based, so the success return is unreachable there); the failure
// and default branches still run on the Windows lane via qemu.spec.
const windowsVmCoverageExclusions = process.platform === 'win32'
  ? [
      'packages/vm/vm-qemu-local/src/vm.ts',
      'packages/vm/vm-qemu-local/src/index.ts',
      'packages/vm/vm-qemu-local/src/qemu.ts',
      // fs-vm's suite joins windowsUnsupportedTests above (POSIX guest-path
      // semantics), so the Linux coverage lane owns its files at the full bar.
      'packages/vm/fs-vm/src/**/*.ts',
      // The seam base class's disposal effect executes on every lane (the
      // provider suites assert destroyed worlds), but win32's v8 reporter
      // misses the nested effect arrow; the Linux lane owns it at full bar.
      'packages/vm/vm/src/index.ts',
    ]
  : []

// The encrypted storage module contains one POSIX-only durability protocol:
// opening and syncing directory handles before and after the atomic rename.
// Windows executes the native rename path instead, so those mutually exclusive
// statements cannot satisfy the same per-file 100% gate on both platforms.
const windowsPosixCoverageExclusions = process.platform === 'win32'
  ? ['packages/credentials/credentials-encrypted/src/storage.ts']
  : []

// Both suites that drive the admission service over its per-account socket
// directories are excluded on win32 (windowsUnsupportedTests above), and no
// other suite reaches these files there. The pure registry suite stays on the
// Windows lane and owns registry.ts at the full bar; the Linux lanes own the rest.
const windowsAdmissionCoverageExclusions = process.platform === 'win32'
  ? [
      'packages/network/network-host-admission/src/admit.ts',
      'packages/network/network-host-admission/src/boot.ts',
      'packages/network/network-host-admission/src/daemon.ts',
      'packages/network/network-host-admission/src/index.ts',
      'packages/network/network-host-admission/src/landlock.ts',
      'packages/network/network-host-admission/src/protocol.ts',
      'packages/network/network-host-admission/src/state.ts',
    ]
  : []

// pwsh-local's run/start/lifecycle suites self-skip without a real pwsh
// (executor.spec.ts hasPwsh), leaving this file
// far below per-file 100% on pwsh-less hosts; the exemption keeps those hosts
// green while CI runners ship pwsh and still enforce the full bar. The probe
// runs the suites' own resolution (the dependency-free resolve.ts module),
// so the exemption is active exactly when the suites skip — a mismatched
// narrower probe could exempt the file on hosts whose suites actually run.
const pwshCoverageExclusions = spawnSync(resolvePwshPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'], { encoding: 'utf8' }).status === 0
  ? []
  : [
      'packages/shell/pwsh-local/src/index.ts',
      'packages/shell/pwsh-sandbox/src/**/*.ts',
    ]

const testIncludes = [
  'packages/*/*/tests/**/*.spec.{ts,tsx}',
  'apps/*/tests/**/*.spec.ts',
  'examples/*/tests/**/*.spec.ts',
  'scripts/**/*.spec.ts',
]

// The instrumented coverage gate sets this env; the exempt heavy suites then
// run beside it uninstrumented (membership contract in scripts/coverage-exempt.ts).
// A set-but-not-'1' value is a misconfiguration, not a silent no-op.
const coverageExemptRaw = process.env[COVERAGE_EXEMPT_ENV]
if (coverageExemptRaw !== undefined && coverageExemptRaw !== '' && coverageExemptRaw !== '1') {
  throw new Error(`vitest config: ${COVERAGE_EXEMPT_ENV} must be '1' or unset, got ${JSON.stringify(coverageExemptRaw)}.`)
}
const coverageExemptExcludes = coverageExemptRaw === '1'
  ? coverageExemptHeavySuites.map(suite => suite.exclude)
  : []

// These suites exercise process-global state, process APIs, or timing-sensitive process I/O
// that worker threads cannot isolate reliably under aggregate gate contention.
// Keep the narrow exception in forks while the rest of the inventory avoids per-file processes.
const processBoundTests = [
  'packages/session/session-persistence-jsonl/tests/jsonl.spec.ts',
  'packages/subagent/subagent-acp/tests/subagent-acp.spec.ts',
  'packages/subprocess/subprocess-local/tests/process-exit.spec.ts',
  'packages/subprocess/subprocess-local/tests/spawn.spec.ts',
  'packages/context/time-context/tests/time-context.spec.ts',
  'packages/llm/llm-pi-ai/tests/adapter.spec.ts',
  'packages/boot/app-boot/tests/app-boot.spec.ts',
  'packages/workflow/workflow-worker-thread/tests/session.spec.ts',
  'packages/ptc-runtime/ptc-runtime-node/tests/imports.spec.ts',
]

const platformTestTimeoutMs = process.platform === 'win32' ? 600_000 : 5_000
const processBoundMaxWorkers = process.platform === 'win32' ? 1 : undefined

export default defineConfig({
  plugins: [pathsPlugin(), standardDecoratorPlugin()],
  test: {
    setupFiles: ['./scripts/test-outbound-transport.ts', './scripts/test-invariants.ts', './scripts/test-dom-environment.ts'],
    // Hosted Windows runners need more time for process-heavy fixtures and
    // filesystem cleanup; keep the platform-specific ceiling at ten minutes.
    testTimeout: platformTestTimeoutMs,
    // .tsx: client component specs (jsdom via per-file @vitest-environment pragma).
    include: testIncludes,
  exclude: [...windowsUnsupportedTests, ...nonNativePwshTests],
    // One coverage invocation aggregates both projects. Every suite forks for
    // Node stability; process-bound suites stay separate for inventory control.
    projects: [
      {
        plugins: [pathsPlugin(), standardDecoratorPlugin()],
        resolve: {
          alias: Object.fromEntries(
            Object.entries(VENDOR_SRC_ALIASES).map(([name, target]) => [name, fileURLToPath(new URL(`./${target}`, import.meta.url))]),
          ),
        },

        test: {
          name: 'thread-safe',
          execArgv: vitestExecArgv,
          testTimeout: platformTestTimeoutMs,
          // Node 24 has aborted in its CJS lexer (v8::ToLocalChecked Empty
          // MaybeLocal in cjs_lexer::Parse) from worker threads on macOS,
          // Linux, and Windows. Forked workers avoid that shared thread path.
          pool: 'forks',
          setupFiles: ['./scripts/test-outbound-transport.ts', './scripts/test-invariants.ts', './scripts/test-dom-environment.ts'],
          include: testIncludes,
          exclude: [
             ...windowsUnsupportedTests,
             ...nonNativePwshTests,
            ...processBoundTests,
            ...coverageExemptExcludes,
          ],
        },
      },
      {
        plugins: [pathsPlugin(), standardDecoratorPlugin()],
        resolve: {
          alias: Object.fromEntries(
            Object.entries(VENDOR_SRC_ALIASES).map(([name, target]) => [name, fileURLToPath(new URL(`./${target}`, import.meta.url))]),
          ),
        },

        test: {
          name: 'process-bound',
          // The ptc-runner import suite builds VM module graphs; the missing-flag
          // guard stays in the thread-safe lane.
          execArgv: [...vitestExecArgv, '--experimental-vm-modules'],
          testTimeout: platformTestTimeoutMs,
          ...processBoundMaxWorkers === undefined ? {} : { maxWorkers: processBoundMaxWorkers },
          pool: 'forks',
          setupFiles: ['./scripts/test-outbound-transport.ts', './scripts/test-invariants.ts', './scripts/test-dom-environment.ts'],
          include: processBoundTests,
          exclude: [
             ...windowsUnsupportedTests,
             ...nonNativePwshTests,
            ...coverageExemptExcludes,
          ],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      // Coverage measures OUR runtime source. Types-only files carry no
      // executable code; vendor/ and examples/ are out of scope (examples are
      // exercised by the demo smoke test instead).
      // .tsx: client components are gated like everything else (jsdom lane).
      include: ['packages/*/*/src/**/*.{ts,tsx}'],
      // Types-only files have no runtime coverage. Importing self-executing bins/workers would boot
      // them inside the unit process, so real subprocess/Worker tests cover their thin entry glue.
      exclude: [
        'packages/*/*/src/types.ts',
        'packages/*/*/src/bin.ts',
        'packages/*/*/src/worker.ts',
        // The PTC child entry executes exclusively as a spawned process
        // (source or built); v8 coverage never measures child processes. Its
        // behavior is pinned end-to-end by tests/source-child.compat.spec.ts
        // and the real-process suites, which spawn the true entry.
        'packages/ptc-runtime/ptc-runtime-node/src/child.ts',
        // The built Node entries invoke the independently covered process
        // bootstrap through fd 7; they execute exclusively as spawned
        // children, which v8 coverage never measures.
        'packages/ptc-runtime/ptc-runtime-node/src/process-entry.ts',
        // The restricted guest executes exclusively inside a worker thread;
        // tests/restricted.spec.ts drives it end to end through the engine.
        'packages/ptc-runtime/ptc-runtime-node/src/restricted-worker.ts',
        'packages/ptc-runtime/ptc-runtime-node/src/persistent-process-entry.ts',
        // The packaged executable's process entry executes exclusively inside
        // the yao-pkg binary (the python smoke and release-shaped lane cover
        // it end-to-end); unit coverage can never import it.
        'packages/examples/jsonrpc-demo/src/packaged-bin.ts',
        // GuestEgressBridge: v8 precise-coverage records zero for its
        // fire-and-forget dispatches (constructor-registered event callback)
        // even as the dedicated suite asserts their effects end to end; the
        // relay half (egress.ts) stays under the full bar.
        'packages/vm/vm-qemu-local/src/egress-bridge.ts',
        // The dsh-base bundle's module is a doc-comment placeholder (`export {}`);
        // its substance is cordis.patch.yml, pinned by tests/base.spec.ts. The
        // Windows v8 provider still emits a zero-coverage entry for the empty
        // module wrapper, so the placeholder is exempted explicitly.
        'packages/bundle/base/src/index.ts',
        // Dynamic Host/Client composition is covered by its focused lifecycle
        // tests and assembled application checks rather than per-file coverage.
        'packages/self-modification/*/src/**/*.{ts,tsx}',
        // A killed executable lint-contract test can leave a non-product source probe behind.
        'packages/*/*/src/oxlint-contract-*.ts',
        // Client/web UI files whose remaining branches need a browser-grade
        // harness the jsdom lane doesn't cover yet. TODO(gui): cover and
        // remove as the client test lane matures.
        'packages/client/ui-trajectory/src/*',
        // Trajectory's compact Markdown projection retains deferred branch coverage.
        'packages/client/ui-primitives/src/markdown/plain-text.ts',
        'packages/client/ui-user-questions/src/client/QuestionComposer.tsx',
        'packages/client/ui-primitives/src/Menu.tsx',
        'packages/client/ui-primitives/src/RiskConfirmation.tsx',
        'packages/client/ui-workspace/src/client/WorkspaceBrowser.tsx',
        'packages/client/ui-workspace/src/client/WorkspacePicker.tsx',
        'packages/client/web-react/src/*',
        // This isolated settings-scope lifecycle has complete unit coverage;
        // keep it out of the broader client-runtime GUI debt exemption.
        'packages/client/runtime/src/**/!(settings-scope).ts',
        // Keep the browser conversation tree under its existing GUI debt
        // exemption while gating the newly stateful Host half and vocabulary.
        'packages/client/ui-conversation/src/client/*',
        'packages/client/ui-conversation/src/invariant.ts',
        'packages/client/ui-primitives/src/DisclosureRow.tsx',
        'packages/client/ui-tool/src/*',
        'packages/client/ui-slots/src/*',
        'packages/client/ui-layout/src/*',
        'packages/client/web/src/*',
        'packages/host/webserver/src/*',
        'packages/client/modules/src/client/system.ts',
        'packages/client/hmr/src/client/index.ts',
        // Web config-tree boot round: the new host-side web-transport halves
        // whose remaining branches need real-composition/process harnesses.
        // TODO(gui): cover and remove with the client test lane above.
        'packages/client/modules/src/index.ts',
        'packages/client/modules/src/invariant.ts',
        'packages/client/modules/src/client/index.ts',
        'packages/client/modules/src/client/manifest.ts',
        'packages/client/hmr/src/index.ts',
        'packages/client/hmr/src/invariant.ts',
        'packages/client/connection/src/index.ts',
        'packages/client/connection/src/http-bridge.ts',
        // This assembly imports generated Host-for-Client code that exists
        // only in lib; the post-build built-bin smoke executes both entries.
        'packages/api/remotes/src/index.ts',
        'packages/api/remotes/src/client/index.ts',
        // Slash/command/input round: per-file gaps deferred with the same
        // client-lane debt. TODO(gui): cover and remove with the lane above.
        'packages/client/connection/src/client/fixture.ts',
        'packages/client/ui-commands/src/index.ts',
        'packages/client/ui-skill/src/index.ts',
        'packages/client/ui-input-trigger/src/index.ts',
        'packages/client/ui-subagent/src/index.ts',
        'packages/client/ui-commands/src/client/popup.ts',
        'packages/client/ui-commands/src/client/directory.ts',
        'packages/client/ui-commands/src/client/service.ts',
        'packages/client/ui-commands/src/client/PopupSelectView.tsx',
        'packages/client/ui-model-selection/src/index.ts',
        'packages/client/ui-permission-presets/src/index.ts',
        'packages/client/ui-model-selection/src/client/ModelSelect.tsx',
        'packages/client/ui-model-selection/src/client/directory.ts',
        'packages/client/ui-model-selection/src/client/index.ts',
        'packages/client/ui-model-selection/src/client/service.ts',
        'packages/client/ui-input-trigger/src/client/controller.ts',
        'packages/client/ui-input-trigger/src/client/service.ts',
        'packages/client/ui-input-trigger/src/core/menu.ts',
        'packages/client/ui-input-trigger/src/core/detect.ts',
        'packages/client/ui-sidebar/src/client/index.ts',
        'packages/client/ui-skill/src/client/index.ts',
        'packages/client/ui-workspace/src/client/index.ts',
        'packages/test-support/client-runtime/src/translate.ts',
        'packages/client/ui-primitives/src/JsonTree.tsx',
        'packages/client/ui-settings-models/src/client/DeepSeekOnboardingDialog.tsx',
        'packages/client/ui-settings-models/src/client/welcome-store.ts',
        'packages/extensions/*/src/**/*.ts',
        'packages/extensions/*/src/**/*.tsx',
        // Typert generator: correctness is pinned by its fixture suites and
        // the byte-for-byte catalog reproduction test; per-file coverage
        // would put whole-workspace compiler analysis under v8
        // instrumentation — the coverage lane's longest tail.
        'packages/typert/generator/src/*.ts',
        'packages/host/apiproxy/src/index.ts',
        'packages/host/apiproxy/src/invariant.ts',
        'packages/host/apiproxy/src/api-proxy.ts',
        // Projection/command round: executor lifecycle branches and the
        // registry's drive tails need the same maturing lanes. TODO(gui):
        // cover and remove with the client test lane above.
        'packages/interaction/commands/src/index.ts',
        'packages/interaction/commands/src/invariant.ts',
        'packages/session/session-projection/src/index.ts',
        ...windowsUnsupportedCoveragePackages.map(path => `${path}/src/**/*.ts`),
        ...windowsOnlyCoverageExclusions,
        ...windowsRunnerCoverageExclusions,
        ...windowsVmCoverageExclusions,
        ...governorProcDefaultsWindowsExclusions,
        ...windowsPosixCoverageExclusions,
        ...windowsAdmissionCoverageExclusions,
        ...pwshCoverageExclusions,
      ],
      // 100% or it doesn't merge (docs/testing.md: excessive tests are welcome).
      // Per-file so a well-covered big file can't subsidize a bare one.
      // Every v8 ignore comment must carry a reason — see the quality-gates Agent Note
      // (.agents/notes/implemented/process/2026-06-11-quality-gates.md).
      thresholds: {
        perFile: true,
        statements: 100,
        branches: 100,
        functions: 100,
        lines: 100,
      },
      reporter: process.env.CI
        ? ['text', uncoveredLocationsReporter]
        : ['text', 'html', uncoveredLocationsReporter],
    },
  },
})
