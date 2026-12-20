# ADR-033：Context Source Retrieval

- 状态：Accepted（Phase 6.0 冻结）
- 背景：`sources.mjs` 已实现 Registry 与项目文档 Source，但没有运行时调用者。
- 决定：Source Registry 作为 Context Source 管理接口接入 Context Pipeline；retrieve 返回标准 Context Items；支持 AbortSignal；单个可选 Source 失败只记 errors、不拖垮 Run（除非显式声明必需）；保留来源/信任/引用。
- 结果：Source 真正进入运行路径；失败独立记录；不修改 Canonical History/Checkpoint。
- 边界：本阶段不新增 MCP/Skill/Rule 资产功能，不迁移外部 Memory 持久化实现。
