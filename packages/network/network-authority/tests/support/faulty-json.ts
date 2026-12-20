/** A truncating JSON backend for the authority suites: one scripted fault on one write, then plain storage. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { storageBackendServiceKey } from '@deepseek-ai/dsh-storage'
import type { KvUnit, StorageBackend } from '@deepseek-ai/dsh-storage'
import { JsonStorageBackend } from '@deepseek-ai/dsh-storage-json'

/** Cordis plugin name. */
const name = 'faulty-json'
/** The hub must exist before the backend can register. */
const inject = ['storage']

/**
 * The fault a scripted write suffers.
 * `fail-before` and `fail-after` cut one decision write; `fail-ack` cuts one acknowledgement;
 * `fail-ledger` cuts the permit-ledger write that records an operation's result.
 */
type Fault = 'fail-before' | 'fail-after' | 'fail-ack' | 'fail-ledger'

/**
 * The sustained fault of the entry log: while the environment names one, every write the log suffers fails the way a
 * full or damaged medium fails it. `entries` fails the records of local entries alone, so a gap marker still lands;
 * `all` fails the markers too.
 */
type EntryFault = 'entries' | 'all'

/** Plugin configuration. */
interface Config {
  /** Directory holding one `<unit>.json` file per unit. */
  readonly root: string
}

/** Config schema. */
const Config: z<Config> = z.object({ root: z.string().required() })

/** Environment variable naming the fault the next matching write suffers; the backend clears it when the fault fires. */
export const FAULT_ENV = 'DSH_TEST_NETWORK_FAULT'

/** Environment variable naming the sustained fault of the entry log; the test clears it when the medium recovers. */
export const ENTRY_FAULT_ENV = 'DSH_TEST_NETWORK_ENTRY_FAULT'

/** Register a backend that behaves exactly like `json` except for the one scripted write. */
function apply(ctx: Context, config: Config): void {
  const inner = new JsonStorageBackend(config.root)
  const backend: StorageBackend = {
    kv: {
      open: async descriptor => truncate(await inner.kv.open(descriptor)),
    },
    close: () => inner.close(),
  }
  ctx.effect(() => {
    const unregister = ctx.storage.backend.register('faulty', backend)
    return async () => {
      unregister()
      await backend.close()
    }
  })
  ctx.provide(storageBackendServiceKey('faulty'), backend)
}

/** Wrap one unit so that its one scripted write fails before or after reaching the medium. */
function truncate(unit: KvUnit): KvUnit {
  const ledgerWrites = new Map<string, number>()
  return {
    loadAll: () => unit.loadAll(),
    deleteRecord: (table, key) => unit.deleteRecord(table, key),
    setGlobal: value => unit.setGlobal(value),
    close: () => unit.close(),
    putRecord: async (table, key, value) => {
      if (table === 'permits') ledgerWrites.set(key, (ledgerWrites.get(key) ?? 0) + 1)
      const fault = (process.env[FAULT_ENV] || undefined) as Fault | undefined
      if (fault === undefined || !scripted(table, fault, ledgerWrites.get(key) ?? 0)) {
        await put(unit, table, key, value)
        return
      }
      process.env[FAULT_ENV] = ''
      if (fault !== 'fail-after') throw new Error('scripted fault: the write never reached the medium')
      await unit.putRecord(table, key, value)
      throw new Error('scripted fault: the write reached the medium, but its answer was lost')
    },
  }
}

/** One write of the entry log while its sustained fault holds; every other write reaches the medium as it is. */
async function put(unit: KvUnit, table: string, key: string, value: unknown): Promise<void> {
  const fault = (process.env[ENTRY_FAULT_ENV] || undefined) as EntryFault | undefined
  const kind = (value as { kind?: unknown } | null)?.kind
  if (table === 'entries' && fault !== undefined && (fault === 'all' || kind === 'entry')) {
    throw new Error('scripted fault: the entry log medium is full')
  }
  await unit.putRecord(table, key, value)
}

/** Whether one write is the one its scripted fault targets; the ledger fault waits for a write that follows a first one. */
function scripted(table: string, fault: Fault, ledgerWrites: number): boolean {
  if (fault === 'fail-ack') return table === 'acks'
  if (fault === 'fail-ledger') return table === 'permits' && ledgerWrites > 1
  return table === 'decisions'
}

/** The truncating backend as one Loader plugin. */
export default { name, inject, Config, apply }
