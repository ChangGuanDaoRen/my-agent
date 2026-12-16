# 扩展 my-agent

没有独立插件加载器：`kernel/` 是普通 Node 模块，面板直接启动内核进程。

## 职责归属（2026-12-16 重构后）

| 想加什么 | 改哪里 |
|---|---|
| 模型客户端、SSE、工具调用协议 | `kernel/llm.mjs`、`kernel/model.mjs` |
| Host 内置文件工具（read/write/edit/ls/grep/glob/find） | `kernel/tools/filesystem.mjs`、`kernel/tools/index.mjs` |
| 人格、核心记忆、用户偏好 | `kernel/prompt/persona.mjs`、`kernel/prompt/context.mjs`；数据在委员目录与 `data/preferences.md` |
| 全局/Host/项目规则 | 独立项目 `../agent-rules`（`global/`、`hosts/my-agent.md`）；加载逻辑在 `kernel/prompt/rules.mjs` |
| Skill 标准资产与加载 | 独立项目 `../agent-skills`；加载逻辑在 `kernel/prompt/skills.mjs` |
| Prompt 组装顺序 | `kernel/prompt/composer.mjs` |
| 规划模式 | `kernel/plan.mjs`、`kernel/mcp/policy.mjs` |
| MCP Client / Manager / 工具注册与本地策略 | `kernel/mcp/client.mjs`、`manager.mjs`、`registry.mjs`、`policy.mjs` |
| 外部业务能力（搜索、GitHub、Cloudflare、邮箱、浏览器、机器事实、长期记忆、执行引擎） | 对应独立 Domain MCP 项目（`../agent-search`、`../github-mcp`、`../cloudflare-mcp`、`../email-mcp`、`../agent-browser`、`../machine-facts`、`C:/my/memory/engine`、`../agent-toolkit`） |
| agent 循环、压缩、取消与用量 | `kernel/agent.mjs` |
| 面板接口与持久化 | `server/api.mjs`、`server/store.mjs`、`server/runner.mjs` |
| 网页 | `public/` |

## 加一个能力的最小做法

- Host 自己的基础能力（文件、会话、记忆草稿、交接、规划、Skill 加载）放 `kernel/tools/index.mjs` 并在 `kernel/mcp/policy.mjs` 登记只读/规划策略。
- 业务能力做成独立 Domain MCP 项目（独立仓库、独立测试、无 my-agent 依赖），再在面板「全局设置 → MCP」或 `data/mcp.json` 配置；委员在「委员设置 → MCP」勾选。
- MCP 工具调用名带 `mcp__<服务器名>__` 前缀避免重名；服务自述放 `initialize.instructions`，Host 的 Manager 记录后由 Composer 作为服务说明消费，不当作规则或授权。
- 安全边界：内置文件写工具按真实路径与 `writeRoots` 校验；MCP 只读/审批/规划模式放行只看本地策略，不信任远程注解；未知工具默认按潜在外部写处理。
- 工具签名与失败语义在各自 MCP 的 `tools/list` 描述与 Schema 里写清；Skill 只写任务知识与流程，不复制完整 Schema。

## 加一个 MCP

在面板「全局设置 → MCP」里加 stdio 服务器，或在 `data/mcp.json` 里写：

```json
{
  "demo": {
    "transport": "stdio",
    "command": "node",
    "args": ["C:/tools/demo/server.mjs"],
    "env": {}
  }
}
```

内核只支持 stdio（换行分帧 JSON-RPC），凭据走 vault/环境变量，不写进 `data/mcp.json` 明文。工作区型执行引擎服务使用 `workshopArg` 或 `workspaceArg`，按委员工作区复制进程。
