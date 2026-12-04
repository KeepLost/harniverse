/** System OpenSSH transport: one multiplexing master process carries every operation of a connection. */
import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server, Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { pipeline } from 'node:stream/promises'
import { RemoteHostSshError, isRecord, validPort, validText } from './errors.ts'
import type { Config, RemoteHostSshAuthentication, RemoteHostSshConfig, RemoteHostSshConnection, RemoteHostSshExecResult, RemoteHostSshForward, RemoteHostSshForwardOptions, RemoteHostSshReverseConfig, RemoteHostSshTarget } from './types.ts'

const READINESS_POLL_MS = 20
/** A server that prohibits forwarding refuses the channel within one round trip; a working one stays open. */
const FORWARD_PROBE_MS = 500
const STOP_GRACE_MS = 5_000
const READ_WATCH_MS = 25

type Run = { code: number | null; stdout: Buffer; stderr: Buffer }
/** Bounds of one client process; `limit` caps its captured output. */
type Bound = { input?: Buffer; signal: AbortSignal | undefined; timeout: number; limit: number }
/** An SSH endpoint together with the jump host the system client may reach it through. */
type Route = RemoteHostSshTarget & Pick<RemoteHostSshConfig, 'proxyJump'>
/** A started process and the settlement of its end. */
type Started = { child: ChildProcess; exited: Promise<void>; running(): boolean }
type Streams = { stdin: NonNullable<ChildProcess['stdin']>; stdout: NonNullable<ChildProcess['stdout']>; stderr: NonNullable<ChildProcess['stderr']> }

/** Quote one text as a single POSIX shell word, as a proxy command runs through a shell. */
function shellWord(text: string): string { return `'${text.replaceAll("'", '\'\\\'\'')}'` }

/** Quote one argument of an SFTP batch. */
function batchWord(text: string): string { return `"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"` }

/** OpenSSH SHA256 fingerprints of the host keys an accepted connection recorded. */
function accepted(knownHosts: string): string[] {
  return knownHosts.split('\n').flatMap((line) => {
    const blob = line.trim().split(/\s+/u)[2]
    if (blob === undefined) return []
    const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64')
    return [`SHA256:${digest.replace(/=+$/, '')}`]
  })
}

/** Whether two OpenSSH SHA256 fingerprints name the same host key. */
function sameKey(left: string, right: string): boolean {
  return timingSafeEqual(Buffer.from(left.slice(7), 'base64'), Buffer.from(right.slice(7), 'base64'))
}

/** An environment whose password prompts are answered through the standard input.
 * With a display set, OpenSSH asks a graphical program that a service host does not have.
 */
function quietEnvironment(): NodeJS.ProcessEnv {
  const { DISPLAY: _display, ...environment } = process.env
  return { ...environment, SSH_ASKPASS_REQUIRE: 'never' }
}

/** The standard pipes of a started client. */
function streams(child: ChildProcess): Streams {
  const { stdin, stdout, stderr } = child
  /* v8 ignore next -- a client started with piped standard streams owns all three. */
  if (stdin === null || stdout === null || stderr === null) throw new RemoteHostSshError('OPERATION_FAILED')
  return { stdin, stdout, stderr }
}

/** Bind the loopback once to learn a free ephemeral port for the master's listener. */
async function ephemeralPort(): Promise<number> {
  const server = createServer()
  server.listen({ host: '127.0.0.1', port: 0 })
  /* v8 ignore next -- the loopback answers every request for an ephemeral port. */
  await once(server, 'listening').catch(() => { throw new RemoteHostSshError('OPERATION_FAILED') })
  const address = server.address()
  /* v8 ignore next -- a listening TCP server reports a numeric port. */
  if (address === null || typeof address === 'string') throw new RemoteHostSshError('OPERATION_FAILED')
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return address.port
}

/** The jump hop dials through the operator's own client configuration; the target hop never reads one. */
function proxyCommand(jump: string): string {
  return `ssh -F ${shellWord(join(homedir(), '.ssh', 'config'))} -W '[%h]:%p' -- ${shellWord(jump)}`
}

/** Internal connection implementation; consumers receive RemoteHostSshConnection. */
export class OpenSshTransport implements RemoteHostSshConnection {
  private readonly lifetime = new AbortController()
  readonly signal = this.lifetime.signal
  readonly closed: Promise<void>
  private readonly processes = new Map<ChildProcess, Promise<void>>()
  private readonly servers = new Set<Server>()
  private readonly sockets = new Set<Socket>()
  private readonly reverses = new Set<number>()
  private directory = ''
  private destination = ''
  private port = 22
  private master: Started | undefined
  private login: string[] = []
  private forwardingRefused = false

