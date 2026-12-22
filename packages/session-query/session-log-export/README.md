# @deepseek-ai/dsh-session-log-export

English | [中文](README.zh.md)

Web Session export control over the host endpoints owned by `dsh-host-apiproxy`. The Host half registers `/export`; the browser half contributes exactly three rows — Copy Session as Markdown, Download session log, and Copy Session ID — to the Session Header More-actions menu, owns one download controller and one Markdown copy controller, and mounts the shared download dialog and the copy toast as root overlay entries. ZIP generation, the Markdown route, raw JSONL/zstd reads, descendants, attachments, backpressure, and HTTP error semantics remain owned by the [ApiProxy download implementation](../../host/apiproxy/README.md).

## Menu contract

| Row | Action |
|---|---|
| Copy Session as Markdown | Fetch `GET /api/session.markdown?sessionId=<id>` and write the returned transcript to the clipboard; a copied transcript, a failed Session read, and a refused clipboard write each report through the root overlay toast. |
| Download session log | Start the same ZIP download as `/export`. |
| Copy Session ID | Write the Session id to the clipboard; the outcome reports through the context-menu notice. |

The menu is this package's only Header entry: it registers nothing into `conversation.session.header.actions` or `conversation.session.header.utilities`. `dsh-client-ui-conversation` renders the trigger only while a plugin registers the `sessionHeader` target, and the copy and download rows are disabled while the matching operation is pending.

## Command contract

| Input | Result |
|---|---|
| `/export` | Record a human-command lifecycle; the submitting browser receives the local execution acknowledgment and downloads `GET /api/session.export?sessionId=<id>&includeDescendants=true`. |
| `/export <path>` | Return an error. Browser downloads choose their destination through the browser's ordinary download behavior. |

The command is mounted only by the Web bundle. The local `command/executed` acknowledgment triggers the slash download only after a successful `/export` result in the browser that submitted it; other tabs still render the durable command row without repeating the browser side effect. The menu's download row calls the same controller directly. Both entry paths issue a `HEAD` preflight, then hand the GET URL to the browser download manager without buffering the ZIP in JavaScript; they share in-flight collapsing, cancellation of the preflight on plugin disposal, preparation-error handling, browser save behavior, and the same root overlay dialog.

The Host download endpoint flushes a live root Session before `readRaw`, so a slash-triggered ZIP includes the `command/run` and `command/done` pair whose acknowledgment started the download. Cold persisted Sessions require no flush.

The root overlay dialog identifies the exporting Session by ID and reports preparation, download start, or failure; it stays mounted while the displayed conversation changes and shows one Session at a time in initiation order. Closing it does not cancel an in-flight download and does not reopen it when that operation later settles. One Session admits one active download at a time; repeated gestures share that operation.

## Composition

```yaml
- id: session-log-download
  name: '@deepseek-ai/dsh-session-log-export'
```

The Web bundle mounts the package beside `dsh-host-apiproxy`, `dsh-commands`, `dsh-client-ui-commands`, `dsh-client-ui-conversation`, `dsh-client-ui-context-menu`, and `dsh-client-ui-layout`. The conversation package owns the Header trigger, the context-menu package renders the shared popup and owns the Session-id notice, and layout declares `shell.overlay` for the download dialog and the copy toast.

## Model Experience

### Human `/export` control

#### What the model sees

Nothing. `/export` stays on the human-command plane, and the ZIP download does not enter model history.

#### Token effect

Zero. The command creates no model turn.

#### KV Cache effect

None. The log-only command lifecycle and browser download do not change the derived request prefix.

## Known Limitations and Deferred Work

- The download endpoint requires a persistence backend with a per-Session raw artifact. The shipped JSONL backend supports plaintext and zstd artifacts; SQLite export is not included in this change.
- This is a browser download, not a Host-path writer. The browser chooses the local destination; no Host path or native folder action is returned.
- The preflight reports failures found before ZIP streaming starts. A descendant or attachment failure after the browser accepts the GET is reported by the browser download manager, not by the modal.
- Markdown copy includes committed history only: an unsettled live token chunk has no committed text, so it is absent from the copied transcript.
- The Markdown copy is of the selected Session only; descendant Session logs remain in the ZIP download.
- The transcript text is buffered in memory before the clipboard accepts it, and browser clipboard limits can reject a large export.
