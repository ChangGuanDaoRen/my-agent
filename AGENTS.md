# AGENTS.md — my-agent

本仓库是 Agent Host：组织委员、会话、模型、工具、Prompt、Skill、Rules、Memory 与面板。改代码前先读 `README.md` 与 `kernel/`、`server/` 及外部资产边界，不要重排结构。

## 环境与依赖

- Windows 为主，Node 26，纯 JavaScript ES Modules（`.mjs`）。
- **零第三方依赖**：运行时只用 Node 内置模块（`node_modules/` 是历史遗留，别照着 import）。
- 不引入 Python 项目、数据库、向量库、外部记忆服务；持久化只用本地 JSON / JSONL。
- 外部资产：Rules 在 `../agent-rules`（默认，可用 `MY_AGENT_RULES_DIR` 覆盖）；Skills 在 `../agent-skills`（标准子目录 `skills/`，可用 `MY_AGENT_SKILLS_DIR` 覆盖）；资产清单/Profile/锁定与同步在本地项目 `../agent-config`；Domain MCP 是独立仓库（cloudflare-mcp / github-mcp / agent-search / agent-browser / email-mcp / machine-facts-mcp / agent-toolkit）。

## 模块职责

| 路径 | 管什么 |
|---|---|
| `kernel/agent.mjs` | 一轮循环：历史、压缩、工具执行、取消、用量；调用 Prompt Composer |
| `kernel/tools/` | Host 内置工具：文件（read/write/edit/ls/grep/glob/find）、会话检索、remember、交接、write_plan、Skill 加载、execution_context_read、goal_*/plan_* |
| `kernel/prompt/` | Prompt Composer：persona、Rules、Skills、上下文/偏好、MCP 服务自述、memory、handoff、plan mode |
| `kernel/mcp/` | 自建 MCP Client、Manager、工具注册表与本地信任策略（不信任远程 annotations） |
| `kernel/memory/` | 每轮长期记忆预取（只调用已连接的 memory MCP） |
| `kernel/handoff.mjs`、`handoff-tools.mjs` | 长任务交接存储与工具 |
| `kernel/plan.mjs` | 规划模式提示词与兼容写工具 write_plan |
| `kernel/goals.mjs`、`goal-tools.mjs` | Goal/Strategy/Plan 数据结构、revision/恢复、用户确认/选策略/批准边界与模型工具 |
| `kernel/execution-context.mjs` | 任务级执行上下文（workspace/cwd/resources/env）与旧 member 工作区字段兼容/迁移 |
| `kernel/mcp-servers.mjs` | 把 `data/mcp.json` 与委员配置变成需启动的外部 MCP 进程（工作区型服务按工作区复制） |
| `kernel/model.mjs`、`llm.mjs` | 模型配置解析与 OpenAI 兼容流式客户端 |
| `kernel/session.mjs`、`queue.mjs` | 会话历史/事件、运行中队列 |
| `kernel/workshops.mjs` | 多工作区到 MCP 服务名的稳定映射 |
| `server/index.mjs`、`api.mjs`、`runner.mjs`、`store.mjs` | HTTP 面板、路由、内核进程转发、委员/会话/Skill 持久化 |
| `server/remote.mjs`、`remote-auth.mjs` | 内置远程入口：登录门（TOTP + 签名 cookie + 失败锁定）与反向代理，随面板同进程启停 |
| `server/cloudflared-lease.mjs` | 向独立项目 `../cloudflared` 申请命名管道租约：远程入口监听时持有、退出时释放，用于按需启停 cloudflared |
| `public/` | 面板（原生 JS，无构建步骤）与远程登录页 |

## 架构边界