  /** @param limits - Bounds validated by the mounting service. */
  constructor(private readonly limits: Required<Config>) {
    this.closed = new Promise<void>((resolve) => {
      this.signal.addEventListener('abort', () => { void this.drain().then(() => { resolve() }) }, { once: true })
    })
  }

  /** Establish the master connection and compare the accepted key with the pin before any operation runs.
   * @param config - Validated SSH endpoint and optional jump host.
   * @param auth - Explicit key or agent credentials.
   * @param pin - Approved fingerprint, or undefined to accept this attempt's key.
   * @param signal - Establishment cancellation.
   * @returns observed fingerprint after authentication.
   */
  async connect(config: Route, auth: RemoteHostSshAuthentication, pin: string | undefined, signal?: AbortSignal): Promise<string> {
    try {
      /* v8 ignore next -- OpenSSH offers no multiplexing on Windows, so the transport is not mounted there. */
      if (process.platform === 'win32') throw new RemoteHostSshError('TRANSPORT_UNAVAILABLE')
      // The destination is one argument of every client: a leading dash would be read as an option.
      if (config.host.startsWith('-')) throw new RemoteHostSshError('INVALID_CONFIG')
      this.destination = `${config.username}@${config.host}`
      this.port = config.port ?? 22
      this.directory = await mkdtemp(join(tmpdir(), 'dsh-openssh-'))
      return await this.startMaster(config, await this.identity(auth), pin, signal)
    } catch (error) {
      // A failed establishment owns no usable transport; release it here so the
      // caller only awaits `closed` rather than disposing a rejected connection.
      await this.dispose()
      throw error
    }
  }

  /** Resolve the credentials into master options; key material lives only in this connection's private directory. */
  private async identity(auth: RemoteHostSshAuthentication): Promise<string[]> {
    if (auth.kind === 'password') throw new RemoteHostSshError('INVALID_CONFIG')
    if (auth.kind === 'agent') return ['-o', 'IdentityFile=none', '-o', `IdentityAgent=${auth.socket}`]
    const file = join(this.directory, 'identity')
    await writeFile(file, auth.privateKey, { mode: 0o600 })
    if (auth.passphrase !== undefined) await this.reveal(file, auth.passphrase)
    return ['-i', file, '-o', 'IdentitiesOnly=yes']
  }

  /** Strip the passphrase of one key copy through a pipe; the client cannot answer its prompt. */
  private async reveal(file: string, passphrase: string): Promise<void> {
    const { child, exited } = this.start('ssh-keygen', ['-p', '-f', file], ['pipe', 'pipe', 'pipe'], quietEnvironment())
    const spawn = { missing: false }
    child.once('error', () => { spawn.missing = true })
    const { stdin, stdout, stderr } = streams(child)
    // A refused passphrase ends the tool before it reads the rest of the prompt answers.
    /* v8 ignore next -- the remaining prompt answers are lost with it. */
    stdin.on('error', () => {})
    stdout.resume()
    stderr.resume()
    stdin.end(`${passphrase}\n\n\n`)
    await exited
    if (spawn.missing) throw new RemoteHostSshError('TRANSPORT_UNAVAILABLE')
    if (child.exitCode !== 0) throw new RemoteHostSshError('INVALID_CONFIG')
  }

