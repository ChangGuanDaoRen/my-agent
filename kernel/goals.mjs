// Goal Discovery 与协作规划：Goal（目标与版本）→ Strategy（可选路径）→ Plan（选定路径的执行方案）。
// 模型只能创建/修订 Goal、提问、提出 Strategy 与 Plan、记录执行 checkpoint；
// 「确认目标 / 选策略 / 批准执行」必须由 Host 用户入口（API）调用本模块的 trusted 函数完成。
// 目标确认 ≠ 策略确认 ≠ 计划确认 ≠ 执行授权；批准仅绑定到具体 goalRevision + strategyId + planRevision。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const GOAL_STATUSES = ['draft', 'clarifying', 'goal_confirmed', 'strategy_selected', 'planned', 'approved', 'in_progress', 'done', 'cancelled'];
export const PLAN_STATUSES = ['proposed', 'approved', 'rejected', 'stale', 'in_progress', 'done', 'failed'];
export const EXECUTION_STATUSES = ['not_started', 'in_progress', 'succeeded', 'failed', 'blocked'];
const PRIORITIES = new Set(['low', 'normal', 'high', 'urgent']);
const ID_RE = /^[A-Za-z0-9._-]{3,80}$/;
const FIELD_STRING = ['title', 'problem', 'desiredOutcome'];
const FIELD_ARRAY = ['scope', 'constraints', 'acceptanceCriteria', 'unknowns', 'risks'];

function goalsDir(memberDir) {
  if (!memberDir) throw new Error('GOALS_NO_MEMBER_DIR');
  return path.join(memberDir, 'goals');
}
function goalFile(memberDir, goalId) {
  if (!ID_RE.test(String(goalId ?? ''))) throw new Error(`GOAL_BAD_ID:${goalId}`);
  return path.join(goalsDir(memberDir), `${goalId}.json`);
}
function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
}
function nowIso() { return new Date().toISOString(); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }

const GOAL_LOCK_STALE_MS = 30_000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但没权限发信号，仍算活着
    return error?.code === 'EPERM';
  }
}

function lockIsStale(lock, nowMs = Date.now()) {
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(lock, 'utf8'));
  } catch { /* 可能是半写的锁文件 */ }
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(lock).mtimeMs; } catch { return false; }
  if (info && typeof info === 'object' && Number.isInteger(info.pid) && info.pid !== process.pid && !pidAlive(info.pid)) return true;
  return nowMs - mtimeMs > GOAL_LOCK_STALE_MS;
}

