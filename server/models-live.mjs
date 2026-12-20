// 实时读取各 provider 声明的思考档位，缓存到 data/models-live.json。
// 依据：统一网关 /v1/models 的 provider / reasoning_efforts / reasoning_can_disable；
// 同名模型可能来自多个网关提供者：按 models.json 里模型的 gatewayProvider 选定对应条目，未配置时取第一条并去重。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeFetchText, isLoopbackBaseUrl } from './net-policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODE_ROOT = path.resolve(HERE, '..');
const ROOT = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : CODE_ROOT;
const CATALOG = path.join(ROOT, 'models.json');
const LIVE = path.join(ROOT, 'data', 'models-live.json');
const KEY_DIR = process.env.MY_KEY_DIR ?? path.join('C:', 'my', 'key');

function keyOf(provider) {
  // 本地服务允许在 models.json 里直接写 apiKey 占位；云端仍从 vault 取。
  if (typeof provider.apiKey === 'string' && provider.apiKey !== '') return provider.apiKey;
  if (!provider.keyEnv) return '';
  try {
    return JSON.parse(fs.readFileSync(path.join(KEY_DIR, 'vault.json'), 'utf8'))?.env?.[provider.keyEnv] ?? '';
  } catch {
    return '';
  }
}

// 长上下文档位词表：上游/各内核叫法不一（Trae 用 light/high/extra_high，Qoder 用 low/high/max，
// OpenAI 系用 minimal/low/medium/high，CodeArts 常不声明）。界面与 pi 只认 off/minimal/low/medium/high/xhigh/max，
// 所以这里把上游词归一化到这套键上，线上仍发上游原词（thinkingLevelMap 的值）。
const PI_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const LEVEL_ALIASES = { light: 'low', extra_high: 'max', 'extra-high': 'max', ultra: 'max', highest: 'max', none: 'off', disabled: 'off' };

function levelsOf(model) {
  const raw = [];
  if (Array.isArray(model?.reasoning_efforts)) {
    for (const level of model.reasoning_efforts) {
      if (typeof level === 'string' && level !== '') raw.push(level);
    }
  }
  const canDisable = model?.reasoning_can_disable === true;
  if (raw.length === 0 && !canDisable) return null;
  const map = {};
  // 第一轮：上游本身就是 pi 档位名的，直接落位，优先级最高。
  for (const level of raw) {
    if (PI_LEVELS.includes(level)) map[level] = level;
  }
  // 第二轮：别名映射；已被精确档位占用的键不覆盖。
  for (const level of raw) {
    const key = PI_LEVELS.includes(level) ? level : LEVEL_ALIASES[level];
    if (!key) continue;
    if (key !== 'off' && map[key] === undefined) map[key] = level;
  }
  if (canDisable || raw.some((level) => LEVEL_ALIASES[level] === 'off' || level === 'none')) map.off = 'none';
  return Object.keys(map).length > 0 ? map : null;
}

/**
 * 从各 provider 上游的 /models 拉取当前可用模型与思考档位。
 * providerNames 传入时只刷新这些 provider（模型按钮点一次只打当前上游），其它 provider 保留缓存。
 * 返回 { capabilities, status }；status 记录每个被刷新 provider 的 ok/count/error，供前端如实提示。
 */