- my-agent 不依赖 agent-base / agent-persona MCP；人格、核心记忆、基础文件工具、规划、交接、Skill/Rules 加载都由 Host 自己完成。旧 `persona` / `my-agent-base` / `agent-base` 配置在运行时被忽略（只做旧配置读取兼容）。
- 内置文件工具写边界：真实路径展开后判断；读取全盘（秘密目录默认 C:/my/key，可用 MY_AGENT_SECRET_DIRS/data/secret-dirs.json 配置，入口拒绝）；四档权限（受限制/可执行档没有内置写，write/edit 被工具过滤且路径校验一律拒；用户/管理员档可写除秘密目录外路径）；这不是操作系统沙箱。
- Rules 由 `kernel/prompt/rules.mjs` 每轮现场读取（`global/` → `hosts/my-agent/` 或旧扁平文件 → 项目 AGENTS.md），支持 `data/rules.json` 禁用；修改下一轮生效，不交给模型决定是否加载；Rules 是提示词约束，不是技术权限。
- Skills 采用标准目录 `skills/<name>/SKILL.md`（兼容直接 `<name>/SKILL.md`）：提示词只给 `name + description` 索引，模型用 `skill_load` 按需读全文、`skill_read_reference` 读 `references/`；Skill 不依赖 MCP 源码或运行时。
- 四档权限（不再分委员类型，一律中央委员）：profile.permissionLevel = restricted（受限制，默认：全盘读＋读类 MCP，其余工具均不可用）/ executable（可执行：在受限制基础上，已接 agent-toolkit 且注册工作区时可在注册工作区用其全部工具）/ user（用户：用户化身，可用内置写、process_run 与全部已接 MCP）/ admin（管理员：同用户档，走管理员提升进程，UAC 确认）。Toolkit Workspace 是任务执行资源，不是身份或 Windows 用户；研究规划是会话模式，对所有委员可用；受限制/可执行档不能直接用 process_run。
- 模型工具不能确认 Goal、选 Strategy 或批准 Plan（只有用户 API 的 trusted 函数能做）；目标确认 ≠ 选策略 ≠ 批准执行，批准不授予工具或目录权限。
- MCP 服务自述（initialize instructions）由 Manager 记录进元数据，由 Prompt Composer 作为服务说明消费；不标成全局规则、不自行授权。并行只读、研究规划白名单、按档位的工具路由与审批只看 Host 本地策略（`kernel/mcp/policy.mjs`/`kernel/permissions.mjs`），不看外部 `readOnlyHint`。
- machine-facts 只提供机器事实，不再提供 RULES 或 `machine_rules`；任务相关时按需查询，不每轮全量注入。
- agent-toolkit（旧称 my-workshop）是独立执行引擎：Workflow、能力合同、审批、Detached Worker 不搬进 Host；Host 只做高层任务组织，工作区型服务按工作区复制进程。

## 数据与安全

- 不修改用户已有 `data/`、`models.json`、`vault.json` 或密钥；测试一律用临时目录（`MY_AGENT_HOME` / `MY_KEY_DIR`）。
- 真实 API Key 不进源码、日志、测试、提交。看到明文 key 先停下报告。
- 面板默认只监听 `127.0.0.1`；`MY_AGENT_HOST` 开局域网必须同时设 `MY_AGENT_TOKEN`。
- 内置远程入口与面板同进程，默认监听 `127.0.0.1:8789` 并反代到面板；凭据只读 `MY_KEY_DIR/vault.json` 的 `my-remote` 区。远程入口监听成功后向独立项目 `../cloudflared` 申请命名管道租约，由 supervisor 按租约自动启停 cloudflared；不要在本仓库里直接 spawn cloudflared 或把隧道逻辑搬进来。
- 对外抓取（外部 `search` MCP）与模型端点不能成为访问本机或内网的通道。

## 测试

- `npm test`（= `node --test`）必须全绿；失败如实报告，不许写「应该通过」。
- 新增行为配回归测试，优先临时目录/本地假服务器/假 MCP，不打真实 API、不依赖在线 MCP。
- 改动涉及用户界面时跑 `npm run ui:check`（只连接 agent-browser 的共享 Chrome：CDP 127.0.0.1:9235、同一 profile；连不上就报「浏览器验收未完成」，不许改用 Edge/其他浏览器或临时 profile）；没跑要写「界面未验证」，不许拿单测替代。
- 任何起临时面板的脚本必须设 `MY_AGENT_NO_BROWSER=1` 与 `MY_AGENT_NO_REMOTE=1`，用随机空闲端口与系统临时目录；禁止在真实 `data/` 里建测试委员。若测试需要启用远程入口，必须同时设 `MY_AGENT_NO_CLOUDFLARED=1`（或使用临时 supervisor/管道），不得触发真实 cloudflared。

## 改法

- 只做被要求的事；不为整洁重排无关目录。
- 模型协议差异用 provider 能力配置表达，不按模型名到处 if。
- 模型/上下文/附件这类会花钱的行为，改完说清默认值来源与覆盖方式。
- 没验证过的改动不要说成已验证；不确定就说不确定，并说明还缺什么条件。
