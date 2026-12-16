# 任务级执行上下文与 Workspace 解耦

## 四个概念

- **Agent 身份**：`my-agent` 委员目录（`persona.md`、`memory/`、`sessions/`、`member.json` 配置）长期存在，不绑定固定目录。
- **Authority**：`member.writeRoots`（中央委员内置文件工具写边界；特派委员无写根限制）、`authority.workspaces`（授权工作区池参考）、MCP/工具策略；发现资源不等于自动获得全部操作权限。
- **Execution Context**：会话级临时上下文 `session.executionContext`，字段 `task`、`workspaces`、`cwd`、`resources`、`env`。
- **Workspace**：执行资源；由 agent-toolkit 管理 `.agent-toolkit/` 数据根、`workflows/`、run staging/output/交付与验证。

## 运行时行为

- 有 `session.executionContext` 时，执行引擎只按其中的 `workspaces` 启动 `--workspace` 进程（可为 0/1/多 个），任务 `env` 传给对应工作区进程；Prompt Composer 显示任务目标、工作区、cwd、资源路径与环境变量名（不显示值），并把任务目录下的 `AGENTS.md` 纳入项目规则。
- 没有任务上下文时：新委员 `workspaceMode: 'unbound'` 返回空工作区列表（不把默认目录冒充为工作区，`agent-toolkit` 仅以无工作区本地能力启动）；旧委员 `workspaceMode: 'legacy-workspaces'` 沿用旧 `workspaces/workshop` 兼容行为。
- 写入边界：中央委员的内置 `write/edit` 只允许 `writeRoots`（固定 `C:/central`）；**特派委员 2026-12-16 起无写根限制（可写任意路径）**。工作流引擎的 staging/promote/交付及 `PATH_OUTSIDE_WORKSHOP` 边界仍按引擎自身策略生效。
- 会话上下文存储在 `member.json` 的对应 session 对象里，不删除会话、历史或旧字段。

## API

```http
GET  /api/members/:id/sessions/:sid/execution-context
POST /api/members/:id/sessions/:sid/execution-context
{ "task": "整理报告", "workspaces": ["C:/work/a"], "cwd": "C:/work/a", "resources": ["C:/work/input.txt"], "env": { "TASK_MODE": "check" } }
{ "clear": true }
```

创建会话时可直接传 `executionContext`。路径必须存在（工作区/cwd 为目录，resource 存在），env 键符合 `[A-Za-z_][A-Za-z0-9_]*`。

## 旧配置迁移

- 旧 `member.json` 的 `workspace` / `workshop` / `workspaces` 继续读取兼容；`memberSummary` 返回 `legacyWorkspaceFields` 与 `workspaceMode` 供诊断。
- `node scripts/migrate-workspace-context.mjs` 默认 dry-run；`--apply` 对每个旧成员先备份 `data/workspace-migration-backups/<memberId>.member.json.bak-<时间>`，再原子补 `authority.workspaces`、`workspaceMode`、`migration.workspaceDecoupledAt`/`legacyWorkspaceFieldsKept`；旧字段不删，可回滚。运行 `npm run migrate:workspaces -- --apply` 同一脚本。
