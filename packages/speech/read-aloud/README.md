# @deepseek-ai/dsh-read-aloud

English | [中文](README.zh.md)

`ctx.readAloud` serves the `readAloud` Remote namespace. It locates one finalized assistant message in the stored Session log, reduces its Markdown to the text a voice reads, cuts that text into segments, and synthesizes one segment per call through `ctx.textToSpeech`. The Client asks for the next segment only as playback approaches the end of the audio it holds, so text the listener has not reached is never submitted. Read-aloud adds no Session event and no model input.

## Remote surface

Typert has no stream mode here, so audio crosses as one Remote call per segment:

- `status()` (`harniverse.observe`) answers `{ state: 'ready', voices, voice, sampleRate }` while the configured provider is registered, synthesizes, and offers the configured voice, and `{ state: 'unavailable' }` otherwise — for example while no API key is stored.
- `plan({ sessionId, messageId })` (`harniverse.observe`) finds the append-origin `assistant/message` event and returns `{ segments, dispatchBelowMs, sampleRate, voice }`: half-open UTF-16 ranges of the message's read-aloud text, empty when there is no readable text. No text leaves the Host.
- `synthesize({ sessionId, messageId, start, end, voice })` (`harniverse.operate`) reads the message again, refuses a range that is not one of the plan's segments or a voice the provider no longer offers as `readAloud/stale-plan`, synthesizes that segment, and returns `{ pcm }`, the base64 of the segment's complete PCM. The Client's `signal` ends the provider request.

The provider is chosen by `providerId` (default `'deepseek-tts'`); `voice` (optional) selects one of its voices and defaults to its first voice. `segmentSeconds` (30, from 5 to 300) is the estimated spoken length of the text one synthesis request carries, and `dispatchBelowSeconds` (15, from 1 to 300) is how much received audio may remain unplayed when the Client requests the next segment. Shorter segments leave less paid audio unheard after an early stop and cost more requests and more restarts of intonation.

## Markdown and segmentation

Paragraphs, headings, quotes, and list items are read as one line each. Emphasis, links, and inline code keep their text. Code blocks (fenced and indented), tables, images, HTML blocks, rules, and footnote definitions are left out, and a source line break inside a paragraph is spacing while a hard break (two trailing spaces or a trailing backslash) is a new line. The extraction is a deterministic line-based pass owned by this package, because the Markdown parser the Client renderer uses lives in a browser-only package.

A segment closes at a sentence end once its estimate reaches `segmentSeconds`, at a clause mark or space from 1.5 times that, and anywhere from twice that. A remainder estimated at half the target or less stays in the segment before it, and no segment exceeds the provider's `maxCharacters`. Text without a letter or digit before, between, or after segments is in no segment. The estimate counts 200 ms for an ideograph, kana, Hangul syllable, or digit, 70 ms for any other letter, 300 ms for a sentence end, and 150 ms for a clause mark.

## Message lookup

The message is read from storage in pages of 256 raw events from the newest page backward, because the reply being read is usually near the end; a live Session is flushed first, because its newest events may not be stored yet. A Session that is neither live nor catalogued, and a message no page holds, answer `readAloud/message-not-found`. Every call derives the text and the segments again, which is why a changed configuration surfaces as `readAloud/stale-plan` on the next `synthesize`.

## Failures

`readAloud/message-not-found` — the Session holds no append-origin assistant message with that identity. `readAloud/stale-plan` — `range-mismatch` when the range is not a segment under the current configuration, `voice-not-offered` when the provider no longer offers the plan's voice. `readAloud/synthesis-failed` — a missing provider or a failed synthesis, with the provider's `SpeechSynthesisError` code in `details.code` when it classified one and the Host diagnostic in `details.reason`.

## Model Experience

### Read-aloud of stored replies

#### What the model sees

Nothing: `ctx.readAloud` reads stored replies and returns transient audio; no prompt, schema, or result it produces reaches a model request.

#### Token effect

None; no tokens are contributed, replaced, or capped.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

- **Only a finalized append-origin assistant message can be read** — a reply that is still streaming cannot, and a replacement copy on the model-visible surface cannot either. An empty-content assistant message (one that only hosts a max-tokens step's usage) has nothing to read.
- **The Markdown extraction is line-based** — setext headings, autolinks (read as nothing), and formulas are not understood: a `$…$` formula is spoken as written, and a line opening with a block-level tag is dropped to its next blank line. Double-underscore identifiers such as `__init__` keep their underscores.
- **Each segment is a separate synthesis** — intonation restarts at a segment border, and the estimate is tuned for Chinese and English, so a segment's real length differs from `segmentSeconds`. A reply whose audio ends cleanly before all of it was sent is read as complete, because the PCM stream carries no length.
- **One whole segment per call** — `synthesize` returns after the segment's complete PCM arrives, so playback of a segment starts only once it is fully synthesized; the pacing threshold hides this for all but the first segment of a reading.
