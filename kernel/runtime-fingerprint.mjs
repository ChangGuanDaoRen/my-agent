// Runtime 源码指纹：让常驻内核的 runtime 缓存能感知「磁盘上的 kernel 代码变了」。
// 背景：server/runner.mjs 按委员复用 kernel/main.mjs --serve 进程，进程空闲 30 分钟才回收；
// 只按成员配置做 key 时，改了 kernel 源码后旧进程仍跑旧代码（生产实测工具结果治理不生效）。
//
// 2026-12-18 修正：旧实现只扫 kernel 顶层 *.mjs（实测顶层 25 个、子目录另有 23 个：
// context:10 mcp:4 memory:1 prompt:5 tools:3），所以改 kernel/prompt/*.mjs（规则与技能加载）、
// kernel/context/*.mjs（压缩与预算）、kernel/mcp/*.mjs、kernel/tools/*.mjs 都不会触发重建——
// 「规则与技能未加载」「工具结果治理不生效」正是这一类。现在递归扫描整个 kernel 树。
// 这里只做轻量文件元数据指纹（路径 + 大小 + mtimeMs），不做内容哈希：
//   · 足够发现「源码被改过」这一事实，重建 runtime；
//   · 不读源码正文，不在进程启动时做昂贵 IO；
//   · 只收 .mjs，跳过隐藏文件与 .bak-* 备份（备份是历史产物，改它们不该触发重建）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 递归收集 dir 下的 .mjs 文件（相对路径 + 大小 + mtime）。读不了任何一项就返回 null，让调用方放弃缓存。 */
function collectMjs(dir, base, out, depth = 0) {
  // kernel 树很浅（最多两三层）；给个硬上限，避免异常目录结构把扫描拖成全盘遍历。
  if (depth > 4) return true;
  let list;
  try {
    list = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of list) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!collectMjs(full, base, out, depth + 1)) return false;
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
    try {
      const stat = fs.statSync(full);
      out.push(`${path.relative(base, full).split(path.sep).join('/')}:${stat.size}:${Math.round(stat.mtimeMs)}`);
    } catch {
      // 文件在扫描中被改动/删除：这次指纹不完整，宁可返回空串让调用方不缓存。
      return false;
    }
  }
  return true;
}

/** 返回当前 kernel 源码的指纹（稳定、可跨进程比较）。失败时返回空串，调用方据此跳过指纹约束。 */
export function runtimeFingerprint(dir = HERE) {
  const entries = [];
  if (!collectMjs(String(dir), String(dir), entries)) return '';
  if (entries.length === 0) return '';
  entries.sort();
  return crypto.createHash('sha256').update(entries.join('|')).digest('hex').slice(0, 16);
}

/** 供 runner 判断常驻进程是否过期：两端指纹不同（或任一为空）即视为过期。 */
export function fingerprintChanged(current, observed) {
  if (!current || !observed) return true;
  return current !== observed;
}
