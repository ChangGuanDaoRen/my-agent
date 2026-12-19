// 实时读取各 provider 声明的思考档位，缓存到 data/models-live.json。
// 依据：example-gateway 网关 /v1/models 的 reasoning_efforts / reasoning_can_disable；
// 这与 pi 的 thinkingLevelMap 同源，但以 provider 当前返回为准，避免档位漂移。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { safeFetchText } from './net-policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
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

function levelsOf(model) {
  const map = {};
  if (Array.isArray(model?.reasoning_efforts)) {
    for (const level of model.reasoning_efforts) {
      if (typeof level === 'string' && level !== '') map[level] = level;
    }
  }
  if (model?.reasoning_can_disable === true) map.off = 'none';
  return Object.keys(map).length > 0 ? map : null;
}

export async function refreshModelCapabilities() {
  let catalog = { providers: {} };
  try {
    catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
  } catch {
    return {};
  }

  // 以旧缓存为底：某个 provider 偶尔连不上时，不要把上次拿到的档位一起抹掉。
  let previous = {};
  try { previous = JSON.parse(fs.readFileSync(LIVE, 'utf8')) ?? {}; } catch { /* 首次运行 */ }
  const out = {};
  // provider 实际返回的模型 id 列表（每 10 分钟刷新一次）。
  // 为什么记：本地服务（手机 本地推理服务）会换模型，静态 models.json 不知道，
  // 下拉里还显示旧名字，一发请求就 404（2026-12-12 实测：手机只加载了 4B-MNN，配置还写着 9B）。
  const lists = {};
  for (const name of Object.keys(catalog.providers ?? {})) {
    if (previous[name]) out[name] = previous[name];
  }
  if (previous.__models) lists.__models = previous.__models;

  for (const [name, provider] of Object.entries(catalog.providers ?? {})) {
    if (!provider.baseURL) continue;
    try {
      const key = keyOf(provider);
      // SSRF 防护：与 provider 发现/测试路由共用同一套公网目标校验（server/net-policy.mjs）。
      const response = await safeFetchText(`${provider.baseURL.replace(/\/$/, '')}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        timeoutMs: 6000,
      });
      if (!response.ok) continue;
      let data;
      try { data = JSON.parse(response.text); } catch { continue; }
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
      const info = {};
      for (const model of list) {
        const map = levelsOf(model);
        if (map) info[model.id] = { reasoning: true, thinkingLevelMap: map };
      }
      // 模型列表本身也实时记下来：手机端换模型时，面板下拉跟着变。
      const ids = list.map((model) => model?.id).filter((id) => typeof id === 'string' && id !== '');
      if (ids.length > 0) lists.__models = { ...(lists.__models ?? {}), [name]: ids };
      // 连上了就以这次的返回为准：模型不再声明档位时，旧缓存不能留着冒充。
      if (Object.keys(info).length > 0) out[name] = info;
      else delete out[name];
    } catch {
      // 该 provider 不返回能力或连不上：保留旧缓存，不影响启动。
    }
  }

  const next = `${JSON.stringify({ __models: lists.__models ?? {}, ...out }, null, 2)}\n`;
  let current = '';
  try { current = fs.readFileSync(LIVE, 'utf8'); } catch { /* 首次写 */ }
  if (next !== current) {
    fs.mkdirSync(path.dirname(LIVE), { recursive: true });
    fs.writeFileSync(LIVE, next, 'utf8');
  }
  return out;
}
