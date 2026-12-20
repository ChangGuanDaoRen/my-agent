# ADR-026：Model Client Contract

- 状态：Accepted（Phase 6.0 冻结）
- 背景：Agent Loop 与 Context Compressor 各自直接调用 `kernel/llm.mjs` 的 `streamChat`，协议解析重复，模型配置、请求、响应归一化未分离。
- 决定：新增 `kernel/model-client/` 层，提供 `createModelClient`/`generate`/`stream`/`normalizeRequest`/`normalizeModelEvent`/`normalizeModelError`。统一请求含 model identity、messages、tools、generation/thinking options、timeoutMs、AbortSignal、request correlation、metadata；不复制密钥、不把密钥写事件/Trace。
- 结果：Agent Loop 与 Compressor 改为依赖 Model Client；`llm.mjs` 保留为底层 SSE Adapter 与 `streamChat` 兼容入口。
- 边界：Model Client 不做工具执行、权限、Run 状态、Step、Context 选择。当前只走 AI Gateway Hub，不新增 Provider、不自动 fallback。
- 兼容：旧 `streamChat` 保留，全部调用者迁移并有测试证明前不删除。

## 实施状态（Phase 6.1，commit 3c53a35）
- 已落地：`createModelClient({ config, stream, transformMessages })`；`stream()` / `generate({ onEvent, keepEvents })` / `describeCapabilities()` / `normalizeRequest()` / `normalizeModelEvent()` / `normalizeModelError()` 均可用。
- 生产调用者已全部迁移：Agent Loop、Compressor、Narrate、SessionTitle；审计确认 `llm.mjs` 之外无生产模块直接 `streamChat`。`kernel/llm.mjs` 仅作为 Adapter 由 Model Client 内部调用。
- 工具描述传领域形状，`toWireTools` 只由 `llm.mjs` 执行一次，避免双重 wire 化。`messagesForWire` 经 `transformMessages` 注入，兼容逻辑不被绕过。
- 失败/取消：Model Client 以终止事件表达；Agent Loop 将其转回 `AbortError` 或带 message 的 Error，Coordinator 语义不变。
- 验证：model-client.test 18/18、phase6-compressor-model-client 4/4、全量 npm test 622/620pass/2skip。
