// Context Manager：my-agent 自己的上下文管理核心（内嵌在 Host 内核，不依赖 MCP）。
//
// 模型：
//   Canonical History  原文（kernel/<sid>.jsonl），只追加、压缩不改写
//   Context State      压缩块 / 保护（pin）/ 版本（kernel/context/<sid>.json）
//   Active Projection  每轮现场算出的「模型实际看到的上下文」：折叠块用摘要对替换原区间
//
// 压缩操作（自动 / 手动 / 指定区间）只新增块并记录版本；恢复只把块标回未折叠（投影展开原文）。
// 「展开查看原文」是 UI 读 Canonical；「恢复到活动上下文」是 restoreBlock，两者不是一回事。
import crypto from 'node:crypto';
import { loadHistory } from '../session.mjs';
import { compactBudget } from './budget.mjs';
import { estimateMessagesTokens, TOKEN_SOURCE_ESTIMATE, TOKEN_SOURCE_USAGE } from './tokens.mjs';
import { summarizeMessages, flattenForSummary } from './compressor.mjs';
import {
  ContextError, readContextState, writeContextState, withContextLock, mutateContextState,
  messageIdAt, messageIndexFromId, recordVersion, snapshotOf, canonicalHistoryFile, assertSessionId,
  pinsForBranch, setPinsForBranch, blocksForBranch, normalizeBranchId, addBranch,
  assertContextUsable, repairContextState,
} from './store.mjs';
import { evaluateCompressionQuality } from './quality.mjs';
import { analyzeToolOutputs } from './tool-output.mjs';
import { withMessageIds } from '../conversation.mjs';

export { ContextError } from './store.mjs';
export { compactBudget } from './budget.mjs';
export { flattenForSummary } from './compressor.mjs';
export { estimateMessagesTokens, TOKEN_SOURCE_ESTIMATE, TOKEN_SOURCE_USAGE } from './tokens.mjs';

export const SUMMARY_ESTIMATE_TOKENS = 700;
const SMALL_CONTEXT_WINDOW = 16384;
const ACK_TEXT = '好，我接着这个摘要往下做。';

/** 读取原始历史（有 role 的消息）。事件行（无 role）不参与上下文。旧消息在内存里补 _mid（不改盘）。 */
export function loadCanonicalMessages(memberDir, sessionId) {
  assertSessionId(sessionId);
  return withMessageIds(loadHistory(memberDir, sessionId));
}

/** 消息的稳定 id：优先消息自带的 _mid（追加时写入），旧消息按位置 m-<序号>。 */
export function idOfMessage(messages, index) {
  const message = Array.isArray(messages) ? messages[index] : null;
  return message && typeof message._mid === 'string' && message._mid ? message._mid : messageIdAt(index);
}

export function indexOfMessageId(messages, messageId) {
  const target = String(messageId ?? '');
  if (Array.isArray(messages)) {
    for (let index = 0; index < messages.length; index += 1) {
      if (idOfMessage(messages, index) === target) return index;
    }
  }
  return messageIndexFromId(target);
}

function strictIndexOfId(messages, messageId) {
  const target = String(messageId ?? '');
  if (!Array.isArray(messages)) return -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (idOfMessage(messages, index) === target) return index;
  }
  return -1;
}

/**
 * 行变化（编辑/截断/分支切换）后对齐压缩块：
 * 块引用的起止消息都还在活动消息里且连续 → 更新 fromIndex/toIndex；
 * 否则标记 invalidated 并取消折叠（保留块与原文，可审计，不再影响活动上下文）。
 */
export async function reconcileContextForLine({ memberDir, sessionId, lineId = 'main', messages = null } = {}) {
  return withContextLock(memberDir, sessionId, () => {
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '对齐压缩块');
    const list = Array.isArray(messages) ? withMessageIds(messages) : loadCanonicalMessages(memberDir, sessionId);
    let changed = false;
    for (const block of state.blocks ?? []) {
      if ((block.branchId ?? 'main') !== lineId) continue;
      const fromPos = strictIndexOfId(list, block.fromId);
      const toPos = strictIndexOfId(list, block.toId);
      const contiguous = fromPos >= 0 && toPos >= fromPos && (toPos - fromPos + 1) === block.messageCount;
      if (contiguous) {
        if (block.fromIndex !== fromPos || block.toIndex !== toPos || block.invalidated) {
          block.fromIndex = fromPos;
          block.toIndex = toPos;
          block.invalidated = false;
          changed = true;
        }
      } else if (block.folded !== false || !block.invalidated) {
        block.folded = false;
        block.invalidated = true;
        block.invalidatedAt = new Date().toISOString();
        block.invalidatedReason = 'line_changed';
        changed = true;
      }
    }
    if (changed) writeContextState(memberDir, sessionId, state);
    return { ok: true, changed, lineId };
  });
}

function foldedBlocks(state, messageCount, branchId = 'main') {
  return blocksForBranch(state, branchId)
    .filter((block) => block && block.folded !== false
      && Number.isInteger(block.fromIndex) && Number.isInteger(block.toIndex)
      && block.fromIndex >= 0 && block.toIndex >= block.fromIndex
      && (messageCount === undefined || block.toIndex < messageCount))
    .sort((a, b) => a.fromIndex - b.fromIndex);
}

/** 一个压缩块在活动上下文里的表示：一条摘要 user 消息 + 一条确认 assistant 消息。 */
export function summaryMessages(block) {
  return [
    { role: 'user', content: `## 之前对话的摘要（压缩块 ${block.blockId}；原文仍保留在会话历史，可按需展开）\n\n${block.summary}` },
    { role: 'assistant', content: ACK_TEXT },
  ];
}

/** 生成活动投影：把已折叠块的原区间替换为摘要对，其余消息原样保留。 */
export function projectMessages(messages, state, branchId = 'main') {
  const list = Array.isArray(messages) ? messages : [];
  const blocks = foldedBlocks(state, list.length, branchId);
  const byStart = new Map();
  for (const block of blocks) {
    if (!byStart.has(block.fromIndex)) byStart.set(block.fromIndex, block);
  }
  const out = [];
  let index = 0;
  while (index < list.length) {
    const block = byStart.get(index);
    if (block) {
      out.push(...summaryMessages(block));
      index = block.toIndex + 1;
      continue;
    }
    // 防御：如果投影起点落在某个块的区间内部（畸形块），跳过该区间
    const covering = blocks.find((item) => index > item.fromIndex && index <= item.toIndex);
    if (covering) { index = covering.toIndex + 1; continue; }
    out.push(list[index]);
    index += 1;
  }
  return out;
}

