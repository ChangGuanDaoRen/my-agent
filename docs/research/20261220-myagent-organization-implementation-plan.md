# my-agent组织体系实施规划与工程任务分解

> 日期：2026-12-20  
> 规划依据：[第一轮总体研究](./20261220-myagent-central-committee-organization-architecture-research.md)、[第一轮会议制度](./20261220-myagent-meeting-system-design.md)、[第二轮宪制深化](./20261220-myagent-organization-constitution-and-governance-deep-dive.md)  
> 当前代码基线：`main@87132999c97958582c5760b56c7c407f4221c357`，与`origin/main`一致  
> 性质：实施级审计与开发规划，不是功能实现；未修改源代码、配置、真实Member数据或工作流  
> 标记：路径前带`[+]`表示**建议新增**，带`[~]`表示**计划修改**，带`[=]`表示**现有复用且原则上不改**，带`[test]`表示**仅供测试/验证**。

---

## 0. 项目实施总览

本计划把第二阶段设计收敛为两个相互阻塞的实施阶段：

- **P0：可信组织根与组织权限**，拆为P0-0～P0-5六个独立验收批次。先证明存储、身份、委员会、权限和迁移都可靠，再开放组织查询界面。
- **P1-A：最小可运行会议系统**，拆为P1-A-1～P1-A-4四个批次。只允许单委员会、异步、单Proposal、单VotingRound、公开记名投票及最小Task/Delegation/Commitment闭环。

关键实施边界：

1. **不修改现有Run领域合同**：不往Run Event Store塞Org事件，不改变`kernel/domain`的Run/Step/Action/Task定义，不改变现有member.json执行配置语义。
2. **新建独立Org Domain/Store/Service**：复用锁、原子写、物理JSONL解析和耐久追加；Org Mutation/Projection/Reducer独立。
3. **单活Organization Writer**：第一版每个`MY_AGENT_HOME`同时只有一个Organization Service写者，使用根级writer lease；不提前引入分布式锁或多节点协调。
4. **根认证独立**：不使用请求体里的`principalId/authorityMode`作为授权依据，不把loopback或共享远程Token当根身份证明；SovereignDirective必须使用独立根确认凭据和专用入口，远程根命令默认关闭。
5. **P0不实现全部实体**：CharterRevision/RoleDefinition内嵌Committee，PolicyRevision是派生Projection，PolicyEvaluation是审计记录，Minutes/MeetingParticipant内嵌Meeting，AcceptanceRecord/Project/ResourceAllocation等后置。
6. **规则配置分状态**：第二轮的2/3 quorum、绝对多数、24小时阶段和1/3联署只作为`candidate/test_only`配置；未经用户SovereignDirective批准，不得成为正式生效的中央制度。
7. **现有功能默认不受影响**：Org功能未Bootstrap前，现有委员、聊天、Run、模型、MCP、审批、Recovery路径完全照旧；失败回滚只停用Org，不删除历史。

```mermaid
flowchart TB
  subgraph UI[现有面板＋新增组织页面]
    U1[根专用入口<br/>SovereignDirective]
    U2[组织查询与会议页面]
    U3[现有委员聊天页面]
  end

  subgraph ORG[新增Organization Control Plane]
    OS[Organization Service<br/>单活Writer Lease]
    OD[Org Domain<br/>实体/状态机/Reducer]
    OP[Org Policy<br/>RBAC＋结构化ABAC＋Mandate]
    OM[Org Mutation/Projection]
    OE[Org Event Store<br/>每聚合独立JSONL]
    OA[Artifact Store<br/>内容寻址]
    SG[Genesis/Decision Sagas<br/>派生Outbox]
  end

  subgraph EXEC[现有Execution Plane]
    H[HostService/SessionActor/Scheduler]
    R[RunCoordinator/ModelClient/Tools]
    P[permissions/MCP/Action Policy]
    RE[Run Event Store/Checkpoint/Recovery]
  end

  U1 -->|根确认凭据＋action hash| OS
  U2 --> OS
  U3 --> H
  OS --> OD
  OS --> OP
  OD --> OM
  OP --> OM
  OM --> OE
  OM --> OA
  SG --> OE
  OS -->|可信WorkRequest上下文| H
  H --> R --> P
  R --> RE
  OP -.组织allow后才进入.-> P
  RE -->|Run/Observation/Artifact引用| SG
```

---

# 第一部分　基线与第二轮设计的最终技术审查

## 1. 当前代码、文档和测试基线

### 1.1 Git与文件事实

- 当前分支：`main`。
- 本地HEAD与`origin/main`：`87132999c97958582c5760b56c7c407f4221c357`，ahead/behind为0/0。
- 第一轮代码审计基线：`813304359048b18404809ef6d60ebdb71a194adb`。
- 自第一轮基线以来，`kernel/`、`server/`、`public/`、`package.json`、`tests/`没有源代码或测试逻辑差异；变化仅为研究文档。
- 当前`kernel/`、`server/`、`public/`、`tests/`合计290个文件，其中`tests/*.test.mjs`为134个。
- Node版本：`v26.13.1`。
- 既有未跟踪`.bak`和`benchmarks/last-run.json`保持不动；本规划没有创建真实Org目录或修改真实Member数据。

### 1.2 研究文档版本

当前四份文档均存在于`docs/research/`，第二轮文档为最新架构依据：

- 总体研究1125行，SHA-256 `c0de8401…e965a2`。
- 会议制度602行，SHA-256 `480c481b…c18569`。
- 第二轮深化1382行，SHA-256 `c8d79c75…f4bb70`。
- `docs/research/README.md`已包含第二轮索引，并明确第二轮优先于第一轮中已被修正的建议。

### 1.3 本次只读技术验证

在独立临时`MY_AGENT_HOME`与`MY_KEY_DIR`下运行：

- `tests/lockfile.test.mjs`
- `tests/phase3-event-store-projection.test.mjs`
- `tests/phase5-run-mutation-regression.test.mjs`
- `tests/phase5-owner-fencing.test.mjs`
- `tests/phase5-approval.test.mjs`
- `tests/phase7-batch5-approval-child.test.mjs`

结果：**40 tests / 40 pass / 0 fail / 0 skipped，8947.5142ms**。临时根目录已删除。该结果只覆盖存储、锁、Owner和Approval相关基线，不是全量测试，也不证明Org功能已经存在。

## 2. 代码复用、提取、适配与新建清单

| 当前实现 | 审计结论 | 实施处理 |
|---|---|---|
| `kernel/lockfile.mjs` | `wx`排他锁、token、PID、心跳、原子回收与释放已有真实测试 | **[=]直接复用**；用于aggregate lock和根writer lease；不把锁当安全认证 |
| `kernel/runtime/fs-atomic.mjs` | tmp→完整写入→fsync→rename，失败不动旧文件，Windows目录fsync限制已显式处理 | **[=]直接复用**；用于Projection、Artifact metadata、备份manifest |
| `kernel/runtime/event-store.mjs` | `appendLineDurable`、canonical JSON、物理行/尾部解析可通用；Run DomainEvent、路径和Reducer专用 | **提取通用物理机制**到`kernel/persistence/`；保留Run导出和行为；Org事件验证独立 |
| `kernel/runtime/run-mutation.mjs` | 锁内读最新日志→重建→校验→sequence→fsync是正确模式，但绑定Run Projection/Run ID | **新建`withOrgMutation`**，不直接调用；不强迫Org适配Run schema |
| `kernel/runtime/run-projection.mjs` | 缓存校验、损坏重建、事件重放可借鉴 | **新建Projection Registry**，不复用Run Reducer；第一版不做Checkpoint复杂度 |
| `kernel/runtime/run-owner.mjs` | owner epoch、接管证据、旧Owner拒绝有效，但绑定Run目录和Run生命周期 | **P0不直接采用per-Run Owner**；改用根writer lease。未来滚动接管时再适配epoch机制 |
| `kernel/domain/ids.mjs` | 现有ID_PREFIXES仅限Run等类型，但`isPathSafeId`可通用 | **复用路径校验；新建Org ID注册表**，不向现有枚举硬塞Org类型 |
| `server/api.mjs:trustedActor` | loopback返回`user:local-panel`，远程token只是共享字符串 | **不能当根认证或组织Role证明**；只作为旧面板连接上下文参考 |
| `server/remote-auth.mjs`＋`remote.mjs` | TOTP/签名cookie是远程入口门锁；反代到本机后上游仍为loopback，无法区分远程用户与本地进程 | **SovereignDirective默认远程禁用**；新增独立根确认凭据，不能复用trustedActor证明根身份 |
| `kernel/permissions.mjs`、`mcp/policy.mjs` | 四档执行权限和MCP白名单是独立执行门禁 | **[=]保持不变**，与Org Policy做AND，不相互覆盖 |
| `action-policy.mjs`＋`approval-manager.mjs` | 工具/参数指纹、allow/deny/require_approval、恢复前重验已实现 | **直接用于Action层**；组织Approval另建subject类型，会议批准不能跳过Action Approval |
| `server/store.mjs` | member.json是执行配置事实源，保存时有原子写失败直写回退 | **member.json保留不动**；Org组织身份独立；禁止把该直写回退用于Org事实 |
| `server/events.mjs` | 面板SSE是内存EventEmitter＋历史回放 | **仅作UI通知**，不是Org Event Bus |
| `run-admission/host-service/session-actor/scheduler` | 已支持耐久准入、Session FIFO、跨Session调度与恢复 | **P1-A通过WorkRequest复用**，不创建第二Agent执行框架 |
| `child-run-manager.mjs` | 独立子Run但继承同一memberId | **只作同委员执行机制**，不等同跨委员Delegation/Commitment |
| `public/`原生JS | 现有面板以委员/会话为中心 | **新增Org页面与导航**，不继续膨胀`member.js` |
| 相关测试 | 已覆盖多进程锁、双Persistence、损坏恢复、旧Owner和副作用安全 | **转化为Org验收基线**，新增Org专用临时fixture，不降低既有断言 |

