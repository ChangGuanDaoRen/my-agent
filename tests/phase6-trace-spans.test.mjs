// Phase 6.3：统一 Trace Span —— 稳定 ID、父子关系、关联字段、Child Link、脱敏、无终态不伪装完成。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildUnifiedTrace } from '../server/trace.mjs';

const T = (s) => `2026-12-20T00:00:${String(s).padStart(2, '0')}.000Z`;
const ev = (type, payload = {}, extra = {}) => ({ type, occurredAt: extra.at ?? T(0), runId: extra.runId ?? 'R1', payload, ...extra });

function sampleEvents() {
  return [
    ev('run/created', { request: { text: '你好' } }, { at: T(0) }),
    ev('step/created', { step: { stepId: 'ST1', kind: 'model_generation', sequence: 1, status: 'pending' } }, { at: T(1) }),
    ev('step/started', { step: { stepId: 'ST1', kind: 'model_generation', sequence: 1, status: 'running' } }, { at: T(2) }),
    ev('context/projection', { projectionId: 'cp-abc', fingerprint: 'f123', selectedCount: 2, omittedCount: 1, version: 1 }, { at: T(3) }),
    ev('model/generation', { stepId: 'ST1', modelRequestId: 'mreq-1', projectionId: 'cp-abc', model: 'fake', provider: 'workbuddy', finishReason: 'tool_calls', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }, { at: T(4) }),
    ev('step/completed', { step: { stepId: 'ST1', kind: 'model_generation', sequence: 1, status: 'completed' } }, { at: T(5) }),
    ev('action/proposed', { action: { actionId: 'A1', name: 'read', status: 'proposed', stepId: 'ST2' } }, { at: T(6) }),
    ev('approval/requested', { approval: { approvalId: 'AP1', actionId: 'A1', status: 'pending' } }, { at: T(7) }),
    ev('approval/decided', { approval: { approvalId: 'AP1', actionId: 'A1', status: 'approved', decision: 'approved', decidedBy: 'admin:user' } }, { at: T(8) }),
    ev('action/result_persisted', { action: { actionId: 'A1', name: 'read', status: 'succeeded', stepId: 'ST2' } }, { at: T(9) }),
    ev('observation/created', { observation: { observationId: 'O1', actionId: 'A1' } }, { at: T(10) }),
    ev('child/requested', { childRequest: { requestId: 'creq-1', childRunId: 'R2', status: 'pending', objective: '子任务' } }, { at: T(11) }),
    ev('run/completed', { run: { status: 'completed' } }, { at: T(12) }),
  ];
}

test('buildUnifiedTrace：traceId=runId，run span 为根且稳定可重建', () => {
  const events = sampleEvents();
  const t1 = buildUnifiedTrace({ events, runId: 'R1' });
  const t2 = buildUnifiedTrace({ events, runId: 'R1' });
  assert.equal(t1.traceId, 'R1');
  assert.equal(t1.rootSpanId, t2.rootSpanId);
  const root = t1.spans.find((s) => s.kind === 'run');
  assert.equal(root.parentSpanId, null);
  assert.equal(root.status, 'completed');
  assert.ok(root.startTime !== null && root.endTime !== null);
  assert.deepEqual(t1.spans.map((s) => s.spanId).sort(), t2.spans.map((s) => s.spanId).sort(), 'spanId 稳定');
});

test('Span 合同字段齐全：traceId/spanId/parentSpanId/name/kind/startTime/endTime/status/attributes/links', () => {
  const t = buildUnifiedTrace({ events: sampleEvents(), runId: 'R1' });
  for (const s of t.spans) {
    for (const field of ['traceId', 'spanId', 'parentSpanId', 'name', 'kind', 'startTime', 'endTime', 'status', 'attributes', 'links']) {
      assert.ok(field in s, `${s.kind} span 应有 ${field}`);
    }
  }
});

