/** Local instance admission before loading a profile's environment or executable configuration. */
import { execFileSync } from 'node:child_process'
import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Use the process token and security identifiers, independent of account spelling and OS language.
// No user-controlled path is interpolated into the command. Fail closed on unfamiliar ACLs.
const checkWindows = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$user = $identity.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
$paths = $env:DSH_CHECK_PATHS.Split([char]10)
if ($env:DSH_INITIALIZE_PRIVATE -eq '1') {
  $policy = [System.Security.AccessControl.DirectorySecurity]::new()
  $policy.SetOwner($identity)
  $policy.SetAccessRuleProtection($true,$false)
  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
  $policy.AddAccessRule($rule)
  $null = [IO.Directory]::CreateDirectory($paths[0],$policy)
}
foreach ($path in $paths) {
  $attributes = [IO.File]::GetAttributes($path)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { exit 11 }
  if ($attributes -band [IO.FileAttributes]::Directory) {
    $acl = [IO.Directory]::GetAccessControl($path)
  } else {
    $acl = [IO.File]::GetAccessControl($path)
  }
  $owner = $acl.GetOwner($sid).Value
  if ($owner -ne $user -and ($path -eq $paths[0] -or $owner -notin $trusted)) { exit 12 }
  $rights = 0
  foreach ($ace in $acl.GetAccessRules($true, $true, $sid)) {
    if ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -notin $trusted) { exit 13 }
    if ($ace.IdentityReference.Value -eq $user) { $rights = $rights -bor [int]$ace.FileSystemRights }
  }
  $full = [int][Security.AccessControl.FileSystemRights]::FullControl
  if (($rights -band $full) -ne $full) { exit 14 }
}
`

function windowsAccess(paths: string[], initialize: boolean): void {
  const system = process.env.SystemRoot
  if (!system || paths.some(path => path.includes('\n'))) rejectHome()
  try {
    const script = Buffer.from(checkWindows, 'utf16le').toString('base64')
    execFileSync(join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script], {
      env: { SystemRoot: system, DSH_CHECK_PATHS: paths.join('\n'), DSH_INITIALIZE_PRIVATE: initialize ? '1' : '0' },
      stdio: 'ignore', timeout: 10_000, windowsHide: true,
    })
  } catch (error) {
    const status = error instanceof Error && 'status' in error ? String(error.status) : 'unavailable'
    throw new Error(`dsh: DSH_HOME private ACL check failed (${status}); require current-user ownership and private FullControl`)
  }
}

function rejectHome(): never {
  throw new Error('dsh: headless requires an existing private DSH_HOME owned and fully controlled by the current user')
}

function checkParents(directory: string, uid: number): void {
  for (let path = directory; ; path = dirname(path)) {
    const parent = lstatSync(path)
    // Sticky system temp directories protect entries owned by the caller.
    if ((parent.uid !== 0 && parent.uid !== uid) || ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) rejectHome()
    if (path === dirname(path)) return
  }
}

/**
 * Require private ownership before a local task can trust the instance. Only the default home may be created.
 * @param home - resolved absolute instance root.
 * @param initialize - whether the launcher selected the default root.
 */
export function assertPrivateHome(home: string, initialize: boolean): void {
  const uid = process.geteuid?.()
  if (uid !== undefined) checkParents(realpathSync(dirname(home)), uid)
  if (initialize && !lstatSync(home, { throwIfNoEntry: false })) {
    if (process.platform === 'win32') windowsAccess([home], true)
    else mkdirSync(home, { mode: 0o700 })
  }
  const root = lstatSync(home, { throwIfNoEntry: false })
  if (!root?.isDirectory()) rejectHome()
  const paths = [home]
  const check = (path: string, directory: boolean): void => {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return
    if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) rejectHome()
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o022) !== 0)) rejectHome()
    paths.push(path)
  }
  if (uid !== undefined && (root.uid !== uid || (root.mode & 0o777) !== 0o700)) rejectHome()
  for (const dir of ['profiles', 'profiles/headless', 'runtime', 'sessions', 'session-query', 'auth', 'storages']) {
    check(join(home, dir), true)
  }
  for (const name of ['.env', '.credentials.yaml', 'settings.yaml', 'cordis.patch.yml', 'profiles/headless/package.json', 'profiles/headless/cordis.patch.yml', 'profiles/headless/cordis.yml']) {
    check(join(home, name), false)
  }
  if (process.platform === 'win32') {
    windowsAccess(paths, false)
  } else {
    if (uid === undefined || process.getuid?.() !== uid) rejectHome()
    // On Darwin an extended ACL can grant access beyond the owner mode bits.
    if (process.platform === 'darwin' && /\b\d+: .* allow /u.test(execFileSync('/bin/ls', ['-lde', ...paths], { encoding: 'utf8' }))) rejectHome()
    accessSync(home, constants.R_OK | constants.W_OK | constants.X_OK)
  }
}
