# Agent Note：远程主机对循环恢复时再次丢失的连接保持重试

Status: implemented

[English](2026-12-08-remote-hosts-reconnect-loop-lost-again.md) | 中文

## Problem

已建立的连接丢失的会话进入 `reconnecting`，由一个循环按 `reconnectDelaysMs` 重试。循环已在运行时到达的丢失会交给该循环：状态变为 `reconnecting`，且不会启动第二个循环。这一交接把循环映射里的任何条目都当作运行中的循环，而条目会比循环的决定多活一个回合。当循环自己的 `connect()` 加入了一个已在进行的显式连接时，循环在该连接应答之后才恢复；如果应答的连接就在这一回合丢失，这次丢失被交给了一个已经决定退出的循环。随后条目被移除，状态停留在 `reconnecting`，在显式连接之前不会再有任何拨号。

macOS CI lane 在三个 PR 的 `continuity.spec.ts` 里遇到了它。该测试让一次显式连接在循环等待首个 1,500 ms 延迟期间恢复；在较慢的 runner 上，拨号比延迟更久，循环加入了它，随后发生这个竞态。把轮询放宽到二十秒毫无作用，因为状态从未离开 `reconnecting`。

## Decision

**只有存活的会话才结束循环。** `connect()` 应答之后，若当前会话的连接未被中止，循环返回；否则像一次失败尝试之后那样进入下一个延迟。在这一回合交给它的丢失由此像其他丢失一样被重试。

该测试现在是确定性的。[`fixture.ts`](../../../../packages/ssh/remote-hosts/tests/fixture.ts) 可以挂起一次 `open` 并在不中止的情况下放行；[`continuity.spec.ts`](../../../../packages/ssh/remote-hosts/tests/continuity.spec.ts) 中的新用例让显式连接越过循环的首个延迟，使循环加入它，再在连接应答的同一回合中止它，并期待第三次拨号。原测试保留其 8,000 ms 轮询。

## Alternatives considered

**在循环 await `connect()` 之前把条目从循环映射中移除。** 否决：该映射也是 `reachable()` 等待循环的方式，而正在拨号的循环仍处于重连中。

**中止处理器在发现循环已解决时启动新循环。** 否决：那需要检查 Promise 的状态，并且两个循环会拨号同一台主机。

**继续放宽测试的超时。** 否决：状态从未改变；更宽的轮询只是更久地等待同一个失败。

## Consequences

- 在应答的同一回合掉线的连接多花一个延迟和一次拨号，而不是一次手动连接。
- `disconnect` 仍然停止循环：它的中止让循环经延迟退出，与之前一样。

## Testing

新用例在之前的代码上失败，轮询之后状态仍为 `reconnecting`，修复后通过。`remote-hosts` 与 `remote-runtime` 套件通过（38 个文件，229 个测试），`remote-hosts/src/index.ts` 保持逐文件 100%。

## Related

- [remote-hosts](../../../../packages/ssh/remote-hosts/README.md)——循环所保持的重连契约。
