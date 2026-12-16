// 任务级执行上下文：把 Agent 身份（长期）与 Workspace（任务/执行资源）分开。
// 任务上下文由 Host 显式设置（API/CLI/会话配置），按会话保存；旧 member 的 workspace/workshop/workspaces
// 字段继续读取兼容，但不再决定 Agent 身份，也不在设置了任务上下文后覆盖它。
import fs from 'node:fs';
import path from 'node:path';
import { workshopTargets } from './workshops.mjs';

export const LEGACY_WORKSPACE_FIELDS = ['workspace', 'workshop', 'workspaces'];
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
// 敏感环境变量名：值不写进 member.json / API 返回 / 日志，只允许引用（env:NAME、${NAME}、vault:KEY）。
const SECRET_ENV_KEY_RE = /(^|_)(API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|COOKIE|CREDENTIALS?|AUTH|PRIVATE_?KEY|KEY)(_|$)/i;
const ENV_REF_RE = /^(?:env|vault):([A-Za-z_][A-Za-z0-9_.-]*)$/;
const DOLLAR_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const REDACTED = '[redacted]';

export function isSensitiveEnvKey(key) {
  return SECRET_ENV_KEY_RE.test(String(key ?? ''));
}

export function isEnvReference(value) {
  const text = String(value ?? '');
  return ENV_REF_RE.test(text) || DOLLAR_REF_RE.test(text);
}

/** 常见凭据形态的文本脱敏：用于日志/错误信息，不改变正常文本。 */
export function redactSensitiveText(text) {
  let out = String(text ?? '');
  out = out.replace(/(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9_]{8,}|AKIA[0-9A-Z]{12,})/g, '[redacted]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, '$1[redacted]');
  out = out.replace(/((?:api[_-]?key|token|password|passwd|secret|cookie)\s*[=:]\s*)[^\s"',;]+/gi, '$1[redacted]');
  return out;
}

function readVaultEnv() {
  try {
    const fsMod = fs;
    const keyDir = process.env.MY_KEY_DIR ?? 'C:/my/key';
    const parsed = JSON.parse(fsMod.readFileSync(path.join(keyDir, 'vault.json'), 'utf8'));
    return parsed?.env && typeof parsed.env === 'object' ? parsed.env : {};
  } catch {
    return {};
  }
}

/** 运行时解析任务环境变量引用；引用不存在时明确报错，不静默当空串。 */
export function resolveEnvReference(key, value, { env = process.env, vault = null } = {}) {
  const text = String(value ?? '');
  const dollar = DOLLAR_REF_RE.exec(text);
  if (dollar) {
    const name = dollar[1];
    if (typeof env[name] !== 'string') throw new Error(`TASK_ENV_REF_UNRESOLVED:${key}->${name}`);
    return env[name];
  }
  const ref = ENV_REF_RE.exec(text);
  if (!ref) return text;
  const kind = text.startsWith('vault:') ? 'vault' : 'env';
  if (kind === 'env') {
    if (typeof env[ref[1]] !== 'string') throw new Error(`TASK_ENV_REF_UNRESOLVED:${key}->${ref[1]}`);
    return env[ref[1]];
  }
  const vaultEnv = vault ?? readVaultEnv();
  if (typeof vaultEnv[ref[1]] !== 'string') throw new Error(`TASK_VAULT_REF_UNRESOLVED:${key}->${ref[1]}`);
  return vaultEnv[ref[1]];
}

function uniqueStrings(list) {
  return [...new Set((Array.isArray(list) ? list : []).map((item) => String(item ?? '').trim()).filter(Boolean))];
}

function resolveOnePath(value, baseDir) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  return path.resolve(baseDir || process.cwd(), value.trim());
}

function normalizeEnv(raw, { enforceSecretRefs = false } = {}) {
  const env = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return env;
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_KEY_RE.test(key) || String(key).length > 128) throw new Error(`TASK_ENV_BAD_KEY:${key}`);
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (text.includes('\0') || text.length > 4096) throw new Error(`TASK_ENV_BAD_VALUE:${key}`);
    if (isSensitiveEnvKey(key) && !isEnvReference(text) && enforceSecretRefs) {
      throw new Error(`TASK_ENV_SECRET_REF_REQUIRED:${key}（敏感环境变量请用 env:VAR / \${VAR} / vault:KEY 引用，不要把明文写进 member.json）`);
    }
    env[key] = text;
  }
  return env;
}

