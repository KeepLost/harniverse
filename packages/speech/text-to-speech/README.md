# @deepseek-ai/dsh-text-to-speech

English | [中文](README.zh.md)

Speech synthesis Service Definition (`ctx.textToSpeech`): a registry of named providers that stream 16-bit mono PCM. The web app loads it as a plain row beside the DeepSeek provider (`@deepseek-ai/dsh-text-to-speech-deepseek`) and the read-aloud Remote (`@deepseek-ai/dsh-read-aloud`). The service synthesizes nothing itself and sends text to no provider other than the one a request names.

## Registry

A provider plugin registers one `SynthesisProvider` inside a `ctx.effect()`: its `info` (the branded `id`, a display name, `host-local` or `cloud`, the sample rate of its `pcm-s16le` mono PCM, `maxCharacters`, and `voices`, a non-empty list whose first voice is the default), an optional `availability()` inspection, and `synthesize(input, signal)`, an async iterable of audio bytes. A duplicate id and an empty voice list are refused without replacing the registered provider. The disposer `register()` returns is idempotent: it removes the provider, aborts the signal every stream of that provider received, and joins only the provider calls in flight, so a stream nobody pulls never delays an unload.

A consumer calls `listProviders()` for the registered facts, `provider(id)` for one provider, `resolve({ provider, text, voice })` to pin the exact provider and voice — a text longer than `maxCharacters` and a voice the provider does not offer fail explicitly, and an omitted voice selects the provider's first — then pulls `synthesize(spec, signal)`, whose cancellation combines the caller's signal with the registration's lifetime.

A provider reports a classified failure by throwing `SpeechSynthesisError` with one `SynthesisFailureCode`: `api-key-invalid`, `rate-limited`, `quota-exceeded`, `service-unavailable`, `text-rejected`, `timeout`, or `service-error`. Consumers localize the code and keep the message as a Host diagnostic.

`availability()` is resolved per call, like a credential: a provider that needs a stored key answers `ready`, `unavailable` with `api-key-missing`, or `failed` with a diagnostic, so a rotated or removed key reaches the very next inspection without a restart.

## Model Experience

### Synthesized audio

#### What the model sees

Nothing: the `ctx.textToSpeech` registry only routes text a consumer already holds; no prompt, schema, or result it produces reaches a model request.

#### Token effect

None; no tokens are contributed, replaced, or capped.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

- **One provider per request, no fallback** — a request names exactly one provider and a missing one fails as `service-unavailable`; the registry never tries another. Audio is 16-bit mono PCM only, and a stream that nobody pulls holds no provider call until its first pull.
