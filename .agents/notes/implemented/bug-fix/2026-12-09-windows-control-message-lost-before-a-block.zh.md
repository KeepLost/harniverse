# Agent Note：Windows 上程序写完控制消息后立即阻塞事件循环时，该消息可能丢失

Status: implemented

[English](2026-12-09-windows-control-message-lost-before-a-block.md) | 中文

## Problem

2026-11-22 至 2026-12-09 间，Windows 原生通道有八次运行挂在 `cancels a live program and closes its managed process with {…}` 上。每次都等满十分钟的平台测试超时后才失败。

该测试等待的是一个旁路 Promise：它在绑定里 resolve `entered`，await 这个 Promise 之后才取消；程序则是 `void tools.enter({}); for (;;) {}`。日志显示了这掩盖的事实：运行自己的计时器在 600 s 准点触发，清理在 10–130 ms 内完成，没有任何遗留。带默认期限时，运行早在 120 s 就已结束；不带期限时，子进程一直活到 dispose 将其结束。绑定调用从未到达 Host。

在 Windows lane 上以 Node 24.22.3 对真实场景做的探针找到了调用的去向：在调用前后各写一条 stderr 标记，两条标记都到达了 Host（150 次中的 2 次），而控制信道在 `run` 之后什么都没有收到。子进程发出了调用，消息却没有到达。丢失需要子进程在写入之后立即阻塞事件循环：

| 绑定调用之后的程序 | 运行次数 | 丢失 |
|---|---|---|
| 热循环 | 150 | 1 |
| 热循环，带 stderr 标记 | 150 | 2 |
| 无超时的 `Atomics.wait` | 100 | 5 |
| `setImmediate` 之后热循环 | 100 | 0 |
| await 该调用之后热循环 | 150 | 0 |

同样的管道形状换成一个普通脚本，300 次运行一次也没有丢失，所以 Node、libuv 与命名管道这一栈内的触发条件尚未隔离。在信道上使用阻塞写（`setBlocking(true)`）则每条消息都丢失（60 次中的 60 次）。

[CI 重跑根因笔记](2026-11-28-ci-rerun-root-causes.md) 曾把这次失败列为原因未明。同一窗口里 `persistent.spec.ts` 的“terminates after unacknowledged abort in a loop after await and recreates empty state”丢了停止前写出的文本；那次失败可能属于同一类，尚未诊断。

## Decision

**测试 await 该绑定，且等待绑定是有界的，并报告其运行如何结束。**

- `runtime.spec.ts` 运行 `await tools.enter({}); for (;;) {}`：取消时程序仍处在热循环中，而这次调用是能送达的那一种。
- [`programEntered`](../../../../packages/ptc-runtime/ptc-runtime-node/tests/setup.ts) 让绑定与运行的结束、一个时间预算赛跑。运行先结束时报出其结果；运行一直挂起时在预算处失败，而不是等到平台的测试超时。取消测试与 dispose 测试都使用它。
- 传输层的限制记入包 README，保持未解决。

## Alternatives considered

**保留未 await 的调用并放宽超时。** 否决：消息是丢了，不是来晚了，更宽的等待只是推迟同样的失败。

**在控制信道上使用阻塞写。** 否决：探针里每条消息都丢失，其原因没有继续追究。

**在控制描述符上用同步的 `fs.writeSync`。** 未采用：它在最小形状里能送达，但最小形状本来就不丢消息。保持挂起的写入会阻塞程序自己的线程直到 Host 读取，而会丢消息的形状没有用它试过。

## Consequences

- 取消测试不再覆盖“阻塞循环之前留下一次未 await 的调用”这一形状。该形状是一条明示的限制。
- 违反“Await tools and cleanup before returning”并随后阻塞事件循环的模型程序，在 Windows 上可能丢掉那次调用。运行在其期限处结束，没有该调用的记录。

## Testing

[`setup.spec.ts`](../../../../packages/ptc-runtime/ptc-runtime-node/tests/setup.spec.ts) 通过真实 provider 驱动辅助函数的三种结局：程序到达其绑定、程序在调用之前就返回、程序空转而不调用。两个受保护的测试在 Linux 上通过；上面的 Windows 数字来自本 PR 的探针提交。

## Related

- [ptc-runtime-node](../../../../packages/ptc-runtime/ptc-runtime-node/README.md)——已记录的限制。
- [CI 重跑根因](2026-11-28-ci-rerun-root-causes.md)——早先原因未明的失败。
