# @deepseek-ai/dsh-text-to-speech-deepseek

English | [中文](README.zh.md)

DeepSeek cloud speech synthesizer provider for `ctx.textToSpeech`, registered under `'deepseek-tts'` by default. Each text goes to one `POST /tts` under the configured base URL and comes back as chunked raw headerless signed 16-bit little-endian mono PCM at 24 kHz (`content-type: audio/pcm; rate=24000; encoding=signed-integer; bits=16; channels=1`). The service bills by submitted characters, so no request is retried. Activation sends no text and contacts no service.

## Request

`providerId` (default `'deepseek-tts'`) is the registration id the read-aloud row selects. `baseURL` (default `https://api.deepseek.com/v1/tools`) names the tools API the `/tts` path is appended to. `apiKeyEnv` (default `DEEPSEEK_API_KEY`) names the credential holding the API key. `voice` (default `'stella'`, the female voice; `tide` is the male voice) leads the provider's voice list, so it is the voice a request without one speaks with; activation refuses a voice the service does not offer. `idleTimeoutMs` (30,000) bounds each wait for the next audio bytes while a consumer is pulling, the first bytes included, and `408`/`504` answers and a silent service are reported as `timeout`.

The API key comes from the credentials seam — the same `DEEPSEEK_API_KEY` the Models page writes — and is resolved again for every availability inspection and every request, so a rotated key applies at once and nothing is sent while none is stored: the provider answers `unavailable` with `api-key-missing`, and a synthesis attempt fails as `api-key-invalid` with the storing guidance. Without the credentials seam the launching environment is the whole credential plane.

Each request carries `text`, `voice_id`, `format: "pcm"`, and `filter_markdown: false`, because the caller sends text that is already plain; redirects are refused. HTTP 401 is classified from the status alone as `api-key-invalid`; 400 and 413 mean `text-rejected`, 402 `quota-exceeded`, 404 `service-unavailable`, 408 and 504 `timeout`, 429 and 503 `rate-limited`, and any other status `service-error`. A JSON body under status 200 is an error report, not audio. The service's own message rides the failure, bounded to 200 characters read from at most 16 KiB; a reply without audio, or one whose audio ends early, is `service-error`; a transport failure is `service-unavailable`. Failures log the endpoint path, the status, and the service's message under `[text-to-speech-deepseek]`, never the text or the key.

The API bills by characters where a Chinese character counts two and accepts at most 10,000 units per request, so the provider declares `maxCharacters: 5000`.

## Model Experience

### Cloud synthesis audio

#### What the model sees

Nothing: the provider sends text a consumer already holds to `POST /tts` and returns transient audio; no prompt, schema, or result it produces reaches a model request.

#### Token effect

None; no tokens are contributed, replaced, or capped.

#### KV Cache effect

No effect; no model request, message, or Session event changes.

## Known Limitations and Deferred Work

- **No complete-vs-truncated signal** — the PCM stream carries no length, so a reply that ends cleanly before all audio was sent cannot be told from a complete one. The service detects the language from the text and accepts no language choice and no speech rate.
- **Availability is pulled, not pushed** — the provider keeps no cached availability, so a consumer that wants to know whether a key is stored asks `availability()` per call; nothing notifies it when the credential changes.
- **One credential kind** — only the API key is supported; the official provider's account sign-in is not offered here.
