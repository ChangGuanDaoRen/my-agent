// Context Quality Evaluation：压缩质量的程序化断言（不依赖模型 Judge）。
// 检查：摘要非空、关键路径/ID 是否保留、用户约束/未完成事项是否可能丢失、
// 工具调用与结果配对是否完整、未完成调用是否被误压、摘要是否出现原文没有的引用（幻觉启发式）、
// 压缩块是否可恢复、最后一条消息是否被改动。
// 模型 Judge 只能作辅助；这里的断言可重复、可回归。
import { extractKeyRefs } from './tool-output.mjs';

function textOf(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) return message.content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join(' ');
  return '';
}

function linesOf(messages) {
  const out = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = textOf(message);
    if (text !== '') out.push(...text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
  }
  return out;
}

const DECISION_RE = /(?:决定|结论|采用|确定|要求|必须|不要|不能|禁止|约束|约定|记住)[：:，,\s]/;
const UNFINISHED_RE = /(?:未完成|待办|下一步|TODO|还没|剩余|待确认|继续)/i;

function signatureWords(line) {
  // 取 2~3 个有辨识度的词（中文 2~6 字片段 / 英文数字标识符），用来判断摘要有没有提到这条约束。
  const words = [];
  for (const match of String(line).matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,6}/g)) {
    const word = match[0];
    if (word.length >= 2) words.push(word);
  }
  return [...new Set(words)].slice(0, 4);
}

/** 从压缩前的原始消息里提取「应当保住」的事实。 */
export function extractMustKeepFacts(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const allText = list.map(textOf).join('\n');
  const refs = extractKeyRefs(allText);
  const userText = list.filter((message) => message?.role === 'user').map(textOf).join('\n');
  const userRefs = extractKeyRefs(userText);
  const lines = linesOf(list);
  const decisions = lines.filter((line) => DECISION_RE.test(line) && line.length <= 240).slice(0, 20);
  const unfinished = lines.filter((line) => UNFINISHED_RE.test(line) && line.length <= 240).slice(0, 20);
  const callIds = new Set();
  const resultIds = new Set();
  for (const message of list) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) if (call?.id) callIds.add(call.id);
    } else if (message?.role === 'tool' && message.tool_call_id) resultIds.add(message.tool_call_id);
  }
  const pendingCalls = [...callIds].filter((id) => !resultIds.has(id));
  return {
    paths: refs.paths,
    urls: refs.urls,
    ids: refs.ids,
    userPaths: userRefs.paths,
    userIds: userRefs.ids,
    decisions,
    unfinished,
    callIds: [...callIds],
    resultIds: [...resultIds],
    pendingCalls,
  };
}

function missingFrom(needles, haystack) {
  return needles.filter((item) => !haystack.includes(item));
}

function checkToolPairs(messages) {
  const calls = new Set();
  const results = new Set();
  for (const message of Array.isArray(messages) ? messages : []) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) if (call?.id) calls.add(call.id);
    } else if (message?.role === 'tool' && message.tool_call_id) {
      results.add(message.tool_call_id);
    }
  }
  return {
    orphanCalls: [...calls].filter((id) => !results.has(id)),
    orphanResults: [...results].filter((id) => !calls.has(id)),
  };
}

/**
 * 评估一次压缩的质量。
 * before：被压缩区间的原始消息；after：压缩后的活动投影（可选；缺省只检查摘要本身）；
 * summary：摘要正文；block：压缩块（可选，检查 sourceRef/fromId/toId/messageCount）；
 * canonical：完整原文消息（可选；用于「最后一条消息未被改动」检查，避免与区间 before 混淆）。
 */
