// 模型与工具的实际表现：从委员的事件记录聚合。
// 只读已有记录，不新开一份账；没有配置价格就只报 token 与耗时，不编费用。
//
// 数据源（2026-12-18 修正）：真实事件写在 data/members/<id>/events/<sid>.jsonl，
// 事件类型是 final（一轮结束，带 usage/model/duration）与 tool_result（带 ms/bytes/status）。
// 旧实现只扫 sessions/<sid>.jsonl 并只认 turn/end 与 tool/result 两种类型，
// 与真实布局完全错配，导致统计页永远是 0（生产实测 46 个委员、4 万多条事件也显示 0 轮）。
// 现在两个目录都扫、两套事件名都认；tool_result 自身不带工具名，按 callId 关联 tool_call。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const CODE = (text) => {
  const value = String(text ?? '').trim();
  if (value === '') return '';
  return value.split(':')[0].slice(0, 60);
};

function emptyBucket() {
  return { turns: 0, errors: 0, stopped: 0, prompt: 0, completion: 0, cached: 0, reasoning: 0, total: 0, durationMs: 0, firstTokenMs: 0, firstTokenTurns: 0, cost: 0, priced: 0 };
}

function addUsage(bucket, usage) {
  if (!usage || typeof usage !== 'object') return;
  bucket.prompt += Number(usage.prompt_tokens ?? 0) || 0;
  bucket.completion += Number(usage.completion_tokens ?? 0) || 0;
  bucket.cached += Number(usage.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0) || 0;
  bucket.reasoning += Number(usage.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens ?? 0) || 0;
  bucket.total += Number(usage.total_tokens ?? 0) || 0;
}

/** 价格按每百万 token 配：models.json 的 provider.models[].pricing = { input, output }。 */
function priceIndex(modelsFile) {
  const map = new Map();
  let catalog = null;
  try { catalog = JSON.parse(fs.readFileSync(modelsFile, 'utf8')); } catch { return map; }
  for (const provider of Object.values(catalog?.providers ?? {})) {
    for (const model of provider?.models ?? []) {
      const pricing = model?.pricing;
      if (!pricing || !Number.isFinite(pricing.input) || !Number.isFinite(pricing.output)) continue;
      map.set(model.id, { input: pricing.input, output: pricing.output });
    }
  }
  return map;
}

function membersRootOf(dataDir) {
  // 真实的目录是 data/members/<id>/…；单测里也可能直接给一个 members 目录
  const nested = path.join(String(dataDir), 'members');
  try {
    if (fs.statSync(nested).isDirectory()) return nested;
  } catch { /* 没有再退回传入目录 */ }
  return String(dataDir);
}

/** 列出所有事件文件：events/（真实来源）与 sessions/（旧布局与面板视图）都扫。 */
function listFiles(dir) {
  const out = [];
  let members = [];
  try { members = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const member of members) {
    if (!member.isDirectory()) continue;
    for (const sub of ['events', 'sessions']) {
      const sessionsDir = path.join(dir, member.name, sub);
      let files = [];
      try { files = fs.readdirSync(sessionsDir); } catch { continue; }
      for (const file of files) {
        // 面板视图备份（.bak-*）与队列文件不是事件，不参与统计
        if (!file.endsWith('.jsonl') || file.includes('.bak-')) continue;
        out.push(path.join(sessionsDir, file));
      }
    }
  }
  return out;
}

/** 事件时间：优先 ISO 的 at / timestamp，其次 epoch 毫秒的 at。 */
function eventTimeMs(event) {
  for (const value of [event.at, event.timestamp]) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value !== '') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return NaN;
}

/**
 * 聚合最近 days 天的记录。now 可注入，测试不依赖系统时间。
 * 返回按模型、按工具、按天、按错误码四张表，外加总量；费用只在有价格时出现。
 */