/** 保护分析：pin 的消息、最后一条消息、尚未完成工具调用（assistant(tool_calls) 缺结果）。 */
export function analyzeProtection(messages, state, branchId = 'main') {
  const list = Array.isArray(messages) ? messages : [];
  const pins = new Set(pinsForBranch(state, branchId).map(String));
  const items = [];
  const seen = new Set();
  const add = (index, reason) => {
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return;
    const key = `${index}:${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      index,
      id: idOfMessage(list, index),
      reason,
      role: list[index]?.role ?? '',
      preview: contentPreview(list[index]),
    });
  };
  list.forEach((_, index) => { if (pins.has(idOfMessage(list, index))) add(index, 'pinned'); });
  if (list.length > 0) add(list.length - 1, 'last_message');
  const pending = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) if (call?.id) pending.set(call.id, index);
    } else if (message?.role === 'tool' && message.tool_call_id && pending.has(message.tool_call_id)) {
      pending.delete(message.tool_call_id);
    }
  }
  for (const [, index] of pending) add(index, 'unfinished_tool_call');
  return items.sort((a, b) => a.index - b.index || a.reason.localeCompare(b.reason));
}

function contentPreview(message) {
  if (!message) return '';
  let text = '';
  if (typeof message.content === 'string') text = message.content;
  else if (Array.isArray(message.content)) {
    text = message.content.map((part) => (typeof part === 'string' ? part : (part?.text ?? '[图片/附件]'))).join(' ');
  } else if (Array.isArray(message.tool_calls)) {
    text = message.tool_calls.map((call) => call?.function?.name ?? call?.name ?? '').filter(Boolean).join('、');
  }
  return String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
}

function messageSizeOf(value) {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { return 0; }
}

function bytesOfMessages(messages) {
  try { return Buffer.byteLength(JSON.stringify(messages), 'utf8'); } catch { return 0; }
}

/* ---------------- 区间归一化与保护 ---------------- */

function expandRangeStart(messages, start) {
  let s = start;
  let guard = 0;
  while (s < messages.length && messages[s]?.role === 'tool') {
    guard += 1;
    if (guard > messages.length) throw new ContextError('BROKEN_TOOL_PAIR', '工具结果找不到对应的 assistant 工具调用');
    let j = s - 1;
    while (j >= 0 && messages[j]?.role === 'tool') j -= 1;
    const owner = messages[j];
    const toolId = messages[s].tool_call_id;
    if (j >= 0 && owner?.role === 'assistant' && Array.isArray(owner.tool_calls)
      && owner.tool_calls.some((call) => call?.id === toolId)) {
      s = j;
      continue;
    }
    throw new ContextError('BROKEN_TOOL_PAIR', `工具结果 ${toolId ?? '(无 id)'} 前面没有对应的 assistant 工具调用，不能作为切分边界`);
  }
  return s;
}

function expandRangeEnd(messages, start, end) {
  let e = end;
  let guard = 0;
  for (;;) {
    guard += 1;
    if (guard > messages.length + 2) break;
    let moved = false;
    while (e + 1 < messages.length && messages[e + 1]?.role === 'tool') {
      const toolId = messages[e + 1].tool_call_id;
      const owner = messages.slice(start, e + 1).some((m) => m?.role === 'assistant'
        && Array.isArray(m.tool_calls) && m.tool_calls.some((call) => call?.id === toolId));
      if (!owner) break;
      e += 1;
      moved = true;
    }
    if (!moved) break;
  }
  return e;
}

/**
 * 把用户给的 [start,end] 归一化为不会切断工具调用配对的区间。
 * 保护消息（pin / 最后一条 / 未完成调用）落入区间时抛 PROTECTED_MESSAGE。
 */
export function normalizeRange(messages, state, startIndex, endIndex, branchId = 'main') {
  if (!Number.isInteger(startIndex) || !Number.isInteger(endIndex)
    || startIndex < 0 || endIndex >= messages.length || startIndex > endIndex) {
    throw new ContextError('BAD_RANGE', `消息区间不合法（${startIndex}–${endIndex}，共 ${messages.length} 条）`);
  }
  let start = expandRangeStart(messages, startIndex);
  let end = expandRangeEnd(messages, start, endIndex);
  const blocks = foldedBlocks(state, messages.length, branchId);
  for (const block of blocks) {
    if (!(end < block.fromIndex || start > block.toIndex)) {
      throw new ContextError('RANGE_OVERLAPS_BLOCK', `区间与已折叠块 ${block.blockId}（${block.fromId}–${block.toId}）重叠；先恢复那个块再压缩`);
    }
  }
  const protectedItems = analyzeProtection(messages, state, branchId).filter((item) => item.index >= start && item.index <= end);
  if (protectedItems.length > 0) {
    const error = new ContextError(
      'PROTECTED_MESSAGE',
      `区间包含受保护消息：${protectedItems.map((item) => `${item.id}（${protectionLabel(item.reason)}）`).join('、')}`,
    );
    error.details = { protected: protectedItems, startIndex: start, endIndex: end };
    throw error;
  }
  return { startIndex: start, endIndex: end };
}

function protectionLabel(reason) {
  if (reason === 'pinned') return '已保护';
  if (reason === 'last_message') return '最后一条消息';
  if (reason === 'unfinished_tool_call') return '未完成的工具调用';
  return reason;
}

/* ---------------- 自动区间 ---------------- */

function tokensOfCanonicalIndex(messages, blocks, index) {
  const block = blocks.find((item) => index >= item.fromIndex && index <= item.toIndex);
  if (block) return index === block.fromIndex ? estimateMessagesTokens(summaryMessages(block)) : 0;
  return estimateMessagesTokens([messages[index]]);
}

/**
 * 计算自动压缩区间：保留最近一段（keepTokens），对更早的未折叠消息按受保护消息切段，
 * 选最早一个长度足够的段。返回 { ok, start, end } 或 { ok:false, reason }。
 */
export function selectAutoRange(messages, state, budget, { force = false, branchId = 'main' } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, reason: 'empty' };
  const blocks = foldedBlocks(state, messages.length, branchId);
  const projected = projectMessages(messages, state, branchId);
  const activeTokens = estimateMessagesTokens(projected);
  if (!force) {
    if (activeTokens < budget.triggerTokens) return { ok: false, reason: 'below_threshold', activeTokens };
    const activeBytes = bytesOfMessages(projected);
    if (budget.triggerBytes !== null && activeBytes < budget.triggerBytes) {
      return { ok: false, reason: 'below_threshold', activeTokens, activeBytes };
    }
  }
  if (messages.length < 6) return { ok: false, reason: 'too_few_messages', activeTokens };

  // 1) 从尾部保留最近一段（至少 4 条），块作为整体计入
  let keepStart = messages.length;
  let keepTokens = 0;
  let keepCount = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const tokens = tokensOfCanonicalIndex(messages, blocks, i);
    if (keepCount >= 4 && keepTokens + tokens > budget.keepTokens) {
      const blockAt = blocks.find((item) => i >= item.fromIndex && i <= item.toIndex);
      if (blockAt) keepStart = blockAt.fromIndex; // 整块留在保留区，不切在块中间
      break;
    }
    keepTokens += tokens;
    keepCount += 1;
    keepStart = i;
  }
  if (keepStart >= messages.length) keepStart = Math.max(0, messages.length - 4);
  // 切分点落在已折叠块内部时，把整块留在保留区
  const covering = blocks.find((item) => keepStart > item.fromIndex && keepStart <= item.toIndex);
  if (covering) keepStart = covering.fromIndex;
  // 保留区不能以孤立的 tool 消息开头（对应当 tool 结果连同前面的 assistant 进 older 一起压缩）
  while (keepStart < messages.length && messages[keepStart]?.role === 'tool') keepStart += 1;

  // 2) 候选范围：keepStart 之前、最后一个折叠块之后
  let cursor = 0;
  for (const block of blocks) {
    if (block.toIndex < keepStart) cursor = Math.max(cursor, block.toIndex + 1);
  }
  if (cursor >= keepStart) return { ok: false, reason: 'nothing_to_compact', activeTokens };
  const protectedIndexes = new Set(
    analyzeProtection(messages, state, branchId)
      .filter((item) => item.index >= cursor && item.index < keepStart)
      .map((item) => item.index),
  );
  // 3) 按受保护消息切段，选最早一个长度足够的段
  const segments = [];
  let segStart = cursor;
  for (let i = cursor; i < keepStart; i += 1) {
    if (protectedIndexes.has(i)) {
      if (i - 1 >= segStart) segments.push({ start: segStart, end: i - 1 });
      segStart = i + 1;
    }
  }
  if (keepStart - 1 >= segStart) segments.push({ start: segStart, end: keepStart - 1 });
  const minLength = force ? 2 : 4;
  for (const segment of segments) {
    let start = segment.start;
    let end = segment.end;
    if (end - start + 1 < minLength) continue;
    try {
      start = expandRangeStart(messages, start);
    } catch { continue; }
    end = expandRangeEnd(messages, start, end);
    // 扩张后可能碰到受保护消息：重新截断
    const blocked = [...protectedIndexes].some((index) => index >= start && index <= end);
    if (blocked) continue;
    if (!(end < keepStart)) continue;
    return { ok: true, start, end, activeTokens, keepStart };
  }
  return { ok: false, reason: 'nothing_to_compact', activeTokens };
}

/* ---------------- 预览 ---------------- */

function rangeRoleSummary(messages, start, end) {
  const counts = {};
  for (let i = start; i <= end; i += 1) {
    const role = messages[i]?.role ?? 'unknown';
    counts[role] = (counts[role] ?? 0) + 1;
  }
  return counts;
}

function buildRangeStats(messages, state, start, end, branchId = 'main') {
  const activeBefore = projectMessages(messages, state, branchId);
  const activeTokensBefore = estimateMessagesTokens(activeBefore);
  const rangeTokens = estimateMessagesTokens(messages.slice(start, end + 1));
  const projectedAfter = activeBefore.length === 0 ? [] : null; // 真实 after 在写块时精确算
  return {
    rangeTokens,
    activeTokensBefore,
    estimatedSavedTokens: Math.max(0, rangeTokens - SUMMARY_ESTIMATE_TOKENS),
    projectedAfterPlaceholder: projectedAfter,
    tokenSource: TOKEN_SOURCE_ESTIMATE,
  };
}

/**
 * 压缩前预览（不调模型）：给出区间、边界、受保护消息与（本地估算的）节省量。
 * options: { fromId?, toId?, force? }
 */
export function previewCompact({ memberDir, sessionId, llm = {}, options = {} } = {}) {
  const messages = Array.isArray(options.messages) ? withMessageIds(options.messages) : loadCanonicalMessages(memberDir, sessionId);
  const state = readContextState(memberDir, sessionId);
  if (state.corrupt) {
    return { ok: false, reason: 'context_corrupt', message: `Context State 文件损坏（${state.corrupt.message ?? state.corrupt.code}）：先修复再预览压缩` };
  }
  const branchId = options.branchId ? normalizeBranchId(options.branchId) : (state.branchId ?? 'main');
  const budget = compactBudget(llm);
  let start = 0;
  let end = -1;
  let mode = 'auto';
  let reason = '';
  if (options.fromId || options.toId) {
    mode = 'range';
    const fromIndex = messageIndexFromId(options.fromId);
    const toIndex = messageIndexFromId(options.toId);
    if (fromIndex < 0 || toIndex < 0) {
      return { ok: false, reason: 'bad_range', message: `消息 id 不合法：${options.fromId ?? '（缺）'}–${options.toId ?? '（缺）'}` };
    }
    try {
      const range = normalizeRange(messages, state, fromIndex, toIndex, branchId);
      start = range.startIndex;
      end = range.endIndex;
    } catch (error) {
      if (error instanceof ContextError) {
        return { ok: false, reason: error.code.toLowerCase(), message: error.message.split(': ').slice(1).join(': ') || error.message, details: error.details ?? null };
      }
      throw error;
    }
  } else {
    const picked = selectAutoRange(messages, state, budget, { force: Boolean(options.force), branchId });
    if (!picked.ok) {
      return { ok: false, reason: picked.reason, activeTokens: picked.activeTokens ?? null, budget: budgetSummary(budget) };
    }
    start = picked.start;
    end = picked.end;
  }
  const stats = buildRangeStats(messages, state, start, end, branchId);
  return {
    ok: true,
    mode,
    sessionId,
    branchId,
    range: {
      fromIndex: start,
      toIndex: end,
      fromId: idOfMessage(messages, start),
      toId: idOfMessage(messages, end),
      messageCount: end - start + 1,
      roles: rangeRoleSummary(messages, start, end),
    },
    protectedMessages: analyzeProtection(messages, state, branchId).map(publicProtection),
    existingBlocks: foldedBlocks(state, messages.length, branchId).map(publicBlock),
    stats: {
      rangeTokens: stats.rangeTokens,
      activeTokensBefore: stats.activeTokensBefore,
      estimatedSavedTokens: stats.estimatedSavedTokens,
      summaryReserveEstimate: SUMMARY_ESTIMATE_TOKENS,
      tokenSource: TOKEN_SOURCE_ESTIMATE,
    },
    budget: budgetSummary(budget),
    // 只有「压缩前预览」：真正压缩后摘要多少 token 要等模型返回（结果预览见 compactNow previewOnly）
    note: '节省量为本地估算（source=estimate）：按区间估算 token 减去摘要预留；真实结果以压缩后块里的 tokensAfter 为准。',
  };
}

function budgetSummary(budget) {
  return {
    contextWindow: budget.contextWindow,
    outputReserve: budget.outputReserve,
    usable: budget.usable,
    triggerTokens: budget.triggerTokens,
    keepTokens: budget.keepTokens,
    compactRatio: budget.compactRatio,
    keepRecentRatio: budget.keepRecentRatio,
    smallModelSkip: budget.smallModelSkip,
    triggerBytes: budget.triggerBytes,
    keepBytes: budget.keepBytes,
  };
}

function publicProtection(item) {
  return { id: item.id, index: item.index, reason: item.reason, label: protectionLabel(item.reason), role: item.role, preview: item.preview };
}

function publicBlock(block) {
  return {
    blockId: block.blockId,
    branchId: block.branchId ?? 'main',
    fromId: block.fromId,
    toId: block.toId,
    fromIndex: block.fromIndex,
    toIndex: block.toIndex,
    messageCount: block.messageCount,
    summaryPreview: String(block.summary ?? '').replace(/\s+/g, ' ').slice(0, 200),
    createdAt: block.createdAt,
    model: block.model ?? '',
    provider: block.provider ?? '',
    tokensBefore: block.tokensBefore,
    tokensAfter: block.tokensAfter,
    savedTokens: Number.isFinite(block.tokensBefore) && Number.isFinite(block.tokensAfter)
      ? Math.max(0, block.tokensBefore - block.tokensAfter) : null,
    tokenSource: block.tokenSource ?? TOKEN_SOURCE_ESTIMATE,
    folded: block.folded !== false,
    recoverable: block.recoverable !== false,
    restoredAt: block.restoredAt ?? null,
  };
}

/* ---------------- 压缩 ---------------- */

function resolveRangeForCompact(messages, state, budget, options = {}) {
  const branchId = options.branchId ? normalizeBranchId(options.branchId) : (state.branchId ?? 'main');
  if (options.range && Number.isInteger(options.range.start) && Number.isInteger(options.range.end)) {
    const range = normalizeRange(messages, state, options.range.start, options.range.end, branchId);
    return { ok: true, start: range.startIndex, end: range.endIndex, branchId };
  }
  if (options.fromId || options.toId) {
    const fromIndex = messageIndexFromId(options.fromId);
    const toIndex = messageIndexFromId(options.toId);
    if (fromIndex < 0 || toIndex < 0) return { ok: false, reason: 'bad_range' };
    try {
      const range = normalizeRange(messages, state, fromIndex, toIndex, branchId);
      return { ok: true, start: range.startIndex, end: range.endIndex, branchId };
    } catch (error) {
      if (error instanceof ContextError) {
        return { ok: false, reason: error.code.toLowerCase(), message: error.message.split(': ').slice(1).join(': ') || error.message, details: error.details ?? null };
      }
      throw error;
    }
  }
  return selectAutoRange(messages, state, budget, { force: Boolean(options.force), branchId });
}

/**
 * 执行压缩（自动 / 手动 / 指定区间共用）。options:
 *   fromId, toId        指定区间（消息 id，见 inspect 的 messages[].id）
 *   force               true 时不受自动触发阈值限制（手动「立即压缩」）
 *   previewOnly         true 只调模型生成摘要并返回，不写块、不改状态（压缩结果预览）
 *   trigger             'auto' | 'manual' | 'range'
 *   running             会话是否正在跑；true 直接拒绝（不在模型请求进行中改写活动上下文）
 */
export async function compactNow({
  memberDir, sessionId, llm, summaryLlm = undefined, emit, onUsage, signal, options = {},
} = {}) {
  if (options.running === true) {
    throw new ContextError('SESSION_RUNNING', '会话正在运行：等这一轮结束再压缩，不会在模型请求进行中改写活动上下文');
  }
  const messages = Array.isArray(options.messages) ? withMessageIds(options.messages) : loadCanonicalMessages(memberDir, sessionId);
  const state = readContextState(memberDir, sessionId);
  if (state.corrupt) {
    return { ok: false, reason: 'context_corrupt', message: `Context State 文件损坏（${state.corrupt.message ?? state.corrupt.code}）：已拒绝压缩，原文件保留` };
  }
  const branchId = options.branchId ? normalizeBranchId(options.branchId) : (state.branchId ?? 'main');
  const budget = compactBudget(llm);
  if (budget.smallModelSkip && !options.force) {
    emit?.({ type: 'status', phase: 'compact_skipped', reason: 'model_context_too_small', contextWindow: budget.contextWindow });
    return { ok: false, reason: 'model_context_too_small', contextWindow: budget.contextWindow };
  }
  const picked = resolveRangeForCompact(messages, state, budget, { ...options, branchId });
  if (!picked.ok) {
    return { ok: false, reason: picked.reason, message: picked.message ?? '', details: picked.details ?? null, activeTokens: picked.activeTokens ?? null, budget: budgetSummary(budget) };
  }
  const start = picked.start;
  const end = picked.end;
  const rangeMessages = messages.slice(start, end + 1);
  const fromId = idOfMessage(messages, start);
  const toId = idOfMessage(messages, end);
  const tokensBefore = estimateMessagesTokens(rangeMessages);
  const activeBefore = projectMessages(messages, state, branchId);
  const activeTokensBefore = estimateMessagesTokens(activeBefore);
  const bytesBefore = bytesOfMessages(rangeMessages);

  emit?.({
    type: 'status', phase: 'compacting',
    olderMessages: rangeMessages.length,
    fromId, toId,
    bytesBefore,
    tokensBefore,
    tokenSource: TOKEN_SOURCE_ESTIMATE,
    triggerTokens: budget.triggerTokens,
    keepTokens: budget.keepTokens,
  });

  // summaryLlm 显式传入时（生产固定 Gateway workbuddy/hy4flash-free）绝不退回会话模型；只有缺省（测试/内部旧调用）才用 llm。
  const summaryModel = summaryLlm === undefined ? llm : summaryLlm;
  if (!summaryModel || typeof summaryModel.model !== 'string' || summaryModel.model === '') {
    emit?.({ type: 'status', phase: 'compact_failed', reason: 'summary_model_unavailable', fromId, toId });
    return { ok: false, reason: 'summary_model_unavailable', message: '固定摘要模型配置不可用（Gateway workbuddy/hy4flash-free）', fromId, toId, activeTokens: activeTokensBefore };
  }
  const { summary, usage } = await summarizeMessages(rangeMessages, summaryModel, { signal, emit, onUsage });
  if (String(summary ?? '').trim() === '') {
    emit?.({ type: 'status', phase: 'compact_failed', reason: 'empty_summary', fromId, toId });
    return { ok: false, reason: 'empty_summary', fromId, toId, activeTokens: activeTokensBefore };
  }

  const blockId = `blk-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const draft = {
    blockId,
    branchId,
    sessionId,
    fromId,
    toId,
    fromIndex: start,
    toIndex: end,
    messageCount: rangeMessages.length,
    summary,
    sourceRef: {
      file: `kernel/${sessionId}.jsonl`,
      branchId,
      fromIndex: start,
      toIndex: end,
      fromId,
      toId,
      messages: rangeMessages.length,
    },
    createdAt: new Date().toISOString(),
    model: summaryModel?.model ?? '',
    provider: summaryModel?.provider ?? '',
    tokensBefore,
    tokensAfter: 0,
    tokenSource: TOKEN_SOURCE_ESTIMATE,
    summaryUsage: usage && (usage.total_tokens > 0) ? usage : null,
    folded: true,
    protected: false,
    recoverable: true,
  };
  draft.tokensAfter = estimateMessagesTokens(summaryMessages(draft));
  const savedTokens = Math.max(0, draft.tokensBefore - draft.tokensAfter);

  if (options.previewOnly) {
    return {
      ok: true,
      preview: true,
      block: publicBlock(draft),
      summary,
      stats: {
        rangeTokens: draft.tokensBefore,
        tokensAfter: draft.tokensAfter,
        savedTokens,
        activeTokensBefore,
        tokenSource: TOKEN_SOURCE_ESTIMATE,
      },
      usage: draft.summaryUsage,
    };
  }

  let saved = null;
  let activeTokensAfter = null;
  try {
    const result = await mutateContextState(memberDir, sessionId, (fresh) => {
      // 锁内复核：别的进程可能刚改过状态（并发生成块 / 恢复 / pin）
      for (const existing of foldedBlocks(fresh, messages.length, branchId)) {
        if (!(end < existing.fromIndex || start > existing.toIndex)) {
          throw new ContextError('RANGE_OVERLAPS_BLOCK', `写入时发现区间与块 ${existing.blockId} 重叠（可能有并发压缩）`);
        }
      }
      const freshProtected = analyzeProtection(messages, fresh, branchId).filter((item) => item.index >= start && item.index <= end);
      if (freshProtected.length > 0) {
        throw new ContextError('PROTECTED_MESSAGE', `写入时发现区间里有受保护消息：${freshProtected.map((item) => item.id).join('、')}`);
      }
      fresh.blocks.push(draft);
      const after = projectMessages(messages, fresh, branchId);
      activeTokensAfter = estimateMessagesTokens(after);
      recordVersion(fresh, {
        action: 'compact',
        branchId,
        reason: options.trigger ?? (options.fromId || options.toId ? 'range' : 'manual'),
        blockId,
        tokensBefore: activeTokensBefore,
        tokensAfter: activeTokensAfter,
        summary,
        extra: { rangeTokens: draft.tokensBefore, rangeTokensAfter: draft.tokensAfter, savedTokens, fromId, toId, messageCount: draft.messageCount },
      });
      fresh.lastCompaction = {
        at: draft.createdAt,
        branchId,
        blockId,
        fromId,
        toId,
        messageCount: draft.messageCount,
        tokensBefore: draft.tokensBefore,
        tokensAfter: draft.tokensAfter,
        savedTokens,
        activeTokensBefore,
        activeTokensAfter,
        trigger: options.trigger ?? 'manual',
        model: draft.model,
      };
      saved = draft;
      return true;
    });
    if (result.changed) {
      emit?.({
        type: 'status', phase: 'compacted',
        blockId,
        fromId, toId,
        olderMessages: draft.messageCount,
        tokensBefore: draft.tokensBefore,
        tokensAfter: draft.tokensAfter,
        savedTokens,
        activeTokensBefore,
        activeTokensAfter,
        bytesBefore,
        bytesAfter: bytesOfMessages(summaryMessages(draft)),
        tokenSource: TOKEN_SOURCE_ESTIMATE,
      });
    }
    return {
      ok: true,
      preview: false,
      block: publicBlock(draft),
      stats: {
        rangeTokens: draft.tokensBefore,
        tokensAfter: draft.tokensAfter,
        savedTokens,
        activeTokensBefore,
        activeTokensAfter,
        tokenSource: TOKEN_SOURCE_ESTIMATE,
      },
      activeVersion: result.state.activeVersion,
      usage: draft.summaryUsage,
    };
  } catch (error) {
    if (error instanceof ContextError) {
      emit?.({ type: 'status', phase: 'compact_failed', reason: error.code.toLowerCase(), error: error.message });
      return { ok: false, reason: error.code.toLowerCase(), message: error.message.split(': ').slice(1).join(': ') || error.message };
    }
    throw error;
  }
}

/** 指定消息区间压缩（对 compactNow 的语义包装）。 */
export async function compactRange({ memberDir, sessionId, range = {}, llm, summaryLlm = undefined, emit, onUsage, signal, options = {} } = {}) {
  return compactNow({
    memberDir, sessionId, llm, summaryLlm, emit, onUsage, signal,
    options: { ...options, fromId: range.fromId, toId: range.toId, trigger: options.trigger ?? 'range' },
  });
}

/* ---------------- 恢复 / 回滚 / 保护 ---------------- */

/** 恢复指定压缩块到活动上下文：把块标为未折叠，原文重新进入后续模型请求。 */
export async function restoreBlock({ memberDir, sessionId, blockId, branchId = null } = {}) {
  return withContextLock(memberDir, sessionId, () => {
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '恢复压缩块');
    const block = state.blocks.find((item) => item.blockId === blockId);
    if (!block) throw new ContextError('BLOCK_NOT_FOUND', `没有这个压缩块：${blockId}`);
    const effectiveBranch = branchId ? normalizeBranchId(branchId) : (block.branchId ?? 'main');
    if (block.folded === false) {
      return { ok: true, restored: false, block: publicBlock(block), activeVersion: state.activeVersion };
    }
    block.folded = false;
    block.restoredAt = new Date().toISOString();
    const after = projectMessages(loadCanonicalMessages(memberDir, sessionId), state, effectiveBranch);
    recordVersion(state, {
      action: 'restore',
      branchId: effectiveBranch,
      reason: 'restore_block',
      blockId,
      tokensBefore: state.lastCompaction?.activeTokensAfter ?? null,
      tokensAfter: estimateMessagesTokens(after),
      summary: block.summary,
    });
    const saved = writeContextState(memberDir, sessionId, state);
    return {
      ok: true,
      restored: true,
      block: publicBlock(block),
      activeVersion: saved.activeVersion,
      activeTokensAfter: estimateMessagesTokens(after),
      tokenSource: TOKEN_SOURCE_ESTIMATE,
    };
  });
}

