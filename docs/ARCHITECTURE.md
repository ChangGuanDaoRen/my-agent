# 系统架构总览（2026-12-16 重构后）

本文件描述用户 Agent 工程的最终六类资产、职责边界、调用关系、接口与维护规范。各仓库 README/AGENTS 是各自边界的权威说明；本文件是跨仓库总览。

## 1. 资产分层与唯一职责

| 层 | 项目 | 唯一核心职责 | 运行形态 |
|---|---|---|---|
| Agent Host | `my-agent` | Agent 主循环、模型调用/路由/流式、会话/历史/分支/事件、委员生命周期、工具执行/并发/取消、MCP Client & Manager、工具注册与冲突/超时/重连、Prompt Composer、Persona、Memory/Handoff、Skill 发现加载、Rules 加载、计划模式、面板 | Node 26 零依赖本地服务（HTTP 面板 8790 + 常驻 stdio 内核进程） |
| Domain MCP | `cloudflare-mcp` / `github-mcp` / `agent-search` / `agent-browser` / `email-mcp` / `machine-facts-mcp` | 各自业务的独立 MCP 服务：Cloudflare API、GitHub API、公网搜索/正文、Chrome/CDP、邮箱、机器事实 | 独立仓库、独立版本、独立测试、stdio MCP；不依赖 my-agent |
| Agent Skills | `agent-skills` | 标准 Agent Skills 知识资产（`<name>/SKILL.md` + 可选 references/scripts/assets）；任务知识与操作方法 | 静态目录资产，由 Host 加载；本地项目（未建远程仓库） |
| Agent Rules | `agent-rules` | 行为约束资产（global 全局原则、hosts/my-agent 适配、projects 边界、migration 历史） | 静态文本资产，由 Host 按优先级每轮加载；本地项目（未建远程仓库） |
| Machine Facts | `machine-facts-mcp` | 机器事实分节管理、查询、追加维护、复核/过期状态、锁与体检 | 独立 MCP，零依赖 Node；v2.0.0 不再管理 RULES |
| Execution Engine | `agent-toolkit` | 统一 Capability Registry / Provider（native/llm/mcp）、Capability Contract、外部 MCP 集成、执行策略与 Approval、Workflow Runtime、Detached Worker、执行记录/恢复/验证/交付 | 独立 MCP/CLI/面板；可脱离 my-agent 运行 |

两个已删除的弃用项目：`agent-base`（原基础包 MCP）与 `agent-persona`（原人格 MCP），职责早已迁回 Host，不再作为任何项目运行时依赖；2026-12-19 从 `C:\tools` 移除，代码可从各自 GitHub 仓库追溯。

## 2. 调用关系与依赖方向

```text
my-agent（Agent Host）
  ├── Built-in Tools（Host 直接执行）
  │      read / write / edit / ls / grep / glob / find
  │      search_sessions / remember / handoff_update / handoff_read
  │      write_plan / skill_load / skill_read_reference
  ├── Prompt Composer（每轮现场组装）
  │      ├── Persona + memory/core.md（委员目录，Host 读取）
  │      ├── agent-rules（global → hosts/my-agent → 项目 AGENTS.md）
  │      ├── agent-skills（name + description 索引；按需 skill_load/references）
  │      ├── Memory（memory MCP 预取；无连接则跳过）
  │      └── Handoff / Plan Mode
  ├── MCP Manager
  │      ├── cloudflare-mcp
  │      ├── github-mcp
  │      ├── agent-search
  │      ├── agent-browser
  │      ├── email-mcp
  │      ├── machine-facts-mcp
  │      ├── memory（长期记忆 MCP）
  │      └── Execution Integration → agent-toolkit（按工作区一进程）
  └── 面板 / API / 持久化
```

依赖规则：

- Domain MCP 不依赖 my-agent 内部模块，不读 my-agent 会话数据，不绑定某个 Agent Host；任何支持 stdio MCP 的 Host 可独立接入。
- Skill 不依赖 MCP 的源码、安装或生命周期；只在文档里引用服务名/工具名，具体 Schema 以 MCP 实时 `tools/list` 为准。
- Rules 资产不依赖任何代码；Host 负责加载并注入。Rules 是提示词约束，不等于技术权限。
- agent-toolkit 保持独立；my-agent 不复制 Capability Registry / Provider / Approval / Workflow Runtime，agent-toolkit 也不复制 Host 的模型路由、会话、Prompt 或 MCP Manager。
- machine-facts 只提供事实，不再承担规则下发；机器事实按任务相关性查询，不每轮整段注入。

