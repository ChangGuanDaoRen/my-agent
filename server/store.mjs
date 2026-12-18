// 委员、会话、记忆、模型目录的持久化层。只做数据读写，不启动进程。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { running } from './runtime.mjs';
import { catalogSkills, saveSkillCatalog, availableSkills } from '../kernel/prompt/skills.mjs';
import { RETIRED_MCP_NAMES } from '../kernel/mcp/policy.mjs';
import { legacyWorkspaceFields, setSessionExecutionContext, redactMemberExecutionContexts } from '../kernel/execution-context.mjs';
import { PERMISSION_LEVELS, normalizePermissionProfile, permissionLevelOf, permissionPolicyOf } from '../kernel/permissions.mjs';
import { elevationStatus } from './elevation.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 2026-12-16：ROOT 尊重 MY_AGENT_HOME（与 kernel/model.mjs 一致）。
// 以前写死仓库根，测试设了 MY_AGENT_HOME 也照样读真实 models.json、往真实 data/members 写。
export const CODE_ROOT = path.resolve(HERE, '..');
export const ROOT = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : CODE_ROOT;
export const DATA = path.join(ROOT, 'data');
export const MEMBERS = path.join(DATA, 'members');
export const MCP_FILE = path.join(DATA, 'mcp.json');
// 写根策略（2026-12-16 用户令，取消特派委员写权限制）：
//   · 中央委员：写根固定 C:/central，文件工具只认这里；
//   · 特派委员：不再设写根限制，内置 write/edit 可写任意路径；工作流引擎的交付能力仍正常可用。
// 改这条要同时改 README、提示词与测试。
export const WRITE_ROOT = 'C:/central';
// models.json 在 .gitignore 里：刚克隆下来、或还没配模型时没有这个文件。
// 以前这里直接 JSON.parse(readFileSync)，缺文件会让面板连启动都启不成；改成空目录 + 默认模型。
function loadModelsFile() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(ROOT, 'models.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') return { providers: {}, ...parsed };
  } catch { /* 没有就往下走，用空目录 */ }
  return { providers: {}, default: null };
}
export const MODELS = loadModelsFile();

// 委员目录与会话列表的扫描缓存：每个请求都重读一遍 member.json 会把面板拖慢。
// status 是内存里的 running，不进缓存，每次都实时叠。
let membersCache = { at: 0, list: null };
let sessionsCache = { at: 0, list: null };
const MEMBERS_CACHE_MS = 3000;
const SESSIONS_CACHE_MS = 10000;
// 会话条数只要文件没变就不用重新解析整份 JSONL；按 mtime+size 缓存。
const transcriptCounts = new Map();

export const now = () => new Date().toISOString();
export const id = (prefix) => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
export const memberDir = (memberId) => path.join(MEMBERS, memberId);
export const ensureDir = (dir) => fs.mkdirSync(dir, { recursive: true });

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** 先写临时文件再 rename；Windows 上目标被占用时退回直写，至少不丢内容。 */
function writeAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, value, 'utf8');
    fs.renameSync(tmp, file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* 临时文件可能没建出来 */ }
    fs.writeFileSync(file, value, 'utf8');
  }
}

export function writeJson(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}
export function readText(file, fallback = '') {
  try { return fs.readFileSync(file, 'utf8'); } catch { return fallback; }
}
export function writeText(file, value) {
  writeAtomic(file, value);
}
export function appendJsonl(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}
export function readJsonl(file, limit = 100) {
  return readText(file).split('\n').filter(Boolean).slice(-limit).map((line) => {
    try { return JSON.parse(line); } catch { return { text: line }; }
  });
}

/**
 * 收件箱条目：没有 id 的老条目按内容生成稳定 id。
 * 不能用「第几条」当 id——收下/丢弃一条后后面的编号会整体前移，
 * 面板上点 A 会删到 B。
 */
function inboxId(item) {
  if (typeof item.id === 'string' && item.id !== '') return item.id;
  const digest = crypto.createHash('sha1').update(`${item.at ?? ''}|${item.text ?? ''}`).digest('hex');
  return `i-${digest.slice(0, 10)}`;
}

export function readInbox(memberId, limit = 100) {
  const file = path.join(memberDir(memberId), 'memory', 'inbox.jsonl');
  const entries = [];
  for (const line of readText(file).split('\n')) {
    if (!line.trim()) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (!item || typeof item !== 'object') continue;
    entries.push({ ...item, id: inboxId(item) });
  }
  return entries.slice(-Math.max(1, limit));
}

