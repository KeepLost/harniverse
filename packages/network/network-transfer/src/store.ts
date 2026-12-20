/**
 * The durable state behind one transfer home: the typed table of its storage domain.
 * @module @deepseek-ai/dsh-network-transfer/store
 */
import type { Context } from '@deepseek-ai/cordis'
import { NetworkError } from '@deepseek-ai/dsh-network-governance'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import { networkTransferDomainSpec } from './spec.ts'
import type { TransferId, TransferRecord } from './types.ts'

/** One open network transfer domain. */
type NetworkTransferDomain = Domain<typeof networkTransferDomainSpec>

/** The records of one transfer home, read from memory and made durable through the domain's write chain. */
export class TransferStore {
  private constructor(private readonly domain: NetworkTransferDomain) {}

  /**
   * Open the domain over the routed backend.
   * @param ctx - a context carrying the storage domain facility.
   * @returns the open store.
   */
  static async open(ctx: Context): Promise<TransferStore> {
    return new TransferStore(await ctx.storageDomain.open(networkTransferDomainSpec))
  }

  /** Close the domain after every queued write landed; every later read fails until the next open. */
  async close(): Promise<void> {
    await this.domain.close()
  }

  /** The transfer records this home holds. */
  records(): KvTable<TransferId, TransferRecord> {
    return this.domain.table('transfers')
  }

  /**
   * The record of one transfer, or the typed refusal of a transfer this home does not hold.
   * @param transferId - the transfer.
   * @returns the record.
   * @throws a `NetworkError` with `NOT_FOUND` for a transfer this home is no party of.
   */
  record(transferId: TransferId): TransferRecord {
    const record = this.records().get(transferId)
    if (record === undefined) throw new NetworkError('NOT_FOUND', `transfer ${transferId} is not recorded here`)
    return record
  }
}