test('模型生成与 Context Projection 关联：父子关系 + links', () => {
  const t = buildUnifiedTrace({ events: sampleEvents(), runId: 'R1' });
  const gen = t.spans.find((s) => s.kind === 'model_generation');
  const proj = t.spans.find((s) => s.kind === 'context_projection');
  assert.ok(gen && proj);
  assert.equal(gen.modelRequestId, 'mreq-1');
  assert.equal(gen.contextProjectionId, 'cp-abc');
  assert.equal(proj.contextProjectionId, 'cp-abc');
  assert.ok(gen.links.some((l) => l.spanId === proj.spanId), 'model generation link 指向 projection');
  assert.equal(gen.parentSpanId, t.spans.find((s) => s.stepId === 'ST1')?.spanId, '挂在 model step 下');
  assert.equal(gen.attributes.model, 'fake');
  assert.deepEqual(gen.attributes.usage, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
});

test('Action/Approval/Observation 父子链正确', () => {
  const t = buildUnifiedTrace({ events: sampleEvents(), runId: 'R1' });
  const action = t.spans.find((s) => s.kind === 'action' && s.actionId === 'A1');
  const approval = t.spans.find((s) => s.kind === 'approval');
  const observation = t.spans.find((s) => s.kind === 'observation');
  assert.equal(approval.parentSpanId, action.spanId, 'approval 挂 action 下');
  assert.equal(observation.parentSpanId, action.spanId, 'observation 挂 action 下');
  assert.equal(approval.attributes.decidedBy, 'admin:user');
  assert.equal(action.status, 'succeeded');
});

test('Child Run 用 links 关联，不靠时间推断', () => {
  const t = buildUnifiedTrace({ events: sampleEvents(), runId: 'R1' });
  const child = t.spans.find((s) => s.kind === 'child_run');
  assert.ok(child);
  assert.equal(child.childRunId, 'R2');
  assert.ok(child.links.some((l) => l.runId === 'R2' && l.type === 'child_run'), '有 child_run link');
  assert.ok(t.links.some((l) => l.runId === 'R2'));
});

test('脱敏：attributes 不含 apiKey/authorization/正文，只留安全字段', () => {
  const events = [
    ev('run/created', { request: { text: ' SecretAPIKEY' }, apiKey: 'sk-SECRET', authorization: 'Bearer SECRET' }),
    ev('model/generation', { stepId: 'ST1', modelRequestId: 'mreq', apiKey: 'sk-X', text: '完整模型正文', token: 'SECRET' }),
  ];
  const t = buildUnifiedTrace({ events, runId: 'R1' });
  const dump = JSON.stringify(t);
  assert.equal(dump.includes('sk-SECRET'), false);
  assert.equal(dump.includes('Bearer SECRET'), false);
  assert.equal(dump.includes('完整模型正文'), false);
  assert.equal(dump.includes('sk-X'), false);
});

test('无终态事件：run 不伪装 completed，标记 incomplete', () => {
  const events = [ev('run/created', {}), ev('step/created', { step: { stepId: 'ST1', kind: 'model_generation', sequence: 1, status: 'pending' } })];
  const t = buildUnifiedTrace({ events, runId: 'R1' });
  const root = t.spans.find((s) => s.kind === 'run');
  assert.equal(root.status, 'running', '无终态 → running，不伪装 completed');
  assert.equal(root.endTime, null);
  assert.ok(t.incomplete.length > 0, '记录 incomplete');
});

test('空事件流也能构建 trace，不抛异常', () => {
  const t = buildUnifiedTrace({ events: [], runId: 'R-empty' });
  assert.equal(t.traceId, 'R-empty');
  assert.equal(t.spans.length, 1, '只有 run span');
});

// ===== Batch 7 D4：policy_evaluation span 与 Approval↔Interruption links =====
test('D4：approval/requested 派生 policy_evaluation span，并与 approval 互链', () => {
  const events = [
    ev('run/created', {}, { at: T(0) }),
    ev('action/proposed', { action: { actionId: 'A1', name: 'write', status: 'proposed', stepId: 'ST1' } }, { at: T(1) }),
    ev('approval/requested', { approval: { approvalId: 'AP1', actionId: 'A1', status: 'pending', policyVersion: 'pol-v1', actionFingerprint: 'fp-abc' } }, { at: T(2) }),
    ev('interruption/created', { interruption: { interruptionId: 'IT1', kind: 'approval', status: 'pending', payload: { approvalId: 'AP1' } } }, { at: T(3) }),
    ev('run/completed', { run: { status: 'completed' } }, { at: T(4) }),
  ];
  const t = buildUnifiedTrace({ events, runId: 'R1' });
  const policy = t.spans.find((s) => s.kind === 'policy_evaluation');
  assert.ok(policy, '有 policy_evaluation span');
  assert.equal(policy.attributes.effect, 'require_approval');
  assert.equal(policy.attributes.policyVersion, 'pol-v1');
  assert.equal(policy.attributes.actionFingerprint, 'fp-abc');
  const approval = t.spans.find((s) => s.kind === 'approval');
  const interruption = t.spans.find((s) => s.kind === 'interruption');
  assert.ok(policy.links.some((l) => l.spanId === approval.spanId), 'policy→approval link');
  assert.ok(approval.links.some((l) => l.spanId === policy.spanId), 'approval→policy link');
  assert.ok(interruption.links.some((l) => l.spanId === approval.spanId), 'interruption→approval link');
  assert.ok(approval.links.some((l) => l.spanId === interruption.spanId), 'approval→interruption link');
});

test('D4：策略拒绝（TOOL_POLICY_DENIED observation）派生 denied policy_evaluation span', () => {
  const events = [
    ev('run/created', {}, { at: T(0) }),
    ev('action/proposed', { action: { actionId: 'A2', name: 'write', status: 'proposed' } }, { at: T(1) }),
    ev('observation/recorded', { observation: { observationId: 'O1', actionId: 'A2', kind: 'execution_error', payload: { text: 'TOOL_POLICY_DENIED:工具不在当前权限允许名单内：write' } } }, { at: T(2) }),
    ev('run/completed', { run: { status: 'completed' } }, { at: T(3) }),
  ];
  const t = buildUnifiedTrace({ events, runId: 'R2' });
  const policy = t.spans.find((s) => s.kind === 'policy_evaluation');
  assert.ok(policy, '有 policy_evaluation span');
  assert.equal(policy.attributes.effect, 'deny');
  assert.equal(policy.attributes.policyCode, 'TOOL_POLICY_DENIED');
  assert.equal(policy.status, 'denied');
});
