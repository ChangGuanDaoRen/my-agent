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

/** 任务级模型角色：按任务挑模型，而不是按厂商排列。
 *  general 一般工作 / reasoning 复杂推理 / coding 代码 / vision 视觉材料 /
 *  long_context 长文档 / extraction 结构化抽取 / judge 验收评审。
 *  角色只是「建议 + 默认」，不自动路由：不可用时给候选，不静默换成能力不兼容的模型。 */
export const MODEL_ROLES = ['general', 'reasoning', 'coding', 'vision', 'long_context', 'extraction', 'judge'];

// 2026-12-20 委员长令：
//   · 统一只走 AI Gateway Hub 一个客户端提供者；
//   · 会话选择模型之外的所有固定用途（旁白 / 自动标题 / 上下文摘要 / agent-toolkit）
//     一律显式走网关提供者 workbuddy 的 hy4flash-free（只有一个思考档位 high）。
//   · models.json 里每个模型用 gatewayProvider 声明请求体要带的 provider 字段。
export const FIXED_MODEL = Object.freeze({ provider: 'ai-gateway-hub', model: 'hy4flash-free' });
export const AUX_MODEL = Object.freeze({ ...FIXED_MODEL, thinkingLevel: 'high' });
export const TOOLKIT_MODEL = Object.freeze({ ...FIXED_MODEL, thinkingLevel: 'high' });

// 角色对模型能力的硬要求：vision 必须能吃图；其余暂不强制（写在这里，将来加就有地方加）。
const ROLE_REQUIREMENTS = {
  vision: (model) => Array.isArray(model?.input) && model.input.includes('image'),
};

export function normalizeModelFields(raw = {}) {
  const notes = [];
  let maxTokens = raw.maxTokens;
  if (maxTokens === undefined && raw.maxOutput !== undefined) {
    maxTokens = raw.maxOutput;
    notes.push('maxOutput 按 maxTokens 处理');
  }
  let input = raw.input;
  if (typeof input === 'string') input = [input];
  if (!Array.isArray(input) && raw.vision === true) {
    input = ['text', 'image'];
    notes.push('vision:true 按 input 含 image 处理');
  }
  if (!Array.isArray(input)) input = undefined;
  return { maxTokens, input, notes };
}

function findProviderModel(catalog, chosen) {
  const provider = catalog.providers?.[chosen.provider];
  const model = (Array.isArray(provider?.models) ? provider.models : []).find((item) => item.id === chosen.model) ?? null;
  return { provider, model };
}

/** 按角色挑模型：委员的 roles 覆盖 > models.json 的 roles > 委员当前模型（仅 general）> 默认。 */
export function resolveRoleChoice(member, catalog, role) {
  if (!MODEL_ROLES.includes(role)) {
    throw new Error(`MODEL_ROLE_UNKNOWN:${role}（可用：${MODEL_ROLES.join('、')}）`);
  }
  const fromMember = member?.roles?.[role];
  if (fromMember?.provider && fromMember?.model) return { ...fromMember, source: 'member' };
  const fromCatalog = catalog?.roles?.[role];
  if (fromCatalog?.provider && fromCatalog?.model) return { ...fromCatalog, source: 'models.json' };
  if (role === 'general' && member?.model?.provider && member?.model?.model) return { ...member.model, source: 'member.model' };
  if (role === 'general' && catalog?.default?.provider && catalog?.default?.model) return { ...catalog.default, source: 'default' };
  return null;
}

/** 角色解析 + 能力校验；不合格就抛 MODEL_ROLE_UNCAPABLE，并把候选列出来，绝不静默替换。 */
export function resolveRole(member, catalog, role) {
  const chosen = resolveRoleChoice(member, catalog, role);
  if (!chosen) {
    throw new Error(`MODEL_ROLE_UNSET:${role}（在 models.json 的 roles.${role} 或委员的 roles.${role} 指定 provider/model）`);
  }
  const { provider, model } = findProviderModel(catalog, chosen);
  if (!provider) {
    throw new Error(`MODEL_PROVIDER_UNKNOWN:${chosen.provider}（models.json 里有：${Object.keys(catalog.providers ?? {}).join('、') || '无'}）`);
  }
  const capability = normalizeModelFields({ ...(model ?? {}), vision: model?.vision ?? provider.vision, input: model?.input ?? provider.input });
  const check = ROLE_REQUIREMENTS[role];
  if (check && !check({ input: capability.input })) {
    const candidates = [];
    for (const [providerName, entry] of Object.entries(catalog.providers ?? {})) {
      for (const item of entry.models ?? []) {
        const info = normalizeModelFields({ ...item, vision: item.vision ?? entry.vision, input: item.input ?? entry.input });
        if (check({ input: info.input })) candidates.push(`${providerName}/${item.id}`);
      }
    }
    throw new Error(`MODEL_ROLE_UNCAPABLE:${role}:${chosen.provider}/${chosen.model} 不支持这个角色需要的能力（可用：${candidates.join('、') || '无'}）`);
  }
  return { providerName: chosen.provider, modelId: chosen.model, source: chosen.source, provider, model };
}