export function mcpCatalog() {
  return readJson(MCP_FILE, {});
}
export function defaultModel() {
  return MODELS.default ?? { provider: 'work-hub', model: 'deepseek-v4.1-flash' };
}

export function createMember({ name, kind = 'central', workspace, workspaces, persona, tagline, model }) {
  const memberId = id('m');
  const central = kind !== 'dispatched';
  // 工作区可以给多个（一次一个字符串或一个数组）。空字符串会被 path.resolve 成进程 cwd，
  // 等于把面板目录当工作区，所以先滤掉。
  const requested = (Array.isArray(workspaces) ? workspaces : [workspace])
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
    .map((item) => path.resolve(item));
  // Agent 身份不再要求绑定固定工作区：新委员可以不指定工作区，任务执行时通过会话执行上下文指定。
  // 传入 workspace/workspaces 时仍校验目录存在，并记为旧版兼容管理范围 + Authority.workspaces。
  for (const dir of requested) {
    if (!fs.existsSync(dir)) throw new Error(`工作区不存在: ${dir}`);
    if (!fs.statSync(dir).isDirectory()) throw new Error(`工作区不是目录: ${dir}`);
  }
  // 进程目录固定，和工作区无关：委员自己不施工，工作区只是它的管理范围。
  // 刚克隆的项目里这些目录可能还不存在，而 spawn 的 cwd 不存在会直接失败，顺手建好。
  const cwd = 'C:/central/committee';
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(WRITE_ROOT, { recursive: true });
  const member = {
    id: memberId,
    // 名字与简介不截断（2026-12-13 用户令「不要加限制」）：面板靠省略号排版，不在存盘时丢字。
    name: String(name || (central ? '委员' : '特派委员')),
    tagline: String(tagline ?? ''),
    kind: central ? 'central' : 'dispatched',
    profile: central ? {} : { permissionLevel: 'restricted' },
    cwd,
    // 旧版工作区字段保留读取兼容；新身份用 workspaceMode + Authority 表达，任务级 Workspace 在会话执行上下文里。
    workspaceMode: requested.length > 0 ? 'legacy-workspaces' : 'unbound',
    workshop: requested[0] ?? '',
    workspace: requested[0] ?? '',
    workspaces: requested,
    authority: { workspaces: requested },
    writeRoot: central ? WRITE_ROOT : '',
    writeRoots: central ? [WRITE_ROOT] : [],
    model: normalizeModel(model) ?? defaultModel(),
    // 只默认挂目录里真实存在的 Domain MCP；内置工具、人格、规则、Skill 不再依赖外部 MCP。
    // 中央：记忆 + 搜索 + 机器事实（如有浏览器服务也默认接上）；特派再加执行引擎 agent-toolkit（旧键 my-workshop 兼容）。
    mcp: (() => {
      const catalog = mcpCatalog();
      const has = (name) => Object.prototype.hasOwnProperty.call(catalog, name);
      const base = ['memory', 'search', 'machine', 'browser'].filter(has);
      if (central) return base;
      const engine = has('agent-toolkit') ? 'agent-toolkit' : (has('my-workshop') ? 'my-workshop' : '');
      return engine ? [...base, engine] : base;
    })(),
    // 旧字段保留给面板迁移；标准 Skill 可用性由 skills 目录 + 禁用配置决定，空数组表示未做显式限定。
    skills: [],
    sessions: [],
    createdAt: now(),
    lastActiveAt: null,
  };
  const dir = memberDir(memberId);
  ensureDir(path.join(dir, 'memory'));
  writeJson(path.join(dir, 'member.json'), member);
  writeText(path.join(dir, 'persona.md'), persona || defaultPersona(member));
  writeText(path.join(dir, 'memory/core.md'), '');
  writeText(path.join(dir, 'memory/inbox.jsonl'), '');
  invalidateCaches();
  return member;
}

/** 传入的 provider/model 必须在 models.json 里存在，否则退回全局默认。 */
function normalizeModel(model) {
  if (!model || typeof model !== 'object') return null;
  const provider = MODELS.providers?.[model.provider];
  if (!provider) return null;
  if (!provider.models?.some((item) => item.id === model.model)) return null;
  return { provider: model.provider, model: model.model };
}

/** 默认人格模板：给新委员一个能用的底子，委员长在面板里改。
 *  好的人格文件四件事：角色与关系、说话方式、能力边界、禁区。 */
