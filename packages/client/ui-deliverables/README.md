# @deepseek-ai/dsh-client-ui-deliverables

English | [中文](README.zh.md)

Produced-files, presented-deliverables, and clickable-reference feature owner. The Node half registers final-response guidance with the system-prompt registry; the browser half registers the deliverables row a finished turn ends with into the chat view's `conversation.chat.turnTail` hole and links matching inline-code references in the closing prose. The shipped Web patch is the only composition that loads this package. Removing its one cordis.yml entry removes the guidance, row, and prose links together.

`deliverablesDefinition` folds each Turn's successful mutation calls into engine-published `DeliverablesTurnData`; `producedForClosing` reads that data with the closing Assistant seq. The vocabulary is the mutation tools' own follow-along `locations`, never the closing prose: a produced file is listed whether or not the model remembered to name it. A mutation is recognized by render intent, not tool name — a diff card, or a generic card whose `kind` is `edit` (the shape `str_replace_editor`'s insert presents) — so a new mutation tool joins by declaring what it does. Reads, deletes, and failed calls contribute nothing; a path appears once per Turn in first-seen order. The Conversation Location index owns Turn membership, so a Turn that mutates and then ends without content text cannot spill into the next Turn's row.

The same fold carries declarations from the [`present` tool](../../deliverables/tool-present): `deliverables/presented` events pass a structural wire check (`isPresentedData`) before entering the Turn data, so malformed durable data degrades to an ignored event instead of a broken row. `presentedForClosing` keeps the latest declaration per path in first-declared order before the closing seq — the declarative counterpart of the produced vocabulary: files the model explicitly handed over show even when no mutation call recorded them.

`ProducedFiles` renders the row between the closing message's body and its IconActions footer: a quiet label and one measured file lane. It shows the largest leading prefix that fits (up to six chips; basename text, full path as the `title`) while reserving the exact localized `+ N files` width, so the remainder stays visible without wrapping or horizontal scrolling. Declared deliverables render as a second wrapping lane under the same opener — each chip carries its description in the `title` beside the path, and a Turn that only declares files omits the produced lane entirely. Each chip opens in the workbench's document view — the preview a tree click opens, readable from a remote browser — through the optional `chatDocumentOpener` service (`ui-conversation` declares the contract, `ui-workspace` provides it): the path, absolute or relative to the Session cwd, resolves inside the Workspace that accounts the Session, and the document shows in the center view once its read lands. The view declines a Session no Workspace accounts for or a file outside it, and hands back a file it cannot read; the owner-supplied `openFile` — the same Host opener the tool rows use — answers both. An absent service keeps every chip on the Host opener. Decision record: the [produced-file links Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-produced-file-links-document-view.md). When files are hidden, a second-line **Show in folder** action opens the session workspace through that same owner path only while the page is loopback and the current Host handshake reports `canOpenPath`; direct remote Web and headless/container Linux Hosts omit the action by default. Design rationale: the [workspace file links Agent Note](../../../.agents/notes/implemented/feature/2026-07-31-web-workspace-file-links.md).

The closing prose carries the same vocabulary. This plugin provides the `chatFileMentions` service the chat view consults per closing message: `deliverablesFileMentions` resolves an inline-code token by exact path, or by being exactly the basename of exactly one path in the Turn's produced-plus-presented vocabulary — a basename two paths share stays inert rather than guessing, so a mention link can never open the wrong file or 404. A resolved mention keeps its code chip and takes the markdown sheet's link language — link-blue at rest, a dotted underline on hover/focus, exactly like URL-promoted inline code — with the full path as its `title`; mentions never render inside anchors or streaming text. Opening a mention takes the chip's route: the document view first, the Host opener for a decline or a file the view cannot show. Decision record: the [inline file mentions Agent Note](../../../.agents/notes/implemented/feature/2026-08-07-web-inline-file-mentions.md).

The Node half registers the static `ui:deliverable-file-references` system-prompt section. It asks the model to mention the primary files it successfully created or modified and to write those and any other changed-file references as Markdown inline code, using the exact file-tool path or a basename only when unique within the Turn. The guidance makes the renderer's accepted syntax explicit; it does not govern unrelated path discussions or widen the renderer's successful-mutation vocabulary.

## Model Experience

### Clickable file-reference guidance

#### What the model sees

One fixed paragraph instructs the model to name primary files from successful creation or modification calls in its final response and to format those and any other changed-file references as exact-path or unique-basename Markdown inline code, such as `out/report.html`.

#### Token effect

One fixed prompt paragraph whenever this package is loaded; no tool schema, tool result, or per-Turn context is added.

#### KV Cache effect

The section is static at order 190 for the lifetime of the package mount, so it remains in the reusable prompt prefix and does not change across Turns.

## Known Limitations and Deferred Work

- **Mention matching is exact path or unique basename only.** A suffix mention (`out/index.html` written as `index.html` resolves; `deep/out/index.html` written as `out/index.html` does not) stays inert; widening the matcher is deferred until a real closing-message shape needs it.
- **Files created indirectly by terminal commands remain outside the matching vocabulary.** Naming such a file in inline code does not make it clickable unless a successful mutation location also records that path — presenting it through the [`present` tool](../../deliverables/tool-present) is the declarative route in.
- **The presented lane wraps instead of measuring.** Declared deliverables render as wrapping chips with the description folded into the `title`; the fit-measured truncation (`+ N files`) applies to the produced lane only, because a declaration the model explicitly made should not be silently elided.
- **The document view shows what it can read.** A produced file the view cannot render — binary content that is neither text nor an allowlisted image or PDF, a file over the read limits — goes back to the Host opener: on a loopback desktop it opens in its application, and for a remote browser it stays unopened, as every file did before the document-view route existed.
- **Native folder handoff targets the Host desktop.** A browser reached through a non-loopback authority omits the action, as does a deployment reporting no native opener. SSH forwarding that makes a remote Host look loopback-local must set the gateway's `nativeOpen: false`; so must a headless macOS/Windows Host, a WSL deployment without working Windows interop, or any Linux desktop whose display/opener probe is a false positive. Identifying the operator-visible desktop remains deployment policy.
