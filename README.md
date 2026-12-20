# my-agent

本地 Agent Host（面板 + 常驻内核）：组织中央委员（2026-12-19 起不再分中央/特派）、会话、模型调用、工具执行、MCP Manager、Prompt Composer、Skill/Rules 加载、Memory/Handoff、研究规划（会话模式）与用户配置。

零第三方运行时依赖（Node.js 26，ES Modules，只用 Node 内置模块）。

## 快速开始

```bash
node server/index.mjs     # 启动面板与常驻内核（默认 127.0.0.1:8790）
node run.mjs "你好"       # 或 kernel/main.mjs 跑一轮
npm test                  # node:test 全量回归
npm run ui:check          # 面板界面冒烟（连接共享 Chrome 的 CDP 9235；不启动浏览器/不用临时 profile）
```

`MY_AGENT_HOME` 可指定独立运行根目录（测试与多实例用）；`MY_KEY_DIR` 指向 vault 目录（默认 `C:/my/key`）。

内置远程入口随面板一起启动（默认 `127.0.0.1:8789`，登录后反向代理到面板 8790），不需要单独的远程入口项目；`MY_AGENT_NO_REMOTE=1` 可关闭它（临时面板/测试用），`MY_AGENT_REMOTE_PORT` 可改端口。远程入口监听成功后向独立项目 `../cloudflared` 申请命名管道租约（`MY_AGENT_NO_CLOUDFLARED=1` 可关闭）：首个依赖进程自动拉起 supervisor 与 cloudflared，最后一个租约断开后自动停止并退出。

## 六类资产的边界

| 资产 | 归属 | 说明 |
|---|---|---|
| Agent Host | 本仓库 `my-agent` | 会话、模型路由、主循环、委员身份、工具执行、MCP Client/Manager、Prompt Composer、Memory/Handoff、Skill/Rules 加载、Goal/Strategy/Plan、面板 |
| Domain MCP | 独立仓库（cloudflare-mcp / github-mcp / agent-search / agent-browser / email-mcp / machine-facts-mcp） | 独立运行/测试/版本/维护；不依赖 my-agent 内部模块，不读会话数据，不捆绑 Skill 或全局 Rules |
| Agent Skills | `../agent-skills`（标准目录 `skills/<name>/SKILL.md`，兼容直接 `<name>/SKILL.md`） | 任务知识与操作方法；按需发现、激活、加载 references；不包含 MCP 代码；Pi 通过 `agent-config` 复用同一资产 |
| Agent Rules | `../agent-rules`（global / hosts/<host>/ / schemas / migration） | 行为约束；由 Host 按优先级强制加载，不属于模型可选工具，也不等于技术权限；Pi 共享 global + hosts/pi |
| Config Manager | `../agent-config`（本地项目） | MCP/Skills/Rules/Agent Manifest、Host Profile 启用关系、Lockfile 版本锁定与 my-agent/Pi 同步；不管理运行时连接/Worker |
| Machine Facts | `../machine-facts-mcp`（本地 `C:/tools/machine-facts`） | 只负责机器事实查询/追加与体检；不再管理 RULES.md 或 `machine_rules` |
| Execution Engine | `../agent-toolkit`（旧称 my-workshop） | 统一能力合同、Provider、Approval、Workflow、Detached Worker、执行记录与交付；可脱离 Host 独立运行 |

依赖方向：my-agent → 内置工具 / Prompt Composer（agent-rules + agent-skills + Persona + Memory）/ MCP Manager → Domain MCP；Execution Integration → agent-toolkit。Domain MCP 不依赖 my-agent；Skill 不依赖 MCP 运行时；MCP 可被任何支持 stdio/HTTP MCP 的 Host 独立接入。

## 一次消息发生了什么

1. `server/runner.mjs` 启动或复用委员的常驻内核进程，把用户消息、附件与会话 id 发过去。
2. `kernel/agent.mjs` 调 `createRuntime`：注册 Host 内置工具（文件、会话检索、remember、handoff、write_plan、goal_* / strategy_propose / plan_*、execution_context_read、skill_*），按会话执行上下文映射工作区并并行连接外部 Domain MCP，记录服务元数据与连接状态。
3. `kernel/prompt/composer.mjs` 每轮现场组装系统提示词：
   - 人格与核心记忆（`data/members/<id>/persona.md` + `memory/core.md`，Host 内部读取，不再起 persona MCP）；
   - 规则（`agent-rules/global/*.md` → `hosts/my-agent/*.md` 或旧 `hosts/my-agent.md` → 当前项目 `AGENTS.md`，可按 `data/rules.json` 禁用，每轮现读）；
   - 上下文（时间/系统、任务级执行上下文: 工作区/cwd/资源/环境变量名、可写范围/已接 MCP、工作流引擎使用说明、brief.md、remember 与 memory 说明）；
   - Skill 索引（只给 name + description；全文由模型用 `skill_load` 按需读取，附加资料用 `skill_read_reference`）；
   - MCP 服务自述（仅能力说明；去重合并；失败或已禁用服务不注入；不当作规则或授权）；
   - 每轮记忆背景（仅当连接了 memory MCP）、长任务交接、Goal/Strategy/Plan 摘要、规划模式（Goal Discovery）提示。
4. 模型流式输出 → 工具调用按本地策略并行或串行 → 结果回填 → 直到交回正文；历史与事件写 JSONL，会话压缩前备份原文。
5. 面板通过 SSE 接收 NDJSON 事件（`session / status / thinking / text / tool_call / tool_result / final`）。