export function evaluateCompressionQuality({ before = [], after = null, summary = '', block = null, canonical = null } = {}) {
  const checks = [];
  const add = (code, ok, severity, message, details = null) => checks.push({ code, ok, severity, message, ...(details ? { details } : {}) });
  const summaryText = String(summary ?? '');
  const facts = extractMustKeepFacts(before);
  const beforeText = (Array.isArray(before) ? before : []).map(textOf).join('\n');

  add('SUMMARY_EMPTY', summaryText.trim() !== '', 'error', summaryText.trim() !== '' ? '摘要非空' : '摘要为空');

  // 1) 关键路径 / ID / URL
  const missingPaths = missingFrom(facts.paths, summaryText);
  const missingUserPaths = missingFrom(facts.userPaths, summaryText);
  const missingIds = missingFrom(facts.ids, summaryText);
  const missingUserIds = missingFrom(facts.userIds, summaryText);
  const missingUrls = missingFrom(facts.urls, summaryText);
  add('KEY_PATH_MISSING', missingUserPaths.length === 0, 'error',
    missingUserPaths.length === 0 ? '用户消息里的文件路径都在摘要中' : `用户消息里的路径丢失：${missingUserPaths.join('、')}`,
    { missing: missingUserPaths });
  add('KEY_PATH_MISSING_OTHER', missingPaths.length === 0, 'warning',
    missingPaths.length === 0 ? '其他路径都在摘要中' : `有 ${missingPaths.length} 个路径未出现在摘要（可接受但需人工确认）：${missingPaths.slice(0, 5).join('、')}`,
    { missing: missingPaths });
  add('KEY_ID_MISSING', missingUserIds.length === 0 && missingIds.length === 0, 'error',
    (missingUserIds.length === 0 && missingIds.length === 0) ? '关键 ID 都在摘要中' : `ID 丢失：${[...missingUserIds, ...missingIds].slice(0, 8).join('、')}`,
    { missing: [...new Set([...missingUserIds, ...missingIds])] });
  add('KEY_URL_MISSING', missingUrls.length === 0, 'warning',
    missingUrls.length === 0 ? '来源 URL 都在摘要中' : `有 ${missingUrls.length} 个 URL 未出现在摘要（来源可能被省略）`,
    { missing: missingUrls.slice(0, 8) });

  // 2) 用户约束 / 决定
  const lostDecisions = facts.decisions.filter((line) => {
    const words = signatureWords(line);
    if (words.length === 0) return false;
    return !words.some((word) => summaryText.includes(word));
  });
  add('CONSTRAINT_MAYBE_LOST', lostDecisions.length === 0, 'warning',
    lostDecisions.length === 0 ? '用户约束/决定在摘要里都有对应关键词' : `有 ${lostDecisions.length} 条约束/决定在摘要里找不到关键词：${lostDecisions.slice(0, 3).join(' | ')}`,
    { lost: lostDecisions.slice(0, 10) });

  // 3) 未完成事项
  const lostUnfinished = facts.unfinished.filter((line) => {
    const words = signatureWords(line);
    if (words.length === 0) return false;
    return !words.some((word) => summaryText.includes(word)) && !/未完成|待办|下一步|TODO|继续/i.test(summaryText);
  });
  add('UNFINISHED_MAYBE_LOST', lostUnfinished.length === 0, 'warning',
    lostUnfinished.length === 0 ? '未完成事项在摘要里有交代' : `有 ${lostUnfinished.length} 条未完成事项可能没写进摘要`,
    { lost: lostUnfinished.slice(0, 10) });

  // 4) 摘要幻觉启发式：摘要里出现原文没有的路径 / ID
  const summaryRefs = extractKeyRefs(summaryText);
  const suspiciousPaths = summaryRefs.paths.filter((item) => !beforeText.includes(item));
  const suspiciousIds = summaryRefs.ids.filter((item) => !beforeText.includes(item));
  add('SUSPICIOUS_REFERENCE', suspiciousPaths.length === 0 && suspiciousIds.length === 0, 'warning',
    (suspiciousPaths.length === 0 && suspiciousIds.length === 0) ? '摘要没有引入原文不存在的路径/ID' : `摘要出现原文没有的引用（疑似幻觉）：${[...suspiciousPaths, ...suspiciousIds].slice(0, 5).join('、')}`,
    { suspicious: [...suspiciousPaths, ...suspiciousIds] });

  // 5) 压缩块可恢复引用
  if (block) {
    const okRef = Boolean(block.fromId && block.toId && block.sourceRef && Number.isInteger(block.sourceRef.fromIndex) && Number.isInteger(block.sourceRef.toIndex) && Number.isFinite(block.messageCount));
    add('RECOVERY_REF_MISSING', okRef, 'error', okRef ? '压缩块带可恢复的原文引用（sourceRef/fromId/toId/messageCount）' : '压缩块缺少可恢复引用');
  }

  // 6) 活动投影：工具配对 + 未完成调用 + 最后一条消息
  if (Array.isArray(after)) {
    const pairs = checkToolPairs(after);
    add('TOOL_PAIR_BROKEN', pairs.orphanCalls.length === 0 && pairs.orphanResults.length === 0, 'error',
      (pairs.orphanCalls.length === 0 && pairs.orphanResults.length === 0) ? '工具调用与结果成对' : `工具配对断了：无结果的调用 ${pairs.orphanCalls.length}，无调用的结果 ${pairs.orphanResults.length}`,
      pairs);
    const afterCallIds = new Set((after || []).flatMap((message) => (message?.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls.map((call) => call?.id).filter(Boolean) : [])));
    const droppedPending = facts.pendingCalls.filter((id) => !afterCallIds.has(id));
    add('PENDING_CALL_DROPPED', droppedPending.length === 0, 'error',
      droppedPending.length === 0 ? '未完成工具调用没有被压掉' : `未完成工具调用被压掉：${droppedPending.join('、')}`,
      { dropped: droppedPending });
    const beforeList = Array.isArray(canonical) ? canonical : (Array.isArray(before) ? before : []);
    const lastBefore = beforeList[beforeList.length - 1] ?? null;
    const lastAfter = after[after.length - 1] ?? null;
    const sameLast = JSON.stringify(lastBefore) === JSON.stringify(lastAfter);
    add('LAST_MESSAGE_CHANGED', sameLast, 'error', sameLast ? '最后一条消息未被改动' : '最后一条消息在投影里被改动了');
  }

  const beforeChars = beforeText.length;
  const summaryChars = summaryText.length;
  const failed = checks.filter((check) => check.severity === 'error' && !check.ok);
  const warnings = checks.filter((check) => check.severity === 'warning' && !check.ok);
  return {
    ok: failed.length === 0,
    checks,
    coverage: {
      paths: { total: facts.paths.length, missing: missingPaths },
      userIds: { total: facts.userIds.length, missing: missingUserIds },
      urls: { total: facts.urls.length, missing: missingUrls },
      decisions: { total: facts.decisions.length, maybeLost: lostDecisions.length },
      unfinished: { total: facts.unfinished.length, maybeLost: lostUnfinished.length },
      pendingCalls: { total: facts.pendingCalls.length },
    },
    stats: { beforeChars, summaryChars, ratio: beforeChars > 0 ? Math.round((summaryChars / beforeChars) * 1000) / 1000 : null },
    failed: failed.length,
    warnings: warnings.length,
    note: '程序化断言为主；模型 Judge 只能作辅助，不能替代这些检查。',
  };
}
