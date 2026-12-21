/**
 * Commander adapter for the `dsh` command line.
 *
 * The launcher parses only what it owns — which profile to boot, which extra
 * patch overlays to apply, and the config dumps — and hands **everything after
 * its own flags** to the booted tree verbatim, where injected app plugins parse
 * their own flag families and print their own `--help` (see
 * `@deepseek-ai/dsh-cmdline`). Launcher flags therefore come first: the first
 * token this parser does not recognize starts the inner arguments, so
 * `dsh --profile tui --resume abc` boots the tui profile with `--resume abc`,
 * and `dsh --profile web -h` prints the web app's help, not this one's.
 *
 * `web` and `auth` are hardcoded profile aliases; `plugin` manages a profile's
 * plugin dependencies by forwarding to pnpm.
 * @module @deepseek-ai/dsh/args
 */

import { Command, CommanderError } from 'commander'

/** Boot a named profile and hand it the invocation's inner arguments. */
interface ProfileInvocation {
  mode: 'profile'
  profile: string
  /** Extra patch-list overlays applied after the profile's own layer, in argv order. */
  patches: string[]
  /** Everything after the launcher's own flags, verbatim, for injected app plugins. */
  args: string[]
}

/** Print a composed profile tree and exit without booting. */
interface DumpConfigInvocation {
  mode: 'dump-config'
  profile: string
  /** Omit the profile's user layer and --patch overlays; print bundle layers only. */
  defaultOnly: boolean
  patches: string[]
}

/** Print declared plugin schemas without mounting the profile. */
interface DumpConfigSchemaInvocation {
  mode: 'dump-config-schema'
  profile: string
  patches: string[]
}

/** Run the host account admission service for the listed OS accounts. */
interface HostAdmissionInvocation {
  mode: 'host-admission'
  stateDir: string
  socketRoot: string
  registration: string
  accounts: string[]
}

/** The one host call each `dsh host-slot <operation>` makes. */
export const HOST_SLOT_OPERATIONS = ['reserve', 'abort', 'activate', 'prepare-join', 'confirm-join', 'release', 'rebind', 'custody'] as const

/** One `dsh host-slot` operation. */
export type HostSlot = (typeof HOST_SLOT_OPERATIONS)[number]

/** Perform one host admission call for the account this process runs under. */
interface HostSlotInvocation {
  mode: 'host-slot'
  operation: HostSlot
}

/** Manage a profile's plugins: forward `args` to pnpm inside the profile directory. */
/** `export` and `export-manifest` are handled by `dsh` itself and never reach pnpm. */
interface PluginInvocation {
  mode: 'plugin'
  profile: string
  /** Raw pnpm arguments, verbatim; `export <name>` and `export-manifest` are intercepted subcommands. */
  args: string[]
}

/**
 * {@link parseDshArgs} has already printed help, the version, or usage
 * diagnostics. The caller sets `process.exitCode` and returns so Node drains
 * V8 background tasks instead of blocking in `process.exit`.
 */
interface ExitInvocation {
  mode: 'exit'
  exitCode: number
}

/** The resolved `dsh` invocation. */
export type DshInvocation =
  | ProfileInvocation | DumpConfigInvocation | DumpConfigSchemaInvocation | PluginInvocation
  | HostAdmissionInvocation | HostSlotInvocation | ExitInvocation

/** Launcher flags shared by the default command and the `web` alias. */
interface BootOptions {
  patch?: string[]
  dumpConfig?: boolean
  dumpDefaultConfig?: boolean
  dumpConfigSchema?: boolean
}

/**
 * Repeatable single-value collector: `--patch a.yml --patch b.yml`. Never
 * variadic — a variadic `--patch` would swallow the inner arguments.
 */
const collect = (value: string, previous: string[] = []): string[] => [...previous, value]

/** The launcher's own help text; each app prints its own. */
const HELP_EXAMPLES = `
Examples:
  dsh --profile web                          boot the web profile (same as: dsh web)
  dsh --profile headless "run the tests"     answer one task, print the result, and exit
  dsh --profile tui --patch ./extra.yml      boot a custom profile with one extra overlay
  dsh --profile tui --resume <session>       arguments after the launcher flags reach the app
  dsh --profile web --help                   the web app's own flags and help
  dsh auth device approve <request> --profile owner
                                               approve the first owner device
  dsh chat init                              create the signing key, register the chat bridge Grant, and write a config template
  dsh network status                         print this home's instance network status as one JSON document
  dsh plugin --profile tui add <package>     install a plugin into the tui profile
  dsh plugin --profile tui export <package>  pack an installed plugin into a shareable tarball
  dsh host-admission --state-dir /var/lib/dsh-host --socket-root /run/dsh-host \
       --registration /etc/dsh/host-admission.json --account uid:1001
                                               run the host account admission service
  dsh host-slot reserve < request.json        make one host admission call as the target OS account
`

