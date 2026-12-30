# @deepseek-ai/dsh-client-ui-session-resume

English | [中文](README.zh.md)

Resume browser surfaces for one session. Both read the session's `resume` projection and write through the host `/resume` command, so [`@deepseek-ai/dsh-session-resume`](../../session/session-resume/README.md) owns every decision and the pushed projection frame is the single confirmation.

The mode picker is a popupSelect DECORATION hung on the host `/resume` command (`ctx.commandUi.decorate`). A decoration is not a second command — the host command keeps its slash-menu row, the argued path (`/resume off|ask|on` switches directly), and the durable `resume/mode` logging; the decoration replaces only the bare invocation with the picker: one flat list of the three modes with the current mode marked active, where a pick submits the `/resume <mode>` command line. The decoration follows the host command: ui-commands resolves the host `/resume` row before it consults decorations, so a host without the resume plugin shows neither picker nor card. A session whose `resume` row has not reached the browser yet reads as the product default `off`, which is also what the host does with an unset mode.

The restart question card sits in the `conversation.input.dock` composer-context stack and renders while the projection reports a pending question; Continue and Dismiss submit `/resume continue` and `/resume dismiss`, stay disabled until the command admits, and surface a rejected or unmatched command as a failure line. The card leaves with the question when the pushed frame reports it answered.

The `/client` exports are the plugin body (`apply`/`inject`).

## Model Experience

Indirectly, through the `/resume <mode>` and `/resume continue` lines the picker and the card submit: the first appends the log-only `resume/mode` event and the second makes the Host send the continuation request, both owned by `@deepseek-ai/dsh-session-resume`; picker and card interaction adds no prompt content.

#### KV Cache effect

No direct invalidation; a continuation request extends the history tail like any other user message, and `@deepseek-ai/dsh-session-resume` owns its prefix conditions.

## Known Limitations and Deferred Work

- **The picker and the card are Web-only** — non-Web clients still answer a pending question by typing `/resume continue` or `/resume dismiss`, but do not receive this browser contribution.
