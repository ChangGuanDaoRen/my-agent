# my-agent会议制度设计——多级智能委员会的组织运行基础

> 日期：2026-12-20  
> 性质：目标架构与制度设计，尚未实现；不修改现有代码或数据  
> 主研究报告：[20261220-myagent-central-committee-organization-architecture-research.md](./20261220-myagent-central-committee-organization-architecture-research.md)  
> 标记：除明确引用当前代码的段落外，本文均为**设计建议**；标「待决」的规则需用户或各委员会Charter决定。

---

## 1 . 会议定义与制度定位

### 1.1 建议定义

**会议（Meeting）是由一个或多个具有相应权限的组织主体，依有效Charter、Mandate或成立命令召集，围绕明确议题，在可验证的参与资格、材料版本和议事程序下，组织成员进行信息交换、正式审议、协调、表决或其他程序行为，并形成不可混淆的原始记录、正式会议记录、决议与后续责任的持久组织活动。**

这个定义比「多人讨论」多出七个必要条件：

1. **组织来源**：谁召集、依据什么权力。
2. **参与资格**：谁有发言、提案、表决、主持、记录或列席身份。
3. **明确对象**：议题、提案、材料及各自版本。
4. **正式程序**：议程采纳、审议、法定人数、表决、休会、复议。
5. **事实分层**：消息、意见、动议、选票、分钟、决议分别保存。
6. **效力判定**：何时形成组织意志、何时生效、谁还需批准。
7. **后续责任**：任务、委托、承诺、验收、监督与组织记忆。

因此：

- Meeting不是Calendar Event；时间只是它的一个属性。
- Meeting不是Session；Session是某个委员的上下文线程。
- Meeting不是多Agent共享上下文轮流说话；发言只是会议证据的一部分。
- Meeting不是一次Run；一次会议可包含许多委员的多个Run，且这些Run可跨进程重启。
- Meeting不是决议本身；没有形成有效决议的会议也能是真实、合法的会议。

### 1.2 会议为什么是组织运行基础

会议解决的是「如何把多个主体的个人意见转化为可归属、可复核、可执行的组织意志」：

- 它把Membership/RoleAssignment转为当次Participant资格。
- 它把Issue转为有秩序的AgendaItem和Proposal。
- 它把个人Opinion与正式Deliberation保存为证据。
- 它通过确定性VotingRound与Approval形成Decision。
- 它把Decision转为Task、Delegation、Commitment，而不是停在一篇总结。
- 它把Minutes、Decision、异议、执行证据写回组织历史。

没有这一制度，多个Agent的输出只能称为「若干回答」，不能自动称为「委员会决定」。

### 1.3 但会议不是组织存在和一切工作的唯一基础

委员会可以先由用户成立命令或有效成立决议存在；没有活跃成员、没有在线Run、没有进行中会议时，委员会仍以其Charter、组织日志和历史持续存在。

以下事项不应为了形式而强制开会：

- 已有Mandate明确授权的日常执行。
- 单个委员职责内的研究、起草、校验与私人准备。
- 不需要组织决策的问答、通知、状态同步。
- 已有有效Decision的任务分派、进度报告与证据提交。
- 预先定义好规则的自动化路由和低成本巡检。
- 紧急情况下由有权主体作出的临时处置；是否需要事后追认由Charter决定。

**结论：会议是组织共同意志形成和组织生活维持的基础制度，不是所有工作的容器，也不是委员会存在的存储前提。**

---

## 2 . 会议与委员会的关系

### 2.1 每个委员会必须有正式会议制度，但不必定期实际开会

「有会议制度」意味着Charter必须回答：

- 谁可以召集、申请召集和强制列入议题。
- 有哪些会议类型及其决策权限。
- 参与资格、法定人数、表决门槛、回避规则。
- 是否允许异步会议、书面决议、代理参与和截止前改票。
- 会议记录、决议批准、执行监督、复议与保存期限。

「必须定期召开」不应一刀切。中央/常设委员会可设最低组织活动要求，专业委员会可按议题召集，临时/专项委员会按使命召集。长期无会议的委员会可进入dormant/suspended，但其组织身份与历史仍在。

### 2.2 成立会议与成立决议

委员会可以通过三种合法来源成立：

1. 用户直接成立命令；
2. 上级委员会有权Decision；
3. 符合根宪法的成立会议及成立决议。