## 3. 第二轮设计需要进一步收敛的地方

| 第二轮建议 | 实施级复核 | 最终方案 |
|---|---|---|
| 多实例时校验Owner epoch/fencing | 当前实际部署是单面板＋多个Member Host；Member Host不应直接写Org。若允许多个面板实例，文件锁只能互斥不能判断谁合法 | **P0只允许一个Organization Writer**，用根writer lease＋每次写前assertOwner。未来确需滚动多实例再引入OrgWriter epoch |
| Root Charter与SovereignDirective分账 | 正确，但Bootstrap跨多聚合，单个事件无法同时提交 | **新增Genesis Saga聚合**，以`genesis/activated`作为全局开放标记；未激活时普通组织命令一律拒绝 |
| trustedActor映射root Principal | 远程反代后无法识别真实主体，loopback也不证明是人类 | **独立根确认凭据＋专用API＋远程禁用**。principalId由服务端Root Registry解析，不从请求体信任 |
| CharterRevision/RoleDefinition独立对象 | 若每个revision独立聚合会放大文件数和Saga数量 | **嵌入Committee聚合**，RoleAssignment只保存稳定roleId引用 |
| PolicyRevision独立领域对象 | 若与Charter分别编辑会双事实 | **作为派生Projection**，带sourceCharterRevision/sourceHash；不作为独立权威聚合 |
| PolicyEvaluation独立实体 | 每次求值单独建聚合会产生大量无意义日志文件 | **作为审计JSONL/命令事件元数据**；实际命令均记录，dry-run可采样 |
| CommitteeRelation独立聚合 | 关系两端双写易不一致 | **由source Committee聚合拥有关系事实**，target索引是Projection，不双写 |
| Minutes独立聚合 | Minutes与Meeting程序状态高度一致 | **Minutes元数据内嵌Meeting，正文为Artifact**；Decision仍独立 |
| Issue/Project/ResourceAllocation/AcceptanceRecord全部第一阶段实现 | 范围过大，影响P0/P1-A关键路径 | P1-B加入AcceptanceRecord；P2再加入Project/ResourceAllocation/BusinessEvent/MemoryGrant/OrganizationalTransfer |
| 每聚合Checkpoint | P0日志量小，先引入Checkpoint会显著增加一致性工作 | **P0仅Event Log＋Projection缓存＋备份**；大日志性能证实后再加Snapshot |
| 请求expectedRevision | 容易与Root Charter revision混淆 | API中的`expectedRevision`明确指**目标聚合lastEventSequence**；`charterRevision`另字段，不混用 |
| 根命令只需专用UI和确认nonce | 本机Agent可能模拟HTTP请求，nonce本身不证明人类 | **必须另有根确认凭据**；nonce只防重放和绑定action hash，不能代替凭据 |

---

# 第二部分　最终领域、存储与权限实现方案

## 4. 最终P0/P1-A领域模型

### 4.1 P0最小领域与聚合边界

| 对象 | 批次 | 聚合/归属 | 必须独立事件的状态 | 派生/内嵌内容 |
|---|---|---|---|---|
| Genesis | P0-2 | **每次Bootstrap一个独立Saga聚合** | intent/step/completed/activated/aborted | 全部目标ID、requestHash、当前步骤、结果refs |
| Principal | P0-2 | **每主体一个聚合** | registered/suspended/retired | authRef只存引用，不存凭据 |
| Member | P0-3 | **每计算型委员一个聚合** | registered/suspended/reinstated/retired | executionProfileRef、capabilityRef；现有member.json仍是执行配置事实源 |
| RootCharter | P0-2 | **单例聚合`root-constitution`** | recorded/effective/superseded | 当前revision和规则文本投影 |
| SovereignDirective | P0-2 | **每根命令一个聚合** | recorded/effective/revoked | confirmationEvidence只存结果，不存凭据 |
| Committee | P0-2中央、P0-3普通 | **每委员会一个聚合** | created/charter_revised/suspended/resumed/dissolved/relation_changed | **内嵌CharterRevision、RoleDefinition和source拥有的CommitteeRelation** |
| Membership | P0-2用户、P0-3委员 | **每成员关系一个聚合** | created/activated/suspended/resumed/ended | effectiveStatus由Member＋自身状态＋任期派生 |
| RoleAssignment | P0-2总委员长、P0-3其他 | **每任职一个聚合** | nominated/activated/suspended/resumed/ended | effectiveStatus由Membership＋Role定义＋任期派生 |
| Mandate | P0-4 | **每授权一个聚合** | issued/suspended/resumed/revoked/expired | 下游失效由grant链＋时间＋状态计算 |
| PolicyRevision | P0-4 | **不是独立聚合** | 无独立事实事件；由Root/Committee Charter生成 | `policy-current.json`Projection，含sourceRevision/sourceHash |
| PolicyEvaluation | P0-4 | **不是独立聚合** | 作为命令事件元数据或审计JSONL | evaluationId/effect/reason/policyHash；实际命令全量，dry-run可采样 |
| Artifact | P0-1 | **内容寻址不可变对象** | 以文件创建和hash校验为事实，不强制每文件一个Event Log | bytes/sha256/mediaType/ownerScope/provenanceRefs |
| OrgWriterLease | P0-1 | **基础设施，不是组织实体** | lock token/PID/instanceId，不作为组织事实 | writer运行状态、最后检查时间 |

### 4.2 P1-A新增领域

| 对象 | 聚合边界 | 说明 |
|---|---|---|
| Meeting | **独立聚合** | 内嵌MeetingParticipant、Agenda/Item、Deliberation/Opinion、VotingRound/Vote、ProcedureRuling、Minutes元数据；统一资格和程序锁 |
| Proposal | **独立聚合** | 独立于会议的revision/bodyArtifact/requestedDecision/status；投票时绑定revision/hash |
| Decision | **独立聚合** | 记录origin、authoritySnapshot、effective/revoked和effect refs；不由Meeting tally替代 |
| Task | **独立聚合** | planned/active/blocked/completed/failed/cancelled/archived，保持现有Task状态语义 |
| Delegation | **独立聚合** | offered/accepted/declined/withdrawn/expired/superseded；accepted后不再记录执行状态 |
| Commitment | **独立聚合** | active/suspended/fulfilled/verified/breached/cancelled/superseded；执行责任事实 |
| DecisionApproval | **按需独立聚合** | 仅需要上级/用户批准时创建；与现有Run Action Approval不同类型 |
| WorkRequest | **独立持久请求** | 映射现有Run，含memberId/purpose/meetingId/commitmentId/idempotencyKey/runId/status |

### 4.3 后置领域

- **P1-B**：AcceptanceRecord、同步会议、复杂Procedure、更多会议purpose、Relationship、更多Delegate/Reviewer流程。
- **P2**：Project/ProjectParty、ResourceAllocation、BusinessEvent/EventSubscription、MemoryGrant、复杂自主Work Loop、OrganizationalTransfer。
- **P3**：外部Agent准入、A2A、复杂组织改组与继承、绩效/信任、跨实例组织部署。

P0/P1-A不创建上述后置实体的空壳文件或API。

## 5. 最小可靠Org Store

### 5.1 目录与文件组织

```text
data/org/
  writer.lock                              # 单活Organization Writer lease
  genesis/<genesisId>/{events.jsonl,projection.json}
  principals/<principalId>/{events.jsonl,projection.json}
  members/<memberId>/{events.jsonl,projection.json}
  root-charter/{events.jsonl,projection.json}
  sovereign-directives/<directiveId>/{events.jsonl,projection.json}
  committees/<committeeId>/{events.jsonl,projection.json}
  memberships/<membershipId>/{events.jsonl,projection.json}
  role-assignments/<assignmentId>/{events.jsonl,projection.json}
  mandates/<mandateId>/{events.jsonl,projection.json}
  meetings/<meetingId>/{events.jsonl,projection.json}
  proposals/<proposalId>/{events.jsonl,projection.json}
  decisions/<decisionId>/{events.jsonl,projection.json}
  work/tasks/<taskId>/{events.jsonl,projection.json}
  work/delegations/<delegationId>/{events.jsonl,projection.json}
  work/commitments/<commitmentId>/{events.jsonl,projection.json}
  command-receipts/<bucket>/<commandId>.json
  artifacts/<sha256前2位>/<sha256>
  projections/{root-status,committee-index,member-index,policy-current}.json
  audit/policy-evaluations.jsonl
  outbox/<partition>.jsonl                 # 完全可重建的派生投递队列
  backups/<timestamp>/{manifest.json,files...}
```

上述是**目标路径**，本次没有创建。P0-1只用临时测试聚合验证`data/org/test-aggregates/<id>`，不写生产实体。

### 5.2 通用提取与新抽象

建议新增：

- `[+] kernel/persistence/jsonl-log.mjs`：物理行拆分、尾部识别、append/fsync、canonical JSON基础能力。
- `[~] kernel/runtime/event-store.mjs`：改为调用通用物理实现，保留`appendLineDurable`、inspect等现有导出、错误码和行为。
- `[+] kernel/org/persistence/event-store.mjs`：Org Event Envelope、aggregate路径、inspect/append、Artifact refs校验。
- `[+] kernel/org/persistence/mutation.mjs`：`withOrgMutation`，按aggregateType选择Reducer，不与Run Mutation互相调用。