/** 解析一位委员当前该用的模型。缺 provider/密钥时抛出 MODEL_* 错误，不带着空值去请求。 */
export function loadModel(member, options = {}) {
  const catalog = readJson(path.join(ROOT, 'models.json'), { providers: {} });
  const role = typeof options.role === 'string' && options.role !== '' ? options.role : '';
  const chosen = role
    ? (() => {
      const resolved = resolveRole(member, catalog, role);
      return { provider: resolved.providerName, model: resolved.modelId };
    })()
    : (member.model?.provider && member.model?.model ? member.model : (catalog.default ?? {}));
  const provider = catalog.providers?.[chosen.provider];
  if (!provider) throw new Error(`MODEL_PROVIDER_UNKNOWN:${chosen.provider}（models.json 里有：${Object.keys(catalog.providers ?? {}).join('、') || '无'}）`);
  const vault = readJson(path.join(process.env.MY_KEY_DIR ?? 'C:/my/key', 'vault.json'), { env: {} });
  // 本地服务（如手机上的 llama-server）不校验 key，允许 provider 直接写 apiKey 占位；云端 provider 仍从 vault 取。
  const apiKey = typeof provider.apiKey === 'string' && provider.apiKey !== ''
    ? provider.apiKey
    : (provider.keyEnv ? vault?.env?.[provider.keyEnv] : '');
  if (!apiKey) throw new Error(`MODEL_KEY_MISSING:${provider.keyEnv ?? provider.displayName ?? 'unknown'}（在 models.json 给 provider 加 apiKey，或把密钥放进 vault）`);
  const model = (Array.isArray(provider.models) ? provider.models : []).find((item) => item.id === chosen.model) ?? { id: chosen.model };
  const fields = normalizeModelFields({ ...model, vision: model.vision ?? provider.vision, input: model.input ?? provider.input });
  // 思考档位：模型用 thinkingLevelMap 声明支持哪些档位、每个档位发给上游什么值。
  // null 表示该档位不提供；缺省表示用上游默认。规则同 pi 的 models.md。
  const level = typeof chosen.thinkingLevel === 'string' ? chosen.thinkingLevel : '';
  const live = readJson(path.join(ROOT, 'data', 'models-live.json'), null);
  const liveInfo = live?.[chosen.provider]?.[chosen.model] ?? null;
  const levelMap = liveInfo?.thinkingLevelMap ?? model.thinkingLevelMap ?? {};
  const wire = resolveThinking({ provider, providerName: chosen.provider, model, level, levelMap });
  // 网关新契约：请求体顶层 provider 必须显式给出；静态表未收录的实时模型从 models-live.json 取提供者。
  const liveGatewayProvider = live?.__gatewayProviders?.[chosen.provider]?.[chosen.model];
  const gatewayProvider = typeof model.gatewayProvider === 'string' && model.gatewayProvider !== ''
    ? model.gatewayProvider
    : (typeof liveGatewayProvider === 'string' && liveGatewayProvider !== ''
      ? liveGatewayProvider
      : (typeof provider.gatewayProvider === 'string' && provider.gatewayProvider !== '' ? provider.gatewayProvider : undefined));
  return {
    baseUrl: provider.baseURL,
    apiKey,
    model: chosen.model,
    gatewayProvider,
    maxTokens: fields.maxTokens ?? provider.maxTokens,
    temperature: 0,
    contextWindow: model.contextWindow ?? provider.contextWindow,
    timeoutMs: model.timeoutMs ?? provider.timeoutMs,
    maxSteps: model.maxSteps ?? provider.maxSteps,
    forward: provider.forward,
    input: fields.input,
    // 这一轮按哪个角色选的（没有就空）：写进事件与用量，事后能查「这活是谁干的」
    role: role || null,
    // 思考档位最终怎么发：由 provider 类型与它自己的声明决定，不按模型名字到处 if。
    thinkingMode: wire.thinkingMode,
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
    if (level === '') return { thinkingMode: mode, thinkingType: undefined, thinking: undefined, reasoningEffort: undefined, reasoningContent };
    if (level === 'off') return { thinkingMode: mode, thinkingType: 'disabled', thinking: undefined, reasoningEffort: undefined, reasoningContent };
    // 档位以模型声明为准；没声明或是 null（表示这一档不提供）时退回 DeepSeek 的标准映射
    const mapped = levelMap[level];
    const effort = typeof mapped === 'string' && mapped !== '' ? mapped : (DEEPSEEK_EFFORT[level] ?? 'high');
    return {
      thinkingMode: mode,
      thinkingType: 'enabled',
      thinking: undefined,
      reasoningEffort: typeof effort === 'string' && effort !== '' ? effort : undefined,
      reasoningContent,
    };
  }
  if (mode === 'llama') {
    const off = level === 'off';
    return {
      thinkingMode: mode,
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
    thinkingMode: mode,
    thinkingType: undefined,
    thinking: undefined,
    reasoningEffort: typeof effort === 'string' && effort !== '' ? effort : undefined,
    reasoningContent,
  };
}

/** 读取固定用途模型（默认固定提供方/模型；调用方按需覆盖 spec）。 */
export function loadFixedModel(spec = FIXED_MODEL) {
  return loadModel({ model: { ...spec } });
}

export { ROOT, readJson };
