// Host 内置长任务交接工具（原 agent-base/handoff-tools.mjs 迁入）。
// 会话 id 通过 tool ctx 传入，不再依赖 MCP 进程上下文；保留 session_id 参数兼容旧调用。
import { emptyHandoff, mergeHandoff, readHandoff, renderHandoff, writeHandoff } from './handoff.mjs';

function sessionIdOf(input, ctx) {
  const fromArg = typeof input?.session_id === 'string' ? input.session_id : '';
  const fromCtx = typeof ctx?.sessionId === 'string' ? ctx.sessionId : '';
  return fromArg || fromCtx;
}

export function createHandoffTools(memberDir) {
  return [
    {
      name: 'handoff_update',
      description: '更新本会话的长任务交接：目标、验收、已核实事实、已完成、产物、失败、未决、下一步。默认追加去重，replace:true 才整段替换；只记结论与指针，不复制大段正文。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          goal: { type: 'string' },
          status: { type: 'string' },
          acceptance: { type: 'array', items: { type: 'string' } },
          facts: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, verified: { type: 'boolean' }, source: { type: 'string' } }, required: ['text'] } },
          done: { type: 'array', items: { type: 'string' } },
          files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, note: { type: 'string' }, runId: { type: 'string' } }, required: ['path'] } },
          failures: { type: 'array', items: { type: 'string' } },
          open: { type: 'array', items: { type: 'string' } },
          next: { type: 'array', items: { type: 'string' } },
          replace: { type: 'boolean' },
          session_id: { type: 'string', description: 'Host 自动注入，模型不用填' },
        },
      },
      execute: async (input = {}, ctx = {}) => {
        const sessionId = sessionIdOf(input, ctx);
        if (!memberDir || !sessionId) throw new Error('HANDOFF_NO_CONTEXT:缺少委员目录或会话 id');
        const patch = { ...input };
        delete patch.session_id;
        const current = (await readHandoff(memberDir, sessionId)) ?? emptyHandoff();
        const merged = mergeHandoff(current, patch);
        await writeHandoff(memberDir, sessionId, merged);
        return `已记下交接：${renderHandoff(merged)}`;
      },
    },
    {
      name: 'handoff_read',
      description: '读本会话当前的交接记录（JSON）。每轮开头已经自动放进系统提示词，通常不用再调。',
      parameters: { type: 'object', properties: { session_id: { type: 'string', description: 'Host 自动注入，模型不用填' } } },
      execute: async (input = {}, ctx = {}) => {
        const sessionId = sessionIdOf(input, ctx);
        if (!memberDir || !sessionId) throw new Error('HANDOFF_NO_CONTEXT:缺少委员目录或会话 id');
        return JSON.stringify((await readHandoff(memberDir, sessionId)) ?? emptyHandoff(), null, 2);
      },
    },
  ];
}
