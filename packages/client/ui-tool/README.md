# @deepseek-ai/dsh-client-ui-tool

English | [中文](README.zh.md)

Client Tool presentation plugin. `ui-conversation` dispatches each ordered `tool-call` Conversation Node through the matching key of `conversation.chat.node`; this package renders its root and Code Dispatch children, then dispatches every atomic call through the keyed `tool.call.toolview` slot. Unregistered Tool names use the generic card.

Business UI packages register only their wire Tool names and atomic views. They do not pair Session events, rebuild the transcript, or own root/subcall topology. The Runtime remains authoritative for call/result pairing, lifecycle, and recursive `subCalls` projection; the conversation view remains authoritative for ChatFlow placement.

## Rendering contract

`ToolCallTree` receives one root `ToolCallBlock` that already contains recursive `subCalls`, selection state, the session `cwd`, and Host callbacks for opening files and inspecting calls. It recursively walks the standard call blocks and sends the root and children at every depth through the same atomic dispatch path, without subscribing to a separate parent-to-children map.

Each root and child wrapper preserves the `data-chat-anchor-key="call:<id>"` and `data-chat-call-id` DOM contract used for paging and selection.

A call whose Tool has the `code` row variant (`run_code`) renders as one program row: a header above the program's own source row and its sub-call rows. The header takes its title and icon from the one activity its direct sub-calls share — a hard-coded table in `sub-call-activity.ts` names the activity of each first-party Tool that has one: read, search, edit, commands, web, agents, plan, questions, tasks, sessions, skills, deliverables, plugins, and workflows. Sub-calls of different activities, a sub-call of a Tool the table does not name, and a program without a description all fall back to the generic `tool.title.generic` title. Several sub-calls add their count after the title (`×3`), and the description follows; before the first sub-call the description alone is the title. The description is the call's `description` argument, drawn through the conversation's text mask. The row starts open, closes from its header by click, Enter, or Space, and lists its rows again when reopened; the choice is local to the row and resets when the enclosing Turn remounts it. The source row under the header repeats no description and still opens the program and its output, where a failed program's error also reads. The header keeps the description of a failed or interrupted program and gives a closed one the same error or warning dot as every other row.

A call with more than 24 sub-calls (`SUB_CALL_LIST_LIMIT`) lists the first 20, followed by an omission row (`data-subcalls-omitted`) that states how many are hidden. Each activation of that row doubles the listed count, up to every sub-call. The listed count is local to the list, so closing and reopening the program row lists the first 20 again.

The package also fills `conversation.details.tool` with `ToolDetails`. The row and details renderers share the same pure card models for `terminal`, `read`, `diff`, `search`, and `web` render intents. Unknown intent tags and malformed wire card data fall back to flattened Tool result text. A settled result's image blocks never join that text: they render inline beneath the row (chat) and in the details panel as the model-side view — the owner-supplied `loadModelImage` loader resolves the projected request bytes through the session-authorized attachment route, and the shared attachment gallery handles sizing and the lightbox. Every string a row, a card, or the details body draws passes through the conversation's text mask first: the call tree and the details renderer bind `sentUserText.mask` through their inject `hooks` compartment (`useTextMask`), the tree hands the bound mask to every keyed view as `maskText`, and the pure card models conceal a credential the display rules recognize in the command line, the output, a card's text, the summary, and the flattened result — never in a path or a URL, which an open action also uses. The frozen `block` a view receives is never masked: it is the call exactly as the tool ran it and the model read it. The details panel's gallery renders through `conversation.details.tool.images`, declared by this package's details entry and occupied by the shipped model-side gallery at priority 100 — a lower-priority registration replaces exactly the details presentation, and disposal restores it; the chat-row gallery sits inside the keyed toolview entries' own layout and keeps the direct gallery.

Generic rows classify known Tool names into search, read, shell, write, edit, code, or generic variants. Running, successful, failed, and interrupted lifecycle states come only from the frozen call/result slice. A call known only from streamed named tool-call deltas renders a non-expandable preparing row (`phase: "preparing"`); file mutations and shell commands show their streamed argument prefix as whole-kilobyte progress through the `tool` namespace dictionary, and the promoting `tool/call` replaces the row with the dispatched material. File paths resolve against the session `cwd` only when the user invokes the Host open-file callback; presentation code reaches the session list and its job mirror only through the framework's `useSessions` seat and reads no Session service.

## Command rows and complete output

