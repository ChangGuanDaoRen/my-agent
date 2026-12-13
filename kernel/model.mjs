// 模型配置解析：把「委员选的 provider/model」变成一次调用要的那几样东西。
// 从 kernel/main.mjs 移出来（2026-12-13）：服务端的旁白也要走同一套规则
// （provider 认 baseURL、密钥从 vault 的 keyEnv 取、档位按 thinkingLevelMap 映射），
// 留两份实现迟早会漂，所以只留一份。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : path.dirname(HERE);

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** 解析一位委员当前该用的模型。缺 provider/密钥时抛出 MODEL_* 错误，不带着空值去请求。 */
export function loadModel(member) {
  const catalog = readJson(path.join(ROOT, 'models.json'), { providers: {} });
  const chosen = member.model?.provider && member.model?.model ? member.model : (catalog.default ?? {});
  const provider = catalog.providers?.[chosen.provider];
  if (!provider) throw new Error(`MODEL_PROVIDER_UNKNOWN:${chosen.provider}（models.json 里有：${Object.keys(catalog.providers ?? {}).join('、') || '无'}）`);
  const vault = readJson(path.join(process.env.MY_KEY_DIR ?? 'C:/agent/key', 'vault.json'), { env: {} });
  // 本地服务（如手机上的 llama-server）不校验 key，允许 provider 直接写 apiKey 占位；云端 provider 仍从 vault 取。
  const apiKey = typeof provider.apiKey === 'string' && provider.apiKey !== ''
    ? provider.apiKey
    : (provider.keyEnv ? vault?.env?.[provider.keyEnv] : '');
  if (!apiKey) throw new Error(`MODEL_KEY_MISSING:${provider.keyEnv ?? provider.displayName ?? 'unknown'}（在 models.json 给 provider 加 apiKey，或把密钥放进 vault）`);
  const model = (Array.isArray(provider.models) ? provider.models : []).find((item) => item.id === chosen.model) ?? { id: chosen.model };
  // 思考档位：模型用 thinkingLevelMap 声明支持哪些档位、每个档位发给上游什么值。
  // null 表示该档位不提供；缺省表示用上游默认。规则同 pi 的 models.md。
  const level = typeof chosen.thinkingLevel === 'string' ? chosen.thinkingLevel : '';
  const live = readJson(path.join(ROOT, 'data', 'models-live.json'), null);
  const liveInfo = live?.[chosen.provider]?.[chosen.model] ?? null;
  const levelMap = liveInfo?.thinkingLevelMap ?? model.thinkingLevelMap ?? {};
  let effort;
  if (level && level !== 'off') {
    effort = levelMap[level] === undefined ? level : levelMap[level];
  } else {
    effort = typeof levelMap.off === 'string' ? levelMap.off : undefined;
  }
  return {
    baseUrl: provider.baseURL,
    apiKey,
    model: chosen.model,
    maxTokens: model.maxTokens ?? provider.maxTokens,
    temperature: 0,
    contextWindow: model.contextWindow ?? provider.contextWindow,
    timeoutMs: model.timeoutMs ?? provider.timeoutMs,
    maxSteps: model.maxSteps ?? provider.maxSteps,
    forward: provider.forward,
    input: model.input,
    thinking: model.thinking === false ? false : (provider.forward && level === 'off' ? false : undefined),
    reasoningEffort: provider.forward ? undefined : (typeof effort === 'string' && effort !== '' ? effort : undefined),
  };
}

export { ROOT, readJson };