function requireDir(target, label) {
  let stat;
  try { stat = fs.statSync(target); } catch { throw new Error(`TASK_${label}_MISSING:${target}`); }
  if (!stat.isDirectory()) throw new Error(`TASK_${label}_NOT_DIR:${target}`);
  return target;
}

function requirePath(target, label) {
  try { fs.statSync(target); } catch { throw new Error(`TASK_${label}_MISSING:${target}`); }
  return target;
}

/**
 * 归一化执行上下文。checkPaths=true 用于用户/API 设置时校验目录与资源真实存在；
 * 读回已保存上下文时不做存在性校验（目录可能暂时离线，仍要保留原配置用于诊断）。
 */
export function normalizeExecutionContext(raw, { baseDir = process.cwd(), checkPaths = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rawList = Array.isArray(raw.workspaces) ? raw.workspaces : (typeof raw.workspace === 'string' ? [raw.workspace] : []);
  const workspaces = uniqueStrings(rawList).map((item) => {
    const target = resolveOnePath(item, baseDir);
    if (checkPaths) requireDir(target, 'WORKSPACE');
    return target;
  });
  const rawCwd = typeof raw.cwd === 'string' && raw.cwd.trim() !== '' ? resolveOnePath(raw.cwd, baseDir) : '';
  if (rawCwd && checkPaths) requireDir(rawCwd, 'CWD');
  const resources = uniqueStrings(Array.isArray(raw.resources) ? raw.resources : []).map((item) => {
    const target = resolveOnePath(item, baseDir);
    if (checkPaths) requirePath(target, 'RESOURCE');
    return target;
  });
  const env = normalizeEnv(raw.env, { enforceSecretRefs: checkPaths });
  const task = typeof raw.task === 'string' ? raw.task.trim().slice(0, 500) : '';
  const context = {
    ...(task ? { task } : {}),
    workspaces,
    ...(rawCwd ? { cwd: rawCwd } : {}),
    resources,
    env,
    source: typeof raw.source === 'string' && raw.source ? raw.source : 'user',
    ...(typeof raw.updatedAt === 'string' && raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
  return context;
}

export function sessionExecutionContext(member, sessionId) {
  if (!member || typeof member !== 'object' || !sessionId) return null;
  const session = Array.isArray(member.sessions) ? member.sessions.find((item) => item.id === sessionId) : null;
  if (!session || !session.executionContext) return null;
  return normalizeExecutionContext(session.executionContext, { checkPaths: false });
}

/** 设置会话任务上下文（修改前校验；不删除旧字段/历史，只更新 session.executionContext）。 */
export function setSessionExecutionContext(member, sessionId, input, { baseDir = process.cwd() } = {}) {
  const session = Array.isArray(member.sessions) ? member.sessions.find((item) => item.id === sessionId) : null;
  if (!session) throw new Error(`SESSION_NOT_FOUND:${sessionId}`);
  if (input && input.clear === true) {
    session.executionContext = null;
    return null;
  }
  const normalized = normalizeExecutionContext(input, { baseDir, checkPaths: true });
  if (!normalized) throw new Error('TASK_CONTEXT_INVALID');
  normalized.source = 'user';
  normalized.updatedAt = new Date().toISOString();
  session.executionContext = normalized;
  return normalized;
}

/** 旧字段列表：用于迁移诊断与面板/API 提示，不改盘上旧数据。 */
export function legacyWorkspaceFields(member = {}) {
  const out = [];
  if (typeof member.workspace === 'string' && member.workspace.trim() !== '') out.push('workspace');
  if (typeof member.workshop === 'string' && member.workshop.trim() !== '') out.push('workshop');
  if (Array.isArray(member.workspaces) && member.workspaces.some((item) => String(item ?? '').trim() !== '')) out.push('workspaces');
  return out;
}

export function isLegacyWorkspaceBinding(member = {}) {
  if (member.workspaceMode === 'unbound') return false;
  if (member.workspaceMode === 'legacy-workspaces') return true;
  if (member.workspaceMode === 'task') return false;
  return legacyWorkspaceFields(member).length > 0;
}

/** 该 Agent 的授权工作区池（Authority.workspaces + 兼容旧字段）；发现资源不等于自动获得工具/外部服务权限。 */
export function authorizedWorkspaces(member = {}) {
  const authority = Array.isArray(member.authority?.workspaces) ? member.authority.workspaces : [];
  const legacy = [];
  if (Array.isArray(member.workspaces)) legacy.push(...member.workspaces);
  if (member.kind === 'dispatched') {
    if (typeof member.workshop === 'string') legacy.push(member.workshop);
    if (typeof member.workspace === 'string') legacy.push(member.workspace);
  }
  return uniqueStrings([...authority, ...legacy]).map((item) => path.resolve(item));
}

/**
 * 当前任务实际可用的工作区：设置了会话执行上下文就只认它（可以是空数组），
 * 否则兼容旧绑定；unbound 新身份返回空（不把默认目录冒充成工作区）。
 */
export function executionWorkspaces({ member = {}, executionContext = null } = {}) {
  if (executionContext && typeof executionContext === 'object') {
    const ctx = normalizeExecutionContext(executionContext, { checkPaths: false });
    return ctx?.workspaces ?? [];
  }
  if (member.workspaceMode === 'unbound') return [];
  return workshopTargets(member).map((item) => path.resolve(item));
}

export function executionCwd({ member = {}, executionContext = null } = {}) {
  if (executionContext?.cwd) return path.resolve(executionContext.cwd);
  return member.cwd ?? process.cwd();
}

/** 运行时任务环境（解析 env:/${}/vault: 引用）；只传给需要它的执行引擎子进程。 */
export function executionEnv(executionContext = null, { resolve = true, env = process.env, vault = null } = {}) {
  const raw = executionContext && typeof executionContext === 'object' ? normalizeEnv(executionContext.env) : {};
  if (!resolve) return raw;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = resolveEnvReference(key, value, { env, vault });
  }
  return out;
}

/** 给 API / 工具 / 导出用的脱敏视图：敏感值一律不返回，引用保留为引用。 */
export function redactExecutionContext(executionContext) {
  if (!executionContext || typeof executionContext !== 'object') return executionContext ?? null;
  const ctx = { ...executionContext };
  if (ctx.env && typeof ctx.env === 'object') {
    const env = {};
    for (const [key, value] of Object.entries(ctx.env)) {
      env[key] = isSensitiveEnvKey(key) && !isEnvReference(value) ? REDACTED : value;
    }
    ctx.env = env;
  }
  return ctx;
}

export function redactMemberExecutionContexts(member) {
  if (!member || typeof member !== 'object') return member;
  const out = { ...member };
  if (Array.isArray(out.sessions)) {
    out.sessions = out.sessions.map((session) => (
      session && session.executionContext
        ? { ...session, executionContext: redactExecutionContext(session.executionContext) }
        : session
    ));
  }
  if (out.executionContext) out.executionContext = redactExecutionContext(out.executionContext);
  return out;
}

export function executionResources(executionContext = null) {
  if (!executionContext || typeof executionContext !== 'object') return [];
  return uniqueStrings(Array.isArray(executionContext.resources) ? executionContext.resources : []).map((item) => path.resolve(item));
}

/** 迁移旧 member 对象：保留旧字段，只补充 authority.workspaces / workspaceMode / migration 标记。 */
export function migrateMemberWorkspaceBinding(member) {
  const legacy = legacyWorkspaceFields(member);
  if (legacy.length === 0) return { changed: false, member, legacy };
  const pool = new Set(authorizedWorkspaces(member));
  const next = {
    ...member,
    authority: {
      ...(member.authority && typeof member.authority === 'object' ? member.authority : {}),
      workspaces: [...pool].sort(),
    },
    workspaceMode: member.workspaceMode ?? 'legacy-workspaces',
    migration: {
      ...(member.migration && typeof member.migration === 'object' ? member.migration : {}),
      workspaceDecoupledAt: member.migration?.workspaceDecoupledAt ?? new Date().toISOString(),
      legacyWorkspaceFieldsKept: legacy,
    },
  };
  return { changed: true, member: next, legacy, authorityWorkspaces: [...pool].sort() };
}
