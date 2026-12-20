# my-agent第二轮架构研究：组织宪制、权责体系与会议运行机制深化

> 日期：2026-12-20  
> 第一轮文档：[总体架构研究](./20261220-myagent-central-committee-organization-architecture-research.md)、[会议制度设计](./20261220-myagent-meeting-system-design.md)  
> 当前代码基线：本地与`origin/main`均为`d572afebe48ccc3187f85fcfb11c58d52916066d`  
> 第一轮代码基线：`813304359048b18404809ef6d60ebdb71a194adb`  
> 代码变化核对：自第一轮基线以来，`kernel/`、`server/`、`public/`、`package.json`无变化；新增内容仅为研究文档  
> 性质：独立审查、补充论证与工程规格；未修改源代码、数据库、配置、运行数据或工作流  
> 标记：**[现状]**有代码支持；**[保留]**第一轮结论继续成立；**[修正]**本轮修改第一轮设计；**[新增]**本轮补充；**[建议]**尚未批准的制度默认值；**[待决]**仍需相应有权主体决定。

---

## 0. 本轮收敛结论

第一轮的三层架构、Principal/Member/Membership/RoleAssignment分离、单父隶属＋多关系协作、会议独立于Session、确定性计票、复用Durable Run等核心方向正确，应当保留。但从「草案」走向「实施规格」必须完成以下十二项实质修正：

1. **新增Root Charter与SovereignDirective**：根宪章、用户直接命令、中央委员会决议必须分账，不能只用Committee/Charter/Decision推导全部权力。
2. **根权限独立于总委员长职务**：用户不参加会议、被暂停某项组织职务或未担任AI Member，都不影响其根权限；总委员长参加会议默认只使用组织职务权限。
3. **中央委员会不能自行扩权**：其组织存续、协调、记录职责与具体决策权限分开；根本权力只能来自有效Root Charter和用户合法修订。
4. **Principal保持统一责任主体，Member只描述计算型智能主体**：不增加HumanMember；外部Agent通过Principal＋可选Member扩展接入，系统服务只能是service Principal，不能默认成为委员。
5. **Member暂停采用派生失效而非批量改写**：Member、Membership、RoleAssignment、Committee分别有自己的作用域；暂停一个组织身份不波及其他组织，Member全局暂停才使全部组织任职派生失效。
6. **CommitteeRelation改为有明确语义的类型与方向**：除subordination/guidance/collaboration外，补supervision/resource_support/succession；联合项目由ProjectParty和ResourceAllocation表达，不再塞进协作关系。
7. **会议分类改为四个正交维度**：form/purpose/scope/mode；临时、紧急、全体、联席、研讨、决策、同步、异步不再挤在一个`kind`枚举。
8. **Delegation与Commitment去重**：Delegation只负责offer/accept/decline/expire等委托协商；accepted后由Commitment负责active/fulfilled/verified/breached，删除Delegation自身的执行状态重复。
9. **新增AcceptanceRecord与ResourceAllocation**：Evidence证明事实，AcceptanceRecord表达有权者验收；Mandate授权使用资源，ResourceAllocation处理具体资源占用和冲突，二者不能合并。
10. **Organization Event Store独立新建**：复用现有锁、append/fsync、原子写和Mutation模式，不直接复用强制绑定member/session/run的Run Event Store；组织命令集中经受信Organization Service。
11. **会议生命周期采用lifecycle＋phase**：粗粒度组织存续状态与准备、确认、审议、投票、记录等程序阶段分离，防止单一状态字段爆炸和回退歧义。
12. **P1-A形成具体可运行规则**：单委员会、异步、公开记名投票，给出召集、参会、quorum、绝对多数、时间窗口、决议生效、Minutes和任务接受的推荐默认值；这些仍是研究建议，不冒充用户已批准。

最终工程路线不变：**P0先建立可信根和组织权限，P1-A再实现最小会议。没有Root Charter、SovereignDirective、Organization Policy和可靠组织存储之前，不应先写会议UI或让模型模拟开会。**

---

# 第一篇　第一轮架构独立复核

## 1. 复核方法与当前代码确认

本轮完整重读两份第一轮文档，并复核`kernel/lockfile.mjs`、`kernel/runtime/fs-atomic.mjs`、`run-mutation.mjs`、`event-store.mjs`、`action-policy.mjs`、`approval-manager.mjs`、`kernel/mcp/policy.mjs`、`kernel/permissions.mjs`及现有Host/ChildRun实现。

**[现状] 当前实现中的关键工程事实：**

- `withRunMutation`在文件锁内完成「读日志→重建Run Projection→校验转换→分配sequence→append＋fsync」；这一模式可复用，但其事件、路径和Reducer均属于Run。
- `withFileLock`使用`wx`排他创建、owner token、PID存活判断、原子rename回收与释放；它只保护合作的本地进程，不是分布式锁，也不是防止恶意写者的安全边界。
- `atomicWriteFileSync`采用tmp→完整写入→fsync→rename，并明确Windows目录fsync可能不可用；失败不动原文件，适合组织Projection/Artifact。
- `evaluateActionPolicy`与`approvalMatchesAction`已实现allow/deny/require_approval、工具/参数指纹和恢复前重验；这套执行审批不能被会议投票替代。
- `trustedActor`只区分`user:local-panel`、`user:remote-token`等连接主体，不能证明某个组织Role，也不能支持多个不同人类Principal。

## 2. 第一轮设计逐项审查

| 议题 | 第一轮结论 | 发现的问题与替代方案 | 本轮推荐、理由及影响 |
|---|---|---|---|
| 三层总体架构 | 组织控制面／议事工作面／执行证据记忆面 | 可改成微服务或单一大内核，但都会增加不必要成本 | **[保留]**模块化单体内的Bounded Context；不拆仓库、不引入第二执行框架 |
| Principal与Member | Principal统一主体，Member为AI智能主体，二者一对一 | 人类专家、外部Agent、系统服务是否都要Member不清楚；合并又会混淆安全和智能档案 | **[保留＋明确]**Principal是认证/责任主体；Member只用于内部/外部计算型智能主体；人类不建HumanMember，服务不建Member |
| 用户是否需AI Member | 未明确 | 若要求用户有Member，会把人与AI执行实例混淆 | **[新增]**用户只有human Principal，不需要Member；通过人类Membership/RoleAssignment参与组织 |
| Membership | Principal与Committee的持续关系 | 与RoleAssignment职责边界基本正确，但受邀非成员参会是否需Membership未说明 | **[保留＋补充]**正式组织权力来自Membership；临时受邀者只有MeetingParticipant，不获得组织权力 |
| RoleAssignment | 必须依赖有效Membership，可有多个 | 主持人/秘书是否都要组织Role不清楚 | **[保留＋补充]**长期职务用RoleAssignment；会议局部主持/秘书可用ParticipantRole，不必增设长期职务 |
| Member与Principal一对一 | 一对一映射 | 外部身份、多协议别名可能造成误解；一个Principal对应多个Member会无法归责 | **[保留]**一个Member在同一组织根内只对应一个Principal；未来用身份别名映射，不复制Principal |
| Member状态继承 | retired可复任，Membership/Role各自暂停 | 没有形式化Member暂停是否批量暂停所有任职 | **[修正]**有效状态按依赖派生，不批量改写；Member suspended使所有任职失效，Membership suspended只影响本委员会 |
| Root Charter | 仅提根宪法/根Policy | 没有独立实体、修订程序与权力来源，容易让中央委员会自我授权 | **[新增]**单例Root Charter独立聚合；只有用户通过SovereignDirective可修订 |
| 用户直接命令 | 与Decision未明确区分 | 用户在会议上发言、以总委员长身份命令、以根主体命令可能混同 | **[新增]**SovereignDirective独立聚合；必须显式`authorityMode=sovereign`，普通组织行为仍走Opinion/Vote/Decision |
| 中央委员会权力来源 | 用户授权＋组织固有职责 | 「固有」若过宽会被解释为自我授权 | **[修正]**只保留存续、协调、记录等最小组织职责；具体设立、任免、批准权均来自Root Charter或后续合法授权 |
| Committee与Workspace | 已区分 | Committee resourceRefs仍可能被误当权限或资源占用 | **[保留＋补充]**Workspace是执行资源；Mandate授予使用权，ResourceAllocation表达实际分配，三者分开 |
| CommitteeRelation | subordination/guidance/collaboration | from/to语义不够明确，缺监督、资源支持、继承；联合项目被过度归入协作 | **[修正]**固定source/target语义并补类型；ProjectParty/ResourceAllocation承担联合项目事实 |
| 单父隶属 | 每委员会一个primary parent | 特殊矩阵管理是否需多父？多父会造成最终权责不明 | **[保留]**组织隶属单父；指导、监督、资源支持可多源，但不等于多个最终上级 |
| Charter与Policy | Charter为章程，Policy为执行规则 | 同一规则若两处手改会形成双事实 | **[明确]**Charter/Root Charter拥有制度语义；PolicyRevision是由其编译/派生的可执行规则，带sourceRevision，不独立手工篡改 |
| Role与Mandate | Role给默认权，Mandate给具体授权 | Role可能被误作可转授权限包 | **[明确]**Role只给职务默认能力；Mandate必须有grantor、scope、期限、nonDelegable和授权子集证明 |
| Meeting与Session | 独立Meeting＋多个Run/Session | 结论正确 | **[保留]**会议是组织聚合，Session是委员个人上下文 |
| Meeting与BusinessEvent | 未充分展开 | 会议通知、议程变化既可产生DomainEvent也可产生BusinessEvent，易混 | **[明确]**Meeting自身状态变更是OrgDomainEvent；外部需要组织响应的原始事实是BusinessEvent，后者可触发Issue但不能直接改变Meeting |
| Meeting与一般协作 | 提出不应所有事都开会 | 共同阅读、咨询、联合研究是否算Meeting仍不清楚 | **[新增]**以治理意图、正式召集、资格快照、规则快照和正式记录为判据；普通协作不另建重型实体 |
| 会议分类 | 多种类型在一个表中 | 全体/常务是组成形式，研讨/汇报是目的，联席是参与范围，同步/异步是形式，临时/紧急是时效 | **[修正]**改form/purpose/scope/mode四个维度，紧急程度和一次性作为独立属性 |
| 会议状态 | draft/called/in_session/suspended/adjourned/closed | 参会确认、材料准备、审议、投票都塞在in_session，恢复点不够精确 | **[修正]**保留lifecycle，新增phase；状态不回退，程序异常用补偿事件 |
| Opinion与Message | Opinion为正式意见 | 是否所有Message都要形成Opinion不清楚 | **[保留＋明确]**Message是传输；只有经资格/程序校验并进入Deliberation的提交才是Opinion |
| Proposal与Issue | 已分列 | 问题与方案仍可能在UI混用 | **[保留]**Issue是需要处理的问题；Proposal是候选解决方案，可一对多 |
| Vote与Approval | 已区分 | 决议通过后是否还需执行审批不清 | **[保留＋明确]**Vote形成集体选择；Approval为单主体授权；组织Decision生效后，具体Action仍可要求现有工具Approval |
| Decision与Minutes | 已区分 | Decision生效是否等Minutes签发未明确 | **[补充]**默认Minutes不是决议生效前置条件；原始程序事件和Decision才决定效力 |
| Decision与Task | Decision通过effect产生Task | 决议生效、任务创建、委员接受三个时点可能混同 | **[明确]**Decision effective→Task planned→Delegation offered→Commitment active；任何一步都不伪造下一步 |
| Delegation与Commitment | Delegation accepted后还active/completed | 两者执行状态重复，可能出现Delegation completed但Commitment breached | **[修正]**Delegation accepted即委托协商完成；后续执行只由Commitment负责 |
| Evidence与验收 | Task完成需要Evidence | 有证据不等于有权者验收，缺正式验收对象 | **[新增]**AcceptanceRecord记录验收人、标准、证据和结论；Task完成需所需AcceptanceRecord accepted |
| 资源冲突 | 提到Mandate/resourceScopes | 两个项目同时占用同一预算/Workspace时无确定机制 | **[新增]**P2引入ResourceAllocation；组织授权和实际资源占用分离 |
| BusinessEvent与DomainEvent | 已区分 | 需要明确两种事件 ID、存储和消费语义 | **[保留＋明确]**BusinessEvent是输入事实，OrgDomainEvent是组织状态迁移；由Intake/Router转换，不能直接写入Meeting账本 |
| Memory与Evidence | Memory为派生信息，Evidence为证据 | 个人经验进入组织知识的程序未闭合 | **[补充]**个人经验先为candidate Memory＋Evidence，经授权评审和MemoryGrant进入组织；信任分不能替代评审 |
| 组织事实与模型推断 | 已区分 | AI分钟、能力评价、摘要可能越界成为事实 | **[保留＋强化]**模型输出先为candidate，正式事实必须由确定性系统或有资格主体提交并持久化 |
| Org Event Store | 每聚合JSONL＋Projection | 未明确Run Store不能直接复用、Outbox是否第二事实源 | **[修正]**新建Org Store；Outbox只是由已提交事件派生的投递游标，不是另一权威账本 |
| 组织写入拓扑 | 多实例经文件锁写组织聚合 | 委员Host直接写组织账本会扩大攻击面并增加锁竞争 | **[修正]**Organization Service为唯一业务写入口，委员Host只提交候选命令；文件锁负责崩溃/多实例互斥 |
| 第一阶段范围 | P0/P1方向正确但参数多未决 | 无法直接排期实施 | **[补充]**本报告第23–24节给出P0与P1-A的具体模块、数据、API、事件、迁移与验收 |

