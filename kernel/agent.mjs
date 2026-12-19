// 我们自己的 agent 循环：系统提示词 + 历史 + 这句 → 模型 → 工具 → 再循环，直到交回正文。
// 事件形状与面板约定的 NDJSON 一致：
//   session / status / thinking / text / tool_call / tool_result / final
// 约定：thinking 是增量（前端追加），text 是累计全文（前端覆盖）。
import { streamChat } from './llm.mjs';
import { createRuntime } from './mcp/manager.mjs';
import { isParallelReadOnly, isPlanAllowed, isToolAllowedForMember } from './mcp/policy.mjs';
import { permissionLevelOf } from './permissions.mjs';
import { composeSystemPrompt } from './prompt/composer.mjs';
import { sessionExecutionContext, redactSensitiveText } from './execution-context.mjs';
import { appendHistoryLocked, sessionFile, appendEvent } from './session.mjs';
import { loadActiveLine } from './conversation.mjs';
import { defaultHookRegistry } from './hooks.mjs';
import { queueFileOf, takeQueue, appendQueueMany } from './queue.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import pathMod from 'node:path';
import { fileURLToPath } from 'node:url';

export { createRuntime } from './mcp/manager.mjs';
export { isParallelReadOnly, isPlanAllowed, isToolAllowedForMember } from './mcp/policy.mjs';
export { renderMcpInstructions } from './prompt/composer.mjs';

// 步数不再设上限（2026-12-12 用户要求）：只受停止信号与模型自己交回 final 约束。
// 保留 llm.maxSteps 作为可选的手动阔值（models.json 里显式写了才会生效）。
const DEFAULT_MAX_STEPS = Infinity;
// 工具结果不截断（2026-12-13 用户令「不要加限制」）：原来 8000 字符保头保尾，
// 中间被挖掉，模型看不到全量。设 0 表示不切。
const RESULT_CLIP_CHARS = 0;

// 同类调用的防刷阀也关掉（2026-12-13）：用 Infinity 而不是删代码，
// 哪天真要重新收紧，改这一个数就行。
const TOOL_CONSECUTIVE_LIMIT = Infinity;
const VOLATILE_KEY = /^(time|timestamp|ts|date|datetime|now|at|updatedat|createdat|nonce|random|requestid|traceid|sessionid)$/i;
const ISO_TIME = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g;

