# ADR-014：Invocation Context 与 Runtime Pool/Lease

- 状态：已采纳（Phase 4）
- 日期：2026-12-19

## 背景
见 `docs/PHASE4-SESSION-SCHEDULING.md`；Phase 4 需要 Session 隔离、有界并发、Invocation Context 隔离、Run Ownership 与安全 Recovery Bootstrap，同时保留 Phase 1～3 的领域模型、持久化与旧协议。

## 决策
1. RunContext 与 InvocationContext 均在 `kernel/runtime/run-context.mjs`；不新建重复 Context 抽象或全局 current。Invocation 作用域用 Node 内置 AsyncLocalStorage，仅覆盖当前异步调用链。
2. Runtime 创建不捕获动态 sessionId/emitter；Runtime Pool 的动态 `getSessionId`/`emit` 每次调用读取当前 Invocation Context；ActionExecutor 仍显式向工具传 ctx。
3. Runtime 静态配置 key 包含源码指纹、member/profile/mcp/mcpServers/executionContext/workspace/cwd/root/memberDir；不同 executionContext/Workspace 不共享 Runtime。
4. 审计确认 MCP Client 支持同静态配置并发调用（pending 按 request id、取消按 signal、重连单飞），允许共享；连接复用而不是每轮重启。
5. Runtime Lease 显式引用计数：释放只减自己的引用；同 key 仍被其他 Session 持有不关闭；配置变更/池关闭只退休条目，最后一个 lease 释放才 close。

## 结果
解决旧 runtimeFor 捕获旧 Session/emitter 的 P0；并发下上下文、事件与资源生命周期隔离且复用连接。
