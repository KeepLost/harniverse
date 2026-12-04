/** Client-safe declarations owned by the agent-profile domain. */

// Type-only: the projection map the roster's header qualifier is declared in.
import type {} from '@deepseek-ai/dsh-session-projection/types'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Agent Profile roster or composition topology changed; consumers refetch their projection. @mode emit */
    'agent-presets/change'(): void
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /**
     * A short qualifier a preset's rows keep for the session header, read
     * after the preset's name: which external agent a session drives, which
     * runtime it runs on. `undefined` while the session's preset records none.
     */
    presetDetail: string | undefined
  }
}

export {}