## 3. 应删除或推迟的过度设计

1. **P0不做通用Policy表达式语言**：只实现结构化动作、资源、条件与固定优先级，避免再发明XACML。
2. **P0不做HumanMember/ExternalMember继承树**：只有Principal与可选Member，身份扩展字段按kind区分。
3. **P1-A不做Discussion/Collaboration/Consultation/WorkSession/ProjectSession五套新聚合**：普通协作分别用Message、WorkRequest、Project、Session和Run表达。
4. **P1-A不做同步轮流发言、秘密投票、代理票、复杂联席、通用程序规则编辑器**：先证明异步单委员会决议闭环。
5. **P1-A不把所有会议预设做成硬编码枚举**：只落地一个普通异步决策会议配置，其余为Charter扩展。
6. **不把信誉分、模型自评或向量检索纳入授权**：这些只作候选任务匹配和检索信息，避免不可解释的动态扩权。
7. **不提前设计完整资源调度器**：P0/P1只记录资源引用和冲突Issue，P2再实现ResourceAllocation。

---

# 第二篇　根组织宪制

## 4. 用户、总委员长、中央委员会与执行代理

### 4.1 六层身份必须分别成立

| 层 | 最终定义 | 权力/事实来源 | 是否依赖会议或AI Member |
|---|---|---|---|
| A.现实人类 | 真实的人，不是系统实体 | 系统外事实 | 不依赖 |
| B.用户Principal | 该人在本组织根内唯一的安全与责任主体 | Root Bootstrap时的用户确认及本地受信认证 | 不依赖会议，不需要AI Member |
| C.总委员长RoleAssignment | 用户Principal在中央委员会中的职务任期 | 有效中央Membership＋RoleAssignment＋Root Charter | 是组织职务，不等于根权限 |
| D.根权限 | 用户作为最高治理主体的不可被下级剥夺的权限集合 | 用户自身及Root Charter确认 | 不依赖任何会议、职务或在线状态 |
| E.中央委员会 | 根治理与协调组织 | 用户成立行为＋Root Charter＋Committee Event Log | 独立组织，不是用户本人 |
| F.中央协调Agent | 可受托执行协调事务的计算型Member | 独立Principal/Member＋Membership＋具体Mandate | 不是用户投射，不继承根权限 |

**结论：**一个真实用户在单一组织根中应只有一个root Principal；可通过不同Membership参加多个委员会，但所有组织行为都引用同一个Principal。根权限与该Principal的组织任职分离，中央协调Agent必须另有Principal/Member，不能复用用户身份。

### 4.2 用户参加会议的两种权限通道

每次用户动作必须显式选择一种通道：

- `authorityMode=organizational`：以某Membership/RoleAssignment参与。发言形成Opinion，投票形成Vote，批准形成Approval，均受会议规则和职务范围限制。
- `authorityMode=sovereign`：以根主体发出SovereignDirective。要求独立确认、明确目标、影响范围、expectedRootRevision和必要再认证；不经过模型或普通会议API。

默认通道必须是`organizational`，防止一句普通聊天被误当根命令。用户以总委员长身份主持会议时，其发言、投票和程序决定按总委员长职务记录；若另行撤销中央决议，则必须创建独立SovereignDirective并与会议记录互相引用。

### 4.3 用户不参加、跨组织任职与代理

- 用户不参加会议时，根权限仍然存在，但不被默认为出席、同意或投票。
- 用户在多个委员会有Membership时，根权限不自动转成各委员会的日常工作方式；每项组织动作仍标明所用身份。
- 总委员长可将可委派的协调事务交给中央协调Agent，但只能转交自己实际拥有且允许再委派的能力。
- 中央协调Agent接受的是具体Mandate，例如材料汇总、会议通知、议程初审、决议催办；它不能获得「代理总委员长」这一无限身份。
- 用户保留事项不可通过RoleAssignment、Mandate或一致投票转交。

## 5. Root Charter／Organizational Constitution

### 5.1 为什么必须独立于普通Charter

普通Charter描述某个委员会的内部规则；Root Charter定义整个组织根的权力来源、中央委员会合法性和不可突破的上位约束。如果只用中央委员会自己的Charter，就会形成「中央委员会通过修改自己的章程获得根本权力」的循环授权。

**[新增] Root Charter是组织根的单例聚合，聚合ID固定为`root-constitution`，每次修订形成新revision，历史永不覆盖。**

### 5.2 核心结构

```json
{
  "constitutionId": "root-constitution",
  "revision": 1,
  "status": "effective",
  "rootPrincipalId": "prin-user-<uuid>",
  "centralCommitteeId": "com-central-<uuid>",
  "generalChairRoleId": "role-general-chair",
  "centralDuties": ["coordinate", "supervise", "maintain_organization_history"],
  "centralDelegatedPowers": [],
  "generalChairPowers": [],
  "committeePrinciples": {},
  "memberRights": {},
  "appointmentRules": {},
  "delegationRules": {},
  "meetingBaseline": {},
  "reservedMatters": [],
  "conflictRules": {},
  "archiveRules": {},
  "amendmentRules": {},
  "emergencyRules": {},
  "effectiveAt": "<ISO>",
  "supersedesRevision": null,
  "sourceDirectiveId": "sdir-<uuid>"
}
```

### 5.3 中央委员会固有职责与授予职权

| 类别 | 内容 | 能否自我扩大 |
|---|---|---|
| 最小组织职责 | 维护组织注册与档案、召集权限内协调活动、监督决议执行、促进跨委员会通信、保护历史 | 不能据此取得新决策权 |
| Root Charter直接授予 | 设立某类委员会、批准特定事项、任命特定Role、分配特定资源、处理跨委员会冲突 | 只能由用户修订Root Charter改变 |
| 后续合法Decision/Mandate授予 | 在Root Charter允许范围内，由用户或有权中央Decision进一步授权 | 不得突破原授权，转授需明确允许 |
| 日常行政裁量 | 已授权范围内的议程安排、材料要求、程序监督、工作协调 | 不等于修改根本权力 |

因此，中央委员会可同时是根治理组织、行政协调组织、最高日常组织管理机构、用户意志执行机关和跨委员会协调机构，但这些性质不产生无限权力。**它是组织中枢，不是所有工作的唯一执行者，也不是与用户平行的最高主权者。**

### 5.4 根保留事项的第一版建议

以下为**[建议]**，需用户批准后才成为有效Root Charter内容：

1. Root Charter及其修订、废止与根Policy的语义变更。
2. root Principal、其他人类Principal的创建、认证与根凭据管理。
3. 总委员长职务的设立、任免和权限边界变化。
4. 中央委员会的成立、解散和根本职权变化。
5. 永久删除、篡改或不可逆迁移组织历史。
6. 对外具有重大法律、财务、公开承诺或高风险外部副作用的行为。
7. 跨全部委员会的强制撤销、根级紧急停止和最高权限恢复。
8. 用户明确列入保留清单的其他事项。

普通下辖委员会的设立、日常任命和专业决策是否授权中央委员会，应在Root Charter中逐项明确；第一版可以允许中央决定普通专业委员会的设立，但**[待决]**，不能默认。

### 5.5 修订程序

Root Charter不是死文件，但必须按根程序修改：

1. 用户创建`SovereignDirective.type=amend_root_charter`，携带当前`expectedRootRevision`、修订正文、理由、影响范围和确认。
2. Organization Service验证当前root Principal、修订指纹、确认方式和当前revision。
3. 追加`root/charter_amendment_recorded`及`root/charter_effective`事件，生成新revision。
4. 旧revision转`superseded`，保留完整正文与来源Directive；不做原地覆盖。
5. 对现有Mandate、Decision和在途任务做影响评估：新授权只向未来生效；需要停止或重审的事项生成补偿/复核WorkRequest。
6. 中央或AI可以起草修订建议，但不能执行修订命令。

若修订影响根认证、历史销毁、中央根本职权或高风险外部行动，建议要求二次独立确认；具体确认方式属于**[待决]**。

## 6. SovereignDirective与效力冲突

### 6.1 为什么需要独立实体

用户直接命令不是中央委员会的Decision，也不是Meeting的附属记录。SovereignDirective记录根主体单方面合法行使根权限的事实：

```text
directiveId, rootPrincipalId, type, authorityMode=sovereign,
targetRefs, action, parameters, reason, expectedRootRevision,
confirmationEvidence, status(draft/effective/superseded/revoked),
effectiveAt, supersedesId, resultingEventRefs
```

普通组织Decision仍由委员会Meeting或有权Role产生。三类事实分别存储、相互引用，不互相冒充。

### 6.2 四个根本问题的确定回答

- **中央委员会能否通过自身决议修改根本权力？**不能。它只能提出修订Proposal，必须由用户通过SovereignDirective修订Root Charter。
- **下辖委员会能否用自己的Charter突破中央授权？**不能。下级Charter在权限上只能等于或严于上位授权；超出部分即使写进文本也不产生效力。
- **总委员长能否授权自己没有的权限？**不能。授权命令必须证明授予内容是grantor当时有效权限的可委派子集。
- **中央决议与用户直接命令冲突时谁最终有效？**经合法程序产生的最新SovereignDirective具有最终组织效力；但用户随意聊天不算Directive，且修改Root Charter必须先走根修订程序。历史决议不被抹除，在途工作按补偿和安全恢复规则处理。

### 6.3 时间效力与在途处理

- 新根命令默认只向未来生效，不 retroactively 改变历史投票和历史Decision的合法性。
- 已记录但未生效的越权Decision保持`not_effective/void`，不得创建任务。
- 已生效Decision被撤销时新增`revoked`状态及来源Directive，停止新的副作用。
- 已派发Action按现有`outcome_unknown`、取消与人工核实规则处理，不能假定「没执行」或「一定成功」。
- 已完成Artifact保留，后续是否作废由新的验收/处置Decision决定。

---

# 第三篇　最终主体、组织与权责模型

## 7. Principal、Member、Membership、RoleAssignment、Mandate、Policy

### 7.1 主体类型最终边界

| Principal.kind | 是否需要Member | 可否有Membership/Role | 可否投票 |
|---|---|---|---|
| human | 不需要 | 可以 | 由具体Membership/Participant资格决定 |
| internal_agent | 需要内部Member档案 | 可以 | 可以，但不能自我授权 |
| external_agent | 可选外部Member档案；临时互动可只有Principal | 经准入后可以 | 默认仅观察/咨询，正式投票需明确准入 |
| service | 不需要 | 只有系统职责配置，不作为普通委员 | 默认禁止；系统记录服务无组织表决权 |
| invited_expert | 不需要 | 可有MeetingParticipant邀请，不自动有Membership | 默认无票；长期任职需转human/external_agent准入 |

Member是计算型智能主体的专属扩展，包含`agentKind=internal/external`、执行配置引用、能力档案、个人记忆、WorkRequest/Run关联。人类专家不创建HumanMember，避免把人与Agent执行配置混合。

### 7.2 一对一与跨组织关系

- 一个内部Member在同一组织根内对应唯一Principal；一个Principal可没有Member，但一个Member必须有Principal。
- Membership连接Principal与Committee，而不是连接模型、Host或Session。
- RoleAssignment必须引用有效Membership；一个Membership可有多个不冲突的RoleAssignment。
- 一个Member可以在多个Committee任职，也可同时担任多个委员会的委员长；每个职务有独立任期和权限。
- 结束一个RoleAssignment只结束该职务；不结束其他委员会Membership，也不删除Member历史。
- 会议局部身份不自动形成RoleAssignment；临时主持、列席、记录可由MeetingParticipantRole表达。

### 7.3 状态派生规则

不将上级状态批量复制到所有下属记录，而是计算`effectiveStatus`：

| 状态变化 | 直接受影响 | 派生影响 | 明确不影响 |
|---|---|---|---|
| Member suspended | Member本体 | 全部Membership/RoleAssignment在该期间失效；新WorkRequest停止准入，现有Commitment进入blocked/复核 | 其他Member、历史Run和Artifact |
| Membership suspended | 仅某Committee的成员关系 | 该Committee内RoleAssignment和投票资格失效 | 其他Committee中的身份与工作 |
| RoleAssignment suspended | 某项职务 | 该职务默认权限失效；Membership普通权利按规则保留 | 其他RoleAssignment |
| Committee suspended | 委员会组织活动 | 新会议、Decision、任命和新任务停止；在途任务进入复核 | Member在其他委员会的身份、历史记录 |
| Member retired | 不再接受新组织工作 | 所有任职终止新授权，历史只读 | 既有组织事实与个人记忆存档 |

恢复只恢复原本仍处有效任期且未独立ended的关系；已结束或已撤销的授权不自动复活。

### 7.4 能力与权力分离

- 委员具备强技术能力时，可以在其Membership/Participant允许范围内提供专业Opinion、发起技术审查WorkRequest或提交Issue。
- 若没有相应Role/Mandate，它不能任命人员、批准组织决议、管理其他委员、改变项目优先级或扩大资源。
- 专业能力评估只支持任务匹配、邀请审查和能力发展建议；职务与管理权必须通过正式任命或授权获得。
- 高权限执行档（例如`admin`）只说明工具能力高，不说明该委员有组织批准权；反之，有组织批准权也不代表可直接调用高风险工具。

