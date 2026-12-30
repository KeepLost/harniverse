# @deepseek-ai/dsh-client-ui-jobs

English | [中文](README.zh.md)

Web background-task feature owner. It contributes the session-header entry with its popover, the pinned panel, and the transcript notice row for the `ctx.jobs` records a session can see. The list state arrives through the `jobsBySession` mirror that [`dsh-client-runtime`](../runtime/README.md) folds from `session/jobs` frames; the expanded row's output viewer and the stop write through the shared connection api client (`jobs.follow` / `jobs.kill` / `jobs.readOutput`), so the plugin holds no business state of its own. A record marked `foreground` belongs to a foreground command and is followed by the transcript card of the tool call that started it: it never lists, never turns the header ring, and never raises a toast. The popover and the pinned panel show one grouped body, the background-task surface: the built-in 后台作业 group over the task list, with the groups other plugins contribute ordered around it.

| Surface | Slot | Registration |
|---|---|---|
| Header entry | `conversation.session.header.utilities` | list entry `job-list`, order 10, immediately left of the workbench button (order 20) |
| Pinned panel | `jobs`, the column [`ui-layout`](../ui-layout/README.md) owns | single occupant |
| Grouped body | factory `jobs.surface`, rendered once per shown surface | definition with one child slot, `jobs.group` |
| Background-job group | `jobs.group` | list entry `jobs`, order 20 |
| Transcript notice row | `conversation.chat.node` | key `job-notice`, rendering the `job-notice` Definition |

## Header entry, popover, and pin

The entry is a command-prompt icon button labelled 后台任务, present whenever a session is current, with or without tasks. While at least one listed task is `running` or `stopping`, a ring in the business-state color turns around the icon; under `prefers-reduced-motion` the same ring stays as a static highlight. Its `aria-pressed` state is the pinned fact.

While the panel is unpinned, a click toggles a popover anchored under the button at the header's right edge: a title bar reading 后台任务 with a pin control at its far right end, above the grouped surface; with no tasks the jobs group reads 还没有后台任务. A pointer press outside or an Escape closes the popover; an Escape also returns the focus to the button. The pin control's pressed state is the pinned fact, and pressing it calls `ctx.layout.toggleJobsPinned()`: pinning docks the panel as the column between the conversation and the right region and the popover yields to it; unpinning returns the entry to the popover. While pinned, the button unpins instead of opening the popover.

The pinned fact is a plugin-owned snapshot store. The panel occupant publishes `mode !== 'closed'` into it from its owner props, and the header entry reads it through the registration's inject `hooks` compartment (`jobsPinned`).

## Pinned panel

The `jobs` slot occupant renders nothing while `closed` and still publishes the unpinned fact. In the `column` and `overlay` forms it draws the same title bar, pin pressed, above the grouped surface that fills the height, sized by the `width` owner prop. In the `page` form, a phone's full-frame surface, it takes the initial focus, unpins on Escape, and returns the focus to the element that held it before.

## Grouped surface

The body is the `jobs.surface` factory, session-scoped and rendered once per shown surface — by the popover and by the pinned panel — so the two never diverge. Its component renders one child slot, `jobs.group` (a session-scoped list), and nothing else; each entry owns its heading, rows, verbs, and copy. Entries render by ascending `order`: the built-in background-job group sits at 20, so a group that belongs before it registers a lower order and one after it a higher order — [`ui-subagent`](../ui-subagent/README.md) registers 子代理 at 10 and [`ui-scheduler`](../ui-scheduler/README.md) registers 定时任务 at 30. A group renders nothing when it has nothing to show, so an ordinary conversation sees the jobs group alone; the groups are additive, and a composition without a contributor simply lacks its group.

Every entry receives the session kit (`sessionId`, `useSession`, `useSessions`), its own `locale` and inject face, and two shares from this package. The slot-level inject face carries the group chrome — `groupClass` and `headingClass`, the classes of the built-in group's root and heading — so a contributed group reads like the built-in one without copying its stylesheet. The owner share carries `dismiss`, present only on the popover occurrence: a group that navigates away, as the subagent catalog does, calls it to close the popover. The pinned column is not a transient surface and hands none.

## Task list

The jobs group holds one flat list — Bash, PowerShell, PTY, and workflow jobs as rows of the same list, with no further layering: live rows first by `startedAt` ascending, then settled rows by `finishedAt` descending, with a same-millisecond tie broken on start order so the host's map iteration never decides it. A row leads with a status marker and the command in monospace, at most two lines, and carries on the right the elapsed time while live or the outcome and duration once settled: a zero exit is a green dot with only the duration, a non-zero exit a red dot with `退出码 N`, a stop a grey dot with `已停止`, and a failure a red dot with `已失败`. The elapsed time advances once per second while a live row is shown. A row whose stop is already in flight reads 正在停止 and offers no second stop.

