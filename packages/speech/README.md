# speech/ — voice input capability family

English | [中文](README.zh.md)

This family turns microphone recordings into composer text: one recognizer seam, three shipped recognizers (host-local SenseVoice, an OpenAI-compatible cloud chain, and the DeepSeek cloud API), one settings namespace, and one browser surface (the composer microphone and its Settings section).

| Package | Role | ctx key |
|---|---|---|
| [`speech/`](speech/README.md) | Defines the recognizer registry, preferences, and WAV intake validation | `ctx.speech` |
| [`speech-sensevoice/`](speech-sensevoice/README.md) | Local SenseVoice provider: pinned sha256-verified assets, ordered source fallback, lazy native binding | registers on `ctx.speech` |
| [`speech-openai/`](speech-openai/README.md) | OpenAI-compatible cloud provider over an ordered endpoint chain | registers on `ctx.speech` |
| [`speech-deepseek/`](speech-deepseek/README.md) | DeepSeek cloud provider over `/v1/tools/asr`, keyed by the stored `DEEPSEEK_API_KEY` | registers on `ctx.speech` |
| [`speech-settings/`](speech-settings/README.md) | Persists the `speech` settings namespace and bridges it into the registry | registers on `ctx.settings` |
| [`text-to-speech/`](text-to-speech/README.md) | Defines the speech-synthesis registry: named providers streaming 16-bit mono PCM, request resolution, and classified failures | `ctx.textToSpeech` |
| [`text-to-speech-deepseek/`](text-to-speech-deepseek/README.md) | DeepSeek cloud synthesizer over `/v1/tools/tts`, keyed by the stored `DEEPSEEK_API_KEY`, one billed request per text, no retry | registers on `ctx.textToSpeech` |
| [`read-aloud/`](read-aloud/README.md) | The `readAloud` Remote: plans a stored assistant reply into segments and synthesizes one per call through `ctx.textToSpeech` | `ctx.readAloud` |

The browser half lives in [`client/ui-voice-input`](../client/ui-voice-input/README.md); the Remote surface (`speech.transcribe`, `speech.prepare`, capability `harniverse.operate`) lives in the API gateway. The read-aloud line has its own browser half in [`client/ui-read-aloud`](../client/ui-read-aloud/README.md) and its subsystem page in [read-aloud.md](../../docs/subsystems/read-aloud.md). The absorption decision and its verification are recorded in the [voice-input Agent Note](../../.agents/notes/implemented/feature/2026-10-03-voice-input.md).