## Prompt Composer 与 Rules

- Rules 加载器：`kernel/prompt/rules.mjs`；默认读 `../agent-rules`，可用 `MY_AGENT_RULES_DIR` 覆盖；`MY_AGENT_HOME` 模式下读 `<home>/data/rules`。
- 加载顺序固定：`global/*.md`（文件名排序，跳 README）→ `hosts/my-agent/*.md`（目录化，按文件名排序；不存在则兼容旧 `hosts/my-agent.md`）→ 项目规则（`member.projectRules`、任务 cwd/工作区/资源目录与旧字段目录下的 `AGENTS.md`，存在才读并去重）。
- `data/rules.json` 的 `disabled` 可按相对路径禁用规则文件（如 `global/10-x.md`、`hosts/my-agent/00-host.md`）；由 `agent-config` 按 Profile 维护。
- 规则资产仓库带模板/校验：`agent-rules/scripts/validate.mjs`；`agent-skills/scripts/validate.mjs` 校验 Skill 目录与 frontmatter。
- 每次组装都现场读取，不缓存，改完下一轮生效，不需要重启面板。规则文件符号链接/越界拒绝；缺失/空文件记录在 `meta.rulesErrors` 与 `rules_warning` 状态事件里，不假装已加载。
- 规则是提示词行为约束；文件写入边界、真实路径校验、MCP 只读开关/审批/幂等/OUTCOME_UNKNOWN 由代码强制执行。
- 用户偏好放在 `agent-rules/global/70-user-preferences.md`（随全局规则加载）；人格在委员 `persona.md`；核心记忆在 `memory/core.md`；项目约束在各项目 `AGENTS.md`；后三样不混入全局 Rules。

## Skills

- 标准格式：`<skillsRoot>/<name>/SKILL.md`，YAML frontmatter 至少含 `name`（小写字母/数字/连接符，与目录一致）与 `description`；正文是任务知识，长资料放 `references/`，可选 `scripts/`、`assets/`。
- 默认根目录 `../agent-skills`（自动识别其 `skills/` 子目录；也兼容直接 `<name>/SKILL.md` 布局），可用 `MY_AGENT_SKILLS_DIR` 覆盖；`MY_AGENT_HOME` 模式为 `<home>/data/skills`。
- `availableSkills`：默认提供全部发现且未被禁用的 Skill；`member.skills` 非空时作为显式选择清单；`member.disabledSkills` 与 `data/skills.json` 的 `disabled` 可禁用；旧 ID（`sk-my-workshop`、`my-workshop`）按 `aliases` 映射到 `agent-toolkit`。旧 `data/skills.json` 的 `skills` 记录与 `data/skills/<id>.md` 仅在没有标准目录时作为只读兼容回退。
- 模型侧工具：`skill_load {name}` 读 SKILL.md 全文；`skill_read_reference {name,path}` 仅允许该技能目录内 `references/` 下的普通文件（拒绝 `..`、绝对路径、符号链接与真实路径越界）。
- 面板 `/api/skills` 读写标准 SKILL.md；删除时移动到 Skills 根目录的 `.archive/<时间戳>/`，不静默物理删除。

## 内置工具

Host 直接执行，不经过 MCP 子进程：

| 工具 | 说明 |
|---|---|
| `read` / `write` / `edit` / `ls` / `grep` / `glob` / `find` | 文件读写检索；全盘可读（秘密目录在入口拒绝，受 Windows ACL 限制）；write 原子写；edit 返回统一 diff 并兼容 CRLF/LF；四档权限：受限制/可执行档没有内置写（write/edit 被过滤、路径校验也拒），用户/管理员档可写除秘密目录外路径；junction/符号链接按真实路径判断；这不是 Windows 沙箱 |
| `process_run` | 仅用户/管理员档提供的结构化进程执行（参数数组、超时、取消、进程树终止、安全环境白名单）；受限制/可执行档没有，工作区命令通过 agent-toolkit 的 `process.run` 能力执行 |
| `search_sessions` | 在委员 `kernel/*.jsonl` 历史中按关键词搜消息 |
| `remember` | 追加到委员 `memory/inbox.jsonl` 待确认记忆箱（去重、带 sessionId） |
| `handoff_update` / `handoff_read` | 长任务交接 JSON（追加去重，`replace:true` 整段替换；兼容旧格式） |
| `write_plan` | 旧版规划 Markdown 草稿写入 `<memberDir>/plans/<时间>-<标题>.md`（兼容；新流程用 Goal/Plan） |
| `goal_*` / `strategy_propose` / `plan_*` | Goal Discovery：创建/修订 Goal（带 Revision）、一次一个澄清问题、记录回答、提出 Strategy、创建/修订 Plan、记录 checkpoint、历史与恢复；确认/选策略/批准不暴露给模型 |
| `execution_context_read` | 读取当前会话的任务执行上下文、旧版工作区字段、权限档位与可写范围（`writeUnrestricted` 等，只读，不授权） |
| `skill_load` / `skill_read_reference` | 标准 Skill 按需加载与 references 读取 |

Host 不默认提供通用 Shell；文件工具是路径校验不是操作系统沙箱，检查与写入间仍有 TOCTOU 窗口。

## MCP Manager 与自描述

