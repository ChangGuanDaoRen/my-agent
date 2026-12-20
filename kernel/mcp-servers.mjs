// 把 data/mcp.json 里的服务定义变成「这个委员这一轮要起的进程」。
// 单独成文件是为了能测：一个委员管多个工作区时，要起多份 my-workshop，
// 服务名与目录的映射一旦错位，工序就会跑到别的工作区里。
import { workshopTargets, workshopServers, workspaceKey } from './workshops.mjs';
import { executionWorkspaces, executionEnv } from './execution-context.mjs';
import { loadModel, TOOLKIT_MODEL } from './model.mjs';
import { RETIRED_MCP_NAMES } from './mcp/policy.mjs';
import { permissionLevelOf } from './permissions.mjs';
import { secretDirs } from './path-policy.mjs';

export function buildMcpServers({ member = {}, memberDir = '', catalog = {}, root = '', executionContext = null } = {}) {
  const ROOT = root;
  // 已退役的 persona / agent-base / my-agent-base 不再启动；旧成员记录里的键被忽略。
  // 旧服务键 my-workshop 与新键 agent-toolkit 按目录里真实存在的配置互相兼容。
  const mounted = [...new Set((Array.isArray(member.mcp) ? member.mcp : [])
    .filter((name) => !RETIRED_MCP_NAMES.has(name))
    .map((name) => {
      if (name === 'my-workshop' && !catalog['my-workshop'] && catalog['agent-toolkit']) return 'agent-toolkit';
      if (name === 'agent-toolkit' && !catalog['agent-toolkit'] && catalog['my-workshop']) return 'my-workshop';
      return name;
    }))];
  // 当前任务的执行工作区来自会话执行上下文（若设置）或旧版 member 工作区兼容回退；
  // Agent 身份不固定绑定 Workspace，同一委员的不同会话可以映射到不同工作区。
  const taskContext = executionContext ?? member.executionContext ?? null;
  const targets = executionWorkspaces({ member, executionContext: taskContext });
  // 多工作区收敛：同一套工作区执行引擎只向模型暴露一套工具，workspace 作为参数路由；
  // 默认工作区 = 任务 cwd 命中的工作区，否则列表第一个（与提示词里的主工作区一致）。
  const cwdTarget = taskContext?.cwd ? (targets.find((item) => workspaceKey(item) === workspaceKey(taskContext.cwd)) ?? '') : '';
  const defaultTarget = cwdTarget || targets[0] || '';
  const taskEnv = executionEnv(taskContext);
  // 车间型服务会被身体复制成多份，所以「已占用名」里要排除它自己，
  // 只算别的服务（memory / browser 那些）——否则单工作区也会被迫改名成 my-workshop-<目录>。
  // 工作区型服务（spec.workshopArg / spec.workspaceArg）按目录复制成多份；名字由配置里的服务键决定，
  // 以 agent-toolkit 为主，仍兼容旧键 my-workshop 与旧字段 workshopArg。
  const isWorkspaceService = (name) => Boolean(catalog[name]?.workshopArg === true || catalog[name]?.workspaceArg === true);
  const workshopServerName = mounted.find((name) => isWorkspaceService(name)) ?? null;
  const takenNames = Object.keys(catalog).filter((name) => !isWorkspaceService(name));
  const workshopMap = workshopServerName
    ? workshopServers(workshopServerName, targets, takenNames)
    : [];
  // 2026-12-20：车间模型固定为 AI Gateway Hub 显式提供者 workbuddy 的 hy4flash-free（唯一思考档位 high），
  // 不跟当前委员选的模型/反代内核/提供方走。面板手动跑自己的实例时不经过这里，仍用 agent-toolkit 自己的配置。
  const workshopLlmEnv = (() => {
    try {
      const llm = loadModel({ ...member, model: { ...TOOLKIT_MODEL } });
      const spec = {
        level: TOOLKIT_MODEL.thinkingLevel ?? '',
        // 统一网关要求请求体带顶层 provider；放进 thinkingSpec 一起传给车间。
        provider: llm.gatewayProvider ?? null,
        // DeepSeek 这类用 thinkingType 表达；llama 的 chat_template_kwargs 在 llm.thinking 里
        thinking: llm.thinking ?? (llm.thinkingType ? { type: llm.thinkingType } : null),
        reasoning_effort: llm.reasoningEffort ?? null,
      };
      // 新前缀 AGENT_TOOLKIT_* 为主；同时写旧 MY_WORKSHOP_* 供旧 my-workshop 服务兼容。
      const pairs = {
        LLM_BASE_URL: llm.baseUrl,
        LLM_KEY: llm.apiKey,
        LLM_MODEL: llm.model,
        LLM_THINKING: JSON.stringify(spec),
      };
      const env = {};
      for (const [key, value] of Object.entries(pairs)) {
        if (value === undefined || value === null || value === '') continue;
        env[`AGENT_TOOLKIT_${key}`] = value;
        env[`MY_WORKSHOP_${key}`] = value;
      }
      return env;
    } catch {
      return {};
    }
  })();
  // 秘密目录只维护一份权威配置（Host 的 path-policy）：启动 Toolkit 时显式传同一套。
  // 只传这一个键，不继承 Host 全部环境变量；Toolkit 侧 AGENT_TOOLKIT_SECRET_DIRS 优先、旧前缀兼容。
  const toolkitSecretEnv = (() => {
    try {
      const dirs = secretDirs(ROOT ? { root: ROOT } : {});
      if (!Array.isArray(dirs) || dirs.length === 0) return {};
      const text = dirs.join(';');
      return { AGENT_TOOLKIT_SECRET_DIRS: text, MY_WORKSHOP_SECRET_DIRS: text };
    } catch {
      return {};
    }
  })();
  // Memory 可信身份由 Host 运行环境注入，模型不能通过工具参数自报；旧 Host 没有此字段才回退 legacy-local。
  const memberId = String(member?.id ?? '').trim() || 'unknown';
  const memoryAgentId = `my-agent:${memberId}`;
  const memoryProfile = {
    name: `my-agent:${permissionLevelOf(member)}`,
    readScopes: ['user_global', 'project_shared', 'agent_private', 'episodic', 'legacy_unclassified'],
    writeScopes: ['user_global', 'project_shared', 'agent_private'],
    allowedProjects: ['*'],
    readAgents: ['my-agent', memoryAgentId],
    allowAdd: true,
    allowSupersede: true,
    // 事件采集仍受 Access Profile 门禁；默认事件策略是最小化（各内容开关关闭）。
    collectEvents: true,
    defaultScope: 'user_global',
  };
  const servers = [];
  for (const name of mounted) {
    const spec = catalog[name];
    if (!spec) continue;
    if (spec.transport !== 'stdio') continue;
    const baseArgs = [...(spec.args ?? [])];
    const baseEnv = { ...(spec.env ?? {}) };
    if (name === 'memory') {
      baseEnv.MEMORY_AGENT_ID = memoryAgentId;
      baseEnv.MEMORY_ACCESS_PROFILE = JSON.stringify(memoryProfile);
    }
    const push = (serverName, args, env, workspace = '', extra = {}) => {
      servers.push({
        serverName,
        ...(workspace ? { workspace } : {}),
        ...extra,
        command: spec.command,
        args,
        env,
        cwd: spec.cwd,
        // 超时可按服务器覆盖：慢服务器（如浏览器）给长一点，本地脚本给短一点。
        ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
        ...(spec.listTimeoutMs ? { listTimeoutMs: spec.listTimeoutMs } : {}),
      });
    };
    // 车间型服务：一个工作区一个进程，把该工作区目录传下去。
    if (isWorkspaceService(name)) {
      const mapping = workshopMap.length > 0 ? workshopMap : workshopServers(name, targets, takenNames);
      if (mapping.length === 0) { push(name, baseArgs, { ...baseEnv, ...taskEnv, ...toolkitSecretEnv }, ''); continue; }
      // 多工作区仍各起一份执行引擎进程（一个进程只认一个工作区），但由 Host 按 workspace 参数路由，
      // 只注册一套工具；单工作区保持原样（不分组、不加参数）。
      const grouped = mapping.length > 1;
      for (const { serverName, workspace } of mapping) {
        const useNewWorkspaceFlag = spec.workspaceArg === true && name === 'agent-toolkit';
        const args = [...baseArgs, useNewWorkspaceFlag ? '--workspace' : '--workshop', workspace];
        const env = { ...baseEnv, ...taskEnv, ...workshopLlmEnv, ...toolkitSecretEnv };
        delete env.MY_WORKSHOP_DATA_DIR;
        delete env.AGENT_TOOLKIT_DATA_DIR;
        const extra = grouped
          ? {
            workspaceGroup: name,
            workspaceEntry: name,
            ...(workspaceKey(workspace) === workspaceKey(defaultTarget) ? { workspaceDefault: true } : {}),
          }
          : {};
        push(serverName, args, env, workspace, extra);
      }
      continue;
    }
    // 旧 contextArg 基础包/人格服务已退役，不再生成上下文参数子进程。
    push(name, baseArgs, baseEnv);
  }
  return servers;
}

