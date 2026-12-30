# Session resume

English | [中文](session-resume.zh.md)

The session-resume subsystem owns what happens to a session whose latest Turn a Host restart interrupted. The user chooses per session with `/resume off|ask|on`; the choice is a log-only `resume/mode` event and the latest one wins, so a session without an event is `off`. A log-only `resume/asked` records the restart question mode `ask` leaves in the session, and a log-only `resume/decided` records the user's answer.

The `resume` Session projection is the browser's read side: the session's mode plus whether a question is pending, which lasts from `resume/asked` until a `resume/decided` answer or the next `turn/start`.

```ts type-equiv
/** Wire value of the `resume` Session projection: the session's mode and whether a restart question waits for the user. */
interface ResumeView {
  /** The latest `resume/mode` the user selected, or `off` when none exists. */
  readonly mode: ResumeMode
  /** Whether a `resume/asked` question waits for a `resume/decided` answer or the next `turn/start`. */
  readonly pending: boolean
}
```

The `session_resume` storage domain holds one `running` marker per ordinary session whose latest Turn opened; the plugin's startup scan reads the markers, restores each interrupted session, and applies its mode. The [package README](../../packages/session/session-resume/README.md) owns the modes, the marker rules, the restoration rules, and model-experience detail. The [persistence catalog](../persistence-catalog.md) owns the complete event declarations.

The browser reads the projection from its own client package, [`@deepseek-ai/dsh-client-ui-session-resume`](../../packages/client/ui-session-resume/README.md): a `popupSelect` decoration on the bare `/resume` invocation and the restart question card in `conversation.input.dock`, both submitting `/resume` command lines so the Host package records every decision.

Source: [`packages/session/session-resume/src/index.ts`](../../packages/session/session-resume/src/index.ts)