- 配置：`data/mcp.json`（目录） + 委员 `member.json` 的 `mcp` 列表；工作区型服务（`workshopArg` 或 `workspaceArg`）按工作区复制进程，`workspace` 写入 spec 与元数据；`my-workshop` 与 `agent-toolkit` 服务键兼容。
- 每个连接记录：server id/name/version、protocolVersion、capabilities、instructions、tools 摘要、连接状态与失败原因；initialize instructions 重连后会刷新。
- 本地策略 `kernel/mcp/policy.mjs`：并行只读白名单、规划模式白名单只看本地名单；`RETIRED_MCP_NAMES`（persona / agent-base / my-agent-base）运行时忽略；远程 `readOnlyHint`/annotations 不作为授权依据；未知 MCP 工具在规划模式被拒。
- MCP 服务自述由 Prompt Composer 以「可用 MCP 服务自述」段消费：合并重复文本、跳过失败/退休服务；服务断开或禁用后下一次 runtime 重建时同步移除说明与工具。
- 默认 Domain MCP 配置示例（路径按本机实际配置，凭据只经 vault/环境变量提供）：

```json
{
  "memory": { "transport": "stdio", "command": "node", "args": ["C:/my/memory/engine/src/mcp-server.mjs"] },
  "agent-toolkit": { "transport": "stdio", "command": "node", "args": ["C:/tools/agent-toolkit/src/mcp.mjs"], "workshopArg": true },
  "search": { "transport": "stdio", "command": "node", "args": ["C:/tools/agent-search/server.mjs"] },
  "machine": { "transport": "stdio", "command": "node", "args": ["C:/tools/machine-facts/server.mjs"] },
  "browser": { "transport": "stdio", "command": "python", "args": ["C:/tools/agent-browser/mcp_server.py"] },
  "github": { "transport": "stdio", "command": "node", "args": ["C:/tools/github-mcp/src/server.mjs"], "env": { "GITHUB_VAULT_PATH": "C:/my/key/vault.json" } },
  "cloudflare": { "transport": "stdio", "command": "node", "args": ["C:/tools/cloudflare-mcp/src/server.mjs"], "env": { "CLOUDFLARE_VAULT_PATH": "C:/my/key/vault.json" } },
  "email": { "transport": "stdio", "command": "python", "args": ["C:/tools/email-mcp/server.py"], "env": { "EMAIL_VAULT_PATH": "C:/my/key/vault.json" } }
}
```

## 研究规划（会话模式）与 Goal Discovery

`mode='plan'` 时 Prompt Composer 追加 Goal Discovery 流程，工具过滤器只放行本地只读内置工具、明确列出的只读 MCP 工具、结构化 Goal/Strategy/Plan 工具与兼容 `write_plan`；`write`/`edit`/`remember`/`memory_add`/`memory_supersede`/`machine_append` 以及未知或未登记 MCP 工具一律被过滤（白名单，不是黑名单）。

Goal/Strategy/Plan 的关系与边界（详见 `docs/GOALS.md`）：

- **Goal** 是一等对象（`<memberDir>/goals/<id>.json`）：标题、问题、预期结果、范围、约束、验收标准、未知项、风险、优先级、状态、revision、历史快照；
- **Strategy** 是 Goal 下的候选路径（摘要/优点/缺点/依赖/风险/recommended），由模型提出、用户选定；
- **Plan** 关联 `goalRevision + strategyId`，有独立 revision 与步骤/风险；**Workflow** 是 agent-toolkit 的可执行步骤，Plan 不必转 Workflow；
- 模型工具只能创建/修订 Goal、一次问一个澄清问题、记录回答、提出 Strategy、创建/修订 Plan、记录 checkpoint；`confirmGoal`、`selectStrategy`、`approvePlan`、`rejectPlan` 只由 Host 用户 API 调用（`/api/members/:id/goals/...`）；目标确认 ≠ 选策略 ≠ 批准执行，批准只绑定 `goalExecution scope=plan_execution`，不授予工具/目录权限；
- 目标改动会清空确认/策略选择、把旧 Plan 标 `stale`（不删除），需要重新确认/选策略/修订/批准；执行 checkpoint 需要有效批准，并可关联 agent-toolkit 的 workspace/runId；支持 Goal/Plan Revision 恢复（产生新 Revision，保留历史）。

## 任务级执行上下文（Agent 身份 ↔ Workspace 解耦）

- Agent 身份（Persona/Memory/Sessions/配置/Authority）不绑定固定 Workspace；Workspace 是由任务执行上下文提供的执行资源，由 agent-toolkit 的 Staging/Output/Delivery 体系管理。
- 旧 `member.json` 的 `workspace` / `workshop` / `workspaces` 字段继续读取兼容，归一化时标 `workspaceMode: 'legacy-workspaces'`；新委员不指定工作区时为 `workspaceMode: 'unbound'`；`authority.workspaces` 记录允许池，`memberSummary` 返回 `legacyWorkspaceFields` 便于诊断。
- 执行上下文按会话保存：`session.executionContext = { task, workspaces, cwd, resources, env }`；设置时校验路径存在，env 键值限长且不在提示词中显示值。写权限由四档权限决定（2026-12-19 起不再分委员类型）：受限制/可执行档没有内置写（只读全盘＋读类 MCP）；用户/管理员档可写除秘密目录外路径；秘密目录（默认 `C:/my/key`，可用 `MY_AGENT_SECRET_DIRS` 或 `data/secret-dirs.json` 配置）在所有文件/搜索入口拒绝。
- API：
  - `GET /api/members/:id/sessions/:sid/execution-context`
  - `POST /api/members/:id/sessions/:sid/execution-context` `{ task?, workspace? | workspaces?, cwd?, resources?, env?, clear? }`
  - 创建会话时可带 `executionContext`；`PATCH` 同 POST。
