/**
 * The executor that runs the hooks `@deepseek-ai/dsh-tool-hooks` installs. A
 * composition mounts it beside the hook tools, which wait for it: without an
 * executor an installed hook would never run, so the tools do not register.
 * @module @deepseek-ai/dsh-hook-protocol/executor
 */

import { Service, type Context } from '@deepseek-ai/cordis'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** The loaded hook executor; absent where no bridge runs hooks. */
    hookExecutor: HookExecutor
  }
}

/** Presence and dialect of the hook executor serving the hook tools. */
export class HookExecutor extends Service {
  /** The hook dialect this executor runs, such as `claude-code`. */
  readonly dialect: string

  constructor(ctx: Context, dialect: string) {
    super(ctx, 'hookExecutor')
    this.dialect = dialect
  }
}

export default HookExecutor
