# @deepseek-ai/dsh-client-ui-tool

English | [中文](README.zh.md)

Client Tool presentation plugin. `ui-conversation` dispatches each ordered `tool-call` Conversation Node through the matching key of `conversation.chat.node`; this package renders its root and Code Dispatch children, then dispatches every atomic call through the keyed `tool.call.toolview` slot. Unregistered Tool names use the generic card.

Business UI packages register only their wire Tool names and atomic views. They do not pair Session events, rebuild the transcript, or own root/subcall topology. The Runtime remains authoritative for call/result pairing, lifecycle, and recursive `subCalls` projection; the conversation view remains authoritative for ChatFlow placement.

## Rendering contract

`ToolCallTree` receives one root `ToolCallBlock` that already contains recursive `subCalls`, selection state, the session `cwd`, and Host callbacks for opening files and inspecting calls. It recursively walks the standard call blocks and sends the root and children at every depth through the same atomic dispatch path, without subscribing to a separate parent-to-children map.

Each root and child wrapper preserves the `data-chat-anchor-key="call:<id>"` and `data-chat-call-id` DOM contract used for paging and selection.

The package also fills `conversation.details.tool` with `ToolDetails`. The row and details renderers share the same pure card models for `terminal`, `read`, `diff`, `search`, and `web` render intents. Unknown intent tags and malformed wire card data fall back to flattened Tool result text. A settled result's image blocks never join that text: they render inline beneath the row (chat) and in the details panel as the model-side view — the owner-supplied `loadModelImage` loader resolves the projected request bytes through the session-authorized attachment route, and the shared attachment gallery handles sizing and the lightbox. Every string a row, a card, or the details body draws passes through the conversation's text mask first: the call tree and the details renderer bind `sentUserText.mask` through their inject `hooks` compartment (`useTextMask`), the tree hands the bound mask to every keyed view as `maskText`, and the pure card models conceal a credential the display rules recognize in the command line, the output, a card's text, the summary, and the flattened result — never in a path or a URL, which an open action also uses. The frozen `block` a view receives is never masked: it is the call exactly as the tool ran it and the model read it. The details panel's gallery renders through `conversation.details.tool.images`, declared by this package's details entry and occupied by the shipped model-side gallery at priority 100 — a lower-priority registration replaces exactly the details presentation, and disposal restores it; the chat-row gallery sits inside the keyed toolview entries' own layout and keeps the direct gallery.

Generic rows classify known Tool names into search, read, shell, write, edit, code, or generic variants. Running, successful, failed, and interrupted lifecycle states come only from the frozen call/result slice. A call known only from streamed named tool-call deltas renders a non-expandable preparing row (`phase: "preparing"`); file mutations and shell commands show their streamed argument prefix as whole-kilobyte progress through the `tool` namespace dictionary, and the promoting `tool/call` replaces the row with the dispatched material. File paths resolve against the session `cwd` only when the user invokes the Host open-file callback; presentation code does not read Session services.

## Atomic Tool views

An owning business package registers its wire Tool name into `tool.call.toolview`:

```ts ignore-check
ctx.slots.inject('tool.call.toolview', () =>
  ctx.slots.register({
    name: 'tool.call.toolview',
    key: '<wire tool name>',
  }, BusinessToolRow))
```

The owner payload is `ToolCallOwnerProps`: `callId`, `toolName`, the frozen `block`, optional `cwd`, plain `openFile`/`inspect` callbacks, and the optional `maskText` display mask — apply it to text a view draws, never to the `block` it answers from. An interactive view (a question's options, a plan's decision) submits from the block as written. The registration receives the normal session slot runtime share. It does not receive React nodes, Runtime services, or root/subcall knowledge.

This package currently owns the generic fallback and the built-in shell/pwsh, read, write/edit, grep/glob, web, todo, question, and Code Dispatch presentations. `ui-skill` demonstrates a business-owned registration for `skill`.

Card-specific limits and fallback rules remain in the owning [terminal](../../../.agents/notes/implemented/feature/2026-07-28-web-terminal-card.md), [diff](../../../.agents/notes/implemented/feature/2026-07-30-web-diff-card.md), [read](../../../.agents/notes/implemented/feature/2026-07-30-web-read-card-frontend.md), [search](../../../.agents/notes/implemented/feature/2026-07-30-web-search-card.md), and [web](../../../.agents/notes/implemented/feature/2026-07-30-web-result-card-frontend.md) notes.

## Model Experience

None, as this package renders already logged Tool calls and results without altering model requests, Tool execution, or session events.

#### KV Cache effect

None. The package is client-only presentation.

## Known Limitations and Deferred Work

- The Host excludes `run_code` from PTC program bindings, so production events produce one dispatch level; the recursive Runtime/UI contract supports nesting.
- First-party Tool views are colocated here and can move to their owning business packages independently through the keyed slot.
- Tool copy reuses the `ui-conversation` locale namespace.
- Masked Tool text has no reveal control and its copy actions copy the masked string; the trajectory view is where the original is read back. The `todo`, question, and plan views draw their interactive material as written ([display-only concealment Agent Note](../../../.agents/notes/implemented/feature/2026-12-03-display-only-credential-concealment.md)).