function defaultPersona(member) {
  const where = member.workspaces?.[0] ?? member.workshop ?? (member.kind === 'central' ? member.cwd ?? 'C:/central/committee' : '（未绑定固定工作区：任务时由执行上下文指定）');
  return [
    `# ${member.name}`,
    '',
    '## 角色',
    '你是委员会的一员，用户是委员长。你的具体分工由委员长在「委员设置」里随时调整；这份文件是你的人格，只有委员长能改。',
    `你的工作目录：${where}。`,
    '',
    '## 说话方式',
    '- 结论先行，依据跟上；拿不准就说拿不准。',
    '- 口语化，不端着；该直接的时候直接。',
    '',
    '## 做事边界',
    '- 只做被要求的事；做完汇报结果和位置。',
    '- 开始动手前先弄清任务；不确定就 read 或问，不猜。',
    '',
    '## 禁区',
    '- 不编造文件内容、不编造读数。',
    '- 不删除用户没有明确要求删除的东西。',
  ].join(String.fromCharCode(10));
}

export function loadMember(memberId) {
  if (!/^m-[a-z0-9-]+$/.test(memberId)) throw new Error('bad member id');
  const member = readJson(path.join(memberDir(memberId), 'member.json'), null);
  if (!member) throw new Error('member not found');
  return normalizeMember(member);
}

// 老记录没有 cwd / workshop：就地补默认值，不改盘上的文件
export function normalizeMember(member) {
  if (!member.cwd) member.cwd = 'C:/central/committee';
  normalizePermissionProfile(member);
  const legacy = legacyWorkspaceFields(member);
  if (!member.workspaceMode) {
    member.workspaceMode = legacy.length > 0 ? 'legacy-workspaces' : 'unbound';
  }
  // 工作区（旧版管理范围，可以多个）：老记录只有单个 workshop，就地补成一条；unbound 新身份保持为空。
  if (!Array.isArray(member.workspaces)) {
    const fallback = member.workspaceMode === 'legacy-workspaces' ? (member.workshop ?? member.workspace) : null;
    member.workspaces = fallback ? [fallback] : [];
  }
  member.workspaces = [...new Set(member.workspaces.map((item) => String(item ?? '').trim()).filter(Boolean))];
  if (member.workspaceMode !== 'unbound') {
    if (!member.workshop) member.workshop = member.workspaces[0] ?? WRITE_ROOT;
    if (!member.workspace) member.workspace = member.kind === 'central' ? 'C:/central/committee' : (member.workshop ?? WRITE_ROOT);
  } else {
    if (typeof member.workshop !== 'string') member.workshop = '';
    if (typeof member.workspace !== 'string') member.workspace = '';
  }
  const authority = member.authority && typeof member.authority === 'object' && !Array.isArray(member.authority) ? { ...member.authority } : {};
  authority.workspaces = [...new Set((Array.isArray(authority.workspaces) ? authority.workspaces : [])
    .map((item) => String(item ?? '').trim()).filter(Boolean).map((item) => path.resolve(item)))];
  member.authority = authority;
  // 写根策略由类型×权限档位共同决定：受限特派与中央委员只能写中央区域；
  // user/admin 特派委员可写全盘（仍排除秘密目录）。writeRoots 留空表示不按固定写根限制。
  const policy = permissionPolicyOf(member);
  if (member.kind === 'dispatched') {
    member.writeRoot = policy.allowAnyWrite ? '' : WRITE_ROOT;
    member.writeRoots = policy.allowAnyWrite ? [] : [WRITE_ROOT];
  } else {
    member.writeRoot = WRITE_ROOT;
    member.writeRoots = [WRITE_ROOT];
  }
  if (!Array.isArray(member.mcp)) member.mcp = [];
  // 旧成员记录里的 persona / my-agent-base 等已退役 MCP 读时忽略，不删盘上旧文件。
  member.mcp = member.mcp.map(String).filter((name) => !RETIRED_MCP_NAMES.has(name));
  member.mcp = [...new Set(member.mcp)];
  if (!Array.isArray(member.sessions)) member.sessions = [];
  if (!member.model || typeof member.model !== 'object' || !member.model.provider || !member.model.model) {
    member.model = defaultModel();
  }
  return member;
}
/**
 * 派遣：把委员挂到一组工作区上（第一个是主车间）。
 * 只改「管哪些工作区」与类型；默认受限档位只直接写中央区域。
 * 这里就地改对象、返回它，存盘由调用方 saveMember 负责。
 */