- 同一委员不同会话可映射不同工作区；执行引擎按当前会话任务工作区复制 `agent-toolkit` 进程（`--workspace`），运行时不会回退到旧固定工作区；没有任务上下文的 unbound 委员不把默认目录冒充为工作区。
- 旧配置迁移脚本：`node scripts/migrate-workspace-context.mjs --json`（默认 dry-run）；`--apply` 先备份每个 `member.json` 到 `data/workspace-migration-backups/` 再补 `authority.workspaces` / `workspaceMode` / `migration` 标记，保留旧字段，可回滚。
- 详见 `docs/WORKSPACE-CONTEXT.md`。

## Memory 与 Handoff

- `kernel/memory/prefetch.mjs` 每轮对已连接 memory MCP 调 `memory_context`，弱命中时退回 `memory_search`，把摘要注入系统提示词并隐藏 `memory_context` 免得重复调用；无 memory MCP 或失败不拖垮整轮。
- 长期记忆写入仍只走 memory MCP 的 `memory_add` / `memory_supersede`；my-agent 自己的 `remember` 只进 inbox。
- 交接 `handoff_update` / `handoff_read` 保持原 `<memberDir>/handoff/<sessionId>.json` 格式；每轮开头由 Composer 读入注入；推断标 `verified:false`。

## 委员、会话与面板

- 委员目录 `data/members/<id>/` 保存 `member.json`、`persona.md`、`brief.md`、`memory/`、`kernel/`、`handoff/`、`plans/`、`sessions/`。
- 四档权限（不再分委员类型，一律中央委员）：`profile.permissionLevel` = restricted（受限制，默认：全盘读＋读类 MCP，其余工具均不可用）/ executable（可执行：在受限制基础上，已接 agent-toolkit 且注册工作区时可用其全部工具）/ user（用户：用户化身，可用内置写、process_run 与全部已接 MCP）/ admin（管理员：同用户档，走管理员提升进程，UAC 确认；主 Host 保持普通用户）。权限切换在委员页发送框「上下文」左侧按钮就地切换（也可在设置页、`POST /api/members/:id/permissions`）；切换需确认，有活动任务时拒绝。Toolkit Workspace 是任务执行资源，不是身份或 Windows 用户；旧 `workspaces` 仍兼容，多工作区任务由会话执行上下文给出，每个工作区一套执行引擎服务名（稳定由目录名决定）。
- 面板路由：概览 `/`、委员页 `/member/<id>`、全局设置 `/settings`、统计 `/stats`；主要 API 覆盖委员/会话/模型/MCP/技能/记忆/上传；默认只监听 `127.0.0.1`，对外暴露需 `MY_AGENT_TOKEN`。
- 模型配置在 `models.json`（用户文件，不进仓库），密钥从 vault 读取（`keyEnv`）；API Key 不进日志与响应。
- **模型口径（2026-12-20 起）**：
  - 只保留一个客户端提供者 `ai-gateway-hub`（`http://127.0.0.1:18787/v1`，`keyEnv=AI_GATEWAY_HUB_API_KEY`）；`models.json` 每个模型用 `gatewayProvider` 声明发给统一网关的顶层 `provider`。默认（会话回退）仍为 `deepseek-v4.1-flash`（`gatewayProvider=workbuddy`），`title` 与全部固定辅助用途改为 `hy4flash-free`（`gatewayProvider=workbuddy`，唯一思考档位 `high`）；请求体显式带三个字段 `provider`、`model`、`reasoning_effort`。旧版固定模型别名已删除，既有委员的模型已迁移（备份在 `data/backups/model-deepseek-migration-*`）。
  - 会话主循环由委员选择提供者/模型/思考强度（发送框右侧依次为 提供者 → 模型名 → 思考强度 → 发送键；模型按钮每次点击从网关 `/v1/models` 实时拉可用模型与 `reasoning_efforts`，按所选网关提供者列出模型；同名模型按 `gatewayProvider` 选对应提供者的档位）。发送框左侧为加号附件以及排队、权限、上下文、研究规划按钮。
  - **除会话选择模型之外的模型调用一律固定 Gateway `workbuddy/hy4flash-free`（唯一思考档位 `high`）**：旁白（`server/narrate.mjs`）、自动/重新生成会话标题（`server/session-title.mjs`）、上下文压缩摘要（Context Manager）、agent-toolkit（经 `AGENT_TOOLKIT_LLM_*` 注入，`thinkingSpec.provider=workbuddy`）全部使用 `thinkingLevel=high`（发 `provider:'workbuddy'`、`model:'hy4flash-free'`、`reasoning_effort:'high'`）。不随会话选择的反代内核/提供方切换；固定模型配置缺失时对应辅助功能失败/缺席，不退回会话模型。

## 第三轮安全与机制改动（2026-12-17）

