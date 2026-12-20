# my-agent中央委员会与多级智能组织体系基础架构研究

> 日期：2026-12-20  
> 审计基线：`C:/tools/my-agent`，`main@813304359048b18404809ef6d60ebdb71a194adb`  
> 任务性质：只读现状审计、外部技术调研与目标架构设计；未修改my-agent代码、数据、配置、工作流或目录结构  
> 会议专项文档：[20261220-myagent-meeting-system-design.md](./20261220-myagent-meeting-system-design.md)  
> 标记约定：**[现状]** 有当前代码或运行记录支持；**[历史]** 有长期记忆或历史文档支持；**[外部事实]** 有本报告列出的一手来源；**[设计建议]** 本次提出的目标设计，尚未实现；**[待决]** 仍需用户或后续实施任务决策。

---

## 0 . 执行摘要：对最终核心问题的回答

如果未来my-agent有几十名独立委员、多个职能不同的委员会、跨委员会任职、独立会议与项目，并由中央委员会统一协调，底层不应采用「一个Superintendent Agent＋若干Prompt＋一个共享聊天室」，而应采用以下三层组织操作系统：

1. **组织控制面**：以Principal、Member、Committee、Membership、RoleAssignment、Charter、Mandate、Policy表达「谁，以什么组织身份，在什么范围内，能做什么」。组织职务不进入模型配置，权限不由Prompt自报。
2. **议事与工作控制面**：以Meeting、AgendaItem、Proposal、Deliberation、Vote、Decision形成共同意志；以Project、Task、Delegation、Commitment把决议转成可验收工作。会议不是Session，决议不是模型总结，接受委托不是收到消息。
3. **执行、证据与记忆面**：继续复用现有Session/Run/Step/Action/Observation、Event Log、Checkpoint、Recovery、Approval、Model Client、Context Engine、Trace、Evaluation；新增组织事件日志、会议记录、决议、工作成果与分层记忆，通过稳定ID和Evidence互相引用。

**[设计建议] 总原则是「组织关系显式化、权威来源单一化、执行事实与组织事实分账、跨聚合流程可恢复、模型结论不冒充制度结论」。**

- 委员身份连续来自持久Member/Principal与不可篡改的任职、工作和证据历史，而不是来自某个模型或常驻进程。
- 权责清晰来自Membership＋RoleAssignment＋Mandate＋Policy的作用域求值，而不是把`admin`当委员长、把`central`当组织角色。
- 运行可靠来自每聚合事件日志、幂等命令、revision乐观并发、Outbox/Saga、现有Durable Run，而不是跨文件假装ACID或失败后盲目重试。
- 历史可追溯来自「正式事实、委员意见、模型推断、外部声明」分类型存证，决议与任务可回到具体会议、选票、委员Run和Artifact。
- 长期扩展来自委员会类型只共享少量核心身份合同，使命、议事规则、权限与资源政策由各自Charter决定；不为所有委员会套同一议事模板。

中央委员会在这个模型里是**根治理组织与跨组织协调者**，不是所有工作的执行者。用户是现实最高治理主体；总委员长是用户在中央委员会中的组织职务；中央委员会是独立组织实体；中央协调Agent是普通AI Member，可被授权执行协调事务，四者绝不能合并。

---

# 第一篇　研究方法与中央委员会的历史定位

## 1 . 研究方法、证据范围与限制

### 1.1 实际检查范围

**[现状]** 本次直接阅读并交叉核对了以下当前实现，而非只读README：

- 入口与面板：`server/index.mjs`、`server/api.mjs`、`server/runner.mjs`、`server/store.mjs`、`server/events.mjs`、`public/index.html`、`public/assets/overview.js`。
- 当前领域合同：`kernel/domain/{entities,states,events,ids,interruptions}.mjs`、`docs/PHASE1-DOMAIN-MODEL.md`。
- 执行运行时：`kernel/main.mjs`、`kernel/runtime/{host-service,session-actor,scheduler,run-admission,run-persistence,event-store,run-coordinator,child-run-manager}.mjs`。
- 目标、上下文与记忆：`kernel/goals.mjs`及`docs/GOALS.md`、`kernel/conversation.mjs`、`kernel/session.mjs`、`kernel/memory/prefetch.mjs`、`kernel/prompt/composer.mjs`、`kernel/hooks.mjs`。
- 权限与安全：`kernel/permissions.mjs`、`kernel/mcp/policy.mjs`、`server/api.mjs:trustedActor`、仓库`AGENTS.md`。
- 测试与文档：134个`tests/*.test.mjs`文件、`README.md`、Phase 1–6文档及ADR；另参考一份本机笔记（`20261220-委员通信与事件循环设计.md`，不在本仓库），但以当前代码纠正其中关于Child Run工具与跨委员能力的旧假设。

**[现状]** 基线工作区没有本研究造成的diff；既有未跟踪 `.bak`与`benchmarks/last-run.json`保持原样。`package.json`的`dependencies`与`devDependencies`均为空，符合零第三方运行时依赖约束。

**[现状]** 本研究未重新跑全量测试，因为任务是只读架构研究且现有部分测试可能启动Host/写临时数据。作为辅助证据，GitHub Actions Run 44（当前同一SHA `8133043`）已查询为`success`，完成于2026-12-20；这不等于本研究重新验证了UI或组织功能。

### 1.2 外部资料方法

**[外部事实]** 外部资料优先使用官方文档、官方工程博客、NIST、ISO、标准组织与协议规范；关键结论打开正文核对。滚动文档统一标「2026-12-20访问」，不把搜索摘要当原文。ISO 37000官方页面只能取得标准身份信息，正文受访问限制，因此本报告不声称引用其具体条款。

### 1.3 研究边界

- 本报告不是实施commit，不定义已经存在的Committee/Meeting功能。
- 文件布局、API、状态机和矩阵均为可进入实施的**目标合同草案**，实施前仍需冻结ADR与迁移方案。
- 没有进行几十委员的压力实测、真实模型会议实验或多用户安全验收；这些被列为后续验证，不假装已有读数。

## 2 . 中央委员会从中央工作区到中央组织

### 2.1 已确认的历史起点

**[历史]** 长期记忆`20261025-006`记录：早期「中央委员会」指当时的`D:\central-committee`工作区/目录本身，DSH只是其中一个Agent成员，委员长负责拍板，目录与全体Agent共同出方案、统筹和提反面意见。

**[历史]** 长期记忆`20261202-027`记录：之后明确「委员长只有用户本人，Agent称委员A、委员B」，面板定位为用户宏观控制台，委员管理只是其中一个入口。

**[历史＋现状]** 后续迁移到`C:\central\committee`与my-agent面板。当前代码仍保留这一阶段痕迹：

- `server/store.mjs:139`将委员进程cwd固定为`C:/central/committee`；默认Persona写「你是委员会的一员，用户是委员长」（`server/store.mjs:195-203`）。
- `server/index.mjs:238-241`在空目录时播种委员A/B；`public/index.html`把首页称为「委员会控制台」，实质展示委员卡片、会话与运行状态。
- `kernel/domain/entities.mjs:29,195`把`AgentProfile.role`固定为`central`；`kernel/permissions.mjs`又说明「不再区分委员类型，一律称中央委员」。

因此，**当前实现体现的是「中央工作区＋一组中央委员」阶段，不是已经实现的多级组织阶段。**「中央委员会」在当前代码中主要是工作区、UI与Prompt语义，尚不是独立持久组织实体。

### 2.2 本次任务提出的新定位

**[设计建议]** 新阶段应正式完成四次分离：

| 概念 | 它是什么 | 它不是什么 |
|---|---|---|
| 用户Principal | 现实人类主体及系统最高治理身份；保留最终授权、撤权、改章程与不可逆操作控制权 | 不是AI Member，不是某次Run |
| 总委员长RoleAssignment | 用户Principal在中央委员会中担任的一项有任期、有职权边界的组织职务 | 不是另一个用户，不是中央协调Agent，不是无限权限别名 |
| 中央委员会Committee | 有稳定committeeId、章程、成员、会议、组织记忆和下辖关系的根治理组织 | 不是目录、UI页面、Agent Group或Orchestrator |
| 中央协调Member | 可被委派协调工作的AI委员；其权力来自Membership、Role与Mandate | 不是用户投射，不天然拥有总委员长职权 |

**[设计建议]** 用户可以把部分总委员长事务通过明确Mandate交给AI委员办理，例如汇总议程、提醒会议、初审材料、跨委员会催办；但AI只取得Mandate明文列出且用户可委派的那部分权力。修改根治理规则、任免总委员长、管理根凭据、永久销毁组织历史、最终推翻用户决定等事项始终保留给用户本人。

---

# 第二篇　my-agent当前架构审计

## 3 . 当前实现全景

**[现状]** 当前真实主路径为：

```text
Browser UI
  → server/index.mjs（本机/令牌访问控制、静态页面、远程入口）
  → server/api.mjs（委员/会话/Goal/Approval/Run等HTTP API）
  → server/runner.mjs（每委员Host生命周期、Generation/Drain、stdio）
  → kernel/main.mjs --serve
  → HostService
       ├─ RunAdmission（先持久化created/queued）
       ├─ SessionActor（同Session FIFO、单活跃）
       ├─ Scheduler（跨Session有界公平并发）
       ├─ RuntimePool/InvocationContext
       └─ RunCoordinator
            ├─ Model Client → llm.mjs → 统一Gateway
            ├─ Context Manager / Typed Context Engine
            ├─ Action/Approval/Interruption/ChildRun
            └─ Run Event Log + Projection + Checkpoint + Recovery
```

这条路径已经具备较好的**单委员、多会话、耐久执行底座**，但没有上面的组织控制面与议事工作面。

## 4 . 逐项审计矩阵

状态含义：**完整**＝在当前目标范围内已有生产实现；**部分**＝有可复用实现但不能满足新组织语义；**合同**＝只有领域工厂/接口或局部证据；**缺失**＝未发现生产实现；**冲突**＝现有语义与目标组织模型不能直接共用。

