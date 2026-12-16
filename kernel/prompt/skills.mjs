// 标准 Agent Skills 资产加载器：发现（name + description）、按需加载 SKILL.md、按需读取 references。
// Skill 只提供任务知识，不依赖 MCP 源码或运行时；旧 data/skills.json / data/skills/<id>.md 只作为兼容读取。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CODE_ROOT = path.resolve(HERE, '..', '..');
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEFAULT_ALIASES = { 'sk-my-workshop': 'agent-toolkit', 'my-workshop': 'agent-toolkit' };

export class SkillError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.code = code;
  }
}

/**
 * 解析容器目录：兼容标准仓库的 `<root>/skills/<name>/SKILL.md` 布局与直接的
 * `<root>/<name>/SKILL.md` 布局（旧数据目录、单独传入的 skills 目录）。
 */
export function skillsContainer(dir) {
  const base = path.resolve(dir);
  try {
    const nested = path.join(base, 'skills');
    if (fs.statSync(nested).isDirectory()) return nested;
  } catch { /* 没有嵌套 skills/ 就按当前目录 */ }
  return base;
}

export function resolveSkillsRoot({ root } = {}) {
  if (process.env.MY_AGENT_SKILLS_DIR) return skillsContainer(process.env.MY_AGENT_SKILLS_DIR);
  if (process.env.MY_AGENT_HOME && !root) return skillsContainer(path.join(path.resolve(process.env.MY_AGENT_HOME), 'data', 'skills'));
  const base = root ? path.resolve(root) : CODE_ROOT;
  const home = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : '';
  if (home && base === home) return skillsContainer(path.join(base, 'data', 'skills'));
  if (base === CODE_ROOT) return skillsContainer(path.resolve(CODE_ROOT, '..', 'agent-skills'));
  return skillsContainer(path.join(base, 'data', 'skills'));
}

function unquote(value) {
  const text = String(value ?? '').trim();
  if (text === '') return '';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    if (text.startsWith('"')) {
      try { return JSON.parse(text); } catch { return text.slice(1, -1); }
    }
    return text.slice(1, -1);
  }
  return text;
}

/** 简单 YAML frontmatter 解析：支持顶层标量与一层嵌套 map（metadata 等），拒绝复杂结构。 */
export function parseFrontmatter(block) {
  const lines = String(block ?? '').split(/\r?\n/);
  const result = {};
  let currentMap = null;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    if (rawLine.trim() === '' || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.match(/^\s*/)?.[0].length ?? 0;
    if (indent > 0) {
      if (!currentMap) throw new SkillError('SKILL_BAD_FRONTMATTER', 'frontmatter 含无法归类的缩进行');
      const pair = rawLine.trim().match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (!pair) throw new SkillError('SKILL_BAD_FRONTMATTER', 'frontmatter 嵌套项格式错误');
      result[currentMap][pair[1]] = unquote(pair[2]);
      continue;
    }
    const pair = rawLine.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!pair) throw new SkillError('SKILL_BAD_FRONTMATTER', 'frontmatter 行格式错误');
    const key = pair[1];
    const value = pair[2].trim();
    if (value === '') {
      // 只有紧随其后的非空行带缩进时才当作嵌套 map；否则是空标量。
      const next = lines.slice(index + 1).find((line) => line.trim() !== '' && !line.trim().startsWith('#'));
      const nested = next !== undefined && (next.match(/^\s*/)?.[0].length ?? 0) > 0;
      if (nested) {
        result[key] = {};
        currentMap = key;
      } else {
        result[key] = '';
        currentMap = null;
      }
    } else {
      result[key] = unquote(value);
      currentMap = null;
    }
  }
  return result;
}