- **MCP 辅助入口环境**：`server/mcp-test.mjs` / `server/mcp-cost.mjs` 与正常启动共用 `kernel/child-env.mjs` 的 `mcpChildEnv()`——只给系统白名单变量 + 该 MCP 显式 env，`env:` / `${}` / `vault:` 引用在启动前解析（解析不到直接报错）；超时/结束用 `killProcessTree` 结束整棵进程树并确认退出。`tests/mcp-helper-env.test.mjs` 用虚构密钥 Canary 验证。
- **管理员 Worker 握手**：不再把令牌写进系统临时目录；改为一次性、短时有效（≤120s）的本机 loopback 握手（`createElevationHandshake`，随机 nonce、只响应一次、过期失效）。discovery 文件仍不含令牌；残余风险（nonce 出现在提升进程命令行）写在代码注释里。
- **真实 UAC 验收**：自动化只覆盖 `MY_AGENT_ELEVATION_TEST_DIRECT=1` 的 Direct 路径；真实 UAC 的手动验收步骤见 `docs/UAC-MANUAL-ACCEPTANCE.md`（明确标注未自动验证）。
- **Turn Journal**（`server/turn-journal.mjs`）：普通轮次的状态、阶段、已完成/未完成工具调用、Token 用量与最终状态（completed / failed / cancelled / interrupted）；进程被强杀后下次加载会话判 `interrupted` 并提示未完成调用「结果未知，不要自动重试」。会话 GET 返回 `journal`。
- **版本化事件信封与 SSE seq 回放**（`server/turn-events.mjs`）：事件带 `v/eventId/seq/memberId/sessionId/turnId/runId/callId/stepId/timestamp/type/status/usage`（保留旧字段）；`GET /api/events?memberId=&sessionId=&afterSeq=N` 按 seq 续传，SSE 带 `id:` 行；轮次结束后事件落盘到 `<memberDir>/events/<sessionId>.jsonl`，也可 `GET /api/members/<id>/sessions/<sid>/events?afterSeq=N` 读取。
- **流式工具调用**：kernel 在模型流式吐参数阶段就发 `tool_pending`，随后 `tool_call`（参数完整）、`tool_result`；UI 在同一工具行上更新「准备参数 → 执行中 → 完成/失败/超时/取消」，失败自动展开、正常折叠；摘要不默认显示 URL/命令/文件内容/Token。
- **界面**：移除顶部常驻三行区域；思考折叠只露三行预览（优先模型提供的 `reasoning_summary`）；用量行改为精简摘要 + 可展开详情（本轮/会话/缓存/推理/上下文/模型/时长/首 Token/工具/费用估算，费用按配置单价估算，无配置显示未知）；旁白默认关闭（`member.narration === true` 或 `MY_AGENT_NARRATE=on` 才生成，Token 单独记账）。
- **远程入口认证**：新增 `POST /logout`、`POST /session/revoke`、`POST /sessions/revoke-all`；Cookie 有效期可用 vault `my-remote.cookieTtlDays` 或 `MY_AGENT_REMOTE_COOKIE_TTL_DAYS` 配置（1～90 天，默认 30）；Cookie 会话登记在内存（面板重启后需重新登录），凭据轮换（`cookieKey`）使旧 Cookie 立即失效；`/healthz` 只返回 `{ ok: true }`；客户端 IP 只信任 Cloudflare 的 `cf-connecting-ip`（忽略任意 `X-Forwarded-For`）；面板访问令牌不再接受 `?token=`（只认 Authorization / X-My-Agent-Token / Cookie）。
- **局域网模式边界**：`MY_AGENT_HOST=0.0.0.0` 时仍是 HTTP + 静态 `MY_AGENT_TOKEN`，只适合可信内网；不可把「HTTP + 静态 Token」当成安全远程连接，公网访问走 Cloudflare 隧道或 HTTPS 反向代理。Cloudflare Access 未接入（评估项）：如启用需在 Cloudflare 侧配置，并核对 `cf-access-jwt-assertion` 验证，本轮未改 Cloudflare 账号或 Tunnel。
- **移动端**：断线/重连由 `public/assets/live.js` 负责（重建 SSE 时带 `afterSeq`）；连接断开时用量行显示提示，恢复后按 seq 补齐；验收宽度 360/390/430/768/1024/1280/1440。

## 第四轮：内嵌 Context Manager、用量/交互与 Prompt 体系（2026-12-18）

- **内嵌 Context Manager（`kernel/context/`）**：原文（`kernel/<sid>.jsonl`）只追加、压缩不改写；压缩块/保护（pin）/版本存在 `kernel/context/<sid>.json`；每轮用「原文 + 状态」现场算活动投影。模块：`tokens.mjs`（本地估算，source=estimate）、`budget.mjs`（按 contextWindow/maxTokens 算触发与保留）、`compressor.mjs`（摘要请求，失败/取消不改上下文）、`store.mjs`（原子写 + 跨进程锁 + 版本快照）、`manager.mjs`（inspect / previewCompact / compactNow / compactRange / restoreBlock / undoLast / pinMessage / unpinMessage / searchContext / blockSourceMessages / prepareActiveContext）。
  - 自动压缩每轮开头由 `prepareActiveContext` 触发（到 75% 左右、保留最近一段、小窗口模型跳过并报 `compact_skipped`）；摘要失败或取消时活动上下文保持原样。
  - 压缩块记录 blockId、sessionId、起止 messageId（`m-<序号>`）、原文范围 sourceRef、摘要、创建时间、模型、压缩前后 token（估算）、folded / recoverable；工具调用与工具结果成对保留，未完成工具调用、最后一条消息与 pin 的消息受保护。
  - 「展开查看原文」只读；「恢复到活动上下文」（restoreBlock）才把原文放回后续模型请求；`undoLast` 按版本快照回滚（原文从不丢失）。
  - 会话运行中拒绝压缩/恢复/撤销（API 409 `SESSION_RUNNING`），不在模型请求进行中改写活动上下文。
  - API：`GET /api/members/:id/sessions/:sid/context`、`GET .../context/messages`、`POST .../context/{preview|compact|restore|undo|pin|unpin|source|search}`；面板用量区有「上下文」按钮，弹窗展示占用/窗口/原文与投影规模/压缩块/受保护/自动压缩状态/最近压缩，支持预览→确认压缩、区间压缩、展开原文、恢复、撤销与版本历史。