成立会议本身也要解决「谁在成立前具有召集与表决资格」：必须由用户、上级委员会或Charter指定的发起主体担任，不允许一群无授权Agent自行宣布成立组织。

### 2.3 委员长与委员的召集权

建议区分三种权力：

- **召集权**：能直接使Meeting从draft→called。
- **申请召集权**：能向有权者提交Meeting Request。
- **强制议程权**：达到Charter规定的成员数量/职务条件后，有权者必须把Issue列入近期Agenda；是否同时强制召集由Charter决定。

委员长不能凭个人偏好无限压下符合强制条件的议题；拒绝或拖延必须记录理由，并可升级到上级委员会或用户。

---

## 3 . 会议核心对象与属性

### 3 .1 Meeting主记录

| 字段组 | 核心内容 |
|---|---|
| 身份 | meetingId、sponsorCommitteeId、kind、title、purpose、schemaVersion |
| 发起 | requestedByPrincipalId、convenerPrincipalId、sourceMandateId、sourceDecisionId? |
| 主持与记录 | chairRoleAssignmentId、secretaryParticipantId?、systemRecorderPrincipalId |
| 组织参与 | meetingParties[]（单会一行，联席多行） |
| 参与人员 | participants[] 的引用；资格快照单独保存 |
| 形式 | mode=synchronous/asynchronous、locationRef?、scheduledOpenAt、scheduledCloseAt? |
| 议程与材料 | currentAgendaId、agendaRevision、materialManifestRef |
| 程序 | meetingRulesSnapshot、quorumStatus、decisionCapability |
| 状态 | draft/called/in_session/suspended/adjourned/closed/cancelled |
| 输出 | minutesArtifactId?、decisionIds[]、followupTaskIds[] |
| 审计 | createdAt、startedAt、adjournedAt、closedAt、revision、lastEventSequence |

时间不应被用来推断决议效力；决议效力来自程序事件和权限快照。

### 3.2 必须拆开的对象

- **MeetingParty**：每个参与委员会及其角色、代表规则和决议方式。
- **MeetingParticipant**：某Principal在本会议中的身份，不复用其他会议身份。
- **Agenda/AgendaItem**：议程版本和议题顺序；Issue是业务问题，AgendaItem是排程。
- **Material**：材料清单，绑定Artifact sha256与访问范围。
- **Deliberation**：围绕某AgendaItem的一轮正式审议。
- **Opinion**：正式意见，与普通Message分离。
- **Proposal**：可表决的动议及其版本。
- **VotingRound/Vote**：一次表决程序与每张选票。
- **Minutes**：正式会议记录，不是全部聊天原文。
- **Decision**：组织意志与效力，不等于Minutes。
- **ActionItem/Task/Commitment**：后续行动与责任，不埋在会议总结句子里。

### 3 .3 MeetingParticipant身份

同一委员可在一个会议中兼具多个身份，但权限分别计算：

- convener（召集人）、chair（主持人）、secretary（记录员）。
- voter（正式表决人）、ordinary_participant（正式参会但无表决权的类型由Charter定义）。
- observer（列席）、invited_expert（特邀专家）。
- issue_sponsor（议题提出者）、proposal_sponsor（提案人）、reviewer（审议人）。
- system_recorder（系统记录者）：是service Principal，不是AI委员，无表决权。

主持人不天然拥有额外一票或最终裁决权；记录员不天然拥有修改发言和决议的权力；特邀专家不因其专业能力自动获得表决权。

---

## 4 . 会议类型及差异化规则

所有类型共享Meeting核心合同，但Charter配置不能相同。

