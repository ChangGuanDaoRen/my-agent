// Phase 1：ID 规范与状态机（纯领域合同，不读写存储/不启动工具）。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as domain from '../kernel/domain/index.mjs';

const UUID = '00000000-0000-4000-8000-000000000001';

test('ID：每种领域对象生成合法且唯一的前缀 UUID', () => {
  for (const type of domain.DOMAIN_OBJECT_ID_TYPES) {
    const seen = new Set();
    for (let i = 0; i < 50; i += 1) {
      const id = domain.newId(type);
      assert.match(id, new RegExp(`^${domain.ID_PREFIXES[type]}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`));
      assert.equal(seen.has(id), false, `${type} 连续生成的 ID 不应重复`);
      seen.add(id);
      assert.equal(domain.isCanonicalDomainId(type, id), true);
      assert.equal(domain.isValidId(type, id), true);
      assert.equal(domain.assertValidId(type, id), id);
    }
  }
  assert.equal(domain.isEventId(domain.newEventId()), true);
  assert.equal(domain.newActionId({ generateUuid: () => UUID }), `action-${UUID}`);
  assert.throws(() => domain.newId('unknown'), (e) => e.code === 'DOMAIN_UNKNOWN_ID_TYPE');
  assert.throws(() => domain.newId('run', { generateUuid: () => 'not-a-uuid' }), (e) => e.code === 'DOMAIN_ID_GENERATOR_INVALID');
  assert.throws(() => domain.newId('run', { generateUuid: () => { throw new Error('boom'); } }), (e) => e.code === 'DOMAIN_ID_GENERATOR_FAILED');
});

test('ID：非法字符、空值、超长、路径穿越与错误类型前缀一律拒绝', () => {
  const badIds = ['', ' ', null, undefined, 123, 'run-', 'run-not-uuid', `run-${UUID}-extra`, '../x', 'run-../../etc/passwd', 'run-123/456', 'run-123\\456', 'C:run', `run-${UUID}\n`, 'x'.repeat(200)];
  for (const value of badIds) {
    assert.equal(domain.isCanonicalDomainId('run', value), false, `应拒绝 ${String(value)}`);
  }
  for (const value of ['', ' ', null, '../x', 'run-../../etc/passwd', 'run-123/456', 'run-123\\456', 'C:run', `run-${UUID}\n`, 'x'.repeat(200), '.', '..']) {
    assert.equal(domain.isPathSafeId(value), false, `路径安全应拒绝 ${String(value)}`);
  }
  assert.equal(domain.isCanonicalDomainId('action', `run-${UUID}`), false, '前缀必须匹配对象类型');
  for (const kind of ['action', 'observation', 'checkpoint', 'artifact', 'task']) {
    assert.throws(() => domain.assertValidId(kind, 'call_1'), (e) => e.code === 'DOMAIN_INVALID_ID');
  }
  assert.throws(() => domain.assertPathSafeId('../secret'), (e) => e.code === 'DOMAIN_INVALID_PATH_ID');
  assert.equal(domain.isPathSafeId('turn-abc_1'), true);
  assert.equal(domain.isPathSafeId('a..b'), false, '路径段内也不接受 ..');
});

test('ID：旧格式 Session/Turn/Message/Line/Run/Step/Event 与 providerCallId 各自独立', () => {
  assert.equal(domain.isSessionId('s-legacy-1'), true);
  assert.equal(domain.isSessionId('..'), false);
  assert.equal(domain.isSessionId('a/b'), false);
  assert.equal(domain.isSessionId('s-' + 'a'.repeat(130)), false);
  assert.equal(domain.isTurnId('turn-abc'), true);
  assert.equal(domain.isTurnId('t1'), true);
  assert.equal(domain.isTurnId('turn/../../x'), false);
  assert.equal(domain.isMessageId('m-1'), true);
  assert.equal(domain.isMessageId('m-0'), false);
  assert.equal(domain.isMessageId('msg-1'), false);
  assert.equal(domain.isLineId('main'), true);
  assert.equal(domain.isLineId('b-abc'), true);
  assert.equal(domain.isLineId('../main'), false);
  assert.equal(domain.isRunId('run-1-1'), true);
  assert.equal(domain.isRunId('run-1'), false);
  assert.equal(domain.isStepId('step-1'), true);
  assert.equal(domain.isStepId('step-0'), false);
  assert.equal(domain.isEventId('evt-abc-12'), true);
  assert.equal(domain.isEventId('evt-abc'), false);
  assert.equal(domain.isProviderCallId('call_1'), true);
  assert.equal(domain.isProviderCallId(''), false);
  // callId 永远不能被当作 Action ID；反之新 Action ID 也不是 providerCallId 混淆依据
  assert.equal(domain.isActionId('call_1'), false);
  assert.equal(domain.isActionId('c1'), false);
  assert.equal(domain.isActionId(`action-${UUID}`), true);
  assert.throws(() => domain.assertDomainId('action', 'call_1'), (e) => e.code === 'DOMAIN_INVALID_ID');
  assert.equal(domain.assertDomainId('run', 'run-1-1'), 'run-1-1');
  assert.equal(domain.assertDomainId('step', 'step-1'), 'step-1');
  assert.equal(domain.assertDomainId('task', `task-${UUID}`), `task-${UUID}`);
  assert.equal(domain.isKnownState('run', 'created'), true);
  assert.equal(domain.isKnownState('action', 'outcome_unknown'), true);
});

