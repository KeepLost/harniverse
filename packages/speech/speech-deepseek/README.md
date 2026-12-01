# @deepseek-ai/dsh-speech-deepseek

English | [中文](README.zh.md)

DeepSeek cloud recognizer provider for `ctx.speech`, registered as `'deepseek'`. One multipart `POST /v1/tools/asr` per recording; the service detects the language itself and bills by audio duration, so no request is retried.

## Request

`baseURL` (default `https://api.deepseek.com/v1/tools`), `apiKeyEnv` (default `DEEPSEEK_API_KEY`), `timeoutMs` (30 s, the bound of one request including its response body), `maxRequestBytes` (8 MiB) and `maxDurationSeconds` (120, the limits of one recording), and `maxResponseBytes` (64 KiB, the largest answer read).

The API key comes from the credentials seam — the same `DEEPSEEK_API_KEY` the Models page writes — and is resolved again for every inspection and request, so a rotated key applies at once and nothing is sent while none is stored: `inspect` answers `unprepared` with the storing guidance. Without the credentials seam the launching environment is the whole credential plane. The recognizer is selected in Settings → Voice input; the shipped default stays `off`, so no audio leaves the host until the user chooses it.

A recording must be a canonical 16 kHz mono PCM16 WAV, as the composer produces, and is sent unchanged as the single `file` field of a body encoded as bytes (undici's `FormData` pump rejects unhandled when an upload is cancelled early). Redirects are refused. HTTP 401 is classified from the status alone; 400 and 413 mean the recording was rejected, 402 an exhausted balance, 404 that the deployment serves no recognition API, 408 and 504 a timeout, 429 and 503 rate limiting, and every other status is reported by its number. The service's own message rides the failure, bounded to 200 characters.

## Model Experience

### Cloud transcription results

#### What the model sees

The recognized `{ text }` becomes user-visible output only; nothing enters a model request directly.

#### Token effect

None; the recognizer contributes no tokens — only its returned text can reach a draft.

#### KV Cache effect

None; the package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **No streaming transcription and no language hint** — one request per complete recording; the service detects the language itself, so a `language` preference has no effect here.
- **Account sign-in is not offered** — the official provider also authenticates through a DeepSeek account; Harniverse holds API keys only.
- **No response caching** — identical recordings re-bill; the composer never replays a recording on its own.
