# AGENTS.md — my-agent

本仓库是「本地面板 + 委员服务」。改代码前先读 `README.md` 与 `kernel/`、`server/`、`mcp/` 的分工，不要按别的项目的习惯重排结构。

## 环境与依赖

- Windows 为主，Node 26，纯 JavaScript ES Modules（`.mjs`）。
- **零第三方依赖**：只用 Node 内置模块。要加依赖先说明理由，通常不该加。
- 不引入 Python 项目、数据库、向量库、外部记忆服务；持久化只用本地 JSON / JSONL。
- 不引 `node_modules` 里的东西当运行时依赖（目录里的包是历史遗留，别照着 import）。

## 模块职责

| 路径 | 管什么 |
|---|---|
| `kernel/llm.mjs` | OpenAI 兼容的流式客户端：组请求、读 SSE、吐事件（不含业务提示词） |
| `kernel/model.mjs` | 把委员选的 provider/model 变成一次调用的参数（端点、密钥、思考档位） |
| `kernel/agent.mjs` | 一轮循环：历史、工具、压缩、附件、用量 |
| `kernel/session.mjs` | 模型历史与事件的 JSONL 读写 |
| `kernel/tools.mjs` | 文件工具（read/write/edit/ls/grep/glob/remember）与写边界 |
| `kernel/main.mjs` | 内核进程入口：常驻 `--serve`，或跑一轮 `--json` |
| `kernel/mcp-servers.mjs` | 把 `data/mcp.json` 变成这一轮要起的进程（每个工作区一份 my-workshop） |
| `server/index.mjs` | HTTP 入口、静态文件、访问控制、SSE 挂载 |
| `server/api.mjs` | `/api` 路由（委员、会话、MCP、模型、上传、记忆） |
| `server/runner.mjs` | 起内核进程、转发事件、写 transcript |
| `server/store.mjs` | 委员、会话、记忆、模型的持久化 |
| `public/` | 面板（原生 JS，无构建步骤） |

## 数据与安全

- 不修改用户已有的 `data/`、`models.json`、`vault.json` 或密钥；测试一律用临时目录（`MY_AGENT_HOME` / `MY_KEY_DIR`）。
- 真实 API Key 不进源码、日志、测试、提交。看到明文 key 先停下报告。
- 写权限由 `kernel/tools.mjs` 的 `inside()` 在工具层强制；它是路径校验，不是操作系统沙箱，别把它说成沙箱。
- 面板默认只监听 `127.0.0.1`；`MY_AGENT_HOST` 开局域网必须同时设 `MY_AGENT_TOKEN`。
- 对外抓取（`mcp/search.mjs`）与模型端点不能成为访问本机或内网的通道。

## 测试

- `npm test`（= `node --test`）必须全绿；失败要如实报告，不许写「应该通过」。
- 新增行为配回归测试，优先用本地假服务器复现协议（不打真实 API、不依赖在线 MCP）。
- 改动涉及协议字段（如 DeepSeek 的 `reasoning_content`、`thinking`）时，断言最终请求体，而不是只看中间变量。

## 改法

- 只做被要求的事；不为整洁而重构，不动与目标无关的文件。
- 模型协议差异用 provider 能力配置表达，不按模型名到处 if。
- 模型/上下文/附件这类会花钱的行为，改完要说清默认值来自哪里、怎么覆盖。
- 没验证过的改动不要说成已验证；不确定就说不确定，并说明需要什么条件才能验。

## 界面改动必须实测（2026-12-13）

- 改 `public/`（HTML、JS、CSS）或任何影响界面的接口后，先跑 `npm run ui:check`：它起临时实例与无头 Edge（CDP），断言关键元素真的渲染出来。
- 需要点交互（发消息、队列、菜单、运行键）的，用调试浏览器（`browser` 技能，CDP 9225）实际点一次；只跑单测不算验过界面。
- 跑不了或没跑，报告里必须写「界面未验证」，不许用「代码通过」代替「功能可用」，也不许在开头写「全部完成」。
- `ui:check` 依赖本机 Edge；没有 Edge 就明说缺什么条件，不许跳过不提。

## 工具一律由 MCP 提供（2026-12-13，委员长要求）

- 内核里不能挂「非 MCP」的工具：不往 `chatTools` 里塞本地工具，工具只能来自 MCP 服务（含 `my-agent-base` 这类内部服务）。
- 需要会话上下文（session_id、memberDir）时，由内核在调用前注入参数，不要为此把工具搬回内核。
- 新增工具先落到某个 MCP 的 `tools` 列表，再写测试；只加在内核里的工具视为不合规。

## 测试与冒烟禁止弹浏览器（2026-12-13）

- 任何起临时面板的脚本（`scripts/ui-smoke.mjs`、测试）必须设 `MY_AGENT_NO_BROWSER=1` 与 `MY_AGENT_NO_SIDECARS=1`，端口用随机空闲端口。
- 否则面板启动时会把用户的默认浏览器打开到临时端口，脚本一结束就留下「连接被拒绝」的残页。
- `MY_AGENT_HOME` 必须是系统临时目录；在真实 `data/` 里建测试委员属于事故。