| 审计项 | 状态 | 当前实现与代码依据 | 对新组织目标的判断 |
|---|---|---|---|
| 1. 项目结构与技术栈 | 完整 | Node 26/ESM；`kernel/`、`server/`、原生`public/`、JSON/JSONL；零第三方运行时依赖 | 保持，不引入数据库、向量库或Agent框架 |
| 2. 核心入口与执行流程 | 完整 | `server/index.mjs`；`server/runner.mjs:1-30`；`kernel/main.mjs:serve()`；`host-service.mjs` | 可作为组织命令触发委员Run的执行入口，但不是组织调度器 |
| 3. 核心领域对象 | 部分 | `entities.mjs:601`仅注册AgentProfile、Session、Turn、Task、Run、Step、Action、Observation、Checkpoint、Artifact | 可复用执行对象；缺组织/会议/决议/项目等对象 |
| 4. Agent角色定义 | **冲突** | `AGENT_ROLES=['central']`，`role !== central`直接拒绝（`entities.mjs:29,195`） | 这个role是旧Host分类，不能扩展成组织Role；新Role必须独立 |
| 5. 中央委员会实现 | **部分/概念残留** | 固定cwd、默认Persona、控制台标题、播种委员A/B；无Committee存储与API | 目前不是独立组织；不可把UI名称当组织实现 |
| 6. 委员身份与档案 | 部分 | `createMember`生成`m-...`；`member.json`、`persona.md`、memory、sessions、model、mcp（`store.mjs:122-179`） | 有稳定ID与持久档案起点；缺Principal、生命周期、任职史、关系、能力证据 |
| 7. 委员删除与连续性 | **冲突** | `DELETE /api/members/:id`在无活动任务时`fs.rmSync(...recursive:true)`（`api.mjs:1077`附近） | 适合测试数据清理，不适合正式组织身份；目标应采用retired/archived＋历史保留 |
| 8. 模型与委员关联 | 完整（执行维度） | `member.model={provider,model}`；`store.mjs:158`；Host每轮`ensureModel/loadModel` | 已支持换模型不换memberId；Model不应成为Member主键或能力证明 |
| 9. Session/Run/Runtime边界 | 完整 | Session属于member；Run有独立runId/memberId/sessionId/turnId；Host是每委员进程，RuntimePool复用执行资源 | 可直接复用，需新增meetingId/workItemId等关联而非改主键 |
| 10. 会话与历史 | 完整 | `kernel/session.mjs` Canonical JSONL；`conversation.mjs`分支投影；`server/store.mjs`另有UI transcript | 可复用私人准备/工作会话；不能把Meeting落成其中一种聊天历史 |
| 11. 记忆系统 | 部分 | `memory/core.md`、待确认`memory/inbox.jsonl`；Memory MCP检索；Handoff；Context scope为agent/session/task/run/step | 缺committee/project/meeting组织记忆、共享授权、证据与验证状态；inbox不是通信邮箱 |
| 12. 消息与通信 | 部分/缺失 | `server/events.mjs`是UI SSE；SessionActor.mailbox是进程内FIFO；`kernel/queue.mjs`是steer/followup；无跨委员持久消息路由 | 需要独立Message/WorkRequest Inbox/Outbox；不要复用memory inbox或SSE当组织通信 |
| 13. Child Run/委托 | 部分 | `child-run-manager.mjs:133,147`默认继承父`memberId/taskId`；独立子Session/Run/Event Log，支持聚合、取消、恢复；`run-coordinator.mjs:342`已显式注入`child_run`工具 | 是「同委员子执行」，不是跨委员任务委托；可复用耐久机制，不能当Commitment |
| 14. Task/Project/工作流 | 部分 | Task只有`entities.mjs:297-325`合同与taskId传递，未发现生产Task Manager；Goal/Strategy/Plan在 `<memberDir>/goals`，有revision、用户确认/批准；Project未实现 | Goal可复用个人目标澄清；组织Task需负责人、决议来源、验收证据；Project需新建 |
| 15. 事件与自动化 | 合同/部分 | Domain Event用于Run；`Observation.kind`有external_event；Hooks有点位但默认注册表为空；README明确MCP动态subscriptions未实现 | 无业务Event接入、订阅、分诊、升级会议规则；Run Domain Event与Business Event必须分开 |
| 16. 审批/恢复 | 完整（执行维度） | Action审批绑定run/step/action/fingerprint，Interruption/Resume持久化；恢复前重验；`trustedActor`不信客户端自报身份 | 可复用为组织Decision Approval的技术模板，但工具审批不等于委员会批准决议 |
| 17. 权限与安全 | 部分 | `restricted/executable/user/admin`控制工具/写入/进程；MCP本地白名单；本机或remote-token actor | 是执行能力，不含组织治理权；当前只有单用户/共享令牌主体，不能直接支撑多人类Principal |
| 18. 前后端交互 | 完整（现有UI） | 原生JS；委员/设置/统计/Run/审批界面；全局SSE | 缺委员会、组织图、会议、议程、表决、决议与组织记忆视图 |
| 19. 持久化 | 完整（Run）/部分（配置） | Run每聚合`events.jsonl`严格sequence/eventId/fsync；Projection可重建；Checkpoint恢复；member.json原子写但无组织revision/CAS | 强烈推荐复用Run Mutation模式到组织聚合；member.json不直接扩成全部组织数据库 |
| 20. Trace/Evaluation | 完整（执行维度） | Unified Trace spans；Evaluation从真实Run/Event Log/Session/Artifact派生记录 | 可评估委员准备意见、任务执行和证据；不能由LLM Judge替代法定计票或决议生效 |
| 21. 会议/提案/表决/决议 | **缺失** | 代码与API未发现Meeting/Agenda/Proposal/Vote/Decision/Quorum；测试检索亦无会议合同 | 全新bounded context，但复用现有执行与持久化机制 |
| 22. 委员会层级/跨组织任职 | **缺失** | 无Committee、Membership、RoleAssignment、CommitteeRelation | 需要新建；现有`central`与workspaces均不能替代 |
| 23. 测试与技术债 | 部分 | 134个测试文件覆盖现有运行时；当前SHA对应CI Run 44 success；文档中Phase历史状态与GOALS旧「中央/特派」措辞并存 | 新组织必须新增组织并发、崩溃、权限与议事测试；文档要区分历史合同与当前事实 |

## 5 . 可直接复用与绝不能误用的现有资产

### 5.1 直接复用

- **Durable Run机制**：每Run Event Log、严格序号、eventId幂等、文件锁、Projection、Checkpoint、Owner fencing、Recovery Bootstrap。
- **执行调度**：RunAdmission→SessionActor→Scheduler→RuntimePool→RunCoordinator；会议服务只生成工作请求，不绕过这一层。
- **执行边界**：Model Client、Context Engine、工具策略、Action outcome_unknown、Interruption/Approval/Resume、ChildRun聚合与恢复。
- **身份基础**：持久memberId、persona、memory、model/mcp/skills配置、每委员Host。
- **证据基础**：Session/Run/Step/Action/Observation/Artifact refs、Trace、真实Run Evaluation。
- **修订思想**：Goal/Strategy/Plan的revision、确认、选择、批准分离，可借鉴到Proposal/Decision/Mandate，但不复用其单委员归属语义。

### 5.2 不能误用

- `AgentProfile.role='central'` ≠ 组织Role；`permissionLevel='admin'` ≠ 总委员长。
- `member.workspaces` ≠ 组织辖区或治理权限；只是Toolkit执行资源。
- `SessionActor` ≠ 委员主体；其mailbox也不是持久组织邮箱。
- `ChildRun` ≠ 跨委员任命；`Goal` ≠ 委员会决议；`Approval` ≠ 会议表决。
- `events.jsonl`（Run）≠ 全组织事件总线；`server/events.mjs`（SSE）≠ 业务事件系统。
- `memory/inbox.jsonl` ≠ 委员收件箱；共享Memory MCP ≠ 自动可见的组织记忆。

---

# 第三篇　目标总体架构

## 6 . 三层组织操作系统与五个Bounded Context

**[设计建议]** 采用分层而不拆仓库、不引入微服务依赖的模块化单体。Bounded Context是领域边界，不要求立即拆进程。

```mermaid
flowchart TB
  U[用户Principal / 最高治理] --> CP

  subgraph CP[组织控制面]
    O1[身份与组织<br/>Principal Member Committee Membership RoleAssignment]
    O2[治理与议事<br/>Charter Mandate Meeting Proposal Vote Decision Policy]
    O3[工作与承诺<br/>BusinessEvent Issue Project Task Delegation Commitment]
  end

  subgraph EP[委员执行面：复用现有my-agent]
    E1[Member WorkRequest / 持久Inbox]
    E2[HostService / SessionActor / Scheduler]
    E3[Session Run Step Action Observation]
    E4[ModelClient Context Tools Approval Recovery ChildRun]
  end

  subgraph KP[证据与记忆面]
    K1[组织事件日志 / 投影]
    K2[Minutes Decision Artifact Evidence]
    K3[Member / Committee / Work / Procedure Memory]
    K4[Trace Evaluation]
  end

  O1 --> O2 --> O3 --> E1 --> E2 --> E3 --> E4
  E3 --> K4
  O1 --> K1
  O2 --> K1
  O3 --> K1
  E3 --> K2
  K2 --> K3
  K3 -.授权引用.-> E4
```

| Bounded Context | 拥有的权威对象 | 不应拥有的职责 |
|---|---|---|
| Identity & Organization | Principal、Member组织侧、Committee、Membership、Role、RoleAssignment、Relationship | 不执行模型，不统计选票 |
| Governance & Deliberation | Charter、Mandate、Policy、Meeting、Agenda、Proposal、Deliberation、Vote、Decision、Approval | 不直接调用工具，不把聊天当决议 |
| Work & Commitments | BusinessEvent、Issue、Project、Task、Delegation、Commitment、WorkRequest | 不修改组织身份，不自行扩权 |
| Execution（现有） | Session、Turn、Run、Step、Action、Observation、Checkpoint、Runtime/Model配置 | 不决定组织成员资格、法定人数或决议效力 |
| Evidence & Knowledge | Artifact、Evidence、Memory、Minutes、组织历史、Trace/Evaluation投影 | 不用向量相似度替代事实来源与权限 |

## 7 . 委员会作为独立组织实体

### 7.1 持久存在条件

**[设计建议]** 委员会只要具有稳定committeeId、有效或历史Charter、成立依据（用户命令或有效Decision）及组织事件日志，就能在没有任何在线委员、活动Run或进行中会议时继续存在。活跃状态只是生命周期属性，不是存在性的来源。

委员会至少拥有：

- 身份：committeeId、name、kind、status、createdAt、dissolvedAt。
- 使命与边界：mission、purpose、scope、nonGoals、reservedMatters。
- 治理：当前charterRevision、议事规则、决策权限、授权限制、回避与监督规则。
- 人员：Membership、RoleDefinition、RoleAssignment；均允许为空或休眠。
- 关系：唯一主隶属关系及多条指导/协作/继承关系。
- 资产与知识：Workspace/资源引用、Artifact、组织记忆、会议与决议历史。
- 运行制度：会议类型、法定人数、表决门槛、异步规则、常设职务、任务与项目。

### 7.2 类型不是同一模板

| 类型 | 主要职能 | 典型决策权 | 生命周期特点 |
|---|---|---|---|
| 中央委员会 | 根治理、组织章程、跨委员会协调、保留事项 | 在用户宪法内最高组织决策；用户保留事项除外 | 唯一根、不可由下级撤销 |
| 常设下辖委员会 | 长期职能治理与执行监督 | Charter内的独立决策；越界上报 | 长期存在，可休眠/改组 |
| 专业委员会 | 专业审议、标准、评估与技术建议 | 可有专业决定权或仅建议权，由Charter指定 | 长期，强调能力证据与回避 |
| 临时委员会 | 特定调查、协调或突发事项 | 限定主题与期限，不自动成为常设组织 | 到期复核、解散留史 |
| 专项工作委员会 | 交付特定项目/决议 | 以项目决策与执行授权为主 | 随项目验收关闭，资产移交 |
| 委员会内部专业小组 | 细分研究、起草与咨询 | 默认只有建议权 | 可由上级委员会设立，简化章程 |

**[设计建议]** 这些类型共享身份、成员、会议和记录核心，不共享同一权限模板。专业委员会的「技术通过」不应自动等于中央委员会的「组织批准」；临时委员会也不能因开会多数决获得章程外权力。

## 8 . 层级、隶属、指导与协作

**[设计建议]** 必须分成三类CommitteeRelation：

1. **subordination（组织隶属）**：每个非根委员会在同一有效时间只有一个primaryParentCommitteeId，用于授权边界、保留事项与责任链。禁止成环。
2. **guidance（业务指导）**：允许多对多，只赋予审议/建议/监督权，不自动产生人事任免或最终批准权。
3. **collaboration（临时协作）**：有scope、期限与资源约定，用于联合项目或联席会议，不改变隶属与章程。

