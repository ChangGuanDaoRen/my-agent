# ADR-029：Typed Context Item

- 状态：Accepted（Phase 6.0 冻结）
- 背景：现有 Context Source 返回自由形状 `{text,ref,title,score}`，无法统一选择、预算、追溯。
- 决定：定义 Context Item 领域合同：contextItemId、kind、source、scope、trustLevel、priority、createdAt/updatedAt、content 或 contentRef、tokenCost、compressionPolicy、retrievalPolicy、metadata。kind 至少 identity/session/task/working/historical/retrieved/runtime。
- 结果：每个 Item 能说明来源、范围、信任、纳入原因、token 成本、可否压缩、可否重检索、是否有原始内容/Artifact 引用。
- 兼容：不改变 Canonical History 存储；Source 的旧返回形状经 normalize 适配。

## 实施状态（Phase 6.2）
- `kernel/context/engine/items.mjs` 落地 createContextItem/stableContextItemId/fromSourceResult；完整字段 + schemaVersion=1 + 严格枚举校验（非法值抛 ContextItemError，不静默回退）。
- 稳定 ID 优先显式 stableKey，否则按 source+kind+内容哈希，不依赖数组位置/随机值。
- content 支持字符串与结构化对象/数组（图片 parts/附件），tokenCost 按 JSON 估算，不 String() 强转。
- fromSourceResult 把外部检索结果固定为 external/droppable，不继承来源信任。

## Batch 1 加固（2026-12-20）
- stableContextItemId 纳入 scope + scopeRef 身份绑定：同内容不同 Session/Task/Run/Step 得到不同 ID；显式 stableKey 也拼接 scope 身份，防止跨 scope 复用。
- Item 新增 scopeRef 字段（校验后的身份绑定），与 metadata 分离；metadata 仍可携带展示信息。