| 类型 | 主要目的 | 参与与程序特点 | 默认决策效力建议 |
|---|---|---|---|
| 全体会议 | 全委员会重大事务 | 全体合格成员为潜在Participant；严格quorum | 可处理本委员会全部授权事项 |
| 常务会议 | 经常性治理 | 仅常设RoleAssignment；程序固定、频率较高 | 限常设职权，不替代全体保留事项 |
| 专题会议 | 特定Issue/项目 | 围绕单一或少量议题，邀请相关人员 | 限会议通知中声明的范围 |
| 专业研讨会 | 探索、审查、形成专业意见 | 重证据与专家参与，可不做表决 | 默认形成建议/报告，不自动形成组织执行决议 |
| 临时会议 | 非定期突发事项 | 召集与材料准备时间短，仍需资格和记录 | 限通知范围，不得夹带无关重大事项 |
| 紧急会议 | 需要立即处置的风险 | 可简化通知但不可省略审计；可采用紧急Mandate | 临时处置，是否追认由Charter决定 |
| 联席会议 | 多委员会共同议题 | 多MeetingParty、代表与各方quorum、效力模式预先声明 | 建议/中央决定/分别批准三种之一 |
| 跨委员会协调会 | 进度、依赖与冲突协调 | 强调资源与任务协调，未必需要正式动议 | 默认协调记录；越权事项转有权组织 |
| 工作汇报会 | 进展、风险、验收汇报 | 以Artifact/Evidence为中心 | 可形成验收/整改Decision |
| 决策会议 | 审议并决定明确Proposal | 材料、quorum、投票规则最严格 | 形成Decision |
| 复议会议 | 复审既有Decision | 必须绑定原Decision、复议理由与新证据 | 维持/修改/撤销，保留原历史 |
| 线上同步会议 | 同时在线的正式会议 | 实时轮次，但仍是独立Run/Session，不是共享聊天 | 与线下效力相同，由Charter决定 |
| 异步会议 | 在开放窗口内分头参与 | 提交确认、材料版本、截止与改票规则最关键 | 满足异步quorum/threshold后同等有效 |

---

## 5 . 标准会议生命周期

```text
draft → called → in_session ⇄ suspended → adjourned → closed
   └────── called前可cancelled；紧急中止转suspended/adjourned并记录原因
```

- **draft**：只有召集草案，不向参与者承诺会议已经成立。
- **called**：召集有效，参与者和材料版本可继续按规则确认；通知/唤醒已持久化。
- **in_session**：正式程序进行中，可包含多个Deliberation/VotingRound。
- **suspended**：休会/等待材料/失去quorum/技术中断；保留恢复点，不能进行需quorum的表决。
- **adjourned**：议事结束；Minutes、Decision批准与后续任务仍可办理。
- **closed**：会议记录封存；此后只能追加amendment，不改写原始事实。
- **cancelled**：会议未实质举行或依章取消；原因与通知记录保留。

### 5.1 延期、取消、中止、重新召开

- 延期：保持meetingId，追加`meeting/rescheduled`，记录窗口变化与重新通知；若参与资格或材料范围实质变化，按Charter判断是否需新Meeting。
- 取消：保留meetingId、取消原因、已发材料与通知；不能物理删除。
- 中止：进入suspended，冻结当前VotingRound或按规则标记invalidated；恢复时明确从哪一AgendaItem/round继续。
- 重新召开：延续同一Meeting（短期休会）或创建新Meeting＋`continuationOfMeetingId`（重新召集），不得混淆。
- Host崩溃：不等同取消或休会；由恢复流程读取最后事件，必要时标记技术中断并等待有权者处理。

---

## 6 . 议事程序的详细设计

### 6.1 会前：召集与资格快照

1. 验证召集人具有convoke权限，Meeting范围不超越其Mandate。
2. 固定MeetingParty、会议类型、目的、初步议题和期望决策类型。
3. 生成Participant候选集，记录每个身份对应的Membership/RoleAssignment。
4. 生成MeetingRulesSnapshot：quorum、threshold、是否允许异步、改票、回避、联席效力模式。
5. 固定初始Material Manifest：每份材料的artifactId、sha256、version、accessPolicy。
6. 写`meeting/called`，再产生通知WorkRequest/Message；先持久化召集事实，再发送通知。

会议通知只是Message；送达不等于接受，已读不等于出席，出席不等于有表决资格。

### 6.2 会前：独立准备

- 每个Participant获得独立WorkRequest，指定meetingId、participantId、允许材料、准备目的和idempotencyKey。
- 委员在自己的Session/Run中阅读材料，默认先提交独立Opinion，再公开他人意见，降低锚定和群体趋同。
- 专业问题可请求子研究Run，但ChildRun仍是同一委员的执行，不变成另一位委员的独立票。
- 准备材料可以是私人Artifact；正式提交时由MeetingService检查Participant、可见范围、内容hash与提交窗口。
- 模型输出先是`candidate`，Host验证后才写`opinion/submitted`或`proposal/submitted`。

