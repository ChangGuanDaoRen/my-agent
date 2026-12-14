// 派工流程与 MCP 结果通道：提示词必须把「先预检、再跑、用 wait 等」写进标准流程；
// textOf 必须优先用 structuredContent，错误要从结构化错误里取 code 与建议。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBriefing } from '../mcp/base-prompt.mjs';
import { textOf } from '../kernel/mcp.mjs';

test('派工基线：预检、runId+wait、并行独立工序、commit 在验收之后', () => {
  const text = buildBriefing({
    member: { kind: 'dispatched', id: 'm-test' },
    memberDir: 'C:/tmp/member',
    writeRoots: ['C:/tmp/root'],
    workspace: 'C:/tmp/space',
    workspaces: ['C:/tmp/space'],
    workshopServers: [{ serverName: 'my-workshop', workspace: 'C:/tmp/space' }],
    mounted: ['my-workshop'],
  });
  assert.match(text, /validate_program/);
  assert.match(text, /再 mcp__my-workshop(?:-[^_]+)?__wait|__wait/);
  assert.match(text, /不要用 inspect 每两秒看一眼|不要用 inspect/);
  assert.match(text, /commit（promote-file）只在验收通过后做一次/);
});

test('派工基线补充：新执行器动作、取消语义、不许把未验收写成通过', () => {
  const text = buildBriefing({
    member: { kind: 'dispatched', id: 'm-test' },
    memberDir: 'C:/tmp/member',
    writeRoots: ['C:/tmp/root'],
    workspace: 'C:/tmp/space',
    workspaces: ['C:/tmp/space'],
    workshopServers: [{ serverName: 'my-workshop', workspace: 'C:/tmp/space' }],
    mounted: ['my-workshop'],
  });
  // 新动作在提示词里点名，委员才知道有这些工具
  for (const id of ['list-dir', 'extract-document', 'append-file', 'diff-text', 'replace-text']) {
    assert.match(text, new RegExp(id), `提示词要提到 ${id}`);
  }
  // 扫描件不能当抽取成功
  assert.match(text, /扫描件/);
  assert.match(text, /extractable=false/);
  // 取消语义：cancelling ≠ cancelled；wait 超时 ≠ 已停
  assert.match(text, /status=cancelling/);
  assert.match(text, /status=cancelled/);
  assert.match(text, /wait 超时只表示「没等完」/);
  // 汇报不许把没验收写成通过
  assert.match(text, /没跑验收就说「没验收」/);
  // 数组下标引用
  assert.match(text, /items\[0\]\.path/);
  // 摘要不是真值：必须告诉委员用 result 取全文
  assert.match(text, /outputDigest/);
  assert.match(text, /result \{runId, stepId\}/);
  // 实跑模型与默认模型要分开
  assert.match(text, /summary\.models/);
  assert.match(text, /modelIsDefaultOnly/);
});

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