/** 撤销当前分支上一次压缩/恢复：按该分支的版本快照把折叠状态回退到上一步（原文从不丢失；不影响其他分支）。 */
export async function undoLast({ memberDir, sessionId, branchId = null } = {}) {
  return withContextLock(memberDir, sessionId, () => {
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '撤销');
    const effectiveBranch = branchId ? normalizeBranchId(branchId) : (state.branchId ?? 'main');
    const versions = Array.isArray(state.versions) ? state.versions : [];
    // 已经被 undo 过的动作不算「上一次」：连点两次撤销要逐步往回退，不能反复撤销同一个恢复。
    const undoneVersions = new Set(versions.map((item) => item.revertsVersion).filter((value) => Number.isInteger(value)));
    let targetIndex = -1;
    for (let i = versions.length - 1; i >= 0; i -= 1) {
      if (['compact', 'restore'].includes(versions[i].action)
        && (versions[i].branchId ?? 'main') === effectiveBranch
        && !undoneVersions.has(versions[i].version)) { targetIndex = i; break; }
    }
    if (targetIndex < 0) return { ok: false, reason: 'nothing_to_undo' };
    const action = versions[targetIndex];
    // 同一分支的上一个版本快照（跳过其他分支的版本）。
    let previous = null;
    for (let i = targetIndex - 1; i >= 0; i -= 1) {
      if ((versions[i].branchId ?? 'main') === effectiveBranch) { previous = versions[i]; break; }
    }
    const snapshot = previous?.snapshot ?? { branchId: effectiveBranch, blocks: [], pins: pinsForBranch(state, effectiveBranch) };
    const foldedMap = new Map((snapshot?.blocks ?? []).map((item) => [item.blockId, item.folded !== false]));
    for (const block of state.blocks) {
      if ((block.branchId ?? 'main') !== effectiveBranch) continue; // 不碰其他分支的块
      block.folded = foldedMap.has(block.blockId) ? foldedMap.get(block.blockId) : false;
    }
    if (Array.isArray(snapshot?.pins)) setPinsForBranch(state, effectiveBranch, snapshot.pins);
    const after = projectMessages(loadCanonicalMessages(memberDir, sessionId), state, effectiveBranch);
    recordVersion(state, {
      action: 'undo',
      branchId: effectiveBranch,
      reason: `undo_${action.action}`,
      blockId: action.blockId ?? null,
      tokensAfter: estimateMessagesTokens(after),
      extra: { revertsVersion: action.version },
    });
    const saved = writeContextState(memberDir, sessionId, state);
    return {
      ok: true,
      undoneAction: action.action,
      undoneBlockId: action.blockId ?? null,
      branchId: effectiveBranch,
      activeVersion: saved.activeVersion,
      activeTokensAfter: estimateMessagesTokens(after),
      tokenSource: TOKEN_SOURCE_ESTIMATE,
    };
  });
}