- 下辖委员会可以提出独立议案，并在Mandate内独立决策；越权议案应转为「向上建议」，不能假装已通过。
- 中央保留事项包括组织宪法、下级设立/撤销/合并、跨委员会重大资源、根权限、外部高风险行动与章程指定事项；日常专业事项应尽量授权下级。
- 组织合并、撤销和职能转移通过`CommitteeSuccession/Transfer`事件记录：旧committeeId不改名复用、历史不重写，新委员会引用predecessor/successor与资产移交清单。
- 历史查询必须按`validFrom/validTo`还原当时层级；当前树只是最新投影。

## 9 . 委员作为独立智能主体

### 9.1 成立条件

**[设计建议]** 一个真正的Member至少满足：

1. 有稳定memberId与对应Principal，换模型、进程、Session、Run不变。
2. 有持久Persona/档案、组织经历、当前与历史Membership/RoleAssignment。
3. 有个人记忆与可审计工作成果，不把每次模型上下文当全部记忆。
4. 有独立责任主体：发言、投票、承诺、交付、审核与失误都能归因到memberId。
5. 有显式能力与执行授权：模型、工具、Workspace、Mandate各自独立。
6. 有暂停/恢复/退休/复任机制，离任只终止任职，不抹掉历史。

当前member.json已满足第1条和部分第2/4条，其余需要组织层补齐。

### 9 .2 Member、Model、Runtime、Run、Session、Memory、Role、Membership

- **Member**：持久智能主体。
- **Model**：某次推理使用的模型配置，可随任务变化；模型能力不自动成为委员能力。
- **Runtime**：Host、MCP、工具与环境资源；可重建，不是身份。
- **Run**：一次具体执行尝试；多个Run可属于同一工作项或会议准备。
- **Session**：一条对话/工作上下文线程；委员可有多个Session，会议不与其一一对应。
- **Memory**：按owner/scope/provenance管理的信息；不是Session的无限延长。
- **Membership**：Principal/Member与Committee的持续关系。
- **RoleAssignment**：在某一Membership/Committee作用域内担任职务的任期记录。

### 9.3 自主性与成长

**[设计建议]** 自主行为统一先形成持久WorkRequest/Proposal，而不是让Member Loop无约束跑：

- 主动发现：从订阅BusinessEvent、承诺到期、会议通知、风险信号生成Issue或Proposal。
- 主动建议/发起咨询：需要相应提案权；没有提案权时提交给有权的Membership/委员会。
- 接受/拒绝委托：在能力、资源与Mandate内作出显式决定，形成Commitment或拒绝记录。
- 申请资源/上报风险：产生审批请求或上级BusinessEvent，不直接改权限。
- 唤醒：持久Inbox新事件、到期承诺、会议程序、Run完成；无工作则不调用模型。
- 控制：每个Mandate可设独立token/费用/并发/对外动作预算、去重键与冷却策略；这些是**特定组织授权的资源边界**，不是给现有Run增加全局步数/超时限制。

能力档案采用「声明＋证据＋评估」：CapabilityClaim只表示自我声明；CapabilityAssessment必须引用真实Run、Artifact、审核Decision与适用范围。换更强模型可以重估能力，但不能自动晋升职务或扩权。经验先进入候选Memory，经审核或重复验证才成为可复用Procedure。

## 10 . 委员关系网络

**[设计建议]** Relationship是持久、带方向、带作用域和历史的实体，不是消息边。至少支持colleague、professional_peer、supervisor、delegator、reviewer、advisor、mentor、supervisee、dependency、competition、temporary_collaboration。

- 组织上下级优先由Committee/RoleAssignment推导，不另写一条容易过期的手工supervisor关系；若显式存储，必须标记derivedFromRoleAssignmentId。
- 专业合作可跨委员会，以双方或相应授权者确认后生效；只授予约定范围内的信息共享/复核权，不改变组织隶属。
- Relationship有fromPrincipalId、toPrincipalId、kind、scope、validFrom/validTo、status、establishedBy、evidenceRef。
- 同事/合作/顾问/师徒不自动产生管理权；reviewer只获得被审对象的指定证据读取与评价权。
- 竞争关系只作分析，不授予任何权限；冲突时组织职责、有效Mandate和回避规则优先于私人合作关系。

---

# 第四篇　外部技术调研与取舍

## 11 . 一手资料对照

下表同时回答「解决什么、机制、适合什么、不能照搬什么、与现状差异、如何融合、复杂度」。

| 技术/来源 | 解决的问题与机制 | 对my-agent的可借鉴点 | 不适合直接照搬及融合方式 | 复杂度 |
|---|---|---|---|---|
| OpenAI Agents SDK（官方Agents/Handoffs/Sessions/Guardrails/Tracing，滚动文档） | Agent＋Runner执行循环；Handoff转移控制；Session管理历史；护栏；生成/工具/交接span | Handoff的输入过滤与目标授权、每目的地guardrail、会话恢复与副作用人工核实、trace脱敏 | Handoff主要在同Run内，且默认共享历史，不是组织任命；my-agent已有ModelClient/Run/Approval，应仅借鉴合同，不引入SDK | 中；主要在新Delegation/Policy |
| Anthropic《Building effective agents》（2024-12，页面含后续更新提示） | 区分固定workflow与开放agent；强调简单组合、并行、orchestrator-workers、环境ground truth | 会议程序用确定性workflow，意见准备用开放Run；先简单再复杂；以Artifact/工具结果校验进展 | 不把中央委员会做成无所不能的中央LLM Orchestrator；确定性计票/权限由代码做 | 低；是设计约束 |
| Anthropic《How we built our multi-agent research system》（2025-06-13，2026-10-09修改） | Lead＋并行子Agent，独立上下文；实测适合广度优先，但token成本与协调错误显著 | 独立准备意见、并行专业研究、从小样本评估、观察整体交互、持久恢复 | 不能把「更多委员」当默认性能手段；同步会议和强依赖工作不宜盲目并行；组织需预算与评估 | 中高；自主运行必须计量成本 |
| Google发起的A2A Protocol（当前官方规范，滚动） | 独立且不透明的Agent系统互操作；AgentCard能力声明；Message/Task/Artifact；轮询/流式/push；鉴权作用域 | P3外部Agent互联：外部身份、能力卡、异步任务、artifact、版本协商、授权范围 | A2A不管内部委员会章程、投票和职务；不能把外部Task当内部组织Task；经Interop Adapter映射 | 高；放P3，不影响P0 |
| Microsoft AutoGen AgentChat（稳定文档） | RoundRobin/Selector/Magentic/Swarm Teams；共享上下文；终止条件；Memory add/query/update_context | 可借鉴参与者接口、终止/取消语义、记忆接口； selector_func可用确定性流程 | 轮流发言/共享聊天不是会议制度；模型选下一发言人不能决定法定程序；不引入AutoGen | 中；只保留会议引擎自研 |
| LangGraph（官方Overview/Persistence/Memory） | 图式持久执行、HITL；Checkpointer管thread state，Store管跨线程长期记忆；semantic/episodic/procedural区分 | 明确执行Checkpoint与组织/长期记忆分层；会议流程可建模为持久状态机；记忆按namespace | 现有my-agent已有等效Run底座，不能再叠一个图运行时；不采用其Store/向量依赖 | 低；概念映射即可 |
| Erlang/OTP（官方Design Principles、supervisor） | worker/supervisor分层、one_for_one/one_for_all等故障隔离、重启强度限制、gen_statem | Member Host/MeetingWorker故障隔离；失败只恢复相应聚合；用持久状态机与退避防重启风暴 | 组织上下级不等于进程监督树；崩溃重启不能自动重放副作用或重置会议 | 中；复用现有Owner/Recovery优先 |
| Azure Event-driven Architecture指南 | 生产者/消费者解耦；pub-sub与可回放event stream；broker与mediator拓扑及最终一致性风险 | BusinessEvent订阅与组织流程Mediator分开；每聚合有序、跨聚合因果关联；消费者幂等 | 不引入外部broker；不把无持久UI EventEmitter当事件流；不承诺全局实时一致 | 中 |
| Azure Event Sourcing Pattern | append-only事件为事实源、replay/materialized view、乐观并发、schema演化；明确复杂度警告 | 组织身份、任职、会议、决议确需审计与历史重建，适合事件溯源；复用现有Run Mutation | 不给所有静态配置和每次模型token都上事件溯源；跨文件无ACID，需Saga/Outbox | 中高；限核心聚合 |
| Microsoft DDD领域分析 | Bounded Context、统一语言、实体/聚合/领域服务；按业务能力划界 | 防止把Member/Role/Session/Meeting/Decision混为一谈；组织与执行分上下文 | 不机械按每层拆微服务；本机模块化单体即可 | 低 |
| NIST RBAC（INCITS 359-2012背景） | 用户—角色—权限，降低授权管理成本，支持角色互斥等 | RoleDefinition/RoleAssignment作为治理基线；职务与任期显式化 | RBAC单独无法表达某项目、某会议、某参数范围；需ABAC/Mandate | 中 |
| NIST SP 800-162 ABAC（2014，2019更新） | 按主体、对象、操作、环境属性与策略关系判定授权 | `subject+membership+role / action / resource+committee+project / mandate+time+decision`求值 | 属性规则太多会难审计；保持小型确定规则、deny优先、可解释reason | 中高 |
| AWS Transactional Outbox指南 | 避免数据库写与消息通知双写不一致；至少一次＋幂等；跨库用Saga | 决议事件提交后才派发Task；崩溃可重复投影/投递；跨委员会流程用Saga | JSON/JSONL没有数据库事务，需单聚合日志含effect，再幂等投影；不可声称exactly-once副作用 | 高但必要 |
| Robert’s Rules of Order官方网站 | 提供持续维护的议事程序体系，说明会议需要议程、秩序与正式程序而非闲聊 | 作为议程、动议、法定人数、表决、会议记录、复议等制度参考 | 不照搬特定国家/组织规则；每委员会Charter自定义，代码只执行已配置规则 | 中 |
| ISO 37000:2021官方目录 | 确认存在《Governance of organizations — Guidance》标准 | 仅作后续治理原则研读入口 | 本次官方正文受403限制，未引用具体条款，不用它给设计背书 | 待后续 |

### 11.1 调研后的明确技术决定

1. **不引入上述Agent框架**：现有执行底座已覆盖其成熟能力，再叠加会形成第二套Run/Session/Checkpoint。
2. **组织制度自研，通用执行复用**：新研发集中在Committee/Membership/Meeting/Decision/Work/Policy，不重造模型调用、工具、Workflow。
3. **事件溯源只用于高审计价值聚合**：Committee、Membership、RoleAssignment、Meeting、Proposal、Decision、Task、Delegation等；模型流式增量不进入组织事件。
4. **A2A是未来边界，不是内部模型**：内部委员协作使用本地稳定合同；P3再通过Adapter暴露AgentCard/Task/Artifact。
5. **会议与自主运行必须计量成本**：Anthropic的实测提醒「多Agent并不天然更优」。每委员会应有可观测的Run/token/工具/等待/重复工作指标，而不是追求发言数量。

---

# 第五篇　完整领域模型

## 12 . 核心实体、字段、关系、生命周期与归属

下表中的「管理模块」是目标职责，不是当前已有文件。**粗体实体建议作为聚合根**；其余可作为聚合内子实体或独立快照，实施时按一致性边界复核。

