// handoff_update / handoff_read 的工具定义：由 my-agent-base MCP 挂出来，不是内核私有工具。
// 会话 id 由内核在调用前注入（和 remember 一样），MCP 进程自己不知道当前会话。
import { emptyHandoff, mergeHandoff, readHandoff, renderHandoff, writeHandoff } from './handoff.mjs';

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
          session_id: { type: 'string', description: '内核注入，模型不用填' },
        },
      },
      execute: async (input = {}) => {
        const sessionId = String(input?.session_id ?? '');
        if (!memberDir || sessionId === '') throw new Error('HANDOFF_NO_CONTEXT:缺少委员目录或会话 id');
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
      parameters: { type: 'object', properties: { session_id: { type: 'string', description: '内核注入，模型不用填' } } },
      execute: async (input = {}) => {
        const sessionId = String(input?.session_id ?? '');
        if (!memberDir || sessionId === '') throw new Error('HANDOFF_NO_CONTEXT:缺少委员目录或会话 id');
        return JSON.stringify((await readHandoff(memberDir, sessionId)) ?? emptyHandoff(), null, 2);
      },
    },
  ];
}
