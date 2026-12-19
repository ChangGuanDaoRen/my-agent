// Phase 1：Domain Event 合同、Legacy Event Envelope v1 双向映射、旧数据兼容解析（纯内存 fixture）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as domain from '../kernel/domain/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOW = '2026-12-19T05:00:00.000Z';

function legacyEvent(overrides = {}) {
  return {
    v: 1,
    eventId: 'evt-abc12-hex99',
    seq: 7,
    memberId: 'm-1',
    sessionId: 's-1',
    turnId: 'turn-1',
    runId: 'run-1-2',
    callId: 'call_model_9',
    stepId: 'step-2',
    timestamp: NOW,
    type: 'tool_result',
    status: 'completed',
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    phase: 'tool',
    text: '累计全文',
    customExtension: { nested: [1, 2], flag: true },
    ...overrides,
  };
}

test('Domain Event 合同：必需字段、schemaVersion 独立、可扩展 payload/未知字段保留', () => {
  const event = domain.createDomainEvent({
    sequence: 3,
    type: 'tool_result',
    memberId: 'm-1',
    sessionId: 's-1',
    turnId: 'turn-1',
    runId: 'run-1-2',
    stepId: 'step-2',
    providerCallId: 'call_model_9',
    actionId: `action-${'11111111-1111-4111-8111-111111111111'}`,
    payload: { status: 'completed', usage: { total_tokens: 15 }, custom: 'keep' },
    topLevelExtension: { a: 1 },
  }, { now: NOW, eventId: 'evt-new-1' });
  assert.equal(event.schemaVersion, 1);
  assert.equal(domain.LEGACY_EVENT_ENVELOPE_VERSION, 1);
  assert.equal(event.occurredAt, NOW);
  assert.equal(event.sequence, 3);
  assert.equal(event.providerCallId, 'call_model_9');
  assert.equal(event.actionId.startsWith('action-'), true);
  assert.deepEqual(event.payload, { status: 'completed', usage: { total_tokens: 15 }, custom: 'keep' });
  assert.deepEqual(event.topLevelExtension, { a: 1 });
  assert.deepEqual(domain.validateDomainEvent(JSON.parse(JSON.stringify(event))), event);
  assert.match(domain.createDomainEvent({ sequence: 1, type: 'x', memberId: 'm-1', sessionId: 's-1' }, { now: NOW }).eventId, /^evt-/);
  assert.throws(() => domain.validateDomainEvent({ ...event, schemaVersion: 2 }), (e) => e.code === 'DOMAIN_EVENT_UNSUPPORTED_SCHEMA_VERSION');
  assert.throws(() => domain.validateDomainEvent({ ...event, sequence: 0 }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateDomainEvent({ ...event, type: '' }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
  assert.throws(() => domain.validateDomainEvent({ ...event, payload: [] }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
  assert.throws(() => domain.validateDomainEvent({ ...event, actionId: 'call_1' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  const missing = { ...event };
  delete missing.eventId;
  assert.throws(() => domain.validateDomainEvent(missing), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
});

test('Legacy Event Envelope v1 → Domain Event：v 与 schemaVersion 分离，seq/timestamp/callId 正确映射，未知扩展不丢', () => {
  const raw = legacyEvent();
  const snapshot = JSON.stringify(raw);
  const legacyChecked = domain.validateLegacyEventEnvelope(raw);
  assert.deepEqual(legacyChecked, raw);
  const mapped = domain.fromLegacyEventEnvelope(raw);
  assert.equal(JSON.stringify(raw), snapshot, '映射不修改原事件对象');
  assert.equal(mapped.schemaVersion, 1);
  assert.notEqual(mapped.v, 1, 'domain event 不沿用旧 v 字段名');
  assert.equal(mapped.eventId, raw.eventId);
  assert.equal(mapped.sequence, raw.seq);
  assert.equal(mapped.occurredAt, raw.timestamp);
  assert.equal(mapped.type, raw.type);
  assert.equal(mapped.memberId, raw.memberId);
  assert.equal(mapped.sessionId, raw.sessionId);
  assert.equal(mapped.turnId, raw.turnId);
  assert.equal(mapped.runId, raw.runId);
  assert.equal(mapped.stepId, raw.stepId);
  assert.equal(mapped.providerCallId, raw.callId);
  assert.equal('actionId' in mapped, false, '旧 callId 绝不能变成 Action ID');
  assert.equal(mapped.payload.status, 'completed');
  assert.deepEqual(mapped.payload.usage, raw.usage);
  assert.equal(mapped.payload.phase, 'tool');
  assert.equal(mapped.payload.text, '累计全文');
  assert.deepEqual(mapped.payload.customExtension, raw.customExtension, '未知扩展字段不能丢');
  const legacyBack = domain.toLegacyEventEnvelope(mapped);
  assert.equal(legacyBack.v, 1);
  assert.equal(legacyBack.seq, raw.seq);
  assert.equal(legacyBack.timestamp, raw.timestamp);
  assert.equal(legacyBack.callId, raw.callId);
  assert.equal(legacyBack.status, 'completed');
  assert.deepEqual(legacyBack.usage, raw.usage);
  assert.deepEqual(legacyBack.customExtension, raw.customExtension);
  assert.equal('schemaVersion' in legacyBack, false);
  assert.throws(() => domain.validateLegacyEventEnvelope({ ...raw, v: 2 }), (e) => e.code === 'EVENT_UNSUPPORTED_ENVELOPE_VERSION');
  assert.throws(() => domain.validateLegacyEventEnvelope({ ...raw, seq: 0 }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateLegacyEventEnvelope({ ...raw, timestamp: 'bad-time' }), (e) => e.code === 'DOMAIN_INVALID_TIMESTAMP');
});

test('Event 映射：actionId 与 callId 保持独立，actionId 不会回填到旧 callId', () => {
  const actionId = `action-${'22222222-2222-4222-8222-222222222222'}`;
  const domainEvent = domain.createDomainEvent({
    sequence: 1,
    type: 'tool_call',
    memberId: 'm-1',
    sessionId: 's-1',
    actionId,
    payload: { tool: 'read' },
  }, { now: NOW, eventId: 'evt-action-only' });
  assert.equal(domainEvent.providerCallId, undefined);
  const legacy = domain.toLegacyEventEnvelope(domainEvent);
  assert.equal(legacy.callId, null, '没有 providerCallId 时 callId 为空，不能拿 actionId 冒充');
  assert.equal(legacy.actionId, actionId);
  const roundtrip = domain.fromLegacyEventEnvelope(legacy);
  assert.equal(roundtrip.actionId, actionId);
  assert.equal(roundtrip.providerCallId, undefined);
  const legacyCall = domain.fromLegacyEventEnvelope(domain.legacyEvent ?? legacyEvent({ callId: 'call_only' }));
  assert.equal(legacyCall.providerCallId, 'call_only');
  assert.equal(legacyCall.actionId, undefined);
});

test('旧 Turn Journal fixture：状态为 Turn 语义、保留历史日志与未知字段、损坏/未知状态明确报错', () => {
  const raw = {
    turnId: 'turn-legacy-1',
    memberId: 'm-1',
    sessionId: 's-1',
    submissionState: 'accepted',
    phase: 'tool',
    startedAt: NOW,
    finishedAt: null,
    status: 'running',
    tools: [{ callId: 'call_1', tool: 'read', state: 'dispatched' }],
    pendingCalls: [{ callId: 'call_1', tool: 'read', state: 'outcome_unknown', runId: 'run-1-1', stepId: 'step-1' }],
    completedCalls: [],
    usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cached_tokens: 0, reasoning_tokens: 0, steps: 1 },
    finalStatus: null,
    customJournalMeta: { keep: true },
  };
  const parsed = domain.parseLegacyTurnJournal(raw);
  assert.equal(parsed.format, 'turn-journal-v1');
  assert.equal(parsed.turnId, raw.turnId);
  assert.equal(parsed.status, 'running');
  assert.deepEqual(parsed.pendingCalls, raw.pendingCalls);
  assert.deepEqual(parsed.journal.customJournalMeta, { keep: true });
  assert.equal(parsed.journal.pendingCalls[0].callId, 'call_1');
  assert.equal(parsed.turn.status, 'running');
  assert.equal(parsed.turn.startedAt, NOW);
  assert.equal('runId' in parsed.turn, false, 'Turn Journal 不直接当 Run');
  assert.throws(() => domain.parseLegacyTurnJournal({ ...raw, status: 'mystery' }), (e) => e.code === 'TURN_UNKNOWN_STATE');
  assert.throws(() => domain.parseLegacyTurnJournal({ ...raw, turnId: '../bad' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.parseLegacyTurnJournal(null), (e) => e.code === 'DOMAIN_ENTITY_INVALID');
});

test('旧 Tool Journal fixture：状态映射到 Action 合法状态，callId 只作为 providerCallId，不生成 Action ID', () => {
  const raw = {
    v: 1,
    turnId: 'turn-legacy-1',
    memberId: 'm-1',
    sessionId: 's-1',
    startedAt: NOW,
    updatedAt: NOW,
    status: 'running',
    customJournalField: 'keep',
    calls: {
      call_1: { callId: 'call_1', tool: 'read', state: 'prepared', status: 'completed', custom: 'a' },
      call_2: { callId: 'call_2', tool: 'write', state: 'dispatched', status: 'completed' },
      call_3: { callId: 'call_3', tool: 'write', state: 'result_persisted', status: 'completed' },
      call_4: { callId: 'call_4', tool: 'write', state: 'result_persisted', status: 'error' },
      call_5: { callId: 'call_5', tool: 'write', state: 'not_dispatched', status: 'error' },
      call_6: { callId: 'call_6', tool: 'write', state: 'cancel_requested', status: 'cancelled' },
      call_7: { callId: 'call_7', tool: 'write', state: 'outcome_unknown', status: 'unknown' },
    },
  };
  const parsed = domain.parseLegacyToolJournal(raw);
  assert.equal(parsed.format, 'tool-journal-v1');
  assert.equal(parsed.journal.customJournalField, 'keep');
  const byId = new Map(parsed.calls.map((call) => [call.callId, call]));
  assert.equal(byId.get('call_1').actionState, 'authorized');
  assert.equal(byId.get('call_2').actionState, 'dispatched');
  assert.equal(byId.get('call_3').actionState, 'succeeded');
  assert.equal(byId.get('call_4').actionState, 'failed_confirmed');
  assert.equal(byId.get('call_5').actionState, 'not_dispatched');
  assert.equal(byId.get('call_6').actionState, 'outcome_unknown');
  assert.equal(byId.get('call_7').actionState, 'outcome_unknown');
  for (const call of parsed.calls) {
    assert.equal(call.providerCallId, call.callId);
    assert.equal('actionId' in call, false, '旧 callId 不等于 Action ID');
    assert.equal(domain.isActionId(call.callId), false);
    assert.equal(domain.ACTION_STATES.includes(call.actionState), true);
  }
  assert.equal(byId.get('call_1').custom, 'a');
  assert.throws(() => domain.parseLegacyToolJournal({ turnId: 'turn-1', calls: { c: { callId: 'c', state: 'unknown-old' } } }), (e) => e.code === 'DOMAIN_UNKNOWN_LEGACY_STATE');
  assert.throws(() => domain.parseLegacyToolJournal({ calls: [] }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
});

test('旧 Conversation State/Line fixture：分支投影字段完整保留，不当成 Session，也不改写旧文件', () => {
  const raw = {
    v: 1,
    sessionId: 's-1',
    activeLineId: 'b-abc',
    lines: {
      main: { id: 'main', parentLineId: null, forkMessageId: null, forkIndex: null, title: '', createdAt: null, status: 'active', baseRefs: [], startIndex: 0 },
      'b-abc': { id: 'b-abc', parentLineId: 'main', forkMessageId: 'm-5', forkIndex: 4, title: '试分支', createdAt: NOW, status: 'active', baseRefs: [0, 1, 2], startIndex: 9, customLineMeta: 'keep' },
      'b-del': { id: 'b-del', parentLineId: 'main', forkMessageId: 'm-2', forkIndex: 1, title: '旧分支', createdAt: NOW, status: 'deleted', baseRefs: [], startIndex: 0 },
    },
    customStateMeta: { keep: true },
  };
  const parsed = domain.parseLegacyConversationState(raw, 's-fallback');
  assert.equal(parsed.format, 'conversation-state');
  assert.equal(parsed.isSession, false);
  assert.equal(parsed.isConversationLineProjection, true);
  assert.equal(parsed.sessionId, 's-1');
  assert.equal(parsed.activeLineId, 'b-abc');
  assert.deepEqual(parsed.lines['b-abc'].baseRefs, [0, 1, 2]);
  assert.equal(parsed.lines['b-abc'].startIndex, 9);
  assert.equal(parsed.lines['b-abc'].forkMessageId, 'm-5');
  assert.equal(parsed.lines['b-abc'].customLineMeta, 'keep');
  assert.equal(parsed.lines['b-del'].status, 'deleted');
  assert.deepEqual(parsed.state.customStateMeta, { keep: true });
  assert.deepEqual(raw.lines['b-abc'].baseRefs, [0, 1, 2], '解析不改输入');
  const line = domain.parseLegacyConversationLine(raw.lines['b-abc']);
  assert.equal(line.format, 'conversation-line');
  assert.equal(line.id, 'b-abc');
  assert.equal(line.forkIndex, 4);
  assert.equal(line.parentLineId, 'main');
  assert.throws(() => domain.parseLegacyConversationState({ ...raw, lines: { main: { baseRefs: [-1] } } }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
  assert.throws(() => domain.parseLegacyConversationState({ lines: { '../x': { id: '../x' } } }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.validateSession({ sessionId: 's-1', memberId: 'm-1', createdAt: NOW, activeLineId: 'b-abc' }), (e) => e.code === 'DOMAIN_FIELD_FORBIDDEN');
});

test('旧 Context State fixture：压缩块/保护/版本保留；它不是 Checkpoint', () => {
  const raw = {
    v: 2,
    sessionId: 's-1',
    updatedAt: NOW,
    branchId: 'b-abc',
    branches: {
      main: { id: 'main', parentBranchId: null, forkMessageId: null, forkIndex: null, createdAt: null, status: 'active', title: '' },
      'b-abc': { id: 'b-abc', parentBranchId: 'main', forkMessageId: 'm-5', forkIndex: 4, createdAt: NOW, status: 'active', title: '分支' },
    },
    blocks: [{
      blockId: 'blk-1', sessionId: 's-1', branchId: 'b-abc', fromId: 'm-1', toId: 'm-4', fromIndex: 0, toIndex: 3,
      summary: '摘要', sourceRef: { file: 'kernel/s-1.jsonl', fromIndex: 0, toIndex: 3 }, folded: true, recoverable: true,
      customBlockMeta: 'keep',
    }],
    pins: ['m-7'],
    branchPins: { main: [] },
    versions: [{ version: 1, at: NOW, branchId: 'b-abc', action: 'compact', snapshot: { blocks: [] } }],
    activeVersion: 1,
    lastCompaction: { blockId: 'blk-1', at: NOW },
    customContextMeta: 'keep',
  };
  const parsed = domain.parseLegacyContextState(raw, 's-fallback');
  assert.equal(parsed.format, 'context-state');
  assert.equal(parsed.version, 2);
  assert.equal(parsed.isCheckpoint, false);
  assert.equal(parsed.branchId, 'b-abc');
  assert.equal(parsed.blocks.length, 1);
  assert.equal(parsed.blocks[0].blockId, 'blk-1');
  assert.equal(parsed.blocks[0].branchId, 'b-abc');
  assert.equal(parsed.blocks[0].customBlockMeta, 'keep');
  assert.deepEqual(parsed.pins, ['m-7']);
  assert.equal(parsed.versions[0].action, 'compact');
  assert.equal(parsed.state.customContextMeta, 'keep');
  assert.deepEqual(raw.blocks[0].sourceRef, { file: 'kernel/s-1.jsonl', fromIndex: 0, toIndex: 3 }, '解析不改输入');
  assert.throws(() => domain.validateCheckpoint(parsed.state), (e) => ['DOMAIN_REQUIRED_FIELD', 'DOMAIN_FIELD_TYPE'].includes(e.code), 'Context State 不能被当成 Checkpoint');
  assert.throws(() => domain.parseLegacyContextState({ ...raw, blocks: 'bad' }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
  assert.throws(() => domain.parseLegacyContextState({ ...raw, blocks: [{}] }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
});

test('Goal / Strategy / Plan 与 Task 边界：只提取引用，不自动创建 Task，不混淆持久目标与普通问答', () => {
  const goal = {
    id: 'g-legacy-1',
    revision: 4,
    selectedStrategyId: 'st-1',
    plans: [
      { id: 'p-1', revision: 2, approved: false },
      { id: 'p-2', revision: 3, approved: true },
    ],
  };
  const refs = domain.legacyGoalRefs(goal);
  assert.deepEqual(refs, { goalId: 'g-legacy-1', goalRevision: 4, strategyId: 'st-1', planId: 'p-2', planRevision: 3 });
  assert.equal('taskId' in refs, false, 'Goal 引用本身不是 Task');
  assert.deepEqual(goal.plans.map((p) => p.id), ['p-1', 'p-2'], '提取引用不改旧 Goal 数据');
  const task = domain.createTask({ memberId: 'm-1', title: '显式创建的持续任务', ...refs }, { now: NOW });
  assert.equal(task.goalId, 'g-legacy-1');
  assert.equal(task.planRevision, 3);
  assert.throws(() => domain.legacyGoalRefs({ id: '../bad' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.equal(domain.LEGACY_DATA_MAP['kernel/<sid>.jsonl'].includes('Session'), true);
  assert.equal(domain.LEGACY_DATA_MAP['turns/<sid>/<turnId>.json'].includes('不是 Run'), true);
  assert.equal(domain.LEGACY_DATA_MAP['kernel/context/<sid>.json'].includes('不是 Checkpoint'), true);
  assert.equal(domain.assertConsistentLegacyMappings(), true);
});

test('领域模块保持纯领域逻辑：不读取存储、不启动进程或连接 MCP/Toolkit', () => {
  const dir = path.join(HERE, '..', 'kernel', 'domain');
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.mjs'));
  assert.ok(files.includes('ids.mjs') && files.includes('entities.mjs') && files.includes('states.mjs') && files.includes('events.mjs') && files.includes('index.mjs'));
  for (const name of files) {
    const source = fs.readFileSync(path.join(dir, name), 'utf8');
    const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
    for (const spec of imports) {
      assert.ok(spec === 'node:crypto' || spec.startsWith('./') || spec === '../permissions.mjs', `${name} 不允许依赖运行时模块：${spec}`);
    }
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/\b(?:readFileSync|writeFileSync|appendFileSync|readFile|writeFile|spawnSync|spawn|execFileSync|execFile|exec|fetch)\s*\(/.test(code), false, `${name} 源码不应含存储/进程/模型/MCP 调用`);
  }
});
