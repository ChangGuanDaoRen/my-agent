# ADR-037：Evaluation Result Storage

- 状态：Accepted（Phase 6.0 冻结）
- 背景：评测结果需要可追溯、可回归，但不能引入数据库或污染生产数据。
- 决定：Evaluation Result 用 JSON/JSONL 存于 `benchmarks/`/`tests/evaluation/` 约定目录，每次运行生成 runId、时间戳、case 结果数组（每维度结论+证据）、Trace 引用、base case 版本。真实模型抽样评测与普通 CI 分离。
- 结果：形成回归基准（baseline/last-run 对照），CI 以确定性 Rule-based 为主。
- 边界：不写生产 Run Event Log；结果文件可重建、可对比，不做破坏性覆盖历史。