**不提取Run Reducer、Run Projection、Run Owner或Run DomainEvent。**物理机制共享，领域语义隔离。

### 5.3 单聚合写合同

```text
withOrgMutation({root, aggregateType, aggregateId, expectedRevision, command})
→ 校验root writer lease.assertOwner()
→ acquire events.jsonl.lock
→ inspect日志并重建最新Projection
→ 校验aggregateType/ID/schema和expectedRevision=lastEventSequence
→ 检查eventId与业务幂等键；同键同hash返回，同键异hash拒绝
→ 在锁内执行纯领域Reducer，验证状态机和不变量
→ sequence=lastEventSequence+1，append＋fsync
→ 更新内存Projection；原子写可丢弃缓存
→ 释放锁并返回已提交Event/Projection
```

- 锁内禁止模型、工具、网络、用户等待和跨聚合调用。
- `expectedRevision`是目标聚合的`lastEventSequence`，不是Root Charter的制度revision。
- eventId全局唯一；业务幂等键在`aggregateType＋aggregateId＋commandType`作用域内唯一。
- `CommandReceipt`只记录API请求去重与结果引用，不是组织事实；多聚合崩溃时靠确定性ID和Saga恢复，不能只靠receipt判断业务已完成。

### 5.4 单活Writer Lease

P0采用最小部署约束：**一个`MY_AGENT_HOME`同时只有一个Organization Writer。**

- 启动Organization Service时获取`data/org/writer.lock`，内含随机token、PID、instanceId、startedAt。
- 获取不到时，Org写服务启动失败并返回`ORG_WRITER_LOCKED`；现有面板与Run仍可工作，Org只读可单独开放。
- writer存续期间heartbeat；每次mutation前`assertLockOwner()`。
- 进程死亡后由现有锁回收机制处理；PID存活但僵住时不抢占，需人工处理。
- 该机制仅覆盖本地合作进程，不能防恶意绕写；锁目录访问控制仍是外围边界。
- PID复用造成的可能影响是**可用性降低/锁无法自动回收**，而不是允许双写；仍应记录instanceId供诊断。

未来确需无停机滚动接管时，再引入`OrgWriter owner.json＋epoch＋takeoverHistory`，不在P0提前实现。

### 5.5 Projection与恢复

- `ProjectionRegistry`按aggregateType注册纯Reducer；未知类型或schemaVersion fail-closed。
- 缓存信封：`aggregateType,aggregateId,schemaVersion,lastEventSequence,lastEventId,projectionSha256`。
- 缓存缺失/损坏/与日志不一致时从权威Event Log重建；缓存永不反向覆盖日志。
- 第一版不做Checkpoint；所有写操作都基于最新日志重建。几十到数百聚合、每聚合少量组织事件时优先简单可靠，性能实测后再优化。
- 查询索引只读重建，按aggregateType/aggregateId排序，避免文件系统枚举顺序造成不确定结果。

### 5.6 损坏、备份与Artifact

- 中间损坏：拒绝写入与自动恢复，保留原文件，返回`ORG_EVENT_LOG_CORRUPT`及行号。
- 尾部不完整：标记未提交尾部；显式修复时先备份，再截到最后一个完整事件，保留droppedBytes和backupFile。
- 备份：进入维护状态，停止新命令并等待在途提交，复制Event Log、Projection、Artifact和manifest/hash；恢复只在独立staging验证，用户批准后才切换。
- Artifact：原始字节→临时文件→fsync→hash/bytes复核→原子rename。Event追加前再查存在性和hash。
- Event追加失败留下未被引用的Artifact是允许的孤儿，不冒充业务事实；Artifact已引用却丢失时阻断相关提交/验收并显式修复，不能跳过。
- 不承诺完全掉电持久性或跨文件ACID；Windows目录fsync限制和备份恢复能力必须写入验收报告。

### 5.7 Saga与Outbox

- Saga只负责流程，不替代各实体事实源。每一步：调用目标聚合的幂等命令→目标提交→记录`saga/step_completed`。
- 若目标已提交而Saga未记录，重放时目标返回duplicate，Saga补记并继续。
- Outbox由已提交事件派生，`effectId=sourceEventId:effectType:index`；消费者游标与去重只影响投递，不决定组织状态。
- 消费者先提交自己的聚合，再推进游标；至少一次投递，禁止宣称全局exactly-once。
- 外部副作用仍沿用现有`outcome_unknown`，不通过Saga自动重试危险动作。

## 6. 根权限与身份认证实现方案

### 6.1 当前认证不能作为根认证的原因

1. `trustedActor`在loopback直接返回`user:local-panel`，不能证明实际操作者是人类。
2. 远程TOTP/签名cookie只负责Remote Gate准入；反代到面板后仍为loopback，无法区分远程登录者与本地进程。
3. 共享Token或Cookie没有唯一用户Principal语义，也没有Membership/RoleAssignment语义。
4. 模型或本地Agent若只填写`principalId/authorityMode/membershipId`，现有实现无法据此证明其合法身份。

因此P0新增**Root Registry＋Root Confirmation Credential＋Org Invocation Context**，而不是扩大trustedActor的含义。

### 6.2 唯一root Principal映射

- Bootstrap时由用户在本机明确创建唯一`rootPrincipalId`；后续所有根操作由服务端从Root Charter读取该ID。
- 请求体中的`principalId`一律不作为根身份依据；若提供且与Root Registry不一致，返回`ORG_PRINCIPAL_MISMATCH`。
- `authorityMode`由**专用路由和命令类型**决定：`/api/org/sovereign-directives`只能创建/执行SovereignDirective，普通会议/组织API不能设置sovereign模式。
- 普通组织命令里的`membershipId`只是资源选择器，服务端必须验证它属于该actor、对应Committee和当前动作；不是权限证明。

### 6.3 根确认凭据

**推荐默认方案：**

- Bootstrap时用户在本机设置独立的根确认凭据。凭据哈希使用Node内置`crypto.scrypt`＋随机salt，存放于`MY_KEY_DIR`下独立敏感文件，不写Org Event Log、不写源码、不写普通数据目录、不写日志。
- 不复用`my-remote`区，避免把远程登录凭据与组织根凭据混为一体。
- 未设置凭据时只能生成`draft/unconfirmed`材料，不允许`genesis/activated`，不允许有效Root Charter。
- 每次执行SovereignDirective都要求：fresh凭据＋action hash＋expectedRootRevision＋一次性短期challenge＋明确影响范围。challenge只防重放，不替代凭据。
- 高风险操作另要求逐字确认指定文本及完整影响清单；是否还需UAC由用户决定，UAC不与组织根权限绑定。
- **远程SovereignDirective默认关闭**，返回`ORG_SOVEREIGN_REMOTE_DISABLED`。远程只开放经过脱敏的只读查询；未来确需开启时再单独设计绑定具体Principal的远程认证。

### 6.4 Agent与Org Invocation Context

- P0不开放通用Agent组织写工具，Agent无法通过正常工具合同直接发SovereignDirective。
- P1-A允许的意见/投票等操作只能来自MeetingService创建的WorkRequest。服务端构造`OrgInvocationContext`：`memberId→principalId`由Root Registry解析，`membershipId/committeeId/mandateId`由WorkRequest规格给出并再次验证。
- 该上下文随可信RunAdmission/InvocationContext传递，模型工具参数只包含业务内容，不得覆盖这些字段。
- 对请求到达 Organization Service 时，服务端再按当前WorkRequest ID、runId、participantId核对上下文，不信任模型自报的role或authorityMode。
- 任何直接HTTP调用、旧Host请求或未知WorkRequest都按无组织权限处理，除非走独立的用户确认路径。

```mermaid
flowchart TD
  Q[命令到达] --> T{命令通道}
  T -->|Sovereign专用入口| S[验证root Principal<br/>fresh根凭据＋challenge＋action hash]
  T -->|普通用户组织命令| U[解析用户Principal<br/>验证Membership选择器]
  T -->|Agent WorkRequest| A[验证可信OrgInvocationContext<br/>禁止模型覆盖身份字段]
  S --> R[Root Charter与根保留事项]
  U --> O[Organization Policy]
  A --> O
  R --> E{求值}
  O --> E
  E -->|deny| D[拒绝＋审计]
  E -->|require_approval| AP[创建相应Approval<br/>不得直接执行]
  E -->|allow| X{还需Action执行？}
  X -->|否| OK[提交Org Event]
  X -->|是| EP[现有permissionLevel/MCP/Action Policy]
  EP -->|deny| D
  EP -->|require_approval| AP
  EP -->|allow| OK2[Action Executor派发]
```

## 7. 委员会、成员与Mandate实现方案

### 7.1 Committee与成员事实边界

- Committee聚合内嵌CharterRevision、RoleDefinition及source拥有的CommitteeRelation；这样修改Charter、职务定义和父子关系只需一个聚合锁。
- Membership独立，连接Principal与Committee；RoleAssignment独立，引用membershipId＋roleId。
- RoleDefinition的`defaultPowers`只是默认组织动作集合，不包含具体Mandate资源或工具权限。
- `effectiveStatus`由Member、Membership、RoleAssignment、Committee和有效时间联合计算，不批量复制暂停状态。
- source Committee的关系事件是唯一事实；target的关系索引只是Projection，避免双写。

### 7.2 确定性不变量

- 同一Committee同一有效时间只有一个`subordinate_of`父级，且不成环。
- 标记`isUnique`的Role在同一Committee同一有效任期最多一个active Assignment。
- 同一Principal在同一Committee同一memberClass最多一个有效Membership。
- RoleAssignment只有在Membership有效且Principal/Member/Committee均有效时才产生组织效力。
- 暂停Membership只影响该Committee；暂停Member使其全部组织任职派生失效；恢复不复活已经ended的记录。