export function dispatchMember(member, roots, catalog = mcpCatalog()) {
  const list = [...new Set((Array.isArray(roots) ? roots : []).map((item) => String(item ?? '').trim()).filter(Boolean).map((item) => path.resolve(item)))];
  if (list.length === 0) throw new Error('至少给一个工作区');
  for (const dir of list) {
    if (!fs.existsSync(dir)) throw new Error(`工作区不存在: ${dir}`);
    if (!fs.statSync(dir).isDirectory()) throw new Error(`工作区不是目录: ${dir}`);
  }
  member.kind = 'dispatched';
  if (!PERMISSION_LEVELS.includes(member.profile?.permissionLevel)) {
    member.profile = { ...(member.profile && typeof member.profile === 'object' ? member.profile : {}), permissionLevel: 'restricted' };
  }
  member.workspaceMode = 'legacy-workspaces';
  member.workspaces = list;
  member.workshop = list[0];
  member.workspace = list[0];
  member.authority = {
    ...(member.authority && typeof member.authority === 'object' ? member.authority : {}),
    workspaces: [...new Set([...(Array.isArray(member.authority?.workspaces) ? member.authority.workspaces : []), ...list])],
  };
  const dispatchedPolicy = permissionPolicyOf(member);
  member.writeRoot = dispatchedPolicy.allowAnyWrite ? '' : WRITE_ROOT;
  member.writeRoots = dispatchedPolicy.allowAnyWrite ? [] : [WRITE_ROOT];
  // 派出去就是要管工作区：没挂执行引擎的顺手挂上（优先 agent-toolkit，旧键 my-workshop 兼容）。
  // catalog 可传进来：目录里没有 data/mcp.json 时（例如刚克隆）测试也能覆盖这条规则。
  if (!Array.isArray(member.mcp)) member.mcp = [];
  const engine = Object.prototype.hasOwnProperty.call(catalog, 'agent-toolkit')
    ? 'agent-toolkit'
    : (Object.prototype.hasOwnProperty.call(catalog, 'my-workshop') ? 'my-workshop' : '');
  if (engine && !member.mcp.includes(engine)) member.mcp = [...member.mcp, engine];
  return member;
}

/** 收回派遣：回到中央委员，工作区清空，写根恢复为固定 WRITE_ROOT。 */
export function revertMember(member) {
  member.kind = 'central';
  if (member.profile && typeof member.profile === 'object') delete member.profile.permissionLevel;
  member.workspaceMode = 'unbound';
  member.workspaces = [];
  // 旧字段保留默认值供历史调用方/测试兼容，但 workspaceMode=unbound 时不再作为身份或可用工作区。
  member.workshop = WRITE_ROOT;
  member.workspace = 'C:/central/committee';
  member.writeRoot = WRITE_ROOT;
  member.writeRoots = [WRITE_ROOT];
  return member;
}

export function saveMember(member) {
  writeJson(path.join(memberDir(member.id), 'member.json'), member);
  invalidateCaches();
}

/** 从第一句话生成会话标题：去掉命令式前缀和标点，最多 20 字。
 *  不做模型调用——首轮就烧一次模型不划算，规则截取够用。 */
