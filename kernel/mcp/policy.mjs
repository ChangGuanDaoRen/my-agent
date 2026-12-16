// 本地工具信任策略：只根据 Host 自己的名单决定并行、规划模式放行与旧服务过滤。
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
  browser: new Set(['doctor', 'tabs']),
  'agent-toolkit': new Set(['list', 'capability_list', 'capability_get', 'validate_program', 'workflow_list', 'workflow_validate', 'workflow_status', 'workflow_stats', 'workflow_inspect', 'workflow_result', 'status', 'stats', 'inspect', 'result', 'wait']),
  'my-workshop': new Set(['list', 'capability_list', 'capability_get', 'validate_program', 'workflow_list', 'workflow_validate', 'workflow_status', 'workflow_stats', 'workflow_inspect', 'workflow_result', 'status', 'stats', 'inspect', 'result', 'wait']),
};

export function isPlanAllowed(tool) {
  const name = String(tool?.name ?? '');
  if (name === '') return false;
  if (!name.startsWith('mcp__')) return PLAN_ALLOWED_BUILTIN.has(name);
  const at = name.indexOf('__', 5);
  if (at <= 5) return false;
  const server = name.slice(5, at);
  const shortName = name.slice(at + 2);
  const allowed = PLAN_ALLOWED_MCP[server];
  return Boolean(allowed && allowed.has(shortName));
}
