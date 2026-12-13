// 长任务交接：一份按会话存的小结（目标、验收、事实、已完成、产物、失败、未决、下一步）。
// 它不复制聊天记录与大段输出，只存结论与指针；每轮开头由内核读进系统提示词，
// 换模型、刷新会话、压缩历史之后都能快速接上。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const HANDOFF_FIELDS = ['goal', 'acceptance', 'facts', 'done', 'files', 'failures', 'open', 'next', 'status'];

export function handoffFileOf(memberDir, sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
    throw new Error(`BAD_SESSION_ID:${sessionId}`);
  }
  return path.join(String(memberDir), 'handoff', `${sessionId}.json`);
}

function normalizeFact(item) {
  if (typeof item === 'string') return { text: item.trim(), verified: false };
  if (!item || typeof item !== 'object') return null;
  const text = String(item.text ?? '').trim();
  if (text === '') return null;
  return { text, verified: item.verified === true, ...(typeof item.source === 'string' && item.source !== '' ? { source: item.source.slice(0, 200) } : {}) };
}

function normalizeFile(item) {
  if (typeof item === 'string') return { path: item.trim() };
  if (!item || typeof item !== 'object') return null;
  const file = String(item.path ?? '').trim();
  if (file === '') return null;
  return {
    path: file,
    ...(typeof item.note === 'string' && item.note !== '' ? { note: item.note.slice(0, 200) } : {}),
    ...(typeof item.runId === 'string' && item.runId !== '' ? { runId: item.runId } : {}),
  };
}

export function emptyHandoff() {
  return { goal: '', acceptance: [], facts: [], done: [], files: [], failures: [], open: [], next: [], status: '', updatedAt: '', updatedBy: '' };
}

export function normalizeHandoff(raw) {
  const base = emptyHandoff();
  if (!raw || typeof raw !== 'object') return base;
  if (typeof raw.goal === 'string') base.goal = raw.goal.trim();
  for (const key of ['acceptance', 'done', 'failures', 'open', 'next']) {
    if (Array.isArray(raw[key])) base[key] = raw[key].map((item) => String(item).trim()).filter(Boolean);
  }
  if (Array.isArray(raw.facts)) base.facts = raw.facts.map(normalizeFact).filter(Boolean);
  if (Array.isArray(raw.files)) base.files = raw.files.map(normalizeFile).filter(Boolean);
  if (typeof raw.status === 'string') base.status = raw.status.trim();
  if (typeof raw.updatedAt === 'string') base.updatedAt = raw.updatedAt;
  if (typeof raw.updatedBy === 'string') base.updatedBy = raw.updatedBy;
  return base;
}

export function readHandoffSync(memberDir, sessionId) {
  try {
    return normalizeHandoff(JSON.parse(fs.readFileSync(handoffFileOf(memberDir, sessionId), 'utf8')));
  } catch {
    return null;
  }
}

export async function readHandoff(memberDir, sessionId) {
  try {
    return normalizeHandoff(JSON.parse(await fsp.readFile(handoffFileOf(memberDir, sessionId), 'utf8')));
  } catch {
    return null;
  }
}

export async function writeHandoff(memberDir, sessionId, handoff, by = 'agent') {
  const file = handoffFileOf(memberDir, sessionId);
  const value = normalizeHandoff(handoff);
  value.updatedAt = new Date().toISOString();
  value.updatedBy = String(by ?? 'agent');
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(value, null, 2), 'utf8');
  await fsp.rename(temp, file);
  return value;
}

const dedupe = (list, key = (item) => JSON.stringify(item)) => {
  const seen = new Set();
  return list.filter((item) => {
    const mark = key(item);
    if (seen.has(mark)) return false;
    seen.add(mark);
    return true;
  });
};

/**
 * 合并一次更新。默认是「追加 + 去重」，replace 才整段替换。
 * 事实按 text 去重；后一次说 verified 以新值为准（先推断后核实是常见顺序）。
 */
export function mergeHandoff(current, patch = {}) {
  const base = normalizeHandoff(current);
  const next = normalizeHandoff(patch);
  const replace = patch.replace === true;
  if (typeof patch.goal === 'string' && patch.goal.trim() !== '') base.goal = patch.goal.trim();
  if (typeof patch.status === 'string' && patch.status.trim() !== '') base.status = patch.status.trim();
  for (const key of ['acceptance', 'done', 'failures', 'open', 'next']) {
    if (!Array.isArray(patch[key])) continue;
    base[key] = replace ? next[key] : dedupe([...base[key], ...next[key]]);
  }
  if (Array.isArray(patch.facts)) {
    const merged = replace ? next.facts : [...base.facts, ...next.facts];
    const byText = new Map();
    for (const fact of merged) {
      const existing = byText.get(fact.text);
      byText.set(fact.text, existing ? { ...existing, ...fact, verified: existing.verified || fact.verified, source: fact.source ?? existing.source } : fact);
    }
    base.facts = [...byText.values()];
  }
  if (Array.isArray(patch.files)) {
    const merged = replace ? next.files : [...base.files, ...next.files];
    const byPath = new Map();
    for (const file of merged) byPath.set(file.path, { ...(byPath.get(file.path) ?? {}), ...file });
    base.files = [...byPath.values()];
  }
  return base;
}

/** 给系统提示词用的紧凑文本；没有内容就返回空串。 */
export function renderHandoff(handoff) {
  const value = normalizeHandoff(handoff);
  const lines = [];
  if (value.goal) lines.push(`目标：${value.goal}`);
  if (value.status) lines.push(`当前状态：${value.status}`);
  if (value.acceptance.length) lines.push(`验收：${value.acceptance.join('；')}`);
  if (value.facts.length) lines.push(`已确认的事实：${value.facts.map((fact) => `${fact.text}${fact.verified ? '' : '（未核实）'}`).join('；')}`);
  if (value.done.length) lines.push(`已完成：${value.done.join('；')}`);
  if (value.files.length) lines.push(`产物：${value.files.map((file) => file.path).join('；')}`);
  if (value.failures.length) lines.push(`失败/踩坑：${value.failures.join('；')}`);
  if (value.open.length) lines.push(`未决：${value.open.join('；')}`);
  if (value.next.length) lines.push(`下一步：${value.next.join('；')}`);
  if (value.updatedAt) lines.push(`上次更新：${value.updatedAt}`);
  return lines.join(String.fromCharCode(10));
}