export async function collectStats({ dataDir, modelsFile, days = 7, now = Date.now() } = {}) {
  const sinceMs = now - Math.max(1, days) * 24 * 60 * 60 * 1000;
  const prices = priceIndex(modelsFile ?? path.join(path.dirname(String(dataDir)), 'models.json'));
  const byModel = new Map();
  const byTool = new Map();
  const byDay = new Map();
  const errors = new Map();
  let turns = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let files = 0;

  for (const file of listFiles(membersRootOf(dataDir))) {
    let text = '';
    try { text = await fsp.readFile(file, 'utf8'); } catch { continue; }
    files += 1;
    // tool_result 自己不带工具名：同一文件里先出现的 tool_call 按 callId 记下工具名
    const toolOfCall = new Map();
    for (const line of text.split(String.fromCharCode(10))) {
      if (line.trim() === '') continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (!event || typeof event !== 'object') continue;
      const atMs = eventTimeMs(event);
      if (event.type === 'tool_call' && typeof event.callId === 'string') {
        if (typeof event.tool === 'string' && event.tool !== '') toolOfCall.set(event.callId, event.tool);
        continue;
      }
      if (!Number.isFinite(atMs) || atMs < sinceMs) continue;
      const day = new Date(atMs).toISOString().slice(0, 10);

      // 一轮结束：真实事件叫 final，旧布局叫 turn/end
      if (event.type === 'final' || event.type === 'turn/end') {
        turns += 1;
        // 没有走到模型就结束的 final（429/503/用户停止等没有 model 字段）：不要显示成「(未记录)」，
        // 免得让人以为有个模型叫未记录；说清是这一轮没调用模型。
        const model = typeof event.model === 'string' && event.model !== '' ? event.model : '（未调用模型）';
        const bucket = byModel.get(model) ?? { ...emptyBucket(), model, role: event.role ?? null, toolMs: 0 };
        bucket.turns += 1;
        const usage = event.turnUsage ?? event.usage;
        addUsage(bucket, usage);
        if (Number.isFinite(event.durationMs)) bucket.durationMs += event.durationMs;
        if (Number.isFinite(event.firstTokenMs)) { bucket.firstTokenMs += event.firstTokenMs; bucket.firstTokenTurns += 1; }
        if (Number.isFinite(event.mcpMs)) bucket.toolMs += event.mcpMs;
        // 失败判定：真实事件用 reason.kind，旧布局用 reason 字符串或 error 字段。
        // 用户主动停止（reason.kind==='stopped'，error 是「已停止」）不是错误：不算失败、不进 errorsByCode，单记 stopped。
        const reason = event.reason;
        const stopped = reason === 'stopped'
          || (reason && typeof reason === 'object' && reason.kind === 'stopped')
          || event.error === '已停止';
        const failed = !stopped && (event.error
          || reason === 'error'
          || (reason && typeof reason === 'object' && reason.kind === 'error'));
        if (stopped) {
          bucket.stopped += 1;
        } else if (failed) {
          bucket.errors += 1;
          const code = CODE(typeof event.error === 'string' ? event.error : (reason && typeof reason === 'object' ? reason.kind : '')) || 'UNKNOWN';
          errors.set(code, (errors.get(code) ?? 0) + 1);
        }
        const price = prices.get(model);
        if (price) {
          const u = usage ?? {};
          bucket.cost += (Number(u.prompt_tokens ?? 0) / 1e6) * price.input + (Number(u.completion_tokens ?? 0) / 1e6) * price.output;
          bucket.priced += 1;
        }
        byModel.set(model, bucket);

        const dayBucket = byDay.get(day) ?? { day, turns: 0, errors: 0, stopped: 0, total: 0 };
        dayBucket.turns += 1;
        if (stopped) dayBucket.stopped += 1;
        else if (failed) dayBucket.errors += 1;
        dayBucket.total += Number(usage?.total_tokens ?? 0) || 0;
        byDay.set(day, dayBucket);
      }

      // 一次工具调用结束：真实事件叫 tool_result，旧布局叫 tool/result
      if (event.type === 'tool_result' || event.type === 'tool/result') {
        toolCalls += 1;
        // 注意：这里不能写成 `a && b || c`——`typeof x === 'string' && x !== ''` 的结果是布尔 true，
        // 会把工具名替换成 true（2026-12-18 实测：byTool[0].tool === true）。
        const direct = typeof event.tool === 'string' && event.tool !== '' ? event.tool : '';
        const byCall = typeof event.callId === 'string' ? (toolOfCall.get(event.callId) ?? '') : '';
        const tool = direct || byCall || '(未记录)';
        const bucket = byTool.get(tool) ?? { tool, calls: 0, errors: 0, ms: 0, bytes: 0 };
        bucket.calls += 1;
        if (event.status === 'error') { bucket.errors += 1; toolErrors += 1; }
        if (Number.isFinite(event.ms)) bucket.ms += event.ms;
        if (Number.isFinite(event.bytes)) bucket.bytes += event.bytes;
        byTool.set(tool, bucket);
      }
    }
  }

  const round = (value) => Math.round(value * 10) / 10;
  return {
    window: { days, since: new Date(sinceMs).toISOString(), until: new Date(now).toISOString() },
    files,
    totals: {
      turns,
      errors: [...errors.values()].reduce((sum, value) => sum + value, 0),
      // 用户主动停止不算失败：单列停止次数，errors / errorsByCode 都不含它。
      stopped: [...byModel.values()].reduce((sum, item) => sum + item.stopped, 0),
      toolCalls,
      toolErrors,
      tokens: [...byModel.values()].reduce((sum, item) => sum + item.total, 0),
    },
    byModel: [...byModel.values()].map((item) => ({
      model: item.model,
      role: item.role,
      turns: item.turns,
      errors: item.errors,
      stopped: item.stopped,
      prompt: item.prompt,
      completion: item.completion,
      cached: item.cached,
      reasoning: item.reasoning,
      total: item.total,
      avgDurationMs: item.turns ? round(item.durationMs / item.turns) : null,
      avgFirstTokenMs: item.firstTokenTurns ? round(item.firstTokenMs / item.firstTokenTurns) : null,
      // 没配价格就是 null：不要拿 0 冒充「免费」。
      // 费用保留 4 位小数：必须直接 Math.round(x*10000)/10000。
      // 旧实现写的是 round(cost*10000)/10000，而 round 是「保留 1 位小数」，
      // 等于先四舍五入到 1 位再除回去，4 位小数的意图完全失效（实测 14.99099 输出 14.99098）。
      cost: item.priced > 0 ? Math.round(item.cost * 10000) / 10000 : null,
    })).sort((a, b) => b.turns - a.turns),
    byTool: [...byTool.values()].map((item) => ({
      ...item,
      // 失败率是比例，不能走 round（round 是「保留 1 位小数」，会把 4/206=0.0194 压成 0），
      // 否则页面上「失败 4 次」却显示「失败率 0.0%」。这里给足 4 位，页面再自己格式化成百分比。
      errorRate: item.calls ? Math.round((item.errors / item.calls) * 10000) / 10000 : 0,
      avgMs: item.calls ? round(item.ms / item.calls) : null,
    })).sort((a, b) => b.calls - a.calls),
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    errorsByCode: [...errors.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
  };
}
