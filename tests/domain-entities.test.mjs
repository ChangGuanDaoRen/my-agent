// Phase 1：核心领域对象的结构、关联、扩展元数据与纯函数工厂/校验器。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as domain from '../kernel/domain/index.mjs';

const NOW = '2026-12-19T04:00:00.000Z';
const UUID = '11111111-1111-4111-8111-111111111111';
const fixed = (type) => `${domain.ID_PREFIXES[type]}-${UUID}`;

function fullFixture() {
  const metadata = { source: 'domain-test', nested: { keep: [1, 2, 3] } };
  const profile = domain.createAgentProfile({ memberId: 'm-1', profileRevision: 2, permissionLevel: 'restricted', displayName: '测试委员', metadata, customProfileField: 'keep-profile' }, { now: NOW });
  const session = domain.createSession({ sessionId: 's-1', memberId: 'm-1', title: '会话一', metadata, customSessionField: 'keep-session' }, { now: NOW });
  const turn = domain.createTurn({ turnId: 'turn-1', memberId: 'm-1', sessionId: 's-1', mode: 'research_plan', researchStage: 'planning', metadata, customTurnField: 'keep-turn' }, { now: NOW });
  const task = domain.createTask({ memberId: 'm-1', sessionId: 's-1', title: '持续任务', metadata, customTaskField: 'keep-task' }, { now: NOW });
  const run = domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1', taskId: task.taskId, kind: 'primary', metadata, customRunField: 'keep-run' }, { now: NOW });
  const step = domain.createStep({ runId: run.runId, sequence: 1, kind: 'model_generation', metadata, customStepField: 'keep-step' }, { now: NOW });
  const action = domain.createAction({ runId: run.runId, stepId: step.stepId, kind: 'tool_call', name: 'read', input: { file_path: 'a.txt' }, providerCallId: 'call_model_1', idempotencyKey: 'idem-1', metadata, customActionField: 'keep-action' }, { now: NOW });
  const observation = domain.createObservation({ runId: run.runId, actionId: action.actionId, stepId: step.stepId, kind: 'action_result', payload: { text: '文件内容', nested: { ok: true } }, summary: '读取完成', metadata, customObservationField: 'keep-observation' }, { now: NOW });
  const checkpoint = domain.createCheckpoint({ runId: run.runId, sequence: 1, snapshotVersion: 1, eventSequence: 5, storageRef: 'memory://preview-only', metadata, customCheckpointField: 'keep-checkpoint' }, { now: NOW });
  const artifact = domain.createArtifact({ runId: run.runId, stepId: step.stepId, taskId: task.taskId, kind: 'report', mediaType: 'text/markdown', storageRef: 'temp/report.md', bytes: 123, sha256: 'a'.repeat(64), metadata, customArtifactField: 'keep-artifact' }, { now: NOW });
  return { profile, session, turn, task, run, step, action, observation, checkpoint, artifact };
}

test('对象结构：十种领域对象可创建、字段齐全、JSON 序列化/校验往返不丢信息', () => {
  const fx = fullFixture();
  const validators = {
    profile: domain.validateAgentProfile,
    session: domain.validateSession,
    turn: domain.validateTurn,
    task: domain.validateTask,
    run: domain.validateRun,
    step: domain.validateStep,
    action: domain.validateAction,
    observation: domain.validateObservation,
    checkpoint: domain.validateCheckpoint,
    artifact: domain.validateArtifact,
  };
  const entityKinds = {
    profile: 'agentProfile', session: 'session', turn: 'turn', task: 'task', run: 'run',
    step: 'step', action: 'action', observation: 'observation', checkpoint: 'checkpoint', artifact: 'artifact',
  };
  for (const [key, value] of Object.entries(fx)) {
    const json = JSON.stringify(value);
    const roundtrip = JSON.parse(json);
    assert.deepEqual(validators[key](roundtrip), value, `${key} JSON 往返应一致`);
    assert.deepEqual(domain.validateEntity(entityKinds[key], roundtrip), value);
    const extensionKey = `custom${key[0].toUpperCase()}${key.slice(1)}Field`;
    assert.equal(roundtrip[extensionKey], value[extensionKey], `${key} 顶层扩展字段必须保留`);
    assert.deepEqual(roundtrip.metadata, { source: 'domain-test', nested: { keep: [1, 2, 3] } }, `${key} metadata 扩展必须保留`);
  }
  assert.equal(fx.profile.role, 'central');
  assert.equal(fx.profile.permissionLevel, 'restricted');
  assert.equal(fx.task.taskId.startsWith('task-'), true);
  assert.equal(fx.run.taskId, fx.task.taskId);
  assert.equal(fx.step.runId, fx.run.runId);
  assert.equal(fx.action.stepId, fx.step.stepId);
  assert.equal(fx.observation.actionId, fx.action.actionId);
  assert.equal(fx.checkpoint.runId, fx.run.runId);
  assert.equal(fx.artifact.stepId, fx.step.stepId);
});

