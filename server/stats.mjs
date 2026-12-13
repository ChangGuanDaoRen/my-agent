// 模型与工具的实际表现：从会话 jsonl 的 turn/end 与 tool/result 事件聚合。
// 只读已有记录，不新开一份账；没有配置价格就只报 token 与耗时，不编费用。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const CODE = (text) => {
  const value = String(text ?? '').trim();
  if (value === '') return '';
  return value.split(':')[0].slice(0, 60);
};

function emptyBucket() {
  return { turns: 0, errors: 0, prompt: 0, completion: 0, cached: 0, reasoning: 0, total: 0, durationMs: 0, firstTokenMs: 0, firstTokenTurns: 0, cost: 0, priced: 0 };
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
  // 真实的目录是 data/members/<id>/sessions；单测里也可能直接给一个 members 目录
  const nested = path.join(String(dataDir), 'members');
  try {
    if (fs.statSync(nested).isDirectory()) return nested;
  } catch { /* 没有再退回传入目录 */ }
  return String(dataDir);
}

function listFiles(dir) {
  const out = [];
  let members = [];
  try { members = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const member of members) {
    if (!member.isDirectory()) continue;
    const sessionsDir = path.join(dir, member.name, 'sessions');
    let files = [];
    try { files = fs.readdirSync(sessionsDir); } catch { continue; }
    for (const file of files) {
      if (file.endsWith('.jsonl')) out.push(path.join(sessionsDir, file));
    }
  }
  return out;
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
    for (const line of text.split(String.fromCharCode(10))) {
      if (line.trim() === '') continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const atMs = Date.parse(event.at ?? '');
      if (!Number.isFinite(atMs) || atMs < sinceMs) continue;
      const day = new Date(atMs).toISOString().slice(0, 10);

      if (event.type === 'turn/end') {
        turns += 1;
        const model = typeof event.model === 'string' && event.model !== '' ? event.model : '(未记录)';
        const bucket = byModel.get(model) ?? { ...emptyBucket(), model, role: event.role ?? null, toolMs: 0 };
        bucket.turns += 1;
        addUsage(bucket, event.turnUsage ?? event.usage);
        if (Number.isFinite(event.durationMs)) bucket.durationMs += event.durationMs;
        if (Number.isFinite(event.firstTokenMs)) { bucket.firstTokenMs += event.firstTokenMs; bucket.firstTokenTurns += 1; }
        if (Number.isFinite(event.mcpMs)) bucket.toolMs += event.mcpMs;
        if (event.reason === 'error' || event.error) {
          bucket.errors += 1;
          const code = CODE(event.error) || 'UNKNOWN';
          errors.set(code, (errors.get(code) ?? 0) + 1);
        }
        const price = prices.get(model);
        if (price) {
          const usage = event.turnUsage ?? event.usage ?? {};
          bucket.cost += (Number(usage.prompt_tokens ?? 0) / 1e6) * price.input + (Number(usage.completion_tokens ?? 0) / 1e6) * price.output;
          bucket.priced += 1;
        }
        byModel.set(model, bucket);

        const dayBucket = byDay.get(day) ?? { day, turns: 0, errors: 0, total: 0 };
        dayBucket.turns += 1;
        if (event.reason === 'error' || event.error) dayBucket.errors += 1;
        dayBucket.total += Number((event.turnUsage ?? event.usage)?.total_tokens ?? 0) || 0;
        byDay.set(day, dayBucket);
      }

      if (event.type === 'tool/result') {
        toolCalls += 1;
        const tool = typeof event.tool === 'string' && event.tool !== '' ? event.tool : '(未记录)';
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
      toolCalls,
      toolErrors,
      tokens: [...byModel.values()].reduce((sum, item) => sum + item.total, 0),
    },
    byModel: [...byModel.values()].map((item) => ({
      model: item.model,
      role: item.role,
      turns: item.turns,
      errors: item.errors,
      prompt: item.prompt,
      completion: item.completion,
      cached: item.cached,
      reasoning: item.reasoning,
      total: item.total,
      avgDurationMs: item.turns ? round(item.durationMs / item.turns) : null,
      avgFirstTokenMs: item.firstTokenTurns ? round(item.firstTokenMs / item.firstTokenTurns) : null,
      // 没配价格就是 null：不要拿 0 冒充「免费」
      cost: item.priced > 0 ? round(item.cost * 10000) / 10000 : null,
    })).sort((a, b) => b.turns - a.turns),
    byTool: [...byTool.values()].map((item) => ({
      ...item,
      errorRate: item.calls ? round(item.errors / item.calls) : 0,
      avgMs: item.calls ? round(item.ms / item.calls) : null,
    })).sort((a, b) => b.calls - a.calls),
    byDay: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
    errorsByCode: [...errors.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count),
  };
}