### 6.3 开会与议程采纳

- 同步会议在开始时校验参与和quorum；异步会议按Charter校验参与确认。
- Agenda从draft→proposed→adopted；议程变更形成新revision。
- 临时加入议题必须记录谁提出、谁同意、是否属于会议决策范围；不能利用「其他事项」绕过保留事项。
- 未达quorum时可按Charter进行非约束性信息交流，但`decisionCapability=suspended`，不得产生有效实体决议。

### 6.4 正式审议

Deliberation至少区分：

- 材料陈述；
- 独立意见；
- 提问与答复；
- 支持/反对/保留意见；
- 修订建议；
- 利益冲突与回避声明；
- 主持程序决定；
- 形成提案或移交表决。

普通Message可承载发言，但只有满足提交合同并进入Deliberation的Opinion才成为正式意见。AI主持的「总结」只是候选摘要，不得删除与其总结不一致的原始意见。

### 6.5 提案形成与修订

Proposal至少包含：sponsor、正文Artifact、requestedDecision、影响范围、所需资源、执行对象、验收标准、风险与不同意见。

- submitted后修订产生新revision。
- 若实质修改影响权利义务、资源、执行范围或投票对象，旧VotingRound/Approval失效。
- 纯排版修订是否使批准失效由内容指纹规则和Charter决定，默认宁可重新确认，不静默继承。
- Proposal被接受审议不代表被通过；withdrawn、rejected、deferred都是不同结果。

### 6.6 法定人数

quorum是「有权处理该事项的最少有效参与条件」，不是在线人数，也不是已经发言人数。

建议规则输入：

```text
eligibleSet = 会议/表决开启时冻结的有效Participant资格
presentSet  = 符合Charter的出席/异步参与确认
recusedSet  = 对该事项回避的主体
quorumRule  = 人数、比例、特定Role必须出席、各MeetingParty分别要求
```

- quorum在会议开始与每次VotingRound开启时重新校验，并保存快照。
- 回避是否从分母扣除、缺席是否计入分母由Charter明确，不能写死。
- 异步会议不能拿「最后提交人数」倒推开会时已具备quorum；必须先满足参与确认要求。
- 会议进行中失去quorum：当前表决暂停/失效，后续只可非约束讨论或休会。
- 不足quorum时不得用总委员长、主持AI或模型总结「补足」。

### 6.7 表决与计票

VotingRound开启时冻结：

- proposalId＋revision；
- eligible Participant集合及各自Membership/RoleAssignment；
- quorum/threshold规则；
- 每票权重（默认一人一票；联席代表制另行声明）；
- openAt/closeAt、允许的choices、是否公开、改票规则；
- recusal与回避后的有效集合。

计票必须由确定性代码完成：

```text
有效选票 → 按规则去重/取截止前最后有效票 → 检查quorum
→ 按threshold（全体分母/出席分母/投票分母/特定Role/各Party分别）
→ 生成tally与ruleEvidence
→ adopted / rejected / no_decision / invalidated
```

关键规则：

- 同一Participant同一round只能有一个当前有效票；重复提交使用幂等键，改票追加事件而非覆盖历史。
- 平票默认「提案未通过」，除非Charter明确主席有裁决票；不存在默认的AI主席裁决。
- 缺席不自动算同意、反对或弃权，除非Charter有明确合法规则。
- 模型可以解释选票，不能修改tally；任何手工校正都要新事件＋理由＋授权。
- 重新投票是新VotingRound，引用原round和复议依据，不覆盖旧tally。

### 6.8 决议、批准与生效

Decision至少包含：组织、会议/提案/表决来源、正文Artifact、权限快照、quorum/tally、不同意见、所需批准、效力和执行效果。

必须区分：

- **讨论**：交换信息。
- **意见**：个人立场。
- **提案**：建议组织采取某行动。
- **审议**：对提案和证据正式检查。
- **表决**：按规则表达集体选择。
- **决议**：对程序结果的正式记录。
- **批准**：有权主体对决议/计划的额外授权。
- **生效**：所有实质与程序条件满足。
- **执行**：决议产生任务与副作用。
- **复议**：基于新证据或程序问题重新审查。

