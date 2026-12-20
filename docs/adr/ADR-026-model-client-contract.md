# ADR-026：Model Client Contract

- 状态：Accepted（Phase 6.0 冻结）
- 背景：Agent Loop 与 Context Compressor 各自直接调用 `kernel/llm.mjs` 的 `streamChat`，协议解析重复，模型配置、请求、响应归一化未分离。
- 决定：新增 `kernel/model-client/` 层，提供 `createModelClient`/`generate`/`stream`/`normalizeRequest`/`normalizeModelEvent`/`normalizeModelError`。统一请求含 model identity、messages、tools、generation/thinking options、timeoutMs、AbortSignal、request correlation、metadata；不复制密钥、不把密钥写事件/Trace。
- 结果：Agent Loop 与 Compressor 改为依赖 Model Client；`llm.mjs` 保留为底层 SSE Adapter 与 `streamChat` 兼容入口。
- 边界：Model Client 不做工具执行、权限、Run 状态、Step、Context 选择。当前只走 AI Gateway Hub，不新增 Provider、不自动 fallback。
- 兼容：旧 `streamChat` 保留，全部调用者迁移并有测试证明前不删除。
