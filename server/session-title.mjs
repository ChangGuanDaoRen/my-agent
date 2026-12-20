// 会话自动命名：首轮有效交互结束后，用一次低成本模型调用生成会话标题。
//
// 元数据（写在 member.json 的 session 对象上，旧记录缺字段时按默认推断，不改旧数据）：
//   title              标题
//   titleSource        default | rule | auto | manual | legacy
//   titleStatus        none | pending | generated | failed | skipped | locked
//   titleLocked        用户手动改名后为 true，自动命名不再覆盖
//   titleGeneratedAt   模型生成时间（ISO）
//   titleAttempts      已尝试的模型命名次数（防止每轮反复重试）
//   titleError         最近一次失败原因（短文本，不含密钥）
//   titleModel         生成用的模型
//   titleUsage         命名请求的 token 用量（成本记录）
//   titleDurationMs    命名请求耗时
//
// 触发时机：一轮成功结束后由 runner 调用 scheduleAutoTitle（不 await，不影响回答）。
// 规则标题（suggestTitle）作为即时占位（titleSource=rule），模型命名成功后替换为 auto；
// 失败保留规则标题，只记 failed；手动改名（PATCH title）直接锁定。
import path from 'node:path';
import { createModelClient } from '../kernel/model-client/index.mjs';
import { loadModel, readJson, ROOT, AUX_MODEL } from '../kernel/model.mjs';
import { loadMember, saveMember, suggestTitle, isPlaceholderSessionTitle } from './store.mjs';

export const TITLE_SOURCES = ['default', 'rule', 'auto', 'manual', 'legacy'];
export const TITLE_STATUSES = ['none', 'pending', 'generated', 'failed', 'skipped', 'locked'];
export const DEFAULT_MAX_CHARS = 24;
export const DEFAULT_MAX_ATTEMPTS = 2;
export const DEFAULT_MAX_OUTPUT_TOKENS = 512;
export const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_TITLE = '新会话';

const GREETINGS = new Set([
  '你好', '您好', '嗨', '哈喽', '哈罗', '在吗', '在不在', '在', '在么',
  '早上好', '上午好', '中午好', '下午好', '晚上好', '晚安',
  '谢谢', '多谢', '感谢', '好的', '好', '嗯', '嗯嗯', '哦', '哦哦', '行',
  'ok', 'okay', 'hi', 'hello', 'hey', 'yo', 'thanks', 'thx', 'test', '测试',
]);

/** 读出会话标题元数据（兼容没有新字段的旧记录）。 */
export function sessionTitleMeta(session = {}) {
  // 读侧防御：空串/纯空白/旧版字面量「空」都按默认占位（不把污染标题当有效标题）。
  const title = isPlaceholderSessionTitle(session) ? DEFAULT_TITLE : (String(session?.title ?? '').trim() || DEFAULT_TITLE);
  const isDefault = title === DEFAULT_TITLE;
  let source = session.titleSource;
  if (!TITLE_SOURCES.includes(source)) source = isDefault ? 'default' : 'legacy';
  let status = session.titleStatus;
  if (!TITLE_STATUSES.includes(status)) {
    status = source === 'manual' ? 'locked' : (source === 'auto' ? 'generated' : 'none');
  }
  const attempts = Number.isInteger(session.titleAttempts) && session.titleAttempts > 0 ? session.titleAttempts : 0;
  const usage = session.titleUsage && typeof session.titleUsage === 'object' ? session.titleUsage : null;
  return {
    title,
    titleSource: source,
    titleStatus: status,
    titleLocked: session.titleLocked === true || source === 'manual',
    titleGeneratedAt: typeof session.titleGeneratedAt === 'string' ? session.titleGeneratedAt : null,
    titleAttempts: attempts,
    titleError: typeof session.titleError === 'string' ? session.titleError : '',
    titleModel: typeof session.titleModel === 'string' ? session.titleModel : '',
    titleUsage: usage,
    titleDurationMs: Number.isFinite(session.titleDurationMs) ? session.titleDurationMs : null,
  };
}

/**
 * 这一轮有没有实质内容：空输入、纯标点/emoji、纯问候不算；
 * 带附件算（附件本身就是内容）。
 */