/**
 * Resolve a boot or dump invocation from the launcher flags and the leftover
 * inner arguments.
 * @param program - the command whose options were parsed (the root, or the `web` alias).
 * @param profile - the profile these flags boot.
 * @param options - the launcher flags commander collected.
 * @param args - the leftover arguments, in argv order.
 * @returns the resolved invocation.
 */
function resolveBoot(program: Command, profile: string, options: BootOptions, args: string[]): DshInvocation {
  const patches = options.patch ?? []
  if (patches.includes('')) program.error('error: --patch needs a path')
  const dumps = [options.dumpConfig, options.dumpDefaultConfig, options.dumpConfigSchema].filter(Boolean)
  if (dumps.length === 0) {
    return { mode: 'profile', profile, patches, args }
  }
  if (dumps.length > 1) {
    program.error('error: --dump-config, --dump-default-config, and --dump-config-schema are mutually exclusive')
  }
  // The dump is boot-free: it never runs app command-line providers, so it
  // cannot show what those flags would decide, and printing a tree that differs
  // from the same invocation's boot would mislead.
  if (args.length > 0) {
    program.error(`error: config dumps take no app arguments, got ${args.map(argument => JSON.stringify(argument)).join(' ')}`)
  }
  if (options.dumpConfigSchema === true) {
    return { mode: 'dump-config-schema', profile, patches }
  }
  const defaultOnly = options.dumpDefaultConfig === true
  if (defaultOnly && patches.length > 0) {
    program.error('error: --dump-default-config prints the bundle layers and takes no --patch')
  }
  return { mode: 'dump-config', profile, defaultOnly, patches }
}

/**
 * Resolve argv into one invocation; help, version, and usage errors are printed
 * before returning an `exit` invocation with the intended status code.
 * @param argv - arguments after the Node binary and script.
 * @param version - version string printed by `--version`.
 * @returns the resolved invocation.
 */