## 8. 多级组织结构与委员会独立性

### 8.1 委员会独立性的具体回答

在Root Charter和自身Charter/Mandate范围内，下辖委员会可以：

- 拥有独立使命、非目标和修订后的Charter。
- 有自己的委员长及其他RoleAssignment。
- 独立召集会议、形成决议、管理项目和组织记忆。
- 申请资源、建立被允许的下辖机构或专业小组。
- 拒绝超出使命/权限的工作，并记录`out_of_scope`理由。
- 向中央委员会或用户提出异议、申请复议或请求授权。

它不能：

- 通过本委员会决议改变上位Root Charter或上级Mandate。
- 让上级成为所有细节的执行者，或把本委员会应承担的责任全部上交。
- 将专业判断、跨组织成员身份或高工具权限当作扩张组织权力的依据。

### 8.2 关系类型与方向

统一使用`sourceCommitteeId`和`targetCommitteeId`：

| kind | 含义 | 是否允许最终决策权传导 |
|---|---|---|
| subordinate_of | source隶属于target；source为child，target为parent | 只在target已有授权范围内；每委员会同一时点最多一个有效父级 |
| guides | source为target提供专业/业务指导 | 只有建议、审议权，不自动产生批准权 |
| supervises | source监督target的指定活动 | 只产生监督/审计/要求报告权，除非另有Mandate |
| supports_with_resource | source向target提供指定资源支持 | 不产生组织隶属；实际分配另由ResourceAllocation记录 |
| collaborates_with | source与target在scope内协作 | 对称合作，不改变层级；由scope和期限限定 |
| succeeds | source继承target的指定职能/资产 | 需OrganizationalTransfer确认，历史ID保持不变 |

组织隶属禁止成环；指导关系建议也禁止成环，避免权责循环。协作可以双向，但存储时仍需明确语义和scope，不用`from/to`模糊表示。

### 8.3 联合项目与资源

联合项目不能只靠`collaborates_with`表示：

- `ProjectParty`记录每个Committee的sponsor/contributor/reviewer/acceptor角色。
- `ResourceAllocation`记录具体resourceRef、holder、quantity/quota、validFrom/To、priority、sourceMandate和状态。
- `OrganizationalTransfer`记录委员会撤销/合并时项目、任务、承诺、记忆和未决事项的移交与接收确认。

P0/P1不实现复杂资源优化，只要求冲突必须形成Issue并由有权主体决定，不允许Agent临时抢占。

## 9. 最终核心领域模型与事实来源

下表只列最终需要稳定合同的实体；已有Run/Session等保持现有事实源。聚合根用**粗体**标记。

| 实体 | 聚合/核心字段 | 生命周期与事实来源 |
|---|---|---|
| **RootCharter** | 单例root；revision、rootPrincipal、centralCommittee、reservedMatters、amendmentRules | draft/effective/superseded；只能由SovereignDirective修订 |
| **SovereignDirective** | directiveId、rootPrincipal、type、target、expectedRootRevision、confirmation | draft/effective/superseded/revoked；独立根命令日志 |
| **Principal** | principalId、kind、status、displayName、authRefs | active/suspended/retired；Identity Event Log |
| **Member** | memberId、principalId、agentKind、executionProfileRef、status、capabilityRef | draft/active/suspended/retired/archived；Member Event Log＋现有member.json执行配置引用 |
| **Committee** | committeeId、kind、mission、status、currentCharterRevision | proposed/active/suspended/dissolved/archived；Committee Event Log |
| **CharterRevision** | charterId、committeeId、revision、mission、rules、sourceDecision | draft/effective/superseded；不得超越Root Charter |
| **Membership** | membershipId、principalId、committeeId、memberClass、validFrom/To、status | proposed/active/suspended/ended/archived；Membership Event Log |
| **RoleDefinition** | roleId、committeeId、code、defaultPowers、termPolicy、isUnique | active/deprecated；由Charter定义 |
| **RoleAssignment** | assignmentId、membershipId、roleId、validFrom/To、status、appointedBy | nominated/active/suspended/ended；RoleAssignment Event Log |
| **Mandate** | mandateId、grantor、grantee、actions、resourceScopes、constraints、validity、delegable | issued/active/suspended/revoked/expired；授权日志＋子集证明 |
| **PolicyRevision** | policyId、revision、effect、actions、resources、conditions、sourceCharterRevision | draft/active/deprecated；由宪章/章程派生，不独立手改 |
| **CommitteeRelation** | relationId、source、target、kind、scope、validity、sourceDecision | active/ended/superseded；关系日志 |
| **Relationship** | fromPrincipal、toPrincipal、kind、scope、validity、establishedBy | proposed/active/suspended/ended；只作关系事实，不自动授权 |
| **Meeting** | meetingId、sponsor、form、purpose、scope、mode、lifecycle、phase、rulesSnapshot | draft/called/in_session/suspended/adjourned/closed/cancelled；Meeting Event Log |
| **MeetingParticipant** | participantId、meetingId、principalId、membershipId?、roles、attendance、eligibility | invited/confirmed/present/absent/recused；会议局部，不等于Member |
| **Agenda/AgendaItem** | agendaId、revision、items；item关联Issue/Proposal、order、status | draft/proposed/adopted/superseded；会议聚合内 |
| **Issue** | issueId、ownerCommittee、sourceEventRefs、status、severity | open/triaged/in_meeting/in_execution/resolved/closed；业务问题 |
| **Proposal** | proposalId、sponsor、issueId?、bodyArtifact、revision、requestedDecision | draft/submitted/under_review/voting/adopted/rejected/withdrawn/superseded |
| **Deliberation/Opinion** | deliberationId、round；opinionId、author、artifact、runId、stance | open/closed；正式意见进入Meeting记录，Message不自动升级 |
| **VotingRound/Vote** | roundId、proposalRevision、eligibleSnapshot、rules；voteId、voter、choice、castAt | scheduled/open/closed/tallied/invalidated；确定性计票 |
| **Decision** | decisionId、committee、originType/originRef、bodyArtifact、authoritySnapshot、status | draft/recorded/pending_approval/effective/executing/fulfilled/revoked/superseded |
| **Approval** | approvalId、subjectType/id、approver、decision、parameterFingerprint | pending/approved/denied/cancelled/invalidated；组织Approval与Action Approval分类型 |
| **ProcedureRuling** | rulingId、meetingId、issue、by、basis、status、appealDecisionRef | active/stayed/overturned；处理程序异议、资格和错误 |
| **Minutes** | minutesId、meetingId、artifactId、revision、status、issuedBy | draft/issued/amended；不等于Decision |
| **BusinessEvent** | businessEventId、source、type、occurredAt、observedAt、trust、dedupKey | received/validated/routed/handled/ignored/dead_letter；组织输入事实 |
| **Project/ProjectParty** | projectId、sponsor、status；partyCommittee、partyRole | proposed/active/paused/completed/cancelled/archived；联合项目角色明确 |
| **Task** | taskId、projectId?、ownerCommittee、originDecision、acceptanceCriteria、status | planned/active/blocked/completed/failed/cancelled/archived；沿用现有Task状态 |
| **Delegation** | delegationId、taskId、delegator、delegatee、scope、offer、response | offered/accepted/declined/withdrawn/expired/superseded；accepted后不再负责执行状态 |
| **Commitment** | commitmentId、delegationId、obligor、acceptedScope、status、duePolicy | active/suspended/fulfilled/verified/breached/cancelled/superseded；责任日志 |
| **AcceptanceRecord** | acceptanceId、taskId、reviewer、criteriaResults、evidenceIds、outcome | pending/accepted/rejected/conditional/superseded；有权验收事实 |
| **ResourceAllocation** | allocationId、resourceRef、holder、quota、validity、priority、status | proposed/active/released/revoked/conflicted；P2实现 |
| **OrganizationalTransfer** | transferId、fromCommittee、toCommittee、items、status、acceptanceEvidence | proposed/offered/accepted/completed/rejected；撤销/合并移交 |
| **Artifact/Evidence** | artifactId、storageRef、sha256；evidenceId、claim、sourceRefs、verificationStatus | created/attested/superseded；原始事实与证明分离 |
| **Memory/MemoryGrant** | memoryId、ownerScope、sourceEvidence、status；grantId、targetScope、allowedUse | candidate/active/superseded/expired；授权共享，不升级推断 |
| **Message/WorkRequest** | messageId、from/to、thread；workRequestId、memberId、purpose、idempotencyKey | queued/delivered/read；WorkRequest映射现有Run，不是组织承诺 |
| **Session/Run/Observation（现有）** | 现有字段＋可选workRequest/meeting/commitment关联 | 继续由现有Runtime事实源管理 |

### 9.1 不允许的双事实源

- Root Charter与中央Committee Charter不得同时定义中央根本职权；后者只能引用并细化日常规则。
- `member.json`继续是执行配置事实源，但不保存组织Membership/RoleAssignment。
- Meeting内的tally是Projection，Decision是独立聚合结果；不能手工修改其中一个来同步另一个。
- Delegation不保存执行完成状态，Commitment不保存offer/accept协商历史之外的重复状态。
- AcceptanceRecord是验收结论，Evidence只是支撑材料；两者不能互相替代。
- Memory只保存派生信息及其Evidence引用，不能成为撤销决议或修改职务的后门。

---

# 第四篇　最终组织权责与会议制度

## 10. 多级权责模型

```mermaid
flowchart TD
  U[用户Principal<br/>根权限独立于职务] -->|SovereignDirective| RC[Root Charter<br/>唯一根宪制事实源]
  U -->|中央Membership＋RoleAssignment| GC[总委员长<br/>组织职务]
  RC -->|授予有限中央职权| CC[中央委员会<br/>根治理与协调组织]
  GC -->|以organizational身份参与| CC
  CC -->|Mandate＋subordinate_of| RC1[科研委员会]
  CC -->|Mandate＋subordinate_of| TC[技术委员会]
  A[Member A<br/>同一Principal] -->|中央Membership| CC
  A -->|科研Membership＋委员长Role| RC1
  D[Member D<br/>同一Principal] -->|科研Membership| RC1
  D -->|技术Membership| TC
  RC1 -->|sponsor| P[联合Project]
  TC -->|contributor/reviewer| P
  CC -->|仅在被授权时批准与最终验收| P
  RC1 -.专业异议/上级复核.-> TC
  TC -.联合Issue或共同上级裁决.-> RC1
  CA[中央协调Agent<br/>独立Member] -->|仅限具体Mandate| CC
  CA -.不继承用户根权限.-> U
```

图中权力流与成员关系是两种不同关系：Root Charter/Mandate决定权力上限，Membership/RoleAssignment决定主体在特定组织中的身份。A和D的跨组织任职不产生权限合并，中央协调Agent不因承办协调事务而获得根权限。

### 10.1 权限求值的正式顺序

```text
1. 认证Principal并确定authorityMode。
2. sovereign模式：只允许root Principal，校验根程序；没有「角色投票绕过」。
3. organizational模式：加载指定时点的Membership/RoleAssignment/Mandate/Root与Committee Charter。
4. 验证Principal/Member/Committee有效状态、资源作用域、任期、回避和授权链。
5. 按优先级求值：显式deny > 根保留事项/根程序 > require_approval > 特定Mandate allow > Role默认allow。
6. 没有明确allow即deny；多个委员会权限不做全局并集。
7. 若执行工具，再独立执行现有permissionLevel/MCP/Action Policy；两边都允许才执行。
8. 持久化PolicyEvaluation（命中规则、输入摘要、结果、reason），但不记录秘密值。
```

Mandate授予时必须证明：所授动作、资源范围、期限、可再委派性均不超出grantor当时有效权限。撤销一个Mandate只影响其下游委派链，不撤销无关Membership或能力档案。

### 10.2 最终权责矩阵

| 主体 | 提案 | 召集 | 审议/表决 | 组织决策 | 任命/授权 | 执行 | 监督与冲突处理 |
|---|---|---|---|---|---|---|---|
| root用户 | 任意 | 任意 | 按Participant身份；根决定不伪装成Vote | 保留事项最终SovereignDirective | 根任命、根授权、Root Charter修订 | 可直接或委托，高风险仍需根确认 | 最终复核与根冲突裁决 |
| 总委员长 | 中央范围内 | 中央及获授权联席会 | 依会议资格，默认一票、无当然裁决票 | 仅Root/Charter授予事项 | 仅可委派子集 | 协调与委托，不直接取得工具权 | 中央日常监督；越权上报 |
| 中央委员会 | 接受组织议案 | 依Root Charter | 通过Meeting形成共同意志 | 跨委员会及被授予事项 | 设立/任免/授权仅限被授予范围 | 产生Decision并分派，不是唯一执行者 | 处理跨组织冲突、监督下级 |
| 下级委员长 | 本委员会及向上建议 | 本委员会 | 依本委员会规则 | 本委员会Mandate内 | 本委员会允许范围内 | 组织本委员会执行 | 向中央/用户报告越界和冲突 |
| 普通委员 | 依Membership和会议规则 | 可申请；强制召集需达到条件 | 依Participant资格 | 无单独组织决定权，除非另有Mandate | 无默认任命权 | 接受Commitment后在能力和授权内执行 | 提交异议、风险与复议 |
| 跨委员会委员 | 各组织分别提案 | 以具体组织身份满足才可 | 分别计算；同一round不重复加权 | 各组织内分别有效 | 不能把一个组织的权限带入另一个 | 多Commitment并行但Context隔离 | 冲突时提交共同上级/指定协调者 |
| 专业审查者 | 可提交审查Opinion | 通常无召集权，除非另授权 | 专业审议不必然是表决 | 专业建议不自动等于组织决定 | 无 | 审查Artifact/Evidence | 记录专业异议，组织不得篡改事实 |
| 会议服务 | 无 | 无自主召集权 | 无投票权 | 无 | 无 | 执行确定性程序 | 记录错误、拒绝越权、支持恢复 |

