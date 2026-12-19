# ADR-002：ID 规范与关联关系

- 状态：已采纳（Phase 1）
- 日期：2026-12-19

## 背景
项目同时存在旧 `s-...` Session ID、`turn-...`、`m-<序号>` Message ID、Conversation Line ID、`run-<step>-<seq>`、`step-<n>`、`evt-...` Event ID，以及模型提供的 `callId`。这些标识作用域不同，不能共用一个业务主键。

## 决策
1. 新核心对象使用 `node:crypto` 生成 `<prefix>-<uuid>`：`run`/`task`/`step`/`action`/`obs`/`checkpoint`/`artifact`/`evt`。实现集中在 `kernel/domain/ids.mjs`。
2. 全局唯一：新 Run/Task/Step/Action/Observation/Checkpoint/Artifact/Event ID（UUID）。Session 内唯一：Message ID（`m-<n>`）、Conversation Line ID、Session 内 `seq`。外部调用关联：`providerCallId`（旧 `callId`）仅作为 provider/model/tool 关联，不保证全局唯一、不作为主键、不直接进入路径。
3. 兼容旧 ID：Session（安全 1..128 字符）、Turn（路径安全 1..160，Session 日志作用域）、旧 Run（`run-\d+-\d+`，仅 Turn 内唯一，每轮重置）、旧 Step（`step-[1-9]\d*`，仅 Turn/Run 内唯一）、旧 Event（`evt-...-...`，`seq` 为 Session 内递增）继续识别；不强迫迁移。
4. `callId` 与 `actionId` 分离：`isActionId('call_1') === false`；旧 Tool Journal 的 `callId` 映射为 `providerCallId`，不生成 `actionId`。
5. 路径安全：`assertPathSafeId` 拒绝空、`.`、`..`、任意 `..`、`/`、`\`、`:`、控制字符、超长及非法字符。新 UUID ID 可作为安全段；`providerCallId` 必须另行编码后才可落文件名。

## 结果
- 领域校验器统一拒绝错误前缀、空/超长/穿越输入。
- 旧数据无需重写，兼容解析器保留原 ID 及其语义。
- 代价：新对象 ID 比旧短 ID 更长；日志/路径中仍保留旧 ID 时由调用方按旧规则识别。