export function suggestTitle(text) {
  const raw = String(text ?? '').trim();
  if (raw === '') return '新会话';
  let line = raw.split(String.fromCharCode(10)).map((s) => s.trim()).find((s) => s) ?? '';
  line = line.replace(/^[#>*\-\s]+/, '').replace(/`/g, '');
  // 前缀可能叠两层（「请帮我…」「麻烦你给我…」），剥三轮
  for (let i = 0; i < 3; i += 1) {
    const next = line.replace(/^(?:请你?|麻烦你?|帮我|帮忙|你|能不能|可以|我想|我要|给我|聊聊|说说)\s*/, '');
    if (next === line) break;
    line = next.trim();
  }
  line = line.split(/[。！？；;!?]/)[0] ?? line;
  if (line.length > 20) {
    const cut = line.indexOf('，');
    line = cut >= 6 ? line.slice(0, cut) : line.slice(0, 20);
  }
  line = line.replace(/[，,、：:\s]+$/, '').trim();
  if (line.length > 20) line = line.slice(0, 20);
  return line || '新会话';
}

export function createSession(member, title = '', options = {}) {
  const hasTitle = typeof title === 'string' && title.trim() !== '';
  const session = {
    id: id('s'),
    title: hasTitle ? String(title).trim().slice(0, 80) : '新会话',
    // 标题元数据：用户创建时给了标题就算手动（锁定，不被自动命名覆盖）；否则等首轮有效交互后自动命名。
    titleSource: hasTitle ? 'manual' : 'default',
    titleStatus: hasTitle ? 'locked' : 'none',
    titleLocked: hasTitle,
    titleGeneratedAt: null,
    createdAt: now(),
    updatedAt: now(),
    unread: false,
  };
  member.sessions.push(session);
  if (options.executionContext) {
    setSessionExecutionContext(member, session.id, options.executionContext, { baseDir: options.baseDir ?? process.cwd() });
  }
  member.lastActiveAt = now();
  saveMember(member);
  return session;
}
/** 复制一个会话到新会话（分支）：原文件不动，新会话带一份完整副本。 */
export function forkSession(member, sessionId, title = '') {
  const source = member.sessions.find((item) => item.id === sessionId);
  if (!source) throw new Error('会话不存在');
  const session = createSession(member, String(title || '').trim() || `${source.title}（分支）`);
  const from = sessionFile(member.id, sessionId);
  const to = sessionFile(member.id, session.id);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(from)) fs.copyFileSync(from, to);
  session.updatedAt = now();
  saveMember(member);
  return session;
}

export function sessionFile(memberId, sessionId) {
  const safeId = String(sessionId ?? '');
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(safeId)) throw new Error(`BAD_SESSION_ID:${safeId}`);
  return path.join(memberDir(memberId), 'sessions', `${safeId}.jsonl`);
}
function countTranscript(memberId, sessionId) {
  let file;
  try { file = sessionFile(memberId, sessionId); } catch { return 0; }
  try {
    const stat = fs.statSync(file);
    const hit = transcriptCounts.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.count;
    const text = fs.readFileSync(file, 'utf8');
    let count = 0;
    for (const line of text.split(String.fromCharCode(10))) if (line.trim() !== '') count += 1;
    transcriptCounts.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, count });
    if (transcriptCounts.size > 500) transcriptCounts.clear();
    return count;
  } catch {
    transcriptCounts.delete(file);
    return 0;
  }
}

export function readTranscript(memberId, sessionId, limit = 500) {
  try { return readJsonl(sessionFile(memberId, sessionId), limit); }
  catch { return []; }
}
export function appendTranscript(memberId, sessionId, entry) {
  appendJsonl(sessionFile(memberId, sessionId), { at: now(), ...entry });
}

function executionEnvironmentOf(member) {
  const policy = permissionPolicyOf(member);
  if (policy.permissionLevel === 'admin') {
    const status = elevationStatus(memberDir(member.id));
    const active = (member.sessions ?? []).filter((session) => running.has(`${member.id}/${session.id}`)).length;
    return {
      mode: 'elevated', state: status.state === 'running' ? 'running' : 'stopped',
      pid: status.pid ?? null, startedAt: status.startedAt ?? null, activeTasks: active,
      detail: status.state === 'running'
        ? '管理员提升运行进程运行中'
        : status.state === 'orphaned'
          ? '管理员提升进程还在，但本 Host 重启过、内存里的凭据已失效：请重启提升运行环境（或重新确认档位）'
          : '管理员运行环境未启动（切回 admin 或发送消息前需重新确认 UAC）',
    };
  }
  const active = (member.sessions ?? []).filter((session) => running.has(`${member.id}/${session.id}`)).length;
  return {
    mode: member.kind === 'central' ? 'in-process' : 'in-process',
    state: 'ready', pid: null, startedAt: null, activeTasks: active,
    detail: member.kind === 'central' ? '主 Host 进程（普通用户）' : `${policy.permissionLevel === 'user' ? '用户权限' : '受限档位'}（主 Host 进程，普通用户）`,
  };
}

