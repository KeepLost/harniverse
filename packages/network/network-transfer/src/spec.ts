/**
 * Storage domain of the network transfer: the records of the transfers this home is a party of, keyed by the transfer
 * id each record carries. Every record is rebuilt through its boundary parser, so the medium never yields a shape the
 * service did not write.
 * @module @deepseek-ai/dsh-network-transfer/spec
 */
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type { TransferId, TransferRecord } from './types.ts'
import { parseRecord } from './wire.ts'

/** The domain name; it doubles as the backend unit name. */
export const TRANSFER_DOMAIN = 'network_transfer'

/** One record schema over a throwing parser: the durable boundary answers and never throws. */
function records(parse: (value: unknown) => TransferRecord): z.ZodType<TransferRecord> {
  return z.custom<TransferRecord>((value) => {
    try {
      parse(value)
      return true
    } catch {
      // Swallows the parser's own refusal only: the boundary reports the record as invalid with the cause attached.
      return false
    }
  })
}

/**
 * Durable layout of one transfer home; version 1 is the initial layout and no earlier version exists.
 * One home holds a record for every transfer it coordinated, exported, or received, and for nothing else.
 */
export const networkTransferDomainSpec = defineDomain({
  name: TRANSFER_DOMAIN,
  version: 1,
  tables: {
    /** The transfers this home is a party of, keyed by the transfer id. */
    transfers: domainTable<TransferId, TransferRecord>(records(parseRecord)),
  },
})