export function isEffectiveTurn(text, attachments = []) {
  if (Array.isArray(attachments) && attachments.some((item) => item && (item.name || item.url))) return true;
  const raw = String(text ?? '').trim();
  if (raw === '') return false;
  const stripped = raw.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
  if (stripped === '') return false;
  if (stripped.length <= 12 && GREETINGS.has(stripped)) return false;
  if (/^(哈|h)+$/i.test(stripped)) return false;
  return true;
}

/** 模型输出归一成标题：去引号/前缀/尾标点，压空白，限长（优先在标点或空格处截）。 */
export function normalizeGeneratedTitle(raw, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  let text = String(raw ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (text === '') return '';
  text = text.replace(/^(?:会话)?标题\s*[:：]\s*/i, '').replace(/^title\s*[:：]\s*/i, '');
  text = text.replace(/^[\s"'“”‘’「」『』《》【】\[\]()（）]+/, '').replace(/[\s"'“”‘’「」『』《》【】\[\]()（）]+$/, '');
  text = text.replace(/[。．.!！?？;；:：,，、\s]+$/g, '').trim();
  text = text.replace(/\s+/g, ' ');
  if (text === '' || text === DEFAULT_TITLE) return '';
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 4 ? Math.floor(Number(maxChars)) : DEFAULT_MAX_CHARS;
  if (text.length > limit) {
    const head = text.slice(0, limit);
    const cut = Math.max(head.lastIndexOf(' '), head.lastIndexOf('，'), head.lastIndexOf(','), head.lastIndexOf('、'));
    text = (cut >= Math.floor(limit / 2) ? head.slice(0, cut) : head).trim();
  }
  return text === DEFAULT_TITLE ? '' : text;
}

/** 标题配置：models.json 的 title 区（provider/model/maxChars/maxAttempts/maxOutputTokens/timeoutMs/enabled），
 *  也接受 roles.title；MY_AGENT_AUTO_TITLE=off 可整体关闭。
 *  未配置 provider/model 时固定用 AI Gateway Hub 的 hy4flash-free（提供者 workbuddy）+ 唯一思考档位 high，不跟委员当前模型走。 */
export function resolveTitleConfig({ catalog = null, env = process.env } = {}) {
  const models = catalog ?? readJson(path.join(ROOT, 'models.json'), { providers: {} });
  const raw = models?.title && typeof models.title === 'object' ? models.title : {};
  const role = models?.roles?.title;
  const num = (value, fallback, min = 1) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
  };
  let enabled = raw.enabled !== false;
  const envValue = env.MY_AGENT_AUTO_TITLE;
  if (envValue !== undefined && envValue !== '') {
    if (/^(0|off|false|no)$/i.test(String(envValue))) enabled = false;
    else if (/^(1|on|true|yes)$/i.test(String(envValue))) enabled = true;
  }
  const configuredProvider = typeof raw.provider === 'string' && raw.provider !== ''
    ? raw.provider
    : (typeof role?.provider === 'string' ? role.provider : '');
  const configuredModel = typeof raw.model === 'string' && raw.model !== ''
    ? raw.model
    : (typeof role?.model === 'string' ? role.model : '');
  const provider = configuredProvider && configuredModel ? configuredProvider : AUX_MODEL.provider;
  const model = configuredProvider && configuredModel ? configuredModel : AUX_MODEL.model;
  return {
    enabled,
    provider,
    model,
    maxChars: num(raw.maxChars, DEFAULT_MAX_CHARS, 4),
    maxAttempts: num(raw.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1),
    maxOutputTokens: num(raw.maxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS, 8),
    timeoutMs: num(raw.timeoutMs, DEFAULT_TIMEOUT_MS, 1000),
  };
}

/** 给标题请求准备 llm：配置指定了 provider/model 就用它，否则固定 Gateway workbuddy/hy4flash-free；
 *  统一 temperature 0 + 模型唯一思考档位 high（输出预算默认 512 token）。 */
export function resolveTitleLlm(member, config = {}) {
  const provider = config.provider || AUX_MODEL.provider;
  const model = config.model || AUX_MODEL.model;
  const level = config.thinkingLevel || AUX_MODEL.thinkingLevel;
  const target = { ...(member ?? {}), model: { provider, model, thinkingLevel: level } };
  const llm = loadModel(target);
  return {
    baseUrl: llm.baseUrl,
    apiKey: llm.apiKey,
    gatewayProvider: llm.gatewayProvider,
    model: llm.model,
    maxTokens: config.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: 0,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    thinkingType: llm.thinkingType,
    reasoningEffort: llm.reasoningEffort,
    thinking: llm.thinking,
  };
}

function buildTitleMessages({ userText, answer, attachments, maxChars }) {
  const NL = String.fromCharCode(10);
  const clip = (value, max) => {
    const text = String(value ?? '').trim();
    return text.length > max ? `${text.slice(0, max)}…` : text;
  };
  const attachmentNames = (Array.isArray(attachments) ? attachments : [])
    .map((item) => String(item?.name ?? '').replace(/^\/uploads\//, ''))
    .filter(Boolean)
    .slice(0, 5);
  const lines = [
    `用户：${clip(userText, 1200)}`,
  ];
  if (attachmentNames.length) lines.push(`附件：${attachmentNames.join('、')}`);
  if (String(answer ?? '').trim() !== '') lines.push(`助手：${clip(answer, 1200)}`);
  const system = [
    `你给一段对话生成会话标题。只输出标题本身，不要解释、不要引号、不要编号。`,
    `要求：一句短语，不超过 ${maxChars} 个字符；用对话的主要语言；概括主题，不要照抄原句。`,
    `如果内容没有实质主题，只输出空。`,
  ].join(NL);
  return [
    { role: 'system', content: system },
    { role: 'user', content: lines.join(NL) },
  ];
}

/** 调模型生成标题。返回 { ok, title, usage, error }；网络/模型错误不抛，由调用方决定怎么记。 */
export async function generateTitleWithModel({ llm, userText, answer = '', attachments = [], maxChars = DEFAULT_MAX_CHARS, timeoutMs = DEFAULT_TIMEOUT_MS, signal } = {}) {
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
  timer.unref?.();
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  let text = '';
  try {
    const client = createModelClient({ config: llm });
    const result = await client.generate({
      messages: buildTitleMessages({ userText, answer, attachments, maxChars }),
      temperature: 0,
      maxTokens: llm.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      timeoutMs: llm.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      keepEvents: false,
      onEvent: (event) => {
        if (event.type !== 'usage.updated' || !event.usage) return;
        const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
        usage.prompt_tokens += n(event.usage.prompt_tokens);
        usage.completion_tokens += n(event.usage.completion_tokens);
        usage.total_tokens += n(event.usage.total_tokens);
      },
      signal: controller.signal,
    });
    if (result.status === 'failed' || result.status === 'cancelled') {
      return { ok: false, title: '', usage, error: `TITLE_REQUEST_FAILED:${String(result.error?.message ?? 'model failed')}` };
    }
    text = result.text ?? '';
  } catch (error) {
    return { ok: false, title: '', usage, error: `TITLE_REQUEST_FAILED:${String(error?.message ?? error)}` };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  const checked = validateTitleText(normalizeGeneratedTitle(text, { maxChars }));
  if (!checked.ok) return { ok: false, title: '', usage, error: checked.error };
  return { ok: true, title: checked.title, usage, error: '' };
}

/** 标题出口校验：空字符串/纯空白一律按失败处理，不能当成成功写回会话标题。 */
export function validateTitleText(value) {
  const title = String(value ?? '').trim();
  if (title === '') return { ok: false, title: '', error: 'TITLE_EMPTY' };
  return { ok: true, title, error: '' };
}

function findSession(member, sessionId) {
  return (member?.sessions ?? []).find((item) => item.id === sessionId) ?? null;
}

/** 只改会话上的标题字段并落盘：重新读 member 再写，不覆盖这一轮里用户改的模型/名字/其他会话。 */
export function patchSessionTitle(memberId, sessionId, mutate, { load = loadMember, save = saveMember } = {}) {
  let fresh;
  try { fresh = load(memberId); } catch { return { ok: false, reason: 'member_missing' }; }
  const session = findSession(fresh, sessionId);
  if (!session) return { ok: false, reason: 'session_missing' };
  const result = mutate(session, fresh);
  if (result === false) return { ok: false, reason: 'not_applied' };
  save(fresh);
  return { ok: true, session };
}

/** 是否还应该自动命名（不覆盖手动/已有标题/已生成/已放弃的）。 */
export function shouldAutoTitle(session, config = {}) {
  const meta = sessionTitleMeta(session);
  if (meta.titleLocked || meta.titleSource === 'manual') return false;
  if (meta.titleSource === 'auto' || meta.titleStatus === 'generated') return false;
  if (meta.titleSource === 'legacy') return false;
  if (meta.title !== DEFAULT_TITLE && meta.titleSource !== 'rule') return false;
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (meta.titleAttempts >= maxAttempts) return false;
  return true;
}

/** 首轮结束时的即时占位标题：规则截取；不改锁定/已自动命名的会话。 */
export function applyProvisionalTitle(session, text, attachments = []) {
  const meta = sessionTitleMeta(session);
  if (meta.titleLocked || meta.titleSource === 'manual' || meta.titleSource === 'auto' || meta.titleStatus === 'generated') return false;
  if (meta.titleSource === 'legacy') return false;
  const effective = isEffectiveTurn(text, attachments);
  const hasAny = String(text ?? '').trim() !== '' || (Array.isArray(attachments) && attachments.length > 0);
  if (!hasAny) return false;
  if (meta.title === DEFAULT_TITLE || meta.titleSource === 'default' || meta.titleSource === 'rule') {
    session.title = suggestTitle(String(text ?? '').trim() || (attachments?.[0]?.name ?? '附件'));
    session.titleSource = 'rule';
    session.titleStatus = effective ? 'pending' : 'skipped';
    session.titleGeneratedAt = null;
    return true;
  }
  return false;
}

const inflight = new Set();

function inflightKey(memberId, sessionId) {
  return `${memberId}/${sessionId}`;
}

/**
 * 尝试自动命名一次（可 await，测试直接用）。
 * 返回 { ok, reason?, title?, session? }：
 *   ok:true  生成并写回
 *   ok:false 原因：disabled / not_effective / locked / already_generated / legacy / attempts_exhausted /
 *            session_missing / member_missing / model_unavailable / inflight / failed
 */
export async function maybeAutoTitle(args = {}) {
  const member = args.member;
  if (!member?.id || !args.sessionId) return { ok: false, reason: 'bad_input' };
  const key = inflightKey(member.id, args.sessionId);
  if (inflight.has(key)) return { ok: false, reason: 'inflight' };
  inflight.add(key);
  try {
    return await runAutoTitle(args);
  } finally {
    inflight.delete(key);
  }
}

async function runAutoTitle({
  member, sessionId, userText, answer = '', attachments = [],
  config = null, llm = null, signal,
  load = loadMember, save = saveMember, now = () => new Date(),
} = {}) {
  const cfg = config ?? resolveTitleConfig();
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  if (!isEffectiveTurn(userText, attachments)) {
    // 记一次 skipped，但不算尝试次数：下一轮有实质内容仍可自动命名。
    patchSessionTitle(member.id, sessionId, (session) => {
      if (!shouldAutoTitle(session, cfg)) return false;
      session.titleStatus = 'skipped';
      return true;
    }, { load, save });
    return { ok: false, reason: 'not_effective' };
  }
  const startedAt = Date.now();
  {
    let fresh;
    try { fresh = load(member.id); } catch { return { ok: false, reason: 'member_missing' }; }
    const session = findSession(fresh, sessionId);
    if (!session) return { ok: false, reason: 'session_missing' };
    const meta = sessionTitleMeta(session);
    if (meta.titleLocked || meta.titleSource === 'manual') return { ok: false, reason: 'locked' };
    if (meta.titleSource === 'auto' || meta.titleStatus === 'generated') return { ok: false, reason: 'already_generated' };
    if (meta.titleSource === 'legacy') return { ok: false, reason: 'legacy' };
    if (meta.titleAttempts >= (cfg.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) return { ok: false, reason: 'attempts_exhausted' };

    // 先记一次尝试（pending），这样并发/崩溃后不会无限重试；失败保留规则标题。
    const marked = patchSessionTitle(member.id, sessionId, (target) => {
      if (!shouldAutoTitle(target, cfg)) return false;
      target.titleStatus = 'pending';
      target.titleAttempts = (Number.isInteger(target.titleAttempts) ? target.titleAttempts : 0) + 1;
      target.titleError = '';
      return true;
    }, { load, save });
    if (!marked.ok) return { ok: false, reason: marked.reason ?? 'not_applied' };

    let titleLlm = llm;
    if (!titleLlm) {
      try { titleLlm = resolveTitleLlm(member, cfg); }
      catch (error) {
        const errorText = String(error?.message ?? error).slice(0, 200);
        patchSessionTitle(member.id, sessionId, (target) => {
          if (sessionTitleMeta(target).titleLocked) return false;
          target.titleStatus = 'failed';
          target.titleError = errorText;
          return true;
        }, { load, save });
        return { ok: false, reason: 'model_unavailable', error: errorText };
      }
    }

    const result = await generateTitleWithModel({
      llm: titleLlm, userText, answer, attachments, maxChars: cfg.maxChars, timeoutMs: cfg.timeoutMs, signal,
    });
    const durationMs = Date.now() - startedAt;
    if (!result.ok) {
      patchSessionTitle(member.id, sessionId, (target) => {
        if (sessionTitleMeta(target).titleLocked) return false;
        target.titleStatus = 'failed';
        target.titleError = String(result.error ?? 'failed').slice(0, 200);
        return true;
      }, { load, save });
      return { ok: false, reason: 'failed', error: result.error };
    }
    const generatedAt = now().toISOString();
    const applied = patchSessionTitle(member.id, sessionId, (target) => {
      const current = sessionTitleMeta(target);
      if (current.titleLocked || current.titleSource === 'manual') return false; // 生成期间用户手动改名了：以用户为准
      target.title = result.title;
      target.titleSource = 'auto';
      target.titleStatus = 'generated';
      target.titleGeneratedAt = generatedAt;
      target.titleError = '';
      target.titleModel = titleLlm.model ?? '';
      target.titleUsage = result.usage && Number(result.usage.total_tokens) > 0 ? result.usage : null;
      target.titleDurationMs = durationMs;
      return true;
    }, { load, save });
    if (!applied.ok) return { ok: false, reason: applied.reason ?? 'not_applied' };
    return { ok: true, title: result.title, session: applied.session, usage: result.usage ?? null, durationMs };
  }
}

/** 一轮成功结束后调用：不 await、不抛错，失败只记在会话元数据上。返回 Promise 供测试等待。 */
export function scheduleAutoTitle(args = {}) {
  const key = inflightKey(args.member?.id ?? '', args.sessionId ?? '');
  if (!args.member?.id || !args.sessionId || inflight.has(key)) return Promise.resolve({ ok: false, reason: 'inflight' });
  // 同步占位：两次几乎同时的调用不会都进生成。
  inflight.add(key);
  const promise = Promise.resolve()
    .then(() => runAutoTitle(args))
    .catch((error) => ({ ok: false, reason: 'error', error: String(error?.message ?? error) }))
    .finally(() => { inflight.delete(key); });
  return promise;
}

/** 用户主动「重新生成标题」：用当前模型重新生成，不受锁定/次数限制；成功后 titleSource=auto、titleLocked=false。 */
export async function regenerateTitle({
  member, sessionId, userText = '', answer = '', attachments = [],
  config = null, llm = null, signal, load = loadMember, save = saveMember, now = () => new Date(),
  generate = generateTitleWithModel,
} = {}) {
  if (!member?.id || !sessionId) return { ok: false, reason: 'bad_input' };
  const cfg = config ?? resolveTitleConfig();
  if (!cfg.enabled) return { ok: false, reason: 'disabled' };
  const startedAt = Date.now();
  const titleLlm = llm ?? resolveTitleLlm(member, cfg);
  const result = await generate({
    llm: titleLlm, userText, answer, attachments, maxChars: cfg.maxChars, timeoutMs: cfg.timeoutMs, signal,
  });
  // 即使底层返回 ok:true，也要在写回前再核对标题非空/非纯空白；失败时不 patchSessionTitle，原标题原样保留。
  const checked = validateTitleText(result?.title);
  if (!result?.ok || !checked.ok) {
    return { ok: false, reason: 'failed', error: result?.error || checked.error || 'failed' };
  }
  const applied = patchSessionTitle(member.id, sessionId, (target) => {
    if (!validateTitleText(result.title).ok) return false;
    target.title = checked.title;
    target.titleSource = 'auto';
    target.titleStatus = 'generated';
    target.titleLocked = false;
    target.titleGeneratedAt = now().toISOString();
    target.titleError = '';
    target.titleModel = titleLlm.model ?? '';
    target.titleUsage = result.usage && Number(result.usage.total_tokens) > 0 ? result.usage : null;
    target.titleDurationMs = Date.now() - startedAt;
    return true;
  }, { load, save });
  if (!applied.ok) return { ok: false, reason: applied.reason ?? 'not_applied' };
  return { ok: true, title: checked.title, session: applied.session };
}

export const _test = { inflight };