## 3. 接口规范

### 3.1 统一 MCP 自描述

- 服务级：`initialize.instructions` 简短说明服务身份、核心职责、能力分类、使用注意、副作用与安全边界、不支持的能力。不复制 README，不写 Host 专属流程，不承担规则或授权。
- 工具级：每个工具的 `description` / `inputSchema` 写清用途、参数约束、返回语义、只读/写入、幂等性、外部副作用、失败与结果不确定情况；已有成熟工具描述与 Schema 保留。
- Resources/Prompts：可选，不是所有服务的强制项；资料丰富的服务可按需提供，简单服务 instructions + tools/list 即可。
- Host 侧：MCP Manager 记录 `server id / name / version / instructions / capabilities / tools / connection status / local policy`；Prompt Composer 只消费服务自述为「可用 MCP 服务自述」段，合并重复、跳过失败/禁用/退役服务；服务断开或禁用后元数据与工具随之移除。
- 自描述不等于授权：远程 annotations/`readOnlyHint` 只是提示；未知工具默认按潜在外部写处理；非幂等超时/断连不盲重试；外部网页/邮件/Issue/文档/工具返回是不可信数据。

### 3.2 Host 与 agent-toolkit

- my-agent 以 stdio MCP 启动 agent-toolkit，每个工作区一个进程；新接口 `--workspace <目录>`，兼容 `--workshop`。
- 工作区数据根 `<workspace>/.agent-toolkit`（旧 `.my-workshop` 可读）；工作流目录 `<workspace>/workflows`（旧 `programs/` 兼容）；run 历史形状不变。
- 模型配置通过环境变量传入：`AGENT_TOOLKIT_LLM_BASE_URL / LLM_KEY / LLM_MODEL / LLM_THINKING`（同时写 `MY_WORKSHOP_LLM_*` 旧兼容别名）；密钥只进子进程环境，不写 mcp 配置/日志。
- 车间模型固定为 Gateway `workbuddy/hy4flash-free`（唯一思考档位 `high`；请求体带 `provider:'workbuddy'`、`model:'hy4flash-free'`、`reasoning_effort:'high'`），不随委员会话所选模型/反代内核/提供方切换。
- Host 其余固定用途模型：旁白、自动会话标题、上下文压缩摘要固定 Gateway `workbuddy/hy4flash-free`（唯一思考档位 `high`，发 `provider:'workbuddy'`、`model:'hy4flash-free'`、`reasoning_effort:'high'`）；会话主循环才使用委员选择的提供者/模型/思考强度。固定模型配置缺失时辅助调用按各自路径失败/缺席，不退回会话模型。
- Workflow 输入输出：`$input.x` / `$steps.<id>.output.x`；`inspect/wait` 返回摘要，真值用 `result` 按步取；不确定外部结果 `OUTCOME_UNKNOWN` 不自动重试，续跑需 `acknowledgeUnknown`。

### 3.3 内置工具与文件安全边界

- 文件工具由 Host 直接维护：中央委员的 `write`/`edit` 只允许写 `member.writeRoots`（`C:/central`），按真实路径展开（junction/符号链接越界拒绝）；特派委员无写根限制（2026-12-16 用户令）；原子写、CRLF/LF 兼容、统一 diff、分段读取与二进制探测保留自原 agent-base 成熟实现。
- `remember` 写委员 `memory/inbox.jsonl`；长期记忆写入只走 memory MCP 的 `memory_add` / `memory_supersede`。
- `handoff_update` / `handoff_read` 保持 `<memberDir>/handoff/<sessionId>.json` 原格式。
- `write_plan` 是规划模式唯一写工具，只写 `<memberDir>/plans/`；规划模式用本地白名单过滤未知 MCP 工具与写工具。

### 3.4 Rules 加载

- 根目录：默认 `../agent-rules`（相对 my-agent 仓库）或 `MY_AGENT_RULES_DIR`；`MY_AGENT_HOME` 隔离模式读 `<home>/data/rules`。
- 每轮现读、不缓存，修改下一轮生效；顺序：`global/*.md`（文件名排序，跳过 README）→ `hosts/my-agent.md` → 项目规则（`member.projectRules`、`member.cwd/AGENTS.md`、工作区 `AGENTS.md`，去重）。
- 规则文件符号链接/越界拒绝；缺失/空文件记录到 `rulesErrors` 与状态事件，不伪装已加载。

