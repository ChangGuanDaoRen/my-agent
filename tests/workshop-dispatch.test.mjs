// MCP 结果通道：textOf 必须优先用 structuredContent，错误要从结构化错误里取 code 与建议。
import test from 'node:test';
import assert from 'node:assert/strict';
import { textOf } from '../kernel/mcp.mjs';

test('textOf：有 structuredContent 就用它，不要求模型从文本猜', async () => {
  const out = await textOf({ content: [{ type: 'text', text: '{"runId":"r1"}' }], structuredContent: { runId: 'r1', state: 'succeeded' } });
  const parsed = JSON.parse(out);
  assert.equal(parsed.runId, 'r1');
  assert.equal(parsed.state, 'succeeded');
});

test('textOf：结构化错误带 code 与建议；没有结构时退回文本', async () => {
  await assert.rejects(
    () => textOf({ isError: true, content: [{ type: 'text', text: 'x' }], structuredContent: { ok: false, error: { code: 'PROGRAM_INVALID', message: '步骤 id 不合法', hint: '先 list' } } }),
    (error) => /MCP_TOOL_ERROR:PROGRAM_INVALID：步骤 id 不合法（建议：先 list）/.test(error.message),
  );
  await assert.rejects(
    () => textOf({ isError: true, content: [{ type: 'text', text: '纯文本错误' }] }),
    /纯文本错误/,
  );
});
