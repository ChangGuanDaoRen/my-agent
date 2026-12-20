# ADR-031：Context Projection and Fingerprint

- 状态：Accepted（Phase 6.0 冻结）
- 背景：模型实际看到的输入必须可对应到具体来源，Checkpoint 恢复需区分"复用完整输入"与"重新组装"。
- 决定：每次模型请求生成 Context Projection：projectionId、runId、stepId/modelGenerationId、itemRefs、sourceRefs、selected/omitted reasons、estimatedTokens、budget breakdown、version、fingerprint（对有序 itemRefs+配置+版本做稳定哈希）。
- 结果：Trace 可关联 contextProjectionId；恢复时 fingerprint 相同可判定输入一致，不同则明确是重新组装而非确定性重放。
- 边界：不保存完整模型正文副本；原始内容留在既有受控存储/引用。