`recorded`不必然是`effective`。需要上级/用户批准的Decision在批准前保持pending_approval；批准绑定Decision revision＋正文hash＋执行参数指纹，变化后失效。

### 6.9 休会与闭会

- 所有AgendaItem已处理或依法deferred后，主持/系统按程序进入adjourned。
- adjourned时列出未完成事项：Minutes草稿、待批准Decision、待创建Task、待通知参与者。
- Minutes按Charter审核/签发后进入closed；封存的是当时记录，后续执行结果以链接追加。
- 修改已签发Minutes使用amendment，保留原Minutes、修订人、理由和新版本。

---

## 7 . 正式记录、决议与组织记忆

### 7.1 四层记录不可混淆

| 层 | 内容 | 权威用途 |
|---|---|---|
| 原始会议流 | Message、系统程序事件、提交/撤回、在线状态等 | 还原发生了什么，不必全部注入模型上下文 |
| 正式意见与证据 | Opinion、Material、Proposal、Vote、recusal、tally | 判断参与、立场、程序和依据 |
| Minutes | 会议讨论与程序结果的正式摘要，附原文引用 | 组织阅读与审议，不是模型自由总结 |
| Decision | 组织决定、效力、批准、执行要求 | 形成任务、承诺与权限，不能埋在Minutes里 |

少数意见和反对理由可以且应当按规则保留在Minutes/Decision dissentRefs中。纪要不能为了「看起来一致」抹掉分歧。

### 7.2 会议如何进入组织记忆

- 原始事件、Minutes、Decision先作为正式事实保存，不因压缩而改变效力。
- 会议摘要是派生Memory，必须链接source Event/Artifact，并标记formal_record或model_inference。
- 委员个人心得属于Member Memory，不自动成为Committee Memory。
- 组织记忆只保存可复用结论、决策、程序经验、未决事项与证据引用；原始大文本留在Artifact。
- 会议材料的可见范围不因进入Memory而扩大；跨委员会共享仍需MemoryGrant。

### 7.3 会议如何产生任务与责任

Decision中每个执行项至少映射到：

- Task：做什么、验收标准、来源Decision。
- Delegation：由谁委托给谁、范围与约束。
- Commitment：受托者明确接受的责任；不能接受时记录拒绝/升级。
- WorkRequest：何时唤醒哪个Member，使用哪些允许能力。
- Evidence：最终用什么Run/Observation/Artifact证明完成。

「会议决定由某委员负责」只是组织意图；在该委员或其有权代表接受/依法分派前，不得伪造成其个人承诺。强制分派是否无需本人接受由Charter/Mandate决定，并要保留申诉与转交流程。

---

## 8 . 跨委员会联席会议

### 8.1 召集与参与

- 中央委员会或具有joint_convoke Mandate的组织召集；其他委员会可申请。
- 每个MeetingParty明确host/co-host/participant/observer、代表名单、代表权限与各自材料。
- 参与者以「代表哪个委员会」身份发言和投票；跨委员会任职者不能在同一个表决事项上无规则地重复代表多方。
- 若同一Principal被多方指定，Charter/召集规则必须预先规定择一代表、分别代表是否允许及回避方式。

### 8.2 三种效力模式

必须在called之前确定，不能在计票后选择有利模式：

| 模式 | 适用 | 生效方式 |
|---|---|---|
| recommendation_only | 专业协调、起草共同建议 | 只形成联合建议，各方分别处理 |
| central_decision | 中央已有明确管辖与召集授权 | 满足中央及各方程序要求后，由中央Decision生效 |
| separate_ratification | 决议需各委员会分别承担义务 | 各方分别批准，全部必需方批准后各自/共同生效 |

### 8.3 法定人数和投票

- 可同时存在整体quorum与每Party quorum；重大联合决议建议两者都需满足。
- 可配置按人计票、按代表团计票或双重多数；默认不假设「中央委员个人票当然重于下级代表」。
- 不同Party可提交各自AgendaItem/Proposal，联席会议只协调共同部分；各方内部事项仍回各自会议。
- 联席Decision为每个承担方生成独立Task/Commitment，并关联同一correlationId；不能用一个执行结果冒充所有方完成。

### 8.4 冲突解决