for (const [kind, statesKey, transitionsKey] of [
  ['run', 'RUN_STATES', 'RUN_TRANSITIONS'],
  ['step', 'STEP_STATES', 'STEP_TRANSITIONS'],
  ['action', 'ACTION_STATES', 'ACTION_TRANSITIONS'],
  ['task', 'TASK_STATES', 'TASK_TRANSITIONS'],
]) {
  test(`状态机 ${kind}：声明合法转移全部可通过，终态/同态/未知态全部拒绝`, () => {
    assert.deepEqual(domain[statesKey], domain.statesFor(kind));
    assert.deepEqual(domain.terminalStatesFor(kind), domain.STATE_MACHINES[kind].terminal);
    assert.deepEqual(domain.transitionTable(kind), domain[transitionsKey]);
    for (const from of domain[statesKey]) {
      for (const to of domain[transitionsKey][from]) {
        const options = {};
        if (kind === 'run' && to === 'waiting') options.waitingReason = 'user_input';
        if (kind === 'run' && from === 'interrupted') options.resume = true;
        if (kind === 'action' && from === 'outcome_unknown') options.verified = true;
        assert.equal(domain.canTransition(kind, from, to, options), true, `${kind}: ${from} → ${to} 应合法`);
        assert.equal(domain.assertTransition(kind, from, to, options), true);
      }
      assert.equal(domain.canTransition(kind, from, from), false, `${kind} 同状态不是有效迁移`);
      assert.throws(() => domain.assertTransition(kind, from, from), (e) => e.code === `${kind.toUpperCase()}_ILLEGAL_TRANSITION`);
      for (const terminal of domain.terminalStatesFor(kind)) {
        if (terminal === from) continue;
      }
    }
    for (const terminal of domain.terminalStatesFor(kind)) {
      for (const next of domain[statesKey]) {
        if (terminal === 'completed' && kind === 'task' && next === 'archived') continue;
        if (terminal === 'failed' && kind === 'task' && next === 'archived') continue;
        if (terminal === 'cancelled' && kind === 'task' && next === 'archived') continue;
        assert.equal(domain.canTransition(kind, terminal, next), false, `${kind} 终态 ${terminal} 不应回到 ${next}`);
        assert.throws(() => domain.assertTransition(kind, terminal, next), (e) => e.code === `${kind.toUpperCase()}_ILLEGAL_TRANSITION`);
      }
    }
    assert.equal(domain.canTransition(kind, 'made-up-state', 'running'), false);
    assert.throws(() => domain.assertTransition(kind, 'made-up-state', 'running'), (e) => e.code === `${kind.toUpperCase()}_UNKNOWN_STATE`);
    assert.throws(() => domain.assertTransition(kind, domain[statesKey][0], 'made-up-state'), (e) => e.code === `${kind.toUpperCase()}_UNKNOWN_STATE`);
  });
}

test('Run：waitingReason 与 waiting 必须匹配；interrupted 恢复必须显式 resume；转换不改输入', () => {
  const validAt = '2026-12-19T01:02:03.000Z';
  assert.equal(domain.canTransitionRun('running', 'waiting'), false);
  assert.throws(() => domain.assertRunTransition('running', 'waiting'), (e) => e.code === 'RUN_WAITING_REASON_REQUIRED');
  assert.throws(() => domain.assertRunTransition('running', 'waiting', { waitingReason: 'bad' }), (e) => e.code === 'RUN_WAITING_REASON_INVALID');
  assert.equal(domain.canTransitionRun('running', 'waiting', { waitingReason: 'outcome_reconciliation' }), true);
  assert.equal(domain.validateRunWaitingReason('waiting', 'approval'), true);
  assert.throws(() => domain.validateRunWaitingReason('running', 'approval'), (e) => e.code === 'RUN_WAITING_REASON_MISMATCH');
  assert.throws(() => domain.validateRunWaitingReason('waiting', null), (e) => e.code === 'RUN_WAITING_REASON_REQUIRED');
  assert.throws(() => domain.assertRunTransition('running', 'completed', { waitingReason: 'approval' }), (e) => e.code === 'RUN_WAITING_REASON_MISMATCH');

  const created = domain.createRun({ memberId: 'm-1', sessionId: 's-1', turnId: 'turn-1' });
  const frozen = JSON.stringify(created);
  const running = domain.transitionRun(created, 'running', { at: validAt });
  assert.equal(JSON.stringify(created), frozen, 'transitionRun 不修改原对象');
  assert.equal(running.status, 'running');
  assert.equal(running.startedAt, validAt);
  const waiting = domain.transitionRun(running, 'waiting', { waitingReason: 'user_input', at: validAt });
  assert.equal(waiting.waitingReason, 'user_input');
  const resumed = domain.transitionRun(waiting, 'running', { at: validAt });
  assert.equal(resumed.waitingReason, null, '离开 waiting 清理 waitingReason');
  const completed = domain.transitionRun(resumed, 'completed', { at: validAt });
  assert.equal(completed.finishedAt, validAt);
  assert.equal(domain.isTerminalState('run', 'completed'), true);
  assert.equal(domain.isTerminalState('run', 'interrupted'), false);
  assert.equal(domain.canTransitionRun('interrupted', 'running'), false);
  assert.throws(() => domain.transitionRun({ ...running, status: 'interrupted' }, 'running'), (e) => e.code === 'RUN_RESUME_REQUIRES_EXPLICIT');
  const resumedAgain = domain.transitionRun({ ...running, status: 'interrupted', finishedAt: validAt }, 'running', { resume: true, at: validAt });
  assert.equal(resumedAgain.status, 'running');
  assert.equal(resumedAgain.finishedAt, null);
});

