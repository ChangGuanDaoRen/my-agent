// Tool Output Governance：不同工具输出用不同保留策略，不无审计截断代码/表格/错误日志。
//
// 分类与策略（见 CONTEXT_SECTION_DEFINITIONS.tool_output）：
//   status      简单状态 → 保留摘要
//   search      搜索结果 → 保留关键结果与来源 URL
//   webpage     大型网页 → 保留摘要 + 原始来源
//   code        代码文件/补丁 → 保留文件路径 + 头尾行 + 可重新读取提示（不随机截断）
//   error_log   错误日志 → 保留关键错误（头）+ 末尾上下文
//   table       表格 → 保留表头 + 前若干行（不破坏行列关系）
//   image       图片/附件 → 保留引用与元数据
//   json        结构化 JSON → 结构化截取（保留长度信息）
//   text        其他文本 → 摘要
// 任何策略都附带「关键引用」（路径/URL/ID），原始内容仍在会话历史（kernel/<sid>.jsonl）里可追溯。
import { messageIdAt } from './store.mjs';

export const TOOL_OUTPUT_CATEGORIES = ['status', 'search', 'webpage', 'code', 'error_log', 'table', 'image', 'json', 'text'];

export const RETENTION_POLICIES = {
  status: { strategy: 'summary', keepChars: 300, compressible: false, recoverable: false, note: '简单状态保留摘要' },
  search: { strategy: 'key-results', keepResults: 5, keepChars: 1200, keepSourceUrls: true, compressible: true, recoverable: true, note: '保留关键结果与来源 URL' },
  webpage: { strategy: 'summary+source', keepChars: 1200, keepSourceUrl: true, compressible: true, recoverable: true, note: '保留摘要与原始来源引用' },
  code: { strategy: 'full-or-ref', keepHeadLines: 40, keepTailLines: 10, compressible: true, recoverable: true, note: '按行保留头尾并给出完整内容读取提示，不随机截断' },
  error_log: { strategy: 'key-error+context', keepHeadLines: 12, keepTailLines: 8, keepChars: 1500, compressible: true, recoverable: true, note: '保留关键错误与必要上下文' },
  table: { strategy: 'structured', keepRows: 10, keepHeader: true, compressible: true, recoverable: true, note: '保留表头与前若干行，不破坏行列关系' },
  image: { strategy: 'ref+meta', keepRef: true, compressible: false, recoverable: true, note: '保留引用、元数据与可访问性' },
  json: { strategy: 'structured', keepChars: 1200, compressible: true, recoverable: true, note: '结构化截取，保留长度信息' },
  text: { strategy: 'summary', keepChars: 800, compressible: true, recoverable: true, note: '保留摘要与关键引用' },
};

const CODE_RE = /^(?:diff --git |@@ |\+\+\+ |--- |import |export |function |const |let |class |def |#include |package |public |private |async function |interface |type )/m;
const ERROR_RE = /(?:^|\n)\s*(?:Traceback \(most recent call last\)|(?:[A-Za-z]*Error|Exception):|FAIL(?:ED)?\b|panic:|fatal:|error:|stderr)/i;
const STACK_RE = /(?:^|\n)\s+at .+:\d+:\d+|\n\s+File ".*", line \d+/;
const IMAGE_REF_RE = /(?:data:image\/|\/uploads\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp|gif)|!\[[^\]]*\]\([^)]*\))/i;