/** 参数归一化：去掉时间戳、随机数这类每轮都变的字段，避免重复检测被绕过。 */
export function normalizeArgs(value, depth = 0) {
  if (depth > 4) return '…';
  if (Array.isArray(value)) return value.map((item) => normalizeArgs(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = VOLATILE_KEY.test(key) ? '<var>' : normalizeArgs(value[key], depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return value.replace(ISO_TIME, '<time>');
  return value;
}

export function callFingerprint(name, rawArgs) {
  // 用哈希而不是截断：长参数（edit 的 oldText、write 的 content）截到 300 字后，
  // 前缀相同但内容不同的两次调用会被误判成重复。
  // 参数坏了也要参与指纹：以前坏 JSON 统一变成 {}，不同的坏调用会被当成同一个调用。
  const parsed = parseArgs(rawArgs);
  const normalized = parsed.ok ? JSON.stringify(normalizeArgs(parsed.value)) : `INVALID:${String(rawArgs ?? '')}`;
  return `${name}::${crypto.createHash('sha1').update(normalized).digest('hex')}`;
}

function clipResult(text) {
  const value = String(text ?? '');
  if (RESULT_CLIP_CHARS <= 0 || value.length <= RESULT_CLIP_CHARS) return value;
  const headLen = Math.floor(RESULT_CLIP_CHARS * 0.75);
  const tailLen = RESULT_CLIP_CHARS - headLen;
  // 不要把代理对切成半个字符。
  const head = value.slice(0, headLen).replace(/[\uD800-\uDBFF]$/, '');
  const tail = value.slice(-tailLen).replace(/^[\uDC00-\uDFFF]/, '');
  const omitted = value.length - head.length - tail.length;
  return `${head}${String.fromCharCode(10, 10)}…（已截断 ${omitted} 字符；要看全文用 read 分段读，或让工具把结果落盘）…${String.fromCharCode(10, 10)}${tail}`;
}
// ---------------- 工具结果治理与多模态（2026-12-18） ----------------
// 工具输出先安全处理（凭据脱敏），再按类别治理：只对超过阈值的输出做摘录，并把全文落盘成可恢复引用；
// 落盘失败就不裁（不能给一个「恢复不了」的摘要）。图片按 MCP ImageContent 保留，能否内联看模型能力。
const TOOL_RESULT_GOVERN_LIMIT = 8000;
const IMAGE_INLINE_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_MAX_COUNT = 4;
const IMAGE_EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

function toolResultsDir() {
  return pathMod.join(ROOT_DIR, 'temp', 'mcp-results');
}

function saveToolArtifact(callId, text) {
  try {
    const dir = pathMod.join(toolResultsDir(), 'tools');
    fs.mkdirSync(dir, { recursive: true });
    const safe = String(callId ?? 'tool').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'tool';
    const file = pathMod.join(dir, `${safe}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}.txt`);
    fs.writeFileSync(file, text, 'utf8');
    return file;
  } catch { return null; }
}

/** 大工具结果的分类治理：超过阈值才走；按类别保留摘录并落盘全文；没有真实恢复路径时不裁。 */
export function governToolResultText({ tool = '', text = '', callId = '' } = {}) {
  const raw = String(text ?? '');
  if (raw.length <= TOOL_RESULT_GOVERN_LIMIT) return { text: raw, category: null, truncated: false, savedFile: null };
  let governed;
  try { governed = governToolOutput({ tool, text: raw, maxChars: TOOL_RESULT_GOVERN_LIMIT }); } catch { return { text: raw, category: null, truncated: false, savedFile: null }; }
  if (!governed.truncated) return { text: raw, category: governed.category, truncated: false, savedFile: null };
  const file = saveToolArtifact(callId, raw);
  if (!file) return { text: raw, category: governed.category, truncated: false, savedFile: null };
  const note = `\n\n（工具输出较长：按类别「${governed.category}」保留摘录；原文 ${raw.length} 字符 / ${Buffer.byteLength(raw, 'utf8')} 字节已存盘：${file}；需要时用 read 分段读全文）`;
  return { text: `${governed.excerpt}${note}`, category: governed.category, truncated: true, savedFile: file };
}

/** 把 MCP 返回的图片写到 temp/mcp-results/images/，返回可引用的元数据（base64 不再进事件/日志）。 */
function persistToolImages(callId, images = []) {
  const list = Array.isArray(images) ? images : [];
  const out = [];
  for (let index = 0; index < Math.min(list.length, IMAGE_MAX_COUNT); index += 1) {
    const image = list[index];
    if (!image || typeof image.data !== 'string' || image.data === '') continue;
    let buffer;
    try { buffer = Buffer.from(image.data, 'base64'); } catch { continue; }
    if (buffer.length === 0) continue;
    const mimeType = String(image.mimeType || 'image/png').toLowerCase();
    const ext = IMAGE_EXT_BY_MIME[mimeType] ?? 'png';
    let file = null;
    try {
      const dir = pathMod.join(toolResultsDir(), 'images');
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(callId ?? 'tool').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'tool';
      file = pathMod.join(dir, `${safe}-${index}.${ext}`);
      fs.writeFileSync(file, buffer);
    } catch { file = null; }
    out.push({ path: file, mimeType, bytes: buffer.length, data: image.data, inline: buffer.length <= IMAGE_INLINE_MAX_BYTES });
  }
  if (list.length > IMAGE_MAX_COUNT) out.push({ overflow: list.length - IMAGE_MAX_COUNT });
  return out;
}

/** 组装 role=tool 的 content：支持视觉 → image_url 数组；不支持 → 明说看不到图，不假装看过。 */
function buildToolMessageContent({ text, images = [], vision = true } = {}) {
  const real = images.filter((item) => typeof item.mimeType === 'string');
  const overflow = images.find((item) => Number.isInteger(item.overflow))?.overflow ?? 0;
  if (real.length === 0 && overflow === 0) return { content: text };
  const describe = real.map((item, index) => `第 ${index + 1} 张：${item.mimeType}，${item.bytes} 字节${item.path ? `，文件 ${item.path}` : ''}`).join('；');
  const more = overflow > 0 ? `；另有 ${overflow} 张图片因数量上限未处理` : '';
  if (!vision) {
    return { content: `${text}\n\n（工具返回了 ${real.length} 张图片，但当前模型不支持图像输入，看不到图片内容：${describe}${more}。不要假装看过图；要看图请换支持视觉的模型。）` };
  }
  const parts = [{ type: 'text', text: `${text}\n\n（工具返回了 ${real.length} 张图片，已随本条消息附图：${describe}${more}）` }];
  for (const item of real) {
    if (item.inline) parts.push({ type: 'image_url', image_url: { url: `data:${item.mimeType};base64,${item.data}` } });
    else parts.push({ type: 'text', text: `（${item.mimeType} 图片 ${item.bytes} 字节超过内联上限，未发送图片本体；文件在 ${item.path}）` });
  }
  return { content: parts };
}

// 工具调用日志/面板参数里的敏感字段名：只改事件副本，不动真正传给工具的 args。
const SENSITIVE_ARG_KEY = /(?:password|passwd|pwd|secret|token|api[-_]?key|authorization|cookie|credential|private[-_]?key|access[-_]?key)/i;
/** 敏感参数脱敏副本：对象/数组递归，敏感键整值打码，普通字符串走统一凭据形态脱敏。 */
export function scrubToolInput(value, depth = 0) {
  if (depth > 6) return '…';
  if (Array.isArray(value)) return value.map((item) => scrubToolInput(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SENSITIVE_ARG_KEY.test(key) ? '[redacted]' : scrubToolInput(inner, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return redactSensitiveText(value);
  return value;
}
// 同一工具 + 同一参数连续调用超过这个次数就判空转。2026-12-13 按用户令关掉（Infinity）；
// 这条是 2026-12-11 一轮里 memory_context 同参被调了 145 次之后才加的。
const TOOL_REPEAT_LIMIT = Infinity;

/**
 * 给 assistant 消息补 reasoning_content（只在 provider 需要时）。
 * 空串也要带上：DeepSeek 在带 tools 的轮次里认这个字段，缺了与空串不是一回事。
 * 这条字段只写进 kernel 的模型历史，不进 sessions/ 的 transcript。
 */
function withReasoning(message, reasoning, llm) {
  if (!llm?.reasoningContent) return message;
  if (!Array.isArray(message.tool_calls) && message.content === null) return message;
  return { ...message, reasoning_content: reasoning ?? '' };
}

/**
 * 发给上游前按当前 provider 修剪历史：
 * DeepSeek 要 reasoning_content，别的提供方多数不认识这个字段（严格的会直接 400）。
 * 会话中途换模型时，历史里可能还留着上一个模型写下的字段，发之前统一摘掉。
 * Host 内部字段（_mid / _line 等下划线开头）永远不发给上游。
 */
function messagesForWire(messages, llm) {
  return messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const hasInternal = Object.keys(message).some((key) => key.startsWith('_'));
    const dropReasoning = !llm?.reasoningContent && 'reasoning_content' in message;
    if (!hasInternal && !dropReasoning) return message;
    const clean = {};
    for (const [key, value] of Object.entries(message)) {
      if (key.startsWith('_')) continue;
      if (key === 'reasoning_content' && dropReasoning) continue;
      clean[key] = value;
    }
    return clean;
  });
}

/**
 * 解析工具参数。非法 JSON / 非对象一律算错误：返回 { ok:false, error }，
 * 由调用方回一条结构化 tool_result 并且不执行——不能像以前那样静默变成空对象继续跑。
 */
function parseArgs(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: {} };
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: true, value: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      error: `TOOL_ARGS_INVALID:参数不是合法 JSON（${String(error?.message ?? error)}）；按工具签名重新给出一个对象参数`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `TOOL_ARGS_INVALID:参数必须是对象，收到的是 ${Array.isArray(parsed) ? 'array' : typeof parsed}`,
    };
  }
  return { ok: true, value: parsed };
}

// ---------------- 图片附件 ----------------
// 面板把图片存成 data/uploads/xxx.png，消息里是 ![](/uploads/xxx.png)。
// 默认按「能看图」处理：图片一律转成 image_url 发过去，让上游去决定收不收。
// 2026-12-12 的教训：缺声明时按名字猜（deepseek 不在关键词里）会把图默默丢掉，
// 还注入一句「你看不到图」，模型于是以为自己真看不到。宁可让上游报 400，也不要骗自己。
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
// 项目根：优先 MY_AGENT_HOME（run.mjs 与测试都靠它指向一份独立副本），否则是本仓库。
const ROOT_DIR = process.env.MY_AGENT_HOME
  ? pathMod.resolve(process.env.MY_AGENT_HOME)
  : pathMod.dirname(pathMod.dirname(fileURLToPath(import.meta.url)));

function imageAttachments(text) {
  const out = [];
  for (const match of String(text ?? '').matchAll(/!\[[^\]]*\]\(\/uploads\/([A-Za-z0-9._-]+)\)/g)) {
    const name = match[1];
    const ext = pathMod.extname(name).slice(1).toLowerCase().replace('jpg', 'jpeg');
    // 旧消息里可能把 PDF 等非图片也写成 markdown，不能把它们塞进 image_url。
    if (!IMAGE_EXT.has(ext)) continue;
    try {
      const buf = fs.readFileSync(pathMod.join(ROOT_DIR, 'data', 'uploads', name));
      out.push({ mime: `image/${ext}`, base64: buf.toString('base64'), name });
    } catch {
      /* 文件不在就当没有 */
    }
  }
  return out;
}