### 7.3 Mandate授权链

Mandate至少包含：

```text
mandateId, grantor {principalId, membershipId?, roleAssignmentId?},
grantee {principalId, membershipId?, roleAssignmentId?},
committeeId, parentMandateId?, actions[], resourceScopes[],
constraints {validFrom,validTo,delegable,maxDepth,requiredApproval?},
status, sourceRef, revision
```

授权时证明：

1. grantor当前具有每个action和资源scope的有效权限。
2. 请求授权范围是grantor有效范围的子集，且允许delegable。
3. `parentMandateId`存在时，父Mandate必须active、未过期、允许再授权且深度未超限。
4. Root/上级Charter没有显式deny或保留事项。
5. grantee不能通过Role/Mandate自我批准创建新授权。

撤销传播采用**求值时派生**：任何祖先Mandate revoked/expired/suspended都会使下游Mandate失效，不需要批量改写。历史授权快照保留；新命令按当前链求值，既有Action按恢复/取消/outcome_unknown规则处理。

### 7.4 可直接编码的权限求值规范

```text
evaluateOrganizationPolicy(request):
  assert request.actor由可信上下文确定
  if request.channel == sovereign:
      require root principal、有效fresh确认、action hash匹配
  else:
      require actor有效、authorityMode=organizational

  rules = compile当前Root Charter＋资源上级Charter链＋Role默认＋有效Mandate链
  if 任意显式deny命中: return deny(命中规则)
  if 根保留事项且不满足根程序: return deny(ROOT_RESERVED)
  if 资源scope/任期/成员状态/授权链无效: return deny(具体reason)
  if 任意require_approval命中: return require_approval(approvalSpec)
  if 特定Mandate allow命中: return allow(mandateId)
  if Role默认allow命中: return allow(roleAssignmentId)
  return deny(NO_EXPLICIT_ALLOW)

execute(request):
  org = evaluateOrganizationPolicy(request)
  if org != allow: return org
  if 不需要执行工具: commitOrgCommand()
  exec = evaluateActionPolicy(当前member/tool/input/mode)
  if exec == deny: return deny
  if exec == require_approval: createActionApprovalAndWait()
  if org需要组织Approval且未完成: createDecisionApprovalAndWait()
  dispatchAction()
```

无通用表达式语言；动作、资源和条件均使用固定字段与枚举，默认拒绝。

---

# 第三部分　开发依赖与P0分批实施计划

## 8. 总体依赖与阶段流程

```mermaid
flowchart LR
  P00[P0-0<br/>工程基线] --> P01[P0-1<br/>Org Store]
  P01 --> P02[P0-2<br/>根组织与身份]
  P02 --> P03[P0-3<br/>委员会与成员]
  P03 --> P04[P0-4<br/>Mandate与权限]
  P04 --> P05[P0-5<br/>查询UI/迁移/验收]
  P05 --> A1[P1-A-1<br/>会议与意见]
  A1 --> A2[P1-A-2<br/>表决/决议/Minutes]
  A2 --> A3[P1-A-3<br/>WorkRequest与责任链]
  A3 --> A4[P1-A-4<br/>会议UI与综合验收]
```

```mermaid
flowchart TD
  A[只读审计与临时技术验证] --> B[纯领域＋Org Store]
  B --> C[根Bootstrap与独立根认证]
  C --> D[委员会/成员/职务]
  D --> E[Mandate＋Organization Policy]
  E --> F[AND执行门禁与迁移演练]
  F --> G{P0验收是否全部通过？}
  G -->|否| H[修复并回滚到最近合格批次<br/>不进入会议开发]
  G -->|是| I[P1-A会议内核]
  I --> J[会议UI与端到端故障验收]
  H --> A
```

## 9. P0-0：工程基线与技术验证

**目标与前置依赖：**建立实施事实基线，不进入业务开发；依赖当前`main@8713299`。

**功能范围：**代码与测试清单、部署拓扑、锁/原子写/Event Store/Mutation验证、Org测试隔离、Owner需求判定、风险冻结。

**文件计划：**
- `[+] docs/ORG-IMPLEMENTATION-BASELINE.md`：开发时的实际基线与差异记录。
- `[test] scripts/org-baseline-probe.mjs`：只读探针，不启动真实面板、不写真实Org。
- `[test] tests/org/helpers/home.mjs`：统一临时home/key目录、清理、fixture、假模型/崩溃子进程。
- `[=] kernel/lockfile.mjs`、`runtime/fs-atomic.mjs`、`runtime/event-store.mjs`、`run-mutation.mjs`、`run-owner.mjs`。
- 不修改生产文件。

**数据结构/API/领域事件：**无业务API或领域事件；只形成部署清单、错误分类和测试fixture合同。

**测试与验收：**
- 重跑本次40项基线并覆盖全部相关测试。
- 两个临时Organization Writer竞争只有一个成功；死亡writer可回收，活writer不被抢。
- 证明所有测试使用`os.tmpdir()`下的独立home/key，不读取真实`data/members`、models或vault。
- 明确P0采用单活writer，不采用分布式协调。

**回滚/用户确认/现有影响：**删除新增探针与文档即可，无生产影响；用户只需确认部署约束，不需要决定业务制度。工作量：**M**。

## 10. P0-1：组织领域内核与持久化

**目标与前置依赖：**完成最小可靠Org Store；依赖P0-0。

**功能范围：**Org Envelope、物理JSONL提取、独立Reducer/Mutation/Projection、Artifact、幂等/expectedRevision、writer lease、损坏诊断、备份恢复、测试聚合。

**预计新增生产文件：**
- `[+] kernel/persistence/jsonl-log.mjs`、`canonical-json.mjs`
- `[+] kernel/org/domain/{ids,events,errors}.mjs`
- `[+] kernel/org/persistence/{event-store,mutation,projection-registry,artifact-store,command-receipts,writer-lease,backup}.mjs`
- `[+] kernel/org/index.mjs`

**预计修改现有文件：**
- `[~] kernel/runtime/event-store.mjs`：委托通用物理JSONL/canonical实现，保持导出与错误码。
- `[~] kernel/runtime/action-policy.mjs`：如共用canonical，改为从通用模块导入并保持指纹一致。
- 不修改`run-mutation.mjs`、Run Projection、Run Owner、member.json。

**复用：**`withFileLock`、`atomicWriteFileSync`、`isPathSafeId`、现有错误分类和崩溃测试模式。

**测试文件：**`[test] tests/org/{event-store,mutation,projection,artifact-store,writer-lease,backup}.test.mjs`、`[test] tests/org/helpers/{fixture,crash-writer}.mjs`。

**核心数据：**`OrgEvent{schemaVersion,eventId,aggregateType,aggregateId,sequence,type,occurredAt,recordedAt,actorRef,committeeId?,correlationId?,causationId?,payload,payloadSha256}`；Projection cache envelope；Artifact descriptor；CommandReceipt。

**内部API：**`inspectOrgEventLog`、`appendOrgEvent`、`withOrgMutation`、`buildOrgProjection`、`putArtifact/getArtifact/verifyArtifact`、`acquireOrgWriterLease/assertOrgWriter`、`createOrgBackup/verifyOrgBackup`。

**领域事件：**只用`test/aggregate_created`、`test/value_appended`、`test/value_repaired`等测试类型，不提前创建组织业务事件。

**验收：**
1. 创建测试聚合→连续追加→重建Projection完全一致。
2. 双实例过期快照和4个真实子进程并发写，sequence连续、eventId无冲突、事件不丢。
3. expectedRevision冲突、同键同hash、同键异hash、重复eventId均按合同处理。
4. Projection写失败/进程退出后从日志恢复；中间损坏阻断、尾部备份修复。
5. Artifact丢失/hash不匹配被阻断；Event失败时孤儿Artifact不被当作事实。
6. writer lease防止第二个活跃写者，旧token不能提交。
7. 备份manifest/hash校验成功，staging恢复可重建。

**回滚/确认/影响：**若通用提取导致Run回归失败，先恢复`event-store/action-policy`兼容实现，保留Org独立实现，绝不放松Run测试；无需用户制度确认。工作量：**XL**。

## 11. P0-2：根组织与用户身份

**目标与前置依赖：**建立唯一可信根、根确认凭据和可恢复Genesis；依赖P0-1。

**功能范围：**Principal、RootCharter、SovereignDirective、Genesis Saga、中央Committee/初始Charter、用户中央Membership与总委员长RoleAssignment、Root Registry与根确认。

**预计新增生产文件：**
- `[+] kernel/org/domain/{principal,root-charter,sovereign-directive,genesis,committee-base}.mjs`
- `[+] kernel/org/services/{root-registry,root-bootstrap,sovereign-directive,root-auth}.mjs`
- `[+] server/org-api.mjs`、`server/org/{context,root-handlers}.mjs`

**预计修改现有文件：**
- `[~] server/api.mjs`：仅将`/api/org`请求委托给`server/org-api.mjs`，不复制其路由逻辑。

**复用：**P0-1全部存储、`server/auth.mjs`同源/Host校验、现有敏感目录策略；`trustedActor`仅作辅助诊断，不作根认证。

**测试文件：**`[test] tests/org/{root-bootstrap,root-auth,sovereign-directive,genesis-recovery}.test.mjs`、`[test] tests/org/helpers/root-fixture.mjs`。

**核心数据：**Principal、RootCharter、SovereignDirective、Genesis、中央Committee、用户Membership、RoleDefinition/RoleAssignment、根确认凭据元数据（只有算法/salt/hash/reference，不含明文）。

