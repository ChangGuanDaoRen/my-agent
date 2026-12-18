// Hooks / Middleware：统一的生命周期扩展点。
//
// 规则（与任务书一致）：
//   - Hook 有明确触发时机（HOOK_POINTS）、输入 Schema（payload 约定，只读快照）与输出（返回值只作参考记录）。
//   - Hook 不能修改权限：payload 被冻结为只读副本；Hook 的返回值不参与工具路由/审批/权限判断。
//   - Hook 失败或超时不破坏主流程：run() 永不抛错，逐条记录 { hookId, ok, ms, error }。
//   - 执行时间可追踪：每次 run 返回耗时；主循环可把它写进诊断事件。
//   - 只注册 Host 进程内函数（不执行外部动态 JS/第三方代码）；默认注册表为空。
export const HOOK_POINTS = [
  // 生命周期事件
  'session.created', 'turn.started', 'turn.completed', 'turn.failed',
  'tool.called', 'tool.completed', 'context.compacted', 'context.restored',
  'memory.retrieved', 'skill.loaded', 'mcp.connected', 'workflow.started', 'workflow.completed',
  'approval.requested', 'approval.completed',
  // Middleware 点
  'beforeModelCall', 'afterModelResponse', 'beforeToolCall', 'afterToolResult',
  'beforeContextProjection', 'afterContextCompaction', 'sessionLifecycle', 'turnLifecycle',
];

export const DEFAULT_HOOK_TIMEOUT_MS = 3000;

export function createHookRegistry({ hooks = [] } = {}) {
  const entries = new Map();
  const register = (hook) => {
    if (!hook || typeof hook !== 'object') throw new Error('HOOK_BAD_DEFINITION: hook 必须是对象');
    const id = String(hook.id ?? '').trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new Error(`HOOK_BAD_ID:${id || '(空)'}`);
    const point = String(hook.point ?? hook.on ?? '');
    if (!HOOK_POINTS.includes(point)) throw new Error(`HOOK_BAD_POINT:${point}`);
    if (typeof hook.handler !== 'function') throw new Error('HOOK_BAD_HANDLER: handler 必须是函数');
    if (entries.has(id)) throw new Error(`HOOK_DUPLICATE_ID:${id}`);
    entries.set(id, {
      id,
      point,
      enabled: hook.enabled !== false,
      timeoutMs: Number.isFinite(Number(hook.timeoutMs)) && Number(hook.timeoutMs) > 0 ? Number(hook.timeoutMs) : DEFAULT_HOOK_TIMEOUT_MS,
      handler: hook.handler,
      description: String(hook.description ?? ''),
    });
    return listOne(entries.get(id));
  };
  const unregister = (id) => entries.delete(String(id));
  const list = () => [...entries.values()].map(listOne);
  const run = async (point, payload = {}, { timeoutMs = null } = {}) => {
    const runs = [];
    if (!HOOK_POINTS.includes(point)) return { point, ok: true, runs, note: 'unknown hook point (ignored)' };
    const active = [...entries.values()].filter((hook) => hook.enabled && hook.point === point);
    if (active.length === 0) return { point, ok: true, runs };
    // 只读副本：Hook 不能通过修改 payload 影响主流程状态。
    const snapshot = Object.freeze({ ...(payload && typeof payload === 'object' ? payload : {}) });
    for (const hook of active) {
      const startedAt = Date.now();
      const limit = Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), hook.timeoutMs) : hook.timeoutMs;
      let timer = null;
      try {
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('HOOK_TIMEOUT')), limit);
          timer.unref?.();
        });
        const result = await Promise.race([Promise.resolve().then(() => hook.handler(snapshot)), timeout]);
        runs.push({ hookId: hook.id, ok: true, ms: Date.now() - startedAt, result: summarizeResult(result) });
      } catch (error) {
        runs.push({ hookId: hook.id, ok: false, ms: Date.now() - startedAt, error: String(error?.message ?? error).slice(0, 200) });
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    return { point, ok: runs.every((run) => run.ok), runs };
  };
  for (const hook of hooks) register(hook);
  return { register, unregister, list, run };
}

function listOne(entry) {
  return { id: entry.id, point: entry.point, enabled: entry.enabled, timeoutMs: entry.timeoutMs, description: entry.description };
}

function summarizeResult(result) {
  if (result === undefined) return undefined;
  if (result === null || typeof result !== 'object') return String(result).slice(0, 200);
  try {
    const text = JSON.stringify(result);
    return text.length > 500 ? `${text.slice(0, 500)}…` : text;
  } catch {
    return '[unserializable]';
  }
}

/** Host 默认注册表（空）；主循环与测试共用。 */
export const defaultHookRegistry = createHookRegistry();
