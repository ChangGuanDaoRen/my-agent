// /api 路由。返回 true 表示已经处理并写过响应。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  ROOT, CODE_ROOT, DATA, MEMBERS, MCP_FILE, MODELS, mcpCatalog, memberDir,
  readJson, writeJson, readText, writeText, readInbox, invalidateCaches,
  createMember, loadMember, saveMember, dispatchMember, revertMember, createSession, sessionFile,
  readTranscript, memberShell, memberStatus, memberDetail, modelCatalog, modelConfigs, state, allSessions, skillsCatalog, saveSkillsCatalog, id, forkSession,
  searchSessions, exportSessionMarkdown, memberSummary, sessionReadView,
} from './store.mjs';

import { runTurn, streamTurn, stopSession, isRunning, isQueued, normalizeSubmissionId, resetMemberHost, wakeMemberHost, sendMemberHostControl } from './runner.mjs';
import { switchMemberPermission, startElevatedWorker, elevationStatus } from './elevation.mjs';
import { appendQueue, readQueue, removeQueueItem, queueFileOf } from '../kernel/queue.mjs';
import { collectStats } from './stats.mjs';
import { serverInfo, latestLog } from './info.mjs';
import { mcpCosts } from './mcp-cost.mjs';
import { refreshModelCapabilities } from './models-live.mjs';
import { testMcp } from './mcp-test.mjs';
import { setSessionExecutionContext, legacyWorkspaceFields, authorizedWorkspaces } from '../kernel/execution-context.mjs';
import { listGoals, getGoal, createGoal, confirmGoal, selectStrategy, approvePlan, rejectPlan, recordCheckpoint, restoreGoalRevision, restorePlanRevision, openQuestion } from '../kernel/goals.mjs';
import { normalizeResearchPlan, applyResearchPlanAction, finalizeResearchPlanAfterTurn, RESEARCH_PLAN_STATE_LABELS } from '../kernel/research-plan.mjs';
import { PERMISSION_LEVELS, permissionLevelOf } from '../kernel/permissions.mjs';
import { redactExecutionContext, redactMemberExecutionContexts } from '../kernel/execution-context.mjs';
import { reconcileJournal } from './turn-journal.mjs';
import { replayTurnEvents } from './turn-events.mjs';
import { regenerateTitle, validateTitleText } from './session-title.mjs';
import { safeFetchText, isPolicyError, isLoopbackBaseUrl } from './net-policy.mjs';
import { appendEvent, loadEvents } from '../kernel/session.mjs';
import { loadModel, AUX_MODEL } from '../kernel/model.mjs';
import {
  ContextError, inspectContext, previewCompact, compactNow, restoreBlock, undoLast,
  pinMessage, unpinMessage, searchContext, blockSourceMessages, loadCanonicalMessages,
  messageIdAt, estimateMessagesTokens, evaluateBlockCompression, reconcileContextForLine, ensureContextBranch, idOfMessage,
  repairContextState,
} from '../kernel/context/index.mjs';
import {
  loadConversation, loadActiveLine, truncateLine, deleteLastTurn, createBranch, switchLine, deleteLine,
  describeLines, readControls,
} from '../kernel/conversation.mjs';
import { buildTrace, readPersistedTurnEvents, lastTurnEvents, buildRunTree } from './trace.mjs';
import { decideApproval } from '../kernel/runtime/approval-manager.mjs';
import { resolveRunInterruption } from '../kernel/runtime/resume-coordinator.mjs';
import { readJournal } from './turn-journal.mjs';

const execFileP = promisify(execFile);

let todayCache = { at: 0, day: '', value: null };
const TODAY_CACHE_MS = 15000;
const todayFileCache = new Map();

// 内核自己的会话历史在 kernel/<sid>.jsonl（原文，只追加），上下文压缩状态在 kernel/context/<sid>.json；
// 旧版本留下的 <sid>.jsonl.before-compact-*.bak 也一并随会话清掉，不碰别的会话文件。
// 面板的 sessions/<sid>.jsonl 只是 transcript；清空/删除会话必须两边一起动，
// 否则模型下一轮还会记得“已经清空”的对话。
function removeKernelHistory(memberId, sessionId) {
  const dir = path.join(memberDir(memberId), 'kernel');
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === `${sessionId}.jsonl` || name.startsWith(`${sessionId}.jsonl.before-compact-`)) {
        fs.rmSync(path.join(dir, name), { force: true });
      }
    }
  } catch { /* 没有历史文件就不用删 */ }
  const ctxDir = path.join(dir, 'context');
  try {
    for (const name of fs.readdirSync(ctxDir)) {
      if (name === `${sessionId}.json` || name === `${sessionId}.json.lock` || name.startsWith(`${sessionId}.json.`)) {
        fs.rmSync(path.join(ctxDir, name), { force: true });
      }
    }
  } catch { /* 没有上下文状态就不用删 */ }
  // 会话行状态与控制日志随会话清空一起清掉（原文在 kernel/<sid>.jsonl，已由上面处理）。
  for (const suffix of ['.conversation.json', '.controls.jsonl']) {
    try { fs.rmSync(path.join(memberDir(memberId), 'sessions', `${sessionId}${suffix}`), { force: true }); } catch { /* ignore */ }
  }
}

/**
 * 面板 transcript 是视图：编辑/截断时把「目标用户消息及其之后」的记录整段截掉（改前先备份到 sessions/.backups/）。
 *
 * 2026-12-18 修正：旧实现把每条视图记录的 messageId 解析成 canonical 数字下标，再和目标下标比大小，
 * 一旦某条记录解析出的下标 ≥ 目标，就从那一条起把后面全部丢掉——包括本该保留的更早的轮次。
 * 生产实测：10 条消息点一次「删除最近一轮」只剩 3 条。
 * 根因是视图与 canonical 的序号并非同源可比：assistant 记录的 messageId 是「这一轮结束时内核最后一条消息的序号」，
 * 中间夹着工具消息时它会远大于本轮用户消息的序号；没有 messageId 的记录还会退化成文本匹配或「跟随上一条用户」。
 *
 * 现在只做精确匹配，不做任何数值比较：
 *   · 有 messageId 时，只认「role=user 且 messageId 完全相等」的那一条作为切点；
 *   · 找不到切点时按 fallback 处理：'last-user'（删除最近一轮：切最后一条用户记录），
 *     'none'（截断/重新生成：一条都不动，并在返回值里 matched=false 让调用方如实告知）。
 */