**领域事件：**`genesis/intent_recorded|step_completed|completed|activated|aborted`、`principal/registered`、`root/charter_recorded|effective|superseded`、`sovereign/directive_recorded|effective|revoked`、`membership/created|activated`、`role_assignment/nominated|activated`。

**API：**
- `POST /api/org/bootstrap`：创建/恢复Genesis；要求本机、根确认凭据设置、唯一Genesis ID/requestHash。
- `GET /api/org/bootstrap/:genesisId`：查看步骤、失败和结果。
- `POST /api/org/sovereign-directives`：创建draft。
- `POST /api/org/sovereign-directives/:id/execute`：fresh凭据＋challenge＋expectedRootRevision后生效。
- `POST /api/org/sovereign-directives/:id/revoke`：根撤销，独立确认。
- `GET /api/org/root-charter?revision=&asOf=`：只读根宪章。

**Bootstrap恢复流程：**

```mermaid
flowchart TD
  A[收到唯一Genesis ID＋requestHash] --> B{已有有效Root？}
  B -->|是| Z[拒绝新Bootstrap]
  B -->|否| C[记录GenesisIntent与全部预定ID]
  C --> D[逐步幂等创建pending实体]
  D --> E{任一步失败/崩溃？}
  E -->|是| F[保持未激活并记录诊断<br/>禁止普通组织命令]
  F --> G[同Genesis ID重试]
  G --> H[读取各实体与Saga进度<br/>重复步骤返回duplicate]
  H --> D
  E -->|否| I[verifyGenesis全部引用与hash]
  I --> J[记录genesis/completed]
  J --> K[逐步激活Root/Committee/Membership/Role]
  K --> L{全部激活？}
  L -->|否| F
  L -->|是| M[追加genesis/activated<br/>全局唯一开放标记]
  M --> N[允许普通组织命令]
```

**验收：**
- 每一步后模拟崩溃均可恢复，不能出现两个有效Root、两个中央委员会或重复Principal。
- 未完成/未激活时普通命令返回`ORG_NOT_BOOTSTRAPPED`。
- 同Genesis ID同hash返回进度，不同hash拒绝；完成后再次Bootstrap拒绝。
- 无凭据不能激活；远程根命令默认拒绝；请求体伪造principalId/authorityMode无效。
- 用户无AI Member也可担任总委员长，中央协调Agent使用另一Principal。

**回滚/确认/影响：**未完成Genesis可标记aborted并保留pending证据，不能物理删除；回滚只停用Org。用户必须确认根Principal显示名、根确认凭据和Genesis内容；没有用户确认不得激活。工作量：**XL**。

## 12. P0-3：委员会与成员体系

**目标与前置依赖：**实现多委员会、跨组织成员和职务；依赖P0-2已激活根。

**功能范围：**普通Committee、内嵌CharterRevision/RoleDefinition、CommitteeRelation、Member映射、Membership、RoleAssignment、任期与effectiveStatus。

**预计新增生产文件：**
- `[+] kernel/org/domain/{committee,membership,role,member}.mjs`
- `[+] kernel/org/services/{committee,membership,role-assignment,member-registry}.mjs`
- `[+] server/org/{committee-handlers,member-handlers}.mjs`

**预计修改现有文件：**仅`server/org-api.mjs`挂载新handler；不改`server/store.mjs`、member.json或现有Role/permission字段。

**复用：**Root/Committee/Role基础对象、Org Store、`server/store.mjs`只读Member加载接口。

**测试文件：**`[test] tests/org/{committee,membership,role-assignment,member-effective-status}.test.mjs`。

**核心数据：**Committee（含charterRevisions/roleDefinitions/relations）、Membership、RoleAssignment、Member、CommitteeRelation。

**领域事件：**`committee/created|charter_revised|suspended|resumed|dissolved|relation_added|relation_ended`、`member/registered|suspended|reinstated|retired`、`membership/created|activated|suspended|resumed|ended`、`role/defined|deprecated`、`role_assignment/nominated|activated|suspended|resumed|ended`。

**API：**`POST/GET /api/org/committees`、`POST /api/org/committees/:id/charter-revisions`、`POST /api/org/committees/:id/relations`、`POST/GET /api/org/memberships`、`POST /api/org/memberships/:id/suspend|resume|end`、`POST/GET /api/org/role-assignments`、`POST /api/org/role-assignments/:id/suspend|resume|end`、`GET /api/org/members/:id`。

**验收：**同一Member多组织任职；Membership暂停不跨组织；Member暂停全部派生失效；唯一父级/非环/唯一Role/任期冲突；source关系单事实、target索引可重建；普通委员会无成员仍存在。

**回滚/确认/影响：**停用新命令并保留事件，不影响旧Member执行；实际创始Member与下级Role需用户后续确认，测试fixture无需。工作量：**L**。

## 13. P0-4：Mandate与组织权限

**目标与前置依赖：**实现授权子集证明、撤销链、Organization Policy和双门禁；依赖P0-3。

**功能范围：**Mandate、Role默认权限、结构化Policy、PolicyEvaluation、撤权传播、与Action Policy AND组合。

**预计新增生产文件：**
- `[+] kernel/org/domain/{mandate,policy}.mjs`
- `[+] kernel/org/policy/{compile,evaluate,scope}.mjs`
- `[+] kernel/org/services/{mandate-service,policy-service,execution-gate}.mjs`
- `[+] server/org/policy-handlers.mjs`

**预计修改现有文件：**
- `[~] kernel/runtime/action-executor.mjs`：增加可选`organizationAuthorizer`依赖，仅在Org-scoped Action存在时调用；缺省保持原行为。
- `[~] server/org-api.mjs`：挂载Policy handler。

**复用：**`evaluateActionPolicy`、`approvalMatchesAction`、四档permission/MCP白名单、现有Approval流程。

**测试文件：**`[test] tests/org/{mandate,policy-evaluate,execution-gate,revocation-chain}.test.mjs`、`[test] tests/org/helpers/action-executor-fixture.mjs`。

**核心数据：**Mandate、PolicyRevision（Projection）、PolicyEvaluation（审计）、OrgAuthorizationRequest/Result。

**领域事件：**`mandate/issued|suspended|resumed|revoked|expired`、`policy/evaluated`（审计）、`action/organization_authorization_denied`（按需）。

**API：**`POST/GET /api/org/mandates`、`POST /api/org/mandates/:id/suspend|resume|revoke`、`POST /api/org/policy/evaluate`（dry-run）、`GET /api/org/policy/current?committeeId=`、`GET /api/org/policy/evaluations/:id`。

**权限测试矩阵：**有身份无权限、Membership无Role、Role无资源、Mandate过期/撤销、grantor无权、下级越上级、中央越Root、Agent伪造、组织允许Action拒绝、Action允许组织拒绝、双方require_approval、下游祖先撤销。

**验收：**全部矩阵通过；`organizationAuthorizer`缺省不改变现有Action行为，Org-scoped时任一deny不派发，审批未完成不派发。

**回滚/确认/影响：**移除Org-scoped注入即可恢复现有执行路径；不向真实Member授予任何Mandate。用户制度授权清单先使用测试配置，实际授权需单独SovereignDirective。工作量：**XL**。

## 14. P0-5：组织查询界面、迁移演练与综合验收

**目标与前置依赖：**开放最小只读/管理界面并完成非破坏迁移；依赖P0-1～P0-4全部通过。

**功能范围：**中央总览、Committee/Member/Membership/Role、Root Charter、Sovereign专用入口、Mandate/Policy、dry-run迁移、综合回归。

**预计新增生产文件：**
- `[+] server/org/{query-handlers,migration-handlers}.mjs`
- `[+] scripts/migrate-org-members.mjs`（默认dry-run，显式apply才执行）
- `[+] public/org.html`、`public/assets/{org,org-root}.js`、`public/assets/org.css`
- `[test] scripts/org-ui-check.mjs`
- `[test] tests/org/{api,migration,ui-contract}.test.mjs`

**预计修改现有文件：**
- `[~] server/index.mjs`：增加`/org`静态入口。
- `[~] public/index.html`、`public/assets/overview.js`：只增加组织入口，不改委员聊天。
- `[~] package.json`：增加`test:org`、`ui:org`脚本，不引入依赖。

**复用：**现有静态文件服务、原生JS/CSS、共享Chrome UI验收方式。

**API：**`GET /api/org/overview`、`GET /api/org/root-charter`、`GET /api/org/committees/:id`、`GET /api/org/members/:id`、`GET /api/org/mandates`、`GET /api/org/policy/current`、`POST /api/org/migration/dry-run`、`POST /api/org/migration/apply`（逐条用户确认＋SovereignDirective）。

**领域事件：**`migration/dry_run_created|confirmed|applied|rolled_back`（rolled_back只表示停用Org，不删除历史）。

**验收：**
- dry-run不修改member.json；映射报告含memberId/principalId/persona/model/MCP引用和冲突。
- 用户逐条确认后才apply；不自动映射role=central/workspaces，不自动全部加入。
- 回滚只停用Org，历史保留；再次启用继续原日志。
- P0全部领域、权限、并发、损坏和恢复测试通过，相关旧测试不回归，UI共享Chrome验证根入口与普通聊天隔离。

**回滚/确认/现有影响：**停用Org导航和写API即可；真实迁移必须由用户确认创始成员与Root保留事项，否则只保留dry-run。工作量：**L**。

---

# 第四部分　P1-A会议系统实施规划

## 15. P1-A-1：Meeting、Participant、Agenda、Opinion与Proposal

**目标与前置依赖：**形成单委员会异步会议准备与审议；依赖P0综合验收。

**范围：**Meeting、Participant、Agenda/Item、Opinion、Proposal、规则快照、材料Artifact；不做投票/决议/UI。