### 10.3 代表与跨委员会投票

- A同时是中央委员与科研委员会委员长，并不自动拥有「科研委员会驻中央代表」资格；代表权需由科研委员会Decision/Charter或中央会议规则确认。
- A可在中央会议中以中央委员身份发言；若经授权代表科研委员会，则必须显式标明代表身份、范围和利益冲突。
- D同时属于科研和技术委员会，可在各自独立会议分别投票，因为那是不同组织程序。
- **在同一联席VotingRound中，默认同一Principal只能有一个有效票**，即使其被两个委员会提名；召集前必须确定其代表方。否则会产生双重加权。
- 若联席采用各委员会分别ratify，D可分别参加两个独立内部程序，但必须保留跨组织身份和回避记录。
- 一个委员会的Decision只在本组织及其被授权范围内生效；约束另一委员会需要预先有效的joint Mandate、中央管辖或对方ratification。

### 10.4 确定的冲突处理程序

1. **先判权限，再判内容**：任何冲突先检查各方是否有权作出该决定；越权内容不进入实体冲突投票。
2. **事实与选择分开**：专业证据不能被投票改成相反事实；组织可以选择不采纳建议，但必须记录理由、风险与责任。
3. **同级冲突**：先形成联合Issue和各自Opinion；有joint Mandate按约定处理，否则提交共同上级。
4. **上下级冲突**：上级可在授权内撤销/变更下级Decision，但不得抹掉历史；下级可提交异议和复核。
5. **委员长冲突**：职务个人意见不等于委员会Decision，交由各自委员会或共同上级按程序处理。
6. **用户与组织冲突**：合法SovereignDirective最终有效；普通总委员长发言不自动具有根效力。
7. **任务/资源冲突**：先冻结新增超分配，核对已有Commitment和ResourceAllocation；由项目owner、共同上级或中央按priority Decision处理，不能由委员私下抢占。
8. **无法调和**：保持`blocked/contested`，不强行产生决议；最终只能由有权上级或用户决定。

## 11. 会议模型的最终收敛

### 11.1 四个维度，而非一个类型枚举

| 维度 | 字段与示例 | 回答的问题 |
|---|---|---|
| form | `plenary / standing / special / emergency` | 按什么组成和召集形式开会 |
| purpose | `decision / deliberation / review / coordination / report / reconsideration` | 主要为了什么组织目的 |
| scope | `single_committee / joint / invited` | 哪些组织与代表参与 |
| mode | `synchronous / asynchronous` | 以何种时间和提交方式运行 |

补充属性：`oneOff=true/false`表示临时会议，`urgency=normal/urgent/emergency`表示时效，`effect=advisory/committee_decision/separate_ratification/central_decision`表示决议效力。全体/常务属于form，研讨/汇报属于purpose，联席属于scope，同步/异步属于mode，决策效力另字段，不再互相冒充。

### 11.2 会议与其他集体活动

| 活动 | 是否Meeting | 推荐实现 |
|---|---|---|
| 多委员共同阅读资料 | 否，除非有正式召集、议程与组织记录要求 | 共享Material＋独立Run/Session |
| 多委员联合研究 | 通常否；若要形成正式审议结论可后续召集 | Project＋WorkRequest＋Artifact |
| 两名委员专业咨询 | 否 | `WorkRequest.kind=consultation`＋Message/Artifact |
| 多委员自由讨论 | 否 | Message thread；需要正式意见时再进入Meeting |
| 任务协调 | 通常否 | Task/Commitment＋协调Message；重大事项再开coordination Meeting |
| 共同执行项目 | 否 | Project/ProjectParty/WorkRequest |
| 正式审议与决策 | 是 | 完整Meeting聚合与规则快照 |
| 有主持和议程但无决议的研讨 | 是，目的为deliberation/review | 可形成Minutes/建议，不强制Decision |

判据是**治理意图＋有权召集＋资格与规则快照＋正式记录**，而不是参与人数、是否发言或是否有日历。

### 11.3 会议角色的最终边界

- 总委员长/委员长是组织RoleAssignment；主持人可以是会议ParticipantRole，二者不必相同。
- 召集人负责发起合法性，主持人负责程序秩序，秘书负责Minutes草案与行动项整理。
- 正式参会委员、列席、特邀专家、提案人、审议人、表决人分别授权；同一人可兼具身份但权限不合并扩大。
- MeetingService是service Principal和确定性程序，不是AI委员；AI秘书是真实Member，但只能起草，系统记录服务才是原始事实记录者。

## 12. 第一版可运行会议制度（P1-A）

以下全部为**[研究建议]**，用于形成可实施默认配置，尚需用户批准后才能成为中央委员会正式规则。

### 12.1 固定范围

- 仅中央委员会或一个下辖委员会的`single_committee`会议。
- `form=special`、`purpose=decision`、`mode=asynchronous`、`effect=committee_decision`。
- 仅处理该委员会Mandate内的普通组织事项；Root保留事项不能通过该会议生效。
- 公开记名投票；不允许代理票、秘密票、联席会和实时轮流发言。

### 12.2 召集、主持与秘书

- 召集权：总委员长/本委员会委员长，或持有`meeting.convoke`有效Mandate的Member。
- 普通委员可提交Meeting Request；召集人必须批准或拒绝并记录理由。
- 当`max(1,ceil(activeVotingMembers/3))`名有效表决委员联署同一Issue时，召集人必须列入近期Agenda或作出可复核的权限/范围拒绝，不能无记录搁置。
- 默认主持人为对应委员长；可由其指定具有`meeting.chair`Mandate的Member。
- 系统记录服务自动记录原始事实；AI或人类秘书只起草Minutes。默认主持人签发Minutes，也可以明确授权秘书签发。

### 12.3 参会资格与议题

- 表决资格：VotingRound开启时，具有该委员会有效`voting` Membership的Principal；每个Principal一票。
- 总委员长若具有有效中央voting Membership，也只有普通一票，无额外裁决票。
- 观察员/特邀专家可提交被邀请的Opinion，但无投票权，不计入quorum。
- 任何有效委员均可提交Issue/Proposal和独立Opinion；召集人负责权限和形式审查，不应以观点不同为由拒绝。

### 12.4 时间与程序

默认时间均为**[建议]**，召集时可一次性修改并冻结：

| 阶段 | 默认规则 |
|---|---|
| called＋参与确认 | 通知后立即持久化；参与确认截止为`prepareUntil` |
| 独立准备 | 24小时；先提交独立Opinion，之后才公开他人意见 |
| 正式审议 | 24小时；允许提问、答复和Proposal修订；结束时冻结Proposal revision/hash |
| VotingRound | 24小时；到时关闭，或全部eligible voter均已投票时提前关闭 |
| 决议与Minutes | tally后立即形成；Minutes可在adjourned后签发，不阻塞合法Decision生效 |

这些时间属于会议程序，不是给Agent Run增加全局超时。延期必须追加`meeting/deadline_amended`，记录新旧时间和批准人，不允许暗中改截止时间。

### 12.5 quorum与默认表决

设VotingRound开启时：

- `N`＝该round具有有效投票资格的Principal人数，资格快照固定。
- `Q`＝已完成有效参与确认且未回避的Principal人数。
- quorum要求：`Q ≥ max(1, ceil(2N/3))`。N=1时允许单一委员组织按其Mandate处理；N=2时必须2人，N=3时至少2人，N=4时至少3人。
- 普通提案通过条件：`yes > N/2`，即对全体eligible voter的绝对多数，而不是仅对出席者或已投票者。
- `no`、`abstain`和未投票都计入N的分母，但只有yes计入通过分子；平票或未达绝对多数均为不通过。
- quorum不足产生`no_decision`，不得伪造rejected或adopted。
- 截止前可改票，追加新Vote事件并取每人的最后有效票；截止后提交一律`VOTE_ROUND_CLOSED`。

该规则简单、可解释、适合P1-A，但绝对多数对缺席敏感，是否长期适合中央委员会应在复盘后调整。

### 12.6 决议生效与任务

Decision只有同时满足以下条件才可`effective`：

1. Proposal revision/hash在投票期间未变。
2. quorum和threshold均满足，tally可重算。
3. Proposal内容属于该Committee有效权限，未触碰Root保留事项。
4. 所需上级/用户Approval已经完成，或无需额外Approval。
5. 当前没有有效deny、回避或撤销命令阻断生效。

生效后通过幂等effect创建`Task(status=planned)`与`Delegation(status=offered)`；受托人接受后才创建`Commitment(active)`。任务、承诺与Minutes均不反向改变投票事实。

### 12.7 不可妥协、中央默认与可自定义规则

| 层级 | 内容 |
|---|---|
| 根规则，不可被普通委员会突破 | 用户根权限、明确身份、模型不得授权、quorum/tally确定性、历史不可物理篡改、未生效决议不得执行、同一Principal同一round一票、外部副作用仍需Action审批 |
| 中央默认规则（本报告建议） | 上述召集、1/3联署议程、24小时阶段、2/3quorum、绝对多数、主持人签发Minutes、无代理票 |
| 普通委员会可自定义 | 会议频率、材料模板、具体审议轮次、是否需独立审核、适合自己的时间窗口、在Root允许范围内的quorum/threshold |
| 工程实现细节 | 文件名、索引布局、锁等待、Projection缓存、UI样式、错误码英文形式、测试数据生成方式 |

## 13. 完整会议程序与异常处理

### 13.1 lifecycle＋phase

```text
lifecycle = draft → called → in_session ⇄ suspended → adjourned → closed
phase     = confirmation → preparation → deliberation → voting → record
```

- called后可处于confirmation/preparation；议程正式采纳和审议在in_session/deliberation。
- VotingRound有自己的scheduled/open/closed/tallied/invalidated状态，不能用Meeting.phase代替。
- adjourned只表示议事结束；Minutes签发、Decision批准和Task effect继续。
- 状态不回退；延期、休会、复议和程序纠错均追加事件。

### 13.2 每阶段权限和冻结点

| 阶段 | 可发起/修改者 | 必须冻结或记录 | 异常处理 |
|---|---|---|---|
| 准备 | 召集人起草，受邀者不可改核心范围 | 召集依据、初始Participant、规则版本 | 无权则拒绝，不生成Meeting |
| 召集/通知 | 有convoke权限者 | called事件、通知effect、初始材料hash | 通知失败可重放，不重复called |
| 参会确认 | Principal本人或合法代表 | Membership/Role快照、确认时间、回避 | 未确认不视为出席或同意 |
| 材料准备 | 参与者按权限提交 | Artifact版本、可见范围、提交Run | 无权材料拒绝；损坏不静默忽略 |
| 议程形成 | 召集/主持及议程权主体 | Agenda revision、强制联署、范围 | 越权Issue转上级建议 |
| 审议 | 合格Participant | Opinion、问答、修订、回避 | 内容错误用新revision，不覆盖旧意见 |
| 表决 | 合格voter | eligibleSnapshot、Proposal hash、open/close | 迟到拒绝，重复幂等，改票留痕 |
| 决议/批准 | 系统tally＋有权approver | authoritySnapshot、生效条件 | 越权not_effective，批准失效需重审 |
| 休会/延期 | 有权主持或系统按规则 | 原因、恢复点、时间修订 | 当前round冻结或依法invalidated |
| Minutes签发 | 秘书起草，签发人确认 | 原始引用、Minutes revision | AI草稿不自动成为正式Minutes |
| 后续任务 | Decision effect＋受托人 | Task/Delegation/Commitment ID | 未接受不执行，失败可重放effect |
| 归档 | 系统与授权档案管理者 | 原始记录、Decision、Artifact链接 | 只追加amendment，不删除历史 |

### 13.3 程序错误与ProcedureRuling

资格误判、材料hash不一致、错误开启/关闭round、错误计票等必须产生ProcedureRuling或纠错事件：

- 记录问题、发现者、依据、影响范围、主持/有权者裁定。
- 可采取继续、暂停、延长、纠正Minutes、使round失效、重新投票、提交上级复议。
- 裁定被推翻时新增`overturned`及appealDecisionRef，不删除原裁定。
- 如果权威输入本身错误，优先使整个VotingRound失效，不能通过手工改tally掩盖。

## 14. 组织日常运行闭环与责任分配

### 14.1 确定性服务与AI委员的分工