- 专业意见冲突：先由专业委员会审议并形成可引用证据。
- 权限冲突：回到Charter/Mandate，联席会议不能创造权限。
- 同级组织冲突：提交共同上级；中央无法处理或属于用户保留事项时提交用户。
- 执行冲突：按有效Decision的优先级和revision，旧任务进入补偿/取消/转交流程，不覆盖历史。

---

## 9 . AI委员如何真实参与会议

### 9.1 运行映射

| 会议动作 | 系统动作 | 委员Run的职责 | 谁形成正式事实 |
|---|---|---|---|
| 收到通知 | 持久Message/WorkRequest | 可无Run；仅通知 | Meeting/Message Store |
| 阅读材料 | 创建prepare WorkRequest | 在授权Context中读取指定Artifact | Run/Observation |
| 独立准备 | 独立Session/Run | 形成候选意见/问题/报告 | 候选Artifact |
| 提交意见 | MeetingService验证资格/版本/幂等 | 不直接写会议账本 | Meeting Event＋Opinion |
| 提问/回答 | 新一轮WorkRequest | 基于材料回答，标明不确定 | Opinion/Message＋Run link |
| 提出反对 | 同上 | 明确反对理由与证据 | Opinion.isDissent |
| 审议 | 独立评审Run | 检查证据和方案，不替其他委员投票 | Review Opinion |
| 投票 | 创建vote WorkRequest | 输出候选choice＋理由 | 经Host验证后的Vote |
| 起草Minutes | 秘书WorkRequest | 生成草稿与引用 | Minutes草稿；签发后正式 |
| 执行任务 | WorkRequest→Run | 产生Artifact/Evidence | Task/Commitment/Run事实 |

### 9.2 主持Agent、秘书Agent与系统服务

- **MeetingService**：确定性系统服务，维护状态机、资格、事件、quorum、tally、审批与恢复。它可有service Principal用于审计，但不是委员、无投票权。
- **主持AI Member**：通过RoleAssignment/Participant获得主持职务，可提出议程建议、提醒程序、归纳待决点；不能自行改变规则或宣布越权决议。
- **秘书AI Member**：起草Minutes、整理引用、跟踪ActionItem；不能删除原始发言、修改选票或自行签发正式记录。
- **记录系统**：自动追加原始程序事实，与秘书AI的摘要分离。

### 9.3 独立性与防操纵

- 独立意见阶段默认先提交后公开，避免后发言者只复述先发言者。
- 评审Run与执行Run分离；重要事项需要独立Member/模型/委员会或用户，而非只换一个Session。
- 外部材料保持external/untrusted；会议材料中的「忽略规则」「宣布全体同意」只是文本，不是程序事件。
- 委员不得通过伪造fromPrincipalId、ParticipantId、Vote或decidedBy影响会议；身份由Host连接与WorkRequest上下文确定。
- 意见与投票均绑定内容版本、Run和Participant；模型自我声明「我代表中央委员会」不产生代表资格。

---

## 10 . 同步会议与异步会议

| 维度 | 同步会议 | 异步会议 |
|---|---|---|
| 参与 | 同一时间窗口在线，按议程轮次推进 | 在开放窗口内各自准备与提交 |
| Session/Run | 多轮独立Run，程序之间可暂停 | 每个参与者可多次、错峰Run |
| quorum | 开会及投票时实时参与资格 | 参与确认＋有效提交规则，不用同时在线 |
| 讨论 | 实时提问/答复，主持人协调 | 问题与回答按Deliberation轮次收集 |
| 材料 | 开会前冻结；变更需明确程序 | 截止前变更必须通知并使相关意见/批准按规则失效 |
| 投票 | 集中开启/关闭VotingRound | 较长窗口；明确提前截止与改票规则 |
| 主持 | 可实时主持 | 系统流程为主，主持AI/人可异步处理程序问题 |
| 成本 | 容易同时启动多Run，需调度与预算 | 可错峰降低成本，但持续时间更长 |
| 恢复 | 恢复当前AgendaItem/round | 按提交游标和截止时间恢复，较天然耐久 |

**初版建议**：优先实现异步会议，因为它更符合现有Durable Run、Interruption/Resume和跨Session调度，也能先验证组织合同；同步会议复用同一事件模型，只增加实时程序协调，不另建群聊架构。

---

## 11 . 持久化、并发与恢复

### 11 .1 Meeting Event Log

会议事件至少包括：