// 能直接当文本读的扩展名。PDF 走 pdftotext 生成的 .txt，Office 系列目前提不出文字。
const TEXT_ATTACHMENT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'json', 'jsonl', 'log', 'yml', 'yaml', 'xml', 'html', 'htm', 'ini', 'toml', 'js', 'ts', 'mjs', 'cjs', 'py', 'css', 'sh', 'bat', 'ps1']);
const OFFICE_ATTACHMENT_EXT = new Set(['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt']);
// 单个附件最多塞这么多字符进上下文；超了截断并写明，别让一份日志把一轮撑爆。
const ATTACHMENT_TEXT_MAX = 200 * 1024;

/**
 * 把非图片附件变成给模型看的文字说明。
 * 以前读的是 `${原文件名}.txt`（例如 报告.md.txt），而上传存的是 file-xxx.md，
 * 所以所有 TXT、MD、CSV、JSON 都被当成「没有可提取的文字」——模型根本没看到内容。
 * 现在按存储名找：文本直接读，PDF 读 pdftotext 的 .txt，Office 明确说提不出来。
 * 导出是为了测试能直接验「文件真的进了模型请求」。
 */
export function fileTextNote(extra) {
  const dir = pathMod.join(ROOT_DIR, 'data', 'uploads');
  const items = [];
  for (const item of extra.filter((it) => !it.isImage)) {
    const stored = String(item.name ?? '').replace(/^\/uploads\//, '');
    if (stored === '') continue;
    const ext = pathMod.extname(stored).slice(1).toLowerCase();
    const pathOf = (file) => pathMod.join(dir, file);
    let source = '';
    if (TEXT_ATTACHMENT_EXT.has(ext)) source = pathOf(stored);
    else if (ext === 'pdf') source = pathOf(`${stored}.txt`);
    let text = '';
    let failure = '';
    if (source !== '') {
      try {
        const raw = fs.readFileSync(source, 'utf8');
        text = raw.trim();
        if (text === '') failure = '文件是空的';
        else if (text.length > ATTACHMENT_TEXT_MAX) {
          text = `${text.slice(0, ATTACHMENT_TEXT_MAX)}\n（后略：附件超过 ${Math.round(ATTACHMENT_TEXT_MAX / 1024)}KB，只送前半段）`;
        }
      } catch {
        failure = ext === 'pdf' ? 'PDF 没有转出文字（可能没有 pdftotext，或这份 PDF 是扫描件）' : '文件读不出来';
      }
    } else if (OFFICE_ATTACHMENT_EXT.has(ext)) {
      failure = '这种 Office 格式目前不能可靠提取文字，模型看不到它的内容';
    } else {
      failure = '这种格式不能当文本读';
    }
    items.push(text !== ''
      ? `【附件 ${stored} 的文字内容】${String.fromCharCode(10)}${text}`
      : `- ${stored}：${failure}。不要假装读过它，也不要去读它的二进制。`);
  }
  if (items.length === 0) return '';
  return `${String.fromCharCode(10, 10)}（附件：${String.fromCharCode(10)}${items.join(String.fromCharCode(10, 10))}）`;
}

function withVision(text, model, attachmentList, declared) {
  const images = [];
  const seen = new Set();
  const add = (item) => {
    const key = String(item.name ?? '');
    if (key !== '' && seen.has(key)) return;
    if (key !== '') seen.add(key);
    images.push(item);
  };
  for (const item of imageAttachments(text)) add(item);
  // 附件既可能来自消息结构化字段，也可能来自正文里的 markdown（旧数据）
  const extra = (Array.isArray(attachmentList) ? attachmentList : [])
    .filter((item) => item && typeof item.url === 'string')
    .map((item) => ({
      name: item.url.split('/').pop(),
      // SVG 也算 image/*，但视觉接口通常不收；只认光栅图。
      isImage: item.isImage === true || /^image\/(png|jpeg|webp|gif)$/i.test(String(item.type ?? '')),
    }));
  if (extra.length) {
    const dir = pathMod.join(ROOT_DIR, 'data', 'uploads');
    for (const item of extra) {
      if (!item.isImage) continue;
      try {
        const buf = fs.readFileSync(pathMod.join(dir, item.name));
        const ext = pathMod.extname(item.name).slice(1).toLowerCase().replace('jpg', 'jpeg');
        add({ mime: `image/${ext}`, base64: buf.toString('base64'), name: item.name });
      } catch {}
    }
  }
  const dropped = Math.max(0, images.length - 4);
  const dropNote = dropped > 0
    ? `${String.fromCharCode(10, 10)}（这次附了 ${images.length} 张图，只能送前 4 张；后 ${dropped} 张没有送。请告诉用户这一点。）`
    : '';
  if (images.length === 0 && extra.length === 0) return null;
  // input 声明里显式写了没有 image 才当不支持；其余（true 或没声明）一律当支持。
  const supportsVision = declared !== false;
  if (!supportsVision) {
    // 说清绝对路径 + 明确“别去找这个文件”：否则模型会把 /uploads/... 当相对路径，
    // 一路 ls 整个盘，40 步烧光（2026-12-11 实测）。
    const note = images
      .map((item) => `（用户附了一张图，文件在 ${pathMod.join(ROOT_DIR, 'data', 'uploads', item.name)}；当前模型不支持看图，看不到图的内容。请直接告诉用户这一点，不要为了找它去读盘或 ls）`)
      .join(String.fromCharCode(10));
    const extraNote = fileTextNote(extra);
    return { text: `${text}${String.fromCharCode(10, 10)}${note}${extraNote}${dropNote}` };
  }
  return {
    parts: [
      { type: 'text', text: `${text}${fileTextNote(extra)}${dropNote}` },
      ...images.slice(0, 4).map((item) => ({ type: 'image_url', image_url: { url: `data:${item.mime};base64,${item.base64}` } })),
    ],
  };
}

// ---------------- 上下文管理（内嵌 Context Manager） ----------------
// 自动压缩、手动压缩、恢复与活动投影都归 kernel/context/；原文（kernel/<sid>.jsonl）不再被压缩改写。
// 这里保留旧导出（compactBudget / flattenForSummary）给既有调用与测试。
export { compactBudget, flattenForSummary } from './context/index.mjs';
import { prepareActiveContext, buildContextBreakdown, estimateMessagesTokens, buildContextPlan, partsFromPromptSections, governToolOutput } from './context/index.mjs';

/**
 * 本轮用量累加器：一步一次请求，每次都要把这一步的 usage 加进来。
 * 面板、落盘、今日统计都读这个总额；只留最后一步的 usage 会让多步的一轮少记一到两个数量级
 * （2026-12-13 实测：19 个有读数的轮次里 6 个是多步，少记 1.8～124 倍）。
 */
function newUsageTotal() {
  // known 区分「真实 0」与「提供方没给这个字段」：缺失字段不能当成 0 展示。
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0, known: { cached: false, reasoning: false } };
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  if (!total.known) total.known = { cached: false, reasoning: false };
  const given = (value) => value !== undefined && value !== null && Number.isFinite(Number(value));
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += num(usage.prompt_tokens);
  total.completion_tokens += num(usage.completion_tokens);
  total.total_tokens += num(usage.total_tokens);
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens;
  if (given(cached)) { total.cached_tokens += num(cached); total.known.cached = true; }
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens;
  if (given(reasoning)) { total.reasoning_tokens += num(reasoning); total.known.reasoning = true; }
  total.steps += 1;
}