**新增文件：**`[+] kernel/org/meeting/{domain,store,service,rules}.mjs`、`[+] kernel/org/services/proposal-service.mjs`、`[+] server/org/meeting-handlers.mjs`、`[test] tests/org/meeting/{domain,service,rules}.test.mjs`。

**修改/复用：**`[~] server/org-api.mjs`挂载；复用Org Store、Artifact、Membership/Role、Policy、现有Run（仅准备请求的内部接口，未接完整Work Loop）。

**数据：**Meeting（form/purpose/scope/mode/effect/lifecycle/phase/rulesSnapshot）、Participant、Agenda、Opinion、Proposal、MeetingRuleSet（`status=candidate|proposed|effective|test_only`）。

**事件：**`meeting/drafted|called|participant_confirmed|material_attached|agenda_adopted|started|opinion_submitted|proposal_revised|suspended|resumed`。

**API：**`POST /api/org/meetings`、`POST /:id/participants/:pid/confirm`、`POST /:id/materials`、`POST /:id/agenda/revisions`、`POST /:id/opinions`、`POST /api/org/proposals`、`POST /api/org/proposals/:id/revisions`。

**验收：**无convoke权限不能called；Participant资格不串；材料hash正确；独立意见先提交后公开；规则为candidate/test_only时只能在测试Committee使用，不能形成正式中央Decision。

**回滚/确认/影响：**停用Meeting API即可，现有Session不变；正式规则仍需用户批准。工作量：**L**。

## 16. P1-A-2：VotingRound、Decision与Minutes

**目标与前置依赖：**确定性表决、决议生效与Minutes；依赖P1-A-1。

**范围：**单Proposal/单VotingRound、记名Vote、quorum/tally、Decision/DecisionApproval、Minutes、ProcedureRuling。

**新增文件：**`[+] kernel/org/meeting/{voting,decision,minutes,procedure}.mjs`、`[+] kernel/org/services/decision-service.mjs`、`[+] server/org/{voting-handlers,decision-handlers}.mjs`、`[test] tests/org/meeting/{voting,decision,minutes,procedure}.test.mjs`。

**修改/复用：**`[~] server/org-api.mjs`；复用现有Action Approval思想但新建DecisionApproval类型，不能复用Run Approval实体。

**数据：**VotingRound（eligibleSnapshot/proposalRevision/proposalHash/quorumRule/thresholdRule/openAt/closeAt/tally）、Vote、Decision、DecisionApproval、Minutes、ProcedureRuling。

**事件：**`voting_round/opened|closed|tallied|invalidated`、`vote/cast|withdrawn|invalidated`、`decision/recorded|pending_approval|effective|revoked|superseded`、`minutes/drafted|issued|amended`、`procedure/ruled|overturned`。

**API：**`POST /api/org/meetings/:id/voting-rounds`、`POST /api/org/voting-rounds/:id/votes|close`、`POST /api/org/decisions/:id/approve|revoke`、`POST /api/org/meetings/:id/adjourn|minutes/draft|minutes/issue`、`GET /api/org/meetings/:id?view=record|minutes|decision|effects`。

**验收：**N=1/2/3/4和Q边界、绝对多数、平票、缺席、改票、重复票、迟到票；Proposal修订使旧round失效；Decision未满足条件不生效；Minutes不阻塞Decision且不能覆盖原始记录；各崩溃窗口恢复。

**回滚/确认/影响：**关闭投票入口，保留历史；2/3/绝对多数/24小时/1/3联署只作为候选配置，正式中央制度需用户批准。工作量：**XL**。

## 17. P1-A-3：WorkRequest与最小责任链

**目标与前置依赖：**把有效Decision接到真实Run及最小Task/Delegation/Commitment；依赖P1-A-2。

**范围：**WorkRequest上下文、Decision effect、Task、Delegation、Commitment、派生Outbox、接受/拒绝/重复接受、恢复。

**新增文件：**`[+] kernel/org/work/{task,delegation,commitment,effect-saga}.mjs`、`[+] kernel/org/integration/work-request.mjs`、`[+] server/org/work-handlers.mjs`、`[test] tests/org/work/{effects,delegation,commitment,work-request}.test.mjs`。

**预计修改：**`[~] kernel/runtime/run-admission.mjs`与`run-context.mjs`只允许增加可选Org refs，保持旧调用默认；`[~] server/org-api.mjs`挂载。

**复用：**HostService/SessionActor/Scheduler/RunCoordinator/Recovery；不修改ChildRun语义，不新建Agent Loop。

**数据：**Task、Delegation、Commitment、WorkRequest、effectId/consumerCursor。

**事件：**`effect/requested|completed|failed`、`task/created|blocked`、`delegation/offered|accepted|declined|expired|superseded`、`commitment/activated|blocked|fulfilled|verified|breached`、`work_request/admitted|started|waiting|completed|failed`。

**API：**`POST /api/org/delegations/:id/accept|decline`、`GET /api/org/tasks/:id`、`GET /api/org/commitments/:id`、`GET /api/org/work-requests/:id`、`POST /api/org/effects/:id/replay`（维护/恢复权限）。

**验收：**Decision未生效无Task；Task未接受无Commitment/Run；拒绝可改派；重复接受只有一个；effect重复不重复执行；Run中断可恢复；迟到effect不伪造完成；组织授权与Action Approval均需通过。

**回滚/确认/影响：**去掉Org refs即还原旧Run路径；不自动执行真实副作用，外部工具仍需Action Approval。工作量：**L**。

## 18. P1-A-4：会议前端与综合验收

**目标与前置依赖：**交付最小会议工作台并完成端到端验收；依赖P1-A-1～3。

**范围：**会议列表/详情、议程/材料/Opinion、VotingRound、Decision、Minutes、Task状态、异常显示、共享Chrome验收。

**新增文件：**`[+] public/org-meeting.html`、`public/assets/org-meeting.js`、`public/assets/org-meeting.css`、`[test] scripts/org-meeting-ui-check.mjs`、`[test] tests/org/meeting/e2e.test.mjs`。

**预计修改：**`[~] server/index.mjs`增加`/org/meeting`静态路由；`[~] public/assets/org.js`增加会议入口；`[~] package.json`增加`ui:org-meeting`。

**复用：**P0组织导航、现有SSE只读通知、共享Chrome，不改单委员聊天。

**验收：**完成called→独立意见→Proposal→Vote→Decision→Task offer→Commitment→Minutes；异常和回滚状态真实显示；所有崩溃场景、P0/P1-A测试与全量回归通过；UI无法连接共享Chrome时如实标记未验证。

**回滚/确认/影响：**关闭会议页面与写API即可；正式中央会议仍需用户批准规则配置和实际参与成员。工作量：**L**。

---

# 第五部分　API、事件、文件与测试合同

## 19. 统一API与错误合同

### 19.1 命令Envelope

```json
{
  "commandId": "cmd-<uuid>",
  "idempotencyKey": "caller-stable-key",
  "expectedRevision": 12,
  "spec": {}
}
```

- `expectedRevision`是目标聚合lastEventSequence。
- Root专用命令另含`challengeId/actionHash/confirmation`，不从body信任principalId或authorityMode。
- 普通组织命令的`membershipId`只作选择器，服务端重新验证。
- 成功响应：`{ok:true,data,meta:{eventId,aggregateType,aggregateId,sequence}}`。
- 错误响应：`{ok:false,error:{code,message,details}}`；超时无回执时必须先按commandId查询真实状态，不自动重试非幂等操作。

### 19.2 固定错误码建议

`ORG_NOT_BOOTSTRAPPED`、`ORG_BOOTSTRAP_ALREADY_COMPLETE`、`ORG_WRITER_LOCKED`、`ORG_SEQUENCE_CONFLICT`、`ORG_IDEMPOTENCY_CONFLICT`、`ORG_EVENT_LOG_CORRUPT`、`ORG_EVENT_LOG_CORRUPT_TAIL`、`ORG_ARTIFACT_MISSING`、`ORG_ARTIFACT_HASH_MISMATCH`、`ORG_PRINCIPAL_MISMATCH`、`ORG_AUTH_REQUIRED`、`ORG_SOVEREIGN_REMOTE_DISABLED`、`ORG_POLICY_DENY`、`ORG_POLICY_APPROVAL_REQUIRED`、`ORG_MANDATE_SCOPE_EXCEEDED`、`ORG_MEMBERSHIP_INACTIVE`、`ORG_COMMITTEE_CYCLE`、`ORG_ROLE_CONFLICT`、`ORG_VOTE_ROUND_CLOSED`、`ORG_DECISION_NOT_EFFECTIVE`。

错误码属于工程可定项，但不得把权限失败统一成模糊500。

## 20. 文件变更总清单

### 20.1 建议新增目录

- `[+] kernel/persistence/`：通用物理JSONL/canonical。
- `[+] kernel/org/{domain,persistence,policy,services,meeting,work,integration}`：Org独立实现。
- `[+] server/org/`：Org API handler/context，不继续扩大`server/api.mjs`。
- `[+] public/org*.html`、`public/assets/org*.js`、`public/assets/org*.css`：组织页面，避免膨胀`member.js`。
- `[test] tests/org/`：Org领域、并发、恢复、权限、迁移和E2E。
- `[test] scripts/org-*.mjs`：探针与UI验收脚本。

### 20.2 计划修改的现有文件