export async function refreshModelCapabilities({ providerNames = null } = {}) {
  let catalog = { providers: {} };
  try {
    catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  } catch {
    return { capabilities: {}, status: {} };
  }
  const wanted = Array.isArray(providerNames) && providerNames.length > 0 ? new Set(providerNames) : null;

  // 以旧缓存为底：某个 provider 偶尔连不上时，不要把上次拿到的档位一起抹掉。
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(LIVE, 'utf8')) ?? {}; } catch { /* 首次运行 */ }
  const out = {};
  // provider 实际返回的模型 id 列表（每 10 分钟刷新一次）。
  // 为什么记：本地服务（手机 本地推理服务）会换模型，静态 models.json 不知道，
  // 下拉里还显示旧名字，一发请求就 404（2026-12-12 实测：手机只加载了 4B-MNN，配置还写着 9B）。
  const lists = {};
  const providerMaps = {};
  for (const name of Object.keys(catalog.providers ?? {})) {
    if (previous[name]) out[name] = previous[name];
  }
  if (previous.__models) lists.__models = previous.__models;
  if (previous.__gatewayProviders && typeof previous.__gatewayProviders === 'object') {
    for (const [name, map] of Object.entries(previous.__gatewayProviders)) {
      if (map && typeof map === 'object') providerMaps[name] = { ...map };
    }
  }

  const status = {};
  for (const [name, provider] of Object.entries(catalog.providers ?? {})) {
    if (wanted && !wanted.has(name)) continue;
    status[name] = { ok: false, count: 0, error: null };
    if (!provider.baseURL) { status[name].error = '没有 baseURL'; continue; }
    try {
      const key = keyOf(provider);
      // 已保存 provider 的主机是回环时允许（与 provider 测试路由同一口径）；
      // 其它私网地址仍由 safeFetchText 拒绝。
      const allowLoopback = await isLoopbackBaseUrl(provider.baseURL);
      const url = `${provider.baseURL.replace(/\/$/, '')}/models`;
      const response = await safeFetchText(url, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        timeoutMs: 6000,
        allowLoopback,
      });
      if (!response.ok) {
        status[name].error = `HTTP ${response.status}`;
        continue;
      }
      let data;
      try { data = JSON.parse(response.text); } catch { status[name].error = '返回的不是 JSON'; continue; }
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
      const staticModels = new Map((Array.isArray(provider.models) ? provider.models : [])
        .filter((item) => item && typeof item.id === 'string')
        .map((item) => [item.id, item]));
      // 同名模型按 gatewayProvider 选对应提供者的条目；没有声明时不猜，取第一条。
      const chosen = new Map();
      for (const model of list) {
        const id = typeof model?.id === 'string' ? model.id : '';
        if (id === '') continue;
        const entryProvider = typeof model?.provider === 'string' ? model.provider.toLowerCase() : '';
        const wanted = String(staticModels.get(id)?.gatewayProvider ?? '').toLowerCase();
        const matches = wanted !== '' && entryProvider === wanted;
        const prev = chosen.get(id);
        if (!prev || (!prev.matches && matches)) chosen.set(id, { model, matches, gatewayProvider: entryProvider || null });
      }
      const info = {};
      const idProviders = {};
      for (const [id, { model, gatewayProvider }] of chosen) {
        const map = levelsOf(model);
        if (map) info[id] = { reasoning: true, thinkingLevelMap: map };
        if (gatewayProvider) idProviders[id] = gatewayProvider;
      }
      // 模型列表本身也实时记下来：上游换模型时，模型按钮里的下拉跟着变。
      // 同时记录每个模型 id 的网关提供者，供 models.json 里没写死的新模型发请求时使用。
      const ids = [...chosen.keys()];
      if (ids.length > 0) {
        lists.__models = { ...(lists.__models ?? {}), [name]: ids };
        providerMaps[name] = idProviders;
      }
      // 连上了就以这次的返回为准：模型不再声明档位时，旧缓存不能留着冒充。
      if (Object.keys(info).length > 0) out[name] = info;
      else delete out[name];
      status[name] = { ok: true, count: ids.length, error: null };
    } catch (error) {
      status[name].error = String(error?.message ?? error).slice(0, 200);
      // 该 provider 连不上：保留旧缓存，不影响其它 provider。
    }
  }

  const next = `${JSON.stringify({ __models: lists.__models ?? {}, __gatewayProviders: providerMaps, ...out }, null, 2)}\n`;
  let current = '';
  try { current = fs.readFileSync(LIVE, 'utf8'); } catch { /* 首次写 */ }
  if (next !== current) {
    fs.mkdirSync(path.dirname(LIVE), { recursive: true });
    fs.writeFileSync(LIVE, next, 'utf8');
  }
  return { capabilities: out, status };
}
