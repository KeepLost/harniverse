/**
 * Seed realization: a recorded fixture carries tokens the recorder scrubbed
 * in, and a live Host must be able to fold what the realization hands it.
 */

import { describe, expect, it } from 'vitest'
import { parseSessionLog } from '@deepseek-ai/dsh-llm-replay'
import { foldRequestHeader, headerEquals } from '@deepseek-ai/dsh-session'
import { realizeSeedFixture, type WebScaffold } from './scaffold.ts'

describe('realizeSeedFixture', () => {
  it('hands the live Host a request header it can compare', () => {
    // Recording scrubs the tool schemas to a token, since the web lane pins
    // none of them; a string there is no tool list, and comparing it throws.
    const scaffold = { workspaceCwd: '/tmp/web-seed-workspace' } as unknown as WebScaffold
    const recorded = [
      JSON.stringify({ type: 'session', id: '{{sessionId}}', cwd: '{{cwd}}' }),
      JSON.stringify({
        type: 'request/header', seq: 4, time: 1,
        data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, system: '{{system}}', tools: '{{tools}}' } },
      }),
      '',
    ].join('\n')

    const realized = realizeSeedFixture(scaffold, recorded, 'seeded-history-web-e2e')
    const events = parseSessionLog(realized)
    const recordedHeader = events.flatMap(event => event.type === 'request/header' ? [event.data.header] : [])[0]
    const header = foldRequestHeader(events)
    if (recordedHeader === undefined || header === undefined) throw new Error('the realized seed carries no request header')

    expect(recordedHeader.tools).toEqual([])
    // The canonical fold drops an empty tool list; what matters is that it compares.
    expect(header.system).toBe('{{system}}')
    expect(() => headerEquals(header, header)).not.toThrow()
  })
})
