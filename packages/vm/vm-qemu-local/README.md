# dsh-vm-qemu-local

English | [中文](README.zh.md)

Local micro-VM execution-world seed: boots a QEMU `pc`-machine guest that owns its kernel, root filesystem, and process space, and has no network device by construction. The host plans the QEMU command line, meets the guest agent over an ISA-serial control channel speaking a versioned length-prefixed JSON protocol, and supervises the child process lifecycle.

## What this package provides

- `probeWorld(options)` — environment facts (QEMU binary version, effective acceleration, staged assets, sandbox availability) without booting anything.
- `ensureAssets(options)` — materialize the boot assets from the pinned release when they are missing (see the Assets section).
- `packHostWorkspace(root, options?)` / `scanHostWorkspace(root)` — walk the anchored host directory into one v0 workspace tar (deterministic order, files and directories only, symlinks skipped and counted) or just its byte sum; the bound (`maxBytes`, env `$DSH_VM_IMPORT_MAX_BYTES`, default 256 MiB) fails closed with both sizes named. `importMemoryMiB(payloadBytes, configured)` pairs guest memory with the payload.
- `openWorld(options)` — boot one world and complete the protocol handshake; returns a `WorldHandle` with `descriptor`, `exit`, `ping(timeoutMs)`, `exec`, `spawn`, `fs`, and `destroy()`.
- `QemuLocalWorld` — the same world as a Cordis plugin service on `ctx.vm` (`@deepseek-ai/dsh-vm`'s seam): it boots from plugin config, settles before the service is visible, and destroys the world on disposal. The neutral exec/fs/egress vocabulary lives in `@deepseek-ai/dsh-vm`; this package re-exports it.
- Exec operations — `exec(argv, options)` runs one guest process to completion and collects bounded stdout/stderr; `spawn(argv, options)` returns a streaming handle with `writeStdin`, `closeStdin`, `signal`, `onOutput`, and `exit`. Options cover `env` (full replacement), `cwd`, `pty` (pipes otherwise), `stdin`, `timeoutMs`, and `maxOutputBytes`.
- Filesystem operations — `world.fs` exposes the eight-op set (`readFile`, `writeFile`, `stat`, `list`, `mkdir`, `unlink`, `rmdir`, `rename`) with guest errnos mapped to Node-style codes (`GuestFsError`).
- Workspace data plane — `openWorld({ workspace: { import: tar } })` stages a snapshot image; `world.workspace.import()` unpacks it into the guest's `/workspace`, `world.workspace.export()` packs that directory back into a tar on the host, and `diffWorkspaceTars`/`applyWorkspaceDiff` derive and apply file diffs. Bulk payloads ride two virtio-blk images (measured tens of MiB/s under TCG), not the control UART. As a plugin (`QemuLocalWorld`), a non-blank `$DSH_VM_HOST_WORKSPACE_ROOT` (or `workspaceImport.root`; `'off'` disables) imports that host directory into `/workspace` at boot — packed, bounded, unpacked before the world settles, with guest memory scaled to the payload; v0 semantics are one import per boot and no mid-session propagation.
- Guest egress surface — `openWorld({ egress: 'ask' })` (config `egress` on the plugin, default `'deny'`) opens the world's guest-visible proxy: an exec carrying `origin` (see `ExecOptions`) gets its own SOCKS5 listener on the guest loopback, advertised to the child as `ALL_PROXY`/`all_proxy` (`socks5h://127.0.0.1:<port>`), and every CONNECT asks the host as `egress.open {id, host, port, origin}`. The host consults the approver registered under that origin (`world.egress.register(origin, approver)`; the `@deepseek-ai/dsh-subprocess-vm` provider binds approval cards there), answers `egress.opened`/`egress.denied`, and relays bytes both ways as base64 `egress.write`/`egress.data` until `egress.end`/`egress.close`. With no registered approver — or in `'deny'` mode — every dial denies (`EgressDeniedError`); deny is the default, not an opt-in. The direct host API `world.egress.open(host, port, origin?)` follows the same gate. Once the approver allows a dial, the process's outbound policy (`@deepseek-ai/dsh-http-proxy`) judges it as `{ kind: 'dial', host, port }`, scoped to the run that relays it: a denial is the same `EgressDeniedError` with the policy's reason as its `detail`, and opens no socket; with no policy set nothing is asked.
- Sandbox hardening — when the assets hold `qemu-wrap` (built on Linux with a C compiler), `openWorld` supervises QEMU through it: a Landlock ruleset that makes the whole filesystem read-only except one scratch directory, rlimits, and a uid drop to 65534 on root hosts (`descriptor.hostHardened`).
- Frame codec (`encodeFrame`, `FrameReader`), protocol constants (`PROTOCOL_VERSION`), and the QEMU argv planner (`buildQemuArgv`) as public API for reuse by later providers.

```ts
import { openWorld, packWorkspaceTar } from '@deepseek-ai/dsh-vm-qemu-local'

const snapshot = packWorkspaceTar([{ path: 'notes/a.txt', kind: 'file', data: Buffer.from('hello') }])
const world = await openWorld({ workspace: { import: snapshot } }) // boots with the data plane attached
await world.ping()                         // round-trips the guest agent
const result = await world.exec(['/bin/echo', 'hi'], { cwd: '/tmp' })
const handle = await world.spawn(['/bin/sh'], { pty: true })
handle.writeStdin('echo pty\n')
await handle.exit                          // { code, signal }
await world.workspace.import()             // unpacks the staged snapshot into /workspace
const exported = await world.workspace.export()  // { tar, bytes }: the current /workspace tree
await world.fs.writeFile('/tmp/note', 'guest-visible')
world.egress.register('origin-1', async (request) => request.host === 'example.com') // the approval source
const relay = await world.egress.open('example.com', 443, 'origin-1') // approved: bytes relay both ways
await world.destroy()                      // 'clean' (guest poweroff) or 'killed' (SIGKILL fallback)
```

## Assets

`openWorld` needs `vmlinuz-virt` and `initramfs.cpio.gz` in the assets directory (default `.cache/assets` inside this package; override with `options.assetsDir`). Build them with:

```sh
# one-time toolchain prerequisites
rustup target add x86_64-unknown-linux-musl   # Rust musl target (guest agent)
sudo apt-get install musl-tools cpio          # linker + initramfs packer (or your distro's equivalent)
cc --version                                  # optional: builds qemu-wrap; without it openWorld reports sandboxed: false

# the build (either form)
pnpm --filter @deepseek-ai/dsh-vm-qemu-local assets:build
bash packages/vm/vm-qemu-local/assets/build-rootfs.sh          # direct form; accepts an output dir argument
```

The build refuses to start when `cargo` is missing and names the missing tool on stdout; it never runs at app boot. Rebuilds are incremental: pinned Alpine inputs stay cached under `.cache/downloads/` (drop the pinned files there for offline rebuilds — digests still enforced), `cargo` reuses its target dir, and unchanged output is left in place. The CI lane `VM Assets Build` (`.github/workflows/vm-assets-build.yml`) runs the same build on VM-package changes and re-verifies the marker; it never publishes anything.

Assets build locally — nothing is downloaded at runtime. `ensureAssets` reports `present` when the built boot assets exist and their `assets-source.sha256` marker (written by the build, digesting the build scripts, the guest manifest, and the guest sources — mirrored by `computeAssetsSourceDigest`) still matches the current sources, so unchanged builds are reused across versions; missing assets report `unavailable` and changed sources report `stale`, each carrying the build command as the remedy. Building is the user's explicit call — `pnpm --filter @deepseek-ai/dsh-vm-qemu-local assets:build`, which needs a Rust toolchain with the `x86_64-unknown-linux-musl` target — and the sandbox stays optional: without it a stored `vm` preference degrades to the `local` family with one notice line (see `dsh-app-boot`'s `applyExecWorldBootEnv`); `probeWorld` itself stays a pure sync probe.

