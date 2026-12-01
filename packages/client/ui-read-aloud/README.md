# @deepseek-ai/dsh-client-ui-read-aloud

English | [中文](README.zh.md)

This Client plugin adds a Read aloud control to the action row under each finalized assistant reply. A click reads the reply through the `readAloud` Remote and plays the audio in the browser. The plugin requests one segment at a time, each only when little of the received audio is still unplayed, so stopping early leaves the later segments unsynthesized and unbilled.

## Control

The control registers as `read-aloud` in `conversation.chat.assistant-actions` (order 20, after the feedback pair) and is offered only while the Host's `status()` answers `ready`; the plugin asks once per activation and again on every connection reset, and renders nothing until then. While idle it shows a speaker with the tooltip Read aloud; from the click until sound, and whenever playback waits for audio, it shows a turning glyph with the tooltip Loading…; while audio plays it shows a stop glyph with the tooltip Stop reading. A click starts the reading of that message, or stops the reading or loading in progress. Starting another reply stops the one in progress.

One reading runs at a time per plugin. The reader asks the Host for the plan, then for each segment waits until the player holds at most `dispatchBelowMs` of unplayed audio, requests the segment, decodes its base64 PCM, and queues it. A stop aborts the request in flight, closes the audio output, and returns to idle; the control's unmount — when its message or Session leaves the screen — stops the reading of that message too. A failed plan or segment stops the reading and reports the Remote code and message through `console.warn`.

Playback uses one `AudioContext` per reading, opened while the click is handled so the browser lets the output start; each segment's buffer starts exactly where the previous one ends, and after a gap in arrival the next one starts at once.

## Model Experience

### Browser playback

#### What the model sees

Nothing: the control plays transient audio in the browser through `ctx.remote.readAloud` and submits nothing to the Agent.

#### Token effect

None; no tokens are contributed, replaced, or capped.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

- **No pause, progress display, or speed control** — one reading at a time, and a reading stops when its message's control unmounts, which includes layouts that unmount the conversation. Playback needs a browser that lets the page open an audio output after a click.
- **Status is pulled, not pushed** — readiness is asked for at activation and on a connection reset only; a key stored or removed on the Host shows at the next re-check or the next failed click, not at once.
- **A failed segment is reported through the console** — no toast or inline notice is rendered; the reading simply stops and the control returns to idle.