export function parseDshArgs(argv: readonly string[], version: string): DshInvocation {
  let resolved: DshInvocation | undefined
  // Annotated, not inferred: the actions below call back into `program`, and an
  // inferred type would be circular through its own chain.
  const program: Command = new Command()
  program
    .name('dsh')
    .version(version, '-V, --version', 'output the version number')
    .description('dsh: boot a DeepSeek Harness profile — an ordered stack of plugin-bundle patch layers under your own overrides.')
    .addHelpText('after', HELP_EXAMPLES)
    .exitOverride()
    // The launcher's flags come first and end at the first token it does not
    // know; everything from there on belongs to the booted app, including
    // its -h. `dsh -h` with no profile still prints this help, below.
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the booted profile\'s app (see: dsh --profile <name> --help)')
    .option('--profile <name>', 'the profile under $DSH_HOME/profiles to boot')
    .option('--patch <path>', 'extra patch-list overlay applied after the profile layer (repeatable)', collect)
    .option('--dump-config', 'print the composed profile tree and exit')
    .option('--dump-config-schema', 'print JSON Schema for profile entries and patches without mounting')
    .option('--dump-default-config', 'print the profile tree without its user layer or --patch overlays and exit')
    .action((args: string[], options: BootOptions & { profile?: string }) => {
      // With the app owning -h, the launcher's own help is what a bare
      // `dsh -h` (no profile to hand it to) must print.
      if (options.profile === undefined) {
        if (args.some(argument => argument === '-h' || argument === '--help')) program.help()
        program.error('error: --profile <name> is required')
      }
      const profile = options.profile
      if (profile === '') program.error('error: --profile needs a name')
      resolved = resolveBoot(program, profile, options, args)
    })

  /** Reject parent options supplied before a subcommand. */
  const rejectParentOptions = (command: string): void => {
    const parent = program.opts<BootOptions & { profile?: string }>()
    if (parent.profile !== undefined || parent.patch !== undefined
      || parent.dumpConfig !== undefined || parent.dumpDefaultConfig !== undefined
      || parent.dumpConfigSchema !== undefined) {
      program.error(`error: ${command} takes none of parent --profile, --patch, --dump-config, --dump-default-config, or --dump-config-schema`)
    }
  }

  /** Whether `value` names one host slot operation. */
  const isHostSlot = (value: string): value is HostSlot => HOST_SLOT_OPERATIONS.some(operation => operation === value)

  const web = program.command('web').description('boot the web profile (alias of --profile web); the web app\'s own flags follow')
  web
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the web app (see: dsh web --help)')
    .option('--patch <path>', 'extra patch-list overlay applied after the profile layer (repeatable)', collect)
    .option('--dump-config', 'print the composed web-profile tree (with the user layer and any --patch) and exit')
    .option('--dump-config-schema', 'print JSON Schema for the web profile\'s entries and patches without mounting')
    .option('--dump-default-config', 'print the web profile\'s bundle layers (no user layer) and exit')
    .action((args: string[], options: BootOptions) => {
      rejectParentOptions('web')
      resolved = resolveBoot(web, 'web', options, args)
    })

  const plugin = program.command('plugin').description('manage a profile\'s plugins by forwarding the remaining arguments to pnpm in the profile directory (export <package> and export-manifest pack and replay instead of forwarding)')
  plugin
    .requiredOption('--profile <name>', 'the profile whose plugins to manage (initialized on first use)')
    .allowUnknownOption()
    .argument('[args...]', 'pnpm arguments, forwarded verbatim (add <pkg>, remove <pkg>, why <pkg>, ...)')
    .action((args: string[], options: { profile: string }) => {
      rejectParentOptions('plugin')
      if (options.profile === '') program.error('error: --profile needs a name')
      if (args.length === 0) program.error('error: plugin needs pnpm arguments to forward (e.g. add <package>)')
      resolved = { mode: 'plugin', profile: options.profile, args }
    })

  const auth = program.command('auth').description('manage inbound authentication (alias of --profile auth); app arguments follow')
  auth
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the authentication management app (see: dsh auth --help)')
    .action((args: string[]) => {
      rejectParentOptions('auth')
      resolved = { mode: 'profile', profile: 'auth', patches: [], args }
    })

  const peer = program.command('peer').description('manage instance pairing (alias of --profile peer); app arguments follow')
  peer
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the peer pairing app (see: dsh peer --help)')
    .action((args: string[]) => {
      rejectParentOptions('peer')
      if (args.length === 0) resolved = { mode: 'profile', profile: 'peer', patches: [], args: ['--help'] }
      else resolved = { mode: 'profile', profile: 'peer', patches: [], args }
    })

  const chat = program.command('chat').description('bridge IM platforms to a local Harniverse (alias of --profile chat); app arguments follow')
  chat
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the chat bridge app (see: dsh chat --help)')
    .action((args: string[]) => {
      rejectParentOptions('chat')
      resolved = { mode: 'profile', profile: 'chat', patches: [], args }
    })

  const network = program.command('network').description('maintain this home\'s instance network (alias of --profile network); app arguments follow')
  network
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .enablePositionalOptions()
    .argument('[args...]', 'arguments for the network maintenance app (see: dsh network --help)')
    .action((args: string[]) => {
      rejectParentOptions('network')
      resolved = { mode: 'profile', profile: 'network', patches: [], args }
    })

  program.command('host-admission')
    .description('run the host account admission service for the listed OS accounts')
    .requiredOption('--state-dir <dir>', 'owner-only directory holding the host key and the registry state')
    .requiredOption('--socket-root <dir>', 'directory under which every account gets its own socket directory')
    .requiredOption('--registration <file>', 'registration file every boot on this machine reads')
    .requiredOption('--account <id>', 'account to answer, as uid:<n> (repeatable)', collect)
    .action((options: { stateDir: string; socketRoot: string; registration: string; account: string[] }) => {
      rejectParentOptions('host-admission')
      resolved = { mode: 'host-admission', stateDir: options.stateDir, socketRoot: options.socketRoot, registration: options.registration, accounts: options.account }
    })

  program.command('host-slot')
    .description('perform one host account admission call for the account this command runs under; the request is one JSON document on stdin')
    .argument('<operation>', `the call to make: ${HOST_SLOT_OPERATIONS.join(', ')}`)
    .action((operation: string) => {
      rejectParentOptions('host-slot')
      if (!isHostSlot(operation)) program.error(`error: unknown host-slot operation ${JSON.stringify(operation)}; expected one of ${HOST_SLOT_OPERATIONS.join(', ')}`)
      resolved = { mode: 'host-slot', operation }
    })

  try {
    program.parse(argv, { from: 'user' })
  } catch (error) {
    // `.exitOverride()` throws `CommanderError` after writing `--version`, `--help`,
    // or usage diagnostics. Returning lets Node service foreground V8 GC requests
    // from background compiler threads instead of deadlocking in `process.exit`.
    /* v8 ignore next -- exitOverride turns every Commander exit into CommanderError */
    if (!(error instanceof CommanderError)) throw error
    return { mode: 'exit', exitCode: error.exitCode }
  }
  /* v8 ignore next -- an action resolves or Commander throws */
  if (resolved === undefined) throw new Error('dsh: no invocation resolved')
  return resolved
}