test('Action：outcome_unknown 只能人工核实后进入已确认状态，绝不自动重新派发', () => {
  const base = domain.createAction({ runId: 'run-1-1', stepId: 'step-1', name: 'write', providerCallId: 'call_abc' });
  assert.equal(base.actionId.startsWith('action-'), true);
  assert.equal(base.providerCallId, 'call_abc');
  assert.equal(domain.canTransitionAction('dispatched', 'outcome_unknown'), true);
  assert.equal(domain.canTransitionAction('outcome_unknown', 'succeeded'), false);
  assert.throws(() => domain.assertActionTransition('outcome_unknown', 'succeeded'), (e) => e.code === 'ACTION_OUTCOME_UNKNOWN_REQUIRES_VERIFICATION');
  for (const target of ['dispatched', 'dispatching', 'authorized', 'awaiting_approval', 'proposed']) {
    assert.equal(domain.canTransitionAction('outcome_unknown', target, { verified: true }), false, `outcome_unknown → ${target} 不得重新派发`);
    assert.throws(() => domain.assertActionTransition('outcome_unknown', target, { verified: true }), (e) => e.code === 'ACTION_OUTCOME_UNKNOWN_NO_REDISPATCH');
  }
  assert.equal(domain.canTransitionAction('outcome_unknown', 'failed_confirmed', { verified: true }), true);
  assert.equal(domain.canTransitionAction('outcome_unknown', 'not_dispatched', { verified: true }), true);
  assert.equal(domain.canTransitionAction('outcome_unknown', 'cancelled', { verified: true }), true);
  const at = '2026-12-19T02:00:00.000Z';
  const dispatch = domain.transitionAction(base, 'authorized', { at });
  const dispatching = domain.transitionAction(dispatch, 'dispatching', { at });
  const dispatched = domain.transitionAction(dispatching, 'dispatched', { at });
  assert.equal(dispatched.dispatchedAt, at);
  const unknown = domain.transitionAction(dispatched, 'outcome_unknown', { at });
  assert.equal(unknown.status, 'outcome_unknown');
  assert.equal(domain.isTerminalState('action', 'outcome_unknown'), false, 'outcome_unknown 不是终态但处于待核实冻结');
  assert.equal(domain.ACTION_FROZEN_STATES.includes('outcome_unknown'), true);
  assert.throws(() => domain.transitionAction(unknown, 'succeeded', { at }), (e) => e.code === 'ACTION_OUTCOME_UNKNOWN_REQUIRES_VERIFICATION');
  const verified = domain.transitionAction(unknown, 'succeeded', { verified: true, at });
  assert.equal(verified.status, 'succeeded');
  assert.equal(verified.finishedAt, at);
  assert.equal(dispatched.status, 'dispatched');
  for (const terminal of domain.ACTION_TERMINAL_STATES) {
    for (const next of domain.ACTION_STATES) {
      assert.equal(domain.canTransitionAction(terminal, next), false);
    }
  }
});

test('Step / Task 终态、归档与时间字段约束', () => {
  const at = '2026-12-19T03:00:00.000Z';
  const step = domain.transitionStep({ status: 'pending' }, 'running', { at });
  assert.equal(step.startedAt, at);
  const done = domain.transitionStep(step, 'completed', { at });
  assert.equal(done.finishedAt, at);
  assert.equal(domain.canTransitionStep('completed', 'running'), false);
  assert.equal(domain.canTransitionStep('skipped', 'running'), false);

  const task = domain.transitionTask({ status: 'planned' }, 'active', { at });
  assert.equal(task.status, 'active');
  assert.equal(task.updatedAt, at);
  assert.equal(domain.canTransitionTask('completed', 'active'), false);
  assert.equal(domain.canTransitionTask('completed', 'archived'), true);
  assert.equal(domain.canTransitionTask('archived', 'active'), false);
  assert.equal(domain.canTransitionTask('archived', 'archived'), false);
  assert.throws(() => domain.transitionTask({ status: 'archived' }, 'active', { at }), (e) => e.code === 'TASK_ILLEGAL_TRANSITION');
  assert.throws(() => domain.transitionStep({ status: 'unknown' }, 'running'), (e) => e.code === 'STEP_UNKNOWN_STATE');
});