export async function pinMessage({ memberDir, sessionId, messageId, branchId = null } = {}) {
  return withContextLock(memberDir, sessionId, () => {
    const messages = loadCanonicalMessages(memberDir, sessionId);
    const index = indexOfMessageId(messages, messageId);
    if (index < 0 || index >= messages.length) throw new ContextError('MESSAGE_NOT_FOUND', `没有这条消息：${messageId}`);
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '保护消息');
    const effectiveBranch = branchId ? normalizeBranchId(branchId) : (state.branchId ?? 'main');
    const pins = pinsForBranch(state, effectiveBranch);
    if (!pins.includes(messageId)) {
      setPinsForBranch(state, effectiveBranch, [...pins, messageId]);
      recordVersion(state, { action: 'pin', branchId: effectiveBranch, reason: 'pin_message', extra: { messageId } });
      writeContextState(memberDir, sessionId, state);
    }
    return { ok: true, branchId: effectiveBranch, pinned: [...pinsForBranch(state, effectiveBranch)], message: { id: messageId, index, role: messages[index].role, preview: contentPreview(messages[index]) } };
  });
}

export async function unpinMessage({ memberDir, sessionId, messageId, branchId = null } = {}) {
  return withContextLock(memberDir, sessionId, () => {
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '取消保护');
    const effectiveBranch = branchId ? normalizeBranchId(branchId) : (state.branchId ?? 'main');
    const pins = pinsForBranch(state, effectiveBranch);
    if (pins.includes(messageId)) {
      setPinsForBranch(state, effectiveBranch, pins.filter((item) => item !== messageId));
      recordVersion(state, { action: 'unpin', branchId: effectiveBranch, reason: 'unpin_message', extra: { messageId } });
      writeContextState(memberDir, sessionId, state);
    }
    return { ok: true, branchId: effectiveBranch, pinned: [...pinsForBranch(state, effectiveBranch)] };
  });
}