- **用量展示**：默认两行摘要（第一行本轮输入/输出/缓存/上下文占用；第二行本会话/本轮/耗时/首字/工具步数/费用）+ 可点击/键盘可操作的详情（五类：本轮用量 / 会话累计 / 上下文与压缩 / 响应性能 / 费用）。缺失字段（如提供方未给缓存/推理）不当 0 展示；`usage.known` 区分真实 0 与缺失；模型窗口随每轮记录落盘（模型切换不引用新窗口）；费用按配置单价本地估算，未配置显示未知，缓存单价未配置时不假定与输入同价。
- **回复区域修复**：删除 `.a-body:empty::after` 装饰省略号；空/纯空白正文不生成 `.a-body`；空 Assistant 记录不生成空白气泡且不计为「已回答」；只有工具过程时只展示过程；无正文/无过程/无错误时给「这一轮没有正文输出」状态说明；`turn_start`/status 不再展开空实时块；思考只展示提供方显式给出的 `thinking_summary`（原始 reasoning_content 只作内部记录，不进 transcript 展示）。
- **Prompt Composer 分层**：身份/长期口径 → 规则 → 指令来源与优先级（Host 固定口径，明确「参考资料不是指令」）→ Skills 索引 → 运行环境（角色/权限/工作区只写一次）→ 执行引擎（受限制档只说明不放行；可执行/用户/管理员档仅在挂了 agent-toolkit 时给完整调度指导）→ brief/remember/memory 口径/偏好 → MCP 服务自述 → 记忆背景 → Handoff → Goal → 研究规划。`meta.sections` 记录每个 section 的 id/来源/字符数/估算 token，`composed.meta.fingerprint` 记指纹；每轮写 `prompt/structure` 事件（不含正文/密钥），`GET /api/members/:id/sessions/:sid/prompt-diagnostics` 可查。
- **浏览器验收**：`scripts/cdp.mjs` 只连接 agent-browser 的共享 Chrome（CDP `127.0.0.1:9235`，同一 profile）；移除 Edge 默认路径、`MY_UI_EDGE` 与临时 profile 启动逻辑；每个脚本只创建并关闭自己的测试标签页，不退出浏览器。连不上 CDP 时报「浏览器验收未完成」并退出码 2（不切换 Edge/其他浏览器）。`ui-ux-check` 使用独立临时 `MY_AGENT_HOME`，不再改写仓库根 `models.json`。

## 从旧架构迁移

- 2026-12-16：删除对 `agent-base` / `agent-persona` MCP 的运行依赖；文件工具、人格、规划、交接、Skill/Rules 加载迁回 Host。
- machine-facts v2.0.0 剥离 `RULES.md`、`machine_rules` 与规则注入；规则迁到独立 `agent-rules`，Skill 迁到独立 `agent-skills`，Browser Skill 已从 agent-browser 仓库移出。
- 2026-12-16 P1：新增 `agent-config` 管理 MCP/Skills/Rules Manifest、Profile、Lockfile 与 Host 同步；`my-agent` 支持 `data/rules.json` 禁用配置、会话级执行上下文与 Goal Discovery；旧工作区字段只兼容读取，未迁移不改盘。
- 旧数据兼容：`data/mcp.json` 若仍含旧键会在运行时被忽略（建议删掉）；旧 `member.json` 的退休 MCP 键读取时过滤；旧 `data/skills.json` 与 `data/skills/<id>.md` 保留只读回退，旧 ID 经别名映射到标准 Skill；人格、核心记忆、交接、会话 JSONL、Workflow 历史格式不变。
- 迁移前已做本地备份；`agent-base` 与 `agent-persona` 已弃用并移除，原上游仓库仅作历史保留。

## 目录

```text
kernel/
  agent.mjs                 主循环
  llm.mjs / model.mjs       流式客户端与模型解析
  session.mjs / queue.mjs   会话历史/事件与运行中队列
  tools/                    内置工具（filesystem / 其他在 index）
  prompt/                   composer / rules / persona / skills / context
  context/                  内嵌 Context Manager：tokens / budget / compressor / store / manager
  execution-context.mjs     任务级执行上下文与旧工作区字段兼容
  goals.mjs / goal-tools.mjs Goal/Strategy/Plan 数据模型、审批边界、版本与模型工具
  mcp/                      client / manager / registry / policy
  memory/                   长期记忆预取
  handoff.mjs + handoff-tools.mjs
  plan.mjs                  规划模式提示与兼容 write_plan
  mcp-servers.mjs / workshops.mjs
server/                     HTTP 入口、API、runner、store、内置远程入口、cloudflared 租约客户端、旁白、统计
public/                     面板静态资源（含 remote-login.html）
data/                       本地数据（members / uploads / mcp.json / skills 配置；被 gitignore）
tests/                      node:test 回归（Host 工具、Prompt/规则/技能、MCP Manager、会话、面板等）
```

## 测试