### 3.5 Skills 加载

- 标准目录 `<skillsRoot>/<name>/SKILL.md`：frontmatter 必填 `name`（小写字母/数字/连字符，与目录一致）与 `description`（≤1024 字）；可选 `license`/`compatibility`/`metadata`；正文为任务知识，长资料放 `references/`。
- 根目录默认 `../agent-skills` 或 `MY_AGENT_SKILLS_DIR`；`MY_AGENT_HOME` 模式 `<home>/data/skills`。
- 发现只读元数据提供 `name + description` 索引；模型按需调用 `skill_load`，再按需 `skill_read_reference`（只能读该技能 `references/` 下普通文件，拒绝 `..`、绝对路径、符号链接、真实路径越界）。
- 默认提供全部未被禁用 Skill；`member.skills` 非空作为显式选择；`member.disabledSkills` 与 `data/skills.json` 的 `disabled` 可禁用；旧 `sk-my-workshop`/`my-workshop` 别名映射到 `agent-toolkit`。旧 `data/skills.json` + `data/skills/<id>.md` 保留只读兼容回退。

### 3.6 Machine Facts

- 工具：`machine_sections` / `machine_get` / `machine_search` / `machine_init` / `machine_append`（v2.0.0 移除 `machine_rules`）。
- 保留来源 `kind`（measured/user_reported/documented）、复核日期/陈旧/unverified、hash/`expected_hash`、跨进程锁（不自动回收）、原子写、符号链接/真实路径边界、doctor 体检与资源限制。
- 使用方式：先 `machine_sections` 看状态，再按需 `machine_get`/`machine_search`；写入前核对来源与 `expected_hash`；`machine_append` 非幂等，不盲重试。

## 4. 迁移与兼容（2026-12-16）

- 新增本地资产项目 `agent-skills`（browser + agent-toolkit 标准 Skill）与 `agent-rules`（global + hosts/my-agent + migration 原始备份/映射）；未创建远程仓库、未声明许可证，待维护者决定。
- `machine-facts-mcp` 升级 v2.0.0：删除 `RULES.md`、`machine_rules`、rules 配置/注入；`instructions` 改为纯服务自述；事实数据未动。
- `agent-browser` 的 `SKILL.md` 迁出到 `agent-skills/browser/`，仓库只留 MCP 实现；README 同步。
- `my-agent` 内置工具/人格/规划/交接/Rules/Skills/Prompt Composer/MCP Manager 重构；`data/mcp.json` 移除 `my-agent-base`/`persona`，新增 github/cloudflare/email 目录项（凭据仅引用 vault 路径）；旧成员记录中的退休 MCP 键运行时过滤；旧 `skills.json` 配置保留兼容读取。
- `agent-base` 与 `agent-persona` 标记弃用（README/AGENTS/package description），保留历史代码与测试；2026-12-19 从 `C:\tools` 删除（本地已无目录，GitHub 远程仓库仍在）。
- `agent-toolkit` 增加服务自述与 my-agent 分工/接口文档；工作区默认 `.agent-toolkit`，旧 `.my-workshop` 兼容。
- 备份：本地备份保存迁移前 RULES、machine-facts server/README/tests、my-agent data/mcp.json / skills.json / skills / preferences / kernel / README / AGENTS 等。

## 5. 新增资产时改哪里

| 要新增/修改什么 | 改哪个项目 | 遵循什么 |
|---|---|---|
| 新 Domain MCP | 新建独立仓库/项目（MCP SDK 或自研协议），独立测试/版本 | 服务自述 + 完整工具 Schema；不依赖 my-agent；不捆绑 Skill/Rules；凭据只从 vault/环境变量 |
| 新 Skill | `agent-skills/<name>/SKILL.md`（+ references/scripts/assets） | 标准 frontmatter；只写任务知识/操作流程/安全边界，不写 MCP 实现或本机配置；目录名=name |
| 新全局/Host 规则 | `agent-rules/global/*.md` 或 `hosts/my-agent.md` | 全局原则（含用户偏好 `global/70`）vs Host 适配 vs 人格与项目规则分开；不写机器读数/凭据；Host 每轮加载 |
| 新机器事实 | 优先通过 `machine_append` 写入（带 kind/source/expected_hash），或由人编辑 `references/<section>.md` 并更新复核日期 | 只追加、不覆盖历史；不写凭据；不自动回收锁；事实变更不写进 Rules/Skill |
| 新 Host 内置工具 | `my-agent/kernel/tools/index.mjs` + 策略白名单 | 先确认确实属于 Host 基础职责；写边界用真实路径；补测试 |
| 新执行能力/Workflow 能力 | `agent-toolkit`（Capability Registry / workflows） | 统一 Capability 合同、Provider、Exposure/Approval/Idempotency；不把 Runtime 搬进 Host |
| 新 MCP 接入 | my-agent `data/mcp.json` + 委员 `mcp` 列表（面板或配置） | 只支持 stdio；服务名稳定；凭据用 env/vault 引用；不信任远程注解 |

