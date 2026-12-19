# ADR-006：Run Coordinator 与 Agent Loop 分离

- 状态：已采纳（Phase 2）
- 日期：2026-12-19

## 背景
Phase 1 已冻结 Run/Step/Action/Observation 等对象合同，但 `runTurn()` 把模型流解析、工具执行、Tool Journal、上下文准备、Steering 与 Run 收尾混在一个函数里；调用/编排/模型决策/副作用职责边界不清，也无法在未来复用执行控制逻辑。

## 决策
1. `kernel/runtime/agent-loop.mjs` 只做一次模型生成（一个 `model_generation` Step）：接收 Run、Step、messages、tools、Model、signal、事件回调；输出 `{ assistantMessage, text, reasoning, reasoningSummary, actionRequests, usage, finishReason, firstTokenAt }`。不执行工具、不写 Journal、不做权限授权、不创建 Step、不控制 Run。
2. `kernel/runtime/run-coordinator.mjs` 是唯一主路径编排者：创建一次 Primary Run（每 Turn 一个规范 UUID）、管理 Run 内递增 Step、调用 Agent Loop、把 Action Requests 交给 Action Executor、把 Observation 回填模型上下文、处理 Steering/followup/Budget/Context、推进/终止循环并收尾 Run。Prompt 内容仍由 Composer，上下文投影/压缩仍由 Context Manager 负责。
3. `kernel/runtime/run-context.mjs` 提供 invocation-scoped RunContext（显式 member/session/turn/run/permission/mode/stage/executionContext/runtime/model/signal/emitter）；`getSessionId()` 捕获本上下文 ID，不依赖 `lastSessionId` 等可变全局。`kernel/main.mjs` 移除 `lastSessionId`。
4. `kernel/agent.mjs` 成为兼容薄入口：`runTurn()` 调用 `runCoordinator()` 并返回 `.answer`；旧导出（工具辅助、policy、context helpers、`recoverToolJournals`）继续 re-export，供既有调用与测试使用。
5. 不改变单委员串行队列、Host Drain、Context/Prompt 实现或 Gateway 策略。

## 结果
- 真实执行路径由 RunCoordinator 驱动，模型决策与副作用执行分离；Phase 3 可在 Coordinator 上进一步接入 Durable Run 与恢复，不需要重写 Agent Loop。
- 代价：执行路径经过更多模块；兼容由薄入口与 LegacyEventAdapter 保持，所有既有回归测试通过。
