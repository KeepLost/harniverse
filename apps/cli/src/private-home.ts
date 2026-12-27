/** Local instance admission before loading a profile's environment or executable configuration. */
import { execFileSync } from 'node:child_process'
import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Use the process token and security identifiers, independent of account spelling and OS language.
// No user-controlled path is interpolated into the command. Fail closed on unfamiliar ACLs.
const checkWindows = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($user, 'S-1-5-18', 'S-1-5-32-544')
$paths = ConvertFrom-Json -InputObject $env:DSH_CHECK_PATHS
foreach ($path in $paths) {
  $item = Get-Item -LiteralPath $path -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  $acl = Get-Acl -LiteralPath $path
  if ($acl.GetOwner($sid).Value -ne $user) { exit 1 }
  $rights = 0
  foreach ($ace in $acl.GetAccessRules($true, $true, $sid)) {
    if ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    if ($ace.AccessControlType -ne 'Allow' -or $ace.IdentityReference.Value -notin $trusted) { exit 1 }
    if ($ace.IdentityReference.Value -eq $user) { $rights = $rights -bor $ace.FileSystemRights.value__ }
  }
  $full = [int][Security.AccessControl.FileSystemRights]::FullControl
  if (($rights -band $full) -ne $full) { exit 1 }
}
`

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
  if (initialize && !lstatSync(home, { throwIfNoEntry: false })) mkdirSync(home, { mode: 0o700 })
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
    const system = process.env.SystemRoot
    if (!system) rejectHome()
    try {
      execFileSync(join(system, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', checkWindows], {
        env: { ...process.env, DSH_CHECK_PATHS: JSON.stringify(paths) }, stdio: 'ignore', timeout: 10_000, windowsHide: true,
      })
    } catch {
      // The ACL checker may have failed to start or refused the directory.
      rejectHome()
    }
  } else {
    if (uid === undefined || process.getuid?.() !== uid) rejectHome()
    // On Darwin an extended ACL can grant access beyond the owner mode bits.
    if (process.platform === 'darwin' && /\b\d+: .* allow /u.test(execFileSync('/bin/ls', ['-lde', ...paths], { encoding: 'utf8' }))) rejectHome()
    accessSync(home, constants.R_OK | constants.W_OK | constants.X_OK)
  }
}