| 环节 | 确定性系统必须完成 | AI委员可以完成 |
|---|---|---|
| 发现 | 接收BusinessEvent、去重、信任标记、订阅匹配 | 阅读事件、提出Issue、说明风险 |
| 提议 | 校验提案权和格式、持久化Issue/Proposal | 起草议题、方案和证据 |
| 召集 | 校验convoke/Mandate、生成规则和Participant快照 | 提交Meeting Request、建议议程 |
| 通知/准备 | 持久Message/WorkRequest、控制材料访问 | 独立研究、提交Opinion/Artifact |
| 审议 | 校验Participant、阶段、材料版本、记录 | 提问、答复、反对、修订建议 |
| 表决/决议 | 冻结资格、计票、校验权限和生效条件 | 提交候选Vote、解释理由 |
| 委托 | 创建Task/Delegation、验证接受、避免竞争写入 | 接受/拒绝/申请调整，形成实际Commitment |
| 执行 | RunAdmission、权限、恢复、Artifact存储 | 使用工具完成工作并提交成果 |
| 审核 | 验证Reviewer资格、记录AcceptanceRecord | 独立评审、提交验收建议 |
| 记忆/复盘 | 权限过滤、来源链、撤销/继承、检索投影 | 提炼经验、标记候选Memory、提出复议 |

### 14.2 异常责任链

- **委员拒绝任务**：Delegation→declined，Task保持planned，不创建Commitment；owner重新委托或提交优先级复议，不能记为违约。
- **长期不响应**：offer到期→expired，形成non_response Issue；未接受就没有Commitment。已有Commitment不响应则标记blocked/at_risk并升级，不自动转派。
- **无法完成承诺**：提交`commitment.blocked`及证据；owner决定延期、缩小范围、补充资源或新Delegation。旧责任保留。
- **两人争同一任务**：同一Task/scope只允许一个有效接受者（除非明确协作分工）；按expectedRevision串行接受，后到的接受得到`TASK_ALREADY_ASSIGNED`，可另发协作offer。
- **发现超出权限**：停止新增副作用，提交`authorization_required`；已派发但结果未知走现有outcome_unknown，不能继续扩大动作。
- **虚假/错误成果**：AcceptanceRecord rejected或Evidence disputed；Task不completed，Commitment可标记breached，安排补救。处分必须另有正式Decision，不能由审核模型自动降权。
- **决议无法执行**：Task blocked，形成execution_failure Issue；可复议Decision、追加资源或撤销，不把未完成写成completed。
- **决议需要撤销**：由有权主体产生revoke/supersede Decision或SovereignDirective；停止新执行，已完成的保留，在途按补偿/恢复规则处理。
- **主持/秘书失误**：ProcedureRuling纠正，必要时重开round；不允许修改原始Vote或Minutes来消除错误。

## 15. 记忆、关系与组织历史

### 15.1 个人经验进入组织知识

```text
个人Run/Artifact/经验
→ candidate Member Memory＋source Evidence
→ 本人选择可共享revision并申请MemoryGrant
→ 目标Committee进行权限、隐私、真实性与适用性评审
→ 形成目标scope的Memory引用或受控副本
→ 后续使用继续保留source、verificationStatus和原始access约束
```

默认不共享私人Session、其他委员会材料、未公开Opinion、凭据、秘密目录和未验证模型推断。可共享的是明确版本的结论、方法、公开Artifact和已验证经验。

### 15.2 离任、跨委员会与组织改组

- 委员离任：个人Memory仍归其Member档案，按根保留策略只读；委员会已合法获得的Artifact/Decision继续属于组织记录，不能随人离任删除。
- 新增组织内容不再向离任者开放；历史访问按当时授权、现行法律和Root Policy分别判断。
- 跨委员会经验复用必须新MemoryGrant，不因同一Member在两个组织任职而自动互通。
- 历史Decision撤销后保留原文、原选票、原生效记录及撤销记录；查询当前状态显示revoked，查询历史时点仍可还原当时有效状态。
- 组织撤销/合并通过OrganizationalTransfer交接项目、任务、承诺、Memory和未决Issue；旧committeeId与原始日志不改写。

### 15.3 关系网络与信任绩效

组织上下级由RoleAssignment和CommitteeRelation推导；专业合作、咨询、委托、个人信任分别记录，不混成一张「权限关系图」。

**信任和绩效只能作为辅助信息，不能替代正式授权。**理由：

- 高历史绩效不能证明当前事项在权限范围内，也不能消除利益冲突。
- 模型或同事给出的信任分缺乏稳定、可解释和抗操纵性，不能直接变成生产权限。
- 允许信任分自动扩权会形成「历史表现越好越能绕过制度」的反治理激励。

合理使用：任务匹配、邀请独立评审、提醒培训、评估授权申请、辅助资源配置。任何晋升、任命、扩权、处分仍需要RoleAssignment/Mandate/Decision和可审计依据。

---

# 第五篇　工程架构可行性

## 16. 当前代码复用、扩展与新建

| 当前模块 | 能否直接用 | 本轮工程结论 |
|---|---|---|
| `kernel/lockfile.mjs` | **可直接复用机制** | 用于Org aggregate互斥；仍只信任本地合作进程，不能替代认证/Owner fencing |
| `runtime/fs-atomic.mjs` | **可直接复用** | 用于Projection、Artifact metadata、快照；禁止`server/store.writeAtomic`的失败直写回退用于组织事实 |
| `runtime/event-store.mjs` | **不能直接使用，需新抽象** | DomainEvent强制member/session/run、Run路径和Run reducer均不适用；可提取/复制耐久append、inspect、canonical工具到新Org Store |
| `runtime/run-mutation.mjs` | **不能直接调用，模式复用** | 新建`withOrgMutation`，Reducer按Principal/Committee/Meeting等聚合切换；锁内不调用模型/工具 |
| `run-projection.mjs` | **模式复用** | 新建Org Projection Registry；不把组织对象塞进Run Projection |
| `run-owner.mjs` | **可借鉴** | Organization Service多实例需owner epoch/fencing；普通文件锁本身不足以防旧实例写 |
| `run-admission/host-service/session-actor/scheduler` | **执行层直接复用** | MeetingService只产生WorkRequest，不绕过RunAdmission，不创建第二Agent框架 |
| `run-coordinator/agent-loop` | **直接复用** | 委员准备、审查、起草仍走现有Run；组织命令作为受控工具结果/候选提交 |
| `child-run-manager` | **执行机制复用，不作组织委托** | ChildRun仍同memberId；跨委员责任必须用Delegation/Commitment |
| `kernel/permissions.mjs` | **保留不变** | 继续决定执行档；另加Organization Policy，二者AND |
| `kernel/mcp/policy.mjs` | **保留并受控扩展** | 新组织工具不能直接加给所有Member；经Host本地白名单和mandatory scope校验暴露 |
| `action-policy/approval-manager` | **直接复用于Action** | 组织Decision生效不能跳过Action Approval；组织Approval另建subjectType以复用指纹模式 |
| `server/api.trustedActor` | **只能作认证起点** | P0单用户映射root Principal；组织身份另由命令中的Principal＋Membership验证，不能从请求自报role |
| `memory/prefetch`/Memory MCP | **适配复用** | 新增committee/project/meeting scope映射和MemoryGrant过滤；现有memory/inbox不作消息总线 |
| `server/events.mjs` | **仅用于UI通知** | 组织事实提交后poke；不能拿SSE当持久事件总线 |
| `public/`原生JS | **扩展现有面板** | 新建组织页面和导航，避免继续扩大`member.js`的单委员聊天职责 |

## 17. Organization Event Store具体方案

### 17.1 新模块边界

建议新建而非改写现有Run Store：

```text
kernel/org/domain/          纯实体、ID、状态机、事件合同、Reducer
kernel/org/persistence/     OrgEventStore、withOrgMutation、ProjectionRegistry、ArtifactStore
kernel/org/services/        Identity、Committee、Charter、Policy、Meeting、Work等服务
server/org-api.mjs          受信命令与查询入口；现有api只负责挂载，不继续堆大文件
```

组织事件不强制memberId/sessionId/runId，使用`aggregateType/aggregateId/actorPrincipalId/committeeId`及可选执行refs。每个聚合有独立Reducer和schemaVersion。

### 17.2 事件、canonicalization与Artifact

- `sequence`仅在单个聚合内连续；全局顺序用correlation/causation，不伪造全局总序号。
- `eventId`全局唯一；`idempotencyKey`在命令目标与操作类型范围内唯一。
- `payloadSha256`采用明确标记的`MYAGENT-JSON-CANONICAL-1`：递归排序对象键、数组保序、剔除undefined、只接受有限JSON数、UTF8的`JSON.stringify`结果。它不是RFC8785/JCS，未来跨系统签名再单独实现标准。
- Artifact sha256对**原始字节**计算，先写临时文件并校验bytes/hash，再原子rename；事件提交前必须能读到Artifact。
- 大文本和模型输出不静默截断；组织事件只保存引用和小摘要，原件完整保留。

### 17.3 写路径与Owner fencing

```text
API Command
→ 认证actor与authorityMode
→ 校验业务参数/idempotencyKey（不写）
→ acquire aggregate lock
→ 校验Owner epoch/fencing（多Organization Service实例时）
→ inspect Event Log并重建最新Projection
→ 校验expectedRevision、状态机、Root/Charter/Mandate/Policy
→ append event＋fsync
→ 更新内存Projection，原子写可丢弃缓存
→ release lock
→ 提交后返回事实与revision
```

业务写入口集中在面板内Organization Service；委员Host不能直接调用文件写接口。即使同一主机存在多个面板/恢复实例，也必须通过Owner fencing阻止旧Owner继续写。

### 17.4 Windows可靠性、损坏与备份

- 锁用于合作进程互斥，不能防恶意绕写；组织目录必须仅向受信进程开放。
- append写文件并fsync；Projection/Artifact用原子替换。Windows目录fsync不可用时，不宣称完全掉电持久性，只能靠严格写入、校验和与备份降低风险。
- 日志中间损坏：阻断该聚合写入和自动恢复，保留原件，人工/显式修复。
- 不完整尾部：先备份再按已提交最后完整事件修复；不跳过中间坏行。
- Projection损坏或事件不一致：删除/隔离派生缓存并重建；不能反向覆盖Event Log。
- 备份采用版本化manifest＋文件hash＋只读快照；恢复到独立staging，验证所有聚合sequence/eventId/Artifact引用后再由用户批准切换，不做原地自动迁移。

### 17.5 Outbox与Saga的准确含义

已提交的Org Event是唯一事实。Outbox只是投影器从事件派生的待投递工作队列：

- `effectId=sourceEventId:effectType:index`，消费者存`consumerId＋effectId`去重。
- 消费者先完成自己的聚合提交，再推进游标；崩溃会重复投递，因此所有效果必须幂等。
- MeetingSaga、DecisionSaga、TransferSaga有自己的持久状态，记录当前步骤、compensation和causation。
- Decision已生效但Task未创建时，重放effect补建；不能把Decision回滚成未生效。
- 外部副作用不保证exactly-once，仍由现有Action/Observation和outcome_unknown处理。

## 18. 组织权限与现有执行权限的组合

```text
Organization Authorization:
  root/charter/mandate/membership/role + 当前组织动作和资源
        ↓ allow / deny / require_approval
Existing Execution Authorization:
  member.permissionLevel + MCP白名单 + plan mode + Action Policy + 参数指纹
        ↓ allow / deny / require_approval
最终结果：
  任一deny即deny；任一require_approval则进入相应审批；两者均allow才可执行
```

组织投票通过不能替代工具审批；工具审批通过也不能替代组织授权。所有组织工具需绑定`principalId/membershipId/committeeId/mandateId`，从受信WorkRequest上下文注入，模型不能自行填写后获得权限。

## 19. 运行时与前端接入

### 19.1 运行时

- MeetingService在Organization Service内运行，不是特殊Agent。
- 委员准备/评审/起草通过WorkRequest进入现有RunAdmission；每委员仍可多Session并发，但同一Session FIFO。
- WorkRequest保存`memberId/purpose/meetingId/commitmentId/inputRefs/allowedCapabilities/idempotencyKey`，与Run ID映射持久化。
- MeetingService只读取候选Artifact并提交组织命令；不能直接操作ModelClient或绕过Scheduler。
- Context Engine需新增committee/project/meeting/commitment scope，但P0先通过显式Artifact引用，不开放全组织搜索，避免跨组织泄漏。

### 19.2 面板信息架构

```text
中央总览
├─ 委员会（组织树、章程、成员、职务、项目、历史）
├─ 委员（档案、跨组织任职、能力、承诺、关系、Session）
├─ 会议中心（待准备/审议/投票/记录/归档）
├─ 议题与提案
├─ 决议中心（待批准/有效/撤销/执行中）
├─ 任务与项目（Delegation/Commitment/Acceptance）
├─ 组织记忆与历史（Evidence/MemoryGrant）
└─ 权限与审批（Root/Charter/Mandate/Policy/Action Approval分栏）
```

P0只实现委员会、委员、Membership/RoleAssignment、Root/Charter/Mandate页面；P1-A增加会议中心、议题/Proposal、VotingRound、Decision和Minutes。单委员聊天页只增加「以何组织身份执行」和关联WorkRequest，不承载全部组织管理。

## 20. 技术失败场景处理矩阵