### 12.1 身份与组织

| 实体 | 为什么存在与核心字段 | 关系与生命周期 | 管理模块 |
|---|---|---|---|
| **Principal** | 安全与责任主体，统一人、AI、外部Agent、系统服务；`principalId, kind(human/member/external/service), subjectRef, status, authMethods, createdAt` | human可担任总委员长；member一对一关联Member；active→suspended→retired，历史不删 | Identity Service |
| **Member** | 独立智能主体组织侧档案；`memberId, principalId, displayNameRef, personaRef, status, capabilityProfileRef, homeRefs, createdAt, retiredAt` | 多Session/Run/Memory/Membership；draft→active↔suspended→retired，复任用特权事件，不新建身份 | Member Registry＋现有memberDir |
| **Committee** | 独立组织实体；`committeeId, name, kind, mission, status, currentCharterRevision, foundingDecisionRef, createdAt, dissolvedAt` | 多Membership/Meeting/Relation/Memory；proposed→active↔suspended→dissolved | Committee Registry |
| **Membership** | 主体与委员会的独立持续关系；`membershipId, principalId, committeeId, memberClass, status, validFrom/To, joinedBy, endedBy` | 一个Principal可有多个；proposed→active↔suspended→ended→archived | Membership Service |
| **Role / RoleDefinition** | 委员会内职务定义而非人员标签；`roleId, committeeId, code, title, powers, quorumEffects, termPolicy, isUnique` | 一个Role可有多个历史Assignment；active/deprecated，废弃不删历史 | Charter Service |
| **RoleAssignment** | 某Principal在委员会担任某Role的任期；`assignmentId, membershipId, roleId, committeeId, principalId, status, validFrom/To, appointedBy` | 总委员长、下级委员长、秘书均用它；nominated→active↔suspended→ended | Appointment Service |
| **Charter / CharterRevision** | 组织章程与授权上限；`charterId, committeeId, revision, mission, scope, meetingRules, decisionRules, reservedMatters, resourcePolicy, effectiveAt, supersedes` | Committee每时点一个有效revision；draft→proposed→effective→superseded/retired | Charter Service＋Decision Approval |
| **Mandate** | 可验证的具体授权；`mandateId, grantor, grantee, committeeId, actions, resourceScopes, constraints, nonDelegable, validFrom/To, status, sourceDecisionId` | 可给人/委员/职务；issued→active↔suspended→revoked/expired；不能超越grantor权限 | Authorization Service |
| **CommitteeRelation** | 委员会之间的隶属/指导/协作/继承；`relationId, fromCommitteeId, toCommitteeId, kind, scope, validFrom/To, sourceDecisionId` | subordination单父且非环；active→ended/superseded | Committee Registry |
| **Relationship** | 委员间持续关系；`relationshipId, fromPrincipalId, toPrincipalId, kind, scope, status, validFrom/To, establishedBy, evidenceRef` | proposed→active↔suspended→ended；权限另由Policy判定 | Relationship Service |

### 12.2 治理、会议与决策

| 实体 | 为什么存在与核心字段 | 关系与生命周期 | 管理模块 |
|---|---|---|---|
| **Meeting** | 正式组织活动而非聊天；`meetingId, sponsorCommitteeId, kind, title, purpose, status, convenerPrincipalId, chairAssignmentId, secretaryRef, mode, scheduledWindow, quorumSnapshotRef, minutesRef` | 可有MeetingParty/Agenda/Participant；draft→called→in_session↔suspended→adjourned→closed；called前可cancelled | Meeting Service |
| **MeetingParty** | 联席会议参与组织；`meetingId, committeeId, role(host/co-host/participant/observer), delegationRules` | 单委员会会议只有一行；联席会议多行 | Meeting Service |
| **MeetingParticipant** | 委员在具体会议的身份；`participantId, meetingId, principalId, membershipId, roles[], attendance, votingEligibility, recusals` | invited→confirmed→present/absent/excused/recused；一人多会用不同身份 | Meeting Service |
| **Agenda** | 会议议程的版本容器；`agendaId, meetingId, revision, status, adoptedAt, items[]` | draft→proposed→adopted→superseded；修改留revision | Meeting Service |
| **AgendaItem / Issue关联** | 将业务Issue或Proposal排入程序；`agendaItemId, agendaId, issueId?, proposalId?, order, desiredAction, status, sponsor` | proposed→accepted→presented→deliberating→voting→decided/closed；deferred/withdrawn | Deliberation Service |
| **Issue** | 需要处理的业务问题，不是Domain Event；`issueId, committeeId, title, sourceEventIds, severity, status, ownerRefs` | open→triaged→in_meeting/in_execution→resolved/closed；可不开会直接处理 | Work Intake |
| **Proposal** | 正式动议/议案及版本；`proposalId, committeeId, issueId?, sponsorPrincipalId, title, bodyArtifactId, revision, requestedDecision, status` | draft→submitted→under_review→voting→adopted/rejected/withdrawn/superseded | Proposal Service |
| **Deliberation** | 围绕议题/提案的正式审议轮次；`deliberationId, meetingId, agendaItemId, proposalId?, round, status, startedAt, endedAt` | open→closed/reopened；包含Opinion/提问/答复，不等于聊天 | Deliberation Service |
| **Opinion** | 可归属的正式意见；`opinionId, deliberationId, authorPrincipalId, stance, contentArtifactId, submittedRunId, submittedAt, isDissent` | submitted→entered_record/withdrawn_before_close；进入正式记录后不物理删 | Deliberation Service |
| **Vote / Ballot** | 单个合格表决人的投票事实；`voteId, votingRoundId, proposalId, voterParticipantId, choice, castAt, validAt, recusalCheck, runId?` | cast→valid/withdrawn/invalidated；截止前改票用新事件，计票由代码做 | Voting Service |
| **VotingRound** | 某Proposal的一次表决程序与规则快照；`votingRoundId, meetingId, eligibleSnapshot, quorumRule, thresholdRule, openedAt, closedAt, tally` | scheduled→open→closed→tallied/invalidated；重投是新round | Voting Service |
| **Decision** | 组织共同意志及效力；`decisionId, committeeId, proposalId?, meetingId?, votingRoundId?, kind, textArtifactId, authoritySnapshot, status, effectiveAt, approvals[], dissentRefs` | draft→recorded→pending_approval→effective→executing→fulfilled；可superseded/revoked | Decision Service |
| **Approval** | 对决议、计划或外部行动的单主体批准，不是Vote；`approvalId, subjectType, subjectId, approverPrincipalId, decision, policySnapshot, parameterFingerprint, status` | pending→approved/denied/cancelled/invalidated；现有Action Approval保持独立类型 | Approval Service＋现有runtime |
| **Policy / PolicyRevision** | 技术与组织统一规则；`policyId, revision, effect, subjects, actions, resources, conditions, priority, reason` | draft→active→deprecated；求值输出allow/deny/require_approval＋理由 | Policy Engine |

### 12.3 事件、项目、任务与承诺

| 实体 | 为什么存在与核心字段 | 关系与生命周期 | 管理模块 |
|---|---|---|---|
| **BusinessEvent** | 组织需要响应的外部/内部业务事实；`businessEventId, source, type, occurredAt, observedAt, payloadRef, trust, correlationId, dedupKey` | received→validated→routed→handled/ignored/dead_letter；不等于Domain Event | Event Intake |
| **EventSubscription** | 谁应知道/处理/升级某类事件；`subscriptionId, subscriberType, subscriberId, eventFilter, action(notify/enqueue/meeting/escalate), active, budgetRef` | active↔paused→ended；由授权者管理 | Event Router |
| **Project** | 长期目标与资源容器；`projectId, sponsorCommitteeId, title, charterRef, status, leadMembershipId, participantScopes, budgetRef, artifactRefs` | proposed→active↔paused→completed/cancelled→archived | Project Service |
| **Task** | 可验收工作单元；扩展现有合同而不强迫普通问答创建；`taskId, projectId?, committeeId, originDecisionId?, title, acceptanceCriteria, status, revision, assigneeCommitments` | 沿用planned→active↔blocked→completed/failed/cancelled→archived；完成需Evidence | Work Service＋现有domain |
| **Delegation** | 把工作从委托方交给受托方的流程；`delegationId, taskId, delegatorPrincipalId, delegateePrincipalId, scope, constraints, offeredAt, respondedAt, status` | offered→accepted/declined/withdrawn/expired；accepted→active→completed/superseded/cancelled | Delegation Service |
| **Commitment** | 受托方明确接受后的责任承诺；`commitmentId, delegationId, taskId, obligorPrincipalId, acceptedScope, acceptanceEvidence, duePolicy, status` | accepted→active↔suspended→fulfilled→verified；可breached/cancelled/superseded | Commitment Service |
| **WorkRequest** | 触发某委员Run的持久工作请求；`workRequestId, memberId, purpose, meetingId?, taskId?, inputRefs, allowedCapabilities, idempotencyKey, status` | queued→admitted→running→succeeded/failed/waiting/cancelled；映射Run，不等于Message | Member Loop＋RunAdmission |

### 12.4 证据、记忆与执行引用

| 实体 | 为什么存在与核心字段 | 关系与生命周期 | 管理模块 |
|---|---|---|---|
| **Artifact** | 持久产物引用；复用并扩展现有字段：`artifactId, ownerScope, kind, mediaType, storageRef, bytes, sha256, provenanceRunId, createdAt, supersedesId` | created→attested→superseded/archived；原件不随组织改组迁移ID | Artifact Store |
| **Evidence** | 将Artifact/Observation/Run/外部事实与某断言连接；`evidenceId, claimType, subjectRef, artifactRefs, observationRefs, verifier, verificationStatus, validAt` | collected→verified/disputed/superseded；缺证据不能默认verified | Evidence Service |
| **Memory / MemoryRecord** | 可检索的长期信息，不是原始事实源；`memoryId, ownerScope, memoryType, bodyRef, sourceEvidenceIds, trustClass, verificationStatus, validFrom/To, accessPolicy, supersedesId` | candidate→active→superseded/expired/archived；可disputed | Memory Service＋Memory MCP Adapter |
| **MemoryGrant** | 跨作用域共享某版本记忆/证据；`grantId, memoryId, granteeScope, allowedUse, validFrom/To, grantedBy` | active→revoked/expired；共享引用/受控副本，不扩大原权限 | Knowledge Sharing |
| **Message** | 通信传输事实；`messageId, threadId, fromPrincipalId, recipients[], kind, bodyRef, replyTo, trust, idempotencyKey, createdAt` | queued→delivered→read/answered/ignored；送达不等于接受任务 | Message Router |
| **Session（现有）** | 某委员的对话/工作上下文线程；增加可选`purpose, workRequestId, meetingPreparationRef` | 沿用当前分支/历史生命周期；不是Meeting | 现有Session/Conversation |
| **Run（现有）** | 一次执行尝试；增加可选`workRequestId, meetingId, agendaItemId, commitmentId`关联 | 沿用现有created…terminal；不是委员身份 | 现有Run Runtime |
| **Model / Runtime（现有）** | 模型配置与执行环境；Model由provider/model/thinking描述，Runtime是Host/MCP/工具资源 | 可替换、可恢复、可多实例；均不承担组织身份 | 现有ModelClient/Host |

## 13 . 权威来源与防止双事实源

