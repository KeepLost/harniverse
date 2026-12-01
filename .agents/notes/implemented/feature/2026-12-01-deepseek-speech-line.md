# Agent Note: the DeepSeek speech line — cloud recognition and paced read-aloud

Status: implemented

English | [中文](2026-12-01-deepseek-speech-line.zh.md)

## Problem

Wave 9 brought two voice rows this tree had no counterpart for: a DeepSeek cloud recognizer (row 14a) and read-aloud over a speech-synthesis seam (row 14c/d). Voice input offered SenseVoice or an OpenAI-compatible chain keyed by a settings secret; nothing recognized through the `DEEPSEEK_API_KEY` the Models page already stores. Nothing synthesized: an assistant reply could only be read on screen. Upstream builds both on an account-or-API-key `ctx.deepseekAuth` and streams PCM to the browser through a streaming Typert Remote, two seams this tree does not have.

## Decision

- **`speech-deepseek`** registers the `'deepseek'` recognizer: one multipart `POST /v1/tools/asr` per complete recording, the WAV as the single `file` field of a byte-encoded body, `redirect: 'error'`, never retried because the service bills by duration. The key is resolved through the credentials seam for every inspection and request (the `launchEnvironmentOf` fallback without that seam), so a rotated key applies at once and nothing leaves while none is stored. HTTP 401 is read from the status alone; the documented statuses become readable outcomes carrying the service's own message. The default recognizer stays `off`.
- **`text-to-speech`** is the Service Definition (`ctx.textToSpeech`): a provider registry whose disposer rejects later pulls, aborts, and joins calls in flight; `resolve()` pins provider and voice and refuses over-limit text or an unoffered voice.
- **`text-to-speech-deepseek`** registers `deepseek-tts`: `POST /v1/tools/tts` streaming 24 kHz signed 16-bit mono PCM, an idle deadline between chunks, and the upstream failure classes minus account sign-in (`api-key-invalid`, `rate-limited`, `quota-exceeded`, `service-unavailable`, `text-rejected`, `timeout`, `service-error`).
- **`read-aloud`** is the Host consumer and the `readAloud` Remote: `status` (observe), `plan` (observe) — a stored reply's Markdown is reduced to speech text and cut into segments of about 30 estimated seconds, and `synthesize` (operate) returns one segment's PCM as base64. The browser paces the requests: the next segment is requested once 15 s of received audio or less remain unplayed, so a reading stopped early never submits the segments after it.
- **`ui-read-aloud`** adds the speaker toggle to the assistant action strip, hidden until `status` is `ready`, playing through Web Audio with gapless scheduling.

Both endpoints were probed against the production service with a valid key before implementation (a 3.16 s synthesis and its recognition round trip); the suites run against loopback doubles and a real Loader composition with the file-backed credentials store.

## Alternatives considered

- **Port `ctx.deepseekAuth`.** It exists to choose between an account sign-in and an API key; the account family is a standing rejection here, so the seam would have one candidate.
- **Stream PCM through the Remote as upstream does.** Our Typert has no stream mode; a per-segment request keeps one Remote call per billed synthesis and the pacing rule intact.
- **Synthesize the whole reply in one request.** A reading stopped early would have paid for every segment.
- **Serve audio over an authenticated HTTP route.** One more transport surface beside the Remote the client already mounts, for no gain at segment granularity.

## Consequences

Selecting `DeepSeek cloud` in Settings → Voice input sends recordings to DeepSeek with the stored key; the action strip of every finalized assistant reply gains a read-aloud control once a key is stored and the synthesizer row is mounted. Each segment is a separate synthesis, so intonation restarts at segment boundaries; a segment plays only once fully synthesized; a reply that ended cleanly before all audio arrived cannot be told from a complete one. Readiness is re-checked on activation and on connection reset only.

## Testing

RED first for every behavior, then GREEN: `speech-deepseek` 2 files / 19 tests, `text-to-speech` 6, `text-to-speech-deepseek` 26, `read-aloud` 30 plus a built-exports e2e over the generated Typert artifacts, `ui-read-aloud` 32 — per-file 100 % coverage with 100 % thresholds on every source file of the five packages; the real Loader compositions mount the credentials store, the registry, and the provider row and drive a recognition and a synthesis end to end against loopback doubles; `ui-voice-input` and `speech-settings` suites cover the new recognizer option; the repo-wide typecheck, build, changed-file lint, knip, and every documentation and static gate run individually.