export function memberSummary(member) {
  return {
    id: member.id,
    name: member.name,
    tagline: member.tagline ?? '',
    kind: member.kind,
    profile: member.profile && typeof member.profile === 'object' ? member.profile : {},
    permissionLevel: permissionLevelOf(member),
    permissionPolicy: permissionPolicyOf(member),
    executionEnvironment: executionEnvironmentOf(member),
    workspace: member.workspace ?? '',
    cwd: member.cwd ?? 'C:/central/committee',
    workshop: member.workshop ?? '',
    workspaces: Array.isArray(member.workspaces) ? member.workspaces : [],
    workspaceMode: member.workspaceMode ?? (legacyWorkspaceFields(member).length ? 'legacy-workspaces' : 'unbound'),
    legacyWorkspaceFields: legacyWorkspaceFields(member),
    authority: member.authority && typeof member.authority === 'object' ? member.authority : { workspaces: [] },
    writeRoot: member.kind === 'dispatched' ? '' : member.writeRoot,
    writeRoots: member.kind === 'dispatched' ? [] : (member.writeRoots ?? [member.writeRoot]).filter(Boolean),
    writeUnrestricted: permissionPolicyOf(member).allowAnyWrite,
    // 写根不在了（被删/被移走）要让人一眼看到：否则第一次发消息只会得到一句 ENOENT。
    // 特派委员没有写根限制，不存在这个问题。
    writeRootExists: member.kind === 'dispatched' ? true : (() => {
      try { return fs.existsSync(member.writeRoot); } catch { return false; }
    })(),
    model: member.model,
    mcp: member.mcp,
    sessionCount: member.sessions.length,
    unreadCount: (member.sessions ?? []).filter((session) => session.unread).length,
    lastActiveAt: member.lastActiveAt,
    createdAt: member.createdAt,
  };
}
// 技能库是全局的：一处定义，委员按需勾选（member.skills 存 id 数组）。
export const SKILLS_FILE = path.join(DATA, 'skills.json');

export function skillsCatalog() {
  return catalogSkills({ root: ROOT });
}
export function saveSkillsCatalog(skills) {
  saveSkillCatalog({ root: ROOT, skills });
}

/** 有效技能名：标准 Skill 目录发现后按禁用配置与委员选择计算（空 skills 表示默认全部可用）。 */
export function effectiveSkillIds(member) {
  return availableSkills({ member, mounted: member.mcp ?? [], root: ROOT }).map((skill) => skill.name);
}


/** 跨委员搜会话：标题 + 正文命中，返回片段与位置。 */
export function searchSessions(query, limit = 30) {
  const q = String(query ?? '').trim();
  if (q === '') return [];
  const needle = q.toLowerCase();
  const hits = [];
  if (!fs.existsSync(MEMBERS)) return hits;
  for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^m-/.test(entry.name)) continue;
    const member = readJson(path.join(MEMBERS, entry.name, 'member.json'), null);
    if (!member) continue;
    for (const session of member.sessions ?? []) {
      const titleHit = String(session.title ?? '').toLowerCase().includes(needle);
      const entries = readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
      let snippet = '';
      let score = titleHit ? 2 : 0;
      for (const item of entries) {
        const text = String(item.text ?? '');
        if (text.toLowerCase().includes(needle)) {
          score += 1;
          if (snippet === '') {
            const at = text.toLowerCase().indexOf(needle);
            const from = Math.max(0, at - 40);
            snippet = text.slice(from, Math.min(text.length, at + needle.length + 60)).replace(/\s+/g, ' ');
          }
        }
        if (snippet === '' && Array.isArray(item.steps)) {
          for (const step of item.steps) {
            const raw = String(step.result ?? step.input ?? '');
            if (raw.toLowerCase().includes(needle)) {
              const at = raw.toLowerCase().indexOf(needle);
              snippet = raw.slice(Math.max(0, at - 40), Math.min(raw.length, at + needle.length + 60)).replace(/\s+/g, ' ');
              score += 1;
              break;
            }
          }
        }
      }
      if (score > 0) {
        hits.push({
          memberId: member.id,
          memberName: member.name,
          sessionId: session.id,
          title: session.title ?? '新会话',
          createdAt: session.createdAt ?? null,
          score,
          snippet,
        });
      }
    }
  }
  hits.sort((a, b) => b.score - a.score || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return hits.slice(0, Math.max(1, Math.min(200, limit)));
}

/** 把一份会话导出成 Markdown（工具步骤只留摘要，不把大段结果塞进去）。 */
export function exportSessionMarkdown(memberId, sessionId) {
  const member = loadMember(memberId);
  const session = (member.sessions ?? []).find((item) => item.id === sessionId);
  if (!session) throw new Error('session not found');
  const lines = [
    `# ${session.title || '新会话'}`,
    '',
    `- 委员：${member.name}`,
    `- 会话：${session.id}`,
    `- 创建：${session.createdAt ?? ''}`,
    '',
  ];
  for (const item of readTranscript(memberId, sessionId, Number.MAX_SAFE_INTEGER)) {
    if (item.role === 'user') {
      lines.push('## 我', '', String(item.text ?? ''), '');
      continue;
    }
    if (Array.isArray(item.steps) && item.steps.length) {
      for (const step of item.steps) {
        if (step.kind === 'call') lines.push(`> 调用 \`${step.tool}\` ${JSON.stringify(step.input ?? {}).slice(0, 200)}`);
        else if (step.kind === 'result') lines.push(`> 结果 ${String(step.result ?? '').slice(0, 300).replace(/\n/g, ' ')}`);
      }
      lines.push('');
    }
    lines.push(String(item.text ?? ''), '');
    if (item.error) lines.push(`> 错误：${String(item.error).slice(0, 300)}`, '');
  }
  return lines.join(String.fromCharCode(10));
}