| 数据 | 唯一权威 | 可重建投影/副本 |
|---|---|---|
| 委员执行配置 | 现阶段`member.json`、persona、memory/core等 | Member Registry中只保存引用，不复制provider/model/权限 |
| 组织身份与任职 | 各组织聚合Event Log | `member.json`不承载；组织列表/当前树是Projection |
| 会议程序与投票 | Meeting Event Log | 会议页面、tally、分钟索引 |
| 决议与批准 | Decision/Approval各自Event Log＋不可变正文Artifact | 任务看板、组织记忆摘要 |
| 工作执行 | 现有Run Event Log、Session Canonical History | Trace、UI、Evaluation Record |
| 工作承诺与验收 | Delegation/Commitment/Task Event Log | 委员个人待办 |
| 记忆 | 带Evidence/权限的MemoryRecord；原始事实仍指回账本/Artifact | Memory MCP检索索引、压缩摘要、向量索引（未来可选且非权威） |

---

# 第六篇　实体关系图

## 14 . 九组Mermaid关系图

### 14.1 用户、总委员长、中央委员会与协调Agent

```mermaid
flowchart TD
  U[Principal: 用户本人<br/>最高治理主体] -->|被任命/自任并保留根权限| A[RoleAssignment: 中央委员会总委员长<br/>有任期与章程边界]
  A -->|任职于| C[Committee: 中央委员会<br/>独立组织实体]
  R[RoleDefinition: 总委员长] --> A
  M[Member: 中央协调Agent<br/>普通AI委员] -->|通过独立Mandate承办协调事务| C
  U -->|用户保留事项直接决定| C
  C -->|授权/监督/协调| S[下辖Committees]
  M -.不继承用户根权限.-> U
```

### 14.2 多级委员会组织结构

```mermaid
erDiagram
  COMMITTEE ||--o{ COMMITTEE_RELATION : "from/to"
  COMMITTEE ||--o{ CHARTER_REVISION : "版本化章程"
  COMMITTEE ||--o{ MEMBERSHIP : "成员关系"
  COMMITTEE ||--o{ MEETING : "召开"
  COMMITTEE ||--o{ PROJECT : "主办"
  COMMITTEE_RELATION }o--|| DECISION : "依据（可空）"
  CHARTER_REVISION ||--o{ MANDATE : "授权上限"
  DECISION ||--o{ COMMITTEE_RELATION : "设立/改组/撤销"
```

### 14.3 委员、成员关系与职务

```mermaid
erDiagram
  PRINCIPAL ||--o| MEMBER : "AI主体"
  PRINCIPAL ||--o{ MEMBERSHIP : "加入"
  COMMITTEE ||--o{ MEMBERSHIP : "包含"
  MEMBERSHIP ||--o{ ROLE_ASSIGNMENT : "任期内任职"
  ROLE ||--o{ ROLE_ASSIGNMENT : "职务定义"
  COMMITTEE ||--o{ ROLE : "设置职务"
  MEMBER ||--o{ SESSION : "多个上下文"
  MEMBER ||--o{ RUN : "多次执行"
  SESSION ||--o{ RUN : "承载"
```

### 14.4 跨委员会成员关系

```mermaid
flowchart LR
  M[同一Member / Principal] --> M1[Membership A<br/>中央委员会]
  M --> M2[Membership B<br/>工程委员会]
  M --> M3[Membership C<br/>专业委员会]
  M1 --> R1[中央委员]
  M2 --> R2[工程委员会委员长]
  M3 --> R3[特邀评审]
  R1 -.不自动传导权限.-> R3
  R2 -.不改变专业表决资格.-> R3
```

### 14.5 委员关系网络

```mermaid
flowchart LR
  A[Member A] -->|RoleAssignment推导supervisor| B[Member B]
  A -->|professional_peer| C[Member C]
  B -->|reviewer of| D[Artifact by Member D]
  C -->|mentor| DMember[Member D]
  A -->|delegator| E[Delegation]
  E -->|delegatee| B
  C -->|temporary_collaboration scope=Project X| DMember
  B -.竞争关系不授权.-> C
```

### 14.6 会议与委员

```mermaid
erDiagram
  COMMITTEE ||--o{ MEETING : "召集"
  MEETING ||--o{ MEETING_PARTY : "联席组织"
  COMMITTEE ||--o{ MEETING_PARTY : "参与"
  MEETING ||--o{ MEETING_PARTICIPANT : "参与者"
  PRINCIPAL ||--o{ MEETING_PARTICIPANT : "以某身份参加"
  MEMBERSHIP ||--o{ MEETING_PARTICIPANT : "资格依据"
  MEETING_PARTICIPANT ||--o{ OPINION : "发言/意见"
  MEETING_PARTICIPANT ||--o{ VOTE : "表决"
  ROLE_ASSIGNMENT ||--o{ MEETING_PARTICIPANT : "主持/记录等"
```

### 14.7 会议、议题、提案、决议与任务

```mermaid
erDiagram
  MEETING ||--|| AGENDA : "当前版本"
  AGENDA ||--o{ AGENDA_ITEM : "议程项"
  ISSUE |o--o{ AGENDA_ITEM : "来源"
  PROPOSAL |o--o{ AGENDA_ITEM : "审议对象"
  AGENDA_ITEM ||--o{ DELIBERATION : "审议轮次"
  DELIBERATION ||--o{ OPINION : "正式意见"
  PROPOSAL ||--o{ VOTING_ROUND : "表决轮次"
  VOTING_ROUND ||--o{ VOTE : "选票"
  VOTING_ROUND ||--o| DECISION : "形成"
  DECISION ||--o{ APPROVAL : "所需批准"
  DECISION ||--o{ TASK : "产生"
  TASK ||--o{ COMMITMENT : "责任承诺"
```

### 14.8 事件、任务、项目和委员

```mermaid
erDiagram
  BUSINESS_EVENT ||--o{ EVENT_SUBSCRIPTION : "匹配（逻辑关系）"
  EVENT_SUBSCRIPTION }o--|| MEMBER : "通知/唤醒"
  BUSINESS_EVENT ||--o{ ISSUE : "分诊形成"
  ISSUE |o--o{ MEETING : "需要审议"
  PROJECT ||--o{ TASK : "拆解"
  TASK ||--o{ DELEGATION : "委托"
  MEMBER ||--o{ DELEGATION : "受托"
  DELEGATION ||--o| COMMITMENT : "接受后形成"
  COMMITMENT ||--o{ WORK_REQUEST : "唤醒执行"
  WORK_REQUEST ||--o| RUN : "映射"
  TASK ||--o{ ARTIFACT : "成果"
```

### 14.9 个人记忆、组织记忆与证据

```mermaid
flowchart TD
  R[Run / Observation] --> E[Evidence]
  A[Artifact / Minutes / Decision] --> E
  E --> MM[Member Memory<br/>私人scope]
  E --> CM[Committee Memory<br/>组织scope]
  E --> WM[Project/Task Memory<br/>工作scope]
  P[Charter / Policy / Runbook] --> PM[Procedure Memory<br/>版本化程序]
  MM -->|MemoryGrant指定版本与用途| CM
  CM -->|MemoryGrant指定范围| WM
  MM -.默认不共享.-> CM
  CM -.检索结果不成为新事实.-> X[Context Projection]
```

---

# 第七篇　核心状态机与关键不变量

## 15 . 生命周期设计

以下均为**[设计建议]**；每次迁移必须携带actor、时间、依据、expectedRevision并追加事件，非法迁移fail-closed。

### 15.1 委员生命周期

```text
draft → active ⇄ suspended → retired → archived
active/suspended → retired（离任）
retired → active（仅用户/根授权复任，保留同一memberId）
```

- retired不再接受新委托，但历史、既有证据和可审计身份永久可读。
- archived是只读保管状态，不等于删除文件；任何状态都不允许普通委员自我销毁。

### 15.2 委员会生命周期

```text
proposed → active ⇄ suspended → dissolved → archived
    └────── 成立依据无效可撤回（revoked，留历史）──────┘
```

- 成立需用户命令或有权Decision；没有活跃成员不影响存在。
- dissolved不能接新议案/会议；未完成任务通过Transfer移交，不静默消失。

### 15 .3 Membership与RoleAssignment

```text
Membership:     proposed → active ⇄ suspended → ended → archived
RoleAssignment: nominated → active ⇄ suspended → ended
```

- RoleAssignment依赖有效Membership；Membership ended/suspended时其职务默认失效或暂停。
- 跨委员会任职是不同Membership/RoleAssignment，不改变memberId。
- 有效时间冲突、唯一职务重复、任期重叠必须在写时拒绝。

### 15.4 会议生命周期

```text
draft → called → in_session ⇄ suspended → adjourned → closed
   └→ cancelled（called前或章程允许）
```

- `adjourned`只表示议事结束；分钟整理、决议批准、任务交付仍可继续。
- `closed`表示记录封存；之后只能追加amendment，不能改写原始发言/选票。
- 未达到quorum：记录quorum_failed，转为suspended/called/cancelled，不产生实体决议。

### 15.5 议题生命周期（AgendaItem）

```text
proposed → accepted → presented → deliberating → voting → decided → closed
    │          │           │             │
    └ withdrawn└ deferred──┴─────────────┴→ accepted（重新排程）
```

- 议题被接受不等于提案被通过；defer必须保留原因和重新提交条件。
- 程序性议题可不进入voting，但仍要记录处理结果。

### 15.6 提案生命周期

```text
draft → submitted → under_review → voting → adopted | rejected
                    │                └→ returned_for_revision → submitted
                    └→ withdrawn / superseded
```

- 修订形成新revision，并使旧投票/批准按规则失效；不得沿用旧参数指纹的批准。
- rejected是有效程序结果，但不应生成执行型Task。

### 15.7 决议生命周期

```text
draft → recorded → pending_approval → effective → executing → fulfilled → archived
             │              │             │
             └ rejected/void└ revoked ────┴→ superseded
```

- 不需上级批准的决议可在满足quorum＋threshold后直接进入effective。
- `recorded`不必然等于`effective`；生效条件未满足不得生成可执行承诺。
- revoke/supersede只影响未来效力，已完成事实保留并走补偿流程。

### 15.8 任务生命周期

沿用现有Task状态，避免第二套枚举：

```text
planned → active ⇄ blocked → completed | failed | cancelled → archived
planned/cancelled等按现有合法表迁移；completed必须先满足验收Evidence
```

- 普通问答不自动创建Task；会议、项目或持续目标才显式创建。
- 验收失败不得把「模型自称完成」当completed；可回到active的仅是在尚未正式验收前，终态后另建retry Task。

### 15.9 委托与承诺生命周期

```text
Delegation: offered → accepted | declined | withdrawn | expired
                    accepted → active → completed | cancelled | superseded

Commitment: accepted → active ⇄ suspended → fulfilled → verified
                                      └→ breached（进入补救/复议）
                         fulfilled未通过验收 → active（须未过正式截止/按合同）
```

- Message delivered不能触发accepted；必须由有能力的受托方显式接受。
- 转交不覆盖旧Delegation：旧记录superseded，新Delegation引用前者。
- 外部副作用是否完成仍以现有Action/Observation为准，Commitment fulfilled不是工具成功证明。

---

# 第八篇　组织权限与治理矩阵

## 16 . 权限模型

**[设计建议]** 采用RBAC＋ABAC＋Mandate：

```text
AuthorizationRequest =
  subject: { principalId, membershipId?, roleAssignmentIds[], executionPermissionLevel }
  action:  { verb, organizationArea, executionTool? }
  resource:{ committeeId?, projectId?, meetingId?, decisionId?, memoryScope?, workspaceRef? }
  context: { mandateIds[], decisionId?, validAt, parameterFingerprint, trustClass, recusals[] }
→ decision: allow | deny | require_approval
→ reason:   命中的policyId / 缺失的授权 / 保留事项 / 回避 / 过期 / 冲突
```

