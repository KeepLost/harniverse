# @deepseek-ai/dsh-session-title-llm

English | [中文](README.zh.md)

Shared implementation policy for model-backed session-title providers. It resolves the auxiliary route, frames exact selected human messages as JSON, records the exact dispatchable request, applies a language-aware title instruction, enforces input and output budgets, composes timeout and caller cancellation, assembles the stream, and returns normalized text with exact source seqs, the provider/model route used to generate it, and the provider-reported token usage when the stream carried one.

This package is a library, not a Cordis plugin. The provider plugins call `registerSessionTitleLlmProvider()` with their cadence and message selector; it validates shared config and delegates each revision to `generateSessionTitleWithLlm()`, so registration, route, prompt, cancellation, and validation behavior cannot drift between them.

## Route and failure contract

`provider` and `model` are optional but must be supplied together as non-empty strings. The pair is the fixed title model: every title request targets it ahead of whatever model the session itself uses. The session's Model Profile must admit that concrete selection (`allowsConcrete` on the session's effective profile); when it does not, the request is refused before any dispatch or request record and no other model is tried. A fixed model whose provider has no adapter, whose model the provider rejects, or whose call fails for any other reason rejects through the ordinary failure path below. In every such case the session keeps the fallback title the title service already logged; the helper never falls back to the session model. Without the pair the route follows the session: the model policy's first concrete target for the session's logical target, else the exact provider/model route captured from the session's logged `request/header`, so an explicit refresh before any route exists needs the pair. The helper measures the final JSON-framed user prompt, including seq fields, wrappers, and JSON escaping, against `maxInputBytes` before logging or dispatch instead of truncating it. Timeout and caller cancellation are rechecked while consuming the stream and after it completes, so a late successful result cannot be accepted even if an interceptor or adapter ignores abort. Malformed or empty output, tool calls, and non-stop finish reasons also reject; the session-title service decides whether that rejection is an automatic warning or an explicit caller failure.

After route and input validation, the helper appends a log-only `session/title-llm-request` event directly through `Session` before model dispatch. It contains the title-provider id, exact source seqs, route, system prompt, message list, and output-token cap used by the call. The provider-reported usage of a completed call is not part of this record: the helper returns it with the result, and the session-title service records it on the accepted `session/title` event. Persistence observes the record eagerly; the append does not need a title-specific marker, cast, settlement queue, or flush. The dispatched envelope is deep-frozen, carries `purpose: 'session-title'`, and deliberately lacks dsh-agent-loop's process-local request identity. Interceptors stay aligned with the record while loop-only reconstruction observers do not compare it with the conversation header. The DeepSeek and pi-ai adapters map that purpose to thinking-disabled so the small output budget is reserved for visible title text; other adapters own their purpose-specific behavior. A later model failure leaves the request record intact; validation failures that never become dispatchable requests do not create one. The event stays outside derived model history.

## Configuration

Every field is required except the paired fixed model; there are no library defaults.

| Key | Contract |
|---|---|
| `targetWords` | Positive target word count for non-CJK titles. |
| `targetCjkCharacters` | Positive target character count for Chinese, Japanese, or Korean titles. |
| `maxInputBytes` | Positive UTF-8 byte ceiling for the final JSON-framed user prompt. |
| `maxOutputTokens` | Positive auxiliary generation token cap. |
| `timeoutMs` | Positive end-to-end deadline within the runtime timer limit. |
| `provider`, `model` | Fixed title model for every request; both or neither. Subject to the session's Model Profile authorization. |

While a `settings` service is mounted, `registerSessionTitleLlmProvider()` registers the composition entry as the base layer of the `session-title-llm` settings namespace and reads the live resolved section for every request, so a stored pair applies to later title requests only and never retitles a past session. The namespace runs the same validation as the entry — unknown keys, every limit, and the pairing rule — so a stored half pair is refused and the last good section stands. Without a settings service, or once one detaches, the composition entry is the configuration. One host composes at most one title provider, so both provider plugins share the namespace.

## Model Experience

### Auxiliary title request

#### What the model sees

The title model receives a fixed system instruction to return one concise unadorned title in the input language, including the configured word and CJK-character targets. Its one user message contains a JSON array of the exact selected human messages and their seqs.

#### Token effect

The auxiliary request consumes tokens according to selected input size and `maxOutputTokens`. It is separate from the main agent request and does not add title text or framing to agent history. When the adapter reports token accounting, that usage is recorded in `usage` on the accepted `session/title` event, beside the route in `source.model`. DeepSeek title calls disable thinking; the main conversation retains its configured thinking mode.

#### KV Cache effect

No main-request invalidation. Auxiliary cache reuse is provider-specific; the fixed instruction is reusable while the JSON message array changes with each revision.

## Known Limitations and Deferred Work

- The helper accepts text output only and rejects tool calls; structured-output adapters and provider-specific prompt variants are not exposed.
- Authorization is checked for the fixed model only. A Profile entry that pins a reasoning effort does not admit the effort-less title request, so such a fixed model is refused and the fallback title stands; the helper offers no reasoning-effort control.
- It enforces a byte ceiling for the whole framed user prompt rather than clipping individual messages or applying a retention policy.