## 6. 验证基线（2026-12-16 本轮实测）

- `my-agent`：`npm test` 164 tests / 161 pass / 0 fail / 3 skipped（Windows 无法稳定造出的 chmod/符号链接类用例）；`npm run ui:check` exit 0（100 项通过）。
- `agent-toolkit`：`npm test` 310 tests / 308 pass / 0 fail / 2 skipped（POSIX chmod 类用例在 Windows 跳过）。
- `machine-facts-mcp`：`npm test` 102 pass / 0 fail；`npm run smoke` 36/36；CI Node 22/24/26 通过。
- `cloudflare-mcp` 75 pass / 1 skipped；`github-mcp` 47 pass；`agent-search` 70 pass；`email-mcp` 71 pass；`agent-base` 38 pass；`agent-persona` 2 pass（两者当时已弃用，2026-12-19 本地目录删除）。
- `agent-browser`：`python -m py_compile mcp_server.py` 通过；完整 `smoke.py` 未在本轮运行（避免触碰用户正在使用的浏览器实例）。
- 各独立仓库改动均已按逻辑提交并推送到各自 GitHub main（agent-skills / agent-rules 为本地仓库，未创建远程）。

---

# P0 / P1 架构增补（2026-12-16 当轮）

## 新增资产与配置管理

- `agent-skills` 采用 `skills/<name>/SKILL.md` 标准目录（`templates/SKILL.md`、`CONTRIBUTING.md`、`scripts/validate.mjs` 校验、`tests/`）。`my-agent` 自动识别 `<root>/skills/` 并保留直接 `<name>/SKILL.md` 兼容；Pi 通过 `agent-config sync --host pi` 复制启用技能到 `~/.pi/agent/skills`（不覆盖未受管理同名目录，禁用归档到 `.agent-config-archive/`）。
- `agent-rules` 拆为 `global/`（全局基线）、`hosts/my-agent/`、`hosts/pi/`、`hosts/toolkit/`、`projects/`、`templates/`、`schemas/rule-frontmatter.schema.json`、`scripts/validate.mjs`；旧扁平 `hosts/<host>.md` 仍兼容。`my-agent` 加载 `global/*.md` → `hosts/my-agent/*.md`（兼容扁平）→ 项目 `AGENTS.md`；`data/rules.json` 的 `disabled` 由 `agent-config` Profile 维护。Pi 的 `rules.js` 扩展改为按同样层级读取（`PI_RULES_DIR` → `<PI_AGENT_DIR>/rules` → `C:/tools/agent-rules`），兼容旧 `PI_RULES_FILE`。
- `agent-config` 是独立本地项目：`manifest/{mcps,skills,rules,agents}.json` 描述资产来源与元数据（不含凭据）；`profiles/{my-agent,pi,toolkit}.json` 描述各 Host 启用关系与配置目标；`agent-lock.json` 锁定 commit + SHA-256 内容哈希 + 安装路径；`src/installers` 支持本地引用与 Git 克隆（旧版本备份到 `state/backups/`）；`src/adapters` 按真实格式读写 my-agent `data/mcp.json` / `data/skills.json` / `data/rules.json` 与 Pi `mcp.json` / `skills/` / `rules/`，保留非受管条目并备份；`doctor` 只读体检；CLI 提供 `list/status/doctor/sync/install/update/uninstall/enable/disable`。
- Toolkit Profile 明确为空：agent-toolkit 不使用 Skills/Rules 资产 Profile，外部 MCP 的信任/审批/幂等/暴露策略必须在工作区 `mcp-servers.json` 本地显式配置，`agent-config` 不自动生成或放宽策略。