test('结构校验：必需字段缺失、可选字段缺失、字段类型错误与非法状态一律拒绝', () => {
  const fx = fullFixture();
  const missingCases = [
    [domain.validateAgentProfile, fx.profile, ['memberId', 'profileRevision', 'permissionLevel']],
    [domain.validateSession, fx.session, ['sessionId', 'memberId', 'createdAt']],
    [domain.validateTurn, fx.turn, ['turnId', 'memberId', 'sessionId', 'startedAt', 'status']],
    [domain.validateTask, fx.task, ['taskId', 'memberId', 'status', 'createdAt']],
    [domain.validateRun, fx.run, ['runId', 'memberId', 'sessionId', 'turnId', 'status', 'createdAt']],
    [domain.validateStep, fx.step, ['stepId', 'runId', 'sequence', 'kind', 'status']],
    [domain.validateAction, fx.action, ['actionId', 'runId', 'stepId', 'name', 'status', 'createdAt']],
    [domain.validateObservation, fx.observation, ['observationId', 'runId', 'kind', 'createdAt']],
    [domain.validateCheckpoint, fx.checkpoint, ['checkpointId', 'runId', 'sequence', 'snapshotVersion', 'createdAt']],
    [domain.validateArtifact, fx.artifact, ['artifactId', 'kind', 'mediaType', 'storageRef', 'createdAt']],
  ];
  for (const [validate, entity, fields] of missingCases) {
    for (const field of fields) {
      const copy = JSON.parse(JSON.stringify(entity));
      delete copy[field];
      assert.throws(() => validate(copy), (error) => error.code === 'DOMAIN_REQUIRED_FIELD', `${validate.name}.${field} 缺失应拒绝`);
    }
  }
  // 可选字段缺失可以通过
  assert.doesNotThrow(() => domain.validateAgentProfile({ memberId: 'm-1', profileRevision: 1, permissionLevel: 'restricted' }));
  assert.doesNotThrow(() => domain.validateTurn({ turnId: 'turn-1', memberId: 'm-1', sessionId: 's-1', startedAt: NOW, status: 'running' }));
  assert.doesNotThrow(() => domain.validateTask({ taskId: fx.task.taskId, memberId: 'm-1', status: 'planned', createdAt: NOW }));
  assert.doesNotThrow(() => domain.validateRun({ runId: fx.run.runId, memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1', status: 'created', createdAt: NOW }));
  assert.doesNotThrow(() => domain.validateObservation({ observationId: fx.observation.observationId, runId: fx.run.runId, kind: 'user_input', createdAt: NOW }));
  assert.doesNotThrow(() => domain.validateCheckpoint({ checkpointId: fx.checkpoint.checkpointId, runId: fx.run.runId, sequence: 1, snapshotVersion: 1, createdAt: NOW }));
  assert.doesNotThrow(() => domain.validateArtifact({ artifactId: fx.artifact.artifactId, kind: 'text', mediaType: 'text/plain', storageRef: 'temp/x', createdAt: NOW }));

  // 类型与取值错误
  assert.throws(() => domain.validateAgentProfile({ ...fx.profile, profileRevision: '2' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateAgentProfile({ ...fx.profile, permissionLevel: 'root' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateAgentProfile({ ...fx.profile, role: 'dispatched' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateSession({ ...fx.session, createdAt: 'not-a-time' }), (e) => e.code === 'DOMAIN_INVALID_TIMESTAMP');
  assert.throws(() => domain.validateSession({ ...fx.session, title: 123 }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
  assert.throws(() => domain.validateTurn({ ...fx.turn, mode: 'whatever' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateTurn({ ...fx.turn, mode: 'normal', researchStage: 'research' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateRun({ ...fx.run, status: 'unknown-status' }), (e) => e.code === 'DOMAIN_INVALID_STATE');
  assert.throws(() => domain.validateRun({ ...fx.run, status: 'waiting' }), (e) => e.code === 'RUN_WAITING_REASON_REQUIRED');
  assert.throws(() => domain.validateRun({ ...fx.run, status: 'running', waitingReason: 'user_input' }), (e) => e.code === 'RUN_WAITING_REASON_MISMATCH');
  assert.throws(() => domain.validateStep({ ...fx.step, kind: 'magic' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateStep({ ...fx.step, sequence: 0 }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateAction({ ...fx.action, status: 'weird' }), (e) => e.code === 'DOMAIN_INVALID_STATE');
  assert.throws(() => domain.validateAction({ ...fx.action, input: () => {} }), (e) => e.code === 'DOMAIN_JSON_UNSERIALIZABLE');
  assert.throws(() => domain.validateAction({ ...fx.action, metadata: [] }), (e) => e.code === 'DOMAIN_FIELD_TYPE');
  assert.throws(() => domain.validateObservation({ ...fx.observation, kind: 'tool_text' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateCheckpoint({ ...fx.checkpoint, snapshotVersion: 0 }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateArtifact({ ...fx.artifact, sha256: 'xyz' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateArtifact({ ...fx.artifact, bytes: -1 }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateEntity('nope', fx.run), (e) => e.code === 'DOMAIN_UNKNOWN_ENTITY');
  assert.throws(() => domain.validateRun(null), (e) => e.code === 'DOMAIN_ENTITY_INVALID');
  assert.throws(() => domain.validateRun([]), (e) => e.code === 'DOMAIN_ENTITY_INVALID');
});

test('身份/权限/会话模式/Workspace 与 Session/Conversation Line 概念不混用', () => {
  const fx = fullFixture();
  for (const field of ['workspace', 'workspaces', 'workspaceId', 'researchMode', 'researchPlanning', 'sessionMode', 'mode', 'stage', 'researchStage']) {
    assert.throws(() => domain.validateAgentProfile({ ...fx.profile, [field]: 'x' }), (error) => error.code === 'DOMAIN_FIELD_FORBIDDEN', `AgentProfile 不应接受 ${field}`);
  }
  assert.equal(fx.profile.role, 'central');
  assert.equal('researchPlanning' in fx.profile, false);
  assert.equal('workspace' in fx.profile, false);
  for (const field of ['lines', 'lineId', 'activeLineId', 'parentLineId', 'forkMessageId', 'baseRefs', 'startIndex']) {
    assert.throws(() => domain.validateSession({ ...fx.session, [field]: 'x' }), (error) => error.code === 'DOMAIN_FIELD_FORBIDDEN', `Session 不应携带 Conversation Line 字段 ${field}`);
  }
  assert.equal(domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1', kind: 'primary' }).parentRunId, null);
  assert.throws(() => domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1', kind: 'child' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  const parent = domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1' });
  const child = domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1', kind: 'child', parentRunId: parent.runId, attempt: 1 });
  assert.equal(child.parentRunId, parent.runId);
  assert.notEqual(child.runId, parent.runId);
});

test('父级关联与 ID 约束：callId 不能填到 actionId/stepId，child/parent/retry/artifact 关联校验', () => {
  const fx = fullFixture();
  assert.throws(() => domain.createStep({ runId: 'call_1', kind: 'model_generation' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.createAction({ runId: fx.run.runId, stepId: 'call_1', name: 'read' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.validateAction({ ...fx.action, providerCallId: fx.action.actionId }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateRun({ ...fx.run, parentRunId: fx.run.runId, kind: 'child' }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateRun({ ...fx.run, retryOfRunId: fx.run.runId }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
  assert.throws(() => domain.validateObservation({ ...fx.observation, actionId: 'call_1' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.validateObservation({ ...fx.observation, stepId: 'call_1' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.validateArtifact({ ...fx.artifact, runId: null }), (e) => e.code === 'DOMAIN_REQUIRED_FIELD', '有 stepId 必须有 runId');
  assert.throws(() => domain.validateArtifact({ ...fx.artifact, taskId: 'call_1' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.validateTask({ ...fx.task, sessionId: 'bad/session' }), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.throws(() => domain.validateTask({ ...fx.task, goalRevision: 0 }), (e) => e.code === 'DOMAIN_FIELD_VALUE');
});

test('工厂注入：时间与 ID 生成器可注入，便于确定性测试', () => {
  const opts = { now: NOW, id: `run-${UUID}` };
  const run = domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1' }, opts);
  assert.equal(run.runId, `run-${UUID}`);
  assert.equal(run.createdAt, NOW);
  assert.equal(run.startedAt, null);
  const task = domain.createTask({ memberId: 'm-1' }, { now: NOW, id: `task-${UUID}` });
  assert.equal(task.taskId, `task-${UUID}`);
  assert.equal(task.createdAt, NOW);
  const step = domain.createStep({ runId: run.runId }, { id: `step-${UUID}` });
  assert.equal(step.stepId, `step-${UUID}`);
  assert.equal(step.sequence, 1);
  const action = domain.createAction({ runId: run.runId, stepId: step.stepId, name: 'read' }, { now: NOW, newId: (type) => fixed(type) });
  assert.equal(action.actionId, `action-${UUID}`);
  assert.equal(action.createdAt, NOW);
  const obs = domain.createObservation({ runId: run.runId, kind: 'user_input' }, { now: NOW, newId: (type) => `${domain.ID_PREFIXES[type]}-${UUID}` });
  assert.equal(obs.observationId, `obs-${UUID}`);
  const cp = domain.createCheckpoint({ runId: run.runId, sequence: 1 }, { now: NOW, newId: (type) => `checkpoint-${UUID}` });
  assert.equal(cp.checkpointId, `checkpoint-${UUID}`);
  const art = domain.createArtifact({ kind: 'report', mediaType: 'text/plain', storageRef: 'temp/x' }, { now: NOW, newId: (type) => `artifact-${UUID}` });
  assert.equal(art.artifactId, `artifact-${UUID}`);
});