export async function runTurn({ member, memberDir, sessionId, text, attachments, emit, signal, llm, runtime, mode, researchStage }) {
  const startedAt = Date.now();
  // 本轮从一开始就建累加器：历史压缩也算钱，压缩请求的 usage 也计进来。
  const turnUsage = newUsageTotal();
  // 这个会话的运行中队列：服务器写、这里在回合边界取
  const queuePath = queueFileOf(memberDir, sessionId);
  const requestedPlan = mode === 'plan' || mode === 'research_plan';
  const planMode = requestedPlan;
  const planStage = researchStage === 'planning' ? 'planning' : 'research';
  emit({ type: 'status', phase: 'turn_start', turn: 1, at: startedAt, mode: planMode ? 'research_plan' : 'normal', ...(planMode ? { stage: planStage } : {}) });
  appendEvent(memberDir, sessionId, { type: 'turn/start', turn: 1, mode: planMode ? 'research_plan' : 'normal', ...(planMode ? { stage: planStage } : {}) });

  const ownRuntime = runtime === undefined;
  const executionContext = member.executionContext ?? sessionExecutionContext(member, sessionId);
  const turnMember = executionContext ? { ...member, executionContext } : member;
  const active = runtime ?? await createRuntime({ member: turnMember, memberDir, emit, getSessionId: () => sessionId });
  const tools = active.tools;
  const roleAllowed = tools.filter((tool) => isToolAllowedForMember(tool, turnMember));
  const availableTools = planMode ? roleAllowed.filter((tool) => isPlanAllowed(tool, { stage: planStage })) : roleAllowed;

  // 上下文管理：先算活动投影；到阈值时由 Context Manager 自动压缩较早历史（原文保留、摘要失败不改上下文）。
  // 会话行（conversation line）：只把当前活动行的消息交给模型；编辑/截断/分支后这里自动看到新投影。
  const activeLine = loadActiveLine(memberDir, sessionId);
  const lineId = activeLine.lineId;
  // Hooks：生命周期扩展点（默认注册表为空；失败/超时不破坏主流程，不能修改权限）。
  await defaultHookRegistry.run('turn.started', { memberId: member?.id ?? '', sessionId, lineId, mode: planMode ? 'research_plan' : 'normal' });
  const historyTask = prepareActiveContext({
    memberDir, sessionId, llm, emit, signal, branchId: lineId, activeMessages: activeLine.messages,
    onUsage: (usage) => addUsage(turnUsage, usage),
  });
  const [contextResult, composed] = await Promise.all([
    historyTask,
    composeSystemPrompt({ member: turnMember, memberDir, sessionId, runtime: active, text, emit, planMode, researchStage: planStage }),
  ]);
  const history = contextResult.messages;
  if (contextResult.info?.compacted) {
    await defaultHookRegistry.run('context.compacted', { sessionId, blockId: contextResult.info.blockId ?? null, lineId });
  }
  // 给面板/用量详情的上下文读数（估算；真实占用仍以模型返回的 usage.prompt_tokens 为准）。
  const contextEstimate = {
    activeTokens: contextResult.info?.activeTokens ?? null,
    activeMessages: history.length,
    source: 'estimate',
    compacted: Boolean(contextResult.info?.compacted),
    compactReason: contextResult.info?.reason ?? '',
    blockId: contextResult.info?.blockId ?? null,
    branchId: contextResult.info?.branchId ?? lineId,
    lineId,
    compressedTokens: contextResult.info?.compressedTokens ?? null,
    recentTokens: contextResult.info?.recentTokens ?? null,
  };
  let system = composed.text;
  // Prompt 结构摘要（只记 section 名/来源/长度/估算 token 与指纹，不落正文，不含密钥；见 /prompt-diagnostics）
  try {
    appendEvent(memberDir, sessionId, {
      type: 'prompt/structure',
      sections: composed.meta.sections ?? [],
      totalChars: composed.meta.totalChars ?? system.length,
      totalTokens: composed.meta.totalTokens ?? null,
      tokenSource: composed.meta.tokenSource ?? 'estimate',
      fingerprint: composed.meta.fingerprint ?? null,
      rulesFiles: composed.meta.rulesFiles ?? [],
      rulesErrors: (composed.meta.rulesErrors ?? []).map((item) => ({ scope: item.scope, code: item.code })),
      skills: composed.meta.skills ?? [],
      mcpServices: composed.meta.mcpServices ?? [],
      memoryPrefetched: Boolean(composed.meta.memoryPrefetched),
      handoffLoaded: Boolean(composed.meta.handoffLoaded),
      goals: (composed.meta.goals ?? []).length,
      researchPlan: composed.meta.researchPlan ?? null,
    });
  } catch { /* 诊断记录失败不影响本轮 */ }
  if (planMode) emit({ type: 'status', phase: 'plan_mode', mode: 'research_plan', stage: planStage, blockedTools: tools.length - availableTools.length });
  else if (roleAllowed.length < tools.length) emit({ type: 'status', phase: 'permission_policy', permissionLevel: permissionLevelOf(turnMember), blockedTools: tools.length - roleAllowed.length });

  const messages = [
    // 系统提示词为空时不要塞一条空 system 消息：多数服务会把它当真，白白占一个位置的解析成本。
    ...(typeof system === 'string' && system.trim() !== '' ? [{ role: 'system', content: system }] : []),
    ...history,
    { role: 'user', content: text },
  ];
  // 这一轮新增的消息从这里开始；结束后整段落盘，失败也要落（否则模型下一轮不知道被问过什么）
  const turnStart = messages.length - 1;

  // 图片：支持视觉的模型走 image_url；不支持的至少让它知道用户附了图
  const vision = withVision(text, llm.model, attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
  if (vision) {
    messages[turnStart] = { role: 'user', content: vision.parts ?? vision.text };
  } else if (Array.isArray(attachments) && attachments.length > 0) {
    messages[turnStart] = { role: 'user', content: '（用户附了附件，但没有可以读取的内容）' };
  }
  // 用户原话产生即落盘（pi 的做法：每条消息 append 一次，不等整轮结束）
  await appendHistoryLocked(memberDir, sessionId, [messages[turnStart]], { lineId });
  // memory_context 在记忆已注入时隐藏，避免模型重复调用；人格/规则/技能索引不是模型工具，由 Host 直接组装。
  const hiddenTools = new Set();
  if (composed.meta?.memoryPrefetched) hiddenTools.add('mcp__memory__memory_context');
  const chatTools = availableTools.filter((tool) => !hiddenTools.has(tool.name));
  // 上下文预算拆分（本地估算）：System Prompt、历史消息、当前输入、附件、工具 Schema、输出预留分开记，供诊断与详情展示。
  let budgetBreakdown = null;
  try {
    budgetBreakdown = buildContextBreakdown({
      llm,
      systemChars: typeof system === 'string' ? system.length : 0,
      historyTokens: estimateMessagesTokens(history),
      inputChars: text.length,
      attachmentChars: (Array.isArray(attachments) ? attachments : []).reduce((sum, item) => sum + (Number.isFinite(Number(item?.size)) ? Number(item.size) : 0), 0),
      tools: chatTools,
    });
  } catch { /* 预算拆分失败不影响本轮 */ }
  // 上下文编排分区计划（本地估算）：把 Prompt 各段、历史、压缩块、记忆、工具 Schema、附件分到 14 个分区；
  // mandatory 分区（system/persona/rules/output_reserve）不会被预算裁剪；超预算时只给建议并记事件。
  let contextPlan = null;
  try {
    const parts = partsFromPromptSections(composed.meta?.sections ?? []);
    parts.recent_history = contextResult.info?.recentTokens ?? estimateMessagesTokens(history);
    parts.compressed_history = contextResult.info?.compressedTokens ?? 0;
    parts.tool_schema = (parts.tool_schema ?? 0) + (budgetBreakdown?.sections?.tools?.tokens ?? 0);
    parts.attachments = (parts.attachments ?? 0) + (budgetBreakdown?.sections?.attachments?.tokens ?? 0);
    parts.task = (parts.task ?? 0) + (budgetBreakdown?.sections?.input?.tokens ?? 0);
    contextPlan = buildContextPlan({
      llm,
      parts,
      extra: {
        sources: {
          persona: 'member/persona.md + memory/core.md',
          rules: 'agent-rules + 项目 AGENTS.md',
          recent_history: 'kernel/<sid>.jsonl（活动投影）',
          compressed_history: 'Context Manager 压缩块',
          memory: 'memory MCP 预取（参考资料）',
          skills: 'agent-skills 索引（按需 skill_load）',
          tool_schema: 'MCP 工具 Schema + 服务自述',
          attachments: 'data/uploads',
        },
      },
    });
    if (contextPlan.overWindow) {
      emit({ type: 'status', phase: 'context_over_budget', window: contextPlan.window, totalUsed: contextPlan.totalUsed, suggestions: contextPlan.suggestions, source: 'estimate' });
    }
  } catch { /* 分区计划失败不影响本轮 */ }

  let answer = '';
  let lastUsage = null;
  // 单独记「这一步」的 usage：有的提供方在后几个 chunk 里重复上报，
  // 在 step 结束处一次性累加，避免同一份用量被数字次。
  let stepUsage = null;
  let step = 0;
  let signatureCount = new Map();
  let lastToolName = '';
  let consecutiveSameTool = 0;
  let turnError = null;
  let firstTokenAt = null;
  let completed = false;
  // 已经发给模型、但还没回填结果的 tool_call id。中途报错（重复调用、连续调用）时
  // 必须给它们补一条错误结果，否则历史里会留下没有结果的 tool_calls，下一轮上游直接拒。
  let pendingToolCalls = new Set();

  const drainSteering = async () => {
    let items = [];
    try {
      items = await takeQueue(queuePath, 'steer');
    } catch {
      return 0;
    }
    if (items.length === 0) return 0;
    for (const item of items) {
      // 追加的指令也要带附件：以前只取 item.text，用户附的图与文件在模型那一侧根本不存在。
      const label = `（运行中追加的指令）${item.text}`;
      const vision = withVision(label, llm.model, item.attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
      const message = { role: 'user', content: vision?.parts ?? vision?.text ?? label };
      messages.push(message);
      await appendHistoryLocked(memberDir, sessionId, [message], { lineId });
    }
    emit({ type: 'steer_applied', count: items.length, ids: items.map((item) => item.id), text: items.map((item) => item.text).join(String.fromCharCode(10)) });
    appendEvent(memberDir, sessionId, { type: 'steer/applied', count: items.length, ids: items.map((item) => item.id) });
    return items.length;
  };

  try {
    const maxSteps = Number.isInteger(llm.maxSteps) && llm.maxSteps > 0 ? llm.maxSteps : DEFAULT_MAX_STEPS;
    for (step = 1; step <= maxSteps; step += 1) {
      if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
      // 回合边界：吃「运行中追加的指令」。上一轮的工具结果都已回填，
      // assistant(tool_calls) 与 tool 成对，这时插 user 消息不会打断配对。
      // 放在请求前而不是流式途中：普通工具调用不假装能被打断。
      await drainSteering();
      emit({ type: 'status', phase: 'step_start', turn: 1, step });
      const stepStartedAt = Date.now();

      const calls = new Map();
      let stepText = '';
      // 推理内容单独累积：DeepSeek 思考模式要求下一轮把 assistant 的 reasoning_content
      // 原样带回去（带 tools 时缺了直接 400）。只进模型历史，不进界面 transcript。
      let stepReasoning = '';
      let stepSummary = '';
      await defaultHookRegistry.run('beforeModelCall', { step, model: llm.model, messageCount: messages.length, toolCount: chatTools.length });

      for await (const chunk of streamChat({
        baseUrl: llm.baseUrl,
        apiKey: llm.apiKey,
        model: llm.model,
        messages: messagesForWire(messages, llm),
        tools: chatTools,
        temperature: llm.temperature ?? 0,
        maxTokens: llm.maxTokens,
        reasoningEffort: llm.reasoningEffort,
        thinkingType: llm.thinkingType,
        thinking: llm.thinking,
        timeoutMs: llm.timeoutMs,
        signal,
      })) {
        if (chunk.type === 'thinking' || chunk.type === 'text') {
          if (!firstTokenAt) {
            firstTokenAt = Date.now();
            emit({ type: 'status', phase: 'first_token', ms: firstTokenAt - startedAt });
          }
        }
        if (chunk.type === 'thinking') {
          stepReasoning += chunk.text;
          emit({ type: 'thinking', text: chunk.text });
          continue;
        }
        if (chunk.type === 'thinking_summary') {
          // 模型显式给出的用户可读摘要：界面优先展示它，不拿原始 reasoning_content 当解释文本。
          stepSummary += chunk.text;
          emit({ type: 'thinking_summary', text: chunk.text });
          continue;
        }
        if (chunk.type === 'usage') {
          lastUsage = chunk.usage;
          stepUsage = chunk.usage;
          continue;
        }
        if (chunk.type === 'text') {
          stepText += chunk.text;
          answer = stepText;
          emit({ type: 'text', text: stepText });
          continue;
        }
        if (chunk.type === 'tool_call') {
          const key = chunk.index ?? 0;
          const current = calls.get(key) ?? { id: '', name: '', args: '', announcedId: '' };
          if (chunk.id) current.id = chunk.id;
          if (chunk.name) current.name = chunk.name;
          current.args += chunk.args ?? '';
          // 真正的工具生命周期：模型还在吐参数阶段就先发一条 tool_pending，界面立刻出现「准备参数」行。
          if (!current.announcedId && (current.id || current.name)) {
            current.announcedId = current.id || `call_${step}_${key}`;
            emit({ type: 'tool_pending', callId: current.announcedId, tool: current.name || '', step, at: Date.now() });
          }
          calls.set(key, current);
        }
      }

      if (stepUsage) { addUsage(turnUsage, stepUsage); stepUsage = null; }
      emit({ type: 'status', phase: 'step_end', turn: 1, step, usage: lastUsage ?? undefined });
      await defaultHookRegistry.run('afterModelResponse', { step, textChars: stepText.length, hasToolCalls: calls.size > 0, usage: lastUsage ?? null });
      appendEvent(memberDir, sessionId, { type: 'step/end', step, usage: lastUsage ?? null, ms: Date.now() - stepStartedAt });
      // 每一步的正文也落盘，别等整轮结束（面板重启会打断 finally）。
      if (stepText !== '') appendEvent(memberDir, sessionId, { type: 'step/text', step, text: stepText });

      if (calls.size === 0) {
        // 交回正文的这一轮也要进历史，否则下一轮模型看不到自己上次回答了什么
        if (stepText !== '') {
          const reply = withReasoning({ role: 'assistant', content: stepText }, stepReasoning, llm);
          messages.push(reply);
          await appendHistoryLocked(memberDir, sessionId, [reply], { lineId });
        }
        // 模型刚交回正文时，队列里可能还压着指令（用户在最后一步发的）：
        // 先补指令/后续任务再收尾，不然这句话要等到下一轮才被看见。
        const steersApplied = await drainSteering();
        if (steersApplied > 0) {
          // 刚补进来的指令还没被模型看见：先让它对这句回话，再考虑后续任务
          answer = '';
          step = 0;
          continue;
        }
        const followups = await takeQueue(queuePath, 'followup').catch(() => []);
        if (followups.length > 0) {
          const [next, ...rest] = followups;
          if (rest.length > 0) await appendQueueMany(queuePath, rest);
          // 后续任务同样要带附件（与普通消息同一套解析：图片走视觉、文本文件附说明）
          const vision = withVision(next.text, llm.model, next.attachments, Array.isArray(llm.input) ? llm.input.includes('image') : null);
          const message = { role: 'user', content: vision?.parts ?? vision?.text ?? next.text };
          messages.push(message);
          await appendHistoryLocked(memberDir, sessionId, [message], { lineId });
          emit({ type: 'followup_started', id: next.id, text: next.text });
          appendEvent(memberDir, sessionId, { type: 'followup/start', id: next.id });
          answer = '';
          step = 0; // 后续任务是新一轮，重新给足步数
          continue;
        }
        completed = true;
        break;
      }

      const assistantCalls = [];
      for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
        assistantCalls.push({
          // 用 tool_pending 时宣告过的 id 保持一致（上游 id 缺失时是我们自己生成的占位）。
          id: call.announcedId || call.id || `call_${step}_${index}`,
          type: 'function',
          function: { name: call.name, arguments: call.args || '{}' },
        });
      }
      const assistantMessage = withReasoning({
        role: 'assistant',
        content: stepText === '' ? null : stepText,
        tool_calls: assistantCalls,
      }, stepReasoning, llm);
      messages.push(assistantMessage);
      await appendHistoryLocked(memberDir, sessionId, [assistantMessage], { lineId });
      pendingToolCalls = new Set(assistantCalls.map((call) => call.id));

      if (!signatureCount) signatureCount = new Map();
      for (const call of assistantCalls) {
        // 指纹去掉时间戳、随机数这类字段：参数里带一个 Date.now() 就能让原来的检测失效。
        const signature = callFingerprint(call.function.name, call.function.arguments);
        const seen = (signatureCount.get(signature) ?? 0) + 1;
        signatureCount.set(signature, seen);
        if (seen > TOOL_REPEAT_LIMIT) {
          throw new Error(`TOOL_REPEAT:${call.function.name} 已经用同样的参数连调 ${seen} 次，停下来换个做法（或直接回答）`);
        }
        consecutiveSameTool = call.function.name === lastToolName ? consecutiveSameTool + 1 : 1;
        lastToolName = call.function.name;
        if (consecutiveSameTool > TOOL_CONSECUTIVE_LIMIT) {
          throw new Error(`TOOL_CONSECUTIVE:${call.function.name} 已经连续调用 ${consecutiveSameTool} 次，停下来先汇报进展或换个做法`);
        }
      }

      // 把参数解析与「调用开始」事件先按模型给出的顺序做完；执行可以并行，结果回填必须按原顺序。
      const toolCalls = assistantCalls.map((call) => {
        const parsed = parseArgs(call.function.arguments);
        return parsed.ok ? { call, args: parsed.value } : { call, args: {}, argsError: parsed.error };
      });
      for (const { call, args } of toolCalls) {
        // 事件/日志里的参数副本脱敏（敏感字段打码、凭据形态打码）；真正执行仍用未脱敏的 args。
        const safeArgs = scrubToolInput(args);
        emit({ type: 'tool_call', callId: call.id, tool: call.function.name, input: safeArgs, at: Date.now() });
        appendEvent(memberDir, sessionId, {
          type: 'tool/call', callId: call.id, tool: call.function.name,
          input: JSON.stringify(safeArgs).slice(0, 600),
        });
      }

      const executeToolCall = async ({ call, args, argsError }) => {
        const toolStartedAt = Date.now();
        let resultText = '';
        let resultImages = [];
        let status = 'completed';
        // 参数坏了就不执行：回一条结构化 tool_result 让模型自己改，
        // 而不是把坏参数当空对象跑下去（可能触发工具的默认行为或误操作）。
        if (argsError) {
          return { call, status: 'error', resultText: argsError, resultImages, ms: Date.now() - toolStartedAt };
        }
        const tool = chatTools.find((item) => item.name === call.function.name);
        if (!tool) {
          status = 'error';
          resultText = `没有这个工具：${call.function.name}`;
        } else {
          await defaultHookRegistry.run('beforeToolCall', { callId: call.id, tool: call.function.name });
          try {
            if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
            // remember 由委员级 MCP 提供，它自己不知道当前会话；这里补给来源会话。
            // remember 与交接工具由 MCP 提供，它们不知道当前会话：这里补给它们。
            const toolArgs = /(?:^|__)(remember|handoff_update|handoff_read)$/.test(tool.name)
              ? { ...args, session_id: sessionId }
              : args;
            const out = await tool.execute(toolArgs, { signal, sessionId, memberDir, member });
            if (typeof out === 'string') resultText = out;
            else if (out && typeof out === 'object' && typeof out.text === 'string') {
              resultText = out.text;
              resultImages = Array.isArray(out.images) ? out.images : [];
            } else resultText = out === undefined || out === null ? '' : JSON.stringify(out);
          } catch (error) {
            status = 'error';
            if (error?.name === 'AbortError') throw error; // 停止不是工具出错，不能吞
            resultText = String(error?.message ?? error);
          }
        }
        return { call, status, resultText, resultImages, ms: Date.now() - toolStartedAt };
      };

      const finishToolCall = async (outcome) => {
        const { call, status, resultText, ms } = outcome;
        const resultImages = Array.isArray(outcome.resultImages) ? outcome.resultImages : [];
        // 1) 安全处理：凭据形态脱敏（不只脱敏输入参数，输出同样要过一遍）。
        const sanitized = redactSensitiveText(String(resultText ?? ''));
        // 2) 按类别治理：大输出按类别保留摘录 + 原文落盘；小输出原样保留。
        const governed = governToolResultText({ tool: call.function.name, text: sanitized, callId: call.id });
        // 3) 多模态：图片落盘 + 按模型能力组装 role=tool 的 content（base64 不进事件/日志）。
        const images = persistToolImages(call.id, resultImages);
        const vision = Array.isArray(llm.input) ? llm.input.includes('image') : true;
        const built = buildToolMessageContent({ text: governed.text, images, vision });
        const imageMeta = images.filter((item) => typeof item.mimeType === 'string').map((item) => ({ mimeType: item.mimeType, bytes: item.bytes, path: item.path }));
        emit({
          type: 'tool_result', callId: call.id, status, ms,
          result: governed.text.length > 4000 ? `${governed.text.slice(0, 4000)}…（界面显示截断，全文见文件）` : governed.text,
          bytes: Buffer.byteLength(resultText, 'utf8'), at: Date.now(),
          ...(imageMeta.length > 0 ? { images: imageMeta } : {}),
          ...(governed.savedFile ? { fullResultFile: governed.savedFile } : {}),
        });
        const toolMessage = { role: 'tool', tool_call_id: call.id, content: built.content };
        messages.push(toolMessage);
        await appendHistoryLocked(memberDir, sessionId, [toolMessage], { lineId });
        pendingToolCalls.delete(call.id);
        appendEvent(memberDir, sessionId, {
          type: 'tool/result', callId: call.id, tool: call.function.name, status,
          ms, bytes: Buffer.byteLength(resultText, 'utf8'),
          ...(governed.category ? { outputCategory: governed.category, outputTruncated: governed.truncated } : {}),
          ...(imageMeta.length > 0 ? { images: imageMeta.length } : {}),
          ...(governed.savedFile ? { fullResultFile: governed.savedFile } : {}),
        });
        await defaultHookRegistry.run('afterToolResult', { callId: call.id, tool: call.function.name, status, ms });
        // 交接写入发生在 MCP 进程里；内核只按工具名补一条事件，面板与后续排查能看到
        if (status === 'completed' && /(?:^|__)handoff_update$/.test(call.function.name)) {
          emit({ type: 'handoff_updated', at: new Date().toISOString() });
          appendEvent(memberDir, sessionId, { type: 'handoff/update' });
        }
      };

      // 整批都是可信只读才并行；只要有一条写/未知 MCP，就整批串行——读可能依赖刚写的东西。
      // 安全属性只看本地白名单，不看外部 MCP 自报的 readOnlyHint。
      if (toolCalls.length > 1 && toolCalls.every(({ call }) => isParallelReadOnly(call.function.name))) {
        const outcomes = await Promise.allSettled(toolCalls.map((item) => executeToolCall(item)));
        let abortError = null;
        for (const outcome of outcomes) {
          if (outcome.status === 'fulfilled') await finishToolCall(outcome.value);
          else if (abortError === null) abortError = outcome.reason;
        }
        if (abortError !== null) throw abortError;
      } else {
        for (const item of toolCalls) await finishToolCall(await executeToolCall(item));
      }
    }
    if (!completed) {
      // 跑满步数却还在调工具：不能当成正常交卷，否则面板会显示“完成”但正文是半截。
      emit({ type: 'status', phase: 'step_limit', maxSteps });
      throw new Error(`STEP_LIMIT:跑满 ${maxSteps} 步还没交回正文；把任务拆小，或直接汇报当前进展`);
    }
  } catch (error) {
    // 补齐没执行的 tool_call，保持 assistant(tool_calls) 与 tool 结果成对。
    for (const callId of pendingToolCalls) {
      const note = '本轮中止：工具没有执行';
      const toolMessage = { role: 'tool', tool_call_id: callId, content: note };
      messages.push(toolMessage);
      await appendHistoryLocked(memberDir, sessionId, [toolMessage], { lineId });
      emit({ type: 'tool_result', callId, status: 'error', result: note, at: Date.now() });
      appendEvent(memberDir, sessionId, { type: 'tool/result', callId, status: 'error', skipped: true });
    }
    pendingToolCalls.clear();
    turnError = String(error?.message ?? error);
    await defaultHookRegistry.run('turn.failed', { sessionId, lineId, error: turnError });
    throw error;
  } finally {
    if (ownRuntime) active.close();
    appendEvent(memberDir, sessionId, {
      type: 'turn/end',
      reason: turnError ? 'error' : 'completed',
      error: turnError ?? undefined,
      durationMs: Date.now() - startedAt,
      firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
      mcpMs: active.stats?.mcpMs ?? null,
      usage: lastUsage ?? null,
      turnUsage: { ...turnUsage },
      answerChars: answer.length,
      model: llm.model,
      provider: member?.model?.provider ?? null,
      contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null,
      role: llm.role ?? null,
    });
  }

  const contextInfo = {
    ...contextEstimate,
    promptTokens: lastUsage?.prompt_tokens ?? null,
    contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null,
    // 真实占用以本轮模型返回的 usage.prompt_tokens 为准；估算值只作参考（activeTokens/source=estimate 在 contextEstimate 里）。
    usageSource: lastUsage?.prompt_tokens !== undefined ? 'usage' : null,
    source: lastUsage?.prompt_tokens !== undefined ? 'usage' : 'estimate',
    budget: budgetBreakdown ? {
      sections: budgetBreakdown.sections,
      estimatedInput: budgetBreakdown.estimatedInput,
      estimatedWindowRatio: budgetBreakdown.estimatedWindowRatio,
      source: budgetBreakdown.source,
    } : null,
    // 上下文分区计划（14 个分区，含优先级/信任级别/预算/是否可压缩/可丢弃/可恢复/适用范围）。
    sections: contextPlan ? contextPlan.sections : null,
    overBudget: contextPlan ? contextPlan.overWindow : null,
    budgetSuggestions: contextPlan ? contextPlan.suggestions : null,
  };
  await defaultHookRegistry.run('turn.completed', { sessionId, lineId, answerChars: answer.length, usage: lastUsage ?? null, durationMs: Date.now() - startedAt });
  emit({ type: 'final', sessionId, reason: { kind: 'completed' }, model: llm.model, provider: member?.model?.provider ?? null, contextWindow: Number(llm.contextWindow) > 0 ? Number(llm.contextWindow) : null, role: llm.role ?? null, text: answer, usage: lastUsage ?? undefined, turnUsage: { ...turnUsage }, durationMs: Date.now() - startedAt, firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null, mcpMs: active.stats?.mcpMs ?? null, context: contextInfo });
  return answer;
}
