// Phase 6.1 Model Client：归一化事件、错误分类、结果聚合、能力与请求关联（零真实网络/密钥）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createModelClient, normalizeModelEvent, aggregateModelEvents, normalizeModelError, describeCapabilities,
} from '../kernel/model-client/index.mjs';

const baseConfig = { baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model', apiKey: '', contextWindow: 8000, maxTokens: 256 };

/** 假底层 stream：忽略 client 传入的 options，返回预置 chunk 序列。 */
function fakeStream(chunks) {
  return async function* () { for (const chunk of chunks) yield chunk; };
}

test('normalizeModelEvent：底层 chunk 映射为统一事件，reasoning/text/tool_call/usage 全覆盖', () => {
  const ctx = { toolStates: new Map() };
  const out = [
    ...normalizeModelEvent({ type: 'thinking', text: '想' }, ctx),
    ...normalizeModelEvent({ type: 'thinking_summary', text: '摘要' }, ctx),
    ...normalizeModelEvent({ type: 'text', text: '答' }, ctx),
    ...normalizeModelEvent({ type: 'tool_call', index: 0, id: 'c1', name: 'read', args: '{"p"' }, ctx),
    ...normalizeModelEvent({ type: 'tool_call', index: 0, args: ':1}' }, ctx),
    ...normalizeModelEvent({ type: 'usage', usage: { prompt_tokens: 10 } }, ctx),
  ];
  assert.deepEqual(out.map((e) => e.type), [
    'reasoning.delta', 'reasoning_summary.delta', 'text.delta', 'tool_call.started', 'tool_call.delta', 'usage.updated',
  ]);
  assert.equal(out[3].id, 'c1');
  assert.equal(out[4].argsDelta, ':1}');
  const agg = aggregateModelEvents(out);
  assert.equal(agg.reasoning, '想');
  assert.equal(agg.reasoningSummary, '摘要');
  assert.equal(agg.text, '答');
  assert.equal(agg.toolCalls[0].arguments, '{"p":1}');
  assert.equal(agg.usage.prompt_tokens, 10);
});

test('normalizeModelEvent：OpenAI raw chunk 与多工具调用顺序', () => {
  const ctx = { toolStates: new Map() };
  const raw = { choices: [{ delta: { tool_calls: [
    { index: 0, id: 'a', function: { name: 'read', arguments: '{}' } },
    { index: 1, id: 'b', function: { name: 'write', arguments: '{"x":1}' } },
  ] } }] };
  const out = normalizeModelEvent(raw, ctx);
  assert.deepEqual(out.map((e) => e.type), ['tool_call.started', 'tool_call.started']);
  const agg = aggregateModelEvents(out);
  assert.deepEqual(agg.toolCalls.map((c) => c.name), ['read', 'write']);
  assert.equal(agg.toolCalls[1].arguments, '{"x":1}');
});

test('normalizeModelError：全部错误分类，保 cause 不泄密钥', () => {
  const cases = [
    [new Error('LLM_NETWORK:x'), 'network'],
    [new Error('LLM_HTTP_401:x'), 'auth'],
    [new Error('LLM_HTTP_503:x'), 'http'],
    [new Error('LLM_TIMEOUT:3 秒'), 'timeout'],
    [Object.assign(new Error('x'), { name: 'AbortError' }), 'cancelled'],
    [new Error('LLM_ERROR:bad'), 'provider'],
    [new Error('LLM_NO_BASE_URL'), 'protocol'],
    [new Error('unexpected token in JSON'), 'malformed'],
    [new Error('random'), 'unknown'],
  ];
  for (const [err, kind] of cases) assert.equal(normalizeModelError(err).kind, kind, String(err.message));
  const classified = normalizeModelError({ kind: 'network', message: 'x' });
  assert.equal(classified.kind, 'network', '已归一化错误幂等');
});

test('错误诊断不含密钥：cause 只保留 message，不携带 Response/headers', () => {
  const err = Object.assign(new Error('boom'), { response: { headers: { authorization: 'Bearer SECRET' } } });
  const norm = normalizeModelError(err, { requestId: 'r1' });
  assert.equal(JSON.stringify(norm).includes('SECRET'), false);
  assert.equal(norm.requestId, 'r1');
});

test('describeCapabilities：来源于配置，不臆测', () => {
  const caps = describeCapabilities({ contextWindow: 4096, maxTokens: 100, input: ['text'], capabilities: { reasoning: true } });
  assert.equal(caps.reasoning, true);
  assert.equal(caps.imageInput, false);
  assert.equal(caps.contextWindow, 4096);
  assert.equal(caps.maxOutputTokens, 100);
});

test('client.stream：正常流发 response.started/completed，事件带 requestId', async () => {
  const client = createModelClient({ config: baseConfig, stream: fakeStream([]) });
  const events = [];
  for await (const e of client.stream({ messages: [{ role: 'user', content: 'hi' }] })) events.push(e);
  assert.equal(events[0].type, 'response.started');
  assert.equal(events.at(-1).type, 'response.completed');
  assert.ok(events.every((e) => e.requestId === events[0].requestId));
  assert.ok(events[0].fingerprint, '请求有稳定指纹');
});

test('client.generate：多次工具调用、文本与 reasoning 聚合，finishReason=tool_calls', async () => {
  const client = createModelClient({
    config: baseConfig,
    stream: fakeStream([
      { type: 'thinking', text: 'r' },
      { type: 'text', text: 'hello' },
      { type: 'tool_call', index: 0, id: 'c0', name: 'read', args: '{}' },
      { type: 'tool_call', index: 1, id: 'c1', name: 'write', args: '{"a":1}' },
      { type: 'usage', usage: { total_tokens: 42 } },
    ]),
  });
  const result = await client.generate({ messages: [] });
  assert.equal(result.status, 'completed');
  assert.equal(result.finishReason, 'tool_calls');
  assert.equal(result.text, 'hello');
  assert.equal(result.reasoning, 'r');
  assert.deepEqual(result.toolCalls.map((c) => c.name), ['read', 'write']);
  assert.equal(result.usage.total_tokens, 42);
  assert.equal(result.diagnostics.fingerprint.length > 0, true);
  assert.equal(JSON.stringify(result).includes('apiKey'), false);
});

test('client.stream：上游错误归一化后发 response.failed，不抛出', async () => {
  const client = createModelClient({ config: baseConfig, stream: async function* () { throw new Error('LLM_HTTP_500:boom'); } });
  const events = [];
  for await (const e of client.stream({ messages: [] })) events.push(e);
  assert.equal(events.at(-1).type, 'response.failed');
  assert.equal(events.at(-1).error.kind, 'http');
});

test('client.stream：取消发 response.cancelled', async () => {
  const client = createModelClient({ config: baseConfig, stream: async function* () { throw Object.assign(new Error('stop'), { name: 'AbortError' }); } });
  const events = [];
  for await (const e of client.stream({ messages: [] })) events.push(e);
  assert.equal(events.at(-1).type, 'response.cancelled');
  assert.equal(events.at(-1).error.kind, 'cancelled');
});

test('client.generate：无 usage 的响应仍返回 usage=null', async () => {
  const client = createModelClient({ config: baseConfig, stream: fakeStream([{ type: 'text', text: 'ok' }]) });
  const result = await client.generate({ messages: [] });
  assert.equal(result.usage, null);
  assert.equal(result.text, 'ok');
});

test('client.generate：工具参数不完整（非法 JSON）原样保留，交由上层 parse', async () => {
  const client = createModelClient({ config: baseConfig, stream: fakeStream([{ type: 'tool_call', index: 0, id: 'c', name: 'write', args: '{"broken"' }]) });
  const result = await client.generate({ messages: [] });
  assert.equal(result.toolCalls[0].arguments, '{"broken"');
});

test('client：请求关联 ID 稳定、不含密钥', async () => {
  const client = createModelClient({ config: baseConfig, stream: fakeStream([]) });
  const r1 = client.normalizeRequest({ messages: [], requestId: 'fixed-id' });
  assert.equal(r1.requestId, 'fixed-id');
  const r2 = client.normalizeRequest({ messages: [] });
  assert.notEqual(r2.requestId, 'fixed-id');
  assert.ok(r2.requestId.startsWith('mreq-'));
});

test('事件全部带 requestId/provider/model/at 关联字段', async () => {
  const client = createModelClient({
    config: { ...baseConfig, gatewayProvider: 'workbuddy' },
    stream: fakeStream([{ type: 'text', text: 'hi' }, { type: 'usage', usage: { total_tokens: 3 } }]),
  });
  const events = [];
  for await (const e of client.stream({ messages: [] })) events.push(e);
  for (const e of events) {
    assert.ok(e.requestId, `${e.type} 应有 requestId`);
    assert.equal(e.provider, 'workbuddy', `${e.type} 应有 provider`);
    assert.equal(e.model, 'test-model', `${e.type} 应有 model`);
    assert.ok(e.at, `${e.type} 应有时间戳`);
  }
});

test('tool_call.completed：流结束时按累积状态补发，且参数完整', async () => {
  const client = createModelClient({
    config: baseConfig,
    stream: fakeStream([
      { type: 'tool_call', index: 0, id: 'c0', name: 'read', args: '{"p"' },
      { type: 'tool_call', index: 0, args: ':1}' },
      { type: 'tool_call', index: 1, id: 'c1', name: 'write', args: '{"x":2}' },
    ]),
  });
  const events = [];
  for await (const e of client.stream({ messages: [] })) events.push(e);
  const completed = events.filter((e) => e.type === 'tool_call.completed');
  assert.equal(completed.length, 2, '两个工具调用各发一个 completed');
  assert.deepEqual(completed.map((c) => c.index), [0, 1]);
  assert.equal(completed[0].args, '{"p":1}');
  assert.equal(completed[1].name, 'write');
  const agg = aggregateModelEvents(events);
  assert.ok(agg.toolCalls.every((c) => c.complete === true), '结果中工具调用标记 complete');
  assert.equal(agg.toolCalls[0].arguments, '{"p":1}');
});

test('未完成的工具调用不会在流中断时形成 completed', async () => {
  const client = createModelClient({
    config: baseConfig,
    stream: async function* () { yield { type: 'tool_call', index: 0, id: 'c0', name: 'write', args: '{"x"' }; throw new Error('LLM_NETWORK:断流'); },
  });
  const events = [];
  for await (const e of client.stream({ messages: [] })) events.push(e);
  assert.equal(events.some((e) => e.type === 'tool_call.completed'), false, '异常终止不发 completed');
  assert.equal(events.at(-1).type, 'response.failed');
});

test('能力三态：未声明为 unknown，不臆测工具/推理能力', () => {
  const caps = describeCapabilities({ baseUrl: 'x', model: 'm' });
  assert.equal(caps.toolCalling, 'unknown');
  assert.equal(caps.reasoning, 'unknown');
  assert.equal(caps.imageInput, 'unknown');
  assert.equal(caps.contextWindow, null);
  const explicit = describeCapabilities({ baseUrl: 'x', model: 'm', capabilities: { toolCalling: false, reasoning: true, imageInput: false } });
  assert.equal(explicit.toolCalling, false, '显式声明 false 时返回 false');
  assert.equal(explicit.reasoning, true, '显式声明 true 时返回 true');
  assert.equal(explicit.imageInput, false, '显式声明 false 时返回 false');
});

test('已分类错误对象也过白名单：apiKey/headers 字段被剥离', () => {
  const evil = { kind: 'network', message: 'x', apiKey: 'SECRET', headers: { authorization: 'Bearer SECRET' }, requestId: 'r1' };
  const norm = normalizeModelError(evil);
  assert.equal(norm.kind, 'network');
  assert.equal(norm.requestId, 'r1');
  assert.equal(JSON.stringify(norm).includes('SECRET'), false);
  assert.equal('apiKey' in norm, false);
  assert.equal('headers' in norm, false);
});

test('工具描述以领域形状传给底层 Adapter，不被 Model Client 双重 wire 化', async () => {
  let receivedTools = null;
  const client = createModelClient({
    config: baseConfig,
    stream: async function* (opts) { receivedTools = opts.tools; yield { type: 'text', text: 'ok' }; },
  });
  const domainTool = { name: 'read', description: '读文件', parameters: { type: 'object', properties: { path: { type: 'string' } } } };
  await client.generate({ messages: [], tools: [domainTool] });
  assert.deepEqual(receivedTools, [domainTool], '传给 llm.mjs 的仍是领域工具形状');
  assert.equal(receivedTools[0].name, 'read', 'wire 转换只由底层 Adapter 做一次');
});