export function memberStatus(member) {
  return [...running].some((item) => item.startsWith(`${member.id}/`)) ? 'running' : 'idle';
}

/** 聊天页只需要身份、模型与会话清单；不要每轮都把 persona、skills 全文、收件箱一起拉过去。 */
export function memberShell(member) {
  const safeMember = redactMemberExecutionContexts(member);
  return {
    ...memberSummary(member),
    status: memberStatus(member),
    sessions: safeMember.sessions.map((session) => ({
      ...session,
      messageCount: countTranscript(member.id, session.id),
      running: running.has(`${member.id}/${session.id}`),
    })),
  };
}

export function memberDetail(member) {
  const dir = memberDir(member.id);
  const catalog = skillsCatalog();
  return {
    ...memberShell(member),
    persona: readText(path.join(dir, 'persona.md')),
    core: readText(path.join(dir, 'memory/core.md')),
    inbox: readInbox(member.id, 100),
    skills: catalog,
    skillIds: Array.isArray(member.skills) ? member.skills : [],
    effectiveSkillIds: effectiveSkillIds(member, catalog),
  };
}

export function invalidateCaches() {
  membersCache = { at: 0, list: null };
  sessionsCache = { at: 0, list: null };
}

export function allSessions() {
  if (sessionsCache.list && Date.now() - sessionsCache.at < SESSIONS_CACHE_MS) {
    return sessionsCache.list.map((item) => ({ ...item, running: running.has(`${item.memberId}/${item.id}`) }));
  }
  const out = [];
  if (!fs.existsSync(MEMBERS)) return out;
  for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const member = readJson(path.join(MEMBERS, entry.name, 'member.json'), null);
    if (!member) continue;
    for (const session of redactMemberExecutionContexts(member).sessions ?? []) {
      out.push({
        ...session,
        memberId: member.id,
        memberName: member.name,
        kind: member.kind,
        running: running.has(`${member.id}/${session.id}`),
      });
    }
  }
  const sorted = out.sort((a, b) => String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
  sessionsCache = { at: Date.now(), list: sorted };
  return sorted;
}

// 委员目录的扫描结果缓存：几十个委员时每个请求都读一遍 member.json 会把面板拖慢。
// status 是内存里的 running，不进缓存，每次都实时叠。

function publicMcpCatalog() {
  const out = {};
  for (const [name, config] of Object.entries(mcpCatalog())) {
    out[name] = {
      transport: config?.transport ?? 'stdio',
      command: config?.command ?? '',
      url: config?.url ?? '',
    };
  }
  return out;
}

/** 设置页用的完整提供方配置：不含任何密钥值，只告诉界面密钥是否已配。 */
export function modelConfigs() {
  const vault = readJson(path.join(process.env.MY_KEY_DIR ?? 'C:/agent/key', 'vault.json'), { env: {} });
  const out = {};
  for (const [name, provider] of Object.entries(MODELS.providers ?? {})) {
    const hasDirectKey = typeof provider.apiKey === 'string' && provider.apiKey !== '';
    const hasVaultKey = Boolean(provider.keyEnv && vault?.env?.[provider.keyEnv]);
    out[name] = {
      displayName: provider.displayName ?? name,
      baseURL: provider.baseURL ?? '',
      api: provider.api ?? 'openai-completions',
      keyEnv: provider.keyEnv ?? '',
      hasDirectKey,
      directKeyLocal: provider.apiKey === 'local',
      hasKey: hasDirectKey || hasVaultKey,
      models: (Array.isArray(provider.models) ? provider.models : []).map((model) => ({
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: model.contextWindow ?? provider.contextWindow ?? 128000,
        maxTokens: model.maxTokens ?? provider.maxTokens ?? 16384,
        reasoning: model.reasoning === true,
        image: Array.isArray(model.input) ? model.input.includes('image') : false,
      })),
    };
  }
  return out;
}

