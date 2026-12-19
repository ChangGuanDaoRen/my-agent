// Runtime 源码指纹：让常驻内核的 runtime 缓存能感知「磁盘上的 kernel 代码变了」。
// 2026-12-19 改为内容哈希：旧实现只用「路径 + 大小 + mtime」，同长度且在 mtime 精度内修改会漏检。
// 扫描边界保持不变：只递归扫描 kernel 下 .mjs，跳过隐藏文件与 .bak-* 备份；读失败/扫描中文件变化返回 ''。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function ignoredEntry(name) {
  return name.startsWith('.') || name.includes('.bak-');
}

/** 递归收集并哈希 dir 下的 .mjs 文件；任何读失败或文件在读取期间变化都返回 false。 */
function collectMjs(dir, base, out, depth = 0) {
  if (depth > 4) return false;
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of list) {
    if (ignoredEntry(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!collectMjs(full, base, out, depth + 1)) return false;
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    try {
      const before = fs.statSync(full, { bigint: true });
      const bytes = fs.readFileSync(full);
      const after = fs.statSync(full, { bigint: true });
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || BigInt(bytes.length) !== after.size) {
        return false; // 扫描过程中文件被改写：本轮不返回看似有效的指纹
      }
      const rel = path.relative(base, full).split(path.sep).join('/');
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      out.push(`${rel}:${digest}`);
    } catch {
      return false;
    }
  }
  return true;
}

/** 返回当前 kernel 源码指纹（稳定、可跨进程比较）。失败时返回空串。 */
export function runtimeFingerprint(dir = HERE) {
  const entries = [];
  if (!collectMjs(String(dir), String(dir), entries)) return '';
  if (entries.length === 0) return '';
  entries.sort();
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16);
}

/** 供 runner 判断常驻进程是否过期：两端指纹不同（或任一为空）即视为过期。 */
export function fingerprintChanged(current, observed) {
  if (!current || !observed) return true;
  return current !== observed;
}