| 场景 | 系统处理 |
|---|---|
| 两名委员同时提交Opinion | 同Meeting锁内按到达顺序追加，双方均有效；idempotencyKey只防各自重复，不按时间覆盖 |
| 同一委员同时提交同一票 | 锁内校验participant当前有效票和revision；同请求返回duplicate，不同有效改票请求按顺序形成最后有效票 |
| 提交后会议突然关闭 | 以事件顺序为准：submit在close前则纳入，否则拒绝迟到；API只在事件提交后返回成功 |
| 会议中Membership变化 | round开启后资格快照不改；之后动作按新状态。若资格错误，ProcedureRuling使round失效并重投，不私改历史 |
| 总委员长修改授权 | 新Mandate只影响后续动作；已开round按快照，执行任务前重新校验当前权限 |
| Decision已有但Task未创建 | 重放Decision effect，按effectId幂等创建；不撤销Decision、不重复创建 |
| Task已创建但委员未接受 | Task planned、Delegation offered；无Commitment、无Run准入，逾期按规则升级 |
| 委员Run中断 | 沿用现有Owner/Checkpoint/Recovery；Commitment不自动完成，结果以Observation/Artifact为准 |
| Host重启 | Organization Service重建Org Projection；Member Host恢复各自Run；迟到提交重新验当前会议状态 |
| Org Event Log损坏 | 中间损坏阻断并保留；尾部显式备份修复；Projection可重建，不能用缓存盖过日志 |
| 同一委员在两个委员会工作 | 独立WorkRequest/Session/Context/Commitment；共享Member Scheduler但身份和资源不共享 |
| 两个委员会同时分配任务 | 按Task/scope创建独立Commitment；发现容量/资源冲突则形成Issue，按联合priority Decision处理，不私自覆盖旧承诺 |

---

# 第六篇　组织场景测试集

以下场景同时是领域验收用例，不是仅靠ER图推导。每个场景都应能对应实际事件和最终Projection。

## 21. 十五个必需场景及补充场景

### 场景1：用户建立中央委员会

- **主体/组织**：唯一root用户；尚无中央委员会。
- **身份/权限来源**：root Principal＋用户明确Genesis确认，不依赖AI Member或会议。
- **流程**：创建root Principal→SovereignDirective(bootstrap)→Root Charter effective→Committee central→用户中央Membership→总委员长RoleAssignment。
- **记录**：Root Directive、Root Charter revision1、Committee/Charter、Membership、RoleAssignment及各自Event Log。
- **最终状态**：中央委员会active，即使用户离线、无AI Member也存在。
- **异常/恢复**：在任一事件后崩溃，按sourceDirectiveId幂等续建，不重复Principal/Committee。

### 场景2：用户以总委员长主持中央会议

- **主体**：root用户、AI委员A/B、MeetingService。
- **权限来源**：用户中央Membership＋总委员长RoleAssignment；AI来自各自Membership。
- **流程**：用户以`authorityMode=organizational`召集→参与确认→独立意见→投票→Decision→Minutes。
- **记录**：用户ParticipantRole=chair、Opinion/Vote；没有SovereignDirective。
- **最终状态**：用户只有普通一票，无额外根计票。
- **异常/恢复**：若用户要强制撤销Decision，必须另发SovereignDirective，不能把主持发言改标为根命令。

### 场景3：中央委员会成立科研委员会

- **主体**：中央委员会及有权Decision参与者。
- **权限来源**：Root Charter授予中央`committee.create`普通专业委员会权限。
- **流程**：中央Meeting→Decision effective→Committee/Charter创建→subordinate_of关系。
- **记录**：中央Decision、科研Committee、初始Charter、父子关系、Saga correlation。
- **最终状态**：科研委员会即使无成员也active。
- **异常/恢复**：Decision已生效而Committee未创建，重放effect；若Root未授权，Decision不得生效。

### 场景4：科研委员会任命自己的委员长

- **主体**：科研委员会、候选人A、中央委员会。
- **权限来源**：默认建议为科研委员会提名、中央委员会任命；若Root/Charter明确允许自任，才可自任。
- **流程**：科研Proposal提名A→中央有效Decision→RoleAssignment active。
- **记录**：提名、任命Decision、A的科研Membership和RoleAssignment。
- **最终状态**：A具有科研委员长职务默认权限，无中央权限增量。
- **异常/恢复**：重复任命由唯一Role约束拒绝；任命后参数变化需新Decision。

### 场景5：中央委员A兼任科研委员会委员长

- **主体**：A同时具有中央Membership与科研Membership/ChairRole。
- **权限来源**：两套独立任命。
- **流程**：A在中央会议用中央身份；在科研会议用科研委员长身份；API均要求committeeId/membershipId。
- **记录**：两个Membership、两个Role上下文和各自PolicyEvaluation。
- **最终状态**：身份同一、权限不串，模型/Host配置仍只有一份。
- **异常/恢复**：科研Role suspended只使科研职务失效，中央Membership不受影响。

### 场景6：委员B同时属于科研委员会和技术委员会

- **主体**：B及两个委员会。
- **权限来源**：两个独立Membership。
- **流程**：B可在两个独立会议分别投票；联合项目使用不同Commitment。
- **记录**：两套Participant、Opinion、Vote、WorkRequest和Context scope。
- **最终状态**：B不需要两个memberId，两个组织历史都连续。
- **异常/恢复**：同一联席round若被两方提名，必须在开启前选代表方，不能双票。

### 场景7：科研与技术共同启动项目

- **主体**：科研为sponsor，技术为contributor/reviewer，中央为批准者（仅限跨组织保留事项）。
- **权限来源**：各方Project Decision＋中央所需Approval＋ResourceAllocation。
- **流程**：科研提案→技术评估与承诺→中央批准→Project/ProjectParty→Tasks。
- **记录**：联合项目、各方角色、资源、任务、correlationId。
- **最终状态**：科研对交付负责，技术提供独立技术审查，中央按授权最终验收。
- **异常/恢复**：技术未承诺前不得形成其实际责任；中央未批准时项目不能进入有效执行。

### 场景8：科研委员会提出技术需求

- **主体**：科研Issue提出者、技术委员会。
- **权限来源**：科研的提案权；技术的独立评估和接受权。
- **流程**：科研Issue/Proposal→协作Message/WorkRequest→技术评审→接受/拒绝/反提案。
- **记录**：Issue、需求Artifact、技术Opinion、Delegation/Commitment（若接受）。
- **最终状态**：技术需求本身不约束技术委员会，只有有效Commitment或有权Decision才形成责任。
- **异常/恢复**：技术认为越界时拒绝并说明所需Mandate，不强行执行。

### 场景9：技术委员会反对科研方案

- **主体**：技术审查者、科研提案人、中央协调者。
- **权限来源**：技术专业审议权；科研方案修改权；中央在跨组织事项上的协调/决定权。
- **流程**：技术Opinion＋Evidence→科研答复/修订→仍有争议则联席或中央复核。
- **记录**：反对意见、证据、修订、风险接受Decision。
- **最终状态**：技术事实不被投票改写；组织可不采纳建议，但必须记录风险与责任。
- **异常/恢复**：专业权限争议与事实争议分开，不能由中央仅以票数宣布技术证据为假。

### 场景10：两个委员会举行联席会议

- **主体**：科研与技术各代表、中央协调员。
- **权限来源**：joint_convoke Mandate＋双方Participant/Party授权。
- **流程**：预先选择`separate_ratification`→联合审议→各自内部表决→双方批准→联合Decision生效。
- **记录**：MeetingParty、双方quorum/tally、各自Decision与联合correlation。
- **最终状态**：各方只承担自己接受的Task；D若属于双方，可分别在内部程序投票，但同一联合round不双票。
- **异常/恢复**：一方不批准则联合执行不启动，已形成意见和单方Decision保留但不冒充共同决议。

### 场景11：中央否决下级越权决议

- **主体**：下级委员会、中央委员会、受影响任务。
- **权限来源**：中央的supervision/revoke Mandate；下级原Decision本身越权。
- **流程**：权限复核→若未生效标void；若已生效由中央有效Decision撤销→停止新动作→在途核实与补偿。
- **记录**：越权依据、中央Decision、任务/Action影响、compensation。
- **最终状态**：原记录保留，状态revoked/void，不删除历史。
- **异常/恢复**：外部副作用未知时保持outcome_unknown并人工核实，不能标not_dispatched。

### 场景12：用户直接修改中央授权

- **主体**：root用户、中央委员会及下游Mandate持有者。
- **权限来源**：SovereignDirective＋Root Charter修订或Mandate撤销权。
- **流程**：用户明确root模式→新Root revision/撤销→影响评估→后续动作按新权限，执行前重验。
- **记录**：Directive、Root revision、Mandate revoked、受影响Decision/Task清单。
- **最终状态**：未来权限改变，历史投票不篡改；在途任务暂停/复核。
- **异常/恢复**：若revision已变化，旧expectedRootRevision请求拒绝并重读，不覆盖新修订。

### 场景13：委员拒绝一项委托

- **主体**：任务owner、受托委员B。
- **权限来源**：owner的委托权；B的接受/拒绝权。
- **流程**：Task planned→Delegation offered→B declined→重新委托或调整范围。
- **记录**：offer、拒绝理由、Task未分配状态。
- **最终状态**：没有Commitment，不产生Run，不记B违约。
- **异常/恢复**：若B已接受后才无法完成，走Commitment blocked而不是改写成当初拒绝。

### 场景14：委员在会议中被暂停职务

- **主体**：某委员、任命/暂停权主体、MeetingService。
- **权限来源**：有效RoleAssignment suspend Decision/Mandate。
- **流程**：记录暂停时间→当前已开VotingRound按快照处理→未来round排除→执行任务重验并暂停。
- **记录**：RoleAssignment suspended、ProcedureRuling（如需）、round快照、任务影响。
- **最终状态**：其他Membership不受影响；历史Vote不被改写。
- **异常/恢复**：若暂停是为操纵特定投票，可提出程序异议，由有权者使整个round失效并重开，而非选择性删票。

### 场景15：委员会撤销并移交项目与历史

- **主体**：被撤销委员会、接收委员会、中央/用户。
- **权限来源**：有权的dissolve Decision＋OrganizationalTransfer接受。
- **流程**：冻结新业务→盘点项目/Commitment/Memory/Issue→接收方接受→完成移交→Committee dissolved→历史只读。
- **记录**：dissolve Decision、Transfer items、双方acceptance、原Committee全部历史。
- **最终状态**：项目换sponsor、承诺重签或依法承继，旧ID和历史保留。
- **异常/恢复**：接收方拒绝则委员会不能完成移交型撤销，保持suspended/blocked，不能删除数据了事。

### 场景16：委员长期不响应

- **流程**：offer到期→Delegation expired→non_response Issue→owner改派或升级。
- **最终状态**：未接受无Commitment；已有Commitment失联则blocked/at_risk并需有权者改派。
- **恢复**：迟到接受在offer expired后无效，需新offer；不自动重复启动旧Run。

### 场景17：两人同时接受同一任务/同时投同一票

- **流程**：同一聚合锁内按expectedRevision处理，第一个有效接受/投票提交成功，第二个按当前状态决定拒绝或改票。
- **最终状态**：无双重责任人、无重复有效票；所有事件sequence连续。
- **恢复**：客户端未收到回执时以idempotencyKey查询真实结果，不盲目重试。

### 场景18：两个委员会争夺同一委员和同一资源

- **流程**：委员/系统发现capacity或ResourceAllocation冲突→暂停新增接受→提交共同owner/中央priority Decision→按决定调整。
- **最终状态**：两个Commitment可以并存但scope和资源不冲突；必要时一个暂停/改期。
- **恢复**：旧承诺不能被新任务静默覆盖，改派需新Delegation和补偿记录。

### 场景19：委员发现任务越权或成果错误

- **流程**：越权时停止新动作并申请Mandate；成果错误由独立AcceptanceRecord rejected/Evidence disputed处理。
- **最终状态**：Task不completed，Commitment blocked/breached，补救或复议留痕。
- **恢复**：不自动惩罚委员；只有正式Decision才能改变其Role/Mandate。

### 场景20：中央协调Agent处理日常组织事务

- **主体**：中央协调Agent、总委员长、各委员会。
- **权限来源**：总委员长/中央Decision授予的通知、材料汇总、催办Mandate。
- **流程**：Agent发现Issue→申请召集→获批准后通知→汇总材料→跟踪Decision执行→风险上报。
- **记录**：每次WorkRequest、PolicyEvaluation、Message、Opinion/Artifact。
- **最终状态**：Agent可推进组织运行，但不能批准自己、修改quorum或代替用户作SovereignDirective。
- **恢复**：Mandate撤销后停止新动作，未完成任务按范围复核，历史责任仍归属于该Agent。

---

# 第七篇　第一阶段详细实施蓝图

## 22. 总体开发顺序与依赖

```text
P0-1 Org Domain＋Org Store＋测试夹具
→ P0-2 Root Bootstrap＋Principal/Member＋Root Charter/SovereignDirective
→ P0-3 Committee/Charter/Membership/RoleAssignment/CommitteeRelation
→ P0-4 Mandate＋Organization Policy＋现有执行权限AND
→ P0-5 查询Projection＋P0前端＋并发/崩溃/迁移验收
→ P1-A-1 Meeting/Agenda/Participant/Opinion
→ P1-A-2 Proposal/VotingRound/Decision/Minutes
→ P1-A-3 WorkRequest接Run＋Decision effect＋最小Task/Delegation/Commitment
→ P1-A-4 会议前端＋恢复/场景验收
```