function truncateTranscriptView(memberId, sessionId, target = {}) {
  const file = sessionFile(memberId, sessionId);
  let entries = [];
  try { entries = readTranscript(memberId, sessionId, Number.MAX_SAFE_INTEGER); } catch { entries = []; }
  if (!entries.length) return { kept: 0, dropped: 0, backup: '', matched: false };
  let backup = '';
  try {
    const dir = path.join(memberDir(memberId), 'sessions', '.backups');
    fs.mkdirSync(dir, { recursive: true });
    backup = path.join(dir, `${sessionId}.jsonl.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.copyFileSync(file, backup);
  } catch { backup = ''; }

  const wanted = typeof target.messageId === 'string' && target.messageId !== '' ? target.messageId : '';
  let cut = -1;
  if (wanted) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.role === 'user' && String(entries[i]?.messageId ?? '') === wanted) { cut = i; break; }
    }
  }
  if (cut < 0 && target.fallback === 'last-user') {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i]?.role === 'user') { cut = i; break; }
    }
  }
  if (cut < 0) {
    // 匹配不到就不动视图：宁可界面多留一条，也不要把更早的轮次一起删掉。
    return { kept: entries.length, dropped: 0, backup: backup ? path.basename(backup) : '', matched: false };
  }
  const kept = entries.slice(0, cut);
  try { writeText(file, kept.length ? `${kept.map((entry) => JSON.stringify(entry)).join(String.fromCharCode(10))}${String.fromCharCode(10)}` : ''); } catch { /* 视图写失败不破坏原文 */ }
  return { kept: kept.length, dropped: entries.length - kept.length, backup: backup ? path.basename(backup) : '', matched: true };
}

/** 给浏览器看的 MCP 目录：命令与参数照给（要能看清跑的是什么），env 的值一律不出。 */
export function redactMcpCatalog(catalog) {
  const out = {};
  for (const [name, spec] of Object.entries(catalog ?? {})) {
    if (!spec || typeof spec !== 'object') continue;
    const env = spec.env && typeof spec.env === 'object' ? spec.env : {};
    const { env: _env, ...rest } = spec;
    out[name] = { ...rest, envKeys: Object.keys(env), ...(Object.keys(env).length > 0 ? { envMasked: true } : {}) };
  }
  return out;
}

function runTreeForSession(memberDirPath, sessionId) {
  const tree = buildRunTree({ memberDir: memberDirPath });
  const roots = tree.roots.filter((node) => node.sessionId === sessionId && node.kind !== 'child');
  const all = [];
  const walk = (node) => { all.push(node); for (const child of node.children ?? []) walk(child); };
  for (const root of roots) walk(root);
  // 若该会话只有 child 运行（正常不会），也把它当作根，避免 API 看不到。
  for (const node of tree.roots) if (node.sessionId === sessionId && !all.some((item) => item.runId === node.runId)) walk(node);
  return { roots, all, diagnostics: tree.diagnostics ?? [] };
}

function runPanelSummary(node) {
  return {
    runId: node.runId, sessionId: node.sessionId, status: node.status, waitingReason: node.waitingReason,
    kind: node.kind, parentRunId: node.parentRunId, parentStepId: node.parentStepId, childRequestId: node.childRequestId,
    run: node.run, createdAt: node.createdAt, updatedAt: node.updatedAt,
    request: node.request ? { text: node.request.text ?? '', mode: node.request.mode ?? 'normal', objective: node.request.objective ?? null } : null,
    interruptions: node.interruptions, approvals: node.approvals, resumeRequests: node.resumeRequests,
    childRequests: node.childRequests, childResults: node.childResults,
    observations: node.observations.map((obs) => ({ observationId: obs.observationId, kind: obs.kind, actionId: obs.actionId ?? null, stepId: obs.stepId ?? null, payload: obs.payload, summary: obs.summary, createdAt: obs.createdAt })),
    children: (node.children ?? []).map((child) => ({
      runId: child.runId, sessionId: child.sessionId, status: child.status, waitingReason: child.waitingReason,
      childRequestId: child.childRequestId, kind: child.kind,
      childResult: child.childResults?.[0] ?? null,
      interruptions: child.interruptions, approvals: child.approvals,
    })),
    spans: node.spans, timeline: node.timeline.slice(-80),
  };
}

/**
 * 审批/恢复决策者身份只能来自可信请求上下文（连接来源 + 令牌），
 * 绝不读取客户端自报的 decidedBy / requestedBy —— 那只是审计文本，不是身份凭证。
 * 本机面板无登录体系，操作者即本机用户；远程入口需令牌，记为 token 主体（不含令牌值）。
 */
function trustedActor(req) {
  const loopback = String(req?.socket?.remoteAddress ?? '');
  if (loopback === '127.0.0.1' || loopback === '::1' || loopback === '::ffff:127.0.0.1') return 'user:local-panel';
  const token = String(req?.headers?.['x-my-agent-token'] ?? '').trim()
    || String(req?.headers?.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
    || /(?:^|;\s*)my-agent-token=([^;]+)/.exec(String(req?.headers?.cookie ?? ''))?.[1];
  return token ? 'user:remote-token' : 'user:unknown-remote';
}

function sendJson(res, code, value) {
  if (res.writableEnded) return;
  try {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
  } catch { /* 客户端已经断开 */ }
}

// 请求体上限只是「一次读进内存多大」的内存闸，不是使用限制（2026-12-13）：
// 默认 16MB 的 JSON、512MB 的上传，够就够；不够改环境变量，不用改代码。
const MB = 1024 * 1024;
const JSON_BODY_LIMIT = Math.max(1, Number(process.env.MY_AGENT_MAX_JSON_MB ?? 16)) * MB;
const UPLOAD_BODY_LIMIT = Math.max(1, Number(process.env.MY_AGENT_MAX_UPLOAD_MB ?? 512)) * MB;

export function readBody(req, limit = JSON_BODY_LIMIT) {
  return new Promise((resolve) => {
    // 必须按字节收集再统一解码。直接 `body += chunk` 会在多字节 UTF-8 被 TCP
    // 分片切开时，把半个汉字单独 toString，拼出 U+FFFD——2026-12-12 会话里的
    // 「ֻ�ظ������֣�ok」就是这么来的。
    const chunks = [];
    let size = 0;
    let overflow = false;
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (overflow) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > limit) {
        // 不 destroy：半路断连接客户端只会看到 reset；把剩余字节丢掉，等 end 后按空体处理。
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      // 超限不能只给一个空的 {}：上层拿它当成「字段缺失」，报出的话和真实原因无关
      // （传 30MB 附件时显示「dataURL 格式不对」）。带标记返回，让调用方说人话。
      if (overflow) return finish({ __tooLarge: true, limit });
      const text = Buffer.concat(chunks).toString('utf8');
      try { finish(text ? JSON.parse(text) : {}); } catch { finish({}); }
    });
    req.on('error', () => finish({}));
    req.on('aborted', () => finish({}));
  });
}

function todayStats() {
  const today = new Date().toDateString();
  if (todayCache.value && todayCache.day === today && Date.now() - todayCache.at < TODAY_CACHE_MS) {
    return todayCache.value;
  }
  let tokens = 0;
  let errors = 0;
  let turns = 0;
  let lastError = null;
  const merge = (stats) => {
    tokens += stats.tokens;
    errors += stats.errors;
    turns += stats.turns;
    if (stats.lastError && (!lastError || String(stats.lastError.at ?? '') > String(lastError.at ?? ''))) {
      lastError = stats.lastError;
    }
  };

  let members = [];
  try {
    members = fs.readdirSync(MEMBERS, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch { /* 没有成员目录就是空 */ }
  for (const memberEntry of members) {
    const dir = path.join(MEMBERS, memberEntry.name, 'sessions');
    let files = [];
    try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')); } catch { continue; }
    for (const file of files) {
      const full = path.join(dir, file);
      let stat;
      try { stat = fs.statSync(full); } catch { continue; }
      // 文件没变就复用上次算出的今日统计，别每 15 秒把所有 transcript 重新解析一遍。
      const hit = todayFileCache.get(full);
      if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size && hit.day === today) {
        merge(hit.stats);
        continue;
      }
      let text = '';
      try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
      const stats = { tokens: 0, errors: 0, turns: 0, lastError: null };
      for (const line of text.split(String.fromCharCode(10))) {
        if (!line.trim()) continue;
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        if (item.role !== 'assistant') continue;
        const at = item.at ? new Date(item.at) : null;
        if (!at || at.toDateString() !== today) continue;
        stats.turns += 1;
        // 优先用本轮总额（跨步累加）；老条目没有它就退回最后一步的读数。
        stats.tokens += Number(item.usageTotal?.total_tokens ?? item.usage?.total_tokens ?? 0) || 0;
        if (item.error && String(item.error) !== '已停止') {
          stats.errors += 1;
          stats.lastError = { at: item.at ?? null, text: String(item.error).slice(0, 160) };
        }
      }
      todayFileCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, day: today, stats });
      if (todayFileCache.size > 2000) todayFileCache.clear();
      merge(stats);
    }
  }
  const value = { tokens, errors, turns, lastError };
  todayCache = { at: Date.now(), day: today, value };
  return value;
}

function doctorReport() {
  const checks = [];
  const add = (level, title, detail) => checks.push({ level, title, detail });

  add('ok', 'Node', `${process.version}（${process.platform}）`);

  try {
    fs.accessSync(DATA, fs.constants.W_OK);
    add('ok', '数据目录可写', DATA);
  } catch (error) {
    add('bad', '数据目录不可写', `${DATA}：${error.message}`);
  }

  let memberCount = 0;
  let badMembers = 0;
  try {
    for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^m-/.test(entry.name)) continue;
      memberCount += 1;
      if (!readJson(path.join(MEMBERS, entry.name, 'member.json'), null)) badMembers += 1;
    }
  } catch { /* 空目录 */ }
  add(badMembers === 0 ? 'ok' : 'bad', '委员', `${memberCount} 个${badMembers ? `，${badMembers} 个缺 member.json` : ''}`);

  const defaultModel = MODELS.default ?? {};
  const defaultProvider = MODELS.providers?.[defaultModel.provider];
  const defaultOk = Boolean(defaultProvider?.models?.some((item) => item.id === defaultModel.model));
  add(defaultOk ? 'ok' : 'bad', '默认模型', `${defaultModel.provider ?? '?'} / ${defaultModel.model ?? '?'}`);

  const vault = readJson(path.join(process.env.MY_KEY_DIR ?? 'C:/my/key', 'vault.json'), { env: {} });
  for (const [name, provider] of Object.entries(MODELS.providers ?? {})) {
    const urlOk = typeof provider.baseURL === 'string' && provider.baseURL !== '';
    const key = provider.apiKey || (provider.keyEnv ? vault?.env?.[provider.keyEnv] : '');
    const keyOk = typeof key === 'string' && key !== '';
    const models = Array.isArray(provider.models) ? provider.models.length : 0;
    if (urlOk && keyOk && models > 0) add('ok', `模型提供方：${provider.displayName ?? name}`, `${models} 个模型；密钥已配置`);
    else add('bad', `模型提供方：${provider.displayName ?? name}`, [!urlOk && '缺 baseURL', !keyOk && '缺密钥', models === 0 && '没有模型'].filter(Boolean).join('；'));
  }

  for (const [name, spec] of Object.entries(mcpCatalog())) {
    if (!spec || typeof spec !== 'object') {
      add('bad', `MCP：${name}`, '配置不是对象');
      continue;
    }
    if (spec.transport !== 'stdio') {
      add('warn', `MCP：${name}`, `transport=${spec.transport ?? '?'}，内核只支持 stdio`);
      continue;
    }
    if (typeof spec.command !== 'string' || spec.command === '') {
      add('bad', `MCP：${name}`, '没有 command');
      continue;
    }
    const commandOk = !/[\\/]/.test(spec.command) || fs.existsSync(spec.command);
    const args = Array.isArray(spec.args) ? spec.args : [];
    const missingArgs = args.filter((arg, index) => {
      if (typeof arg !== 'string' || arg.startsWith('-')) return false;
      // --context 后面是 base64，不是文件路径，别把它当参数文件去查。
      if (index > 0 && args[index - 1] === '--context') return false;
      return (/[\\/]/.test(arg) || /\.(mjs|cjs|js|exe)$/i.test(arg)) && !fs.existsSync(arg);
    });
    if (commandOk && missingArgs.length === 0) add('ok', `MCP：${name}`, spec.command);
    else add('bad', `MCP：${name}`, [!commandOk && `找不到 command：${spec.command}`, missingArgs.length && `找不到参数文件：${missingArgs.join('、')}`].filter(Boolean).join('；'));
  }

  try {
    const stat = fs.statSync(path.join(ROOT, 'data', 'models-live.json'));
    const ageMin = Math.round((Date.now() - stat.mtimeMs) / 60000);
    add(ageMin <= 60 ? 'ok' : 'warn', '模型能力缓存', `${ageMin} 分钟前更新`);
  } catch {
    add('warn', '模型能力缓存', '还没有 data/models-live.json，思考档位用静态表');
  }

  return {
    ok: !checks.some((item) => item.level === 'bad'),
    at: new Date().toISOString(),
    checks,
  };
}

const KEY_DIR = process.env.MY_KEY_DIR ?? 'C:/my/key';
const VAULT_FILE = path.join(KEY_DIR, 'vault.json');

function vaultEnv(keyEnv) {
  if (!keyEnv) return '';
  const vault = readJson(VAULT_FILE, { env: {} });
  const value = vault?.env?.[keyEnv];
  return typeof value === 'string' ? value.trim() : '';
}

function writeVaultKey(keyEnv, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(keyEnv)) throw new Error('密钥环境变量名只能由字母、数字、下划线组成，且不能以数字开头');
  const vault = readJson(VAULT_FILE, { env: {} });
  const env = vault?.env && typeof vault.env === 'object' && !Array.isArray(vault.env) ? vault.env : {};
  writeJson(VAULT_FILE, { ...vault, env: { ...env, [keyEnv]: value } });
}

function cleanBaseURL(value) {
  const raw = String(value ?? '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(raw)) throw new Error('Base URL 要以 http:// 或 https:// 开头');
  let url;
  try { url = new URL(raw); } catch { throw new Error('Base URL 不是合法网址'); }
  if (url.username || url.password) throw new Error('Base URL 里不要带账号密码');
  if (url.search || url.hash) throw new Error('Base URL 不要带查询参数或锚点');
  return raw;
}

function cleanModelId(value) {
  const modelId = String(value ?? '').trim();
  // OpenRouter 之类会用 vendor/model 这种带斜杠的 id；只挡空白、控制字符和路径穿越。
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(modelId) || modelId.includes('..')
    || ['__proto__', 'constructor', 'prototype'].includes(modelId)) {
    throw new Error(`模型 id 不合法：${modelId || '（空）'}`);
  }
  return modelId;
}

function positiveInt(value, fallback, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) throw new Error(`${label} 要是 1 到 10000000 之间的整数`);
  return Math.round(n);
}

function normalizeProviderModels(input, oldModels = []) {
  if (!Array.isArray(input) || input.length === 0) throw new Error('至少加一个模型');
  const seen = new Set();
  return input.map((item) => {
    const modelId = cleanModelId(item?.id);
    if (seen.has(modelId)) throw new Error(`模型 id 重复：${modelId}`);
    seen.add(modelId);
    const old = oldModels.find((model) => model?.id === modelId);
    const next = { ...old, id: modelId };
    next.name = String(item?.name ?? old?.name ?? modelId).slice(0, 120) || modelId;
    next.contextWindow = positiveInt(item?.contextWindow, old?.contextWindow ?? 128000, '上下文窗口');
    next.maxTokens = positiveInt(item?.maxTokens, old?.maxTokens ?? 16384, '最大输出');
    next.reasoning = item?.reasoning === true;
    const image = item?.image === true || (Array.isArray(item?.input) && item.input.includes('image'));
    next.input = image ? ['text', 'image'] : ['text'];
    // 表单没编辑 thinkingLevelMap；保留旧表，取消思考时清掉，避免留着“支持档位”的假象。
    if (next.reasoning && old?.thinkingLevelMap) next.thinkingLevelMap = old.thinkingLevelMap;
    if (!next.reasoning) delete next.thinkingLevelMap;
    return next;
  });
}

function providerKey(provider, override = '') {
  if (override) return override;
  if (typeof provider?.apiKey === 'string' && provider.apiKey !== '') return provider.apiKey;
  return vaultEnv(provider?.keyEnv);
}

async function fetchProviderModels(baseURL, key, { allowLoopback = false } = {}) {
  let url;
  try {
    url = `${cleanBaseURL(baseURL)}/models`;
  } catch (error) {
    throw new Error(`安全策略拒绝：${error?.message ?? error}`);
  }
  let response;
  try {
    // SSRF 防护：只连公网地址（两条本地 provider 路由显式允许回环），DNS 全量校验、固定 IP、重定向逐跳校验。
    response = await safeFetchText(url, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      timeoutMs: 8000,
      allowLoopback,
    });
  } catch (error) {
    const detail = String(error?.message ?? error);
    // 策略拒绝（非公网/URL 校验/重定向上限）不能说成「连不上」——那会让人以为服务坏了。
    if (isPolicyError(error)) throw new Error(`安全策略拒绝 ${url}：${detail}`);
    throw new Error(`连不上 ${url}：${detail}`);
  }
  const text = response.text;
  if (!response.ok) throw new Error(`HTTP ${response.status}：${text.slice(0, 180)}`);
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('返回的不是 JSON'); }
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : null;
  if (!list) throw new Error('返回里没有 data 或 models 数组');
  const seen = new Set();
  const models = [];
  for (const item of list.slice(0, 500)) {
    const modelId = typeof item === 'string' ? item : item?.id;
    if (typeof modelId !== 'string' || modelId.trim() === '' || seen.has(modelId)) continue;
    seen.add(modelId);
    const context = item?.context_length ?? item?.contextWindow ?? item?.max_context_length ?? item?.max_input_tokens;
    const max = item?.max_tokens ?? item?.max_completion_tokens ?? item?.max_output_tokens;
    const image = Array.isArray(item?.input)
      ? item.input.includes('image')
      : Array.isArray(item?.architecture?.input_modalities)
        ? item.architecture.input_modalities.includes('image')
        : item?.capabilities?.vision === true;
    models.push({
      id: modelId,
      name: typeof item?.name === 'string' && item.name ? item.name : modelId,
      contextWindow: Number.isFinite(Number(context)) && Number(context) > 0 ? Math.round(Number(context)) : null,
      maxTokens: Number.isFinite(Number(max)) && Number(max) > 0 ? Math.round(Number(max)) : null,
      reasoning: item?.reasoning === true || item?.capabilities?.reasoning === true || (Array.isArray(item?.reasoning_efforts) && item.reasoning_efforts.length > 0),
      image,
    });
  }
  if (models.length === 0) throw new Error('连上了，但这个端点没列出模型');
  return models;
}

function providerUsers(name) {
  const users = [];
  try {
    for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^m-/.test(entry.name)) continue;
      const member = readJson(path.join(MEMBERS, entry.name, 'member.json'), null);
      if (member?.model?.provider === name) users.push(member.name || entry.name);
    }
  } catch { /* 没有成员目录 */ }
  return users;
}

function updateInbox(member, memoryId, accept) {
  const dir = memberDir(member.id);
  const inboxFile = path.join(dir, 'memory/inbox.jsonl');
  const entries = readInbox(member.id, 1000);
  const hit = entries.find((item) => item.id === memoryId);
  if (!hit) throw new Error('记忆条目不存在');
  const rest = entries.filter((item) => item.id !== memoryId);
  // 先写核心再删收件箱：写核心失败时这一步还能重试，不会把条目弄丢。
  if (accept) {
    const coreFile = path.join(dir, 'memory/core.md');
    const current = readText(coreFile).trimEnd();
    const text = String(hit.text ?? '').replace(/\s+/g, ' ').trim();
    writeText(coreFile, current + (current ? String.fromCharCode(10, 10) : '') + '- (' + String(hit.type ?? '事实') + ') ' + text + String.fromCharCode(10));
  }
  writeText(inboxFile, rest.map((item) => JSON.stringify(item)).join(String.fromCharCode(10)) + (rest.length ? String.fromCharCode(10) : ''));
  return memberDetail(member);
}

export async function handleApi(req, res, url) {
  if (!url.pathname.startsWith('/api')) return false;

  try {
    const parts = url.pathname.split('/').filter(Boolean);

    if (req.method === 'GET' && url.pathname === '/api/state') { sendJson(res, 200, state()); return true; }
    if (req.method === 'GET' && url.pathname === '/api/stats') {
      // 表现统计：只读会话记录；days 默认 7，上限 365（这里只是查询范围，不是对任务加限制）
      const asked = Number(url.searchParams.get('days'));
      const days = Number.isFinite(asked) && asked >= 1 ? Math.min(365, Math.floor(asked)) : 7;
      const data = await collectStats({ dataDir: DATA, modelsFile: path.join(ROOT, 'models.json'), days });
      sendJson(res, 200, data);
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/models') {
      // workshopUrl 给面板用：没配就不显示「在面板里打开」，宁缺勿错链
      // workshopUrls：多工作区映射 { 工作区根: 面板URL }，由 MY_AGENT_WORKSHOP_URLS（JSON）提供。
      // 只配一个 workshopUrl 时它只代表那一个工作区，不能拿去给别的工作区的任务拼链接。
      let workshopUrls = {};
      try {
        const parsed = JSON.parse(String(process.env.MY_AGENT_WORKSHOP_URLS ?? '{}'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) workshopUrls = parsed;
      } catch {
        workshopUrls = {};
      }
      sendJson(res, 200, {
        models: modelCatalog(),
        workshopUrl: String(process.env.MY_AGENT_WORKSHOP_URL ?? ''),
        workshopUrls,
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/doctor') { sendJson(res, 200, doctorReport()); return true; }
    // 一次拿全：首页原来 5 秒发三个请求，手机上等于三次隧道往返，合并成一个
    if (req.method === 'GET' && url.pathname === '/api/bootstrap') {
      sendJson(res, 200, { state: state(), sessions: allSessions(), info: serverInfo(), today: todayStats() });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/search') {
      const q = url.searchParams.get('q') ?? '';
      const limit = Number(url.searchParams.get('limit') ?? 30) || 30;
      sendJson(res, 200, { query: q, hits: searchSessions(q, limit) });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/today') { sendJson(res, 200, todayStats()); return true; }
    if (req.method === 'GET' && url.pathname === '/api/info') { sendJson(res, 200, serverInfo()); return true; }
    if (req.method === 'GET' && url.pathname === '/api/sessions') { sendJson(res, 200, { sessions: allSessions() }); return true; }
    if (req.method === 'GET' && url.pathname === '/api/logs') { sendJson(res, 200, { log: latestLog() }); return true; }

    if (req.method === 'POST' && url.pathname === '/api/models/default') {
      const body = await readBody(req);
      // 用实时目录校验：手机上实际加载的模型不一定在静态 models.json 里。
      const catalog = modelCatalog();
      const models = catalog.providers?.[body.provider]?.models ?? [];
      if (!catalog.providers?.[body.provider] || !models.includes(body.model)) {
        sendJson(res, 400, { error: '未知 provider/model' });
        return true;
      }
      MODELS.default = { provider: body.provider, model: body.model };
      writeJson(path.join(ROOT, 'models.json'), MODELS);
      sendJson(res, 200, { default: MODELS.default });
      return true;
    }

    if (parts[0] === 'api' && parts[1] === 'models') {
      if (req.method === 'GET' && parts[2] === 'config') {
        sendJson(res, 200, { providers: modelConfigs() });
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'refresh' && parts.length === 3) {
        try {
          const body = await readBody(req).catch(() => ({}));
          const names = [];
          if (typeof body?.provider === 'string' && body.provider.trim()) names.push(body.provider.trim());
          if (Array.isArray(body?.providers)) {
            for (const name of body.providers) {
              if (typeof name === 'string' && name.trim() && !names.includes(name.trim())) names.push(name.trim());
            }
          }
          const result = await refreshModelCapabilities({ providerNames: names.length ? names : null });
          const failed = Object.entries(result.status).filter(([, st]) => !st.ok);
          sendJson(res, 200, {
            ok: true,
            providers: Object.keys(result.capabilities).length,
            status: result.status,
            models: modelCatalog(),
            ...(failed.length && names.length ? { error: failed.map(([name, st]) => `${name}: ${st.error || '刷新失败'}`).join('；') } : {}),
          });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'providers' && parts[3] === 'discover') {
        const body = await readBody(req);
        try {
          let baseURL;
          try { baseURL = cleanBaseURL(body.baseURL); } catch (error) { throw new Error(`安全策略拒绝：${error?.message ?? error}`); }
          const local = body.local === true;
          const key = local ? '' : (String(body.keyValue ?? '').trim() || vaultEnv(String(body.keyEnv ?? '').trim()));
          // 只有表单勾了「本地服务」（用户显式意图）才允许回环地址；未勾选仍按公网策略拒绝。
          const models = await fetchProviderModels(baseURL, key, { allowLoopback: local });
          sendJson(res, 200, { ok: true, baseURL, models });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'providers' && parts[3] && parts[4] === 'test') {
        const name = parts[3];
        const provider = MODELS.providers?.[name];
        if (!provider) { sendJson(res, 404, { ok: false, error: '没有这个提供方' }); return true; }
        try {
          // 已保存 provider 的主机是回环（127/8、::1 或 localhost 且解析全为回环）时允许：
          // 这是用户已显式配置的本地服务；其它私网地址（10/8、172.16/12、192.168/16…）仍拒。
          const allowLoopback = await isLoopbackBaseUrl(provider.baseURL);
          const models = await fetchProviderModels(provider.baseURL, providerKey(provider), { allowLoopback });
          sendJson(res, 200, { ok: true, count: models.length, models });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: String(error?.message ?? error) });
        }
        return true;
      }

      if (req.method === 'POST' && parts[2] === 'providers' && parts.length === 3) {
        const body = await readBody(req);
        try {
          const name = String(body.name ?? '').trim();
          if (!/^[A-Za-z0-9._-]{1,32}$/.test(name)) throw new Error('提供方名字只能是字母数字点下划线中划线，1-32 位');
          if (['__proto__', 'constructor', 'prototype'].includes(name)) throw new Error('这个名字是保留字');
          const baseURL = cleanBaseURL(body.baseURL);
          const local = body.local === true;
          const keyValue = String(body.keyValue ?? '').trim();
          let keyEnv = String(body.keyEnv ?? '').trim();
          if (keyValue && !keyEnv) {
            const base = name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'PROVIDER';
            keyEnv = `${/^[A-Za-z_]/.test(base) ? base : `P_${base}`}_API_KEY`;
          }
          if (keyValue && local) throw new Error('本地服务不需要密钥值');
          if (!local && !keyEnv) throw new Error('填密钥环境变量名，或勾选本地服务');
          if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(keyEnv)) throw new Error('密钥环境变量名不合法');

          const old = MODELS.providers?.[name] ?? {};
          // 「新建」表单不允许静默覆盖同名提供方；要改已有配置请走编辑。
          if (body.create === true && MODELS.providers?.[name]) {
            throw new Error(`已经有同名提供方「${name}」，请用卡片上的「编辑」`);
          }
          const models = normalizeProviderModels(body.models, Array.isArray(old.models) ? old.models : []);
          if (keyValue) writeVaultKey(keyEnv, keyValue);

          const next = {
            ...old,
            displayName: String(body.displayName ?? old.displayName ?? name).trim().slice(0, 60) || name,
            baseURL,
            api: 'openai-completions',
            models,
          };
          if (local) {
            next.apiKey = typeof old.apiKey === 'string' && old.apiKey !== '' ? old.apiKey : 'local';
            // 原来的 keyEnv 留着：以后从本地切回云端时还能接上，不丢变量名。
          } else {
            delete next.apiKey;
            next.keyEnv = keyEnv;
          }
          if (!MODELS.providers || typeof MODELS.providers !== 'object') MODELS.providers = {};
          MODELS.providers[name] = next;
          // 编辑默认提供方时删掉了正在用的模型：自动落到第一个，避免留下一个无效默认。
          let defaultChanged = false;
          if (MODELS.default?.provider === name && !models.some((model) => model.id === MODELS.default.model)) {
            MODELS.default = { provider: name, model: models[0].id };
            defaultChanged = true;
          }
          writeJson(path.join(ROOT, 'models.json'), MODELS);
          invalidateCaches();
          // 新端点的思考档位用 /models 的实时声明补齐；不阻塞保存，失败就沿用静态表。
          refreshModelCapabilities().catch(() => {});
          sendJson(res, 200, { provider: modelConfigs()[name], name, default: MODELS.default, defaultChanged });
        } catch (error) {
          sendJson(res, 400, { error: String(error?.message ?? error) });
        }
        return true;
      }

      if (req.method === 'DELETE' && parts[2] === 'providers' && parts[3]) {
        const name = parts[3];
        if (!MODELS.providers?.[name]) { sendJson(res, 404, { error: '没有这个提供方' }); return true; }
        if (MODELS.default?.provider === name) {
          sendJson(res, 400, { error: '这是全局默认模型的提供方，先把默认模型换到别的提供方' });
          return true;
        }
        const users = providerUsers(name);
        if (users.length > 0) {
          sendJson(res, 400, { error: `还有 ${users.length} 个委员在用：${users.slice(0, 5).join('、')}${users.length > 5 ? '…' : ''}` });
          return true;
        }
        delete MODELS.providers[name];
        writeJson(path.join(ROOT, 'models.json'), MODELS);
        const liveFile = path.join(ROOT, 'data', 'models-live.json');
        const live = readJson(liveFile, null);
        if (live && typeof live === 'object') { delete live[name]; writeJson(liveFile, live); }
        invalidateCaches();
        sendJson(res, 200, { ok: true });
        return true;
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/uploads') {
      // 附件：不限于图片。前端把 dataURL 发上来，存到 data/uploads/<id>.<ext>。
      const body = await readBody(req, UPLOAD_BODY_LIMIT);
      if (body?.__tooLarge) {
        sendJson(res, 413, { error: `附件太大：面板一次最多收 ${Math.round(UPLOAD_BODY_LIMIT / MB)}MB（改环境变量 MY_AGENT_MAX_UPLOAD_MB 可调），这次没存下来` });
        return true;
      }
      const match = /^data:([A-Za-z0-9.+/-]+);base64,([A-Za-z0-9+/=]+)$/.exec(String(body?.dataUrl ?? ''));
      if (!match) { sendJson(res, 400, { error: '附件的 dataURL 格式不对' }); return true; }
      const mime = match[1];
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length === 0) { sendJson(res, 400, { error: '附件是空的' }); return true; }

      const EXT = {
        'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
        'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv',
        'application/json': 'json', 'application/zip': 'zip',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
        'application/msword': 'doc', 'application/vnd.ms-excel': 'xls',
      };
      const rawName = String(body?.name ?? 'attachment');
      const fromName = /\.([A-Za-z0-9]{1,8})$/.exec(rawName)?.[1]?.toLowerCase();
      const ext = (EXT[mime] ?? fromName ?? 'bin').replace(/[^a-z0-9]/g, '');

      const dir = path.join(DATA, 'uploads');
      fs.mkdirSync(dir, { recursive: true });
      const stored = `${id('file')}.${ext}`;
      fs.writeFileSync(path.join(dir, stored), buffer);

      // 能不能提取文字：上传成功不等于模型读得到，把结果一起告诉前端。
      const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'json', 'jsonl', 'log', 'yml', 'yaml', 'xml', 'html', 'htm', 'ini', 'toml', 'js', 'ts', 'mjs', 'cjs', 'py', 'css', 'sh', 'bat', 'ps1']);
      const OFFICE_EXT = new Set(['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt']);
      let extractable = TEXT_EXT.has(ext);
      let note = '';
      if (OFFICE_EXT.has(ext)) note = '这种 Office 格式目前不能提取文字，模型看不到内容';
      // PDF 顺手转一份文本：委员只有文本通道，不转就只能回「读不了」。
      // pdftotext 在 Scoop 的 shims 里；没装或转换失败都不影响上传本身。
      if (mime === 'application/pdf') {
        try {
          // 异步跑：pdftotext 处理大 PDF 可能要十几秒，spawnSync 会把整个面板的事件循环卡住。
          const { stdout } = await execFileP('pdftotext', ['-enc', 'UTF-8', path.join(dir, stored), '-'], {
            encoding: 'utf8', timeout: 20000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
          });
          if (typeof stdout === 'string' && stdout.trim() !== '') {
            fs.writeFileSync(path.join(dir, `${stored}.txt`), stdout, 'utf8');
            extractable = true;
          } else {
            note = 'PDF 没有转出文字（可能是扫描件）';
          }
        } catch {
          note = 'PDF 没转成文字（可能没装 pdftotext，或这是扫描件）';
        }
      }
      sendJson(res, 200, {
        url: `/uploads/${stored}`,
        name: rawName.slice(0, 160),
        type: mime,
        size: buffer.length,
        isImage: /^image\/(png|jpeg|webp|gif)$/.test(mime),
        extractable,
        ...(note ? { note } : {}),
      });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/members') {
      const body = await readBody(req);
      try {
        sendJson(res, 200, { member: memberDetail(createMember(body)) });
      } catch (error) {
        sendJson(res, 400, { error: String(error?.message ?? error) });
      }
      return true;
    }

    if (parts[0] === 'api' && parts[1] === 'skills') {
      if (req.method === 'GET') {
        sendJson(res, 200, { skills: skillsCatalog() });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        const name = String(body.name ?? '').trim();
        if (!name) { sendJson(res, 400, { error: '技能名不能为空' }); return true; }
        const skills = skillsCatalog();
        const skillId = String(body.id ?? '').trim() || id('sk');
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(skillId)) { sendJson(res, 400, { error: '技能 id 不合法' }); return true; }
        const index = skills.findIndex((item) => item.id === skillId);
        const record = {
          id: skillId,
          name: name.slice(0, 80),
          description: String(body.description ?? '').slice(0, 500),
          content: String(body.content ?? ''),
        };
        if (index >= 0) skills[index] = record; else skills.push(record);
        saveSkillsCatalog(skills);
        sendJson(res, 200, { skills });
        return true;
      }
      if (req.method === 'DELETE' && parts[2]) {
        const skillId = parts[2];
        saveSkillsCatalog(skillsCatalog().filter((item) => item.id !== skillId));
        // 从所有委员的勾选里摘掉
        if (fs.existsSync(MEMBERS)) {
          for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const other = readJson(path.join(MEMBERS, entry.name, 'member.json'), null);
            if (!other || !Array.isArray(other.skills) || !other.skills.includes(skillId)) continue;
            other.skills = other.skills.filter((item) => item !== skillId);
            writeJson(path.join(MEMBERS, entry.name, 'member.json'), other);
          }
        }
        invalidateCaches();
        sendJson(res, 200, { skills: skillsCatalog() });
        return true;
      }
      sendJson(res, 405, { error: '不支持这个请求方式' });
      return true;
    }

    if (parts[0] === 'api' && parts[1] === 'mcp') {
      // 每个 MCP 挂上后大概多多少 token：工具定义 + 基础包的 briefing
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'costs') {
        const memberId = url.searchParams.get('memberId') ?? '';
        let context = {};
        if (memberId) {
          try {
            const member = loadMember(memberId);
            context = {
              memberDir: memberDir(member.id),
              writeRoots: member.writeRoots ?? [],
              workspace: member.workshop ?? member.workspace ?? '',
              cwd: member.cwd ?? process.cwd(),
              mcp: member.mcp ?? [],
              root: ROOT,
            };
          } catch { context = {}; }
        }
        sendJson(res, 200, { costs: await mcpCosts(context) });
        return true;
      }
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'test') {
        try { sendJson(res, 200, await testMcp(parts[2])); }
        catch (error) { sendJson(res, 400, { ok: false, error: String(error?.message ?? error) }); }
        return true;
      }
      if (req.method === 'GET' && parts.length === 2) {
        sendJson(res, 200, { mcp: redactMcpCatalog(mcpCatalog()) });
        return true;
      }
      if (req.method === 'POST' && parts.length === 2) {
        const body = await readBody(req);
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(body.name ?? '')) { sendJson(res, 400, { error: 'MCP 名字只能是字母数字下划线中划线，1-32位' }); return true; }
        const config = body.config && typeof body.config === 'object' ? body.config : {};
        // 内核目前只有 stdio 客户端；存一个跑不起来的 http 配置只会让人以为已经接上了。
        if ((config.transport ?? 'stdio') !== 'stdio') {
          sendJson(res, 400, { error: '内核目前只支持 stdio 传输' });
          return true;
        }
        if (typeof config.command !== 'string' || config.command.trim() === '') {
          sendJson(res, 400, { error: 'stdio MCP 需要 command' });
          return true;
        }
        if (config.args !== undefined && !Array.isArray(config.args)) {
          sendJson(res, 400, { error: 'args 必须是数组' });
          return true;
        }
        if (config.env !== undefined && (config.env === null || typeof config.env !== 'object' || Array.isArray(config.env))) {
          sendJson(res, 400, { error: 'env 必须是对象' });
          return true;
        }
        config.transport = 'stdio';
        const catalog = mcpCatalog();
        catalog[body.name] = config;
        writeJson(MCP_FILE, catalog);
        sendJson(res, 200, { mcp: redactMcpCatalog(catalog) });
        return true;
      }
      if (req.method === 'DELETE' && parts.length === 3) {
        const catalog = mcpCatalog();
        delete catalog[parts[2]];
        writeJson(MCP_FILE, catalog);
        // 目录里删掉了，也要从委员的勾选里摘掉；否则提示词里还写着“已接”，实际连不上。
        if (fs.existsSync(MEMBERS)) {
          for (const entry of fs.readdirSync(MEMBERS, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const other = readJson(path.join(MEMBERS, entry.name, 'member.json'), null);
            if (!other || !Array.isArray(other.mcp) || !other.mcp.includes(parts[2])) continue;
            other.mcp = other.mcp.filter((item) => item !== parts[2]);
            writeJson(path.join(MEMBERS, entry.name, 'member.json'), other);
          }
        }
        invalidateCaches();
        sendJson(res, 200, { mcp: redactMcpCatalog(catalog) });
        return true;
      }
    }

    if (parts[0] === 'api' && parts[1] === 'members' && parts[2]) {
      const member = loadMember(parts[2]);
      // 会话 id 会拼进文件路径：只放行我们自己生成的字符，挡住 ..\ 之类的穿越。
      if (parts[3] === 'sessions' && parts[4] && !/^[A-Za-z0-9._-]{1,128}$/.test(parts[4])) {
        sendJson(res, 400, { error: '会话 id 不合法' });
        return true;
      }

      // Goal Discovery / Strategy / Plan：模型工具只能创建/修订/提问/提出/记录；确认、选策略、批准只走这里的用户入口。
      if (parts[3] === 'goals') {
        const goalId = parts[4] ?? '';
        try {
          if (req.method === 'GET' && !goalId) {
            const sessionId = url.searchParams.get('sessionId') ?? '';
            sendJson(res, 200, { goals: listGoals(memberDir(member.id), { sessionId, includeAllSessions: url.searchParams.get('all') === '1' }) });
            return true;
          }
          if (req.method === 'POST' && !goalId) {
            const body = await readBody(req);
            const { sessionId, ...input } = body;
            sendJson(res, 200, { goal: await createGoal({ memberDir: memberDir(member.id), sessionId: String(sessionId ?? ''), input }) });
            return true;
          }
          if (req.method === 'GET' && goalId && parts.length === 5) {
            sendJson(res, 200, { goal: getGoal(memberDir(member.id), goalId) });
            return true;
          }
          if (req.method === 'POST' && goalId && parts[5] === 'confirm' && parts.length === 6) {
            const body = await readBody(req);
            const expectedRevision = body.expectedRevision ?? body.goalRevision ?? body.revision;
            if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') {
              throw new Error('GOAL_EXPECTED_REVISION_REQUIRED:确认 Goal 需要携带用户当时看到的 Goal Revision');
            }
            sendJson(res, 200, { goal: await confirmGoal({ memberDir: memberDir(member.id), goalId, by: 'user', note: body.note ?? '', expectedRevision }) });
            return true;
          }
          if (req.method === 'POST' && goalId && parts[5] === 'restore' && parts.length === 6) {
            const body = await readBody(req);
            sendJson(res, 200, { goal: await restoreGoalRevision({ memberDir: memberDir(member.id), goalId, revision: body.revision, reason: body.reason ?? '' }) });
            return true;
          }
          if (req.method === 'POST' && goalId && parts[5] === 'strategies' && parts[7] === 'select' && parts.length === 8) {
            const body = await readBody(req);
            const expectedRevision = body.expectedRevision ?? body.goalRevision ?? body.revision;
            if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') {
              throw new Error('GOAL_EXPECTED_REVISION_REQUIRED:选择 Strategy 需要携带用户当时看到的 Goal Revision');
            }
            sendJson(res, 200, { goal: await selectStrategy({ memberDir: memberDir(member.id), goalId, strategyId: parts[6], by: 'user', expectedRevision }) });
            return true;
          }
          if (goalId && parts[5] === 'plans' && parts[6] && parts.length === 8 && req.method === 'POST') {
            const planId = parts[6];
            const action = parts[7];
            const body = await readBody(req);
            if (action === 'approve') {
              const expectedRevision = body.expectedRevision ?? body.goalRevision ?? body.goalExpectedRevision;
              const expectedPlanRevision = body.expectedPlanRevision ?? body.planRevision ?? body.planExpectedRevision;
              if (expectedRevision === undefined || expectedRevision === null || expectedRevision === '') {
                throw new Error('GOAL_EXPECTED_REVISION_REQUIRED:批准 Plan 需要携带用户当时看到的 Goal Revision');
              }
              if (expectedPlanRevision === undefined || expectedPlanRevision === null || expectedPlanRevision === '') {
                throw new Error('PLAN_EXPECTED_REVISION_REQUIRED:批准 Plan 需要携带用户当时看到的 Plan Revision');
              }
              sendJson(res, 200, await approvePlan({
                memberDir: memberDir(member.id), goalId, planId, by: 'user', note: body.note ?? '',
                expectedRevision, expectedPlanRevision,
              }));
              return true;
            }
            if (action === 'reject') {
              sendJson(res, 200, await rejectPlan({ memberDir: memberDir(member.id), goalId, planId, by: 'user', reason: body.reason ?? '' }));
              return true;
            }
            if (action === 'checkpoint') {
              sendJson(res, 200, await recordCheckpoint({ memberDir: memberDir(member.id), goalId, planId, note: body.note ?? '', status: body.status ?? '', resultSummary: body.resultSummary ?? '', execution: body.execution ?? null }));
              return true;
            }
            if (action === 'restore') {
              sendJson(res, 200, await restorePlanRevision({ memberDir: memberDir(member.id), goalId, planId, revision: body.revision, reason: body.reason ?? '' }));
              return true;
            }
          }
        } catch (error) {
          sendJson(res, 400, { error: String(error?.message ?? error), code: error?.code ?? undefined });
          return true;
        }
      }

      if (req.method === 'GET' && parts.length === 3) {
        // 聊天页用 ?shell=1：只拿身份、模型与会话，不读 persona/skills/inbox 全文。
        sendJson(res, 200, url.searchParams.get('shell') === '1' ? memberShell(member) : memberDetail(member));
        return true;
      }

      if (req.method === 'GET' && parts[3] === 'status' && parts.length === 4) {
        sendJson(res, 200, { status: memberStatus(member), executionEnvironment: memberSummary(member).executionEnvironment });
        return true;
      }

      // 四档权限（受限制/可执行/用户/管理员）对所有中央委员生效；切换需要明确确认；启动失败保持原档位。
      if (parts[3] === 'permissions' && req.method === 'POST') {
        const body = await readBody(req);
        const { running } = await import('./runtime.mjs');
        if ([...running].some((item) => item.startsWith(`${member.id}/`))) {
          sendJson(res, 409, { error: '这个委员还有活动任务；请先完成任务、取消或保存恢复状态后再切换权限档位', code: 'MEMBER_BUSY' });
          return true;
        }
        try {
          if (body.action === 'restart') {
            if (permissionLevelOf(member) !== 'admin') throw new Error('PERMISSION_NOT_ADMIN');
            if (body.confirm !== true) throw new Error('PERMISSION_CHANGE_CONFIRM_REQUIRED:重启管理员提升环境需要确认（会触发 UAC）');
            const started = await startElevatedWorker({ memberDir: memberDir(member.id), root: ROOT, workerPath: path.join(CODE_ROOT, 'kernel', 'elevated-worker.mjs') });
            sendJson(res, 200, { ok: true, permissionLevel: 'admin', environment: { state: 'running', pid: started.pid, port: started.port, startedAt: started.startedAt }, member: memberDetail(loadMember(member.id)) });
            return true;
          }
          const next = String(body.permissionLevel ?? '').trim();
          const result = await switchMemberPermission({
            member, memberDir: memberDir(member.id), root: ROOT, permissionLevel: next, confirm: body.confirm === true, workerPath: path.join(CODE_ROOT, 'kernel', 'elevated-worker.mjs'), nodePath: process.execPath,
          });
          if (result.changed) {
            saveMember(member);
            resetMemberHost(member.id);
          }
          const fresh = loadMember(member.id);
          sendJson(res, 200, { ok: true, ...result, member: memberDetail(fresh) });
        } catch (error) {
          const code = /^([A-Z0-9_]+):/.exec(String(error?.message ?? ''))?.[1] ?? undefined;
          sendJson(res, 400, { error: String(error?.message ?? error), code });
        }
        return true;
      }

      if (req.method === 'DELETE' && parts.length === 3) {
        // 有会话在跑时拒绝
        const { running } = await import('./runtime.mjs');
        if ([...running].some((item) => item.startsWith(`${member.id}/`))) {
          sendJson(res, 409, { error: '这个委员还有会话在跑，先等它结束' });
          return true;
        }
        fs.rmSync(memberDir(member.id), { recursive: true, force: true });
        invalidateCaches();
        sendJson(res, 200, { ok: true });
        return true;
      }

      // 名字与简介各改各的：前端「改简介」只发 tagline，以前这里无条件要求 name，
      // 导致「改简介」必然报「名字不能为空」（2026-12-18 面板实测复现）。
      // 现在两者至少给一个即可；给了 name 才校验它非空。
      if (req.method === 'POST' && parts[3] === 'name') {
        const body = await readBody(req);
        const wantsName = body.name !== undefined;
        const wantsTagline = body.tagline !== undefined;
        if (!wantsName && !wantsTagline) { sendJson(res, 400, { error: '没有要改的内容' }); return true; }
        if (wantsName) {
          const name = String(body.name ?? '').trim();
          if (!name) { sendJson(res, 400, { error: '名字不能为空' }); return true; }
          member.name = name.slice(0, 40);
        }
        if (wantsTagline) member.tagline = String(body.tagline).slice(0, 60);
        saveMember(member);
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (req.method === 'GET' && parts[3] === 'export') {
        sendJson(res, 200, {
          member: redactMemberExecutionContexts(member),
          persona: readText(path.join(memberDir(member.id), 'persona.md')),
          core: readText(path.join(memberDir(member.id), 'memory/core.md')),
          inbox: readInbox(member.id, 1000),
          sessions: member.sessions.map((session) => ({ ...sessionReadView(member.id, session), transcript: readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER) })),
        });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts.length === 4) {
        const body = await readBody(req);
        try {
          const session = createSession(member, body.title, body.executionContext ? { executionContext: body.executionContext, baseDir: member.cwd || process.cwd() } : {});
          sendJson(res, 200, { session: session?.executionContext ? { ...session, executionContext: redactExecutionContext(session.executionContext) } : session });
        } catch (error) {
          sendJson(res, 400, { error: String(error?.message ?? error) });
        }
        return true;
      }

      // 任务级执行上下文：用户显式把本次会话映射到工作区/cwd/资源/环境变量；不修改委员身份或写根。
      if (parts[3] === 'sessions' && parts[4] && parts[5] === 'execution-context' && parts.length === 6) {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        if (req.method === 'GET') {
          sendJson(res, 200, {
            sessionId: session.id,
            executionContext: redactExecutionContext(session.executionContext),
            legacyWorkspaceFields: legacyWorkspaceFields(member),
            authorizedWorkspaces: authorizedWorkspaces(member),
            workspaceMode: member.workspaceMode ?? null,
          });
          return true;
        }
        if (req.method === 'POST' || req.method === 'PUT') {
          const body = await readBody(req);
          try {
            const executionContext = setSessionExecutionContext(member, session.id, body, { baseDir: member.cwd || process.cwd() });
            saveMember(member);
            sendJson(res, 200, { sessionId: session.id, executionContext: redactExecutionContext(executionContext), legacyWorkspaceFields: legacyWorkspaceFields(member) });
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message ?? error) });
          }
          return true;
        }
        sendJson(res, 405, { error: '不支持这个请求方式' });
        return true;
      }

      if (req.method === 'GET' && parts[3] === 'sessions' && parts[5] === 'export') {
        const format = url.searchParams.get('format') ?? 'md';
        if (format === 'json') {
          const session = member.sessions.find((item) => item.id === parts[4]) ?? null;
          const safeSession = session?.executionContext ? { ...session, executionContext: redactExecutionContext(session.executionContext) } : session;
          const data = { session: safeSession, transcript: readTranscript(member.id, parts[4], Number.MAX_SAFE_INTEGER) };
          sendJson(res, 200, data);
          return true;
        }
        const text = exportSessionMarkdown(member.id, parts[4]);
        const filename = encodeURIComponent(`${member.name}-${parts[4]}.md`);
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename*=UTF-8''${filename}`,
        });
        res.end(text);
        return true;
      }

      if (req.method === 'GET' && parts[3] === 'sessions' && parts[4] && parts[5] === 'events') {
        // 已完成/进行中的事件记录（带 seq）：刷新或断线后可从这里按 afterSeq 续传。
        const session = member.sessions.find((s) => s.id === parts[4]) ?? null;
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const afterSeqNum = Number(url.searchParams.get('afterSeq') ?? '0');
        const afterSeq = Number.isFinite(afterSeqNum) && afterSeqNum > 0 ? Math.trunc(afterSeqNum) : 0;
        const journal = reconcileJournal({ memberDir: memberDir(member.id), sessionId: session.id, running: isRunning(member.id, session.id) });
        const events = replayTurnEvents({ memberId: member.id, memberDir: memberDir(member.id), sessionId: session.id, afterSeq });
        sendJson(res, 200, { sessionId: session.id, afterSeq, events, journal });
        return true;
      }

      // Prompt 诊断：只返回结构摘要（section 名/来源/长度/估算 token/指纹），不返回正文、不含密钥。
      if (req.method === 'GET' && parts[3] === 'sessions' && parts[4] && parts[5] === 'prompt-diagnostics') {
        const session = member.sessions.find((s) => s.id === parts[4]) ?? null;
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const events = loadEvents(memberDir(member.id), session.id).filter((event) => event.type === 'prompt/structure');
        const last = events.length ? events[events.length - 1] : null;
        sendJson(res, 200, {
          sessionId: session.id,
          count: events.length,
          structure: last ? {
            at: last.at ?? null,
            sections: last.sections ?? [],
            totalChars: last.totalChars ?? null,
            totalTokens: last.totalTokens ?? null,
            tokenSource: last.tokenSource ?? 'estimate',
            fingerprint: last.fingerprint ?? null,
            rulesFiles: last.rulesFiles ?? [],
            rulesErrors: last.rulesErrors ?? [],
            skills: last.skills ?? [],
            mcpServices: last.mcpServices ?? [],
            memoryPrefetched: Boolean(last.memoryPrefetched),
            handoffLoaded: Boolean(last.handoffLoaded),
            goals: last.goals ?? 0,
            researchPlan: last.researchPlan ?? null,
          } : null,
        });
        return true;
      }

      /* ---------------- 上下文管理（内嵌 Context Manager） ---------------- */
      // 原文（kernel/<sid>.jsonl）只读不改写；压缩块/保护/版本在 kernel/context/<sid>.json。
      // 写操作一律在会话运行中拒绝（不在模型请求进行中改写活动上下文）。
      if (parts[3] === 'sessions' && parts[4] && parts[5] === 'context') {
        const session = member.sessions.find((s) => s.id === parts[4]) ?? null;
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const dir = memberDir(member.id);
        const action = parts[6] ?? '';
        const running = isRunning(member.id, session.id);
        // 会话行：上下文操作针对当前活动行（编辑/截断/分支后活动历史变了）。
        let activeLine = null;
        try { activeLine = loadActiveLine(dir, session.id); } catch { activeLine = null; }
        const contextLineId = activeLine?.lineId ?? 'main';
        const contextMessages = activeLine?.messages ?? null;
        const llmOf = () => { try { return loadModel(member); } catch { return {}; } };
        const translateError = (error) => {
          const code = error instanceof ContextError ? error.code : 'CONTEXT_ERROR';
          const text = String(error?.message ?? error);
          const message = error instanceof ContextError ? (text.slice(text.indexOf(': ') + 2) || text) : text;
          return { error: message, code, ...(error?.details ? { details: error.details } : {}) };
        };

        if (req.method === 'GET' && action === '') {
          let model = null;
          let modelError = '';
          try { model = loadModel(member); } catch (error) { modelError = String(error?.message ?? error); }
          const branchId = url.searchParams.get('branchId') || contextLineId;
          const data = inspectContext({ memberDir: dir, sessionId: session.id, llm: model ?? {}, branchId, messages: contextMessages });
          sendJson(res, 200, { ...data, running, model: model ? { model: model.model, provider: member.model?.provider ?? null, contextWindow: model.contextWindow ?? null } : null, modelError: modelError || undefined });
          return true;
        }

        if (req.method === 'GET' && action === 'messages') {
          const messages = contextMessages ?? loadCanonicalMessages(dir, session.id);
          const state = inspectContext({ memberDir: dir, sessionId: session.id, llm: llmOf(), branchId: contextLineId, messages });
          const pins = new Set(state.pins ?? []);
          const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 200)));
          const list = messages.slice(-limit).map((message, offset) => {
            const index = Math.max(0, messages.length - Math.min(limit, messages.length)) + offset;
            let text = typeof message.content === 'string' ? message.content
              : (Array.isArray(message.tool_calls) ? message.tool_calls.map((call) => call?.function?.name ?? '').filter(Boolean).join('、') : JSON.stringify(message.content ?? ''));
            text = String(text ?? '').replace(/\s+/g, ' ').trim();
            const id = idOfMessage(messages, index);
            return {
              id,
              index,
              role: message.role,
              pinned: pins.has(id),
              tokens: estimateMessagesTokens([message]),
              preview: text.slice(0, 120),
            };
          });
          sendJson(res, 200, { sessionId: session.id, total: messages.length, messages: list, running });
          return true;
        }

        if (req.method !== 'POST') { sendJson(res, 405, { error: '不支持这个请求方式' }); return true; }
        const body = await readBody(req);

        if (action === 'repair') {
          // 显式修复损坏的 Context State：原文件复制成独立备份，再写入空状态（唯一允许覆盖损坏文件的路径）。
          if (running) { sendJson(res, 409, { error: '会话正在运行：等这一轮结束再修复上下文状态', code: 'SESSION_RUNNING' }); return true; }
          try {
            const result = await repairContextState(dir, session.id);
            if (result.repaired) appendEvent(dir, session.id, { type: 'context/repaired', backup: result.backup });
            sendJson(res, 200, { ...result, inspect: inspectContext({ memberDir: dir, sessionId: session.id, llm: llmOf(), branchId: contextLineId, messages: contextMessages }) });
          } catch (error) {
            sendJson(res, error instanceof ContextError ? 400 : 500, translateError(error));
          }
          return true;
        }

        if (action === 'preview') {
          try {
            const result = previewCompact({
              memberDir: dir, sessionId: session.id, llm: llmOf(),
              options: {
                fromId: body.fromId ? String(body.fromId) : undefined,
                toId: body.toId ? String(body.toId) : undefined,
                force: body.force === true,
                branchId: body.branchId ? String(body.branchId) : contextLineId,
                messages: contextMessages,
              },
            });
            sendJson(res, 200, { ...result, running });
          } catch (error) {
            sendJson(res, error instanceof ContextError ? 400 : 500, translateError(error));
          }
          return true;
        }

        if (action === 'compact') {
          if (running) {
            sendJson(res, 409, { error: '会话正在运行：等这一轮结束再压缩，不会在模型请求进行中改写活动上下文', code: 'SESSION_RUNNING' });
            return true;
          }
          let llm;
          let summaryLlm;
          try {
            llm = loadModel(member);
            // 压缩摘要固定 Gateway workbuddy/hy4flash-free（唯一思考档位 high），不跟会话选择模型/反代内核/提供方走。
            summaryLlm = loadModel({ model: { ...AUX_MODEL } });
          } catch (error) {
            sendJson(res, 400, { error: `压缩需要固定摘要模型配置（Gateway workbuddy/hy4flash-free）：${error?.message ?? error}`, code: 'MODEL_UNAVAILABLE' });
            return true;
          }
          const previewOnly = body.previewOnly === true;
          const hasRange = Boolean((body.fromId && body.toId));
          try {
            const result = await compactNow({
              memberDir: dir, sessionId: session.id, llm, summaryLlm,
              options: {
                fromId: hasRange ? String(body.fromId) : undefined,
                toId: hasRange ? String(body.toId) : undefined,
                force: hasRange ? true : body.force === true,
                previewOnly,
                trigger: previewOnly ? 'preview' : (hasRange ? 'range' : 'manual'),
                branchId: body.branchId ? String(body.branchId) : contextLineId,
                messages: contextMessages,
              },
            });
            if (result.ok && !previewOnly && result.block) {
              appendEvent(dir, session.id, {
                type: 'context/compacted', blockId: result.block.blockId,
                fromId: result.block.fromId, toId: result.block.toId,
                messageCount: result.block.messageCount,
                tokensBefore: result.block.tokensBefore, tokensAfter: result.block.tokensAfter,
                trigger: hasRange ? 'range' : 'manual', model: llm.model,
              });
              result.inspect = inspectContext({ memberDir: dir, sessionId: session.id, llm });
            }
            sendJson(res, result.ok ? 200 : 400, result);
          } catch (error) {
            sendJson(res, error instanceof ContextError ? 409 : 500, translateError(error));
          }
          return true;
        }

        if (['restore', 'undo', 'pin', 'unpin', 'source', 'search', 'quality'].includes(action)) {
          try {
            if (action === 'source' || action === 'search' || action === 'quality') {
              if (action === 'source') {
                sendJson(res, 200, blockSourceMessages({ memberDir: dir, sessionId: session.id, blockId: String(body.blockId ?? '') }));
              } else if (action === 'quality') {
                sendJson(res, 200, evaluateBlockCompression({ memberDir: dir, sessionId: session.id, blockId: String(body.blockId ?? '') }));
              } else {
                sendJson(res, 200, { ...searchContext({ memberDir: dir, sessionId: session.id, query: String(body.query ?? ''), limit: 30 }), sessionId: session.id });
              }
              return true;
            }
            if (running) {
              sendJson(res, 409, { error: '会话正在运行：等这一轮结束再修改活动上下文', code: 'SESSION_RUNNING' });
              return true;
            }
            const branchId = body.branchId ? String(body.branchId) : contextLineId;
            let result;
            if (action === 'restore') {
              result = await restoreBlock({ memberDir: dir, sessionId: session.id, blockId: String(body.blockId ?? ''), branchId });
              if (result.ok) appendEvent(dir, session.id, { type: 'context/restored', blockId: result.block.blockId, restored: result.restored, branchId: result.block.branchId ?? 'main' });
            } else if (action === 'undo') {
              result = await undoLast({ memberDir: dir, sessionId: session.id, branchId });
              if (result.ok) appendEvent(dir, session.id, { type: 'context/undone', undoneAction: result.undoneAction ?? null, undoneBlockId: result.undoneBlockId ?? null, branchId: result.branchId ?? 'main' });
            } else if (action === 'pin') {
              result = await pinMessage({ memberDir: dir, sessionId: session.id, messageId: String(body.messageId ?? ''), branchId });
              if (result.ok) appendEvent(dir, session.id, { type: 'context/pinned', messageId: String(body.messageId ?? ''), branchId: result.branchId ?? 'main' });
            } else {
              result = await unpinMessage({ memberDir: dir, sessionId: session.id, messageId: String(body.messageId ?? ''), branchId });
              if (result.ok) appendEvent(dir, session.id, { type: 'context/unpinned', messageId: String(body.messageId ?? ''), branchId: result.branchId ?? 'main' });
            }
            result.ok = result.ok !== false;
            if (result.ok) result.inspect = inspectContext({ memberDir: dir, sessionId: session.id, llm: llmOf(), branchId, messages: contextMessages });
            sendJson(res, result.ok ? 200 : 400, result);
          } catch (error) {
            sendJson(res, error instanceof ContextError ? 400 : 500, translateError(error));
          }
          return true;
        }

        sendJson(res, 404, { error: `未知的上下文操作：${action}` });
        return true;
      }

      if (req.method === 'GET' && parts[3] === 'sessions' && parts[4] && parts.length === 5) {
        const session = member.sessions.find((s) => s.id === parts[4]) ?? null;
        // 打开会话就等于读过：不能再让「未读」点一直挂着。
        if (session?.unread) { session.unread = false; saveMember(member); }
        // Turn Journal：日志还写着 running 但这里已经没有进程在跑（Host 被重启/强杀）→ 判 interrupted。
        const journal = reconcileJournal({ memberDir: memberDir(member.id), sessionId: parts[4], running: isRunning(member.id, parts[4]) });
        const view = session ? sessionReadView(member.id, session) : null;
        // running 以服务端实时状态为准：前端刷新后靠它决定「是否接上被动实时/给停止入口」。
        const sessionView = view
          ? { ...(view.executionContext ? { ...view, executionContext: redactExecutionContext(view.executionContext) } : view), running: isRunning(member.id, parts[4]), queued: isQueued(member.id, parts[4]) }
          : view;
        sendJson(res, 200, {
          transcript: readTranscript(member.id, parts[4]),
          session: sessionView,
          journal,
        });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[5] === 'read') {
        const session = member.sessions.find((s) => s.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        if (session.unread) { session.unread = false; saveMember(member); }
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (req.method === 'PATCH' && parts[3] === 'sessions' && parts[4]) {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const body = await readBody(req);
        if (body.title !== undefined) {
          const title = String(body.title).trim().slice(0, 80);
          if (title === '') { sendJson(res, 400, { error: '标题不能为空' }); return true; }
          // 用户手动改名：锁定，自动命名不再覆盖（除非用户显式解锁或点「重新生成标题」）。
          session.title = title;
          session.titleSource = 'manual';
          session.titleStatus = 'locked';
          session.titleLocked = true;
        }
        if (body.titleLocked === false) {
          session.titleLocked = false;
          if (session.titleStatus === 'locked') session.titleStatus = 'none';
        }
        if (body.archived !== undefined) {
          const { running } = await import('./runtime.mjs');
          if (body.archived && running.has(`${member.id}/${parts[4]}`)) { sendJson(res, 409, { error: '这个会话正在跑，先停止或等它结束' }); return true; }
          session.archived = !!body.archived;
        }
        saveMember(member);
        sendJson(res, 200, { session: sessionReadView(member.id, session) });
        return true;
      }

      // 用户主动「重新生成标题」：用当前模型从首条用户消息 + 首条回答重新生成；不受锁定限制。
      if (req.method === 'POST' && parts[3] === 'sessions' && parts[4] && parts[5] === 'title' && parts[6] === 'regenerate') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const transcript = readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
        const firstUser = transcript.find((item) => item?.role === 'user') ?? null;
        const firstAnswer = transcript.find((item) => item?.role === 'assistant' && String(item?.text ?? '').trim() !== '') ?? null;
        const userText = String(firstUser?.text ?? '').trim();
        const answer = String(firstAnswer?.text ?? '').trim();
        if (userText === '' && answer === '') { sendJson(res, 400, { error: '会话还没有内容，无法生成标题' }); return true; }
        try {
          const result = await regenerateTitle({
            member, sessionId: session.id, userText, answer,
            attachments: Array.isArray(firstUser?.attachments) ? firstUser.attachments : [],
          });
          const checked = validateTitleText(result?.title);
          if (!result?.ok || !checked.ok) {
            const reason = result?.error || checked.error || result?.reason || 'failed';
            sendJson(res, 400, { error: `标题生成失败：${reason}`, code: 'TITLE_GENERATE_FAILED' });
            return true;
          }
          const fresh = loadMember(member.id);
          const saved = (fresh.sessions ?? []).find((item) => item.id === session.id) ?? result.session;
          sendJson(res, 200, { ok: true, title: checked.title, session: saved });
        } catch (error) {
          sendJson(res, 400, { error: String(error?.message ?? error), code: 'TITLE_GENERATE_FAILED' });
        }
        return true;
      }

      // 只有 /api/members/:id/sessions/:sid（parts.length === 5）才是「删会话」。
      // 以前没查长度，DELETE …/sessions/:sid/queue/:itemId 会先命中这里：跑着报 409、不在跑时误删整个会话。
      if (req.method === 'DELETE' && parts[3] === 'sessions' && parts.length === 5 && parts[4]) {
        const { running } = await import('./runtime.mjs');
        if (running.has(`${member.id}/${parts[4]}`)) { sendJson(res, 409, { error: '这个会话正在跑' }); return true; }
        member.sessions = member.sessions.filter((item) => item.id !== parts[4]);
        saveMember(member);
        try { fs.rmSync(sessionFile(member.id, parts[4]), { force: true }); } catch {}
        removeKernelHistory(member.id, parts[4]);
        try { fs.rmSync(path.join(memberDir(member.id), 'turns', `${parts[4]}.journal.json`), { force: true }); } catch {}
        try { fs.rmSync(path.join(memberDir(member.id), 'events', `${parts[4]}.jsonl`), { force: true }); } catch {}
        sendJson(res, 200, { ok: true });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[5] === 'clear') {
        const { running } = await import('./runtime.mjs');
        if (running.has(`${member.id}/${parts[4]}`)) { sendJson(res, 409, { error: '这个会话正在跑，先停止或等它结束' }); return true; }
        const session = member.sessions.find((s) => s.id === parts[4]);
        if (session?.unread) { session.unread = false; saveMember(member); }
        writeText(sessionFile(member.id, parts[4]), '');
        removeKernelHistory(member.id, parts[4]);
        try { fs.rmSync(path.join(memberDir(member.id), 'turns', `${parts[4]}.journal.json`), { force: true }); } catch {}
        try { fs.rmSync(path.join(memberDir(member.id), 'events', `${parts[4]}.jsonl`), { force: true }); } catch {}
        sendJson(res, 200, { ok: true });
        return true;
      }

      /* ---------------- Phase 5：Run / Interruption / Approval / Resume / Child Run API ---------------- */
      if (parts[3] === 'sessions' && parts[4] && parts[5] === 'runs') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        const dir = memberDir(member.id);
        if (req.method === 'GET' && parts.length === 6) {
          if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
          const tree = runTreeForSession(dir, session.id);
          sendJson(res, 200, { sessionId: session.id, runs: tree.roots.map(runPanelSummary), diagnostics: tree.diagnostics });
          return true;
        }
        if (req.method === 'GET' && parts[6] && parts.length === 7) {
          const targetRunId = decodeURIComponent(parts[6]);
          const tree = runTreeForSession(dir, session?.id ?? parts[4]);
          const node = tree.all.find((item) => item.runId === targetRunId);
          if (!node) { sendJson(res, 404, { error: 'Run 不存在', code: 'RUN_NOT_FOUND' }); return true; }
          sendJson(res, 200, { sessionId: parts[4], run: runPanelSummary(node), trace: { spans: node.spans, timeline: node.timeline, unifiedTrace: node.unifiedTrace ?? null }, tree: node });
          return true;
        }
        if (req.method === 'POST' && parts[6] && parts[7] === 'cancel' && parts.length === 8) {
          const body = await readBody(req);
          const targetRunId = decodeURIComponent(parts[6]);
          const tree = runTreeForSession(dir, parts[4]);
          const node = tree.all.find((item) => item.runId === targetRunId);
          if (!node) { sendJson(res, 404, { error: 'Run 不存在', code: 'RUN_NOT_FOUND' }); return true; }
          const accepted = sendMemberHostControl(member, { action: 'cancel_run', sessionId: node.sessionId, runId: node.runId, reason: String(body.reason ?? 'cancelled') });
          sendJson(res, 200, { ok: true, accepted, runId: node.runId, sessionId: node.sessionId });
          return true;
        }
        if (req.method === 'POST' && parts[6] && parts[7] === 'children' && parts[8] && parts[9] === 'cancel' && parts.length === 10) {
          const body = await readBody(req);
          const targetRunId = decodeURIComponent(parts[6]);
          const childRequestId = decodeURIComponent(parts[8]);
          const tree = runTreeForSession(dir, parts[4]);
          const node = tree.all.find((item) => item.runId === targetRunId);
          if (!node) { sendJson(res, 404, { error: 'Run 不存在', code: 'RUN_NOT_FOUND' }); return true; }
          const childReq = node.childRequests.find((item) => item.requestId === childRequestId);
          if (!childReq) { sendJson(res, 404, { error: 'ChildRunRequest 不存在', code: 'CHILD_REQUEST_NOT_FOUND' }); return true; }
          const accepted = sendMemberHostControl(member, { action: 'cancel_child', sessionId: node.sessionId, runId: node.runId, childRequestId, reason: String(body.reason ?? 'child_cancelled') });
          sendJson(res, 200, { ok: true, accepted, runId: node.runId, childRequestId });
          return true;
        }
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[4] && parts[5] === 'approvals' && parts[6] && parts[7] === 'decision' && parts.length === 8) {
        const dir = memberDir(member.id);
        const approvalId = decodeURIComponent(parts[6]);
        const tree = runTreeForSession(dir, parts[4]);
        let node = null; let approval = null;
        for (const item of tree.all) {
          const found = item.approvals.find((a) => a.approvalId === approvalId);
          if (found) { node = item; approval = found; break; }
        }
        if (!node || !approval) { sendJson(res, 404, { error: 'Approval 不存在', code: 'APPROVAL_NOT_FOUND' }); return true; }
        const body = await readBody(req);
        const decision = String(body.decision ?? '');
        if (!['approved', 'denied'].includes(decision)) { sendJson(res, 400, { error: 'decision 必须是 approved 或 denied', code: 'APPROVAL_DECISION_INVALID' }); return true; }
        try {
          const decided = await decideApproval({
            memberDir: dir, sessionId: node.sessionId, runId: node.runId, approvalId,
            decision, decidedBy: trustedActor(req), note: String(body.note ?? ''),
          });
          const interruption = node.interruptions.find((item) => item.kind === 'approval' && item.payload?.approvalId === approvalId)
            ?? node.interruptions.find((item) => item.kind === 'approval') ?? null;
          let resolved = null;
          if (interruption) {
            resolved = await resolveRunInterruption({
              memberDir: dir, sessionId: node.sessionId, runId: node.runId,
              interruptionId: interruption.interruptionId,
              resolution: { approvalId, decision },
              source: 'approval',
              idempotencyKey: String(body.idempotencyKey ?? `approval:${approvalId}:${decision}`),
            });
          }
          const woke = wakeMemberHost(member);
          sendJson(res, 200, { ok: true, approval: decided.approval, duplicate: decided.duplicate === true, resumeRequest: resolved?.resumeRequest ?? null, accepted: woke });
        } catch (error) {
          const code = error?.code ?? /^([A-Z0-9_]+):/.exec(String(error?.message ?? ''))?.[1] ?? 'APPROVAL_FAILED';
          sendJson(res, ['APPROVAL_ALREADY_DECIDED', 'APPROVAL_NO_LONGER_APPLICABLE', 'APPROVAL_STALE', 'RUN_TERMINAL'].includes(code) ? 409 : 400, { error: String(error?.message ?? error), code });
        }
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[4] && parts[5] === 'interruptions' && parts[6] && parts[7] === 'resolve' && parts.length === 8) {
        const dir = memberDir(member.id);
        const interruptionId = decodeURIComponent(parts[6]);
        const tree = runTreeForSession(dir, parts[4]);
        let node = null; let interruption = null;
        for (const item of tree.all) {
          const found = item.interruptions.find((i) => i.interruptionId === interruptionId);
          if (found) { node = item; interruption = found; break; }
        }
        if (!node || !interruption) { sendJson(res, 404, { error: 'Interruption 不存在', code: 'INTERRUPTION_NOT_FOUND' }); return true; }
        if (interruption.kind === 'approval') { sendJson(res, 400, { error: '审批等待请使用审批决策接口', code: 'USE_APPROVAL_API' }); return true; }
        const body = await readBody(req);
        const resolution = body.resolution && typeof body.resolution === 'object' && !Array.isArray(body.resolution) ? body.resolution : {};
        const source = String(body.source ?? 'user');
        if (interruption.kind === 'outcome_reconciliation') {
          if (!(source === 'manual_reconciliation' && resolution.verified === true)) {
            sendJson(res, 400, { error: 'outcome_reconciliation 必须显式人工核实（source=manual_reconciliation 且 resolution.verified=true）', code: 'OUTCOME_RECONCILIATION_REQUIRES_MANUAL_VERIFICATION' });
            return true;
          }
          // 人工核实必须表达真实结果，服务端不接受缺省或前端预设的失败值。
          // outcome_unknown 表示"仍无法确认"：保留阻断、不伪造成功/失败，也不重派发。
          if (!['succeeded', 'failed_confirmed', 'outcome_unknown'].includes(String(resolution.outcome ?? ''))) {
            sendJson(res, 400, { error: 'outcome_reconciliation 必须显式给出 outcome=succeeded / failed_confirmed / outcome_unknown（由人工判断，服务端不预设失败）', code: 'OUTCOME_RECONCILIATION_OUTCOME_REQUIRED' });
            return true;
          }
        }
        try {
          const resolved = await resolveRunInterruption({
            memberDir: dir, sessionId: node.sessionId, runId: node.runId,
            interruptionId, resolution, source,
            idempotencyKey: String(body.idempotencyKey ?? `resolve:${interruptionId}:${Date.now().toString(36)}`),
            allowOutcomeReconciliation: interruption.kind === 'outcome_reconciliation' && resolution.verified === true && source === 'manual_reconciliation',
          });
          const woke = wakeMemberHost(member);
          sendJson(res, 200, { ok: true, interruption: resolved.interruption, resumeRequest: resolved.resumeRequest, duplicate: resolved.duplicate === true, accepted: woke });
        } catch (error) {
          const code = error?.code ?? /^([A-Z0-9_]+):/.exec(String(error?.message ?? ''))?.[1] ?? 'RESOLVE_FAILED';
          sendJson(res, ['RUN_TERMINAL', 'RUN_NOT_WAITING', 'INTERRUPTION_ALREADY_RESOLVED', 'INTERRUPTION_TERMINAL', 'RESUME_IDEMPOTENCY_CONFLICT'].includes(code) ? 409 : 400, { error: String(error?.message ?? error), code });
        }
        return true;
      }

      /* ---------------- 单轮 Trace 摘要（只读；来自事件日志 + Turn Journal） ---------------- */
      if (req.method === 'GET' && parts[3] === 'sessions' && parts[4] && parts[5] === 'trace') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const dir = memberDir(member.id);
        const events = lastTurnEvents(readPersistedTurnEvents(dir, session.id, 2000));
        let journal = null;
        try { journal = readJournal(dir, session.id); } catch { journal = null; }
        const runTree = runTreeForSession(dir, session.id);
        sendJson(res, 200, {
          sessionId: session.id, running: isRunning(member.id, session.id), ...buildTrace({ events, journal }),
          runTree: runTree.roots.map(runPanelSummary), runDiagnostics: runTree.diagnostics,
        });
        return true;
      }

      /* ---------------- 会话行：编辑重发 / 删除最近一轮 / 重新生成 / 截断 / 分支 ---------------- */
      if (parts[3] === 'sessions' && parts[4] && parts[5] === 'conversation') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const dir = memberDir(member.id);
        const action = parts[6] ?? '';
        if (req.method === 'GET' && action === '') {
          const state = loadConversation(dir, session.id);
          const canonical = loadCanonicalMessages(dir, session.id);
          sendJson(res, 200, {
            sessionId: session.id,
            activeLineId: state.activeLineId,
            lines: describeLines(state, canonical),
            controls: readControls(dir, session.id, 50),
          });
          return true;
        }
        if (req.method !== 'POST') { sendJson(res, 405, { error: '不支持这个请求方式' }); return true; }
        if (isRunning(member.id, session.id)) { sendJson(res, 409, { error: '会话正在运行：等这一轮结束再做编辑/删除/分支', code: 'SESSION_RUNNING' }); return true; }
        const body = await readBody(req);
        const resolveTarget = () => {
          if (body.fromMessageId) return String(body.fromMessageId);
          if (Number.isInteger(body.transcriptIndex)) {
            const transcript = readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
            let ordinal = 0;
            for (let i = 0; i <= body.transcriptIndex && i < transcript.length; i += 1) if (transcript[i]?.role === 'user') ordinal += 1;
            const active = loadActiveLine(dir, session.id);
            const users = active.messages.filter((message) => message.role === 'user');
            if (ordinal >= 1 && ordinal <= users.length) return users[ordinal - 1]._mid;
          }
          return '';
        };
        const afterLineChange = async (lineId, parentLineId = 'main', forkIndex = null) => {
          try {
            await ensureContextBranch({ memberDir: dir, sessionId: session.id, lineId, parentLineId, forkIndex });
            const active = loadActiveLine(dir, session.id, { lineId });
            await reconcileContextForLine({ memberDir: dir, sessionId: session.id, lineId, messages: active.messages });
            return { ok: true, lineId };
          } catch (error) {
            // Context 分支同步失败不能静默吞掉：写控制日志 + 随响应回传，界面据此提示「会话已改、上下文对齐失败」。
            const message = String(error?.message ?? error).slice(0, 300);
            const code = error?.code ?? 'CONTEXT_SYNC_FAILED';
            appendControl(dir, session.id, { type: 'context_sync_failed', lineId, code, error: message });
            return { ok: false, lineId, code, error: message };
          }
        };
        const indexOfId = (mid) => Number(String(mid).replace(/^m-/, '')) - 1;
        try {
          if (action === 'truncate') {
            const fromMessageId = resolveTarget();
            if (!fromMessageId) { sendJson(res, 400, { error: '缺少要截断到的消息（fromMessageId 或 transcriptIndex）' }); return true; }
            const result = await truncateLine({ memberDir: dir, sessionId: session.id, fromMessageId, reason: String(body.reason ?? 'truncate') });
            // 精确匹配 messageId；匹配不到就不动视图（matched=false），不猜、不按序号比大小。
            const view = truncateTranscriptView(member.id, session.id, { messageId: fromMessageId });
            const contextSync = await afterLineChange(result.lineId);
            sendJson(res, 200, { ok: true, lineId: result.lineId, fromMessageId, removedActive: result.removedActive, remainingActive: result.remainingActive, trimmedDangling: result.trimmedDangling ?? 0, transcript: view, contextSync });
            return true;
          }
          if (action === 'delete-last-turn') {
            const result = await deleteLastTurn({ memberDir: dir, sessionId: session.id });
            // 只删「最后一条用户记录及其之后」。视图里匹配不到 messageId 时退到「最后一条用户记录」，
            // 绝不再按 canonical 序号比大小（旧实现 10 条删一次只剩 3 条）。
            const view = truncateTranscriptView(member.id, session.id, { messageId: result.removedUserMessageId, fallback: 'last-user' });
            const contextSync = await afterLineChange(result.lineId);
            sendJson(res, 200, { ok: true, lineId: result.lineId, removedMessageId: result.removedUserMessageId, removedText: String(result.removedText ?? '').slice(0, 200), transcript: view, contextSync });
            return true;
          }
          if (action === 'regenerate') {
            const active = loadActiveLine(dir, session.id);
            let target = null;
            if (body.fromMessageId) target = active.messages.find((message) => message._mid === String(body.fromMessageId) && message.role === 'user') ?? null;
            if (!target) {
              for (let i = active.messages.length - 1; i >= 0; i -= 1) {
                if (active.messages[i]?.role === 'user') { target = active.messages[i]; break; }
              }
            }
            if (!target) { sendJson(res, 400, { error: '没有可重新生成的用户消息' }); return true; }
            const transcript = readTranscript(member.id, session.id, Number.MAX_SAFE_INTEGER);
            const source = transcript.find((entry) => entry?.role === 'user' && entry.messageId === target._mid) ?? null;
            const text = typeof target.content === 'string' ? target.content : String(source?.text ?? '');
            const attachments = Array.isArray(source?.attachments) ? source.attachments : [];
            const result = await truncateLine({ memberDir: dir, sessionId: session.id, fromMessageId: target._mid, reason: 'regenerate' });
            // 从这条用户消息起整段截掉：响应里带回它的 text 与 attachments，前端据此重发，不会重复。
            const view = truncateTranscriptView(member.id, session.id, { messageId: target._mid });
            const contextSync = await afterLineChange(result.lineId);
            sendJson(res, 200, { ok: true, lineId: result.lineId, text, attachments, fromMessageId: target._mid, transcript: view, contextSync });
            return true;
          }
          if (action === 'branch') {
            const fromMessageId = resolveTarget();
            if (!fromMessageId) { sendJson(res, 400, { error: '缺少分支起点消息（fromMessageId 或 transcriptIndex）' }); return true; }
            const result = await createBranch({ memberDir: dir, sessionId: session.id, fromMessageId, title: String(body.title ?? '') });
            const contextSync = await afterLineChange(result.lineId, result.parentLineId, result.forkIndex);
            sendJson(res, 200, { ok: true, lineId: result.lineId, parentLineId: result.parentLineId, forkMessageId: result.forkMessageId, forkIndex: result.forkIndex, activeLineId: result.lineId, trimmedDangling: result.trimmedDangling ?? 0, contextSync });
            return true;
          }
          if (action === 'switch') {
            const result = await switchLine({ memberDir: dir, sessionId: session.id, lineId: String(body.lineId ?? '') });
            const line = loadConversation(dir, session.id).lines[result.lineId];
            const contextSync = await afterLineChange(result.lineId, line?.parentLineId ?? 'main', line?.forkIndex ?? null);
            sendJson(res, 200, { ok: true, lineId: result.lineId, contextSync });
            return true;
          }
          if (action === 'delete-line') {
            const result = await deleteLine({ memberDir: dir, sessionId: session.id, lineId: String(body.lineId ?? '') });
            const contextSync = await afterLineChange(result.activeLineId);
            sendJson(res, 200, { ok: true, lineId: result.lineId, activeLineId: result.activeLineId, reparented: result.reparented ?? [], contextSync });
            return true;
          }
          sendJson(res, 404, { error: `未知的会话操作：${action}` });
        } catch (error) {
          const code = error?.code ?? 'CONVERSATION_ERROR';
          const status = ['MESSAGE_NOT_IN_ACTIVE_LINE', 'LINE_NOT_FOUND', 'NO_TURN_TO_DELETE', 'LINE_MAIN_PROTECTED'].includes(code)
            ? 400
            : (['CONVERSATION_CORRUPT', 'CONVERSATION_LOCKED'].includes(code) ? 409 : 500);
          sendJson(res, status, { error: String(error?.message ?? error), code });
        }
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[5] === 'fork') {
        // 复制成新会话：原会话文件不动，分支里带着完整历史，适合换模型再试一遍
        const body = await readBody(req);
        const session = forkSession(member, parts[4], String(body.title ?? ''));
        sendJson(res, 200, { session });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[5] === 'stop') {
        sendJson(res, 200, stopSession(member.id, parts[4]));
        return true;
      }

      // 研究规划：会话模式，所有中央委员都可用。
      if (parts[3] === 'sessions' && parts[4] && parts[5] === 'research-plan') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        if (req.method === 'GET') {
          const state = normalizeResearchPlan(session.researchPlan);
          sendJson(res, 200, { researchPlan: { ...state, label: RESEARCH_PLAN_STATE_LABELS[state.status] ?? state.status }, allowed: true });
          return true;
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const action = String(body.action ?? '');
          if (!['start_research', 'start_planning', 'cancel', 'reset', 'research_done', 'waiting_info'].includes(action)) {
            sendJson(res, 400, { error: `未知研究规划操作：${action}` });
            return true;
          }
          session.researchPlan = applyResearchPlanAction(session.researchPlan, action);
          saveMember(member);
          sendJson(res, 200, { researchPlan: { ...session.researchPlan, label: RESEARCH_PLAN_STATE_LABELS[session.researchPlan.status] ?? session.researchPlan.status } });
          return true;
        }
      }

      // 运行中队列：面板刷新或换页后还能看到排着的指令，并能撤掉。
      // 限制（已写入 README「已知边界」）：内核在回合边界 takeQueue 取走条目后即写入历史，
      // 不再保留副本；这里只能删还在队列文件里的条目，已取走的只能返回 removed:false，
      // 不伪造「已撤回」，也不去改已进入模型上下文的会话历史。
      if (req.method === 'GET' && parts[3] === 'sessions' && parts[5] === 'queue') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const items = await readQueue(queueFileOf(memberDir(member.id), session.id));
        sendJson(res, 200, { items, running: isRunning(member.id, session.id), queued: isQueued(member.id, session.id) });
        return true;
      }

      if (req.method === 'DELETE' && parts[3] === 'sessions' && parts[5] === 'queue' && parts[6]) {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const out = await removeQueueItem(queueFileOf(memberDir(member.id), session.id), decodeURIComponent(parts[6]));
        sendJson(res, 200, { removed: out.removed, items: out.items });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'sessions' && parts[5] === 'messages') {
        const session = member.sessions.find((item) => item.id === parts[4]);
        if (!session) { sendJson(res, 404, { error: '会话不存在' }); return true; }
        const body = await readBody(req);
        const text = String(body.text ?? '').trim();
        const rawMode = body.mode;
        const planRequested = rawMode === 'plan' || rawMode === 'research_plan';
        const currentResearch = normalizeResearchPlan(session.researchPlan);
        const researchStage = body.researchStage === 'planning'
          ? 'planning'
          : (body.researchStage === 'research' ? 'research' : (currentResearch.phase === 'planning' ? 'planning' : 'research'));
        const mode = planRequested ? 'research_plan' : '';
        if (planRequested) {
          session.researchPlan = applyResearchPlanAction(session.researchPlan, researchStage === 'planning' ? 'start_planning' : 'start_research');
        }
        const finalizeResearch = (result) => {
          if (!planRequested) return;
          let goals = [];
          try { goals = listGoals(memberDir(member.id), { sessionId: session.id }); } catch { goals = []; }
          const hasOpenQuestion = goals.some((goal) => Boolean(openQuestion(goal)));
          const hasPendingPlan = goals.some((goal) => (goal.plans ?? []).some((plan) => plan.status === 'proposed' && !plan.stale));
          const hasApprovedPlan = goals.some((goal) => (goal.plans ?? []).some((plan) => plan.status === 'approved' && !plan.stale));
          const aborted = String(result?.error ?? '') === '已停止';
          const next = finalizeResearchPlanAfterTurn(session.researchPlan, {
            ok: result?.ok !== false && !result?.error,
            aborted,
            hasOpenQuestion,
            hasPendingPlan,
            hasApprovedPlan,
          });
          session.researchPlan = next;
          try {
            const fresh = loadMember(member.id);
            const target = (fresh.sessions ?? []).find((item) => item.id === session.id);
            if (target) { target.researchPlan = next; saveMember(fresh); }
          } catch { /* 会话可能已删 */ }
        };
        // 客户端提交 id（可选）：写进用户消息，恢复时据此精确核对是哪一次提交。
        // 形状不对就当没传，不让它污染记录。
        const submissionId = normalizeSubmissionId(body.submissionId);
        const attachments = (Array.isArray(body.attachments) ? body.attachments : [])
          .filter((item) => item && typeof item.url === 'string' && /^\/uploads\/[A-Za-z0-9._-]+$/.test(item.url))
          .map((item) => ({
            url: item.url,
            name: String(item.name ?? '附件').slice(0, 160),
            type: String(item.type ?? '').slice(0, 80),
            size: Number(item.size ?? 0),
            isImage: item.isImage === true,
          }));
        if (!text && attachments.length === 0) { sendJson(res, 400, { error: '消息不能为空' }); return true; }

        // 一轮还在跑：不再直接丢消息，也不假装能打断正在执行的工具。
        // 收进队列，内核在回合边界取走：steer 在下一轮请求前注入，followup 等这一轮结束再跑。
        if (isRunning(member.id, session.id)) {
          const kind = body.role === 'followup' ? 'followup' : 'steer';
          const attached = attachments.length > 0 ? attachments : undefined;
          const queued = await appendQueue(queueFileOf(memberDir(member.id), session.id), { kind, text, attachments: attached }, { windowMs: 5000 });
          sendJson(res, 202, { queued: queued.added, duplicate: !queued.added, kind, item: queued.item });
          return true;
        }

        if (String(req.headers.accept ?? '').includes('text/event-stream')) {
          // 面板走这条：一轮的所有事件边跑边推，前端不用轮询。
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          const push = (event) => { try { res.write('data: ' + JSON.stringify(event) + String.fromCharCode(10, 10)); } catch {} };
          push({ type: 'accepted', sessionId: session.id, at: new Date().toISOString(), ...(submissionId ? { submissionId } : {}) });
          const heartbeat = setInterval(() => { try { res.write(': ping' + String.fromCharCode(10, 10)); } catch {} }, 15000);
          try {
            const result = await streamTurn(member, session, text, push, { attachments, mode, submissionId, researchStage });
            finalizeResearch(result);
          } catch (error) {
            push({ type: 'done', ok: false, error: String(error?.message ?? error) });
            finalizeResearch({ ok: false, error: String(error?.message ?? error) });
          } finally {
            clearInterval(heartbeat);
            res.end();
          }
          return true;
        }
        const result = await runTurn(member, session, text, { attachments, mode, submissionId, researchStage });
        finalizeResearch(result);
        sendJson(res, result.ok ? 200 : 500, {
          ...result,
          transcript: readTranscript(member.id, session.id),
          session,
        });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'persona') {
        const body = await readBody(req);
        writeText(path.join(memberDir(member.id), 'persona.md'), String(body.text ?? ''));
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'core') {
        const body = await readBody(req);
        writeText(path.join(memberDir(member.id), 'memory/core.md'), String(body.text ?? ''));
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'model') {
        const body = await readBody(req);
        const catalog = modelCatalog();
        const models = catalog.providers?.[body.provider]?.models ?? [];
        if (!catalog.providers?.[body.provider] || !models.includes(body.model)) {
          sendJson(res, 400, { error: '未知 provider/model' });
          return true;
        }
        member.model = { provider: String(body.provider), model: String(body.model) };
        if (typeof body.thinkingLevel === 'string' && body.thinkingLevel !== '') member.model.thinkingLevel = body.thinkingLevel.slice(0, 20);
        else delete member.model.thinkingLevel;
        saveMember(member);
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      // 技能：全局库管理 + 委员勾选
      if (req.method === 'GET' && parts[3] === 'skills' && parts.length === 4) {
        sendJson(res, 200, { skills: skillsCatalog(), selected: Array.isArray(member.skills) ? member.skills : [] });
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'skills' && parts.length === 4) {
        const body = await readBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
        const known = new Set(skillsCatalog().map((item) => item.id));
        member.skills = ids.filter((item) => known.has(item));
        saveMember(member);
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'mcp') {
        const body = await readBody(req);
        const known = new Set(Object.keys(mcpCatalog()));
        member.mcp = (Array.isArray(body.servers) ? body.servers.map(String) : []).filter((item) => known.has(item));
        saveMember(member);
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'dispatch') {
        const body = await readBody(req);
        // 两种说法：workspace 单个（老接口） / workspaces 数组（多工作区）。
        // 第一个是主车间（主 my-workshop 实例），其余各有一份；工作区只是任务执行资源，不改权限档位。
        const rawList = Array.isArray(body.workspaces) && body.workspaces.length > 0
          ? body.workspaces
          : (typeof body.workspace === 'string' ? [body.workspace] : []);
        try {
          dispatchMember(member, rawList);
        } catch (error) {
          sendJson(res, 400, { error: String(error?.message ?? error) });
          return true;
        }
        saveMember(member);
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'revert') {
        revertMember(member);
        saveMember(member);
        sendJson(res, 200, memberDetail(member));
        return true;
      }

      if (parts[3] === 'inbox' && parts[4] && parts[5] === 'accept' && req.method === 'POST') {
        try { sendJson(res, 200, updateInbox(member, parts[4], true)); }
        catch (error) { sendJson(res, 400, { error: String(error?.message ?? error) }); }
        return true;
      }

      if (parts[3] === 'inbox' && parts[4] && req.method === 'DELETE') {
        try { sendJson(res, 200, updateInbox(member, parts[4], false)); }
        catch (error) { sendJson(res, 400, { error: String(error?.message ?? error) }); }
        return true;
      }

      if (req.method === 'POST' && parts[3] === 'inbox' && parts[4] === 'accept') {
        const dir = memberDir(member.id);
        const inboxFile = path.join(dir, 'memory/inbox.jsonl');
        const entries = readInbox(member.id, 100000);
        if (entries.length > 0) {
          const coreFile = path.join(dir, 'memory/core.md');
          const current = readText(coreFile).trimEnd();
          const added = entries.map((item) => `- (${String(item.type ?? '事实')}) ${String(item.text ?? '').replace(/\s+/g, ' ').trim()}`).join(String.fromCharCode(10));
          writeText(coreFile, `${current}${current ? String.fromCharCode(10, 10) : ''}## 收件箱转入 ${new Date().toISOString()}${String.fromCharCode(10)}${added}${String.fromCharCode(10)}`);
          writeText(inboxFile, '');
        }
        sendJson(res, 200, memberDetail(member));
        return true;
      }
    }

    sendJson(res, 404, { error: '接口不存在' });
    return true;
  } catch (error) {
    sendJson(res, 500, { error: String(error?.message ?? error) });
    return true;
  }
}