The script downloads the pinned Alpine 3.20.3 minirootfs and the pinned `linux-virt` kernel apk (digest-enforced; the apk carries the kernel and its `virtio_blk` module as one vermagic-matched pair, because block drivers are modules in the virt kernel), plus the pinned `bash` apk chain (`bash` → `libreadline.so.8` → `libncursesw.so.6`, with terminfo-base; the shell tools compose `bash -c` and persistent interactive bash over the world's subprocess seam, and busybox has no bash applet), compiles the static musl guest agent (`guest/`) together with the in-guest Landlock confinement wrapper, and packs the initramfs with the agent as `/init`, the wrapper as `/bin/dsh-vm-confine`, the module under `/lib/modules`, and the bash payload. Without the assets or a working QEMU binary, `openWorld` fails closed (`AssetsMissingError`, `QemuSpawnError`) and the e2e suites self-skip.

## In-guest confinement backend

At boot the agent runs a functional Landlock probe — it spawns `/proc/self/exe --landlock-probe`, which builds and enforces a maximal ruleset in that short-lived process, because actually restricting is the only honest signal — and announces the `landlock` capability in `welcome`/`announce` when it passes; the world descriptor surfaces the fact as `guestConfinement: 'landlock'` (`'none'` otherwise, and the sandbox capability fails its confined modes closed). The wrapper binary applies the same semantics per exec: read-only roots grant execute/read, read-write roots grant every access the guest kernel's ABI can govern (the pinned 6.6 `virt` kernel enables `CONFIG_SECURITY_LANDLOCK=y` and tops out at ABI 3), a non-directory grant keeps only the file-compatible bits (how the `/dev/null` grant works), and an unopenable grant root fails closed. `@deepseek-ai/dsh-sandbox-vm` composes it as the `ctx.sandbox` confined modes.

## Control protocol (v3)

- **Transport:** host unix socket ⇄ QEMU chardev ⇄ guest `/dev/ttyS1` (raw termios). ttyS0 carries the guest console into a log file.
- **Framing:** 4-byte big-endian length + UTF-8 JSON; payloads above 1 MiB are rejected by both sides.
- **Messages:** the guest beacons `announce {v, caps, agent}` every 500 ms until its first decoded frame; the host waits for a beacon before sending `hello {v, caps}`; the guest answers `welcome {v, caps, agent}`, or `error {code:"version", minV, maxV}` and powers off on a version it does not speak. `ping`/`pong` echo a number; `shutdown` powers the guest off.
- **Exec ops:** `exec {id, argv, env?, cwd?, pty?, origin?}` starts a process (answered by `exec.started {id, pid}` or `exec.err {id, message}`); output streams as `exec.out {id, s: 'o'|'e', d}` base64 chunks; `exec.stdin`/`exec.stdin.close` feed and close stdin; `exec.signal {id, sig}` delivers a signal (answered by `exec.acked`); `exec.exit {id, code, sig?}` closes one exec and is only emitted after its last output frame.
- **Fs ops:** `fs {id, op, ...}` runs one of `read|write|stat|list|mkdir|unlink|rmdir|rename` (op fields travel flat in the message); the guest answers `fs.ok {id, d?|entries?|st?}` or `fs.err {id, errno, message}`.
- **Workspace ops:** `workspace.import {id}` unpacks the staged import image into `/workspace` (clean-slate replace) and `workspace.export {id}` packs `/workspace` into the export image and flushes it; each is answered exactly once by `workspace.ok {id, bytes}` or `workspace.err {id, message}` — `busy` while another transfer runs. Payloads stream through busybox tar between the images (`/dev/vda` read-only import, `/dev/vdb` export) at virtio-blk speed; both images share one layout: a 4096-byte `DSHWSI01` header (magic, payload length) before the tar.
- **Egress ops:** an origin-tagged exec's SOCKS5 listener asks with `egress.open {id, host, port, origin?}` (guest-assigned id); the host answers `egress.opened {id}` or `egress.denied {id, code}`, streams remote bytes as `egress.data {id, d}`, and settles with `egress.end {id}` (remote EOF) or `egress.close {id}` (teardown); the guest streams client bytes as `egress.write {id, d}` and reports client teardown with `egress.close {id}`. Guest writes never block the control loop (a writer thread per stream).
- **Binary payloads** (`d` fields) are base64 so frames stay valid UTF-8; stream chunks carry 32 KiB decoded, and fs transfers cap at 512 KiB.
- **Beacon rationale:** bytes the host writes before the guest agent opened the port are lost to the UART FIFO, so the guest — not the host — signals when the request path is safe. A serial hangup ends one serving stint; the agent reopens the port and keeps beacons until reconnected.

## Security posture

- **No network device by construction:** `buildQemuArgv` never emits `-netdev`, `-nic`, or `-net`; the guest has no NIC to speak of (asserted by unit test, and the guest sees only `lo` in `/sys/class/net`).
- **Host defense-in-depth (`qemu-wrap`):** a small C wrapper stages around QEMU when present: rlimits (CPU 3600 s, 8 GiB address space, 1024 fds, 256 processes, 1 GiB per file), a Landlock ruleset granting read+execute on the whole tree and every write right to exactly one scratch directory (`/dev/kvm` additionally read-write when present), and — on root hosts — a supplementary-group-clearing uid drop to 65534:65534. On root hosts the boot assets are copied into the chowned scratch directory first, because the dropped uid cannot traverse arbitrary host paths (a workspace under `/root`, say). Landlock is mandatory in the wrapper: a kernel that refuses the ruleset fails the boot rather than running an unconfined child.
- **Egress is a host decision:** the guest has no network device — the SOCKS5 listener binds the guest loopback only, which the agent brings up itself — so outbound access exists only through the relay, and every dial carries the requesting exec's origin token to an approval source the composition registered; deny is the default, not an opt-in.
- **The data plane adds storage, never networking:** the workspace pair rides two `virtio-blk` drives — the import image attached read-only, the export image writable only inside the wrapper's scratch directory — under the same rlimits, Landlock policy, and uid drop as the rest of the child. Bulk transfer is explicit (stage-before-boot import, export-on-request), not a shared filesystem, so the isolation boundary stays auditable; a 9p share was rejected for exactly that reason (a host-side 9p server is a mediation surface this design does not need).
- The QEMU process is an ordinary child of the host process — never a daemon — and dies with it.
- `destroy()` always ends in an observed child exit and removes the run directory; every `openWorld` failure path kills the child.

## Measured behavior

- **Exec latency (T2):** 100× `exec /bin/true` on TCG measured p50 ≈ 15 ms, p95 ≈ 21 ms (budgets 50/150 ms).
- **Exec semantics (T3):** argv/env/cwd/exit codes, separate stdout/stderr streaming, pty echo and interactive exit, and a 10 MiB stdout transfer all hold; output never truncates across the exit frame.
- **Bulk throughput ceiling:** the emulated control UART moves ≈ 0.2 MiB/s under TCG, so the 10 MiB transfer takes ≈ 50 s — the plan's 5 s pass line is enforced only on accelerated (KVM) lanes and the deviation is recorded here; a dedicated data-plane channel is the planned fix.
- **Fs semantics matrix (T4):** the eight ops match the host reference on the same tree, error codes included (`ENOENT`, `ENOTEMPTY` parity); a 1000-file write+readback cycle round-trips byte-exact in ≈ 6.8 s (≈ 3.7 s write, ≈ 3.1 s read) under TCG with the sandbox active.
- **Guest isolation (T5):** the guest root is exactly the pinned minirootfs layout plus agent mounts, userland shows only `/init` and the probe itself (kernel threads aside), `/sys/class/net` lists only `lo`, and guest writes never reach the host filesystem.
- **Egress dual mode (T6):** without a registered approval source every dial denies; an approving source dials the target and relays bytes both ways (proven against a local mock TCP server in the unit suite).
- **Guest egress relay (M8):** through the SOCKS5 surface a small round trip (4 B out, 9 B back) measures ≈ 21–25 ms, and a 64 KiB bidirectional transfer ≈ 0.02 MiB/s over the control UART — API-call-scale traffic, not bulk; evidence in `packages/vm/subprocess-vm/tests/egress.e2e.ts` and [MEASUREMENTS.md](MEASUREMENTS.md).
- **Host defense-in-depth (T7):** with the wrapper staged and a root host, the supervised child runs as uid 65534 (`/proc/<pid>/status` asserted), a root-only canary outside the scratch directory reads `EACCES`, and writes outside the scratch directory are denied while the world stays fully operational.
- **Real workloads (T8):** under TCG, sha256 over 20 MiB runs ≈ 31 MiB/s and tar+gzip over 100 MiB ≈ 14 MiB/s — ≈ 10–12× the host baseline; control-protocol fs throughput sampled at ≈ 0.05 MiB/s write / 0.2 MiB/s read in 64 KiB chunks (the UART ceiling measured from the fs API).
- **Workspace data plane (M5):** virtio-blk bulk transfer measures import ≈ 27–39 MiB/s and export ≈ 4 MiB/s (10 MiB sample) to ≈ 22 MiB/s (100 MiB sample, amortizing tar+fsync) under TCG — two orders of magnitude over the control UART; evidence in `tests/workspace.e2e.ts`.
- **Repeatability (T10):** three consecutive boots spread ≤ 2.5 % of the median ready time (line ±20 %), and 100 fs write+read pairs drift the QEMU RSS by 0.5 % (line <10 %).
- Full tables, host baselines, and methodology: [MEASUREMENTS.md](MEASUREMENTS.md).

## Known Limitations and Deferred Work

- **Bulk transfers over the control UART remain slow by design** — measured ≈ 0.2 MiB/s under TCG for exec output and fs reads (fs writes ≈ 0.05 MiB/s; see [MEASUREMENTS.md](MEASUREMENTS.md)); bulk payloads now belong on the workspace data plane (`world.workspace`), which moves tens of MiB/s. Exec stdout/stderr still stream over the control channel.
- **Workspace snapshots are v0-plain** — deterministic ustar with files and directories only; symlinks, hardlinks, permissions beyond 0755/0644, and mtimes are not carried (imported files get fixed defaults). Guest-side incremental export (manifest-based diffs) is deferred; the host derives diffs from full exports.
- **One import payload per boot, one transfer at a time** — the import image is staged before spawn and is immutable for the boot; re-importing mid-session requires a new boot, so host-side edits after launch never propagate into a running world. Concurrent transfers answer `busy`.
- **Workspace size is bounded by guest RAM** — `/workspace` lives in the guest's ramfs root; a 100 MiB payload needs a raised `memoryMiB` (the e2e suite uses 512) and the export image caps at 1 GiB by default (`exportCapacityBytes`), matching the wrapper's per-file rlimit.
- **`pc` machine, not `microvm`** — the `microvm` machine routes only its first ISA serial, so it cannot host the ttyS1 control channel; revisiting microvm is deferred with the measurements in the [seed decision](../../../.agents/notes/implemented/architecture/2026-11-01-vm-execution-world-qemu-local-seed.md). virtio-serial's port cdev stayed ENXIO on the previous 6.6.49 kernel pin; the current 6.6.142 pin builds `VIRTIO_CONSOLE` in, so that channel is worth a re-measure before the next control-plane change.
- **Assets are built-not-vendored in the repository** — CI lanes without QEMU or the Rust musl toolchain run no VM tests (suites self-skip); the kernel pin lives in the versioned `linux-virt` apk URL, which upstream supersedes — a build against a purged URL needs a repin. Runtime distribution comes from the pinned GitHub release via `ensureAssets`; rebuilding that release is the `VM Assets Release` workflow's job.
- **Single control channel** — exec streams, fs round trips, and lifecycle share one multiplexed connection; ids disambiguate concurrent ops, but control traffic still competes with workspace-op replies (the payloads themselves do not).
- **No pty resize or window events** — the initial `rows`/`cols` stand for the exec's lifetime; resize ops arrive with the interactive-session work.
- **pty merges stderr into stdout** — a pty owns one stream, so `exec.out` labels all pty output `s: 'o'`.
- **Env is replaced, not merged** — an explicit `env` fully replaces the guest default (`PATH`, `HOME=/`, `TERM=dumb`); omit it to keep the default.
- **fs payload caps** — `readFile` and `writeFile` cap at 512 KiB per call (`EFBIG` beyond); larger data belongs on the workspace data plane.
- **Egress relays over the control UART** — the SOCKS5 surface moves ≈ 0.02 MiB/s bidirectional (small round trips ≈ 23 ms); it serves API-call-scale traffic, and bulk downloads belong on the workspace data plane plus an explicit export. A dedicated egress data channel is deferred with the M5 bulk findings.
- **A stalled SOCKS client grows guest memory** — per-stream writer inboxes are unbounded; the host never blocks, but a client that stops reading while data flows buffers in the guest until its exec budget kills it.
- **Sandboxed worlds prefer TCG** — the dropped uid 65534 usually cannot open `/dev/kvm` (0660 root:kvm), so `auto` acceleration stays on TCG under the wrapper; an explicit `accel: 'kvm'` is honored and fails loudly where DAC denies.
- **Root hosts pay a boot-asset copy** — sandboxed boots copy kernel+initrd (≈ 14 MiB) into the scratch directory per world; measurable but small next to the ≈ 3 s boot.
- **Wrapper is Linux-only** — `qemu-wrap` builds and applies only on Linux with a C compiler; other platforms report `hostHardened: false` and spawn QEMU directly.
