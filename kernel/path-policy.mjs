// 文件访问路径策略：全盘可读（Windows ACL 仍然是最终边界），只排除用户指定的秘密目录。
// 所有入口（读、写、编辑、ls、grep、glob）都必须先过这里，而不是读进上下文后再隐藏。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.dirname(HERE);
const DEFAULT_SECRET_DIRS = ['C:/my/key'];

function normalizeReal(target) {
  let out;
  try {
    out = fs.realpathSync.native(target);
  } catch {
    // 不存在的尾巴逐级拼回去，保证新建/尚未存在的目标也能判断。
    let current = path.resolve(target);
    const tail = [];
    for (;;) {
      try {
        current = fs.realpathSync.native(current);
        break;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) break;
        tail.unshift(path.basename(current));
        current = parent;
      }
    }
    out = tail.length ? path.join(current, ...tail) : current;
  }
  while (out.length > 1 && (out.endsWith(path.sep) || out.endsWith('/'))) out = out.slice(0, -1);
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

function hasAlternateDataStream(target) {
  const text = String(target ?? '');
  if (process.platform !== 'win32') return false;
  const body = /^[A-Za-z]:/.test(text) ? text.slice(2) : text;
  return body.includes(':');
}

function insidePath(target, dir) {
  const a = normalizeReal(target);
  const b = normalizeReal(dir);
  return a === b || a.startsWith(`${b}${path.sep}`);
}

export function secretDirs({ root = process.env.MY_AGENT_HOME || DEFAULT_ROOT } = {}) {
  const fromEnv = String(process.env.MY_AGENT_SECRET_DIRS ?? '')
    .split(/[;\n]/).map((item) => item.trim()).filter(Boolean);
  if (fromEnv.length > 0) return [...new Set(fromEnv.map((item) => path.resolve(item)))];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'data', 'secret-dirs.json'), 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.dirs) ? raw.dirs : []);
    const dirs = list.map((item) => String(item ?? '').trim()).filter(Boolean).map((item) => path.resolve(item));
    if (dirs.length > 0) return [...new Set(dirs)];
  } catch { /* 没配置文件就用默认秘密目录 */ }
  return [...DEFAULT_SECRET_DIRS];
}

/** 返回命中的秘密目录路径；ABS/ADS 一律按秘密路径处理。 */
export function secretPathOf(target, options = {}) {
  const raw = String(target ?? '').trim();
  if (raw === '') return null;
  if (hasAlternateDataStream(raw)) return 'ADS';
  for (const dir of secretDirs(options)) {
    if (insidePath(raw, dir)) return dir;
  }
  return null;
}

export function mentionsSecretPath(text, options = {}) {
  const raw = String(text ?? '');
  if (raw === '') return null;
  const lower = raw.toLowerCase().replace(/\\/g, '/');
  for (const dir of secretDirs(options)) {
    const normalized = String(dir).toLowerCase().replace(/\\/g, '/').replace(/\/$/, '');
    if (normalized && (lower.includes(normalized) || lower.includes(`/${path.basename(normalized)}/`) )) return dir;
  }
  return null;
}

export function isSecretPath(target, options = {}) {
  return secretPathOf(target, options) !== null;
}

export function assertNotSecretPath(target, options = {}) {
  const hit = secretPathOf(target, options);
  if (!hit) return;
  const err = new Error(`SECRET_PATH_DENIED:${target}（位于秘密区域 ${hit}，禁止读取或写入）`);
  err.retryable = false;
  err.code = 'SECRET_PATH_DENIED';
  throw err;
}

export { normalizeReal as normalizedPath, insidePath };