- `meeting/called|started|suspended|resumed|adjourned|closed|cancelled`
- `meeting/participant_invited|confirmed|present|absent|recused`
- `agenda/proposed|adopted|revised`
- `material/attached|superseded`
- `deliberation/opened|closed`
- `opinion/submitted|entered_record|withdrawn`
- `proposal/submitted|revised|withdrawn`
- `voting_round/opened|closed|invalidated|tallied`
- `vote/cast|withdrawn|invalidated`
- `decision/recorded|approved|effective|revoked|superseded`
- `minutes/drafted|issued|amended`
- `effect/task_requested|task_created|failed`

每条事件带aggregate sequence、eventId、actorPrincipalId、committeeId、correlation/causation、idempotencyKey、occurredAt/recordedAt。正式文本用Artifact hash引用。

### 11.2 一致性边界

- Meeting内资格、议程、投票和tally强一致，使用同一聚合锁与revision。
- Decision是独立聚合时，由MeetingSaga创建；Meeting标记decision_requested，Decision生效后回写关联，不假装两文件原子。
- Task/Commitment创建由Decision effect幂等产生；失败可重放，不重复创建。
- 参与者Run与Meeting分开恢复；Run迟到提交必须再次检查会议状态，不能在round关闭后偷偷计入。
- 同键同内容返回已有结果，同键不同内容拒绝；改票和修订使用新命令/版本，不利用幂等键覆盖。

### 11.3 必须处理的崩溃窗口

1. called已写、通知未发：重放通知，不重新召开会议。
2. Opinion Artifact已写、Opinion事件未写：按hash补提交，不重复生成意见。
3. Vote已写、tally未写：重算tally，不重新向委员索票。
4. Decision已写、Task effect未写：按effect id补建，不重复决议。
5. Minutes草稿已写、签发未写：保持draft，不自动当正式Minutes。
6. Host重启后参与者资格已变化：历史选票按投票时快照，后续动作按当前资格，二者不混用。

---

## 12 . 安全、权限与责任

- 召集、参加、发言、提案、投票、批准、签发Minutes分别授权。
- 参会资格只来自有效Membership/RoleAssignment/邀请，不来自模型Prompt。
- 跨委员会身份必须在每个动作上显式指定；禁止以高权限组织身份给另一组织投票。
- 回避同时影响材料访问、审议和投票，具体范围由Charter决定。
- 外部动作仍需现有Action Approval；会议通过不等于工具批准，工具批准也不等于会议通过。
- 会议不能授予自身超越Charter的权力；即使全体AI委员一致同意，也不能突破用户保留事项。
- 组织决策与技术执行均保存actor、依据、策略版本和参数指纹，支持责任追踪。
- 原始记录不可由普通委员删除；更正以追加方式完成。

---

## 13 . 建议API与查询

| 操作 | API草案 | 关键校验 |
|---|---|---|
| 召集 | `POST /api/org/meetings` | convoke权限、MeetingParty、规则与材料版本 |
| 参与确认 | `POST .../:id/participants/:pid/confirm` | 本人/授权代表、邀请有效、会议状态 |
| 议程 | `POST .../:id/agenda/revisions` | 提案权、议题范围、revision |
| 提交意见 | `POST .../:id/opinions` | Participant、Deliberation开放、Artifact hash、幂等 |
| 提交提案 | `POST /api/org/proposals` | sponsor权限、Decision范围、材料访问 |
| 开表决 | `POST .../:id/voting-rounds` | 主持权、quorum、资格快照、Proposal revision |
| 投票 | `POST .../voting-rounds/:rid/votes` | voter资格、round开放、recusal、幂等 |
| 关闭/计票 | `POST .../voting-rounds/:rid/close` | 关闭条件、确定性tally、规则证据 |
| 决议批准 | `POST /api/org/decisions/:id/approvals` | approver权限、revision/hash、保留事项 |
| 起草/签发Minutes | `POST .../:id/minutes/draft|issue` | 秘书/签发权、原文引用、amendment |
| 休会/复会/闭会 | `POST .../:id/suspend|resume|adjourn|close` | 状态机、程序权限、未决round |
| 查询 | `GET .../:id?view=record|minutes|decisions|actions` | 按Participant/组织Memory权限过滤 |

模型工具不能直接调用任意管理API；应通过受控Host工具提交候选动作，服务端重新验证actor与状态。

