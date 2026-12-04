/** In-memory files behind a real SSH SFTP subsystem. */
import { utils, type SFTPWrapper } from 'ssh2'
import type { EventEmitter } from 'node:events'
import { posix } from 'node:path'

export interface FixtureFile { data: Buffer; mode: number }

export function serveSftp(sftp: SFTPWrapper, files: Map<string, FixtureFile>, events: EventEmitter, holds: Set<string>) {
  sftp.on('end', () => { sftp.end() })
  const { STATUS_CODE, OPEN_MODE } = utils.sftp
  const handles = new Map<string, string>()
  let next = 0
  let chmodCount = 0
  sftp.on('error', () => {}) // Transport cancellation is exercised by the client tests.
  sftp.on('OPEN', (id: number, path: string, flags: number, attrs: { mode?: number }) => {
    if (path === '/denied') { sftp.status(id, STATUS_CODE.PERMISSION_DENIED); return }
    if (!files.has(path)) {
      if (!(flags & OPEN_MODE.CREAT)) { sftp.status(id, STATUS_CODE.NO_SUCH_FILE); return }
      files.set(path, { data: Buffer.alloc(0), mode: attrs.mode ?? 0o644 })
    }
    if (flags & OPEN_MODE.TRUNC) files.get(path)!.data = Buffer.alloc(0)
    const handle = Buffer.from(String(++next))
    handles.set(handle.toString(), path)
    sftp.handle(id, handle)
  })
  sftp.on('CLOSE', (id: number, handle: Buffer) => {
    handles.delete(handle.toString())
    sftp.status(id, STATUS_CODE.OK)
  })
  sftp.on('FSTAT', (id: number, handle: Buffer) => {
    const file = files.get(handles.get(handle.toString())!)!
    sftp.attrs(id, { mode: file.mode, size: file.data.length, uid: 0, gid: 0, atime: 0, mtime: 0 })
  })
  sftp.on('FSETSTAT', (id: number, handle: Buffer, attrs: { mode?: number }) => {
    if (holds.has('chmod') || (holds.has('repeated-chmod') && ++chmodCount > 1)) {
      sftp.status(id, STATUS_CODE.PERMISSION_DENIED)
      return
    }
    const file = files.get(handles.get(handle.toString())!)!
    if (attrs.mode !== undefined) file.mode = attrs.mode
    sftp.status(id, STATUS_CODE.OK)
  })
  // `slow-read` answers one bounded request at a time, as a transfer slower than a test's patience would run.
  const waiting: Array<() => void> = []
  let throttle: NodeJS.Timeout | undefined
  const answer = (id: number, file: FixtureFile, offset: number, length: number): void => {
    if (offset >= file.data.length) sftp.status(id, STATUS_CODE.EOF)
    else sftp.data(id, file.data.subarray(offset, offset + length))
  }
  sftp.on('READ', (id: number, handle: Buffer, offset: number, length: number) => {
    events.emit('read')
    if (holds.has('read')) return
    const file = files.get(handles.get(handle.toString())!)!
    if (!holds.has('slow-read')) { answer(id, file, offset, length); return }
    waiting.push(() => { answer(id, file, offset, Math.min(length, 32 * 1024)) })
    throttle ??= setInterval(() => {
      waiting.shift()?.()
      if (waiting.length === 0) { clearInterval(throttle); throttle = undefined }
    }, 15)
  })
  sftp.on('end', () => { clearInterval(throttle); waiting.length = 0 })
  sftp.on('WRITE', (id: number, handle: Buffer, offset: number, data: Buffer) => {
    events.emit('write')
    if (holds.has('write')) return
    const file = files.get(handles.get(handle.toString())!)!
    if (file.data.length < offset + data.length) {
      const larger = Buffer.alloc(offset + data.length)
      file.data.copy(larger)
      file.data = larger
    }
    data.copy(file.data, offset)
    sftp.status(id, STATUS_CODE.OK)
  })
  const describe = (id: number, path: string): void => {
    const file = files.get(path)
    if (file !== undefined) {
      // A stored path is a regular file; the system client refuses to download anything else.
      sftp.attrs(id, { mode: 0o100000 | file.mode, size: file.data.length, uid: 0, gid: 0, atime: 0, mtime: 0 })
      return
    }
    // The home directory and every directory above a stored file exist for a client that looks before it descends.
    if (path === '.' || path === '/home/fixture' || [...files.keys()].some(key => key.startsWith(`${path}/`))) {
      sftp.attrs(id, { mode: 0o40700, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 })
      return
    }
    sftp.status(id, STATUS_CODE.NO_SUCH_FILE)
  }
  // The system client inspects a destination before it opens it.
  sftp.on('STAT', describe)
  sftp.on('LSTAT', describe)
  sftp.on('SETSTAT', (id: number, path: string, attrs: { mode?: number }) => {
    const file = files.get(path)
    if (file === undefined) { sftp.status(id, STATUS_CODE.NO_SUCH_FILE); return }
    if (attrs.mode !== undefined) file.mode = attrs.mode
    sftp.status(id, STATUS_CODE.OK)
  })
  sftp.on('REALPATH', (id: number, path: string) => {
    // A canonical path resolves the relative segments the system client appends to its working directory.
    sftp.name(id, [{ filename: path.startsWith('/') ? posix.normalize(path) : posix.join('/home/fixture', path), longname: '',
      attrs: { mode: 0o700, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 } }])
  })
  sftp.on('MKDIR', (id: number, path: string, attrs: { mode: number }) => {
    if (files.has(path)) { sftp.status(id, STATUS_CODE.FAILURE); return }
    files.set(path, { data: Buffer.alloc(0), mode: attrs.mode })
    sftp.status(id, STATUS_CODE.OK)
  })
}