Clicking a row expands its output and clicking again collapses it, whether the task is live or settled; settled tasks stay listed until the session is archived. A live row offers a two-step stop: the first press arms a confirmation that reverts after 2.5 s, and the second calls `jobs.kill`, a human stop that leaves the owner's ordinary completion notice intact. A refused or failed stop renders inline. Both verbs require the `harniverse.operate` capability and fail closed on the wire, never by hiding the controls.

## Output

The expanded row is a terminal card over the command, with copy-command, wrap, and search controls and output colored by its ANSI sequences. It polls `jobs.follow` every 500 ms from the last returned offset, one read at a time, appending each window, following the latest line while the task runs, and scrolling inside a bounded box; after the task settles it reads once more and stops. A failed read renders inline and the poll keeps trying while the task is live. A settled task with no output shows 无输出.

When the ring truncated early output, or holds more than the pane received, the card offers 查看完整输出, which opens a paged viewer over the task's complete stream through `jobs.readOutput` in pages of 65,536 bytes. A probe of the stderr stream decides whether stdout / stderr tabs are offered: they appear only once stderr has bytes, and they select the stream the viewer reads. The probe runs again once the task settles, because stderr may arrive late.

## Completion toast

When a listed task that the page has seen live settles while its output is not expanded in a shown surface, a top-center toast reads `<first line of the command> 已结束 · <outcome>` with a 查看 action that opens the popover, or the pinned panel, with that task expanded. Each task toasts at most once, and tasks already settled when the session first loads raise none.

## Transcript notice row

[`dsh-tool-jobs`](../../jobs/tool-jobs/README.md) logs a `user/message` whose plugin source carries `form: 'notice'` and `subject: { kind: 'job', id }` when a background job settles. The `job-notice` Definition claims that event exclusively for the chat target, so the generic context row never draws it. The row is titled `后台任务完成 · {jobId}`, `后台任务已停止 · {jobId}`, or `后台任务已失败 · {jobId}` by how the job ended, with the outcome and duration on the right, and shows the command on a second line: its first line by default, expandable to the whole command in an internally scrolling box, with 复制命令 copying the raw command. 查看输出 reveals the task in the popover or the pinned panel through a plugin-level store carrying the job to reveal, opening the popover when it is closed. When the mirror no longer holds the job, because the service restarted, the row is titled `后台任务已结束 · {jobId}`, says the task ended with the service restart, and offers no action.

This list presents shell and terminal background tasks; asynchronous subagent Sessions keep their own identity in the [subagent catalog](../ui-subagent/README.md), which contributes the 子代理 group of the same surface, and durable prompts contribute the 定时任务 group through [`ui-scheduler`](../ui-scheduler/README.md) — both use Session controls rather than this registry, and the session header carries no separate entry for either. Styling uses tokens only; copy goes through the package's own `job` locale namespace. Registrations are Cordis effects: disposing the plugin retracts the Definition, the dictionaries, the factory with its slot, and every entry. The [Web background-job display Agent Note](../../../.agents/notes/implemented/feature/2026-08-08-web-background-job-display.md) records why task state reaches the browser as a mirrored frame, and the [background-tasks panel Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-background-tasks-panel.md) records why per-session activity consolidates into this surface.

## Keyboard shortcuts

Over the optional `shortcuts` edge ([dsh-client-shortcuts](../shortcuts/README.md)) the plugin registers `jobs.toggle` (Alt+Shift+J; Cmd+Option+J on macOS) on `ctx.layout.toggleJobsPinned()`, the pin control's own verb, in every focus region. The [application shortcuts Agent Note](../../../.agents/notes/implemented/feature/2026-12-29-application-shortcuts.md) records the keys.

## Model Experience

None, as this package renders host-computed registry state and a durable notice for humans and touches no prompt, schema, stream, or tool result. The model's own view of the same jobs stays with [`dsh-tool-jobs`](../../jobs/tool-jobs/README.md); the human `jobs.kill` deliberately does not claim the terminal report, so the model still receives its completion notice.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

- **The stdout / stderr tabs sit in the row's footer, not inside the viewer** — `PagedTextViewer` exposes a title, one `load`, and labels, with no seat for a tab strip, so the tabs select the stream the viewer opens on instead of switching streams while it is open.
- **The toast observes one session at a time** — a settle is announced only when the header entry of that session is mounted and saw the task live; a task that settles while another session is current raises no toast.
- **The list is not the registry's own set** — it shows what one session can see through the wire view, so a job owned by another session never appears here, and a process restart empties the list while the transcript keeps the notices of the jobs it started. An unowned job (one started without a live `Agent`) is the opposite case: it reaches every session's list, matching what `list(caller)` reports to every caller.