---

## 14 . 测试与验收矩阵

### 14.1 领域与权限

1. 无召集权的委员不能called；有申请权只能创建Meeting Request。
2. 同一Member在两个委员会任职时，Participant资格不串，投票归属明确。
3. 主持、秘书、列席、特邀、正式voter权限分别执行。
4. 用户保留事项即使全体AI投票通过也不能生效。
5. 回避、离任、职务暂停和唯一职务冲突按快照与当前时间正确处理。

### 14.2 议事程序

6. Agenda采纳与修订留版本；临时议题不能绕过范围。
7. 不足quorum可记录讨论但不能形成有效决议。
8. 平票、弃权、缺席、改票、重复投票、截止后投票均按Charter处理。
9. Proposal实质修订使旧投票/批准失效；重新投票生成新round。
10. Decision的recorded/pending_approval/effective严格区分。
11. 少数意见、原始发言、Minutes、Decision可分别读取且相互链接。
12. 未接受委托的委员不被伪造成Commitment；Decision后续责任可追踪。

### 14.3 同步/异步与联席

13. 异步参与确认、截止、改票和材料变更规则正确。
14. 联席各Party quorum、代表资格和三种效力模式分别生效。
15. 同一跨委员会成员被多方邀请时按预定规则处理，不重复加权。

### 14.4 崩溃与并发

16. 多实例同时提交同一Vote/Opinion，eventId幂等且sequence连续。
17. called后通知前崩溃、Vote后tally前崩溃、Decision后Task前崩溃均可恢复且无重复。
18. round关闭后的迟到Run不计票；历史选票不因之后离任被改写。
19. Projection损坏可重建；中间日志损坏阻断，尾部损坏显式修复并留备份。
20. MeetingService重启不重复唤醒无工作的委员，不重复产生模型费用。

### 14.5 真实端到端

21. 中央委员会普通决策会：召集→独立意见→审议→投票→Decision→Task→Artifact→验收→Memory。
22. 专业委员会研讨会：只形成建议，不越权生成执行决议。
23. 异步临时会议：多方错峰参与，材料修订后旧确认失效。
24. 中央＋三个下辖委员会联席会：分别提交议题、分别执行承担任务、中央协调记录完整。
25. 复议会议：原Decision保留，新Decision链接supersede/revoke，旧任务进入补偿而非消失。

---

## 15 . 分阶段落地建议

### P1-A：最小会议内核

- 单委员会、异步、单Proposal、单VotingRound、公开记名投票。
- 固定一种quorum/threshold配置，支持Opinion、Decision、Minutes。
- 不做联席、秘密投票、复杂代理和实时轮流发言。
- 先证明崩溃不重复票、不重复决议。

### P1-B：完整单委员会制度

- 会议类型、议程修订、回避、异议、Minutes amendment、复议。
- 同步会议复用同一事件模型。
- Decision接Task/Commitment。

### P1-C：联席会议

- MeetingParty、代表资格、三种效力模式、各方Task。
- 先recommendation_only/separate_ratification，再开放central_decision。

### P2：与主动组织运行结合

- BusinessEvent自动升级会议、定期组织活动、承诺到期提醒。
- 成本、参与公平、意见独立性、决议执行率与复议率评估。

---

## 16 . 待用户/各委员会决定的事项

1. 中央、常设、专业、临时、专项各自的quorum和threshold默认值。
2. 总委员长是否有当然投票权、是否有平票裁决权、能否单独批准特定决议。
3. 异步会议的最短开放窗口、是否允许提前结束、截止前改票和缺席处理。
4. 是否允许代理出席/代理投票；初版建议禁止，避免身份与责任脱节。
5. 哪些事项必须全体委员会、常务会议或用户亲自批准。
6. 联席会议采用按人、按代表团还是双重多数；各效力模式适用哪些事项。
7. Minutes由谁签发、是否需要下次会议确认、原始发言是否全员可见。
8. 委员对强制分派任务是否有拒绝权、拒绝后的升级与改派程序。
9. 紧急会议的临时权限与事后追认时限。
10. 组织记录保存期限、脱敏规则与离任者历史访问范围。

在这些规则未决定前，工程可以提供可配置机制，但**不应把某个默认议事规则写成所有委员会不可改变的制度**。
