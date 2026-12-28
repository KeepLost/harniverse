/**
 * Bounded reads over the scheduler's indexed delivery attempts.
 * @module @deepseek-ai/dsh-scheduler/history
 */

import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { ScheduleRun, ScheduleRunPage } from './types.ts'

const pageSize = 5

/**
 * Read the next newest-first window for one task.
 * @param table - Scheduler runs keyed by run ID.
 * @param scheduleId - Schedule whose attempts to read.
 * @param before - Exclusive run ID from the preceding page; unknown or unrelated IDs throw.
 * @returns Up to five attempts newest first, with a cursor only when older attempts remain.
 */
export function runPage(table: KvTable<string, ScheduleRun>, scheduleId: string, before?: string): ScheduleRunPage {
  const rows = table.latest(scheduleId, pageSize + 1, before)
  if (rows.length <= pageSize) return { runs: rows, hasMore: false }
  return { runs: rows.slice(0, pageSize), hasMore: true, cursor: (rows[pageSize - 1] as ScheduleRun).id }
}
