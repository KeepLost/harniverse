import { expect, it } from 'vitest'
import { Readable } from 'node:stream'
import { readTask } from '../src/input.ts'

it('reads one verbatim UTF-8 task and leaves an unused pipe untouched', async () => {
  const task = '检查\n--progress\n'
  const bytes = Buffer.from(task)
  const pipe = Readable.from([bytes.subarray(0, 1), bytes.subarray(1)])
  expect(await readTask('literal', pipe, false)).toBe('literal')
  expect(await readTask('-', pipe, false)).toBe(task)
})

it('rejects interactive, blank, invalid and oversized input', async () => {
  await expect(readTask('-', Readable.from([]), true)).rejects.toThrow('task is required')
  await expect(readTask('-', Readable.from([Buffer.from('  \n')]), false)).rejects.toThrow('task is required')
  await expect(readTask('-', Readable.from([Buffer.from([255])]), false)).rejects.toThrow()
  const full = Buffer.alloc(1024 * 1024, 65)
  expect((await readTask('-', Readable.from([full]), false)).length).toBe(full.length)
  await expect(readTask('-', Readable.from([full, Buffer.of(65)]), false)).rejects.toThrow('1 MiB')
})