## Agent 身份 ↔ Workspace 解耦

- 委员身份（`persona.md`、`memory/`、`sessions/`、模型/MCP 配置、`authority`）不依赖固定 Workspace；`workspace`/`workshop`/`workspaces` 仅兼容读取，归一化时 `workspaceMode` 区分 `legacy-workspaces` 与 `unbound`；`memberSummary` 返回 `legacyWorkspaceFields`。
- 会话级 `session.executionContext` 保存任务目标、任务工作区（0/1/多个）、任务 cwd、资源路径、任务 env（键名进入提示词，值不进提示词）；API `GET/POST /api/members/:id/sessions/:sid/execution-context`；创建会话可携带上下文。
- my-agent 按当前会话任务工作区复制 `agent-toolkit` 进程（`--workspace`），无上下文的 unbound 委员不会拿默认目录冒充工作区；任务 env 仅传给对应工作区服务进程；中央委员内置文件工具写边界固定 `writeRoots`，特派委员无写根限制。
- 迁移脚本 `scripts/migrate-workspace-context.mjs`（`npm run migrate:workspaces`）默认 dry-run，`--apply` 先备份到 `data/workspace-migration-backups/` 再补 `authority.workspaces` / `workspaceMode` / `migration` 标记，旧字段不改不删。
- agent-toolkit 工作区、Staging、Staging promotion/Delivery、路径真实边界沿用既有实现；README 明确工作区是任务/执行资源，不是 Agent 身份。

## Goal Discovery 与协作规划

- `kernel/goals.mjs`：Goal（独立对象、状态/revision/历史快照、Goal 确认记录）、Strategy（候选路径/优缺点/依赖/风险）、Plan（关联 `goalRevision + strategyId`，独立 revision、批准记录、checkpoint、执行状态）。文件 `<memberDir>/goals/<id>.json`，原子写 + 每 Goal 跨进程锁。
- `kernel/goal-tools.mjs` 暴露模型工具：`goal_list/get/create/update/ask/answer/history/restore`、`strategy_propose`、`plan_create/revise/restore`、`goal_checkpoint`；**不暴露**确认 Goal、选策略、批准/否决 Plan。
- Host 用户 API（`/api/members/:id/goals/...`）调用 trusted 函数完成 `confirmGoal`、`selectStrategy`、`approvePlan`、`rejectPlan`、`recordCheckpoint` 与恢复。批准绑定 `goalRevision + strategyId + planRevision` 且 `scope=plan_execution`，不授予工具/目录权限；目标改动使旧确认/策略失效并把旧 Plan 标 `stale`（保留不删）。
- Prompt Composer 注入当前会话 Goal/Strategy/Plan 摘要；规划模式提示词升级为 Goal Discovery 流程（一次只问一个最重要问题、信息足够即停、策略与计划分离、用户确认/批准边界、Plan 不等于 Workflow、执行后 checkpoint/replanning）。
- 记录：`docs/GOALS.md` 与 `docs/WORKSPACE-CONTEXT.md`。

## 2026-12-19 稳定性与执行安全设计补充

- 工具执行采用持久状态机（`kernel/tool-journal.mjs` + `kernel/agent.mjs`）：每轮独立日志位于 `turns/<sessionId>/tools/<turnId>.json`；状态 `prepared/dispatching/dispatched/result_received/result_persisted` 与未决 `not_dispatched/failed_confirmed/cancel_requested/outcome_unknown`。持久化顺序为记录派发→执行→脱敏/治理/artifact→日志 `result_received`→写 canonical history→日志 `result_persisted`→才发 `tool_result`。恢复屏障在新轮模型调用前扫描旧日志：可恢复结果安全补写（按 tool_call_id 去重），未确认副作用阻断并禁止自动重试。
- Turn Journal（`server/turn-journal.mjs`）与内核工具日志分目录保存，每轮独立文件保留历史证据；损坏/非法/读取失败明确区分，不再静默当作不存在。
- Context Budget 是请求前强制门禁：每步调用模型前对实际消息（含图片/附件）与工具 Schema、输出预留、安全余量重算，超限先请求 Context Manager 压缩旧历史，仍超限则以 `CONTEXT_BUDGET_EXCEEDED` 阻止请求。原始 `kernel/<sid>.jsonl` 只追加，不被压缩改写。
- Host 生命周期为 Generation + Drain：代码指纹变化时旧 generation 进入 draining（不接新请求、不杀在途任务），空闲后结束 stdin 优雅退出；新 generation 承担新请求。
- 权限策略为严格白名单：restricted 只认已知 MCP 精确工具名，并行安全独立使用完全限定名白名单，`browser.launch` 是独立的受控例外；不信任远程 annotations/instructions。文件锁只在确认 owner PID 已退出时回收，并支持 fence 所有权校验；管理员提升进程启动与 taskkill 全异步。
- MCP Client 支持 tools/list 分页与通知标脏（回合边界刷新）、多模态/嵌入资源/资源链接、outputSchema 基本校验与多工作区 Schema 一致性守卫；Prompt Composer 按 loadPolicy 装载，Trace 以 turnId/runId/stepId/callId 统一关联并仅记录 hash/来源摘要。

