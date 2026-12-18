import { posix, win32 } from 'node:path'
import type { RemotePlatform } from './types.ts'
import { RemoteHostsError } from './validation.ts'

/** Detect the remote OS and CPU architecture before any platform-specific command runs.
 * The target's shell is itself unknown, so the probe asks for a POSIX answer first
 * and retries through PowerShell for a Windows default shell.
 * @returns the probe command, whose stdout is `<platform> <architecture>`.
 */
export function detectCommand(): string {
  const posix = 'uname -s && uname -m'
  const windows = command('win32', '[Console]::Out.Write("$([Environment]::OSVersion.Platform) $env:PROCESSOR_ARCHITECTURE")')
  // `2>/dev/null` keeps stdout clean when the POSIX form is unavailable to this shell.
  return `${posix} 2>/dev/null || ${windows}`
}

/** Quote one remote path or argument for the target shell.
 * @param platform - target shell platform.
 * @param value - untrusted value to quote.
 * @returns a shell-safe quoted value.
 */
export function quote(platform: RemotePlatform, value: string): string {
  if (/\x00/.test(value)) throw new RemoteHostsError('INVALID_REMOTE_PATH')
  return platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`
}
/** Wrap a script in the target platform's command invocation.
 * @param platform - target shell platform.
 * @param script - script body.
 * @returns executable command text.
 */
export function command(platform: RemotePlatform, script: string): string {
  return platform === 'win32'
    ? `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$ErrorActionPreference='Stop'; ${script}`, 'utf16le').toString('base64')}`
    : script
}
/** Resolve and validate the remote Harness home path.
 * @param platform - target remote platform.
 * @param realHome - server-reported account home.
 * @param configured - optional explicit remote home.
 * @returns normalized absolute remote home.
 */
export function remoteHome(platform: RemotePlatform, realHome: string, configured?: string): string {
  let home = configured ?? (platform === 'win32' ? `${realHome.replace(/\/$/, '')}/.dsh` : posix.join(realHome, '.dsh'))
  if (platform === 'win32') home = home.replace(/^\/([A-Za-z]:\/)/, '$1').replaceAll('\\', '/')
  const paths = platform === 'win32' ? win32 : posix
  const normalized = paths.normalize(home)
  if (!paths.isAbsolute(home) || normalized === paths.parse(normalized).root || /[\x00-\x1f]/.test(home)) {
    throw new RemoteHostsError('INVALID_REMOTE_HOME')
  }
  return home.replace(/\/$/, '')
}
/** Build a command that runs one inline script under the verified Node binary.
 * @param platform - target remote platform.
 * @param release - verified release directory.
 * @param home - remote Harness home.
 * @param script - inline module source.
 * @param app - run from the deployed app directory when true.
 * @returns executable command text.
 */
export function nodeCommand(platform: RemotePlatform, release: string, home: string, script: string, app = false): string {
  const q = (value: string) => quote(platform, value)
  const node = `${release}/${platform === 'win32' ? 'node.exe' : 'node'}`
  return command(platform, platform === 'win32'
    ? `$env:DSH_HOME=${q(home)}; $env:NODE_OPTIONS=''; $env:NODE_PATH=''; $utf8=New-Object Text.UTF8Encoding($false); [Console]::InputEncoding=$utf8; [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8; $data=[Console]::In.ReadToEnd(); Set-Location -LiteralPath ${q(app ? `${release}/app` : release)}; $data | & ${q(node)} --input-type=module -e ${q(script)}; exit $LASTEXITCODE`
    : `cd ${q(app ? `${release}/app` : release)} && env DSH_HOME=${q(home)} NODE_OPTIONS='' NODE_PATH='' ${q(node)} --input-type=module -e ${q(script)}`)
}

/** The `dsh host-slot` operations a slot goes through, spelled as the command spells them. */
export type HostSlotOperation = 'reserve' | 'abort' | 'activate' | 'prepare-join' | 'confirm-join' | 'release'

/** The `dsh` CLI inside a verified release: hoisted beside the app, where the artifact build requires its `lib/bin.js`. */
const DEPLOYED_CLI = 'node_modules/@deepseek-ai/dsh/lib/bin.js'

/** Build a command that runs one `dsh host-slot` operation of a verified release under the release's own verified Node.
 * The request travels on stdin as one JSON document, so nothing a caller supplies enters the command line.
 * @param platform - target remote platform.
 * @param release - verified release directory.
 * @param home - remote Harness home.
 * @param operation - the closed `dsh host-slot` operation to perform.
 * @returns executable command text.
 */
export function hostSlotCommand(platform: RemotePlatform, release: string, home: string, operation: HostSlotOperation): string {
  const q = (value: string) => quote(platform, value)
  const invocation = `${q(`${release}/${platform === 'win32' ? 'node.exe' : 'node'}`)} ${q(`${release}/app/${DEPLOYED_CLI}`)} host-slot ${q(operation)}`
  if (platform !== 'win32') return command(platform, `env DSH_HOME=${q(home)} NODE_OPTIONS='' NODE_PATH='' ${invocation}`)
  return command(platform, `$env:DSH_HOME=${q(home)}; $env:NODE_OPTIONS=''; $env:NODE_PATH=''; $utf8=New-Object Text.UTF8Encoding($false); [Console]::InputEncoding=$utf8; [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8; $data=[Console]::In.ReadToEnd(); $data | & ${invocation}; exit $LASTEXITCODE`)
}

/** Build a command whose stdin and stdout join one remote loopback port under the verified Node binary.
 * It serves where sshd prohibits TCP forwarding, so only an exec channel is available.
 * @param platform - target remote platform.
 * @param release - verified release directory.
 * @param home - remote Harness home.
 * @param port - listening remote loopback port.
 * @returns executable command text.
 */
export function bridgeCommand(platform: RemotePlatform, release: string, home: string, port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RemoteHostsError('INVALID_REMOTE_PORT')
  const q = (value: string) => quote(platform, value)
  const script = `import net from 'node:net';const socket=net.connect({host:'127.0.0.1',port:${port}});`
    + "process.stdin.pipe(socket).on('error',()=>process.exit(1));socket.on('error',()=>process.exit(1));"
    + "socket.pipe(process.stdout);process.stdin.on('end',()=>socket.end())"
  // The stream must not pass through PowerShell's console decoding: the verified Node inherits the channel handles.
  return platform === 'win32'
    ? command(platform, `$env:NODE_OPTIONS=''; $env:NODE_PATH=''; & ${q(`${release}/node.exe`)} --input-type=module -e ${q(script)}; exit $LASTEXITCODE`)
    : nodeCommand(platform, release, home, script)
}