export function parseSkillMarkdown(raw, { dirName = '' } = {}) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new SkillError('SKILL_NO_FRONTMATTER', 'SKILL.md 缺少 YAML frontmatter');
  const data = parseFrontmatter(match[1]);
  const name = String(data.name ?? '').trim();
  const description = String(data.description ?? '').trim();
  if (!NAME_RE.test(name) || name.length > 64) {
    throw new SkillError('SKILL_BAD_NAME', 'SKILL.md name 必须是小写字母/数字/连字符，1–64 字');
  }
  if (dirName && name !== dirName) {
    throw new SkillError('SKILL_NAME_MISMATCH', `SKILL.md name（${name}）必须与目录名（${dirName}）一致`);
  }
  if (description === '' || description.length > 1024) {
    throw new SkillError('SKILL_BAD_DESCRIPTION', 'SKILL.md description 必须非空且不超过 1024 字');
  }
  const compatibility = data.compatibility === undefined ? '' : String(data.compatibility);
  if (compatibility.length > 500) throw new SkillError('SKILL_BAD_COMPATIBILITY', 'compatibility 不超过 500 字');
  const metadata = data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
  const body = match[2].trim();
  return {
    name,
    description,
    license: typeof data.license === 'string' ? data.license : '',
    compatibility,
    metadata,
    body,
    raw: text,
  };
}

/** 发现 Skills 根目录下的标准 <name>/SKILL.md。只读 frontmatter，不把全文塞进提示词。 */
export function discoverSkills({ root, skillsRoot } = {}) {
  const dir = skillsRoot ? skillsContainer(skillsRoot) : resolveSkillsRoot({ root });
  const skills = [];
  const errors = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code !== 'ENOENT') errors.push({ code: error?.code ?? 'unreadable', dir: path.basename(dir) });
    return { root: dir, skills, errors };
  }
  const names = new Set();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const skillDir = path.join(dir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    try {
      const raw = fs.readFileSync(skillFile, 'utf8');
      const parsed = parseSkillMarkdown(raw, { dirName: entry.name });
      if (names.has(parsed.name)) {
        errors.push({ code: 'SKILL_DUPLICATE', name: parsed.name });
        continue;
      }
      names.add(parsed.name);
      skills.push({
        name: parsed.name,
        description: parsed.description,
        license: parsed.license,
        compatibility: parsed.compatibility,
        metadata: parsed.metadata,
        dir: skillDir,
        skillFile,
        requiresMcp: String(parsed.metadata['requires-mcp'] ?? parsed.metadata.requiresMcp ?? ''),
      });
    } catch (error) {
      errors.push({ code: error?.code ?? 'SKILL_INVALID', dir: entry.name });
    }
  }
  return { root: dir, skills, errors };
}

/** 读取 Host 的 Skill 配置/旧配置：支持 disabled、aliases，以及旧 skills.json 记录作为兼容回退。 */
export function readSkillConfig({ root } = {}) {
  const base = root ? path.resolve(root) : CODE_ROOT;
  const file = path.join(base, 'data', 'skills.json');
  const config = { disabled: [], aliases: { ...DEFAULT_ALIASES }, legacy: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed.disabled)) config.disabled = parsed.disabled.map(String);
    if (parsed.aliases && typeof parsed.aliases === 'object') config.aliases = { ...DEFAULT_ALIASES, ...parsed.aliases };
    if (Array.isArray(parsed.skills)) config.legacy = parsed.skills.filter((item) => item && typeof item.id === 'string');
  } catch { /* 缺文件/坏文件按空配置处理 */ }
  return config;
}

export function resolveSkillName(name, config) {
  const key = String(name ?? '').trim();
  return config.aliases[key] ?? key;
}

