/** Cordis event dispatch: listener isolation, removal snapshots, and vetoes (vendor V32). */
import { Context, symbols } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'probe/emit'(): void
    'probe/async'(): Promise<void> | void
    'probe/bail'(): string | undefined
    'probe/serial'(): Promise<string | undefined> | string | undefined
    'probe/parallel'(): Promise<void> | void
    'probe/waterfall'(next: () => string): string
  }
}

function root() {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

function thrownBy(run: () => void): unknown {
  try {
    run()
  } catch (error) {
    return error
  }
  return undefined
}

describe('Cordis event dispatch', () => {
  it('runs every listener and throws their synchronous failures together', () => {
    const ctx = root()
    const ran: string[] = []
    const first = new Error('first')
    const second = new Error('second')
    ctx.on('probe/emit', () => { ran.push('first'); throw first })
    ctx.on('probe/emit', () => { ran.push('second'); throw second })
    ctx.on('probe/emit', () => { ran.push('third') })
    const thrown = thrownBy(() => { ctx.emit('probe/emit') })
    expect(ran).toEqual(['first', 'second', 'third'])
    expect(thrown).toBeInstanceOf(AggregateError)
    expect((thrown as AggregateError).errors).toEqual([first, second])
    expect((thrown as Error).message).toBe('one or more listeners of event "probe/emit" failed')
  })

  it('logs a promise a listener rejects through that listener’s logger', async () => {
    const ctx = root()
    const logged = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    ctx.on('probe/async', () => Promise.reject(new Error('async')))
    ctx.emit('probe/async')
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(logged).toHaveBeenCalledTimes(1)
    expect(logged.mock.calls[0]?.[0]).toMatchObject({ message: 'async' })
  })

  it('skips a listener removed before its turn in an emit, a bail, and a parallel dispatch', async () => {
    const ctx = root()
    const ran: string[] = []
    let removeBail: () => void = () => {}
    let removeParallel: () => void = () => {}
    ctx.on('probe/emit', () => { ran.push('emit:first') })
    removeBail = ctx.on('probe/bail', () => { ran.push('bail:removed'); return 'removed' })
    removeParallel = ctx.on('probe/parallel', () => { ran.push('parallel:removed') })
    ctx.on('probe/emit', () => {
      removeBail()
      removeParallel()
      ran.push('emit:second')
    })
    ctx.on('probe/bail', () => { ran.push('bail:last'); return 'last' })
    ctx.on('probe/parallel', () => { ran.push('parallel:last') })
    ctx.emit('probe/emit')
    expect(ctx.bail('probe/bail')).toBe('last')
    await ctx.parallel('probe/parallel')
    expect(ran).toEqual(['emit:first', 'emit:second', 'bail:last', 'parallel:last'])
  })

  it('skips a listener removed while a serial dispatch awaits, and lets a removed waterfall listener pass to next', async () => {
    const ctx = root()
    const ran: string[] = []
    let remove: () => void = () => {}
    let removeWaterfall: () => void = () => {}
    ctx.on('probe/serial', async () => { remove(); removeWaterfall(); ran.push('serial:first'); return undefined })
    remove = ctx.on('probe/serial', () => { ran.push('serial:removed'); return 'removed' })
    ctx.on('probe/serial', () => { ran.push('serial:last'); return 'last' })
    ctx.on('probe/waterfall', (next) => { ran.push('waterfall:first'); return next() })
    removeWaterfall = ctx.on('probe/waterfall', () => { ran.push('waterfall:removed'); return 'removed' })
    ctx.on('probe/waterfall', (next) => { ran.push('waterfall:last'); return next() })
    await expect(ctx.serial('probe/serial')).resolves.toBe('last')
    expect(ctx.waterfall('probe/waterfall', () => { ran.push('waterfall:inner'); return 'done' })).toBe('done')
    expect(ran).toEqual(['serial:first', 'serial:last', 'waterfall:first', 'waterfall:last', 'waterfall:inner'])
  })

  it('passes to next an internal/update hook disposed before the update', async () => {
    const ctx = root()
    const ran: string[] = []
    const fiber = await ctx.plugin({ inject: [], apply(owner: Context, _config: { value: number }) {
      owner.on('internal/update', function (this: Fiber, _config: unknown, next: () => Promise<void>): Promise<void> { ran.push('disposed'); return next() })()
      owner.on('internal/update', function (this: Fiber, _config: unknown, next: () => Promise<void>): Promise<void> { ran.push('live'); return next() })
    } }, { value: 0 })
    await fiber.update({ value: 1 })
    expect(ran).toEqual(['live'])
  })

  it('throws a veto as is and ends the dispatch', () => {
    const ctx = root()
    const ran: string[] = []
    const veto = Object.assign(new Error('vetoed'), { [symbols.veto]: true })
    ctx.on('probe/emit', () => { ran.push('first') })
    ctx.on('probe/emit', () => { throw veto })
    ctx.on('probe/emit', () => { ran.push('after') })
    expect(thrownBy(() => { ctx.emit('probe/emit') })).toBe(veto)
    expect(ran).toEqual(['first'])
  })
})
