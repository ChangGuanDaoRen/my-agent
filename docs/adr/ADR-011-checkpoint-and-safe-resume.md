# ADR-011：Checkpoint 完整上下文与安全 Resume

- 状态：已采纳（Phase 3）
- 日期：2026-12-19

## 背景
Host 崩溃后重新组装的 Prompt/Context 未必与崩溃前一致；仅保存 Run 状态 JSON 无法继续模型执行。同时 API Key/Token 不得进入检查点。

## 决策
1. Checkpoint 保存完整工作消息上下文（不截断）、Run/Step/Action/Observation 状态、nextStepSequence、lineId、historyCursor、Prompt/Tool Schema 指纹、Tool Journal 引用、非秘密执行参数、resumeInfo。
2. 写入使用临时文件→写入→fsync→原子 rename；snapshot 规范化 sha256；敏感键/字符串脱敏但保留非秘密全文。版本/sha256/eventSequence 校验失败拒绝；临时文件和未被 checkpoint/created 引用的孤立快照不采用。
3. 恢复：先以事件日志重建权威 Projection 并校验 Checkpoint 状态一致；发 checkpoint/created 前崩溃的快照只进诊断；尾部不完整事件显式备份修复。
4. Resume 使用原 Run ID；interrupted→running 必须显式 `resume:true`；从 Checkpoint 的 messages + historyCursor 之后已落盘历史恢复；Tool Schema 指纹不一致拒绝；无 Checkpoint（初始化崩溃）明确标记重新组装；模型请求中断保留原失败 Step，新请求使用新 model_generation Step。
5. before_completion 检查点直接恢复完成，不重新请求模型或工具。

## 结果
可从安全边界恢复执行并避免重复副作用；代价是 Checkpoint 文件包含完整上下文较大（未启用 zlib 压缩以保持可直接审计 JSON），且本阶段不提供自动面板恢复入口。