export function loadSkill({ name, root, skillsRoot } = {}) {
  const config = readSkillConfig({ root });
  const wanted = resolveSkillName(name, config);
  const discovered = discoverSkills({ root, skillsRoot });
  const found = discovered.skills.find((skill) => skill.name === wanted);
  if (found) {
    const raw = fs.readFileSync(found.skillFile, 'utf8');
    const parsed = parseSkillMarkdown(raw, { dirName: found.name });
    return { ...found, ...parsed };
  }
  // 兼容旧格式：data/skills/<id>.md（只读，不写回旧格式）
  const rawKey = String(name ?? '').trim();
  const legacy = config.legacy.find((item) => item.id === rawKey || item.id === wanted || resolveSkillName(item.id, config) === wanted);
  if (legacy) {
    const base = root ? path.resolve(root) : CODE_ROOT;
    const safeId = String(legacy.id).replace(/[^A-Za-z0-9._-]/g, '_');
    let body = String(legacy.content ?? '');
    try { body = fs.readFileSync(path.join(base, 'data', 'skills', `${safeId}.md`), 'utf8'); } catch { /* 用配置正文 */ }
    return {
      name: legacy.id,
      description: String(legacy.description ?? ''),
      license: '',
      compatibility: '',
      metadata: {},
      body: body.trim(),
      raw: body,
      dir: path.join(base, 'data', 'skills'),
      skillFile: path.join(base, 'data', 'skills', `${safeId}.md`),
      requiresMcp: String(legacy.requiresMcp ?? ''),
      legacy: true,
    };
  }
  throw new SkillError('SKILL_NOT_FOUND', `未知技能：${name}`);
}

/** 按需读取 references/ 下的资料；拒绝绝对路径、..、符号链接与越界真实路径。 */
export function readSkillReference({ name, path: relPath, root, skillsRoot } = {}) {
  const skill = loadSkill({ name, root, skillsRoot });
  if (skill.legacy) throw new SkillError('SKILL_NO_REFERENCES', '旧格式 Skill 没有 references 目录');
  const raw = String(relPath ?? '').replace(/\\/g, '/').trim();
  if (raw === '' || raw.startsWith('/') || raw.includes('\0')) throw new SkillError('SKILL_BAD_REFERENCE_PATH', 'references 路径不合法');
  const parts = raw.split('/').filter(Boolean);
  if (parts.length < 2 || parts[0] !== 'references' || parts.some((part) => part === '.' || part === '..')) {
    throw new SkillError('SKILL_BAD_REFERENCE_PATH', '只能读取该技能的 references/ 目录下相对路径');
  }
  const referencesDir = path.join(skill.dir, 'references');
  const target = path.resolve(skill.dir, ...parts);
  const rel = path.relative(path.resolve(referencesDir), target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new SkillError('SKILL_REFERENCE_OUTSIDE', 'references 路径越界');
  }
  try {
    const lst = fs.lstatSync(target);
    if (lst.isSymbolicLink()) throw new SkillError('SKILL_REFERENCE_SYMLINK', '拒绝读取符号链接资料');
    if (!lst.isFile()) throw new SkillError('SKILL_REFERENCE_NOT_FILE', 'references 路径不是普通文件');
    const realTarget = fs.realpathSync.native(target);
    const realRefs = fs.realpathSync.native(referencesDir);
    if (!(realTarget === realRefs || realTarget.startsWith(realRefs + path.sep))) throw new SkillError('SKILL_REFERENCE_OUTSIDE', 'references 真实路径越界');
    return fs.readFileSync(realTarget, 'utf8');
  } catch (error) {
    if (error instanceof SkillError) throw error;
    throw new SkillError('SKILL_REFERENCE_NOT_FOUND', 'references 资料不存在或不可读');
  }
}

/** 计算当前委员可用的 Skills：默认全部未被禁用的；member.skills 非空时作为显式选择清单（旧 ID 按别名映射）。 */
export function availableSkills({ member = {}, mounted = [], root, skillsRoot } = {}) {
  const config = readSkillConfig({ root });
  const disabled = new Set([...config.disabled, ...(Array.isArray(member.disabledSkills) ? member.disabledSkills.map(String) : [])]);
  const discovered = discoverSkills({ root, skillsRoot }).skills;
  const explicit = Array.isArray(member.skills) && member.skills.length > 0
    ? new Set(member.skills.map((name) => resolveSkillName(name, config)))
    : null;
  return discovered.filter((skill) => {
    if (disabled.has(skill.name)) return false;
    if (explicit) return explicit.has(skill.name);
    return true;
  });
}