求值优先级：

1. 用户保留事项与显式deny；
2. 根宪法和上级Mandate的不可突破上限；
3. 特定Decision/Mandate的明确授权；
4. Charter/Role默认权限；
5. Relationship/协作授予的有限补充权限。

下级授权只能更严格，不能突破上级上限；同一Principal在多个委员会的权限**按作用域分别求值，不做全局并集**。组织治理权与`restricted/executable/user/admin`执行档独立，两者都通过才可执行工具。

### 16.1 治理矩阵

「章程内」始终包含有效Decision/Mandate与用户保留事项限制；「参与」不等于当然有权，需对应MeetingParticipant资格。

| 主体 | 管理权 | 决策权 | 提案权 | 召集权 | 审议权 | 表决权 | 批准权 | 执行权 | 监督权 |
|---|---|---|---|---|---|---|---|---|---|
| 用户Principal | 全部；根事项不可被组织剥夺 | 最终及保留事项 | 全部 | 全部 | 全部 | 依其Participant/总委员长章程 | 根批准、最终批准 | 可直接或委托；高风险仍需本人确认 | 全部 |
| 总委员长RoleAssignment | 中央日常组织管理，章程内 | 中央章程内裁决；无默认无限票决权 | 中央全部 | 中央及被授权联席会 | 依会议身份 | 仅章程明确时；非天然额外票 | 中央章程内批准，不能批根事项 | 可委托协调，不直接获得工具权限 | 中央及下辖 |
| 中央委员会（有效共同意志） | 设立/改组/指导下级，章程内 | 跨委员会与保留给中央事项 | 接受并决定组织议案 | 中央/联席会议 | 组织审议 | 按Meeting/Charter | 下级决议所需中央批准 | 形成Decision后分派，不亲自成为唯一工人 | 全组织审计与问责 |
| 下辖委员会委员长 | 本委员会内部，Mandate内 | 本委员会授权事项 | 本委员会及向上建议 | 本委员会；联席需邀请/授权 | 依会议身份 | 依章程 | 本委员会内部批准，不可自批越权Mandate | 在工具档与资源范围内组织执行 | 本委员会及被授权对象 |
| 普通委员 | 无默认组织管理权 | 仅其被授权事项 | 有Membership/会议资格即可按章提案 | 达章程条件可申请，未必能强制召集 | 作为Participant | 仅合格voter | 无默认批准权 | 接受Commitment后在Mandate/工具档内 | 提交风险、异议、复核申请 |
| 跨委员会成员 | 各Membership分别计算，不互传 | 各组织内分别计算 | 可分别提案，但需标明代表哪一组织 | 任一组织身份满足才可 | 按具体Participant | 按具体组织资格，禁止身份混用 | 各组织分别，不可自我批准利益冲突事项 | 按具体任务/Committee | 依各组织监督规则 |

### 16.2 默认保留给用户的事项

**[设计建议]** 初版至少保留：根宪法与根Policy修改、总委员长任免、人类Principal创建与认证、根凭据/远程入口、永久删除组织历史、跨全部委员会的强制根撤销、对外具有重大法律/财务后果行为、用户明确标记不可委派的决定。普通设立专业委员会是否可由中央自决，由根宪法决定，不能默认。

### 16.3 冲突、撤销与回避

- 权限冲突：显式deny→保留事项→有效上级约束→特定授权→Role默认；同级冲突提交上级或用户，不由模型择一。
- 撤销：Mandate revoked立即停止新动作；在途Action按outcome_unknown/取消安全规则处理，不假定已完成或未执行。
- 自我批准：Proposal sponsor、Deliverable作者、直接受益人是否需回避由Charter/Policy决定；回避记录进入quorum/tally计算。
- 独立审核：审核者不能只用同一Run自评；至少是独立Run，重要事项要求独立Member/委员会或用户。
- 可解释性：每次拒绝返回policyId、缺失作用域与所需升级路径，不只返回「无权限」。

---

# 第九篇　会议制度的架构地位

## 17 . 会议是组织基础，但不是所有工作的容器

**[设计建议]** 本报告对任务第6.4节问题的回答是：

> **会议是委员会形成共同意志、维持组织生活和建立可追溯责任链的基础制度；它不是委员会存在的数据前提，也不是所有日常业务的必经模块。**

理由：

- 组织学上，单个委员的意见只是个人意志；委员会作为组织要通过正式程序把多方信息、异议与授权转化为组织意志。会议提供了资格确认、议程、审议、表决、记录、复议这些可复现机制。
- 工程上，组织需要确定「谁在何时以何身份决定了什么、依据何在、谁负责执行」。会议聚合正是连接Membership、Proposal、Vote、Decision、Commitment、Memory的一致性边界。
- 但Committee可先由用户成立命令/成立决议存在，并非必须先模拟一次会议才有committeeId；异步决策、日常Mandate内工作和紧急授权也不应被强行拉进全体会议。

因此，会议必须与Run、Message、Calendar并列区分开，并成为一等聚合。完整的会议制度、类型、程序、同步/异步和联席机制见专项文档。

## 18 . 会议形成组织闭环

```text
有效召集与参与资格
→ 采纳议程与材料版本
→ 独立准备＋正式审议＋异议留痕
→ 法定人数校验＋确定性表决
→ Decision记录＋必要Approval＋生效条件
→ Task/Delegation/Commitment
→ Run/Artifact/Evidence验收
→ Minutes/Decision/Memory归档
→ 跟踪、复议、监督与责任评价
```

AI委员通过独立WorkRequest/Run读取被授权材料并提交候选Opinion/Vote；会议服务负责程序和权限。主持人AI可以提出程序建议，秘书AI可以起草分钟，但Host Meeting Service才是事实记录者，模型总结不能覆盖原始记录。

---

# 第十篇　数据库与技术架构方案

## 19 . 存储原则：本地文档＋每聚合事件日志

**[设计建议]** 遵守零第三方依赖、无SQLite/向量数据库约束，采用JSON文档、JSONL事件、内容寻址Artifact与可重建索引。不要把所有组织对象塞进一个巨大JSON，也不要把现有Run DomainEvent强改成组织事件。

### 19 .1 Organization Event Envelope

```json
{
  "schemaVersion": 1,
  "eventId": "org-evt-<uuid>",
  "aggregateType": "Meeting",
  "aggregateId": "meet-<uuid>",
  "sequence": 42,
  "type": "meeting/vote_cast",
  "occurredAt": "2026-12-20T10:00:00.000Z",
  "recordedAt": "2026-12-20T10:00:00.012Z",
  "actorPrincipalId": "prin-<uuid>",
  "committeeId": "com-<uuid>",
  "correlationId": "meeting-flow-<uuid>",
  "causationId": "org-evt-<previous-uuid>",
  "idempotencyKey": "vote:<round>:<participant>",
  "payload": {"voteId": "vote-<uuid>", "choice": "yes"},
  "payloadSha256": "<64 hex>"
}
```

与现有Run DomainEvent的差别：组织事件可能没有memberId/sessionId/runId，因此以aggregateType/aggregateId＋actorPrincipalId为主；关联执行时再放refs，不能伪造Session。

### 19.2 建议文档布局（目标，不是已创建）

```text
data/org/
  principals/<principalId>/{events.jsonl,projection.json}
  members/<memberId>/{events.jsonl,projection.json,capability/}
  committees/<committeeId>/{events.jsonl,projection.json,charter/}
  memberships/<membershipId>/{events.jsonl,projection.json}
  meetings/<meetingId>/{events.jsonl,projection.json,messages.jsonl,minutes/}
  proposals/<proposalId>/{events.jsonl,projection.json,revisions/}
  decisions/<decisionId>/{events.jsonl,projection.json,approvals/}
  work/tasks/<taskId>/{events.jsonl,projection.json}
  work/projects/<projectId>/{events.jsonl,projection.json}
  work/delegations/<delegationId>/{events.jsonl,projection.json}
  events/<businessEventId>.json
  messages/<messageId>.json
  artifacts/<sha256-prefix>/<sha256>
  indexes/*.json
  outbox/<partition>.jsonl
```

- `events.jsonl`是组织聚合唯一事实源；`projection.json`和indexes可删除重建。
- 大文本、分钟、报告、证据文件放Artifact，以sha256＋bytes＋mediaType引用；事件只保存小payload或引用。
- `messages.jsonl`保存会议原始发言流，正式Opinion/Minutes另外引用，避免记录与总结混同。
- 现有`data/members/<id>` 不迁移、不改写；P0以Principal/Member映射引用现有身份。

### 19.3 写路径与一致性

单聚合命令：

```text
Command(actor, aggregateId, expectedRevision, idempotencyKey)
→ acquire aggregate file lock
→ 读取并校验Event Log + 最新Projection
→ 重新验证actor/Role/Mandate/Policy与状态机
→ 检查idempotencyKey（同内容返回，同键异内容拒绝）
→ sequence=latest+1，追加JSONL + fsync
→ 更新内存Projection；原子写可丢弃缓存
→ 释放锁
```

跨聚合流程：

- 使用MeetingSaga/DecisionSaga/DelegationSaga，每步独立提交并记录saga状态、因果和补偿动作。
- 在源聚合事件内记录待发effect，投影器生成Outbox；消费者以eventId＋consumerId幂等。文件级双写失败时根据日志重放，不能假装两个文件原子提交。
- Decision先生效，Task创建作为后续幂等effect；Task创建失败可重放，但不把Decision改成未生效。
- 模型、工具、外部服务永远不在组织文件锁内调用。
- 外部副作用沿用`outcome_unknown`阻断和人工核实，不以Saga自动重放冒充安全。

### 19.4 索引与查询

索引全部是派生物：

- `membershipByPrincipalStatus`：跨委员会任职与职务查询。
- `membershipByCommitteeStatus`：会议资格与quorum快照。
- `committeeChildrenByParentValidAt`：当前/历史组织树。
- `meetingByCommitteeStatusScheduledAt`：待召开/恢复会议。
- `proposalByCommitteeStatus`、`voteByRoundParticipant`：议程与防重复投票。
- `decisionByCommitteeStatusEffectiveAt`：有效决议与保留事项。
- `taskByAssigneeStatus`、`commitmentByObligorDue`：委员工作循环。
- `businessEventByTypeObservedAt`、`eventByDedupKey`：事件路由与去重。
- `artifactBySha256`、`evidenceBySubject`：证据链与验收。

### 19.5 隔离与记忆存储

- 默认私有：Member Memory、私人Session和准备材料。
- 组织可见：Committee Memory只对有效Membership/Role指定范围；离任后不再读新内容，历史合法访问按Policy。
- 工作可见：Project/Task依据参与Commitment和资源共享清单。
- 程序记忆：Charter/Policy/Runbook以版本共享，不能被某委员私人修订覆盖。
- 跨委员会共享用MemoryGrant指定memory revision、用途、期限和再共享限制；默认分享受控引用或脱敏副本，不开放整个成员目录。
- 记忆内容分`formal_record / observed_fact / verified_claim / member_opinion / model_inference / external_claim`；检索结果保持该标签和Evidence链，不升级为事实。

## 20 . 模块职责与API边界

### 20.1 目标模块（模块化单体）