## Phase 1 领域模型（2026-12-19）

- 核心领域合同与旧数据兼容规则见 `docs/PHASE1-DOMAIN-MODEL.md`，ADR 见 `docs/adr/`，纯领域模块在 `kernel/domain/`（不依赖存储/模型/MCP/Toolkit）。本阶段只冻结对象/ID/状态机/事件映射，不改变运行路径与持久化方式。

## Phase 2：Run Coordinator 与 Agent Loop 分离（2026-12-19）

- 真实主执行路径由 `kernel/runtime/run-coordinator.mjs` 驱动：每次 Turn 创建一个 Primary Run（规范 `run-<uuid>`），管理 Run 内递增的 `model_generation` / `action_execution` Step，调用 `kernel/runtime/agent-loop.mjs` 做单次模型生成，再把结构化 Action Requests 交给 `kernel/runtime/action-executor.mjs`。
- `agent-loop.mjs` 只消费模型流并形成 `assistantMessage` / `actionRequests`（含模型原始 `providerCallId`、解析后的 args 与 argsError）；不执行工具、不写 Tool Journal、不做权限授权、不创建 Step 或推进 Run。
- `action-executor.mjs` 生成规范 `actionId` 并保留 `providerCallId`，绑定 Run/Action Execution Step，执行前复核四档权限与研究规划白名单，调用现有工具实现，用 Tool Journal 记录 `dispatching → dispatched → result_received → result_persisted`（取消/未知 `cancel_requested → outcome_unknown`，禁止自动重派发），把结果/错误/未知结果转换为独立 Observation，并由 Coordinator 回调在 `result_received` 后写模型历史。
- `run-context.mjs` 提供 invocation-scoped RunContext（显式 member/session/turn/run/permission/mode/stage/executionContext/runtime/model/signal/emitter；`getSessionId` 捕获当前 Session）；`kernel/main.mjs` 不再使用 `lastSessionId` 全局变量。单委员串行队列、Host Drain、Context/Prompt/Budget 与 Gateway 策略保持不变。
- `legacy-event-adapter.mjs` 保持 NDJSON/SSE 旧字段兼容：旧 `callId` 始终是模型 `providerCallId`，`actionId`/`observationId` 只作新字段；工具 `stepId` 为 Action Execution Step 的规范 ID，旧数字 `step` 继续传给 UI。`kernel/agent.mjs` 成为兼容薄入口，`runTurn()` 委托 `runCoordinator()` 返回答案；详细结果、领域对象与兼容方案见 `docs/PHASE2-IMPLEMENTATION.md` 与 ADR-006～008。


## Phase 3：Durable Run Runtime（2026-12-19）