/** 会话行切换/新建后同步 Context State 的当前分支（branchId 与 lineId 对齐；新分支按 forkIndex 继承父块）。 */
export async function ensureContextBranch({ memberDir, sessionId, lineId = 'main', parentLineId = 'main', forkIndex = null } = {}) {
  return withContextLock(memberDir, sessionId, () => {
    const state = readContextState(memberDir, sessionId);
    assertContextUsable(state, '同步分支');
    const target = normalizeBranchId(lineId);
    if (target !== 'main' && !state.branches[target]) {
      addBranch(state, { branchId: target, parentBranchId: parentLineId || 'main', forkIndex: Number.isInteger(forkIndex) ? forkIndex : 0 });
    }
    state.branchId = target;
    const saved = writeContextState(memberDir, sessionId, state);
    return { ok: true, branchId: target, state: saved };
  });
}

/** 在原始历史里按关键词搜索（区分于 search_sessions：限定当前会话）。 */
export function searchContext({ memberDir, sessionId, query, limit = 20 } = {}) {
  const needle = String(query ?? '').trim().toLowerCase();
  const messages = loadCanonicalMessages(memberDir, sessionId);
  if (needle === '') return { hits: [] };
  const hits = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const text = typeof message.content === 'string'
      ? message.content
      : JSON.stringify(message.content ?? '');
    const lowered = text.toLowerCase();
    const at = lowered.indexOf(needle);
    if (at < 0) continue;
    hits.push({
      messageId: messageIdAt(index),
      index,
      role: message.role,
      snippet: text.slice(Math.max(0, at - 60), at + 140).replace(/\s+/g, ' '),
    });
    if (hits.length >= limit) break;
  }
  return { hits };
}