The `bash` key owns the command-first row. Collapsed, the COMMAND is the primary text — monospace, soft-wrapped, two lines at most, then a `+N 行` count — over one muted line carrying the tool title and the model-authored description (a failure's first line in the error color instead), with the latest non-empty output line (`最近: …`) under it while the command runs. The right-hand status area shows an elapsed timer while the command runs and, once it settles, a green dot for exit 0, a red dot with `退出码 N` (or the terminating signal) otherwise, an amber dot with `已停止` for a human stop, and the duration (result time minus call time). The expanded card is the `TerminalBlock` over the command and its output, with the copy-command, wrap, and search controls turned on.

While the call runs and the session's `jobsBySession` mirror holds its foreground job record (matched by `toolCall.callId`), the row polls `api.jobs.follow` every 500 ms from the last returned offset and shows the followed output as the `最近` hint and in the card's live output box; the poll stops with one last read when the job settles or the row unmounts. While the command runs with a live record, a two-press `停止` control on the row arms a confirmation that reverts after 2.5 s, and the second press sends `api.jobs.kill`. A refused or failed follow or kill renders inline and the follow keeps trying.

A settled call whose persisted result `meta` names a `jobId` (`{ jobId }`) did not finish: the command continues as that background job. The row stays in the running state with a `后台` tag, follows the job by that id, and once the job settles takes `退出码 N` / `已停止` / `已失败` and the duration from the job's own `status`, `exitCode`, and `signal`. A background start presents its result as a generic card, so there the job itself stands in as the call's terminal card: the job's label is the command and the followed ring the output. Once the mirror no longer holds the job, the result view's own output and exit status decide the row.

Complete-output footers render under the card through `TerminalBlock`'s `footer`. When the `tool/result` event carried an artifact, a bar shows `完整结果已保留`, the locator, and the byte count, and `查看完整` opens `PagedTextViewer` over `api.artifacts.read`. When the output's own `[output truncated; full output: …]` or `[some output was dropped from memory; full output: …]` notice names spill paths and the call's job record is still in the mirror, `输出已截断` with those paths and `查看完整输出` opens the viewer over `api.jobs.readOutput` (stdout, each page from the offset the previous one named). The generic row — every terminal tool without its own key, pwsh included — passes only the artifact footer through; it reads the job mirror nowhere.

The `job_output` key draws the job controller's result from its persisted meta. A read (`{ kind: 'read', jobId, text, status, detail? }`) titles the row `读取后台任务输出 · <jobId>` and expands to the job's command from the mirror (copyable) with the read delta as a terminal card and the model-facing status line `[status: …]` under it. An extraction (`{ kind: 'extract', jobId, path, bytes, lines, status, detail? }`) titles it `已提取后台任务输出 · <jobId>` and expands to the file path with a copy-path control, an Open control that places the file in the workbench as a document tab (falling to the Host opener when no workbench takes the request), the line and byte counts, and the status line. A call still running, or a result whose meta matches neither shape, lands on the generic card.

## Wire face

The plugin injects `connection` beside `slots`, `locale`, and `conversation`, and narrows the connection's api to `Pick<IApiClient, 'jobs' | 'artifacts'>` once per apply. The call-tree registration receives that face as its inject face `api` (its fallback row draws the artifact footer); the bash registrant declares `connection` on its own and hands the same two faces to the bash row the same way. A keyed view receives the face as plain data with one identity across renders; `job_output` needs no wire face and declares none. Its registrant instead hands the row the inject face `openDocument`, which asks the optional `chatDocumentOpener` service (the workbench) at click time and reports a missing or declining workbench as not taken.

## Atomic Tool views

An owning business package registers its wire Tool name into `tool.call.toolview`:

```ts ignore-check
ctx.slots.inject('tool.call.toolview', () =>
  ctx.slots.register({
    name: 'tool.call.toolview',
    key: '<wire tool name>',
  }, BusinessToolRow))
```

The owner payload is `ToolCallOwnerProps`: `callId`, `toolName`, the frozen `block`, optional `cwd`, plain `openFile`/`inspect` callbacks, and the optional `maskText` display mask — apply it to text a view draws, never to the `block` it answers from. An interactive view (a question's options, a plan's decision) submits from the block as written. The registration receives the normal session slot runtime share. It does not receive React nodes, Runtime services, or root/subcall knowledge.

This package currently owns the generic fallback and the built-in shell/pwsh, job_output, read, write/edit, grep/glob, web, todo, question, and Code Dispatch presentations. `ui-skill` demonstrates a business-owned registration for `skill`.

Card-specific limits and fallback rules remain in the owning [terminal](../../../.agents/notes/implemented/feature/2026-07-28-web-terminal-card.md), [diff](../../../.agents/notes/implemented/feature/2026-07-30-web-diff-card.md), [read](../../../.agents/notes/implemented/feature/2026-07-30-web-read-card-frontend.md), [search](../../../.agents/notes/implemented/feature/2026-07-30-web-search-card.md), and [web](../../../.agents/notes/implemented/feature/2026-07-30-web-result-card-frontend.md) notes.

## Model Experience

None, as this package renders already logged Tool calls and results without altering model requests, Tool execution, or session events.

#### KV Cache effect

None. The package is client-only presentation.

## Known Limitations and Deferred Work

- The Host excludes `run_code` from PTC program bindings, so production events produce one dispatch level; the recursive Runtime/UI contract supports nesting.
- First-party Tool views are colocated here and can move to their owning business packages independently through the keyed slot.
- Row titles are design literals outside any locale namespace. The program header's titles, the preparation copy, the command-first bash row, the job_output card, the terminal card's opt-in controls, and the paged viewer live in this package's `tool` namespace; status words, durations, and the terminal card's own labels reuse the `ui-conversation` locale namespace.
- Sub-call activities are a hard-coded table. A Tool it does not name — one a plugin or MCP server adds, or the compaction, hook, artifact, peer, quota, and MCP-resource Tools — leaves a program call that uses it on the generic title; Tools cannot register an activity, and a Tool whose wire name is configured (the subagent Tool's) is matched by that configured name only.
- A sub-call under a closed program row is not in the DOM, so a jump to its `data-chat-anchor-key` does not scroll until the row is opened.
- Masked Tool text has no reveal control and its copy actions copy the masked string; the trajectory view is where the original is read back. The `todo`, question, and plan views draw their interactive material as written ([display-only concealment Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-display-only-credential-concealment.md)).