| 文件 | 批次 | 修改边界 |
|---|---|---|
| `kernel/runtime/event-store.mjs` | P0-1 | 委托通用物理JSONL/canonical；保持现有导出、错误码与行为 |
| `kernel/runtime/action-policy.mjs` | P0-1 | 如共用canonical则只改导入，保持Action指纹完全一致 |
| `server/api.mjs` | P0-2起 | 只挂载Org dispatcher，不复制Org业务逻辑 |
| `kernel/runtime/action-executor.mjs` | P0-4 | 增加可选Org授权回调，缺省行为不变 |
| `kernel/runtime/run-admission.mjs`、`run-context.mjs` | P1-A-3 | 增加可选Org refs，旧字段/旧调用不变 |
| `server/index.mjs` | P0-5/P1-A-4 | 增加Org静态页面入口 |
| `public/index.html`、`public/assets/overview.js` | P0-5 | 只增加组织导航入口 |
| `public/assets/org.js` | P1-A-4 | 增加会议入口 |
| `package.json` | P0-5/P1-A-4 | 增加Org测试/UI脚本，不增加依赖 |

### 20.3 明确不修改

`kernel/domain/*`现有对象、`run-mutation.mjs`、Run Projection/Owner、`kernel/lockfile.mjs`、`kernel/runtime/fs-atomic.mjs`、`kernel/permissions.mjs`、`kernel/mcp/policy.mjs`（除非后续白名单另行审批）、`server/store.mjs`、现有member.json、模型配置、真实数据目录、现有Session JSONL、agent-toolkit边界。

## 21. 完整测试与验收矩阵

| 层级 | 必测内容 | 通过标准 |
|---|---|---|
| 纯领域 | ID、状态机、有效时间、状态派生、Role/Mandate不变量、Meeting规则 | 非法迁移均fail-closed；无IO/模型 |
| Org Store | 多实例/多进程并发、sequence、expectedRevision、幂等、Projection重建、损坏分类、writer lease | 不丢事件、不双Root、不双写、错误可诊断 |
| Artifact | bytes/hash、孤儿、丢失、引用完整性、大对象不静默截断 | 引用不可靠即阻断 |
| Bootstrap | 每一步崩溃、重复/冲突Genesis、未激活拒绝、凭据缺失 | 恢复后唯一Root，进度可查询 |
| 身份权限 | 用户/Agent身份、跨组织Membership/Role、Mandate子集与撤销、双门禁 | 模型自报不授权；任一deny不执行 |
| 会议 | Participant、Opinion、Proposal revision、quorum/tally、迟到/改票/重复票、Decision生效 | 模型不能改票/计票，未生效无Task |
| 责任链 | Task/Delegation/Commitment接受、重复接受、effect重放、Run恢复 | 未接受不执行、重复不重复、结果有证据 |
| 迁移 | dry-run、逐条确认、apply、回滚、再启用 | 原member.json不变、历史不删、无隐式全员加入 |
| UI | 根专用入口、组织页、会议全流程、权限错误和真实状态 | 共享Chrome实测；不能连接则标未验证 |
| 全量回归 | 新Org测试＋现有全部测试＋`npm run eval`＋UI检查 | 无既有回归；失败项如实列出，不能掩盖 |

所有Org测试必须使用临时home/key、假模型、本地假服务与独立Org目录，不触真实成员、真实模型、真实外部服务或真实凭据。

---

# 第六部分　风险、迁移、决策与启动条件

## 22. 风险登记表

严重度：S1=根权限/数据不可接受风险，S2=高，S3=中，S4=低。

| 风险 | 发生条件与影响 | 级别 | 预防 | 检测 | 恢复 | 对应测试 |
|---|---|---|---|---|---|---|
| 根权限伪造 | Agent填写principalId/authorityMode获得根能力 | S1 | 服务端Root Registry、专用路由、独立根凭据、拒绝模型覆盖 | 根操作审计、异常通道日志 | 拒绝并冻结相关命令，凭据轮换 | 伪造body/Agent HTTP/未知WorkRequest |
| 远程身份误判 | 反代loopback被当本地用户 | S1 | 远程Sovereign默认关闭 | 记录入口来源与认证类型 | 只开放脱敏只读，关闭远程写 | remote-gate与direct loopback对比 |
| 普通聊天变根命令 | 用户输入被误当SovereignDirective | S1 | 根命令只走专用页面＋fresh凭据＋action hash | UI/API通道审计 | 未激活draft不生效，明确撤销 | 普通消息路由不能创建Directive |
| 模型越权 | 模型自报Role/Mandate或调用Org工具 | S1 | OrgInvocationContext由Host注入，参数不授权 | 每次命令记录上下文来源 | 拒绝并停用问题WorkRequest | 修改工具参数不改变上下文 |
| Mandate越权转授 | grantor授予自己没有的权限 | S1 | 授权时子集证明＋父链/深度检查 | 授权审计与周期性复核 | 撤销非法链并评估历史动作 | 越权action/scope/depth用例 |
| 委员会越权 | 下级Charter突破上级或中央突破Root | S1 | 编译上级约束、默认deny | 每次Decision前重新求值 | 未生效void，已生效由有权者撤销 | 下级/中央越权矩阵 |
| 会议批准绕过Action Approval | Decision生效直接执行敏感工具 | S1 | 组织与Action双门禁 | Action dispatch审计 | 未审批不派发，已派发按outcome处理 | 双方allow/deny/require组合 |
| 跨委员会信息泄漏 | 同Member复用不该共享的Context/Memory | S1 | Committee/WorkRequest scope、显式Artifact refs | Context projection事件与访问审计 | 停止请求、撤销错误Grant、评估暴露 | 同Member双组织隔离 |
| 多聚合部分提交 | Bootstrap/Decision只完成部分步骤 | S1 | Saga、确定性ID、全局激活标记 | Saga状态与引用完整性检查 | 重放幂等步骤后完成，不删除半成品 | 每步崩溃注入 |
| Event Log损坏 | 写入中断/磁盘错误导致不可读 | S2 | fsync、锁、严格校验、备份 | inspect错误行号/类型 | 中间阻断，尾部先备份再修复 | 中间/尾部/schema/fsync故障 |
| Projection不一致 | 缓存旧/损坏被当新状态 | S2 | lastEventSequence/ID/hash校验，日志唯一权威 | 启动与每次mutation重建校验 | 隔离缓存并重建 | stale/corrupt/write-fail |
| Artifact丢失 | Event已引用但字节缺失/hash变化 | S2 | 写前校验、内容寻址、备份 | 读取/验收时hash复核 | 阻断相关业务并恢复Artifact，不跳过 | 丢失/hash不匹配/孤儿 |
| 重复事件/幂等误用 | 同eventId不同内容或同key不同请求 | S2 | canonical hash、作用域内key、冲突拒绝 | Event/Receipt审计 | 以原提交为准查询，不盲目重试 | 同键同/异hash、并发重试 |
| Bootstrap中断 | 多聚合半初始化、错误开放普通命令 | S1 | Genesis Saga＋activated全局门闩 | Genesis进度与完整性报告 | 同Genesis ID恢复，或aborted后新流程 | 每步崩溃/完成后重试 |
| 迁移失败 | 旧Member映射错误或写入member.json | S1 | dry-run、逐条确认、只写Org、备份 | 映射diff与hash报告 | 停用Org，不删除历史，不修改旧配置 | dry-run/部分失败/回滚 |
| 备份恢复失败 | 备份不完整或恢复覆盖新数据 | S2 | manifest/hash、staging验证、用户批准切换 | 备份校验和聚合重建 | 保留原目录，换备份重试，不原地自动迁移 | 损坏manifest/缺失Artifact |
| 多进程写入 | sequence重复/丢事件/旧Projection覆盖 | S1 | aggregate lock＋锁内重建＋单活writer | 多进程并发和sequence检查 | 拒绝旧writer，重建Projection | 双实例/真实子进程 |
| 旧Owner继续写 | 重启后老服务实例迟到提交 | S1 | writer lease assertOwner，未来再考虑epoch | token/instanceId错误日志 | 旧写者失败，新写者接管 | 旧token迟到写/锁换主 |
| 同委员多组织并行 | Context/任务/身份串线 | S2 | WorkRequest/Session/Commitment独立scope | Run Context与Projection指纹 | 取消错误请求，重建正确上下文 | 同Member双组织并行 |
| 同一任务重复接受 | 两委员或重复请求形成双Commitment | S2 | Task/scope锁＋expectedRevision＋唯一有效接受 | 后请求收到明确冲突 | 后到请求拒绝或另发协作offer | 同时accept/失联重试 |
| 同一会议重复投票 | 同Principal多请求/多组织身份重复计票 | S1 | round资格快照＋participant唯一有效票 | tally重算与重复检测 | 同请求duplicate，改票取最后有效票 | 并发Vote/跨组织同一Principal |
| 决议Effect重复执行 | 重放Outbox/Saga导致重复Task或副作用 | S1 | effectId＋消费者去重＋目标幂等 | effect/consumer审计 | 目标返回duplicate后推进游标 | Decision后崩溃/重复replay |
| Host/组织服务重启 | 请求、会议、Run状态不明 | S2 | Org Projection＋现有Run Recovery分别恢复 | 启动完整性检查与迟到提交重验 | 恢复后重放幂等流程，不重复模型工作 | Host/Writer重启 |
| 会议提交迟到 | round关闭后意见/票到达 | S2 | 以事件顺序和closeAt判定，提交后返回 | 明确VOTE_ROUND_CLOSED | 不计入当前round，可另开新round | close与submit竞争 |
| Mandate撤销时在途任务 | 旧授权继续执行新副作用 | S1 | 新命令重验当前链、Action前重验 | 撤权影响清单与在途审计 | 停止新动作，未知结果保持outcome_unknown | 撤权时运行/等待/已派发 |
| 外部副作用未知 | 崩溃时不能确定已执行与否 | S1 | 不自动重派发、Tool Journal证据、人工核实 | outcome_unknown诊断 | 保持阻断，人工确认后恢复 | 已派发崩溃/Owner接管 |
| 过度设计 | 过早引入多节点、通用Policy DSL、全部实体和Checkpoint | S3 | P0最小聚合/单writer/固定规则/无Checkpoint | 批次范围评审与文件数/复杂度复核 | 删除空壳和未验证抽象，推迟到后续 | P0范围检查 |

