// Phase 5.0：Interruption / Approval / ResumeRequest / ChildRunRequest / ChildResult 领域合同（纯函数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as domain from '../kernel/domain/index.mjs';

const NOW = '2026-12-20T01:00:00.000Z';
const runId = domain.newRunId();
const stepId = domain.newStepId();
const actionId = domain.newActionId();

test('Phase 5 ID：interruption / approval / resume / childreq 规范 ID 与校验', () => {
  for (const type of ['interruption', 'approval', 'resume', 'childreq']) {
    const id = domain.newId(type);
    assert.match(id, new RegExp(`^${domain.ID_PREFIXES[type]}-[0-9a-f-]{36}$`));
    assert.equal(domain.isCanonicalDomainId(type, id), true);
    assert.equal(domain.isValidId(type, id), true);
    assert.equal(domain.isCanonicalDomainId(type, `call_${type}`), false);
  }
});

test('Interruption：字段、kind 枚举、状态转换与终态不可复活', () => {
  const interruption = domain.createInterruption({
    runId, stepId, kind: 'user_input', reason: '等待用户补充目标', requestedBy: 'runtime',
    payload: { question: '选哪个目录？' }, expiresAt: '2026-12-21T00:00:00.000Z',
  }, { now: NOW, id: () => domain.newInterruptionId() });
  assert.equal(interruption.status, 'pending');
  assert.equal(interruption.schemaVersion, 1);
  assert.equal(domain.waitingReasonForInterruption(interruption.kind), 'user_input');
  for (const kind of ['user_input', 'approval', 'external_action', 'child_run', 'outcome_reconciliation']) {
    assert.equal(domain.waitingReasonForInterruption(kind), kind);
  }
  assert.equal(domain.canTransitionInterruption('pending', 'resolved'), true);
  assert.equal(domain.canTransitionInterruption('pending', 'cancelled'), true);
  assert.equal(domain.canTransitionInterruption('resolved', 'pending'), false);
  assert.equal(domain.canTransitionInterruption('resolved', 'cancelled'), false);
  assert.throws(() => domain.transitionInterruption(interruption, 'resolved', { at: NOW }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
  const resolved = domain.transitionInterruption(interruption, 'resolved', { at: NOW, resolution: { answer: 'C:/work' } });
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolvedAt, NOW);
  assert.deepEqual(resolved.resolution, { answer: 'C:/work' });
  assert.throws(() => domain.transitionInterruption(resolved, 'cancelled', { at: NOW }), (e) => e.code === 'INTERRUPTION_ILLEGAL_TRANSITION');
  assert.throws(() => domain.validateInterruption({ ...resolved, resolution: null }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
  assert.throws(() => domain.validateInterruption({ ...interruption, kind: 'magic' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateInterruption({ ...interruption, status: 'done' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.createInterruption({ runId, kind: 'approval', reason: '' }, { now: NOW }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
  const cancelled = domain.transitionInterruption(interruption, 'cancelled', { at: NOW, reason: '用户取消' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(domain.isTerminalInterruptionStatus('resolved'), true);
  assert.equal(domain.isTerminalInterruptionStatus('pending'), false);
});

test('Approval：绑定具体 Action/step/run 与参数指纹，决策幂等/非法转换/终态拒绝', () => {
  const approval = domain.createApproval({
    runId, stepId, actionId, permissionSnapshot: { permissionLevel: 'user', policyVersion: 'p5-local-1' },
    policyVersion: 'p5-local-1', actionFingerprint: 'a'.repeat(64), requestedBy: 'policy',
  }, { now: NOW });
  assert.equal(approval.status, 'pending');
  assert.equal(approval.decision, null);
  assert.equal(domain.canTransitionApproval('pending', 'approved'), true);
  assert.equal(domain.canTransitionApproval('pending', 'denied'), true);
  assert.equal(domain.canTransitionApproval('pending', 'cancelled'), true);
  assert.equal(domain.canTransitionApproval('pending', 'invalidated'), true);
  assert.throws(() => domain.transitionApproval(approval, 'approved', { at: NOW }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
  const approved = domain.transitionApproval(approval, 'approved', { at: NOW, decidedBy: 'user:chair', note: '只批这一次' });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decision, 'approved');
  assert.equal(approved.decidedAt, NOW);
  assert.equal(approved.decidedBy, 'user:chair');
  assert.equal(domain.transitionApproval(approval, 'approved', { at: NOW, decidedBy: 'user:chair', idempotent: true }).status, 'approved');
  const denied = domain.transitionApproval(approval, 'denied', { at: NOW, decidedBy: 'user:chair' });
  assert.equal(denied.status, 'denied');
  assert.throws(() => domain.transitionApproval(denied, 'approved', { at: NOW, decidedBy: 'user:chair' }), (e) => e.code === 'APPROVAL_ILLEGAL_TRANSITION');
  assert.equal(domain.transitionApproval(approved, 'invalidated', { at: NOW, reason: '参数变化' }).status, 'invalidated');
  assert.throws(() => domain.transitionApproval(approved, 'approved', { at: NOW, decidedBy: 'user:chair' }), (e) => e.code === 'APPROVAL_ILLEGAL_TRANSITION');
  assert.throws(() => domain.validateApproval({ ...approved, decision: 'denied' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateApproval({ ...approval, actionFingerprint: '' }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
  assert.throws(() => domain.createApproval({ runId, stepId, actionId, permissionSnapshot: {}, policyVersion: 'p', actionFingerprint: 'x' }, { now: NOW }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
});

test('ResumeRequest：幂等键、resolution、状态转换与必填字段', () => {
  const interruptionId = domain.newInterruptionId();
  const req = domain.createResumeRequest({
    runId, interruptionId, source: 'approval', resolution: { decision: 'approved' }, idempotencyKey: 'idem-1',
  }, { now: NOW });
  assert.equal(req.status, 'pending');
  assert.equal(req.createdAt, NOW);
  assert.equal(req.idempotencyKey, 'idem-1');
  const applied = domain.transitionResumeRequest(req, 'applied', { at: NOW });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.appliedAt, NOW);
  assert.throws(() => domain.transitionResumeRequest(applied, 'rejected', { at: NOW }), (e) => e.code === 'RESUME_ILLEGAL_TRANSITION');
  const rejected = domain.transitionResumeRequest(req, 'rejected', { at: NOW, error: 'RUN_TERMINAL' });
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.error, 'RUN_TERMINAL');
  assert.throws(() => domain.createResumeRequest({ runId, interruptionId, source: 'user', resolution: {}, idempotencyKey: '' }, { now: NOW }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');
  assert.throws(() => domain.createResumeRequest({ runId, interruptionId, source: 'user', resolution: [], idempotencyKey: 'k' }, { now: NOW }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
});

test('ChildRunRequest / ChildResult：父子关联、能力白名单、上下文引用与结果结构', () => {
  const parent = domain.createRun({ memberId: 'm-5', sessionId: 's-5', turnId: 'turn-5', kind: 'primary' }, { now: NOW });
  const parentStep = domain.createStep({ runId: parent.runId, sequence: 2, kind: 'waiting' }, { now: NOW });
  const request = domain.createChildRunRequest({
    parentRunId: parent.runId, parentStepId: parentStep.stepId,
    objective: '独立核对两个文件的差异', input: { files: ['a', 'b'] },
    contextRefs: ['artifact:report-1'], expectedOutput: { format: 'json' },
    allowedCapabilities: ['read', 'grep'], parentSessionId: 's-5', memberId: 'm-5',
  }, { now: NOW });
  assert.equal(request.status, 'requested');
  assert.equal(request.parentRunId, parent.runId);
  assert.equal(request.parentStepId, parentStep.stepId);
  assert.deepEqual(request.contextRefs, ['artifact:report-1']);
  const scheduled = domain.transitionChildRunRequest(request, 'scheduled', { at: NOW });
  assert.equal(scheduled.status, 'scheduled');
  const done = domain.transitionChildRunRequest(scheduled, 'completed', { at: NOW });
  assert.equal(done.status, 'completed');
  assert.throws(() => domain.transitionChildRunRequest(done, 'failed', { at: NOW }), (e) => e.code === 'CHILD_REQUEST_ILLEGAL_TRANSITION');
  assert.throws(() => domain.createChildRunRequest({ parentRunId: parent.runId, parentStepId: parentStep.stepId, objective: '', input: {}, contextRefs: [], expectedOutput: null, allowedCapabilities: [] }, { now: NOW }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD');

  const child = domain.createRun({
    memberId: 'm-5', sessionId: 's-child-5', turnId: 'turn-child-5', kind: 'child',
    parentRunId: parent.runId, parentStepId: parentStep.stepId, childRequestId: request.requestId,
  }, { now: NOW });
  assert.equal(child.kind, 'child');
  assert.equal(child.parentRunId, parent.runId);
  assert.equal(child.parentStepId, parentStep.stepId);
  assert.equal(child.childRequestId, request.requestId);
  assert.notEqual(child.runId, parent.runId);
  assert.throws(() => domain.createRun({ memberId: 'm-5', sessionId: 's-5', turnId: 'turn-5', kind: 'primary', parentStepId: parentStep.stepId }, { now: NOW }), (e) => e.code === 'DOMAIN_FIELD_VALUE');

  const result = domain.createChildResult({
    childRunId: child.runId, parentRunId: parent.runId, requestId: request.requestId,
    status: 'completed', summary: '两文件仅一处差异', output: { diff: ['line 3'] }, artifactRefs: ['artifact:diff-1'], error: null,
  }, { now: NOW });
  assert.equal(result.status, 'completed');
  assert.equal(result.completedAt, NOW);
  assert.deepEqual(result.output, { diff: ['line 3'] });
  assert.throws(() => domain.validateChildResult({ ...result, status: 'unknown' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateChildResult({ ...result, artifactRefs: 'artifact' }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
});
