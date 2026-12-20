# ADR-031：Context Projection and Fingerprint

- 状态：Accepted（Phase 6.0 冻结）
- 背景：模型实际看到的输入必须可对应到具体来源，Checkpoint 恢复需区分"复用完整输入"与"重新组装"。
- 决定：每次模型请求生成 Context Projection：projectionId、runId、stepId/modelGenerationId、itemRefs、sourceRefs、selected/omitted reasons、estimatedTokens、budget breakdown、version、fingerprint（对有序 itemRefs+配置+版本做稳定哈希）。
- 结果：Trace 可关联 contextProjectionId；恢复时 fingerprint 相同可判定输入一致，不同则明确是重新组装而非确定性重放。
- 边界：不保存完整模型正文副本；原始内容留在既有受控存储/引用。

## 实施状态（Phase 6.2）
- `projection.mjs` 落地 buildProjection/projectionFingerprint；fingerprint 对有序 itemRefs+内容哈希+config(prompt/toolFingerprint)+版本做稳定哈希（stableStringify 保序）。
- 排序是确定性的：候选输入顺序不同但排序后相同 → fingerprint 相同；itemRefs 顺序/内容变化 → fingerprint 变化。
- run-coordinator 每轮产出 `context/projection` 事件（projectionId/fingerprint/selected/omitted/estimatedTokens/version），model step 产出 `model/generation` 事件关联 requestId 与 projectionId；供 Phase 6.3 Trace 重建。

## Batch 1 加固（2026-12-20）
- projectionFingerprint 纳入 access（作用范围身份）与 itemRefs 的 scope/scopeRef/trustLevel；影响实际模型输入的身份、内容、排序、策略、版本任一变化 fingerprint 即变。
- 真实 Run 集成测试证明：两个 Session 相同输入产生不同 fingerprint（context/projection 事件）。
