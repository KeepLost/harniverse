# 编码守则

[English](coding-guidelines.md) | 中文

本仓库的代码编写规则，采用 [C++ Core Guidelines](https://isocpp.github.io/CppCoreGuidelines/CppCoreGuidelines) 的体例：每条规则有固定的编号、理由和示例。一条规则如果换一个功能实现也同样适用，它就属于这里；描述某个功能、子系统或产品决策必须做什么的规则，归它的所有者：包的 README、[子系统页面](subsystems/README.md) 或 [Agent Note](../.agents/notes/README.md)。作者每次会话都需要的常设规则在 [AGENTS.md](../AGENTS.md) 和 [packages/AGENTS.md](../packages/AGENTS.md)；本项目实际发布过的缺陷类别是[防御性模式](defensive-patterns.md)。

编号与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 官方 `core-guidelines` 的编号一致，同一个引用在两个仓库里指同一条规则；这里只采纳下列规则。没有脚本检查它们，由[代码评审](../.agents/skills/dsh-code-review/SKILL.md)执行。引用规则时写它的编号，例如"违反 G.4"。完成一项改动之前，对照每条规则审查它新增或修改的代码：修正每一处违反，或在改动说明里写明该规则为何不适用。一项改动不需要迁移它本来不会触及的代码。

## G：通用

### G.4：只存状态，派生值用函数计算

由其他字段决定取值的字段不落存储，由函数从它们计算得出。

存下来的派生值，只有在每一次写入其来源时也更新它才正确：新的写入路径、提前返回、或两次写入之间抛出的异常都会让它变错，没有任何东西报告这个差异，而读者发现存储值与来源不一致时，无法判断哪一个是对的。函数把这层关系写在唯一一处。只有在计算它的成本经过测量之后，存储副本才成立，并且由其所有者在来源提交的时点更新它。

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

`drain()` 清空了 `messages`，却让 `queued` 停在旧值。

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

### G.5：不嵌套条件表达式

条件表达式把一个判断与两个值配对，每个都一眼可读：`condition ? whenTrue : whenFalse`。判断和两个值里都不再出现另一个条件表达式，且每个值是字面量、标识符或成员访问；需要计算的值移入 `const`、`if` 链或查找表。

藏在判断或值里的条件掩盖了第二个决定：读者得先理清哪个判断管哪个值，而 `a ? x : b ? y : z` 这样的链读起来像一张情形列表，最后一个情形悄悄覆盖了其余全部取值。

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

### G.6：不把特定消费方的需要放进基础设施

基础设施——核心循环、注册表、Service Definition、工具函数——不携带只为某一个消费方而存在的分支、参数、回调或选项。

基础设施服务所有消费方，为某一个加进去的分支会进入全部消费方的行为和契约，并且在该消费方消失后仍然留着，因为没有人能判断删掉它是否安全。反向依赖还使基础设施无法独立启动、测试或替换，并可能让依赖图成环。需要留在消费方那里：它通过基础设施文档化的扩展点注册，或者闭包持有构造时交给它的一项能力。对能力 seam 而言，这就是包规则[为所有当前消费方设计 Service Definition](../packages/AGENTS.md)。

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

## F：客户端

### F.1：先用 CSS 完成布局与动画，再用 JavaScript 测量

布局、尺寸、可见性和动效先写在 CSS 里——文档流、`flex` 与 `grid`、容器查询、过渡、动画、滚动吸附——然后才用 JavaScript 测量元素。只有在 CSS 无法表达某个值时 JavaScript 才测量，例如一个元素要让开另一个元素的实时高度；这时也只在该值变化时写入样式。

大多数布局和动效不需要精确测量，让浏览器自行重排就能满足需要。在 JavaScript 必须测量的地方，要约束的是对 `offsetHeight` 或 `getBoundingClientRect()` 的反复读取、`useLayoutEffect` 里的重复工作及其引发的重渲染；用观察器处理布局或可见性，正是重新追问 CSS 为何做不到的信号。CSS 自身也有代价：宽泛的 `:has()` 选择器、沿深层继承链传递的自定义属性，会让一处局部改动引发大范围的重算样式。[ConversationRoot.tsx](../packages/client/ui-conversation/src/client/skeleton/ConversationRoot.tsx) 保留一处测量——composer（输入区）的高度——因为回到底部的控件要让开它。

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