/** 从文本里提取关键引用：路径、URL、会话/块/运行 id、哈希。 */
export function extractKeyRefs(text) {
  const raw = String(text ?? '');
  const uniq = (list) => [...new Set(list)].slice(0, 12);
  const paths = uniq(raw.match(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>|，；）)\]]+/g) ?? []);
  const urls = uniq(raw.match(/https?:\/\/[^\s"'<>）)\]]+/g) ?? []);
  const ids = uniq(raw.match(/\b(?:m|blk|run|evt|call|turn|s)-[A-Za-z0-9._-]{1,}\b/g) ?? []);
  const hashes = uniq(raw.match(/\b[a-f0-9]{32,64}\b/gi) ?? []).slice(0, 4);
  return { paths, urls, ids, hashes };
}

function looksLikeTable(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length < 2) return false;
  const pipeLines = lines.filter((line) => line.includes('|'));
  if (pipeLines.length >= 2 && /\|\s*:?-{2,}/.test(pipeLines[1] ?? '')) return true;
  if (pipeLines.length >= 3 && pipeLines.length >= lines.length * 0.6) return true;
  const tabLines = lines.filter((line) => line.includes('\t'));
  if (tabLines.length >= 3 && tabLines.length >= lines.length * 0.6) return true;
  return false;
}

/** 判断工具输出类别（只看本地文本与工具名，不做语义模型判断）。 */
export function classifyToolOutput({ tool = '', text = '', input = {} } = {}) {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  const name = String(tool ?? '').toLowerCase();
  if (/attachment|image|upload/.test(name) || input?.isImage === true || (trimmed.length < 4000 && IMAGE_REF_RE.test(trimmed))) return 'image';
  if (trimmed === '') return 'status';
  if (ERROR_RE.test(trimmed) || STACK_RE.test(trimmed)) return 'error_log';
  if (looksLikeTable(trimmed)) return 'table';
  if (/```/.test(trimmed) || CODE_RE.test(trimmed) || /^(read|edit|write)$/.test(name) && /[{}\[\];]|^\s{2,}\S/m.test(trimmed)) return 'code';
  if (/search/.test(name)) return 'search';
  if (/fetch|web|page|http/.test(name) && trimmed.length > 800) return 'webpage';
  if (/^[{[]/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.some((item) => item && typeof item === 'object' && ('url' in item || 'title' in item || 'href' in item))) return 'search';
      return 'json';
    } catch { /* 不是合法 JSON，继续按文本判断 */ }
  }
  if (trimmed.length <= 300 && !trimmed.includes('\n')) return 'status';
  const urlCount = (trimmed.match(/https?:\/\//g) ?? []).length;
  if (urlCount >= 2) return 'search';
  if (trimmed.length > 2000 && (/<html|<article|<div/i.test(trimmed) || urlCount >= 1)) return 'webpage';
  return 'text';
}

function clipLines(text, headLines, tailLines, { maxLineChars = 200 } = {}) {
  const rawLines = String(text ?? '').split(/\r?\n/);
  const lines = rawLines.map((line) => (line.length > maxLineChars ? `${line.slice(0, maxLineChars)}…` : line));
  if (lines.length <= headLines + tailLines) return { text: lines.join('\n'), truncated: false, omittedLines: 0 };
  const omitted = lines.length - headLines - tailLines;
  return {
    text: [...lines.slice(0, headLines), `…（省略 ${omitted} 行；原文仍在会话历史里，可按需重新读取）…`, ...lines.slice(-tailLines)].join('\n'),
    truncated: true,
    omittedLines: omitted,
  };
}

function clipChars(text, max) {
  const raw = String(text ?? '');
  if (raw.length <= max) return { text: raw, truncated: false };
  return { text: `${raw.slice(0, max)}…（共 ${raw.length} 字符，已截断 ${raw.length - max} 字符）`, truncated: true };
}

function refsLine(refs) {
  const bits = [];
  if (refs.paths.length) bits.push(`路径：${refs.paths.join('、')}`);
  if (refs.urls.length) bits.push(`来源：${refs.urls.join('、')}`);
  if (refs.ids.length) bits.push(`ID：${refs.ids.join('、')}`);
  if (refs.hashes.length) bits.push(`哈希：${refs.hashes.join('、')}`);
  return bits.length ? `【关键引用】${bits.join('；')}` : '';
}

function searchExcerpt(raw, policy, refs) {
  // 尽量从 JSON 或文本行里找结果条目，保留前 N 条与来源 URL。
  const lines = [];
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.results) ? parsed.results : (Array.isArray(parsed?.items) ? parsed.items : null));
    if (list) {
      for (const item of list.slice(0, policy.keepResults)) {
        if (item && typeof item === 'object') {
          const title = String(item.title ?? item.name ?? '').slice(0, 120);
          const url = String(item.url ?? item.href ?? item.link ?? '');
          lines.push(`- ${title}${url ? `（${url}）` : ''}`);
        } else lines.push(`- ${String(item).slice(0, 160)}`);
      }
      lines.push(`（共 ${list.length} 条结果，保留前 ${Math.min(list.length, policy.keepResults)} 条）`);
      return lines.join('\n');
    }
  } catch { /* 非 JSON 走文本行 */ }
  const picked = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    if (/https?:\/\//.test(line) || /^\s*(?:[-*]|\d+[.)])\s+/.test(line)) picked.push(line.trim().slice(0, 220));
    if (picked.length >= policy.keepResults) break;
  }
  if (picked.length > 0) return `${picked.join('\n')}\n（共 ${raw.split(/\r?\n/).filter((l) => l.trim()).length} 行，保留关键结果与来源）`;
  return clipChars(raw, policy.keepChars).text;
}

/**
 * 按分类生成受控摘录：返回 { category, policy, excerpt, truncated, omitted, refs, recoverableHint }。
 * 永不丢弃关键引用（路径/URL/ID）；代码与表格不随机截断。
 */
export function governToolOutput({ tool = '', text = '', input = {}, maxChars = 1200 } = {}) {
  const raw = String(text ?? '');
  const category = classifyToolOutput({ tool, text: raw, input });
  const policy = RETENTION_POLICIES[category] ?? RETENTION_POLICIES.text;
  const refs = extractKeyRefs(raw);
  let excerpt = '';
  let truncated = false;
  let omitted = null;

  if (category === 'status') {
    const out = clipChars(raw, policy.keepChars);
    excerpt = out.text; truncated = out.truncated;
  } else if (category === 'search') {
    excerpt = searchExcerpt(raw, policy, refs);
    truncated = excerpt.length < raw.length;
  } else if (category === 'webpage') {
    const limit = Math.min(policy.keepChars, Math.max(200, maxChars));
    const out = clipChars(raw, limit);
    excerpt = out.text; truncated = out.truncated;
  } else if (category === 'code') {
    const out = clipLines(raw, policy.keepHeadLines, policy.keepTailLines);
    excerpt = out.text; truncated = out.truncated; omitted = out.omittedLines;
    excerpt += `\n【代码/补丁已按行保留头尾；完整内容可从文件或原工具结果重新读取】`;
  } else if (category === 'error_log') {
    const out = clipLines(raw, policy.keepHeadLines, policy.keepTailLines);
    excerpt = out.text; truncated = out.truncated; omitted = out.omittedLines;
    if (excerpt.length > Math.max(policy.keepChars, maxChars)) {
      const cut = clipChars(excerpt, Math.max(policy.keepChars, maxChars));
      excerpt = cut.text; truncated = true;
    }
  } else if (category === 'table') {
    const lines = raw.split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => (line.length > 400 ? `${line.slice(0, 400)}…` : line));
    const header = lines.slice(0, 2);
    const rows = lines.slice(2);
    const keep = rows.slice(0, policy.keepRows);
    excerpt = [...header, ...keep].join('\n');
    if (rows.length > keep.length) {
      excerpt += `\n…（共 ${rows.length} 行数据，保留表头与前 ${keep.length} 行；行列结构未改动）`;
      truncated = true;
      omitted = rows.length - keep.length;
    }
  } else if (category === 'image') {
    excerpt = `${clipChars(raw, 400).text}`;
    truncated = raw.length > 400;
  } else if (category === 'json') {
    const limit = Math.max(policy.keepChars, maxChars);
    const out = clipChars(raw, limit);
    excerpt = out.text; truncated = out.truncated;
  } else {
    const limit = Math.min(policy.keepChars, Math.max(300, maxChars));
    const out = clipChars(raw, limit);
    excerpt = out.text; truncated = out.truncated;
  }

  const refsText = refsLine(refs);
  if (refsText && !excerpt.includes('【关键引用】')) excerpt = `${excerpt}\n${refsText}`;
  return {
    category,
    policy: { ...policy },
    excerpt,
    truncated,
    omitted,
    refs,
    originalChars: raw.length,
    excerptChars: excerpt.length,
    recoverableHint: policy.recoverable ? '原文仍在会话历史 kernel/<sid>.jsonl，可展开原文或重新调用工具获取' : '',
  };
}

/** 分析一段消息里的工具输出（用于 /context 的治理总览；不改变历史）。 */
export function analyzeToolOutputs(messages = [], { limit = 50 } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index];
    if (message?.role !== 'tool') continue;
    const raw = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
    const category = classifyToolOutput({ tool: '', text: raw });
    const policy = RETENTION_POLICIES[category] ?? RETENTION_POLICIES.text;
    out.push({
      id: messageIdAt(index),
      index,
      callId: message.tool_call_id ?? '',
      bytes: Buffer.byteLength(raw, 'utf8'),
      category,
      strategy: policy.strategy,
      compressible: policy.compressible,
      recoverable: policy.recoverable,
    });
  }
  return out.slice(-Math.max(1, limit));
}