每一步先完成纯领域与故障测试，再接API/UI；不得先做页面再补权威模型。

## 23. P0：根组织与组织权限基础

### 23.1 模块

| 模块 | 内容 | 依赖 |
|---|---|---|
| `org/domain` | ID、Principal/Member/Committee/Membership/Role/RoleAssignment、RootCharter、SovereignDirective、Mandate、状态机、Reducer | 无IO |
| `org/persistence` | OrgEventStore、withOrgMutation、Projection、ArtifactStore、备份与损坏诊断 | 复用lockfile/fs-atomic模式 |
| `org/services/identity` | root Principal、Member映射、生命周期与effectiveStatus | domain＋store |
| `org/services/constitution` | Root Bootstrap、Root Charter修订、SovereignDirective | identity＋policy输入 |
| `org/services/committee` | Committee/Charter/Relation/唯一父级与非环校验 | constitution |
| `org/services/membership` | Membership/RoleDefinition/RoleAssignment、唯一职务与任期 | committee |
| `org/services/policy` | Mandate子集证明、RBAC/ABAC求值、PolicyEvaluation | 全部身份与宪制 |
| `server/org-api` | 受信命令/查询、actor、expectedRevision、idempotency | service层 |
| `public/org` | P0组织页面，不改单委员聊天职责 | 查询API |

### 23.2 P0数据结构最小字段

- Principal：`principalId,kind,displayName,status,createdAt,revision`。
- Member：`memberId,principalId,agentKind,executionProfileRef,status,revision`。
- RootCharter：`revision,status,rootPrincipalId,centralCommitteeId,reservedMatters,centralPowers,generalChairPowers,amendmentRules,effectiveAt,sourceDirectiveId`。
- SovereignDirective：`directiveId,type,targetRefs,action,parameters,expectedRootRevision,confirmationEvidence,status,effectiveAt,supersedesId`。
- Committee：`committeeId,kind,name,mission,status,currentCharterRevision,foundingRef,revision`。
- Membership：`membershipId,principalId,committeeId,memberClass,status,validFrom,validTo,revision`。
- RoleDefinition：`roleId,committeeId,code,defaultPowers,termPolicy,isUnique`。
- RoleAssignment：`assignmentId,membershipId,roleId,status,validFrom,validTo,appointedBy,revision`。
- Mandate：`mandateId,grantor,grantee,actions,resourceScopes,constraints,delegable,validFrom,validTo,status,sourceRef,revision`。
- PolicyEvaluation：`evaluationId,actor,authorityMode,action,resource,context,effect,reason,policyRevision,evaluatedAt`。

### 23.3 P0 API

| 方法与路径 | 用途 | 必须校验 |
|---|---|---|
| `POST /api/org/bootstrap` | 一次性创建根组织 | 当前无Root、root用户明确确认、幂等 |
| `POST /api/org/sovereign-directives` | 根命令/Root修订草案与生效 | root Principal、authorityMode、expectedRootRevision、确认 |
| `GET /api/org/root-charter?revision=&asOf=` | 查询当前/历史根宪章 | 读权限、版本 |
| `POST /api/org/committees` | 成立委员会 | foundingRef、权限、父级有效、非环 |
| `GET /api/org/committees/:id?asOf=` | 委员会/章程/关系查询 | scope读权限 |
| `POST /api/org/committees/:id/suspend` | 休眠/恢复前状态变化 | 有效Decision/Mandate、在途影响 |
| `POST /api/org/memberships` | 任命成员 | appointer权限、Principal/Committee有效、重复约束 |
| `POST /api/org/memberships/:id/suspend` | 暂停成员关系 | 权限、revision、只影响本组织 |
| `POST /api/org/role-assignments` | 任命职务 | Membership有效、唯一Role、任期、任命依据 |
| `POST /api/org/role-assignments/:id/suspend` | 暂停职务 | 权限、revision、在途会议影响 |
| `POST /api/org/mandates` | 授权 | grantor子集证明、delegable、期限、scope |
| `POST /api/org/mandates/:id/revoke` | 撤权 | grantor或更高权、在途Action处理 |
| `POST /api/org/policy/evaluate` | 干跑权限求值，不产生副作用 | 输入认证、禁止借dry-run探测秘密资源 |
| `GET /api/org/members/:id` | Member＋跨组织任职 | 个人/组织读取权限 |
| `GET /api/org/events?aggregateType=&aggregateId=&afterSeq=` | 审计事件读取 | 事件读取权限、脱敏 |

所有写API接受`expectedRevision/idempotencyKey`；返回实际Event/revision，不能仅凭请求返回成功。

### 23.4 P0事件

- `root/bootstrapped`、`root/charter_amended`、`root/charter_effective`、`sovereign/directive_recorded`、`sovereign/directive_revoked`。
- `principal/created|suspended|retired`、`member/registered|suspended|reinstated|retired`。
- `committee/created|charter_revised|suspended|resumed|dissolved`、`committee/relation_added|ended`。
- `membership/created|activated|suspended|resumed|ended`。
- `role/defined|deprecated`、`role_assignment/nominated|activated|suspended|resumed|ended`。
- `mandate/issued|suspended|resumed|revoked|expired`。
- `policy/evaluated`（每个实际命令必须能关联求值输入摘要、命中规则和结果；高频dry-run可只保留采样，deny/require_approval全量保留，具体采样为工程细节）。

### 23.5 P0前端

- 中央总览：Root状态、中央Committee、当前Root revision、保留事项只读摘要。
- 委员会详情：基本信息、Charter revisions、父子关系、成员与职务、历史。
- 委员详情：执行配置链接、跨组织Membership/Role、状态与有效任期。
- 根管理专用页：SovereignDirective创建与确认，不和普通委员聊天输入混用。
- Mandate/Policy页：授权范围、期限、撤销与dry-run求值结果及reason。

### 23.6 P0测试与验收

1. Root只能bootstrap一次；崩溃重放不重复Principal/Committee。
2. 用户不需要AI Member即可担任总委员长；中央协调Agent无法复用root Principal。
3. 中央不能通过自身Decision修改Root Charter；下级不能越权；grantor不能授予自己没有的权限。
4. 同一Member在两个Committee的Role/权限不串；一个Role suspended不影响另一个组织。
5. Member suspended派生全部任职失效，Membership suspended只影响一个Committee。
6. 唯一父级、关系成环、唯一委员长、任期重叠均被拒绝。
7. 多Persistence实例同时写同一聚合，sequence连续、eventId幂等、expectedRevision冲突明确。
8. 旧Owner不能写；中间损坏阻断、尾部显式备份修复、Projection重建一致。
9. 组织授权与现有工具权限分别拒绝的用例均通过，任一require_approval不会误放行。
10. 真实`member.json`不被修改，现有真实委员均不被自动任命为中央创始成员。

### 23.7 P0迁移方案

1. 新Org目录只在显式bootstrap后创建；默认不影响现有面板和Run。
2. 提供只读dry-run：列出现有memberId、persona引用、model/MCP配置引用及拟映射Principal，不写member.json。
3. 用户逐条选择创始Member和中央Membership；不批量默认全部加入。
4. 生成映射报告和expected changes，再执行一次性非破坏性导入；原member.json保持执行配置事实源。
5. 旧`role=central`仅标legacy，不迁移为组织Role；旧workspaces不迁移为组织权限。
6. 对已成为正式Member的记录，新组织流程禁止物理删除；旧删除API仅为legacy/test数据保留，后续单独提出弃用ADR。
7. 回滚只停用Org功能，不删除Org历史，不恢复成两套member.json；再次启用可继续原日志。

## 24. P1-A：最小可运行会议系统

### 24.1 模块与数据

| 模块 | 数据/职责 |
|---|---|
| `org/meeting/domain` | Meeting、Participant、Agenda/Item、Opinion、Proposal、VotingRound/Vote、Decision、Minutes、ProcedureRuling及状态机 |
| `org/meeting/store` | Meeting/Proposal/Decision各自Event Log与Projection，复用Org Mutation |
| `org/meeting/service` | 召集、参与确认、材料、独立准备、审议、quorum/tally、Decision生效、Minutes |
| `org/meeting/saga` | Meeting→Decision→Task effect、通知与恢复 |
| `org/work/minimal` | Task planned、Delegation offered/accepted/declined、Commitment active；无复杂资源调度 |
| `org/integration/work-request` | 将prepare/review/vote/minutes候选工作映射到现有RunAdmission |
| `server/org-meeting-api` | 受信会议命令与查询 |
| `public/org-meeting` | 会议列表、详情、议程、意见、投票、Decision、Minutes |

核心快照字段：

- Meeting：`form/purpose/scope/mode/effect/lifecycle/phase/rulesSnapshot/participantSnapshot/materialManifest/prepareUntil/reviewUntil/voteCloseAt`。
- VotingRound：`roundId,proposalId,proposalRevision,proposalHash,eligibleSnapshot,quorumRule,thresholdRule,openAt,closeAt,status,tally`。
- Decision：`originType=meeting,originId,committeeId,authoritySnapshot,bodyArtifactId,status,effectiveAt,effectIds`。
- Minutes：`minutesId,meetingId,artifactId,revision,status,issuedBy,issuedAt,amendsId`。
- WorkRequest：`workRequestId,memberId,purpose,meetingId,participantId,inputArtifactRefs,allowedCapabilities,idempotencyKey,runId,status`。

### 24.2 P1-A API

| API | 用途 |
|---|---|
| `POST /api/org/meetings` | 创建并called；校验convoke与规则 |
| `POST /api/org/meetings/:id/participants/:pid/confirm` | 参会确认/回避声明 |
| `POST /api/org/meetings/:id/materials` | 提交/更新材料版本 |
| `POST /api/org/meetings/:id/agenda/revisions` | 形成/采纳议程 |
| `POST /api/org/meetings/:id/opinions` | 提交独立/审议意见，绑定Run/Artifact |
| `POST /api/org/proposals` | 创建/修订Proposal |
| `POST /api/org/meetings/:id/voting-rounds` | 开启round并冻结资格/Proposal hash |
| `POST /api/org/voting-rounds/:id/votes` | 投票/截止前改票 |
| `POST /api/org/voting-rounds/:id/close` | 到时/全员投票后关闭并tally |
| `POST /api/org/decisions/:id/approve` | 所需上级/用户Approval |
| `POST /api/org/meetings/:id/adjourn` | 议事结束 |
| `POST /api/org/meetings/:id/minutes/draft` | 生成Minutes草稿 |
| `POST /api/org/meetings/:id/minutes/issue` | 签发Minutes |
| `POST /api/org/meetings/:id/suspend|resume` | 休会/复会及时间修订 |
| `POST /api/org/delegations/:id/accept|decline` | 接受/拒绝任务，形成或不形成Commitment |
| `GET /api/org/meetings/:id?view=record|minutes|decision|effects` | 分权限读取四层记录 |

### 24.3 P1-A事件

`meeting/called|participant_confirmed|material_attached|agenda_adopted|started|opinion_submitted|proposal_revised|voting_round_opened|vote_cast|voting_round_closed|voting_tallied|decision_recorded|decision_effective|adjourned|minutes_drafted|minutes_issued|suspended|resumed|closed|procedure_ruled|effect_requested|effect_completed|effect_failed`。

每个effect使用`effectId=sourceEventId:effectType:index`幂等；投票key为`roundId:participantId`（改票使用独立command ID＋previousVoteId），任务effect为`decisionId:taskSpecHash`。

### 24.4 P1-A前端

- 会议中心按phase过滤：待确认、待准备、审议中、投票中、待批准、待Minutes、已归档。
- 会议详情分「程序时间线／议程与材料／独立意见／Proposal与Votes／Decision与效果／Minutes」六区。
- 每位Participant明确显示代表组织、Membership、Role、回避和投票资格，不能只显示名字。
- 提交按钮只在当前phase和权限允许时出现；关闭后显示真实拒绝原因，不用假成功。
- Decision页显示当前状态与生效条件；Task未接受时明确显示「尚无Commitment，未执行」。
- 根操作入口与普通会议操作完全分离。

### 24.5 P1-A测试与验收

1. 第12节默认规则形成确定性fixture：N=1/2/3/4、Q边界、绝对多数、平票、缺席和回避。
2. 召集权限、1/3联署议程、参与者资格、特邀无票、同一Principal不重复计票。
3. 独立意见先提交后公开；模型摘要不能修改原始Opinion或tally。
4. 同时提交意见不丢失，同一票并发无重复，迟到票拒绝，改票保留历史。
5. Proposal修订使旧round/approval失效；quorum不足为no_decision。
6. Decision未生效无Task；Decision生效而Task未创建可重放补建；未接受无Commitment。
7. called后通知前、Vote后tally前、Decision后effect前、Minutes签发前崩溃均可恢复。
8. Membership/Role在round中变化按快照处理，后续动作重验；可经ProcedureRuling重投。
9. Host重启不重复WorkRequest/Run，Artifact缺失或hash不一致阻断提交。
10. 本报告场景1–20全部转为集成/领域测试，至少场景2、5、7、10、11、13、14、15、17、20为真实Run或真实多实例故障测试。
11. 全部测试使用临时`MY_AGENT_HOME`、本地假模型和临时Org目录，不触碰真实member数据、真实模型或真实外部服务。
12. UI通过共享Chrome验收召集→意见→投票→Decision→Minutes；无法连接时如实标记UI未验证，不用单测替代。