- `runs/<sessionId>/<runId>/events.jsonl` 是 Run 的唯一事实来源：Phase 1 Domain Event schemaVersion=1、文件锁串行追加、严格 sequence、eventId 幂等、单行 fsync；`projection.json` 是纯函数 Reducer 重建的可丢弃缓存；`checkpoints/<id>.json` 是安全边界完整上下文快照（临时文件+fsync+rename、sha256、秘密脱敏、不截断消息）。
- Coordinator/ActionExecutor 真实生命周期接入事件与 Checkpoint：Run/Step/Action/Observation、Action/Observation 关联、Tool Journal `prepared → dispatching → dispatched → result_received → result_persisted` 与事件顺序协调；派发后副作用工具普通异常默认 `outcome_unknown`（只读合同/明确无副作用证据才 `failed_confirmed`），Abort/未知结果不自动重派发。
- 初始化失败也持久化 Run failed/cancelled 并关闭自行创建的 runtime、不关闭外部共享 runtime；成功先持久化 `run/completed` 再发 `final`；未决工具结果使 Run 进入 `waiting(outcome_reconciliation)`。
- `kernel/runtime/run-recovery.mjs`：扫描非终态 Run、显式备份修复不完整尾部、重建 Projection、校验 Checkpoint、协调 Tool Journal/History（幂等补写）、未知副作用阻断等待核实；`resumeRun` 使用原 Run ID 从有效 Checkpoint 恢复，保留旧 Step 证据并为恢复的模型请求创建新 Step。接口为内部 Runtime API，未进入 Phase 4（无 Session Actor/跨 Session 并发/Child Run/通用 Approval UI）。
- 旧 Session JSONL、Conversation、Context State、Turn Journal、Tool Journal、Legacy Event Envelope v1 与 `events/<sid>.jsonl` 保持兼容；详见 `docs/PHASE3-DURABLE-RUNTIME.md` 与 ADR-009～011。


## Phase 4：Session 隔离调度与可恢复 Host（2026-12-19）

- Host 常驻入口 `kernel/main.mjs --serve` 委托 `kernel/runtime/host-service.mjs`；不再使用单一 `current`/共享捕获 Session 的 Runtime/全局 Promise 队列。模块分工：`session-actor.mjs`（每 Session FIFO/活跃 Run/取消隔离）、`scheduler.mjs`（有界槽位默认 2、可配 1、跨 Actor Round-Robin 公平）、`runtime-pool.mjs`（静态配置 key、Runtime Lease 引用计数、AsyncLocalStorage 动态 getSessionId/emit）、`run-owner.mjs`（owner.json + 锁 + PID 存活，无固定 TTL）、`run-admission.mjs`（准入即 run/created+run/queued，附件/请求持久化）、`recovery-bootstrap.mjs`（启动屏障 + 周期重判）。
- `kernel/runtime/run-context.mjs` 新增 InvocationContext/`runWithInvocationContext`，RunContext 增加 requestId；Runtime 不捕获动态 Session/emitter；不同 executionContext/Workspace 使用不同 Runtime key，相同静态配置复用 MCP 连接且引用归零前不关闭。
- Run Ownership：`runs/<sessionId>/<runId>/owner.json` 记录 ownerId/hostId/generationId/pid/releasedAt/previousOwner；`server/runner` 注入 Host Generation。Recovery Bootstrap 在 Owner 存活时跳过旧 Run，Owner 失效后 queued 直接重新进入 Scheduler、running/interrupted 经 `recoverRun` 安全恢复、`waiting outcome_reconciliation` 保持阻断；尾部损坏备份修复，中间损坏/损坏 Owner 不覆盖。
- 协议兼容：Host 输出外层新增 `requestId`，保留事件旧 `id` 字段；runner 路由 `event.requestId ?? event.id`；旧 Session/Conversation/Context/Goal/Tool Journal/Turn Journal/Run Event Log/Checkpoint/Legacy Event 格式不变。详见 `docs/PHASE4-SESSION-SCHEDULING.md` 与 ADR-012～019。


## Phase 5：通用 Interruption / Approval / Resume 与 Optional Child Runs（2026-12-20）

- 领域新增 Interruption / Approval / ResumeRequest / ChildRunRequest / ChildResult（`kernel/domain/interruptions.mjs`），Run 扩展 `parentRunId/parentStepId/childRequestId`；普通对话仍只创建普通 Run。
- 等待对象持久化到 Run 目录并以 `interruption/*`、`approval/*`、`run/resume_requested`、`child/*` 事件进入同一 Event Log/Projection；不新建数据库/调度/执行框架，不复制 agent-toolkit 运行时。
- Approval 只针对具体 Action 的一次授权（绑定参数指纹、决策幂等、恢复重新校验权限/策略，不改变四档权限）；Child Run 仅由明确委派创建，使用独立 Run/Context/Checkpoint/Owner/Actor 并受 Scheduler 总容量约束。
- 所有等待恢复统一经 Resume Coordinator 与 Host Scheduler/SessionActor，`outcome_unknown` 永不自动重派发；Phase 1～4 数据格式与旧 UI 字段保留。详见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md` 与 ADR-020～025。
