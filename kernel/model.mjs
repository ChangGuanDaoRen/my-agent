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
  const wire = resolveThinking({ provider, providerName: chosen.provider, model, level, levelMap });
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
    // 思考档位最终怎么发：由 provider 类型与它自己的声明决定，不按模型名字到处 if。
    thinkingType: wire.thinkingType,
    thinking: wire.thinking,
    reasoningEffort: wire.reasoningEffort,
    // 这一家要不要在 assistant 历史里回传 reasoning_content（DeepSeek 思考模式必需）。
    reasoningContent: wire.reasoningContent,
    // 压缩预算：模型声明优先，其次 provider，最后按 contextWindow 的比例算。
    compactAtTokens: model.compactAtTokens ?? provider.compactAtTokens,
    compactRatio: model.compactRatio ?? provider.compactRatio,
    keepRecentRatio: model.keepRecentRatio ?? provider.keepRecentRatio,
  };
}

// 思考档位 → 上游参数。三种机制，按 provider 类型分，不按模型名散落判断：
//   deepseek：thinking.type = enabled/disabled，档位走 reasoning_effort（none/low/high/max）
//   llama   ：chat_template_kwargs.enable_thinking（本地推理模型）
//   effort  ：只发 reasoning_effort（OpenAI 兼容网关）
// 档位本身的含义仍由模型的 thinkingLevelMap 声明（null = 这一档不提供）。
const DEEPSEEK_EFFORT = { minimal: 'low', low: 'low', medium: 'high', high: 'high', max: 'max', xhigh: 'max' };

// 认 DeepSeek 只看三个地方：provider 名、baseURL、模型 id。中转站常把 deepseek 挂在
// 自己名下（例如 openai），单看 provider 名会漏；但显式写了 thinkingMode 就以它为准。
function deepseekLike(provider, providerName, model) {
  const text = `${providerName} ${provider?.baseURL ?? ''} ${model?.id ?? ''}`.toLowerCase();
  return text.includes('deepseek');
}

function resolveThinking({ provider, providerName, model, level, levelMap }) {
  const deepseek = deepseekLike(provider, providerName, model);
  const mode = typeof provider.thinkingMode === 'string'
    ? provider.thinkingMode
    : (deepseek ? 'deepseek' : (provider.forward ? 'llama' : 'effort'));
  const reasoningContent = provider.reasoningContent === true
    || provider.capabilities?.reasoningContent === true
    || (provider.reasoningContent !== false && deepseek);
  if (mode === 'deepseek') {
    if (level === '') return { thinkingType: undefined, thinking: undefined, reasoningEffort: undefined, reasoningContent };
    if (level === 'off') return { thinkingType: 'disabled', thinking: undefined, reasoningEffort: undefined, reasoningContent };
    // 档位以模型声明为准；没声明或是 null（表示这一档不提供）时退回 DeepSeek 的标准映射
    const mapped = levelMap[level];
    const effort = typeof mapped === 'string' && mapped !== '' ? mapped : (DEEPSEEK_EFFORT[level] ?? 'high');
    return {
      thinkingType: 'enabled',
      thinking: undefined,
      reasoningEffort: typeof effort === 'string' && effort !== '' ? effort : undefined,
      reasoningContent,
    };
  }
  if (mode === 'llama') {
    const off = level === 'off';
    return {
      thinkingType: undefined,
      thinking: model.thinking === false ? false : (off ? false : undefined),
      reasoningEffort: undefined,
      reasoningContent,
    };
  }
  // effort 模式：只发 reasoning_effort；off 按模型的 off 映射发，没写就不发。
  let effort;
  if (level && level !== 'off') effort = levelMap[level] === undefined ? level : levelMap[level];
  else effort = typeof levelMap.off === 'string' ? levelMap.off : undefined;
  return {
    thinkingType: undefined,
    thinking: undefined,
    reasoningEffort: typeof effort === 'string' && effort !== '' ? effort : undefined,
    reasoningContent,
  };
}

export { ROOT, readJson };