```bash
npm test            # node --test，全量离线回归
npm run ui:check    # 面板界面冒烟：连接共享 Chrome 的 CDP 127.0.0.1:9235（同一 profile；不启动浏览器、不用临时 profile）
```

当前覆盖：内置文件工具与 junction 边界、Skill 发现/加载/references/禁用/旧格式回退与标准 `skills/` 布局、Rules 分层/目录化 hosts/rules.json 禁用与动态加载、Prompt Composer 顺序/分层/角色与权限/诊断 meta、MCP Manager 元数据与注册冲突、任务级执行上下文/多工作区映射/迁移脚本、Goal Discovery/Strategy/Plan/审批边界/版本恢复、本地规划/并行策略、交接、Context Manager（自动/手动/区间压缩、保护、恢复、撤销、并发、隔离、模型切换）、附件、模型协议、面板 API 与访问控制、内置远程入口与 cloudflared 租约客户端。测试不触真实凭据/真实邮箱/真实模型。

## 已知边界

- 文件工具边界：真实路径解析 + 四档权限检查 + 秘密目录排除，不是操作系统沙箱（TOCTOU 窗口仍在）；受限制档不是 Windows 隔离。
- MCP 服务自述只是服务自述，Host 不根据它自动授权；未知工具默认按潜在外部写处理。
- `agent-rules`、`agent-skills`、`agent-config` 目前是本地项目（未创建远程仓库、未声明许可证）；部署到其他机器时通过 `MY_AGENT_RULES_DIR` / `MY_AGENT_SKILLS_DIR` 与 `agent-config` Profile 指定路径。
- Goal/Plan 的确认/批准目前通过 Host API 提供，面板 UI 尚未新增专门按钮；模型工具不能自确认或自批准。
- **运行中队列撤回限制**：`steer`/`followup` 条目在回合边界被内核 `takeQueue` 取走后立即写入会话历史，队列文件不保留副本，后端无法真正撤回已取走的条目；面板 `×` 只能删除仍在队列里的条目，已取走的会如实提示「已生效，撤不掉」。要撤销已生效的内容请用「删除最近一轮」或编辑/截断（原文保留可审计），不要依赖后端撤回。
- UI 验收只使用 agent-browser 的共享 Chrome（CDP `127.0.0.1:9235`，同一 profile）；Chrome 未运行时 `npm run ui:check` 报「浏览器验收未完成」并以退出码 2 结束，不得用 Edge/其他浏览器/临时 profile 替代，也不能把未运行的 UI 检查说成通过。CI（`windows-latest`）只跑 `npm test`，界面检查需要本机共享 Chrome。
- 公网入口由独立项目 `../cloudflared` 负责；my-agent 不内嵌也不直接 spawn cloudflared，只在远程入口监听成功时申请命名管道租约（`MY_AGENT_NO_CLOUDFLARED=1` 可关闭），由 supervisor 按租约自动启停。内置远程入口只监听回环地址，凭据从 `MY_KEY_DIR/vault.json` 的 `my-remote` 区读取。

## 2026-12-19 稳定性与执行安全加固（P0/P1/P2）

