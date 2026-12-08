# Coding guidelines

English | [中文](coding-guidelines.zh.md)

Rules for writing code in this repository, in the manner of the [C++ Core Guidelines](https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines): each has a stable ID, a reason, and an example. A rule belongs here when it would still apply if the code implemented a different feature. A rule about what one feature, subsystem, or product decision must do lives with its owner: the package README, the [subsystem page](subsystems/README.md), or an [Agent Note](../.agents/notes/README.md). Standing orders an author needs in every session are in [AGENTS.md](../AGENTS.md) and [packages/AGENTS.md](../packages/AGENTS.md); bug classes that shipped here are [defensive patterns](defensive-patterns.md).

IDs match the official `core-guidelines` of [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), so one citation names the same rule in both trees; only the rules below are adopted here. No script checks them: [code review](../.agents/skills/dsh-code-review/SKILL.md) applies them. Cite a rule by its ID, for example "violates G.4". Before finishing a change, review the code it adds or modifies against every rule: fix each violation, or state in the change why the rule does not apply. A change does not have to migrate code it does not otherwise touch.

## G: General

### G.4: Store only state, and compute a derived value with a function

A field whose value is decided by other fields is not stored; a function computes it from them.

A stored derived value is right only while every write to its sources also updates it: a new write path, an early return, or an exception between the two writes leaves it wrong, nothing reports the difference, and a reader who finds the stored value and its sources in disagreement cannot tell which one is right. A function states the relation in one place. A stored copy is justified by a measured cost of computing it, and then its owner updates it at the commit point of its sources.

```ts
/** Messages queued for one agent. */
export class Followups {
  private readonly messages: string[] = []
  queued = 0

  push(message: string): void {
    this.messages.push(message)
    this.queued += 1
  }

  drain(): readonly string[] {
    return this.messages.splice(0)
  }
}
```

`drain()` empties `messages` and leaves `queued` at its old value.

```ts
/** Messages queued for one agent. */
export class Followups {
  private readonly messages: string[] = []

  push(message: string): void {
    this.messages.push(message)
  }

  get queued(): number {
    return this.messages.length
  }

  drain(): readonly string[] {
    return this.messages.splice(0)
  }
}
```

### G.5: Never nest a conditional expression

A conditional expression pairs one test with two values that each read at a glance: `condition ? whenTrue : whenFalse`. Neither the test nor an operand holds another conditional expression, and an operand is a literal, an identifier, or a member access; a computed operand moves into a `const`, an `if` chain, or a lookup table.

A conditional inside a test or a value hides a second decision: the reader has to work out which test owns which value, and a chain such as `a ? x : b ? y : z` reads as a case list whose last case silently covers every remaining value.

```ts
export type Failure =
  | { readonly kind: 'abort'; readonly at: number }
  | { readonly kind: 'timeout'; readonly limit: number }
  | { readonly kind: 'error'; readonly message: string }

export function reasonFor(failure: Failure): string {
  return failure.kind === 'abort' ? `aborted at ${failure.at} ms`
    : failure.kind === 'timeout' ? `timed out at ${failure.limit} ms`
    : failure.message
}
```

```ts
export type Failure =
  | { readonly kind: 'abort'; readonly at: number }
  | { readonly kind: 'timeout'; readonly limit: number }
  | { readonly kind: 'error'; readonly message: string }

export function reasonFor(failure: Failure): string {
  if (failure.kind === 'abort') return `aborted at ${failure.at} ms`
  if (failure.kind === 'timeout') return `timed out at ${failure.limit} ms`
  return failure.message
}
```

### G.6: Keep a specific consumer's need out of infrastructure

Infrastructure — a core loop, a registry, a service Definition, a utility — carries no branch, parameter, callback, or option that exists for one consumer.

Infrastructure serves every consumer, so a branch added for one enters the behavior and the contract of all, and it stays after that consumer is gone because nobody can judge it safe to delete. The reverse dependency also keeps the infrastructure from starting, being tested, or being replaced on its own, and can turn the dependency graph into a cycle. The consumer keeps its need: it registers through the extension point the infrastructure documents, or closes over a capability handed to it at construction. For a capability seam this is the package rule to [design Service Definitions for all current consumers](../packages/AGENTS.md).

```ts
export interface TranscriptOptions {
  /** Draw the goal summary in place of the transcript. */
  goalSummary?: boolean
}

export function renderTranscript(options: TranscriptOptions): string {
  return options.goalSummary === true ? 'goal summary' : 'transcript'
}
```

```ts
export interface TranscriptPart {
  readonly order: number
  render(): string
}

const parts = new Set<TranscriptPart>()

/** Adds one part to the transcript; the returned function removes it. */
export function registerTranscriptPart(part: TranscriptPart): () => void {
  parts.add(part)
  return () => { parts.delete(part) }
}
```

## F: Client

### F.1: Let CSS lay out and animate before JavaScript measures

Layout, size, visibility, and motion are written in CSS — flow, `flex` and `grid`, container queries, transitions, animations, scroll snap — before JavaScript measures an element. JavaScript measures only for a value CSS cannot express, such as the live height of one element that another must clear, and then it writes a style only when that value changes.

Most layout and motion needs no precise measurement; letting the browser reflow satisfies the need. Where JavaScript does measure, bound repeated reads of `offsetHeight` or `getBoundingClientRect()`, repeated work in `useLayoutEffect`, and the re-renders they cause; an observer that handles layout or visibility is the sign to ask again why CSS cannot. CSS has a cost of its own: a broad `:has()` selector and a custom property inherited through a deep chain let one local change restyle a wide range. [ConversationRoot.tsx](../packages/client/ui-conversation/src/client/skeleton/ConversationRoot.tsx) keeps one measurement, the composer seat's height, because the back-to-bottom control clears it.

```ts
export function publishComposerHeight(seat: HTMLElement, scroller: HTMLElement): void {
  new ResizeObserver(() => {
    scroller.style.setProperty('--dsh-composer-height', `${seat.offsetHeight}px`)
  }).observe(seat)
}
```

```ts
export function publishComposerHeight(seat: HTMLElement, scroller: HTMLElement): void {
  let height: number | undefined
  new ResizeObserver(() => {
    if (seat.offsetHeight === height) return
    height = seat.offsetHeight
    scroller.style.setProperty('--dsh-composer-height', `${height}px`)
  }).observe(seat)
}
```
