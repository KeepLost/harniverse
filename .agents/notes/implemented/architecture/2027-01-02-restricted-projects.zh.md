# Agent Note: 受限 PTC 中的类型检查项目和独立根对象

Status: implemented

[English](2027-01-02-restricted-projects.md) | 中文

## 问题

类型擦除无法检查工具返回值或编译模块图。把每次函数调用都经由 Host 序列化还会丢失闭包。多个全局对象需要能区分同名成员的共用查阅机制。

## 决定

[受限运行时](../../../../packages/ptc-runtime/ptc-runtime-node/README.md)每次调用可接受一个封闭的 TypeScript 项目。Worker 先检查虚拟入口及传入的依赖，再执行初始化。编译器和 QuickJS 共用相对路径解析。每次求值都使用新的客体及同一组权限。各绑定根提供声明，并能用独立的引用处理函数注册查阅对象身份。[工具方案](2026-12-31-session-tool-plans-and-restricted-ptc.md)提供 `tools` 并保留派发校验。

## Alternatives considered

**始终运行检查器。** 每次短查询都重建编译项目会增加开销。显式项目必须检查；提供方可为普通函数体选择启用。**使用 Node 解析。** 工作区包及其初始化副作用超出了受限客体的授权范围。

## Consequences

类型信息本身不占用模型上下文。诊断可在派发前阻止受检程序。初始化后的客体失败可能留下已完成的操作。只有可信代码能提供根初始化脚本。共享客体的模块之间没有隔离。

## Verification

[项目测试](../../../../packages/ptc-runtime/ptc-runtime-node/tests/project.spec.ts)覆盖两种入口、源码定位、导入、取消和根对象身份。[代理循环测试](../../../../packages/core/agent-loop/tests/sdk-disclosures.spec.ts)验证结构化结果、执行前报错和独立的披露校验。[发布入口测试](../../../../packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts)覆盖构建后的工作线程。这些检查覆盖单次运行内的模块，不保证持久化或跨权限共享。
