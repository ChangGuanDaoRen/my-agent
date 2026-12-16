// Rules 加载器：每轮现场读取 agent-rules 的 global/*.md → hosts/<host>.md → 项目规则，不缓存。
// 优先级与内容边界由 agent-rules 资产维护；Host 只负责加载与注入，不把规则交给模型自行决定是否遵守。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CODE_ROOT = path.resolve(HERE, '..', '..');

export function resolveRulesRoot({ root } = {}) {
  if (process.env.MY_AGENT_RULES_DIR) return path.resolve(process.env.MY_AGENT_RULES_DIR);
  if (process.env.MY_AGENT_HOME && !root) return path.join(path.resolve(process.env.MY_AGENT_HOME), 'data', 'rules');
  const base = root ? path.resolve(root) : CODE_ROOT;
  const home = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : '';
  if (home && base === home) return path.join(base, 'data', 'rules');
  if (base === CODE_ROOT) return path.resolve(CODE_ROOT, '..', 'agent-rules');
  return path.join(base, 'data', 'rules');
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readRuleFile(file, boundary = '') {
  try {
    const lst = fs.lstatSync(file);
    if (lst.isSymbolicLink()) return { ok: false, code: 'symlink_rejected', error: '规则文件是符号链接或 junction，拒绝读取' };
    if (!lst.isFile()) return { ok: false, code: 'not_a_file', error: '规则路径不是普通文件' };
    let real = fs.realpathSync.native(file);
    if (boundary) {
      const realBase = fs.realpathSync.native(boundary);
      if (!isInside(real, realBase)) return { ok: false, code: 'outside_root', error: '规则文件指向规则目录之外，拒绝读取' };
    }
    const text = fs.readFileSync(real, 'utf8').replace(/^\uFEFF/, '').trim();
    if (text === '') return { ok: false, code: 'empty', error: '规则文件是空的' };
    return { ok: true, text };
  } catch (error) {
    return { ok: false, code: error?.code ?? 'unreadable', error: '规则文件不可读（' + String(error?.code ?? '错误') + '）' };
  }
}

function titleOf(file, text) {
  const first = text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  const heading = first.replace(/^#+\s*/, '').trim();
  return heading || path.basename(file, '.md');
}

/**
 * 读取全部适用规则。文件缺失不崩，返回 errors 供调用方如实记录警告；不把路径拼进错误。
 * @returns {{files: Array<{scope:string,file:string,title:string,text:string}>, errors: Array<{scope:string,file:string,code:string}>, root:string}}
 */
export function loadRules({ root, host = 'my-agent', projectRules = [] } = {}) {
  const rulesRoot = resolveRulesRoot({ root });
  const files = [];
  const errors = [];
  const load = (file, scope, boundary) => {
    const read = readRuleFile(file, boundary);
    if (!read.ok) {
      errors.push({ scope, file: path.basename(file), code: read.code });
      return;
    }
    files.push({ scope, file: path.basename(file), title: titleOf(file, read.text), text: read.text });
  };

  const globalDir = path.join(rulesRoot, 'global');
  let globalEntries = [];
  try {
    globalEntries = fs.readdirSync(globalDir).filter((name) => /\.md$/i.test(name) && !/^readme\.md$/i.test(name)).sort();
  } catch (error) {
    errors.push({ scope: 'global', file: 'global', code: error?.code ?? 'unreadable' });
  }
  for (const name of globalEntries) load(path.join(globalDir, name), 'global', rulesRoot);

  load(path.join(rulesRoot, 'hosts', `${host}.md`), 'host', rulesRoot);

  const projectList = Array.isArray(projectRules) ? projectRules : [];
  const seen = new Set();
  for (const entry of projectList) {
    if (typeof entry !== 'string' || entry.trim() === '') continue;
    const file = path.resolve(entry);
    if (seen.has(file)) continue;
    seen.add(file);
    load(file, 'project', '');
  }
  return { files, errors, root: rulesRoot };
}

export function renderRules(loaded) {
  const files = Array.isArray(loaded?.files) ? loaded.files : [];
  if (files.length === 0) return '';
  const scopes = [
    ['global', '## 全局规则（agent-rules/global，Host 强制加载，必须遵守）'],
    ['host', '## Host 适配规则（agent-rules/hosts）'],
    ['project', '## 项目规则（项目自己的 AGENTS.md / 规则）'],
  ];
  const sections = [];
  for (const [scope, heading] of scopes) {
    const items = files.filter((file) => file.scope === scope);
    if (items.length === 0) continue;
    sections.push(heading + String.fromCharCode(10, 10) + items.map((item) => `### ${item.title}${String.fromCharCode(10)}${item.text}`).join(String.fromCharCode(10, 10)));
  }
  return sections.join(String.fromCharCode(10, 10));
}