/* ---------------- 状态总览 ---------------- */

/** 上下文时间线：把版本记录与块信息合成可读事件（为什么压缩、前后规模、节省、摘要、来源、能否撤销）。 */
function buildTimeline(state) {
  const blocks = Array.isArray(state.blocks) ? state.blocks : [];
  const blockById = new Map(blocks.map((block) => [block.blockId, block]));
  const versions = Array.isArray(state.versions) ? state.versions : [];
  const undone = new Set(versions.map((item) => item.revertsVersion).filter((value) => Number.isInteger(value)));
  return versions.map((version) => {
    const block = version.blockId ? blockById.get(version.blockId) : null;
    const saved = Number.isFinite(version.tokensBefore) && Number.isFinite(version.tokensAfter)
      ? Math.max(0, version.tokensBefore - version.tokensAfter)
      : (Number.isFinite(version.extra?.savedTokens) ? version.extra.savedTokens : null);
    return {
      at: version.at,
      kind: version.action,
      version: version.version,
      branchId: version.branchId ?? 'main',
      reason: version.reason ?? '',
      blockId: version.blockId ?? null,
      fromId: block?.fromId ?? version.fromId ?? null,
      toId: block?.toId ?? version.toId ?? null,
      messageCount: block?.messageCount ?? version.messageCount ?? null,
      tokensBefore: version.tokensBefore ?? null,
      tokensAfter: version.tokensAfter ?? null,
      savedTokens: saved,
      summaryPreview: version.summaryPreview ?? (block ? String(block.summary ?? '').replace(/\s+/g, ' ').slice(0, 160) : ''),
      sourceRef: block?.sourceRef ?? null,
      folded: block ? block.folded !== false : null,
      canUndo: ['compact', 'restore'].includes(version.action) && !undone.has(version.version),
    };
  });
}