// models.json 是可以在面板运行中被改的（换默认模型、加模型）；MODELS 是启动时的快照，
// 只拿它做写回与兼容。展示用的目录要按文件 mtime 重新读，否则页面里的模型下拉永远是旧的。
let modelsFileCache = { mtimeMs: 0, data: null };
function liveModels() {
  try {
    const file = path.join(ROOT, 'models.json');
    const st = fs.statSync(file);
    if (!modelsFileCache.data || st.mtimeMs !== modelsFileCache.mtimeMs) {
      modelsFileCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    }
    return modelsFileCache.data;
  } catch {
    return MODELS;
  }
}

export function modelCatalog() {
  const providers = {};
  const source = liveModels();
  // 档位以 provider 实时返回为准（data/models-live.json 由 models-live.mjs 刷新），
  // 拉不到时才退回 models.json 里同步的静态表。
  const liveInfo = readJson(path.join(ROOT, 'data', 'models-live.json'), null);
  for (const [name, provider] of Object.entries(source.providers ?? {})) {
    const staticModels = Array.isArray(provider.models) ? provider.models : [];
    // provider 实际加载的模型优先（models-live.json 的 __models）：手机端换模型后下拉能跟上，
    // 静态表里的同名项用来补 contextWindow / maxTokens。
    const liveIds = Array.isArray(liveInfo?.__models?.[name]) ? liveInfo.__models[name] : null;
    // 静态表里没有的实时模型，用 provider.defaults 补能力（手机换模型后不至于没档位）。
    const defaults = provider.defaults ?? {};
    const models = liveIds
      ? liveIds.map((id) => staticModels.find((item) => item.id === id) ?? { id, name: id, ...defaults })
      : staticModels;
    providers[name] = {
      displayName: provider.displayName ?? name,
      models: models.map((item) => item.id),
      modelInfo: Object.fromEntries(models.map((item) => {
        const live = liveInfo?.[name]?.[item.id];
        // 价格（每百万 token）：input/output 必填；缓存单价可选（cacheRead），没配就标未知、不按普通输入价冒充。
        const rawPricing = item.pricing && typeof item.pricing === 'object' ? item.pricing : null;
        const priceNum = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
        const pricing = rawPricing && priceNum(rawPricing.input) !== null && priceNum(rawPricing.output) !== null
          ? { input: priceNum(rawPricing.input), output: priceNum(rawPricing.output), cacheRead: priceNum(rawPricing.cacheRead ?? rawPricing.cachedInput) }
          : null;
        return [item.id, {
          reasoning: live?.reasoning ?? item.reasoning === true,
          thinkingLevelMap: live?.thinkingLevelMap ?? item.thinkingLevelMap ?? null,
          // 上下文窗口只给读数用：静态表里有，实时缓存只带思考档位，所以必须从静态表取。
          contextWindow: Number(item.contextWindow) > 0 ? Number(item.contextWindow) : (Number(provider.contextWindow) > 0 ? Number(provider.contextWindow) : 128000),
          maxTokens: Number(item.maxTokens) > 0 ? Number(item.maxTokens) : (Number(provider.maxTokens) > 0 ? Number(provider.maxTokens) : 16384),
          image: Array.isArray(item.input) ? item.input.includes('image') : false,
          pricing,
        }];
      })),
    };
  }
  return { default: source.default ?? defaultModel(), providers };
}

export function state() {
  const nowMs = Date.now();
  let cached = membersCache.list;
  if (!cached || nowMs - membersCache.at > MEMBERS_CACHE_MS) {
    cached = [];
    if (fs.existsSync(MEMBERS)) {
      for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^m-/.test(entry.name)) continue;
        const member = readJson(path.join(MEMBERS, entry.name, 'member.json'), null);
        if (member) cached.push(memberSummary(normalizeMember(member)));
      }
    }
    cached.sort((a, b) => String(b.lastActiveAt ?? '').localeCompare(String(a.lastActiveAt ?? '')));
    membersCache = { at: nowMs, list: cached };
  }
  const runningMembers = new Set([...running].map((item) => item.split('/')[0]));
  const members = cached.map((item) => ({ ...item, status: runningMembers.has(item.id) ? 'running' : 'idle' }));
  const mcp = mcpCatalog();
  return {
    members,
    mcp: publicMcpCatalog(),
    models: modelCatalog(),
    stats: {
      members: members.length,
      sessions: members.reduce((n, item) => n + item.sessionCount, 0),
      mcp: Object.keys(mcp).length,
      running: runningMembers.size,
    },
  };
}
