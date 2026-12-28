import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

/**
 * Give a new, empty test directory a private inheritable DACL independent of the runner's TEMP ACL.
 * @param home - test-owned temporary directory.
 */
export function privateTestHome(home: string): void {
  if (process.platform !== 'win32') return
  const command = `
    $ErrorActionPreference = 'Stop'
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [System.Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true,$false)
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule)
    [IO.Directory]::SetAccessControl($env:DSH_TEST_DIRECTORY,$acl)
  `
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
  execFileSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    env: { ...process.env, DSH_TEST_DIRECTORY: home }, timeout: 15_000,
  })
}