async function withGoalLock(memberDir, goalId, fn, { timeoutMs = 3000 } = {}) {
  const dir = goalsDir(memberDir);
  fs.mkdirSync(dir, { recursive: true });
  const lock = `${goalFile(memberDir, goalId)}.lock`;
  const started = Date.now();
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso() }));
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (lockIsStale(lock)) {
        try { fs.rmSync(lock, { force: true }); } catch { /* 别人先回收了 */ }
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`GOAL_LOCK_TIMEOUT:${goalId}（如确认无进程在写，可人工检查并删除 ${lock}）`);
      }
      await new Promise((resolve) => { const timer = setTimeout(resolve, 40); timer.unref?.(); });
    }
  }
  try {
    return await fn();
  } finally {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * 原子替换目标文件：同目录临时文件 + fsync + rename；rename 失败时先备份旧文件再重试，
 * 绝不直接覆盖旧文件。恢复失败时抛 GOAL_RECOVERY_FAILED 并保留备份路径，不静默损坏目标。
 * @param {string} file 目标绝对路径
 * @param {string} text 完整新内容
 * @param {object} [ops] 测试注入（fs 方法子集）
 */
function atomicReplaceGoalText(file, text, ops = {}) {
  const fsx = { ...fs, ...ops };
  const dir = path.dirname(file);
  fsx.mkdirSync(dir, { recursive: true });
  const nonce = `${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  const tmp = path.join(dir, `.${path.basename(file)}.${nonce}.tmp`);
  const backup = `${file}.bak`;
  const fd = fsx.openSync(tmp, 'wx');
  try {
    fsx.writeFileSync(fd, text, 'utf8');
    try { fsx.fsyncSync(fd); } catch { /* 某些文件系统不支持 fsync 目录/句柄 */ }
  } finally {
    try { fsx.closeSync(fd); } catch { /* ignore */ }
  }
  let movedOldToBackup = false;
  try {
    fsx.renameSync(tmp, file);
    return { atomic: true, path: file };
  } catch (renameError) {
    if (renameError?.code === 'ENOENT') {
      try { fsx.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw renameError;
    }
    // Windows 上目标被占用/杀毒软件持有句柄时 rename 可能失败：先保留旧版本备份，
    // 再用 rename 替换；任何一步失败都恢复旧文件或把备份路径告诉调用方。
    const hadOld = fsx.existsSync(file);
    let backupReady = false;
    if (hadOld) {
      try {
        fsx.copyFileSync(file, backup);
        backupReady = true;
      } catch (backupError) {
        try { fsx.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw new Error(`GOAL_WRITE_FAILED:无法备份旧文件，拒绝覆盖（${backupError?.code ?? ''} ${backupError?.message ?? backupError}）`);
      }
      try {
        fsx.renameSync(file, `${file}.old-${nonce}`);
        movedOldToBackup = true;
      } catch (moveError) {
        try { fsx.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw new Error(`GOAL_WRITE_FAILED:旧文件被占用，无法安全替换（${moveError?.code ?? ''} ${moveError?.message ?? moveError}）`);
      }
    }
    try {
      fsx.renameSync(tmp, file);
      // 旧文件已经安全落到备份里；删除临时移走的旧副本（备份仍保留）
      if (movedOldToBackup) {
        try { fsx.rmSync(`${file}.old-${nonce}`, { force: true }); } catch { /* ignore */ }
      }
      return { atomic: true, path: file, backup: hadOld && backupReady ? backup : null, fallback: true };
    } catch (secondError) {
      // 恢复旧文件：优先用刚移走的副本，其次用备份
      let restored = false;
      if (movedOldToBackup) {
        try {
          fsx.renameSync(`${file}.old-${nonce}`, file);
          restored = true;
        } catch { /* 再试备份 */ }
      }
      if (!restored && hadOld && backupReady) {
        try {
          fsx.copyFileSync(backup, file);
          restored = true;
        } catch { /* 恢复失败，明确报错 */ }
      }
      try { fsx.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      if (!restored && hadOld) {
        throw new Error(`GOAL_RECOVERY_FAILED:写入失败且旧文件未能恢复；备份在 ${backup}（${secondError?.message ?? secondError}）`);
      }
      throw new Error(`GOAL_WRITE_FAILED:替换失败${restored ? '，已恢复旧文件' : ''}（${secondError?.message ?? secondError}）`);
    }
  }
}

function writeGoalFile(memberDir, goal, ops = undefined) {
  const file = goalFile(memberDir, goal.id);
  const text = `${JSON.stringify(goal, null, 2)}\n`;
  return atomicReplaceGoalText(file, text, ops);
}

function readGoalRaw(memberDir, goalId) {
  const file = goalFile(memberDir, goalId);
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { throw new Error(`GOAL_NOT_FOUND:${goalId}`); }
  try {
    const goal = JSON.parse(raw);
    if (!goal || typeof goal !== 'object' || goal.id !== goalId) throw new Error('bad shape');
    return normalizeLoadedGoal(goal);
  } catch {
    throw new Error(`GOAL_INVALID:${goalId}（文件损坏，不静默覆盖）`);
  }
}

function normalizeLoadedGoal(goal) {
  goal.schemaVersion = 1;
  goal.revision = Number.isInteger(goal.revision) && goal.revision > 0 ? goal.revision : 1;
  goal.revisions = Array.isArray(goal.revisions) ? goal.revisions : [];
  goal.strategies = Array.isArray(goal.strategies) ? goal.strategies : [];
  goal.plans = Array.isArray(goal.plans) ? goal.plans : [];
  goal.clarification = goal.clarification && typeof goal.clarification === 'object' ? goal.clarification : { questions: [] };
  if (!Array.isArray(goal.clarification.questions)) goal.clarification.questions = [];
  for (const key of FIELD_ARRAY) if (!Array.isArray(goal[key])) goal[key] = [];
  for (const key of FIELD_STRING) if (typeof goal[key] !== 'string') goal[key] = '';
  if (!PRIORITIES.has(goal.priority)) goal.priority = 'normal';
  goal.goalConfirmed = goal.goalConfirmed === true;
  goal.selectedStrategyId = typeof goal.selectedStrategyId === 'string' ? goal.selectedStrategyId : null;
  return goal;
}

function sanitizeStringList(value, field) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`GOAL_FIELD_INVALID:${field}（必须是字符串数组）`);
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))];
}

function sanitizePatch(input = {}) {
  const out = {};
  if (input.title !== undefined) {
    const v = String(input.title ?? '').trim();
    if (v === '') throw new Error('GOAL_TITLE_EMPTY');
    out.title = v.slice(0, 200);
  }
  for (const key of ['problem', 'desiredOutcome']) {
    if (input[key] !== undefined) out[key] = String(input[key] ?? '').trim().slice(0, 4000);
  }
  for (const key of FIELD_ARRAY) {
    const list = sanitizeStringList(input[key], key);
    if (list !== undefined) out[key] = list;
  }
  if (input.priority !== undefined) {
    const p = String(input.priority);
    if (!PRIORITIES.has(p)) throw new Error(`GOAL_BAD_PRIORITY:${p}`);
    out.priority = p;
  }
  // 模型/工具不允许直接改这些状态字段
  for (const forbidden of ['status', 'goalConfirmed', 'confirmedAt', 'selectedStrategyId', 'plans', 'strategies', 'revision']) {
    if (input[forbidden] !== undefined && forbidden in input) {
      // 允许调用方在 patch 里带 status 吗？明确拒绝，防止模型自确认。
      if (forbidden === 'status' || forbidden === 'goalConfirmed' || forbidden === 'selectedStrategyId') throw new Error(`GOAL_FIELD_FORBIDDEN:${forbidden}`);
    }
  }
  return out;
}

function coreSnapshot(goal) {
  const snapshot = {};
  for (const key of [
    ...FIELD_STRING, ...FIELD_ARRAY, 'priority', 'strategies', 'selectedStrategyId', 'status',
    'goalConfirmed', 'confirmedAt', 'confirmedBy', 'clarification',
  ]) snapshot[key] = clone(goal[key]);
  return snapshot;
}

function openQuestionOf(goal) {
  return (goal.clarification?.questions ?? []).find((item) => !item.answer);
}

function markPlansStale(goal, at) {
  for (const plan of goal.plans) {
    if (['done'].includes(plan.status)) continue;
    plan.stale = true;
    plan.staleAt = at;
    plan.approved = false;
    plan.approval = null;
  }
}

function pushRevision(goal, reason, at) {
  goal.revision += 1;
  goal.updatedAt = at;
  goal.revisions.push({ revision: goal.revision, at, reason: String(reason ?? '').slice(0, 300), snapshot: coreSnapshot(goal) });
}

function assertExpectedRevision(goal, expectedRevision, label = 'GOAL') {
  if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') return;
  const expected = Number(expectedRevision);
  if (!Number.isFinite(expected) || Math.trunc(expected) !== expected) throw new Error(`${label}_EXPECTED_REVISION_INVALID:${expectedRevision}`);
  if (goal.revision !== expected) {
    throw new Error(`${label}_REVISION_CONFLICT:期望 r${expected}，当前 r${goal.revision}；目标已被更新，请重新查看后再确认`);
  }
}

export async function createGoal({ memberDir, sessionId = '', input = {} } = {}) {
  const now = nowIso();
  const patch = sanitizePatch(input);
  if (!patch.title) throw new Error('GOAL_TITLE_REQUIRED');
  const id = newId('g');
  const goal = {
    schemaVersion: 1,
    id,
    memberId: '',
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    title: patch.title,
    problem: patch.problem ?? '',
    desiredOutcome: patch.desiredOutcome ?? '',
    scope: patch.scope ?? [],
    constraints: patch.constraints ?? [],
    acceptanceCriteria: patch.acceptanceCriteria ?? [],
    unknowns: patch.unknowns ?? [],
    risks: patch.risks ?? [],
    priority: patch.priority ?? 'normal',
    status: (patch.unknowns ?? []).length > 0 ? 'clarifying' : 'draft',
    revision: 1,
    revisions: [],
    goalConfirmed: false,
    confirmedAt: null,
    confirmedBy: null,
    confirmations: [],
    selectedStrategyId: null,
    strategies: [],
    plans: [],
    clarification: { questions: [] },
    createdAt: now,
    updatedAt: now,
  };
  goal.revisions.push({ revision: 1, at: now, reason: 'create', snapshot: coreSnapshot(goal) });
  return withGoalLock(memberDir, id, () => {
    writeGoalFile(memberDir, goal);
    return goal;
  });
}

export function getGoal(memberDir, goalId) {
  return readGoalRaw(memberDir, goalId);
}

export function listGoals(memberDir, { sessionId = '', includeAllSessions = false } = {}) {
  const dir = goalsDir(memberDir);
  let names = [];
  try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort(); } catch { return []; }
  const out = [];
  for (const name of names) {
    try {
      const goal = readGoalRaw(memberDir, name.replace(/\.json$/, ''));
      if (!includeAllSessions && sessionId && goal.sessionId && goal.sessionId !== sessionId) continue;
      out.push(goal);
    } catch { /* 损坏文件不阻塞列表；get 时会报错 */ }
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

async function mutateGoal(memberDir, goalId, fn) {
  return withGoalLock(memberDir, goalId, () => {
    const goal = readGoalRaw(memberDir, goalId);
    const result = fn(goal);
    writeGoalFile(memberDir, goal);
    return result ?? goal;
  });
}

export async function updateGoal({ memberDir, goalId, patch = {}, reason = '' } = {}) {
  return mutateGoal(memberDir, goalId, (goal) => {
    const changes = sanitizePatch(patch);
    const keys = Object.keys(changes);
    if (keys.length === 0) return goal;
    const changed = keys.some((key) => JSON.stringify(goal[key]) !== JSON.stringify(changes[key]));
    if (!changed) return goal;
    const now = nowIso();
    for (const [key, value] of Object.entries(changes)) goal[key] = value;
    // 目标内容变化：旧确认/策略选择失效，旧计划标记过期（不删除），需要重新确认与规划。
    goal.goalConfirmed = false;
    goal.confirmedAt = null;
    goal.confirmedBy = null;
    goal.selectedStrategyId = null;
    markPlansStale(goal, now);
    goal.status = (goal.unknowns.length > 0 || openQuestionOf(goal)) ? 'clarifying' : 'draft';
    pushRevision(goal, reason || 'update', now);
    return goal;
  });
}

export async function askGoalQuestion({ memberDir, goalId, question, why = '', options = [] } = {}) {
  const text = String(question ?? '').trim();
  if (text === '') throw new Error('GOAL_QUESTION_EMPTY');
  return mutateGoal(memberDir, goalId, (goal) => {
    if (openQuestionOf(goal)) throw new Error('GOAL_OPEN_QUESTION_EXISTS:已有未回答的问题，先根据用户回答结束它再问下一个');
    const now = nowIso();
    const item = {
      id: newId('q'),
      question: text.slice(0, 1000),
      why: String(why ?? '').trim().slice(0, 500),
      options: Array.isArray(options) ? options.map(String).slice(0, 8) : [],
      at: now,
      answer: '',
    };
    goal.clarification.questions.push(item);
    goal.goalConfirmed = false;
    goal.confirmedAt = null;
    goal.confirmedBy = null;
    goal.selectedStrategyId = null;
    markPlansStale(goal, now);
    goal.status = 'clarifying';
    pushRevision(goal, `question:${item.id}`, now);
    return { goal, question: item };
  });
}

export async function answerGoalQuestion({ memberDir, goalId, questionId = '', answer } = {}) {
  const text = String(answer ?? '').trim();
  if (text === '') throw new Error('GOAL_ANSWER_EMPTY');
  return mutateGoal(memberDir, goalId, (goal) => {
    const open = openQuestionOf(goal);
    const item = questionId
      ? goal.clarification.questions.find((q) => q.id === questionId)
      : open;
    if (!item) throw new Error('GOAL_QUESTION_NOT_FOUND');
    if (item.answer) throw new Error('GOAL_QUESTION_ALREADY_ANSWERED');
    const now = nowIso();
    item.answer = text.slice(0, 4000);
    item.answeredAt = now;
    goal.status = (goal.unknowns.length > 0 || openQuestionOf(goal)) ? 'clarifying' : 'draft';
    pushRevision(goal, `answer:${item.id}`, now);
    return { goal, question: item };
  });
}

/** 可信用户入口：确认目标（不等于选策略，也不等于批准执行）。 */
export async function confirmGoal({ memberDir, goalId, by = 'user', note = '', expectedRevision } = {}) {
  return mutateGoal(memberDir, goalId, (goal) => {
    assertExpectedRevision(goal, expectedRevision, 'GOAL');
    if (openQuestionOf(goal)) throw new Error('GOAL_HAS_OPEN_QUESTION:还有未回答的澄清问题，不能确认目标');
    if (goal.goalConfirmed) return goal;
    const now = nowIso();
    goal.goalConfirmed = true;
    goal.confirmedAt = now;
    goal.confirmedBy = String(by || 'user');
    goal.confirmations.push({ kind: 'goal', at: now, by: goal.confirmedBy, revision: goal.revision, note: String(note ?? '').slice(0, 500) || undefined });
    goal.selectedStrategyId = null;
    goal.status = 'goal_confirmed';
    pushRevision(goal, `confirm_goal:${goal.confirmedBy}`, now);
    return goal;
  });
}

export async function proposeStrategy({ memberDir, goalId, strategy = {} } = {}) {
  const title = String(strategy.title ?? '').trim();
  const summary = String(strategy.summary ?? '').trim();
  if (title === '') throw new Error('STRATEGY_TITLE_REQUIRED');
  if (summary === '') throw new Error('STRATEGY_SUMMARY_REQUIRED');
  return mutateGoal(memberDir, goalId, (goal) => {
    const now = nowIso();
    const list = (key) => Array.isArray(strategy[key]) ? [...new Set(strategy[key].map((x) => String(x ?? '').trim()).filter(Boolean))] : [];
    const item = {
      id: newId('st'),
      title: title.slice(0, 200),
      summary: summary.slice(0, 4000),
      pros: list('pros'),
      cons: list('cons'),
      dependencies: list('dependencies'),
      risks: list('risks'),
      recommended: strategy.recommended === true,
      status: 'proposed',
      createdAt: now,
    };
    goal.strategies.push(item);
    pushRevision(goal, `strategy:${item.id}`, now);
    return { goal, strategy: item };
  });
}

/** 可信用户入口：选定实现路径。 */
export async function selectStrategy({ memberDir, goalId, strategyId, by = 'user', expectedRevision } = {}) {
  const id = String(strategyId ?? '').trim();
  if (!id) throw new Error('STRATEGY_ID_REQUIRED');
  return mutateGoal(memberDir, goalId, (goal) => {
    assertExpectedRevision(goal, expectedRevision, 'GOAL');
    if (!goal.goalConfirmed) throw new Error('GOAL_NOT_CONFIRMED:先确认目标，再选择策略');
    if (openQuestionOf(goal)) throw new Error('GOAL_HAS_OPEN_QUESTION:还有未回答的澄清问题');
    const chosen = goal.strategies.find((item) => item.id === id);
    if (!chosen) throw new Error(`STRATEGY_NOT_FOUND:${id}`);
    if (goal.selectedStrategyId && goal.selectedStrategyId !== id) {
      const now0 = nowIso();
      markPlansStale(goal, now0);
    }
    const now = nowIso();
    for (const item of goal.strategies) {
      if (item.id === id) { item.status = 'selected'; item.selectedAt = now; }
      else if (item.status === 'selected') item.status = 'proposed';
    }
    goal.selectedStrategyId = id;
    goal.status = 'strategy_selected';
    goal.confirmations.push({ kind: 'strategy', at: now, by: String(by || 'user'), goalRevision: goal.revision, strategyId: id });
    pushRevision(goal, `select_strategy:${id}`, now);
    return goal;
  });
}

function sanitizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('PLAN_STEPS_REQUIRED');
  return steps.map((raw, index) => {
    if (typeof raw === 'string') {
      const title = raw.trim();
      if (title === '') throw new Error(`PLAN_STEP_EMPTY:${index + 1}`);
      return { id: `step-${index + 1}`, title: title.slice(0, 300), description: '', acceptance: '' };
    }
    if (!raw || typeof raw !== 'object') throw new Error(`PLAN_STEP_INVALID:${index + 1}`);
    const title = String(raw.title ?? raw.description ?? '').trim();
    if (title === '') throw new Error(`PLAN_STEP_EMPTY:${index + 1}`);
    return {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 80) : `step-${index + 1}`,
      title: title.slice(0, 300),
      description: String(raw.description ?? '').trim().slice(0, 4000),
      acceptance: String(raw.acceptance ?? '').trim().slice(0, 1000),
      ...(typeof raw.capability === 'string' && raw.capability ? { capability: raw.capability.slice(0, 120) } : {}),
    };
  });
}

function planSnapshot(plan) {
  return {
    title: plan.title, summary: plan.summary, steps: clone(plan.steps), risks: clone(plan.risks),
    goalRevision: plan.goalRevision, strategyId: plan.strategyId, status: plan.status,
  };
}

function validatePlanPatch(plan, patch = {}) {
  const out = {};
  if (patch.title !== undefined) {
    const title = String(patch.title ?? '').trim();
    if (title === '') throw new Error('PLAN_TITLE_EMPTY');
    out.title = title.slice(0, 200);
  }
  if (patch.summary !== undefined) out.summary = String(patch.summary ?? '').trim().slice(0, 4000);
  if (patch.steps !== undefined) out.steps = sanitizeSteps(patch.steps);
  if (patch.risks !== undefined) {
    if (!Array.isArray(patch.risks)) throw new Error('PLAN_RISKS_INVALID');
    out.risks = [...new Set(patch.risks.map((x) => String(x ?? '').trim()).filter(Boolean))];
  }
  // 模型不能通过 plan_revise 直接改批准/拒绝/完成状态；状态只能由用户批准/否决/checkpoint 驱动。
  for (const forbidden of ['status', 'approved', 'approval', 'executionStatus', 'checkpoints', 'revision']) {
    if (patch[forbidden] !== undefined) throw new Error(`PLAN_FIELD_FORBIDDEN:${forbidden}`);
  }
  return out;
}

export async function createPlan({ memberDir, goalId, plan = {} } = {}) {
  return mutateGoal(memberDir, goalId, (goal) => {
    if (openQuestionOf(goal)) throw new Error('GOAL_HAS_OPEN_QUESTION:还有未回答的澄清问题，先澄清目标');
    if (!goal.goalConfirmed) throw new Error('GOAL_NOT_CONFIRMED:先让用户确认目标');
    if (!goal.selectedStrategyId) throw new Error('STRATEGY_NOT_SELECTED:先让用户选定 Strategy');
    if (plan.strategyId !== undefined && plan.strategyId !== goal.selectedStrategyId) throw new Error('PLAN_STRATEGY_MISMATCH');
    const title = String(plan.title ?? '').trim();
    if (title === '') throw new Error('PLAN_TITLE_REQUIRED');
    const steps = sanitizeSteps(plan.steps);
    const risks = Array.isArray(plan.risks) ? [...new Set(plan.risks.map((x) => String(x ?? '').trim()).filter(Boolean))] : [];
    const now = nowIso();
    const item = {
      id: newId('p'),
      revision: 1,
      title: title.slice(0, 200),
      summary: String(plan.summary ?? '').trim().slice(0, 4000),
      steps,
      risks,
      goalRevision: goal.revision,
      strategyId: goal.selectedStrategyId,
      status: 'proposed',
      approved: false,
      approval: null,
      stale: false,
      executionStatus: 'not_started',
      checkpoints: [],
      revisions: [],
      createdAt: now,
      updatedAt: now,
    };
    item.revisions.push({ revision: 1, at: now, reason: 'create', snapshot: planSnapshot(item) });
    goal.plans.push(item);
    goal.status = 'planned';
    goal.updatedAt = now;
    return { goal, plan: item };
  });
}

export async function revisePlan({ memberDir, goalId, planId, patch = {}, reason = '' } = {}) {
  return mutateGoal(memberDir, goalId, (goal) => {
    if (openQuestionOf(goal)) throw new Error('GOAL_HAS_OPEN_QUESTION:还有未回答的澄清问题');
    if (!goal.goalConfirmed) throw new Error('GOAL_NOT_CONFIRMED:目标未确认，不能修订计划');
    if (!goal.selectedStrategyId) throw new Error('STRATEGY_NOT_SELECTED:需要先选定策略');
    const plan = goal.plans.find((item) => item.id === planId);
    if (!plan) throw new Error(`PLAN_NOT_FOUND:${planId}`);
    const changes = validatePlanPatch(plan, patch);
    if (Object.keys(changes).length === 0) return { goal, plan };
    const now = nowIso();
    const changed = Object.entries(changes).some(([key, value]) => JSON.stringify(plan[key]) !== JSON.stringify(value));
    if (!changed && !plan.stale && plan.goalRevision === goal.revision) return { goal, plan };
    Object.assign(plan, changes);
    plan.goalRevision = goal.revision;
    plan.strategyId = goal.selectedStrategyId;
    plan.revision += 1;
    plan.status = 'proposed';
    plan.approved = false;
    plan.approval = null;
    plan.stale = false;
    plan.executionStatus = 'not_started';
    plan.updatedAt = now;
    plan.revisions.push({ revision: plan.revision, at: now, reason: String(reason || patch.reason || 'revise').slice(0, 300), snapshot: planSnapshot(plan) });
    goal.status = 'planned';
    goal.updatedAt = now;
    return { goal, plan };
  });
}

/** 可信用户入口：批准具体计划执行（绑定 goalRevision + strategyId + planRevision，不授予工具/资源权限）。 */
export async function approvePlan({ memberDir, goalId, planId, by = 'user', note = '', expectedRevision, expectedGoalRevision, expectedPlanRevision } = {}) {
  return mutateGoal(memberDir, goalId, (goal) => {
    const wantGoalRevision = expectedGoalRevision ?? expectedRevision;
    assertExpectedRevision(goal, wantGoalRevision, 'GOAL');
    if (!goal.goalConfirmed) throw new Error('GOAL_NOT_CONFIRMED');
    if (openQuestionOf(goal)) throw new Error('GOAL_HAS_OPEN_QUESTION');
    const plan = goal.plans.find((item) => item.id === planId);
    if (!plan) throw new Error(`PLAN_NOT_FOUND:${planId}`);
    if (expectedPlanRevision !== undefined && expectedPlanRevision !== null && expectedPlanRevision !== '') {
      const expectedPlan = Number(expectedPlanRevision);
      if (!Number.isFinite(expectedPlan) || Math.trunc(expectedPlan) !== expectedPlan) throw new Error(`PLAN_EXPECTED_REVISION_INVALID:${expectedPlanRevision}`);
      if (plan.revision !== expectedPlan) {
        throw new Error(`PLAN_REVISION_CONFLICT:期望 r${expectedPlan}，当前 r${plan.revision}；计划已被修订，请重新查看后再批准`);
      }
    }
    if (plan.stale) throw new Error('PLAN_STALE:目标/策略已变更，计划需要修订后重新批准');
    if (plan.goalRevision !== goal.revision) throw new Error('PLAN_STALE:计划关联的 Goal Revision 不是当前版本');
    if (!goal.selectedStrategyId || plan.strategyId !== goal.selectedStrategyId) throw new Error('PLAN_STRATEGY_MISMATCH');
    if (plan.status === 'rejected') throw new Error('PLAN_REJECTED:被否决的计划需修订后重新提交');
    if (plan.status === 'done' || plan.status === 'in_progress') return goal;
    const now = nowIso();
    plan.approved = true;
    plan.status = 'approved';
    plan.approvedAt = now;
    plan.approval = {
      by: String(by || 'user'), at: now, scope: 'plan_execution',
      goalId, goalRevision: goal.revision, strategyId: goal.selectedStrategyId, planId, planRevision: plan.revision,
      note: String(note ?? '').slice(0, 500) || undefined,
    };
    plan.updatedAt = now;
    goal.status = 'approved';
    goal.confirmations.push({ kind: 'plan', at: now, by: plan.approval.by, goalId, goalRevision: goal.revision, strategyId: goal.selectedStrategyId, planId, planRevision: plan.revision, scope: 'plan_execution' });
    goal.updatedAt = now;
    return { goal, plan };
  });
}

export async function rejectPlan({ memberDir, goalId, planId, by = 'user', reason = '' } = {}) {
  return mutateGoal(memberDir, goalId, (goal) => {
    const plan = goal.plans.find((item) => item.id === planId);
    if (!plan) throw new Error(`PLAN_NOT_FOUND:${planId}`);
    const now = nowIso();
    plan.approved = false;
    plan.approval = null;
    plan.status = 'rejected';
    plan.rejectedAt = now;
    plan.rejectedBy = String(by || 'user');
    plan.rejectReason = String(reason ?? '').slice(0, 500);
    plan.updatedAt = now;
    if (goal.selectedStrategyId) goal.status = 'strategy_selected';
    goal.updatedAt = now;
    return { goal, plan };
  });
}

export function isPlanApproved(goal, plan) {
  return Boolean(
    goal && plan && goal.goalConfirmed && !openQuestionOf(goal)
    && goal.selectedStrategyId && plan.strategyId === goal.selectedStrategyId
    && plan.goalRevision === goal.revision && plan.approved === true && !plan.stale
    && plan.approval && plan.approval.scope === 'plan_execution'
    && ['approved', 'in_progress', 'done'].includes(plan.status)
    && plan.approval.goalRevision === goal.revision && plan.approval.planRevision === plan.revision,
  );
}

export async function recordCheckpoint({ memberDir, goalId, planId, note = '', status = '', resultSummary = '', execution = null } = {}) {
  if (status && !EXECUTION_STATUSES.includes(status)) throw new Error(`CHECKPOINT_BAD_STATUS:${status}`);
  return mutateGoal(memberDir, goalId, (goal) => {
    const plan = goal.plans.find((item) => item.id === planId);
    if (!plan) throw new Error(`PLAN_NOT_FOUND:${planId}`);
    if (!isPlanApproved(goal, plan)) throw new Error('PLAN_NOT_APPROVED:计划未获用户批准，或目标/策略/计划已变更，不能开始执行');
    if (['succeeded', 'failed'].includes(plan.executionStatus) && !status) return { goal, plan };
    const now = nowIso();
    const checkpoint = {
      id: newId('c'), at: now, note: String(note ?? '').trim().slice(0, 2000),
      status: status || (plan.executionStatus === 'in_progress' ? 'in_progress' : 'in_progress'),
      resultSummary: String(resultSummary ?? '').trim().slice(0, 4000),
      ...(execution && typeof execution === 'object' ? {
        execution: {
          tool: String(execution.tool ?? '').slice(0, 80),
          workspace: execution.workspace ? String(execution.workspace).slice(0, 1000) : undefined,
          runId: execution.runId ? String(execution.runId).slice(0, 200) : undefined,
        },
      } : {}),
    };
    plan.checkpoints.push(checkpoint);
    plan.executionStatus = checkpoint.status;
    if (checkpoint.status === 'in_progress') { plan.status = 'in_progress'; goal.status = 'in_progress'; }
    else if (checkpoint.status === 'succeeded') { plan.status = 'done'; goal.status = 'done'; }
    else if (checkpoint.status === 'failed') { plan.status = 'failed'; goal.status = 'in_progress'; }
    else if (checkpoint.status === 'blocked') { plan.status = 'in_progress'; goal.status = 'in_progress'; }
    plan.updatedAt = now;
    goal.updatedAt = now;
    return { goal, plan, checkpoint };
  });
}

export async function restoreGoalRevision({ memberDir, goalId, revision, reason = '' } = {}) {
  const rev = Number(revision);
  return mutateGoal(memberDir, goalId, (goal) => {
    const entry = goal.revisions.find((item) => item.revision === rev && item.snapshot);
    if (!entry) throw new Error(`GOAL_REVISION_NOT_FOUND:${revision}`);
    const now = nowIso();
    const snap = clone(entry.snapshot);
    for (const key of FIELD_STRING) goal[key] = typeof snap[key] === 'string' ? snap[key] : goal[key];
    for (const key of FIELD_ARRAY) if (Array.isArray(snap[key])) goal[key] = snap[key];
    if (PRIORITIES.has(snap.priority)) goal.priority = snap.priority;
    if (Array.isArray(snap.strategies)) goal.strategies = snap.strategies;
    // 澄清记录属于该 Revision 的内容：快照里有就完整恢复；旧数据快照没有 clarification 时
    // 保留当前澄清记录，绝不因为恢复旧内容而丢掉已问过的问题与回答。
    if (snap.clarification && typeof snap.clarification === 'object' && Array.isArray(snap.clarification.questions)) {
      goal.clarification = clone(snap.clarification);
    }
    goal.goalConfirmed = false;
    goal.confirmedAt = null;
    goal.confirmedBy = null;
    goal.selectedStrategyId = null;
    markPlansStale(goal, now);
    goal.status = (goal.unknowns.length > 0 || openQuestionOf(goal)) ? 'clarifying' : 'draft';
    pushRevision(goal, reason || `restore:r${rev}`, now);
    return goal;
  });
}

export async function restorePlanRevision({ memberDir, goalId, planId, revision, reason = '' } = {}) {
  const rev = Number(revision);
  return mutateGoal(memberDir, goalId, (goal) => {
    if (!goal.goalConfirmed || !goal.selectedStrategyId) throw new Error('STRATEGY_NOT_SELECTED:需要先确认目标与策略');
    const plan = goal.plans.find((item) => item.id === planId);
    if (!plan) throw new Error(`PLAN_NOT_FOUND:${planId}`);
    const entry = plan.revisions.find((item) => item.revision === rev && item.snapshot);
    if (!entry) throw new Error(`PLAN_REVISION_NOT_FOUND:${revision}`);
    const now = nowIso();
    const snap = clone(entry.snapshot);
    plan.title = snap.title;
    plan.summary = snap.summary;
    plan.steps = snap.steps;
    plan.risks = snap.risks;
    plan.goalRevision = goal.revision;
    plan.strategyId = goal.selectedStrategyId;
    plan.revision += 1;
    plan.status = 'proposed';
    plan.approved = false;
    plan.approval = null;
    plan.stale = false;
    plan.executionStatus = 'not_started';
    plan.updatedAt = now;
    plan.revisions.push({ revision: plan.revision, at: now, reason: String(reason || `restore:r${rev}`).slice(0, 300), snapshot: planSnapshot(plan) });
    goal.status = 'planned';
    goal.updatedAt = now;
    return { goal, plan };
  });
}

export function renderGoalContext(goals, { sessionId = '' } = {}) {
  const list = (Array.isArray(goals) ? goals : []).filter((goal) => !sessionId || !goal.sessionId || goal.sessionId === sessionId);
  if (list.length === 0) return '';
  const lines = [
    '## 目标与规划（Goal / Strategy / Plan；由 Host 持久化，与 Workflow 不同）',
    'Goal 是目标及版本，Strategy 是可选路径，Plan 是选定路径后的具体做法；目标确认 ≠ 选策略 ≠ 批准执行。',
  ];
  for (const goal of list.slice(0, 5)) {
    const openQ = openQuestionOf(goal);
    lines.push(`- [${goal.id}] ${goal.title}（Goal r${goal.revision}，状态 ${goal.status}，目标已确认：${goal.goalConfirmed ? '是' : '否'}）`);
    if (goal.desiredOutcome) lines.push(`  - 预期结果：${goal.desiredOutcome.slice(0, 300)}`);
    if (openQ) lines.push(`  - 待澄清问题（${openQ.id}）：${openQ.question}`);
    const strategies = goal.strategies.length ? goal.strategies.map((s) => `${s.id}:${s.title}${s.status === 'selected' ? '（已选）' : ''}`).join('；') : '（无）';
    lines.push(`  - Strategy：${strategies}`);
    for (const plan of goal.plans.slice(-3)) {
      lines.push(`  - Plan [${plan.id}] ${plan.title}（r${plan.revision}，状态 ${plan.status}，批准：${isPlanApproved(goal, plan) ? '有效' : '无'}${plan.stale ? '，已过期' : ''}，执行 ${plan.executionStatus}）`);
    }
  }
  return lines.join(String.fromCharCode(10));
}

export function openQuestion(goal) { return openQuestionOf(goal); }

export const __test = { atomicReplaceGoalText, coreSnapshot, lockIsStale };
