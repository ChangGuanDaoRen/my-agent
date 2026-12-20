# ADR-029：Typed Context Item

- 状态：Accepted（Phase 6.0 冻结）
- 背景：现有 Context Source 返回自由形状 `{text,ref,title,score}`，无法统一选择、预算、追溯。
- 决定：定义 Context Item 领域合同：contextItemId、kind、source、scope、trustLevel、priority、createdAt/updatedAt、content 或 contentRef、tokenCost、compressionPolicy、retrievalPolicy、metadata。kind 至少 identity/session/task/working/historical/retrieved/runtime。
- 结果：每个 Item 能说明来源、范围、信任、纳入原因、token 成本、可否压缩、可否重检索、是否有原始内容/Artifact 引用。
- 兼容：不改变 Canonical History 存储；Source 的旧返回形状经 normalize 适配。