| 模块 | 职责 |
|---|---|
| Organization Domain | 纯实体、ID、状态机、不变量、事件schema；无IO/模型 |
| Organization Mutation Store | 聚合锁、事件追加、revision、Projection、损坏诊断；参考withRunMutation |
| Identity/Committee Service | Principal/Member映射、Committee、Membership、RoleAssignment、Relation |
| Policy Service | RBAC/ABAC/Mandate求值、保留事项、回避与审计原因 |
| Meeting Service | 召集、议程、参与资格、Deliberation、Vote、Minutes、MeetingSaga |
| Decision Service | 决议效力、批准、复议、撤销、生效后effect |
| Work Service | Event/Issue/Project/Task/Delegation/Commitment/验收 |
| Member Work Loop | 持久WorkRequest Inbox、唤醒、Outbox；复用HostService/RunAdmission |
| Evidence/Memory Service | Artifact/Evidence/Memory/Grant；Memory MCP适配 |
| Organization Query/API | 命令与查询分离、受信actor、revision/idempotency；不向UI暴露文件直写 |
| Trace/Evaluation Adapter | 组织span、会议流程评估、成本/公平/决议执行率；不篡改事实 |

### 20 .2 API草案

| API族 | 典型命令/查询 | 必要控制 |
|---|---|---|
| `/api/org/principals`、`/members` | 查询身份、暂停/恢复/退休、能力评估 | 用户/授权者；禁止物理删除正式身份 |
| `/api/org/committees` | 成立/休眠/改组/撤销、查询当前与历史树 | foundingDecision、Charter revision、层级非环 |
| `/api/org/memberships`、`/role-assignments` | 任命/暂停/结束/复任 | expectedRevision、任期冲突、唯一职务 |
| `/api/org/mandates`、`/policies` | 授权/撤权/策略模拟求值 | grantor上限、nonDelegable、审计 |
| `/api/org/meetings` | 召集/取消/休会/复会、参与者和议程 | 召集权、Participant资格、材料版本 |
| `/api/org/meetings/:id/opinions` | 提交正式意见 | Member/Participant、meeting状态、idempotency |
| `/api/org/meetings/:id/voting-rounds` | 开启/关闭/投票/计票 | quorum、eligibility snapshot、recusal、确定性tally |
| `/api/org/proposals`、`/decisions` | 提案/修订/决议/批准/复议/撤销 | 参数指纹、authority snapshot、生效条件 |
| `/api/org/events`、`/issues` | 业务事件接入、分诊、升级会议 | 来源信任、dedup、订阅授权 |
| `/api/org/projects`、`/tasks`、`/delegations` | 项目/任务/委托/承诺/验收 | originDecision、能力/资源、Evidence |
| `/api/org/memory` | 记忆检索/候选写入/共享/撤销 | scope、Evidence、MemoryGrant、脱敏 |

## 21 . 会议与现有Runtime的运行时架构

```text
MeetingService（确定性流程，不是LLM）
  → 为Participant创建WorkRequest(prepare_opinion / ask / vote / draft_minutes)
  → Member Work Loop持久化请求并唤醒
  → 现有HostService/SessionActor/Scheduler/RunCoordinator
  → 独立Session＋Run＋Context/工具权限
  → 生成候选Opinion/Vote/Minutes Artifact
  → MeetingService再验Participant/会议状态/内容hash/幂等键
  → 追加Meeting Event
  → 确定性quorum/tally/Policy/Approval
  → Decision/Task/Commitment effect
```

同步会议只是时间窗口与程序协调方式，异步会议则允许参与者在开放窗口内独立提交；两者共用相同事件和资格合同。会议服务崩溃后按Meeting Event Log恢复程序，委员Run按各自Run Event Log恢复，不重复收集已提交意见或选票。

---

# 第十一篇　现有架构与目标架构差距报告

## 22 . 差距、复用、风险与优先级

| 能力 | 现有实现 | 目标缺失/冲突 | 处置 | 难度/优先级 |
|---|---|---|---|---|
| 用户与总委员长 | 本机用户/remote-token；Prompt称用户委员长 | 无Principal/RoleAssignment；共享令牌不能区分多用户 | P0先固定单人类Principal＋总委员长任命；多人类认证后置 | 高/P0 |
| 中央委员会 | 工作区＋UI＋role=central | 无独立Committee/Charter/组织日志 | 新建Committee Registry；现有中央工作区只作为资源引用 | 高/P0 |
| 多级委员会 | 无 | 缺层级、指导、协作、改组与历史 | CommitteeRelation＋有效时间＋非环校验 | 高/P0→P3扩展 |
| 委员身份 | memberId/member.json/persona持久 | 缺组织生命周期、任职史、正式离任 | 保留现有ID，新增Member组织投影；禁止正式身份物理删除 | 中/P0 |
| 成员与职务 | role固定central，权限四档 | 无Membership/RoleAssignment；旧role冲突 | 新实体独立；旧role留作legacy Host分类 | 高/P0 |
| 权限 | 工具/MCP/写入四档较强 | 无组织RBAC/ABAC/Mandate/保留事项 | 新Policy Service，与执行权限AND求值 | 高/P0-P1 |
| 组织资源与辖区 | workspaces是执行资源 | 不能当组织辖区/决策范围 | Committee resourceRefs＋Mandate resourceScopes，旧字段不改义 | 中/P0 |
| 会议 | 无 | 全部缺失 | 新Meeting bounded context；复用持久化与Run | 高/P1 |
| 提案/表决/决议 | Goal/Plan有revision/用户批准 | 无多人/多组织议事与决议效力 | 新Proposal/Vote/Decision；不拿Goal代替 | 高/P1 |
| 委员关系 | 只有ChildRun父子执行 | 无持久关系网络 | Relationship＋Role推导上下级 | 中/P1 |
| 委员通信 | UI SSE/进程mailbox/记忆inbox | 无跨委员持久Inbox/Outbox | Message＋WorkRequest，最少一次＋幂等；不修改SSE语义 | 高/P2 |
| 任务委托 | ChildRun同memberId | 无跨委员接受/拒绝/转交/承诺 | Delegation/Commitment；Run只作执行映射 | 高/P2 |
| 项目与Task | Task仅合同；Goal单委员 | 无项目容器、决议来源、组织验收 | Project/Work Service，扩展现有Task | 中高/P2 |
| 业务事件 | Run DomainEvent、Observation external_event、空Hooks | 无订阅、分诊、升级会议 | BusinessEvent/Router；与DomainEvent分账 | 高/P2 |
| 组织记忆 | 个人core/inbox＋Memory MCP | 无委员会/项目/会议/程序记忆及Grant | Evidence/Memory Service＋scope扩展 | 高/P2 |
| 自主运行 | Host常驻但不自主唤醒 | 无持久WorkRequest Loop/预算 | Member Work Loop；空转不调模型；复用Scheduler | 高/P2 |
| 组织可追溯 | Run/Trace/Evaluation强 | 无组织事件与决议链 | Org Event Store＋组织Trace adapter | 中高/P0-P2 |
| UI | 委员控制台完整 | 无组织/会议/决议视图 | 新增组织页面，不挤入单委员聊天页 | 中/P1起 |
| 外部互联 | MCP工具体系 | 无独立Agent间协议 | P3 A2A Adapter，不进核心 | 高/P3 |

---

# 第十二篇　分阶段实施路线

## 23 . P0：组织身份与中央定位（先建立可信根）

### 范围

- Principal、Member组织侧映射、Committee、Membership、Role/RoleAssignment、CommitteeRelation。
- Charter/CharterRevision、Mandate、基础Policy求值、组织事件与Projection；基础Policy必须先于会议落地，否则召集、任命与授权没有可执行边界。
- 唯一中央委员会及用户→总委员长任命；现有委员是否全部为创始成员由用户确认，不能擅自批量写入。
- 旧`role=central`保留兼容，新组织Role独立；正式Member禁止物理删除。

### 验收

- 同一memberId在中央与下级委员会有不同Membership/Role，权限不串。
- 中央委员兼任下级委员长后，能以两个身份分别行动并完整审计。
- 无委员/无Run/无会议时Committee仍可重建；Host重启与改组不丢历史。
- 非授权者不能设立下级、任命职务或扩大Mandate；下级无法突破上级上限。
- 多持久化实例并发写同一Membership/Committee时sequence连续、eventId幂等、revision冲突可诊断。

## 24 . P1：会议、关系、提案与决议

### 范围

- Meeting/Participant/Agenda/Issue/Proposal/Deliberation/Opinion/Vote/Decision/Approval。
- 会议类型、quorum/threshold规则、回避、异议、Minutes、复议。
- Relationship、组织Policy完整化、组织查询UI。
- MeetingSaga与独立委员WorkRequest/Run接入。

### 验收

- 普通会议、异步会议、临时会议、跨委员会联席会各至少一条端到端场景。
- 缺席/不足quorum/回避/平票/改票/重复投票/过期投票均按Charter处理，模型不能改计票。
- 决议未生效不生成可执行Commitment；批准后参数/正文变化使旧批准失效。
- 崩溃发生在发言、投票、Decision、Task effect各窗口均可恢复，无重复票、重复任务。
- 原始记录、少数意见、正式Minutes、Decision可分别读取并互相追溯。

## 25 . P2：事件、任务、委托、组织记忆与主动运行

### 范围

- BusinessEvent/Subscription/Issue、Project/Task/Delegation/Commitment/WorkRequest。
- Member持久Inbox/Outbox与Work Loop；Message与Task分离。
- Evidence/Memory/Grant、组织历史、能力评估、组织Trace/Evaluation。
- 自主提案、风险上报、会议提醒、承诺跟踪与预算观测。

### 验收

- 跨委员A委托B，B可接受/拒绝/转交；消息送达不会伪造承诺。
- 业务事件按订阅只通知正确委员；可升级为Issue/Meeting/中央保留事项。
- 决议→任务→承诺→Run→Artifact→验收→组织记忆完整链路可追溯。
- 离任委员不能读取新组织记忆；指定历史共享仍按Grant有效。
- 空事件不调用模型；重复事件不重复执行；自主行为可暂停、可审计、可计量成本。

## 26 . P3：多委员会扩展、自主治理成长与外部互联

### 范围

- 更多委员会类型、复杂改组/合并/职能转移、组织成长与高级评估。
- A2A Interop Adapter、外部Principal/AgentCard、跨系统任务和Artifact。
- 更高等级自治仅在有足够评估证据与用户批准的Mandate后开放。

### 验收

- 组织合并/撤销后历史可按时间还原，资产移交无双重权威。
- 外部Agent不能借A2A Message获得内部组织职务或绕过Policy。
- 外部Task与内部Task有明确映射、身份与失败语义，不宣称跨系统exactly-once。

---

# 第十三篇　关键设计决策与待解决问题

## 27 . 主要架构决策