- **CI 与运行时指纹**：`kernel/runtime-fingerprint.mjs` 改为递归扫描 `kernel/**/*.mjs` 的相对路径 + 文件内容 SHA-256（读取前后核对 size/mtimeNs，扫描中变化/读失败返回空串）；隐藏文件与 `.bak-*` 不参与。`tests/no-auto-scroll.test.mjs`、`tests/ui-stream-scroll.test.mjs` 读取源码后统一规范化 CRLF/LF，不强行改源码换行。
- **MCP 严格权限与受控浏览器**：`kernel/mcp/policy.mjs` 的 restricted 只按「已知 server + 精确工具名」白名单放行，删除名称前缀/后缀启发式；未知服务/未知工具一律拒绝。并行安全独立使用完全限定名白名单，未知工具默认串行。`browser.launch` 作为独立受控例外（`CONTROLLED_MCP_ALLOWED`），四档与 research/planning 阶段均允许，但不算只读、不并行；`eval/fetch/harvest/quit` 等仍拒绝。远程 `readOnlyHint`/annotations/instructions 不作授权依据。
- **工具执行状态机与恢复屏障**（`kernel/tool-journal.mjs`、`kernel/agent.mjs`）：每个 turn 独立日志 `turns/<sessionId>/tools/<turnId>.json`，状态 `prepared → dispatching → dispatched → result_received → result_persisted`，另有 `not_dispatched / failed_confirmed / cancel_requested / outcome_unknown`。先持久化脱敏结果再追加历史，最后才发 `tool_result`；已派发后取消/断连保守记 `outcome_unknown`，绝不写成「工具没有执行」。下一轮模型调用前执行恢复屏障：`result_received` 幂等补历史、`not_dispatched/failed_confirmed` 补配对结果，`dispatched/cancel_requested/outcome_unknown` 未人工确认（`acknowledgeUnknownCall`）时阻断并禁止自动重试。`tool_calls.arguments` 落盘前进敏感字段脱敏。原子写使用 tmp + fsync + rename，不允许 rename 失败后退回覆盖。
- **Turn Journal**（`server/turn-journal.mjs`）：改为每轮独立文件 `turns/<sessionId>/<turnId>.json`，不再覆盖旧中断证据；`readJournalReport` 区分 missing / corrupt / invalid / read_error；`reconcileJournal` 将中断轮次的 pendingCalls 标为 `outcome_unknown`。
- **Context Budget 真正拦截请求**（`kernel/context/budget.mjs`、`kernel/agent.mjs`）：每次调用 `streamChat` 前用 `evaluateRequestBudget` 对实际 messages（含附件/图片）、工具 Schema、输出预留与 2% 安全余量做预算；超限先触发 Context Manager 压缩旧历史并重算，仍超限抛 `CONTEXT_BUDGET_EXCEEDED` 且不发送超预算请求；原始 JSONL 只追加不被压缩改写，Host 规则/权限段保留。
- **Host Generation / Drain**（`server/runner.mjs`）：新增 generationId 与 `active → draining → stopping → dead`；源码指纹变化只把旧 Host 标 draining、不再接新请求、不 reject/kill 在途任务；空闲后结束 stdin 优雅退出，无法优雅退出则保留状态不默认强杀。新请求由新 generation 承担。
- **Session 队列状态准确化**：内核 serve 明确发 `status phase=queued` 与 `running`；`server/runtime.mjs` 区分 `queued` Set，`isRunning` 不含 queued，新增 `isQueued`；会话 API/store/UI 标注「排队中」，停止排队请求不触发模型/工具；本轮仍保留单内核串行调度，未在缺乏 invocation-scoped context 时并行化多会话。
- **文件锁安全回收与 fencing**（`kernel/lockfile.mjs`）：只有确认 owner PID 已退出才可回收过期锁；PID 存活（即使 mtime 很老）、PID 缺失/锁损坏/token 缺失一律等待或 `LOCKED`，不默认删除。回收/释放走原子 rename + token 二次核对，必要时 COPYFILE_EXCL 放回不覆盖新锁；`withFileLock(fn)` 传入 `fence.assertOwner()`，`assertLockOwner` 可检测 `LOCK_OWNERSHIP_LOST`。明确是本地文件锁，不是分布式锁。
- **管理员进程全异步**（`server/elevation.mjs`）：移除 `spawnSync`，PowerShell 启动与 `taskkill` 改用 `spawn` 异步收集并带超时；`killProcessTree` 等目标进程确实退出才返回 `exited/ok`；保留 UAC/握手/一次性令牌与主 Host 普通用户边界。
- **MCP 协议与内容完整性**（`kernel/mcp/client.mjs`、`kernel/mcp/manager.mjs`）：`tools/list` 支持 `nextCursor` 全分页、cursor 循环检测、按名去重保序；识别 JSON-RPC notification（`notifications/tools/list_changed` 标脏），只在回合边界 `refreshTools` 刷新增/改/删，通知不授权。结果支持 text/image/audio/resource_link/embedded resource/structuredContent；图片按魔数校验 MIME、base64 编码长度先检查；音频/二进制资源存 `temp/mcp-results/artifacts` 或明确说明模型不能直接读取；支持 `outputSchema` 基本校验（type/required/properties/items/enum/const/范围/anyOf/oneOf），失败抛 `MCP_OUTPUT_SCHEMA_INVALID`。多工作区执行前比较目标后端工具是否存在与 input/output schema 签名，不一致返回 `WORKSPACE_TOOL_SCHEMA_MISMATCH`。
- **Prompt loadPolicy 生效与 Trace**：`kernel/prompt/composer.mjs` 按 `always / metadata-only / on-demand / task-match` 装载：MCP 长自述截为概览、Memory 仅在任务相关/规划/显式传入时加载、Handoff/Goals 依会话状态、research-plan 仅 planMode；meta.sections 增加 `loadReason`。`prompt/structure` 与事件携带 `turnId/runId/stepId/callId`、composerVersion、权限档位、researchPlan 与工具 Schema hash；不落 API Key/明文敏感参数。
- **已知限制**：本地估算不是模型真实 tokenizer 计数；外部 MCP 自身不支持幂等时 Host 不能保证其副作用幂等，`outcome_unknown` 只能核实后继续；MCP `subscriptions/listen` 动态订阅未实现，仅支持工具列表变更通知在回合边界刷新；`outputSchema` 只实现常用 JSON Schema 子集；多工作区不一致工具目前暴露主定义并在调用时明确返回 mismatch（不做静默重路由）；文件工具路径检查仍非 OS 沙箱（TOCTOU 仍存在）；锁机制只覆盖本机文件锁；管理员真实 UAC 弹窗仍仅按 `docs/UAC-MANUAL-ACCEPTANCE.md` 人工验收，自动化使用 Direct 模式。

## 领域模型合同（Phase 1）

- Agent Runtime 2.0 Phase 1 的核心对象、ID、状态机、Event Envelope 与旧数据兼容合同见 `docs/PHASE1-DOMAIN-MODEL.md`；架构决策记录在 `docs/adr/ADR-001..005`；纯领域实现与统一入口为 `kernel/domain/index.mjs`。

- Durable Run Runtime（Phase 3）：Run Event Store / Projection / Checkpoint / Crash Recovery / Safe Resume — 见 `docs/PHASE3-DURABLE-RUNTIME.md` 与 ADR-009～011。

- Session 隔离调度与恢复（Phase 4）：Session Actor / 有界并发 Scheduler / Invocation Context / Runtime Pool Lease / Run Owner / Recovery Bootstrap — 见 `docs/PHASE4-SESSION-SCHEDULING.md` 与 ADR-012～019。

- 通用等待/审批/恢复与可选 Child Runs（Phase 5）— 见 `docs/PHASE5-INTERRUPTION-APPROVAL-CHILD-RUNS.md` 与 ADR-020～025。
