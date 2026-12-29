# Agent Note: Desktop terminal command management

Status: implemented

English | [中文](2026-12-29-desktop-cli-command-management.zh.md)

## Problem

The desktop application ships the complete `dsh` CLI and the Node runtime inside its installed resources, but a user who wants `dsh` in a terminal had to install the CLI package separately with a system Node. The Linux AppImage mounts its resources only while the application runs, so a launcher pointing into the mounted tree stops working once the desktop application closes. Each platform registers terminal commands differently, and a registration that edits shell startup files, replaces another installation's command or outlives the application uninstall is a liability the product decision rules out.

## Decision

The application menu's **Manage dsh command…** entry, below **Install update…**, drives [one dialog flow](../../../../apps/desktop/src/command-management.ts) over a platform adapter that [fixes every location from the running installation](../../../../apps/desktop/src/command-native.ts). The launcher runs the bundled CLI entry through the installed Electron executable in Node mode, the same way the [desktop shell](../architecture/2026-09-24-desktop-shell-lifecycle.md) starts its owned Host, so it never needs a system Node and works with the application closed:

- Linux: `~/.local/bin/dsh` is a Bash script. An AppImage installation re-mounts the image privately per invocation through `--appimage-mount`, `setsid` and `setpriv --pdeathsig`, so the mount ends with the CLI; an unpacked directory build runs its executable directly.
- macOS: `/usr/local/bin/dsh` is an `sh` script. When the directory is not writable, the identical operation reruns under administrator authorization through `osascript` and the Node-mode worker `lib/command-manager-entry.js`, whose targets are fixed and validated before elevation.
- Windows: `%LOCALAPPDATA%\Harniverse\bin\dsh.cmd` is registered by a PowerShell script that prepends the directory to the per-user `PATH`, preserves every other entry, records ownership in `HKCU\Software\KeepLost\Harniverse\Command` and broadcasts the environment change.

The [file transaction](../../../../apps/desktop/src/command-installation.ts) records ownership beside the launcher, backs up a replaced foreign command, restores it byte for byte on removal by moving the backup into place (so a symbolic-link command keeps its identity on macOS, where `link(2)` follows symbolic links), and binds every decision to the inspected fingerprint: a changed launcher or `PATH` is reported, never overwritten. The dialog shows the status (not installed, installed, broken, another installation), the command path, the bundled dsh version and the terminal's current resolution, and asks before replacing a command the terminal relies on. The terminal lookup runs in the user's login shell with Desktop-held credentials removed. No shell startup file is edited and no command is registered automatically. The shipped behavior is documented in the [desktop README](../../../../apps/desktop/README.md#terminal-command-reference).

## Alternatives considered

- **Ship a launcher inside the sealed runtime, as upstream does.** Upstream's `dsh.cmd` lives in the installed resources. Harniverse's sealed inventory lists every packaged file with its digest, so a generated launcher would have to be written outside the inventory or change packaging; the per-user locations keep the sealed tree untouched and work for per-machine installs too.
- **Point the Linux launcher at the running AppImage mount.** The mount disappears with the desktop process. Re-mounting per invocation is the only way to reuse the bundled runtime after the application closes without a new package format.
- **Edit shell startup files to add `~/.local/bin` to `PATH`.** Ruled out by the product decision; the dialog states the hint instead.
- **A renderer dialog.** Native message boxes already own every other shell decision (quit, updates, recovery) and keep renderer authority at zero; the renderer cannot supply paths or commands.
- **System-wide installation.** `/usr/local/bin` is the only privileged location and only on macOS; Linux and Windows stay per-user.
- **An NSIS uninstall hook that removes the Windows registration.** Upstream ships one. Harniverse's packaging has no custom installer scripts, and adding one only for this feature widens the installer surface; users remove the registration through the dialog first, as on macOS.

## Consequences

The command reuses the bundled runtime and keeps working after the application closes. Moving the AppImage or the application, or installing elsewhere, requires **Repair**; an in-place Linux update does not. Uninstalling leaves the Windows per-user `PATH` entry and launcher, and the macOS launcher, in place until the user removes them through the dialog. AppImage launches from the command need FUSE and util-linux; a user whose AppImage runs only with `APPIMAGE_EXTRACT_AND_RUN` cannot use the command until FUSE is available. The registration does not follow application updates automatically and ships no auto-repair on launch, by decision.

## Verification

Unit tests cover the status and decision logic, the generated scripts and dialogs (pinned under `apps/desktop/tests/expected/` with English and Chinese variants), the file transaction under injected faults, the dialog flow, the native adapter behind a replaced child-process boundary, the worker through a real Node spawn, and the menu wiring; the AppImage launcher executes against a fake image. The suites run on Linux, Windows and macOS runners: POSIX-only behaviors (login-shell lookup, file modes, elevation, the superuser refusal) are skipped on Windows with that reason, Windows-only behaviors (the tray-owned menu, a failing registration script) are asserted only there, and the worker spawn expects the superuser refusal, a successful installation or the unsupported-platform refusal by host. Real administrator authorization, the Windows registry script and a real AppImage mount remain platform exercises that CI cannot run.