| 决策点 | 候选与代价 | 推荐及理由 |
|---|---|---|
| 组织是否复用现有role=central | 扩展旧字段最省，但会把Host分类、Membership、职务混为一谈 | **新Role/RoleAssignment**；旧role只作legacy Host字段 |
| Member与Principal是否合并 | 合并简单，但无法清楚表达用户、外部Agent、系统服务和AI Member | **Principal作安全主体，Member作AI智能主体**；一对一映射避免重复身份 |
| 组织是否一棵严格树 | 单树简单，多父灵活但权责不清 | **隶属单父＋指导/协作多对多**；兼顾责任链和跨组织协作 |
| 会议是否等于Session | 实现快，但个人私密准备、法定资格、表决与恢复都会被聊天吞掉 | **独立Meeting聚合＋多个私人Run/Session** |
| 决议是否由模型总结产生 | 成本低但不可验证、不可复现 | **确定性quorum/tally/Policy；模型只提供意见与分钟草稿** |
| 是否所有事都开会 | 一致但昂贵、缓慢、形式化过度 | **共同意志走会议或有效异步Decision；Mandate内日常工作直接执行** |
| 权限只用RBAC还是ABAC | RBAC简单但不能限定项目/会议/参数；全ABAC难审计 | **RBAC为骨架，ABAC/Mandate限域，保留事项与deny优先** |
| 是否引入Agent框架/数据库 | 生态成熟但会形成第二运行时并违反当前约束 | **不引入**；复用Run，JSON/JSONL每聚合事件溯源 |
| 单文件总账还是每聚合日志 | 总账查询方便但写入争用与损坏面大 | **每聚合日志＋派生索引＋Saga/Outbox** |
| 组织记忆是否共享库 | 简单但隐私、来源与验证状态丢失 | **分作用域Memory＋Evidence＋Grant**，检索索引非权威 |
| 委员能力是否由模型自评 | 自动化高但易夸大 | **声明、证据、独立评估分离**，不自动升职扩权 |
| 组织撤销是否物理删除 | 实现简单但破坏历史与责任链 | ** dissolved/retired/archived＋succession，永不改写历史** |

## 28 . 必须保留的未决问题

1. **人类身份范围**：系统是否永远只有当前这一位用户？若未来有多位人类，现有local-panel/共享remote-token不足，需要真正认证与Principal绑定。[待决]
2. **创始成员映射**：现有委员是否全部成为中央委员会创始成员，还是按名单逐一任命？本报告不擅自给出迁移名单。[待决]
3. **根宪法保留事项**：哪些事项用户亲自决定、哪些可由中央委员会决定、哪些可由总委员长单独决定，需要用户列出第一版清单。[待决]
4. **默认quorum/threshold**：全体、常设、专业、临时、专项、联席各用什么法定人数和表决门槛；平票是否允许主席裁决、总委员长是否有当然投票权。[待决]
5. **异步会议规则**：开放窗口、提前截止、截止前改票、缺席默认行为、代理投票是否允许。推荐初版不允许代理票、缺席不视为同意。[待决]
6. **联席决议效力**：是中央一次批准即约束全部参与委员会，还是各委员会分别ratify后分别生效。推荐按事项在召集材料中预先声明，不能会后临时选择。[待决]
7. **职务命名与数量**：总委员长、委员长、常务委员、秘书、记录员等第一版最小Role集合及是否允许一人同时主持与记录。[待决]
8. **组织记忆访问与离任权利**：离任后可读哪些历史、能否保留个人工作副本、共享Memory撤销是否影响已交付Artifact。[待决]
9. **委员会资源边界**：Committee是否直接拥有Workspace/预算/账号，还是只通过Project/Mandate引用资源。推荐初版仅引用，避免委员会成为另一个凭据持有方。[待决]
10. **自主预算**：各Mandate的token/费用/并发/对外发送预算与超限后处理，不应套用一套全局值。[待决]
11. **独立审核强度**：哪些决议/交付必须不同Member、不同模型、不同委员会或用户审核，不能只靠独立Run。[待决]
12. **历史兼容方式**：当前`AgentProfile.role='central'` 何时只保留为legacy字段，以及UI「一律中央委员」何时改为组织成员称谓，需要单独迁移ADR。[待决]

---

# 第十四篇　验收标准对照与最终结论

## 29 . 对用户12项验收标准的对应

1. **中央工作区演化**：第2节以记忆与当前代码说明从目录到中央委员Host，再到目标中央组织的过程。
2. **用户/总委员长/中央委员会区别**：第2.2、14.1与第16节明确主体、职务、组织、协调Agent四层。
3. **多级、多职务、跨委员会模型**：第7–10、12、14节以CommitteeRelation、Membership、RoleAssignment实现。
4. **独立委员成立条件**：第9.1节列出身份、档案、记忆、责任、授权、生命周期六条件。
5. **委员/模型/Run/Session边界**：第9.2与12.4节明确各自生命周期，复用现有Run。
6. **会议作为组织基础**：第17节给出限定性结论，会议专项文档给出完整制度。
7. **会议—议题—提案—决议—任务**：第14.7、15、18节形成闭环。
8. **关系、委托与责任**：第10、12.3、15.9节以Relationship、Delegation、Commitment表达。
9. **中央授权与协调**：第8、16节以Charter/Mandate/保留事项/冲突规则明确。
10. **结合代码的演进方案**：第3–5、19–22、23–26节逐项给出复用与改造位置。
11. **避免重复开发**：第5、11、22节明确现有ModelClient/Run/Approval/Scheduler/Evaluation等复用边界。
12. **可实施设计文档**：领域字段、状态机、矩阵、文档布局、事件信封、API、 Saga、验收与P0–P3均已给出。

## 30 . 最终建议

**第一版不要从「几十委员同时聊天」开始，而要从一个可信的组织根开始：**

1. 先证明「同一委员在两个委员会有两个独立Membership/RoleAssignment，且权限不串」。
2. 再证明「一次会议可以从召集、独立准备、审议、投票走到Decision，并在崩溃后不重复计票」。
3. 最后证明「Decision能形成Task/Commitment，经现有Run交付Artifact，验收后回到组织记忆」。

只要这三条链路成立，增加委员和委员会主要是配置、资源调度与评估扩展；如果这三条不成立，委员越多只会放大身份混乱、权限越界、重复执行和不可追溯的组织幻觉。

---

# 附录A　主要代码与历史证据索引

- `kernel/domain/entities.mjs:29,195,297-325,601-634`：固定central、Task合同、十类实体注册。
- `kernel/domain/states.mjs`：现有Run/Step/Action/Task状态机，可复用Task迁移。
- `server/store.mjs:21-24,52,122-179,195-203,226-260,310,398`：数据目录、memberId、委员档案、默认Persona、归一化与保存。
- `server/index.mjs:238-241`：首次委员A/B播种；`public/index.html`：控制台实际内容。
- `server/api.mjs:168-188,954-1030,1045-1104,1490-1660,2004-2026`：受信actor、Goal、权限/删除、Run Approval/Resume、记忆inbox。
- `kernel/permissions.mjs`：四档执行权限与Workspace非身份约束。
- `kernel/runtime/host-service.mjs`、`session-actor.mjs:1-24`、`run-admission.mjs`：真实请求准入与Session FIFO。
- `kernel/runtime/run-persistence.mjs:1-15,74-126`、`event-store.mjs:1-31,155-190`：组织存储可借鉴的Mutation、Event Log与fsync。
- `kernel/runtime/child-run-manager.mjs:91-177`：ChildRun独立执行但同memberId；`run-coordinator.mjs:342-346`：child_run工具已存在。
- `kernel/session.mjs`、`conversation.mjs`：Canonical History与Conversation Line。
- `kernel/memory/prefetch.mjs`、`prompt/composer.mjs`、`server/store.mjs:88-111`：Memory MCP与记忆inbox。
- `server/events.mjs`：UI SSE，不是组织业务事件总线。
- `docs/GOALS.md`：Goal/Strategy/Plan revision与用户批准边界（其中旧中央/特派措辞需按当前权限文档理解）。
- 长期记忆`20261025-006`、`20261202-027`：中央工作区起源与用户委员长历史口径。
- 本机笔记`20261220-委员通信与事件循环设计.md`（不在本仓库）：Member Work Loop设计输入；本报告按当前代码确认ChildRun已工具化且仍同memberId。

# 附录B　外部一手来源（均于2026-12-20核对）

1. OpenAI Agents SDK — Agents：<https://openai.github.io/openai-agents-python/agents/>（滚动文档）。
2. OpenAI Agents SDK — Handoffs：<https://openai.github.io/openai-agents-python/handoffs/>（滚动文档；输入过滤、目标检查与历史边界）。
3. OpenAI Agents SDK — Sessions：<https://openai.github.io/openai-agents-python/sessions/>（滚动文档；恢复、并发与副作用核实）。
4. OpenAI Agents SDK — Guardrails：<https://openai.github.io/openai-agents-python/guardrails/>（滚动文档；阻断式检查与并行检查副作用差别）。
5. OpenAI Agents SDK — Tracing：<https://openai.github.io/openai-agents-python/tracing/>（滚动文档；span、导出失败与脱敏）。
6. Anthropic, *Building effective agents*：<https://www.anthropic.com/engineering/building-effective-agents>（2024-12首发，页面提示工具生态已更新；2026-12-20访问）。
7. Anthropic, *How we built our multi-agent research system*：<https://www.anthropic.com/engineering/multi-agent-research-system>（2025-06-13发布，页面元数据2026-10-09修改）。
8. A2A Protocol Specification：<https://a2a-protocol.org/latest/specification/>（滚动规范；AgentCard、Task、Message、Artifact、异步操作与授权作用域）。
9. Microsoft AutoGen AgentChat概览：<https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/index.html>（滚动文档）。
10. Microsoft AutoGen Teams：<https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/teams.html>（滚动文档；团队预设、终止与共享上下文）。
11. Microsoft AutoGen SelectorGroupChat：<https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html>（滚动文档）。
12. Microsoft AutoGen Memory：<https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/memory.html>（滚动文档）。
13. LangGraph Overview：<https://docs.langchain.com/oss/python/langgraph/overview>（滚动文档；长期有状态Agent、持久执行与HITL）。
14. LangGraph Persistence：<https://docs.langchain.com/oss/python/langgraph/persistence>（滚动文档；Checkpointer与Store）。
15. LangGraph Memory：<https://docs.langchain.com/oss/python/langgraph/memory>（滚动文档；短期/长期、semantic/episodic/procedural）。
16. Erlang/OTP Design Principles：<https://www.erlang.org/doc/system/design_principles.html>（滚动文档；supervision tree/behaviours）。
17. Erlang/OTP supervisor：<https://www.erlang.org/doc/apps/stdlib/supervisor.html>（滚动文档；重启策略与强度）。
18. Microsoft Azure, Event-driven architecture style：<https://learn.microsoft.com/en-us/azure/architecture/guide/architecture-styles/event-driven>（滚动文档）。
19. Microsoft Azure, Event Sourcing pattern：<https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing>（滚动文档；事件事实源、Projection、乐观并发与复杂度）。
20. Microsoft Azure, Domain analysis for microservices：<https://learn.microsoft.com/en-us/azure/architecture/microservices/model/domain-analysis>（滚动文档；DDD/Bounded Context）。
21. NIST, Role Based Access Control：<https://csrc.nist.gov/projects/role-based-access-control>（归档项目页；含INCITS 359-2012背景，访问时应注意归档提示）。
22. NIST SP 800-162, *Guide to Attribute Based Access Control (ABAC) Definition and Considerations*：<https://csrc.nist.gov/pubs/sp/800/162/upd2/final>（2014-01，含2019-08-02更新）。
23. AWS Prescriptive Guidance, Transactional outbox pattern：<https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html>（滚动文档；双写、幂等、Saga）。
24. Robert’s Rules of Order官方网站：<https://www.robertsrules.com/>（2026-12-20访问；议事程序参考入口）。
25. ISO 37000:2021, *Governance of organizations — Guidance*：<https://www.iso.org/standard/65036.html>（标准目录；本次正文受访问限制，未引用具体条款）。