  /** Start the multiplexing master, wait until it accepts clients, and verify the key it accepted.
   * @param config - Validated target and optional jump host.
   * @param options - Resolved credential options.
   * @param pin - Approved fingerprint, or undefined to accept this attempt's key.
   * @param signal - Establishment cancellation.
   * @returns the fingerprint the connection authenticated under.
   */
  private async startMaster(config: Route, options: string[], pin: string | undefined, signal?: AbortSignal): Promise<string> {
    const { directory } = this
    const session = ['-F', 'none', '-T', '-o', 'BatchMode=yes',
      '-o', `ConnectTimeout=${Math.max(1, Math.ceil(this.limits.connectTimeoutMs / 1000))}`,
      '-o', 'PreferredAuthentications=publickey', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no']
    const route = [...options,
      ...(config.proxyJump === undefined ? [] : ['-o', `ProxyCommand=${proxyCommand(config.proxyJump)}`]),
      '-p', String(this.port), '--', this.destination]
    const master = this.start('ssh', [
      '-N', ...session,
      // The key the server presents is recorded and compared with the pin before any operation runs under it.
      '-o', 'StrictHostKeyChecking=no', '-o', `UserKnownHostsFile=${join(directory, 'known_hosts')}`, '-o', 'UpdateHostKeys=no',
      '-o', 'ControlMaster=yes', '-o', `ControlPath=${join(directory, 'control')}`, '-o', 'ControlPersist=no',
      '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3', ...route,
    ], ['ignore', 'ignore', 'ignore'])
    // A client that logs in on its own trusts the verified key and nothing else.
    this.login = [...session, '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${join(directory, 'known_hosts')}`, ...route]
    this.master = master
    const spawn = { missing: false }
    master.child.once('error', () => { spawn.missing = true })
    // The master is the connection: once established, its exit is a lost connection.
    master.child.once('exit', () => { this.stop(new RemoteHostSshError('CONNECT_FAILED')) })
    // A missing binary reports itself instead of ever spawning.
    await once(master.child, 'spawn').catch(() => undefined)
    const deadline = Date.now() + this.limits.connectTimeoutMs
    while (true) {
      if (spawn.missing) throw new RemoteHostSshError('TRANSPORT_UNAVAILABLE')
      const { code } = await this.run('ssh', [...this.clientOptions(), '-O', 'check', '-p', String(this.port), '--', this.destination],
        { signal, timeout: Math.min(this.limits.operationTimeoutMs, Math.max(1, deadline - Date.now())), limit: Number.MAX_SAFE_INTEGER })
      if (code === 0) break
      await delay(READINESS_POLL_MS)
    }
    /* v8 ignore next -- a master that accepted a client recorded the key it accepted. */
    const keys = accepted(await readFile(join(directory, 'known_hosts'), 'utf8').catch(() => ''))
    const [observed] = keys
    if (observed === undefined || keys.some(key => !sameKey(key, observed)) || (pin !== undefined && !sameKey(observed, pin))) {
      throw new RemoteHostSshError('HOST_KEY_MISMATCH')
    }
    return observed
  }

  /** Options of every client process: it only reaches the master and can never connect on its own. */
  private clientOptions(): string[] {
    return ['-F', 'none', '-o', 'BatchMode=yes', '-o', `ControlPath=${join(this.directory, 'control')}`,
      '-o', 'IdentityFile=none', '-o', 'IdentitiesOnly=yes', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=yes']
  }

  /** Run one control request against the master; a refused request fails the operation, not the connection. */
  private async control(args: string[], signal: AbortSignal | undefined): Promise<Run> {
    const run = await this.mux(args, signal)
    if (run.code !== 0) throw new RemoteHostSshError('OPERATION_FAILED')
    return run
  }

  private mux(args: string[], signal: AbortSignal | undefined): Promise<Run> {
    return this.run('ssh', [...this.clientOptions(), ...args, '-p', String(this.port), '--', this.destination],
      { signal, timeout: this.limits.operationTimeoutMs, limit: Number.MAX_SAFE_INTEGER })
  }

  /** Run one SFTP batch through the master; its first failing command ends it.
   * @returns the batch's standard output.
   */
  private async sftp(batch: string, signal: AbortSignal | undefined): Promise<string> {
    const run = await this.run('sftp', ['-q', '-b', '-', ...this.clientOptions(), '-P', String(this.port), this.destination],
      { input: Buffer.from(`${batch}\n`), signal, timeout: this.limits.operationTimeoutMs, limit: this.limits.maxOutputBytes })
    if (run.code !== 0) throw new RemoteHostSshError('OPERATION_FAILED')
    return run.stdout.toString('utf8')
  }

  /** Spawn one owned process; its end is part of this connection's closure. */
  private start(program: string, args: string[], stdio: ('pipe' | 'ignore')[], env: NodeJS.ProcessEnv = process.env): Started {
    const child = spawn(program, args, { stdio, env })
    let running = true
    const exited = new Promise<void>((resolve) => {
      const done = (): void => { running = false; this.processes.delete(child); resolve() }
      // A process that never spawned, as a missing binary, ends no less.
      child.once('exit', done)
      child.once('error', done)
    })
    this.processes.set(child, exited)
    return { child, exited, running: () => running }
  }

  /** Run one client process to its end; a timeout, a cancellation, or an overflowing output ends the connection.
   * @param program - Client binary.
   * @param args - Its arguments.
   * @param options - Standard input, cancellation, and the deadline in milliseconds.
   * @returns the exit code and bounded output; a null code marks a client a signal ended.
   */
  private run(program: string, args: string[], options: Bound): Promise<Run> {
    if (this.signal.aborted) return Promise.reject(this.failure)
    if (options.signal?.aborted) return Promise.reject(new RemoteHostSshError('ABORTED'))
    return new Promise<Run>((resolve, reject) => {
      const out: Buffer[] = []
      const err: Buffer[] = []
      let bytes = 0
      let settled = false
      const finish = (settle: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.signal.removeEventListener('abort', closed)
        options.signal?.removeEventListener('abort', abort)
        settle()
      }
      const closed = (): void => { finish(() => { reject(this.failure) }) }
      const abort = (): void => { this.stop(new RemoteHostSshError('ABORTED')); closed() }
      const timer = setTimeout(() => { this.stop(new RemoteHostSshError('TIMED_OUT')); closed() }, options.timeout)
      this.signal.addEventListener('abort', closed, { once: true })
      options.signal?.addEventListener('abort', abort, { once: true })
      const collect = (chunks: Buffer[], chunk: Buffer): void => {
        bytes += chunk.length
        if (bytes > options.limit) { this.stop(new RemoteHostSshError('LIMIT_EXCEEDED')); closed(); return }
        chunks.push(chunk)
      }
      const { child } = this.start(program, args, ['pipe', 'pipe', 'pipe'])
      const { stdin, stdout, stderr } = streams(child)
      // A client that read enough leaves before the rest of its input is written.
      /* v8 ignore next -- the remaining input is lost with it. */
      stdin.on('error', () => {})
      stdin.end(options.input)
      stdout.on('data', (chunk: Buffer) => { collect(out, chunk) })
      stderr.on('data', (chunk: Buffer) => { collect(err, chunk) })
      // A binary that cannot start is one failed operation of this host, as any other.
      child.once('error', () => { this.stop(new RemoteHostSshError('OPERATION_FAILED')); closed() })
      child.once('close', (code) => { finish(() => { resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }) }) })
    })
  }

  /** Probe one freshly established forward: the master closes a refused channel at once, a working one stays open.
   * @param port - Local port of the master's listener.
   * @returns whether the server refused the channel.
   */
  private refuses(port: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const socket = new Socket()
      let settled = false
      const done = (refused: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        if (refused) this.forwardingRefused = true
        resolve(refused)
      }
      const timer = setTimeout(() => { done(false) }, FORWARD_PROBE_MS)
      this.sockets.add(socket)
      // The master refuses the channel without answering a byte; a reset is the same answer.
      const refused = (): void => { done(true) }
      socket.once('close', () => { this.sockets.delete(socket); refused() })
      socket.once('error', refused)
      socket.connect({ host: '127.0.0.1', port })
    })
  }

  /** Serve accepted sockets through one exec channel each, as a server that prohibits forwarding needs.
   * @param command - Caller-authored command that joins its standard streams to the remote endpoint.
   * @returns the local listener.
   */
  private bridge(command: string): Promise<RemoteHostSshForward> {
    return new Promise<RemoteHostSshForward>((resolve, reject) => {
      const server = createServer((socket) => {
        this.sockets.add(socket)
        socket.once('close', () => { this.sockets.delete(socket) })
        // A bridged socket is one ordinary login: the multiplexing client never reports a refused exec channel, a login does.
        const { child } = this.start('ssh', [...this.login, command], ['pipe', 'pipe', 'pipe'])
        const { stdin, stdout, stderr } = streams(child)
        // A login refused before it reads closes the pipe to a socket that already ended.
        /* v8 ignore next -- the unread end of the socket is lost with it. */
        stdin.on('error', () => {})
        stderr.resume()
        child.once('close', () => { socket.destroy() })
        socket.once('close', () => { child.kill('SIGKILL') })
        socket.pipe(stdin)
        stdout.pipe(socket)
      })
      this.servers.add(server)
      server.once('close', () => { this.servers.delete(server) })
      /* v8 ignore next -- a loopback listener on an ephemeral port has no failure to report. */
      server.on('error', () => { this.stop(new RemoteHostSshError('OPERATION_FAILED')); reject(this.failure) })
      server.listen({ host: '127.0.0.1', port: 0 }, () => {
        const address = server.address()
        /* v8 ignore next -- a listening TCP server reports a numeric port. */
        if (address === null || typeof address === 'string') { reject(new RemoteHostSshError('OPERATION_FAILED')); return }
        resolve({ port: address.port, close: () => this.release(server) })
      })
    })
  }

  /** Stop one owned listener and its accepted sockets. */
  private async release(server: Server): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  }

  /** Cancel admission, end the master, and stop every owned client and listener; no remote process is signalled. */
  private async drain(): Promise<void> {
    const { master } = this
    if (master !== undefined && master.running()) {
      master.child.kill('SIGTERM')
      const force = setTimeout(() => { master.child.kill('SIGKILL') }, STOP_GRACE_MS)
      void master.exited.then(() => { clearTimeout(force) })
    }
    // The master keeps its grace period; every client it serves leaves at once.
    for (const child of this.processes.keys()) if (child !== master?.child) child.kill('SIGKILL')
    for (const server of this.servers) server.close()
    for (const socket of this.sockets) socket.destroy()
    await Promise.all(this.processes.values())
    if (this.directory === '') return
    try { await rm(this.directory, { recursive: true, force: true }) } catch {
      // A private directory of this user yields to removal once its last file handle closed.
    }
  }

  private stop(reason: RemoteHostSshError): void {
    if (!this.signal.aborted) this.lifetime.abort(reason)
  }

  private get failure(): RemoteHostSshError {
    const reason: unknown = this.signal.reason
    /* v8 ignore next -- only stop() aborts this lifetime, always with a transport failure. */
    return reason instanceof RemoteHostSshError ? reason : new RemoteHostSshError('CLOSED')
  }

  /** Cancel admission first, then release every resource without remote process control. */
  dispose(): Promise<void> {
    this.stop(new RemoteHostSshError('CLOSED'))
    return this.closed
  }

  /**
   * @param command - Server-native command; no provider-authored shell wrapping.
   * @param input - Optional stdin bytes followed by EOF.
   * @param signal - Cancellation closes this connection.
   * @returns bounded output bytes and the client's exit status; a signalled remote command reports exit code 255.
   */
  async exec(command: string, input?: string | Buffer, signal?: AbortSignal): Promise<RemoteHostSshExecResult> {
    if (!validText(command) || (input !== undefined && typeof input !== 'string' && !Buffer.isBuffer(input))) {
      throw new RemoteHostSshError('INVALID_ARGUMENT')
    }
    const run = await this.run('ssh', [...this.clientOptions(), '-T', '-p', String(this.port), '--', this.destination, command],
      { ...(input === undefined ? {} : { input: Buffer.isBuffer(input) ? input : Buffer.from(input) }), signal,
        timeout: this.limits.operationTimeoutMs, limit: this.limits.maxOutputBytes })
    return { stdout: run.stdout, stderr: run.stderr, exitCode: run.code, signal: null }
  }

  /**
   * @param localPath - Local source file.
   * @param remotePath - Destination in a caller-owned private remote directory.
   * @param signal - Cancellation closes this connection and stops the transfer.
   */
  async upload(localPath: string, remotePath: string, signal?: AbortSignal): Promise<void> {
    if (!validText(localPath) || !validText(remotePath)) throw new RemoteHostSshError('INVALID_ARGUMENT')
    const staged = join(this.directory, `upload-${randomUUID()}`)
    // The client gives the remote file the local permissions as it creates it: stage a private copy first.
    try {
      await pipeline(createReadStream(localPath), createWriteStream(staged, { flags: 'wx', mode: 0o600 }))
    } catch {
      throw new RemoteHostSshError('OPERATION_FAILED')
    }
    try {
      await this.sftp(`put ${batchWord(staged)} ${batchWord(remotePath)}\nchmod 600 ${batchWord(remotePath)}`, signal)
    } finally { await rm(staged, { force: true }) }
  }

  /** End the connection once a download outgrew the read bound, before it fills the disk or reaches a caller. */
  private async bound(target: string): Promise<void> {
    if ((await stat(target)).size > this.limits.maxReadBytes) { this.stop(new RemoteHostSshError('LIMIT_EXCEEDED')); throw this.failure }
  }

  /**
   * @param path - Server-native file path.
   * @param signal - Cancellation closes this connection.
   * @returns complete file bytes within maxReadBytes; a larger file stops this connection without partial data.
   */
  async readFile(path: string, signal?: AbortSignal): Promise<Buffer> {
    if (!validText(path)) throw new RemoteHostSshError('INVALID_ARGUMENT')
    const target = join(this.directory, `read-${randomUUID()}`)
    // The empty file exists before the transfer, so every measurement of its growth finds it.
    await writeFile(target, '', { mode: 0o600 })
    // The bound ends the transfer itself; a measurement that reported it has nothing left to throw.
    const watch = setInterval(() => { void this.bound(target).catch(() => undefined) }, READ_WATCH_MS)
    try {
      await this.sftp(`get ${batchWord(path)} ${batchWord(target)}`, signal)
      // A small download can complete between two measurements.
      await this.bound(target)
      return await readFile(target)
    } finally { clearInterval(watch); await rm(target, { force: true }) }
  }

  /**
   * @param path - Server-native path to resolve.
   * @param signal - Cancellation closes this connection.
   * @returns the server's canonical path.
   */
  async realpath(path: string, signal?: AbortSignal): Promise<string> {
    if (!validText(path)) throw new RemoteHostSshError('INVALID_ARGUMENT')
    const output = await this.sftp(`cd ${batchWord(path)}\npwd`, signal)
    const resolved = /^Remote working directory: (.*)$/mu.exec(output)?.[1]
    /* v8 ignore next -- a batch that reached `pwd` always reported the working directory. */
    if (resolved === undefined) throw new RemoteHostSshError('OPERATION_FAILED')
    return resolved
  }

  /**
   * @param path - One new remote directory, created with mode 0700.
   * @param signal - Cancellation closes this connection.
   */
  async mkdir(path: string, signal?: AbortSignal): Promise<void> {
    if (!validText(path)) throw new RemoteHostSshError('INVALID_ARGUMENT')
    await this.sftp(`mkdir ${batchWord(path)}\nchmod 700 ${batchWord(path)}`, signal)
  }

  /**
   * @param remoteHost - Fixed remote destination for accepted loopback sockets.
   * @param remotePort - Destination TCP port.
   * @param signal - Listener-establishment cancellation only.
   * @param options - Optional bridge for servers that administratively prohibit forwarding channels.
   * @returns the local port and an idempotent close operation.
   */
  async forward(
    remoteHost: string, remotePort: number, signal?: AbortSignal, options?: RemoteHostSshForwardOptions,
  ): Promise<RemoteHostSshForward> {
    if (!validText(remoteHost) || !validPort(remotePort) || (options?.bridge !== undefined && !validText(options.bridge))) {
      throw new RemoteHostSshError('INVALID_ARGUMENT')
    }
    const bridge = options?.bridge
    if (bridge !== undefined && this.forwardingRefused) return this.bridge(bridge)
    // The client rejects port 0 for a local forward: the port is chosen here for the master's listener.
    const port = await ephemeralPort()
    const spec = `127.0.0.1:${port}:${remoteHost}:${remotePort}`
    const cancel = async (): Promise<void> => {
      // A lost master took its listener with it.
      await this.mux(['-O', 'cancel', '-L', spec], undefined).catch(() => undefined)
    }
    await this.control(['-O', 'forward', '-L', spec], signal)
    if (bridge === undefined || !await this.refuses(port)) return { port, close: cancel }
    await cancel()
    return this.bridge(bridge)
  }

  /**
   * @param config - Exact approved local destination and optional remote loopback port.
   * @param signal - Binding-establishment cancellation only.
   * @returns the remote port and an idempotent unbind operation.
   */
  async reverse(config: RemoteHostSshReverseConfig, signal?: AbortSignal): Promise<RemoteHostSshForward> {
    if (!isRecord(config) || !validText(config.localHost) || !validPort(config.localPort) || !validPort(config.remotePort ?? 0, true)) {
      throw new RemoteHostSshError('INVALID_ARGUMENT')
    }
    const requested = config.remotePort ?? 0
    if (requested !== 0 && this.reverses.has(requested)) throw new RemoteHostSshError('INVALID_ARGUMENT')
    const spec = `127.0.0.1:${requested}:${config.localHost}:${config.localPort}`
    // The listener exists once the master accepted the request; an ephemeral port is its report's last line.
    const { stdout } = await this.control(['-O', 'forward', '-R', spec], signal)
    const reported = stdout.toString('utf8').trim().split('\n').pop()
    const port = requested === 0 ? Number(reported) : requested
    if (!validPort(port)) { this.stop(new RemoteHostSshError('OPERATION_FAILED')); throw this.failure }
    this.reverses.add(port)
    return { port, close: async () => {
      this.reverses.delete(port)
      // A lost master took its listener with it.
      await this.mux(['-O', 'cancel', '-R', spec], undefined).catch(() => undefined)
    } }
  }
}