/** 上下文管理总览：占用、窗口、历史规模、块、保护、自动压缩状态与最近一次压缩。 */
export function inspectContext({ memberDir, sessionId, llm = {}, branchId = null, messages: messagesOverride = null } = {}) {
  const messages = Array.isArray(messagesOverride) ? withMessageIds(messagesOverride) : loadCanonicalMessages(memberDir, sessionId);
  const state = readContextState(memberDir, sessionId);
  const effectiveBranch = branchId ? normalizeBranchId(branchId) : (state.branchId ?? 'main');
  const projected = projectMessages(messages, state, effectiveBranch);
  const budget = compactBudget(llm);
  const canonicalTokens = estimateMessagesTokens(messages);
  const projectedTokens = estimateMessagesTokens(projected);
  const blockList = (state.blocks ?? []).slice().sort((a, b) => a.fromIndex - b.fromIndex);
  const protection = analyzeProtection(messages, state, effectiveBranch);
  const activePins = pinsForBranch(state, effectiveBranch);
  const timeline = buildTimeline(state);
  return {
    sessionId,
    branchId: effectiveBranch,
    branches: Object.values(state.branches ?? {}),
    canonical: {
      file: `kernel/${sessionId}.jsonl`,
      messages: messages.length,
      tokens: canonicalTokens,
      bytes: bytesOfMessages(messages),
      tokenSource: TOKEN_SOURCE_ESTIMATE,
    },
    projected: {
      messages: projected.length,
      tokens: projectedTokens,
      tokenSource: TOKEN_SOURCE_ESTIMATE,
    },
    budget: {
      contextWindow: budget.contextWindow,
      triggerTokens: budget.triggerTokens,
      keepTokens: budget.keepTokens,
      compactRatio: budget.compactRatio,
      keepRecentRatio: budget.keepRecentRatio,
      smallModelSkip: budget.smallModelSkip,
    },
    occupancy: {
      estimatedRatio: budget.contextWindow ? projectedTokens / budget.contextWindow : null,
      estimatedPercent: budget.contextWindow ? Math.round((projectedTokens / budget.contextWindow) * 1000) / 10 : null,
      source: TOKEN_SOURCE_ESTIMATE,
      note: '占用率的估算值只作参考；界面显示的本轮占用优先用模型返回的 usage.prompt_tokens / contextWindow（source=usage）',
    },
    blocks: blockList.map(publicBlock),
    foldedBlockCount: foldedBlocks(state, messages.length, effectiveBranch).length,
    restoredBlockCount: blockList.filter((block) => block.folded === false).length,
    pins: [...activePins],
    protectedMessages: protection.map(publicProtection),
    protectedCount: protection.length,
    versions: (state.versions ?? []).map((item) => ({
      version: item.version, at: item.at, branchId: item.branchId ?? 'main', action: item.action, reason: item.reason,
      blockId: item.blockId ?? null, tokensBefore: item.tokensBefore ?? null, tokensAfter: item.tokensAfter ?? null,
      summaryPreview: item.summaryPreview ?? '',
    })),
    timeline,
    toolOutputs: analyzeToolOutputs(messages),
    activeVersion: state.activeVersion ?? 0,
    lastCompaction: state.lastCompaction ?? null,
    autoCompact: {
      enabled: !budget.smallModelSkip,
      smallModelSkip: budget.smallModelSkip,
      triggerTokens: budget.triggerTokens,
      keepTokens: budget.keepTokens,
    },
    // Context State 文件损坏/读不出时不为空串：readContextState 带回 corrupt 标记，这里透出去给界面提示。
    corrupt: state.corrupt ?? null,
    updatedAt: state.updatedAt ?? null,
  };
}