export function renderSkillsIndex(skills) {
  const list = Array.isArray(skills) ? skills : [];
  if (list.length === 0) return '';
  return [
    '## 可用技能索引（只给名称与用途；需要时用 skill_load 读全文，必要资料用 skill_read_reference 按需读取）',
    ...list.map((skill) => `- ${skill.name}：${skill.description}`),
  ].join(String.fromCharCode(10));
}

/** 给面板/存储层的目录视图：读标准 Skill 并映射为兼容字段；旧配置只在没有标准 Skill 时回退。 */
export function catalogSkills({ root, skillsRoot } = {}) {
  const discovered = discoverSkills({ root, skillsRoot });
  if (discovered.skills.length > 0) {
    return discovered.skills.map((skill) => {
      const loaded = loadSkill({ name: skill.name, root, skillsRoot });
      return {
        id: skill.name,
        name: String(skill.metadata['display-name'] ?? skill.metadata.displayName ?? skill.name),
        description: skill.description,
        content: loaded.body,
        requiresMcp: skill.requiresMcp,
        standard: true,
        path: `${skill.name}/SKILL.md`,
      };
    });
  }
  const base = root ? path.resolve(root) : CODE_ROOT;
  const legacy = readSkillConfig({ root: base }).legacy;
  return legacy.map((item) => {
    let content = String(item.content ?? '');
    try { content = fs.readFileSync(path.join(base, 'data', 'skills', `${String(item.id).replace(/[^A-Za-z0-9._-]/g, '_')}.md`), 'utf8'); } catch { /* 用记录正文 */ }
    return { ...item, content, standard: false };
  });
}

/** 面板保存 Skill 目录：写标准目录（新增/更新）；被移除的目录移入 .archive 而不是物理删除。 */
export function saveSkillCatalog({ root, skillsRoot, skills = [] } = {}) {
  const dir = skillsRoot ? skillsContainer(skillsRoot) : resolveSkillsRoot({ root });
  fs.mkdirSync(dir, { recursive: true });
  const keep = new Set();
  for (const item of Array.isArray(skills) ? skills : []) {
    if (!item || typeof item.id !== 'string') continue;
    const name = resolveSkillName(item.id, readSkillConfig({ root }));
    if (!NAME_RE.test(name)) throw new SkillError('SKILL_BAD_NAME', `技能 id 不合法：${name}`);
    const skillDir = path.join(dir, name);
    const skillFile = path.join(skillDir, 'SKILL.md');
    fs.mkdirSync(skillDir, { recursive: true });
    const metaLines = [];
    if (item.requiresMcp) metaLines.push(`  requires-mcp: ${JSON.stringify(String(item.requiresMcp))}`);
    if (item.name && item.name !== name) metaLines.push(`  display-name: ${JSON.stringify(String(item.name))}`);
    const metadataBlock = metaLines.length ? `metadata:\n${metaLines.join('\n')}\n` : '';
    const frontmatter = `---\nname: ${name}\ndescription: ${JSON.stringify(String(item.description ?? '').replace(/\r?\n/g, ' ')).trim()}\n${metadataBlock}---\n\n`;
    fs.writeFileSync(skillFile, `${frontmatter}${String(item.content ?? '').trim()}\n`, 'utf8');
    keep.add(name);
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const removed = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !keep.has(entry.name)).map((entry) => entry.name);
  if (removed.length > 0) {
    const archive = path.join(dir, '.archive', new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(archive, { recursive: true });
    for (const name of removed) {
      fs.renameSync(path.join(dir, name), path.join(archive, name));
    }
  }
  return catalogSkills({ root, skillsRoot: dir });
}