### 24.6 P1-A迁移与回滚

- P0无会议历史，P1-A全部新建Org Meeting目录，不改现有Session JSONL。
- 老Session可仅作为Artifact/证据引用，不自动转成Meeting。
- 功能停用后保留Meeting/Decision历史；现有聊天与Run照常工作。
- 不做破坏性数据迁移、不将旧Goal批量转Decision、不将ChildRun批量转Delegation。

---

# 第八篇　ADR草案与最终问题清单

## 25. 架构决策记录草案

以下均为**建议ADR草案**，不代表用户已批准。

### ADR-ORG-001：Root Charter与SovereignDirective独立建模

- **背景**：中央委员会和总委员长均不能成为自身权力来源，用户直接命令也不是委员会Decision。
- **候选**：复用中央Charter／增加Root Policy字段／独立Root Charter＋Directive。
- **选择**：独立Root Charter＋SovereignDirective。
- **理由**：消除循环授权，使根修订、直接命令和会议Decision各自可追溯。
- **代价**：多两个聚合与根确认流程。
- **影响**：P0必须先于会议实施；中央只能提出修订建议。

### ADR-ORG-002：Principal统一责任主体，Member仅为计算型主体扩展

- **背景**：人、AI、外部Agent和服务需要参与，但不能都用AI配置描述。
- **候选**：全部Principal／全部Member／Principal＋HumanMember/ExternalMember继承树。
- **选择**：Principal统一，Member按internal/external agent可选扩展，不建HumanMember。
- **理由**：身份统一而执行档案不混；未来外部Agent无需推翻模型。
- **代价**：需要执行Profile引用与准入映射。
- **影响**：用户无需AI Member，MeetingService只是service Principal。

### ADR-ORG-003：RoleAssignment依赖Membership，会议局部角色另算

- **背景**：长期职务与一次会议的主持/列席不能混同。
- **候选**：所有角色都RoleAssignment／都用ParticipantRole／分长期与会议局部。
- **选择**：长期职务RoleAssignment，会议局部ParticipantRole。
- **理由**：避免临时参会变成组织任职，也避免会议角色失去权限快照。
- **代价**：两种角色视图需明确映射。
- **影响**：受邀专家可参与而无组织权力。

### ADR-ORG-004：隶属单父，指导/监督/支持/协作多关系

- **背景**：矩阵式协作需要多来源，但最终责任链不能多父含混。
- **候选**：严格树／任意多父／单父隶属＋多类型关系。
- **选择**：单父隶属＋显式关系类型；联合项目另由ProjectParty表示。
- **理由**：兼顾自治、协作与权责确定。
- **代价**：查询需按kind区分，不可只遍历一棵树。
- **影响**：跨组织冲突有明确升级路径。

### ADR-ORG-005：Charter拥有制度语义，Policy为派生执行规则

- **候选**：Charter与Policy各自手写／只留Charter文本／只留Policy代码。
- **选择**：Charter/Root Charter为权威，PolicyRevision带sourceRevision派生。
- **理由**：避免制度文本与执行代码漂移，同时保持代码可执行。
- **代价**：需要编译与一致性测试。
- **影响**：修改Policy必须回到合法章程修订，不允许运行中暗改。

### ADR-ORG-006：组织权限与执行权限AND求值

- **候选**：组织权限覆盖工具权限／工具权限覆盖组织权限／两者AND。
- **选择**：任一deny拒绝，任一require_approval进入审批，两者均allow才执行。
- **理由**：会议通过不等于工具安全，工具批准不等于组织授权。
- **代价**：错误解释和UI需展示两套原因。
- **影响**：复用现有permissions/MCP/Action Policy，不重写。

### ADR-ORG-007：Meeting用维度模型与独立聚合

- **候选**：单一会议类型枚举／一个大Session／维度模型＋独立聚合。
- **选择**：form/purpose/scope/mode＋effect，Meeting独立，委员Run独立。
- **理由**：避免类型爆炸、聊天冒充会议和状态无法恢复。
- **代价**：需要Participant/WorkRequest映射。
- **影响**：同步/异步、联席可在同一合同上扩展。

### ADR-ORG-008：lifecycle＋phase，程序错误用ProcedureRuling

- **候选**：所有步骤一个status／只记录日志／双字段＋程序裁定。
- **选择**：lifecycle＋phase＋ProcedureRuling。
- **理由**：恢复点准确，纠错不覆盖历史。
- **代价**：状态查询稍复杂。
- **影响**：资格错误、错误round和复议可确定处理。

### ADR-ORG-009：Delegation协商与Commitment执行责任分离

- **候选**：合并委托与承诺／两者都保存完整状态／分协商与执行。
- **选择**：Delegation负责offer/accept/decline等，accepted后Commitment负责执行与验收前责任。
- **理由**：消除状态冲突，未接受不伪造承诺。
- **代价**：多一个聚合和accepted关联。
- **影响**：拒绝、失联、改派和争用有确定语义。

### ADR-ORG-010：Evidence、AcceptanceRecord与Memory分层

- **候选**：有Artifact即完成／Evidence即验收／Memory即事实／三者分开。
- **选择**：Evidence证明，AcceptanceRecord由有权者验收，Memory为授权派生检索。
- **理由**：防止模型自称完成、证据被误当验收、检索结果被当事实。
- **代价**：需验收流程与Reviewer权限。
- **影响**：Task completed必须满足验收合同。

### ADR-ORG-011：独立Org Event Store＋集中Organization Service写入口

- **候选**：复用Run Store／所有Host直接写／独立Org Store＋集中服务。
- **选择**：新建Org Store，复用锁/append/fsync/原子写/Mutation模式；Organization Service集中写。
- **理由**：Run合同不适用组织事件，集中写降低攻击面和锁竞争。
- **代价**：需新Reducer与Owner fencing，不能共享Run Projection。
- **影响**：委员Host只提交候选命令，组织崩溃可独立恢复。

### ADR-ORG-012：P1-A先异步单委员会记名决策会

- **候选**：同步群聊／完整会议全套／异步单委员会最小闭环。
- **选择**：单委员会异步决策会，公开记名、2/3quorum、绝对多数、24小时阶段。
- **理由**：最符合Durable Run，能先验证权限、计票、恢复与责任链，成本较低。
- **代价**：同步/联席后置；默认参数需用户批准和复盘。
- **影响**：不做第二套群聊运行时。

### ADR-ORG-013：信任与绩效不参与自动授权

- **候选**：信誉自动升降权限／信任只作参考／完全不用绩效。
- **选择**：信任/绩效只作任务匹配和评审参考，正式授权只能经Role/Mandate/Decision。
- **理由**：防止评分操纵和治理权漂移，保留问责。
- **代价**：需要人工或组织程序确认晋升。
- **影响**：能力成长可记录，但不能绕过宪制。

## 26. 最终问题清单

### 26.1 必须由用户决定的根本问题

1. 是否确认当前只有一位root人类Principal，以及本机/远程分别采用何种认证与根命令二次确认方式。
2. 中央委员会创始Member名单；不确认就不能安全迁移现有委员。
3. 是否采纳第5.4节根保留事项清单，哪些事项可授予中央或总委员长。
4. 总委员长是否有普通一票、是否允许平票裁决、是否允许单独作特定Decision；本报告建议只有普通一票、无当然裁决票。
5. 是否采纳P1-A的2/3quorum、绝对多数、24小时阶段和1/3联署议程默认值；不批准则实施只能使用显式测试配置，不能称为正式中央制度。
6. 中央设立普通专业委员会、任命下级委员长、撤销下级决议的授权边界。
7. 历史记录永久保护的范围，以及合法合规需要删除时的例外程序。
8. 重大外部行动、独立审核强度和紧急根停止的使用边界。

### 26.2 可以由中央委员会提出建议的问题

- 各类委员会的默认Charter模板、Role目录和专业审核要求。
- 联席会议的效力模式、代表资格和共同项目验收规则。
- 跨组织资源优先级、通用MemoryGrant/脱敏标准、离任历史访问建议。
- 信任/绩效评估指标和授权申请参考标准，但不能自动变成权限。
- P1-A运行后的quorum、缺席与时间窗口复盘修订建议。

### 26.3 可以由各委员会自行制定的问题

- 会议频率、材料模板、审议轮次、专业证据格式、秘书与评审分工。
- 在上位约束内的具体quorum/threshold、异步窗口、回避和复议程序。
- 项目内部Task拆分、AcceptanceCriteria、Reviewer选择和资源申请。
- 专业小组设置、内部知识共享与Procedure Memory维护方式。

### 26.4 可以交由工程实现阶段确定的技术细节

- 具体文件路径、模块文件命名、ID前缀、索引分片、Projection缓存与压缩策略。
- 锁等待、重试退避、批量重建、备份周期和性能测量方法。
- API错误码文本、查询分页、前端组件与CSS、无障碍和响应式布局。
- 测试fixture、故障注入方式、CI并发设置和性能基准。
- canonicalization的版本升级、Org Schema版本迁移器与兼容读取方式。

这样用户只需集中决定根制度和少量默认值，不需要反复确认每个工程细节。

---

## 27. 最终结论与实施前门槛

本轮没有推翻第一轮，而是把它收敛为以下可验证体系：

- **权力有根**：Root Charter＋SovereignDirective，中央不能自我扩权，总委员长不能授予自己没有的权限。
- **主体有别**：Principal/Member/Membership/RoleAssignment各管一件事，跨组织身份不复制、不串联。
- **组织有界**：隶属单父、多关系协作，中央统一协调而下级保持真实自治。
- **会议有序**：独立Meeting＋维度分类＋确定性程序，普通协作不被形式化，正式会议不降级为聊天。
- **责任有链**：Decision→Task→Delegation→Commitment→Run→Artifact/Evidence→AcceptanceRecord→Memory，任何一步都不伪造下一步。
- **工程可落地**：复用现有执行内核与耐久机制，独立Org Store和集中Organization Service，P0与P1-A均有明确模块、API、事件、迁移和验收。

**正式实施前的唯一正确起点仍是P0。**如果Root Charter、创始成员和根保留事项尚未由用户确认，可以先写纯领域、存储与测试配置，但不能把测试默认值当成用户已经批准的中央宪制，也不能开始迁移真实委员。

---

# 附录A　当前代码证据索引

- `kernel/lockfile.mjs`：本地文件锁、owner token、PID存活、原子回收与释放；注释明确不是分布式锁。
- `kernel/runtime/fs-atomic.mjs`：tmp→fsync→rename与Windows目录fsync限制。
- `kernel/runtime/run-mutation.mjs`：锁内读取最新Event Log、重建Projection、校验后append＋fsync；锁内禁止外部调用。
- `kernel/runtime/event-store.mjs`：Run专用路径、member/session/run事件合同、尾部与中间损坏分类。
- `kernel/runtime/run-admission.mjs`、`host-service.mjs`、`session-actor.mjs`：现有WorkRequest可复用的准入与FIFO执行底座。
- `kernel/runtime/child-run-manager.mjs`：独立子Run但继承同一memberId，不是跨委员Commitment。
- `kernel/runtime/action-policy.mjs`：canonical JSON、Action参数指纹、allow/deny/require_approval及恢复前校验。
- `kernel/runtime/approval-manager.mjs`：Run Mutation内的Approval创建、决策、失效和文件/事件一致性。
- `kernel/permissions.mjs`、`kernel/mcp/policy.mjs`：执行档、MCP白名单与本地信任，不含组织权限。
- `server/api.mjs:168-188`：`trustedActor`只提供连接主体，不是组织Role认证。
- `server/events.mjs`：UI SSE，不是持久组织事件总线。

# 附录B　外部一手资料沿用

本轮没有新增依赖外部框架的结论，主要使用第一轮已核对的一手资料作为方法约束：

1. NIST RBAC背景与角色—权限分离：<https://csrc.nist.gov/projects/role-based-access-control>（归档项目页，含INCITS 359-2012背景）。
2. NIST SP 800-162 ABAC：<https://csrc.nist.gov/pubs/sp/800/162/upd2/final>（主体、对象、操作和环境属性求值；2014，2019更新）。
3. Microsoft Event Sourcing Pattern：<https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing>（Event Log、Projection、乐观并发及复杂度边界）。
4. AWS Transactional Outbox：<https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html>（双写风险、至少一次与幂等、Saga）。
5. Microsoft DDD领域分析：<https://learn.microsoft.com/en-us/azure/architecture/microservices/model/domain-analysis>（Bounded Context与统一语言）。
6. Erlang/OTP supervisor：<https://www.erlang.org/doc/apps/stdlib/supervisor.html>（故障隔离与重启强度；不等于组织层级）。
7. A2A Protocol Specification：<https://a2a-protocol.org/latest/specification/>（外部Agent、Task、Artifact与授权边界；留待P3）。
8. Robert’s Rules of Order官方网站：<https://www.robertsrules.com/>（议事程序参考；具体规则仍以本组织Root/Charter为准）。