/** 取某个块关联的原文（展开查看原文）：只读，不改变活动上下文。 */
export function blockSourceMessages({ memberDir, sessionId, blockId } = {}) {
  const messages = loadCanonicalMessages(memberDir, sessionId);
  const state = readContextState(memberDir, sessionId);
  const block = state.blocks.find((item) => item.blockId === blockId);
  if (!block) throw new ContextError('BLOCK_NOT_FOUND', `没有这个压缩块：${blockId}`);
  const fromPos = strictIndexOfId(messages, block.fromId);
  const toPos = strictIndexOfId(messages, block.toId);
  const start = fromPos >= 0 ? fromPos : Math.max(0, block.fromIndex);
  const end = toPos >= fromPos && toPos >= 0 ? toPos : Math.min(messages.length - 1, block.toIndex);
  const out = [];
  for (let index = start; index <= end; index += 1) {
    out.push({
      id: idOfMessage(messages, index),
      index,
      role: messages[index].role,
      content: messages[index].content ?? null,
      toolCalls: messages[index].tool_calls ?? undefined,
      toolCallId: messages[index].tool_call_id ?? undefined,
    });
  }
  return { block: publicBlock(block), branchId: block.branchId ?? 'main', messages: out };
}

/** 评估某个压缩块的质量（程序化断言：关键路径/ID、约束、工具配对、可恢复引用、幻觉启发式）。 */
export function evaluateBlockCompression({ memberDir, sessionId, blockId } = {}) {
  const messages = loadCanonicalMessages(memberDir, sessionId);
  const state = readContextState(memberDir, sessionId);
  const block = state.blocks.find((item) => item.blockId === blockId);
  if (!block) throw new ContextError('BLOCK_NOT_FOUND', `没有这个压缩块：${blockId}`);
  const branchId = block.branchId ?? 'main';
  const fromPos = strictIndexOfId(messages, block.fromId);
  const toPos = strictIndexOfId(messages, block.toId);
  const before = fromPos >= 0 && toPos >= fromPos
    ? messages.slice(fromPos, toPos + 1)
    : messages.slice(Math.max(0, block.fromIndex), Math.min(messages.length, block.toIndex + 1));
  const after = projectMessages(messages, state, branchId);
  const report = evaluateCompressionQuality({ before, after, summary: block.summary, block, canonical: messages });
  return { blockId, branchId, ...report };
}

/* ---------------- 每轮入口：自动压缩 + 活动投影 ---------------- */

/**
 * runTurn 每轮开头调用：算活动投影；超过阈值（且模型窗口够大）时自动压缩较早历史。
 * 摘要失败时活动投影保持原样（不丢消息）。
 */
export async function prepareActiveContext({ memberDir, sessionId, llm = {}, summaryLlm = undefined, emit, onUsage, signal, force = false, branchId = null, activeMessages = null } = {}) {
  let messages;
  if (Array.isArray(activeMessages)) {
    messages = withMessageIds(activeMessages);
    const preState = readContextState(memberDir, sessionId);
    if (!preState.corrupt) {
      const preBranch = branchId ? normalizeBranchId(branchId) : (preState.branchId ?? 'main');
      await reconcileContextForLine({ memberDir, sessionId, lineId: preBranch, messages });
    }
  } else {
    messages = loadCanonicalMessages(memberDir, sessionId);
  }
  let state = readContextState(memberDir, sessionId);
  const effectiveBranch = branchId ? normalizeBranchId(branchId) : (state.branchId ?? 'main');
  let projection = projectMessages(messages, state, effectiveBranch);
  const info = { compacted: false, blockId: null, reason: '', activeTokens: estimateMessagesTokens(projection), branchId: effectiveBranch };
  if (state.corrupt) {
    // 损坏状态不参与压缩、也不修成空状态：告警后按「没有压缩块」的全文投影继续本轮，原文件不动。
    emit?.({ type: 'status', phase: 'context_corrupt', corrupt: state.corrupt });
    info.reason = 'context_corrupt';
    return { messages: projection, state, info };
  }
  if (messages.length < 8) { info.reason = 'too_few_messages'; return { messages: projection, state, info }; }
  const budget = compactBudget(llm);
  if (budget.smallModelSkip && !force) {
    emit?.({ type: 'status', phase: 'compact_skipped', reason: 'model_context_too_small', contextWindow: budget.contextWindow });
    info.reason = 'model_context_too_small';
    return { messages: projection, state, info };
  }
  const picked = selectAutoRange(messages, state, budget, { force, branchId: effectiveBranch });
  if (!picked.ok) { info.reason = picked.reason; return { messages: projection, state, info }; }
  try {
    const result = await compactNow({
      memberDir, sessionId, llm, summaryLlm, emit, onUsage, signal,
      options: { range: { start: picked.start, end: picked.end }, trigger: 'auto', force: true, branchId: effectiveBranch, messages },
    });
    if (result.ok) {
      info.compacted = true;
      info.blockId = result.block?.blockId ?? null;
      state = readContextState(memberDir, sessionId);
      projection = projectMessages(messages, state, effectiveBranch);
      info.activeTokens = estimateMessagesTokens(projection);
      info.lastCompaction = state.lastCompaction ?? null;
    } else {
      info.reason = result.reason ?? 'compact_failed';
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    if (error instanceof ContextError) {
      emit?.({ type: 'status', phase: 'compact_failed', reason: error.code.toLowerCase(), error: error.message });
      info.reason = error.code.toLowerCase();
    } else {
      emit?.({ type: 'status', phase: 'compact_failed', reason: 'compact_error', error: String(error?.message ?? error) });
      info.reason = 'compact_error';
    }
  }
  // 分区估算：压缩块摘要占多少、其余历史占多少（给上下文编排器用）。
  const folded = foldedBlocks(state, messages.length, effectiveBranch);
  const compressedTokens = folded.reduce((sum, block) => sum + estimateMessagesTokens(summaryMessages(block)), 0);
  info.compressedTokens = compressedTokens;
  info.recentTokens = Math.max(0, estimateMessagesTokens(projection) - compressedTokens);
  info.foldedBlockCount = folded.length;
  return { messages: projection, state, info };
}
