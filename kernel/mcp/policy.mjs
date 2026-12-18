// 本地工具信任策略：只根据 Host 自己的名单决定并行、研究规划模式放行与旧服务过滤。
import { isResearchPlanToolAllowed } from '../research-plan.mjs';
import { permissionPolicyOf } from '../permissions.mjs';
// 不读取外部 MCP 自报的 readOnlyHint / annotations 作为授权依据。

export const RETIRED_MCP_NAMES = new Set(['persona', 'agent-base', 'my-agent-base']);

// 可并行/规划只读的 Host 内置工具（白名单）。
export const BUILTIN_READONLY = new Set([
  'read', 'ls', 'grep', 'glob', 'find', 'search_sessions', 'skill_load', 'skill_read_reference', 'handoff_read', 'execution_context_read',
  'goal_list', 'goal_get', 'goal_history',
  'memory_context', 'memory_search', 'memory_get', 'memory_recall',
]);

// MCP 的只读动词按后缀认：list / inspect / status / stats / result / wait / validate_program。
// 这是本地策略的保守启发式，不把任意新工具自动当只读；写与未知动词默认串行。
export const PARALLEL_READONLY_SUFFIX = /__(list|inspect|status|stats|result|wait|validate_program)$/;

export function isParallelReadOnly(name) {
  if (typeof name !== 'string' || name === '') return false;
  if (BUILTIN_READONLY.has(name)) return true;
  if (!name.startsWith('mcp__')) return false;
  return PARALLEL_READONLY_SUFFIX.test(name);
}

// 规划模式只放行明确列出的只读/查询工具与 write_plan；未知工具、未登记工具一律拒绝。
export const PLAN_ALLOWED_BUILTIN = new Set([
  'read', 'ls', 'glob', 'find', 'grep', 'search_sessions', 'handoff_read',
  'skill_load', 'skill_read_reference', 'execution_context_read',
  'goal_list', 'goal_get', 'goal_create', 'goal_update', 'goal_ask', 'goal_answer', 'strategy_propose',
  'plan_create', 'plan_revise', 'goal_checkpoint', 'goal_history', 'goal_restore', 'plan_restore',
  'memory_context', 'memory_search', 'memory_get', 'memory_recall',
  'write_plan',
]);

// 允许进入规划模式的 MCP 服务及其工具白名单（按服务名 + 短工具名精确匹配）。
export const PLAN_ALLOWED_MCP = {
  memory: new Set(['memory_context', 'memory_search', 'memory_get', 'memory_recall']),
  search: new Set(['search', 'fetch']),
  machine: new Set(['machine_sections', 'machine_get', 'machine_search']),
  github: new Set([
    'github_get_me', 'github_get_rate_limit', 'github_get_repo', 'github_list_repos',
    'github_list_issues', 'github_get_issue', 'github_list_pull_requests', 'github_get_pull_request',
    'github_search_code', 'github_search_repositories', 'github_search_issues', 'github_get_file',
    'github_list_commits', 'github_list_branches',
  ]),
  // 2026-12-18 委员长令：启动浏览器按任务需要自主，共享 Chrome 的 launch 对中央/受限委员与规划模式同样放行。
  browser: new Set(['doctor', 'tabs', 'launch']),
  'agent-toolkit': new Set(['list', 'capability_list', 'capability_get', 'validate_program', 'workflow_list', 'workflow_validate', 'workflow_status', 'workflow_stats', 'workflow_inspect', 'workflow_result', 'status', 'stats', 'inspect', 'result', 'wait']),
  'my-workshop': new Set(['list', 'capability_list', 'capability_get', 'validate_program', 'workflow_list', 'workflow_validate', 'workflow_status', 'workflow_stats', 'workflow_inspect', 'workflow_result', 'status', 'stats', 'inspect', 'result', 'wait']),
};

export function isPlanAllowed(tool, options = {}) {
  const name = String(tool?.name ?? '');
  if (name === '') return false;
  let base = false;
  if (!name.startsWith('mcp__')) base = PLAN_ALLOWED_BUILTIN.has(name);
  else {
    const at = name.indexOf('__', 5);
    if (at <= 5) return false;
    const server = name.slice(5, at);
    const shortName = name.slice(at + 2);
    const allowed = planAllowedTools(server);
    base = Boolean(allowed && allowed.has(shortName));
  }
  if (!base) return false;
  // 研究阶段禁止规划类工具；规划阶段放行。
  const stage = options?.stage === undefined ? 'planning' : (options.stage === 'planning' ? 'planning' : 'research');
  return isResearchPlanToolAllowed(tool, stage);
}


// 按委员类型×权限档位过滤 MCP 工具：
// - user/admin 特派委员：全部可用；
// - 受限特派委员与中央委员：只读/信息类 MCP 可直接用；agent-toolkit 是受限档位的工作区执行入口，
//   允许全部 Toolkit 工具（由 Toolkit 工作区边界约束）；其他可修改/控制外部系统的 MCP 工具默认拒绝。
// 工作区型服务在多个工作区时会被复制成 `<服务名>-<目录slug>`（见 workshops.mjs）：
// 策略白名单必须按前缀认它，否则多工作区机器上受限档位与规划模式会把 Toolkit 全部拒掉。
const TOOLKIT_SERVERS = new Set(['agent-toolkit', 'my-workshop']);
const TOOLKIT_SERVER_PATTERN = /^(agent-toolkit|my-workshop)-[a-z0-9][a-z0-9-]*$/i;

export function isToolkitServer(server) {
  const name = String(server ?? '');
  return TOOLKIT_SERVERS.has(name) || TOOLKIT_SERVER_PATTERN.test(name);
}

const SYSTEM_INFO_SERVERS = new Set(['memory', 'search', 'machine']);
const READ_ONLY_PREFIX = /^(get|list|search|read|status|stats|info|inspect|describe|doctor|tabs|sections|query|find)/i;

function planAllowedTools(server) {
  if (PLAN_ALLOWED_MCP[server]) return PLAN_ALLOWED_MCP[server];
  if (isToolkitServer(server)) return PLAN_ALLOWED_MCP['agent-toolkit'];
  return null;
}

export function isToolAllowedForMember(tool, member) {
  const name = String(tool?.name ?? '');
  if (name === '') return false;
  if (!name.startsWith('mcp__')) return true;
  const policy = permissionPolicyOf(member);
  if (policy.kind === 'dispatched' && (policy.permissionLevel === 'user' || policy.permissionLevel === 'admin')) return true;
  const at = name.indexOf('__', 5);
  if (at <= 5) return false;
  const server = name.slice(5, at);
  const shortName = name.slice(at + 2);
  if (policy.kind === 'dispatched' && isToolkitServer(server)) return true;
  if (SYSTEM_INFO_SERVERS.has(server)) return true;
  const planAllowed = planAllowedTools(server);
  if (planAllowed && planAllowed.has(shortName)) return true;
  // 未知服务/未知工具在受限与中央角色下默认拒绝，避免新挂一个 MCP 就绕过受限档位。
  return READ_ONLY_PREFIX.test(shortName) && !/eval|harvest|fetch|write|append|send|delete|update|create|run|exec/i.test(shortName);
}