## 23. 迁移与回滚方案

1. **只读预检**：读取现有member.json和Org状态，输出memberId、拟principalId、persona/model/MCP引用、冲突和预计新增对象，不写任何文件。
2. **用户逐条确认**：每项创始Member、中央Membership和RoleAssignment都需明确选择；默认不加入、不继承旧role/workspaces。
3. **确认后应用**：通过独立SovereignDirective批准迁移requestHash，使用与Genesis类似的Migration Saga，所有预定ID固定。
4. **失败处理**：保留已完成的Org事实，报告未完成步骤，可同ID恢复；不改member.json，不删除旧历史。
5. **回滚**：只停用Org功能和写API，不删除Org日志，不回写旧配置，不恢复成两个member.json版本。
6. **再启用**：从现有Org Event Log恢复Projection与迁移进度，不重复迁移。
7. **备份**：真实迁移前必须完成Org备份及staging恢复验证；若备份失败，禁止apply。

## 24. 用户待决事项

### A. 必须由用户决定

| 问题 | 推荐方案 | 替代方案 | 不决定的影响 |
|---|---|---|---|
| 根Principal与根确认凭据 | 本机唯一root Principal＋独立scrypt凭据，远程根命令关闭 | 信任共享远程Token（不推荐）；每次UAC（可选增强） | 无法安全激活Root，只能测试/dry-run |
| Root保留事项 | 采用第二轮清单；根宪章、总委员长、根凭据、历史销毁和重大外部行动由用户保留 | 扩大中央自决范围，速度更快但权力边界变弱 | 不能生成正式Root Charter |
| 创始Member名单 | 用户逐条选择，默认不自动加入 | 全部现有Member加入，简单但混入测试/不适用身份 | 只能迁移演练，不能真实apply |
| 总委员长权限 | 普通一票、无平票裁决，可召集和签Minutes，根权限另走SovereignDirective | 允许行政单决或裁决票，效率高但职务与根权更易混 | 无法确定会议Role与计票规则 |
| 中央任命下级职务范围 | 建议中央可经有效Decision任命普通下级委员长；特殊职务保留用户 | 全部下级任命由用户完成 | 中央自治范围不能定稿 |
| 正式会议默认制度 | 候选2/3 quorum＋绝对多数＋24小时＋1/3联署；先标candidate | 简单多数/更短窗口/更严格quorum | 可用test_only开发，不能称为正式中央制度 |
| 高风险外部行动 | 用户或指定主体额外Approval＋现有Action Approval | 全部委托中央，风险较高 | 外部副作用范围保持禁用 |
| 历史删除例外 | 默认只归档不物理删除；法定例外需根二次确认和可审计程序 | 允许管理员直接删除，破坏追溯 | 只能采用归档方案 |

### B. 可以由工程方案暂定

- 目录与模块命名、ID前缀、JSONL/Projection结构、错误码、分页、锁实现、备份格式。
- `scrypt`参数、challenge有效期、日志脱敏白名单、测试fixture、性能基准和CI并发。
- P0不做Checkpoint、单活writer lease、CommandReceipt只作去重、Saga/Outbox派生方式。
- 原生JS组件、页面样式、可访问性和响应式实现。

这些事项按本计划实施，若实测证明性能/可靠性不足，再通过ADR调整，不需逐项打断用户。

### C. 可以留待后续阶段

- 联席/同步/秘密/代理会议与通用规则编辑器。
- 外部Agent准入和A2A。
- Project/ResourceAllocation、复杂资源调度、组织Memory共享和自主Work Loop。
- 组织改组/继承、绩效/信任体系、多节点OrgWriter epoch与分布式协调。
- AcceptanceRecord完整验收体系可放P1-B，但最小Task/Commitment状态不能在P1-A伪造验收完成。

## 25. ADR最终确认建议

在P0-0结束时冻结以下实施ADR；制度性内容仍需用户批准，技术选择可由工程确认：

1. **ADR-IMPL-001：单活Organization Writer**——替代P0多实例per-aggregate Owner，未来再扩展epoch。
2. **ADR-IMPL-002：Org Store独立于Run Store**——共享物理JSONL/canonical，不共享Run schema/Projection。
3. **ADR-IMPL-003：expectedRevision=lastEventSequence**——区别于Charter制度revision。
4. **ADR-IMPL-004：Genesis Saga＋activated全局门闩**——解决Bootstrap多聚合部分提交。
5. **ADR-IMPL-005：独立根确认凭据＋远程Sovereign禁用**——不信任trustedActor/请求体身份。
6. **ADR-IMPL-006：CharterRevision/RoleDefinition内嵌Committee，关系source拥有**——减少无意义聚合和双写。
7. **ADR-IMPL-007：PolicyRevision为Projection，PolicyEvaluation为审计**——不是第二事实源。
8. **ADR-IMPL-008：组织权限与Action权限AND**——任一deny拒绝，任一require_approval先审批。
9. **ADR-IMPL-009：Meeting聚合拥有程序状态，Proposal/Decision/Task/Delegation/Commitment独立**——会议内强一致，跨聚合Saga恢复。
10. **ADR-IMPL-010：P0不做Checkpoint/通用Policy DSL/分布式协调**——以最小可靠实现为先。
11. **ADR-IMPL-011：会议候选规则必须有状态和test_only隔离**——未经SovereignDirective不能正式生效。
12. **ADR-IMPL-012：迁移只写Org、不修改member.json，回滚只停用不删除**——保护现有系统。

## 26. 预计工作量与关键路径

只作相对估算，不伪造工时：

| 批次 | 规模 | 主要不确定因素 |
|---|---|---|
| P0-0 基线 | M | 测试隔离、真实部署确认 |
| P0-1 Org Store | XL | 通用提取兼容、真实崩溃/损坏、writer lease |
| P0-2 根组织 | XL | 根凭据、Genesis多聚合恢复、远程边界 |
| P0-3 委员会成员 | L | 有效状态派生、关系/任期不变量 |
| P0-4 Mandate与权限 | XL | 授权子集证明、撤销链、与Action Executor集成 |
| P0-5 查询/迁移 | L | UI可访问性、逐条迁移确认和回滚 |
| P1-A-1 会议与意见 | L | 规则快照、Participant资格、材料版本 |
| P1-A-2 表决与决议 | XL | 并发投票、Decision生效、程序纠错、崩溃恢复 |
| P1-A-3 责任链 | L | Org refs兼容、effect幂等、真实Run接入 |
| P1-A-4 会议UI/验收 | L | 完整E2E、共享Chrome可用性、全量回归 |

**关键路径：**P0-0→P0-1→P0-2→P0-3→P0-4→P0-5→P1-A-1→P1-A-2→P1-A-3→P1-A-4。P0-1与P0-2的安全/存储问题未解决时，后续工作没有可靠基础；P0-4未通过双门禁矩阵时，不应接真实Run；P1-A-2未证明确定性计票时，不应做会议UI。

可以并行的只有文档、测试fixture设计和不接生产的纯领域评审，不能并行打开多个相互依赖的生产批次。

## 27. 从规划进入正式开发的启动条件

### 27.1 可以先开始、不需要等待制度批准的工作

- P0-0工程基线、测试fixture和只读技术验证。
- P0-1通用Org Store与测试聚合。
- P0-2的Genesis/Root领域类型和测试用根认证fixture。
- P0-3/P0-4使用显式test_only宪制、委员会、Mandate和会议的纯领域测试。

这些工作不得写真实Org Root、不得激活真实中央制度、不得迁移真实委员。

### 27.2 激活真实Root前必须满足

1. 用户批准本实施规划及P0部署边界。
2. 用户确认唯一root Principal和根确认凭据方案。
3. 用户批准Root Charter保留事项、中央/总委员长权限范围。
4. 用户逐条确认创始Member及中央Membership/RoleAssignment。
5. P0-0/P0-1相关测试通过，备份/staging恢复已证明。

### 27.3 进入P1-A开发的条件

- P0全部批次通过验收并有逐批Git提交与测试报告。
- 真实Org writer、身份、委员会、Mandate、权限和迁移均可恢复。
- 现有功能全量回归无未解释失败。
- 会议候选规则明确标记candidate/test_only，正式规则待用户批准；不得用代码默认值冒充中央制度。

### 27.4 正式中央会议生效的条件

- 用户通过SovereignDirective批准具体MeetingRuleSet、参与成员、quorum/threshold、时间窗口及保留事项。
- P1-A真实Run接入、投票并发、决议effect和UI/恢复验收全部通过。
- 高风险外部行动的Action Approval路径已验证。

未达到这些条件时，只能停留在测试组织与测试会议，不得宣称已经形成正式组织。

---

## 28. 最终实施判断

本计划已经把下一步从泛化架构讨论收敛为可执行工程序列：

- 先做**物理机制共享、领域语义独立**的Org Store。
- 再用Genesis Saga和独立根确认凭据建立唯一可信Root。
- 然后完成委员会、成员、Mandate和组织/执行双门禁。
- 最后才开放组织界面、最小会议与真实Run责任链。

每个批次都有明确依赖、文件边界、API/事件、测试、回滚和用户确认点。后续开发不需要再讨论「委员会是不是Agent Group」「会议是不是聊天」「权限是不是Prompt」这些基础问题，只需按批次实现、验证、提交和复盘。

**本规划完成后应暂停，等待用户审阅与批准；不应自行开始代码开发。**
