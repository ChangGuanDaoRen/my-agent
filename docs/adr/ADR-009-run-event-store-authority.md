# ADR-009：Run Event Log 作为唯一 Run 事实来源，Projection 仅为可重建视图

- 状态：已采纳（Phase 3）
- 日期：2026-12-19

## 背景
Phase 2 的 Run/Step/Action/Observation 只在内存；崩溃后无法重建 Run 状态，且 Tool Journal、Turn Journal、Session History、Legacy Events 各自服务不同职责，不能互相替代。

## 决策
1. 每个 Run 独立 `runs/<sessionId>/<runId>/events.jsonl`，事件使用 Phase 1 Domain Event schemaVersion=1，sequence 严格递增、eventId 幂等、单行追加后 fsync，文件锁串行写入。
2. 关键生命周期以事件事实落盘：Run、Step、Action、Observation、model generation 元数据、Checkpoint 引用、Recovery。token/thinking/text 增量仍只走 Legacy 实时事件与旧 UI，不进入 Run Event Log。
3. `projection.json` 仅是从 Event Log 纯函数重建的缓存；损坏/过期可删除并重建。Reducer 严格校验状态机、序号、引用和 Checkpoint eventSequence。
4. 不完整尾部可显式备份截断修复；中间损坏/序号冲突/未知 schemaVersion 明确拒绝，不静默跳过或覆盖。旧 `events/<sid>.jsonl` 继续服务旧 UI 回放，不改写。

## 结果
Run 状态与实体关系可事后重建；代价是每关键事件一次落盘，通过投影缓存只在关键边界写入控制写入量。
