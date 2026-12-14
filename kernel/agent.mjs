// 我们自己的 agent 循环：系统提示词 + 历史 + 这句 → 模型 → 工具 → 再循环，直到交回正文。
// 事件形状与面板约定的 NDJSON 一致：
//   session / status / thinking / text / tool_call / tool_result / final
// 约定：thinking 是增量（前端追加），text 是累计全文（前端覆盖）。
import { streamChat } from './llm.mjs';
import { connect, textOf } from './mcp.mjs';
import { loadHistory, appendHistory, rewriteHistory, sessionFile, appendEvent } from './session.mjs';
import { queueFileOf, takeQueue, appendQueueMany } from './queue.mjs';
import { readHandoff, renderHandoff } from './handoff.mjs';
import fs from 'node:fs';
import crypto from 'node:crypto';
import pathMod from 'node:path';
import { fileURLToPath } from 'node:url';

// 步数不再设上限（2026-12-12 用户要求）：只受停止信号与模型自己交回 final 约束。
// 保留 llm.maxSteps 作为可选的手动阔值（models.json 里显式写了才会生效）。
const DEFAULT_MAX_STEPS = Infinity;
// 工具结果不截断（2026-12-13 用户令「不要加限制」）：原来 8000 字符保头保尾，
// 中间被挖掉，模型看不到全量。设 0 表示不切。
const RESULT_CLIP_CHARS = 0;

// 可并行的可信只读工具：白名单写在这里，是本地策略。
// 不读外部 MCP 自报的 readOnlyHint——那是远端自己说的，不能当权限用。
const PARALLEL_READONLY = new Set(['read', 'ls', 'grep', 'glob', 'search_sessions', 'memory_context', 'memory_search', 'memory_get', 'memory_recall']);
// MCP 的只读动词按后缀认：list / inspect / status / stats / result / wait / validate_program。
const PARALLEL_READONLY_SUFFIX = /__(list|inspect|status|stats|result|wait|validate_program)$/;

export function isParallelReadOnly(name) {
  if (typeof name !== 'string' || name === '') return false;
  if (PARALLEL_READONLY.has(name)) return true;
  if (!name.startsWith('mcp__')) return false;
  return PARALLEL_READONLY_SUFFIX.test(name);
}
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
// 同一工具 + 同一参数连续调用超过这个次数就判空转。2026-12-13 按用户令关掉（Infinity）；
// 这条是 2026-12-11 一轮里 memory_context 同参被调了 145 次之后才加的。
const TOOL_REPEAT_LIMIT = Infinity;

// 规划模式（2026-12-13 改名，参照 dsh 的 plan mode）：只调查与设计，不动手。
// 与 dsh 的差别：dsh 把「硬性只读」交给沙箱轴，模式本身只贡献提示词；
// 我们这套工具没有沙箱轴，所以仍用工具过滤把写类工具挡掉——两种做法目的相同：规划期间不能动东西。
const PLAN_BLOCKED = new Set(['write', 'edit', 'remember', 'memory_add', 'memory_supersede', 'machine_append']);
// 规划模式唯一允许的写操作：把规划写成一份文件（工具在 my-agent-base 里，只落在委员目录的 plans/ 下）。
const PLAN_WRITE_TOOL = 'write_plan';
const PLAN_SECTION = [
  '## 当前模式：规划（只调查与设计，产出是一份文件）',
  '- 这一轮只调查与设计：读文件、查资料、问委员长；不改其他文件、不派车间施工、不写记忆。',
  '- 产出只有一样：把规划写成一份文件，用 write_plan（标题 + 正文）。它是规划模式里唯一能写东西的工具。',
  '- 那份文件里写：目标；已核实的事实（每句带证据，没证据的标「我推断」）；步骤与验收；风险与不做的事；需要点头的决定（一次只问一件，说清不做的后果）。',
  '- 聊天里只回两样：文件路径一行，以及需要点头的决定（没有就不写）。不要把规划的正文再抄一遍。',
  '- 不确定的地方写「不确定」，不要用肯定句盖过去。',
  '- 写完就停：等委员长点头再动手；非要动手才能验证的，在文件里写清需要做什么。',
].join(String.fromCharCode(10));

// 规划模式的工具白名单：只有明确列出的只读/查询工具放行，未知工具、未登记工具一律拒绝。
// 以前是黑名单（没命中就放行）：新挂一个 MCP 就等于在规划模式下拿到了写权限。
const PLAN_ALLOWED_SHORT = new Set([
  // my-agent-base：读与查
  'read', 'ls', 'glob', 'grep', 'search_sessions', 'handoff_read',
  // 记忆：只许查不许写
  'memory_search', 'memory_get',
  // 联网检索：只读
  'search', 'fetch',
  // 本机事实：只读
  'machine_sections', 'machine_get', 'machine_search',
  // 人格与简报
  'identity', 'briefing',
  // GitHub 只读（基础包）
  'github_read_file', 'github_list_issues', 'github_get_issue', 'github_search_repos', 'github_search_code',
  // 规划模式唯一的写口子
  PLAN_WRITE_TOOL,
]);
// 服务级白名单：只有本地可信的这几个 MCP 才可能进白名单。
// 不读外部 MCP 自报的 readOnlyHint——它只是自述，不是本地策略。
const PLAN_ALLOWED_SERVERS = new Set(['my-agent-base', 'memory', 'search', 'machine', 'persona']);

function planAllows(tool) {
  const name = String(tool?.name ?? '');
  if (name === '') return false;
  let server = '';
  let shortName = name;
  if (name.startsWith('mcp__')) {
    const at = name.indexOf('__', 5);
    if (at > 0) {
      server = name.slice(5, at);
      shortName = name.slice(at + 2);
    }
  }
  if (server === '' || !PLAN_ALLOWED_SERVERS.has(server)) return false;
  if (shortName === PLAN_WRITE_TOOL) return true;
  return PLAN_ALLOWED_SHORT.has(shortName);
}

function wireToolName(server, tool) {
  return `mcp__${server}__${tool}`;
}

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
 */
function messagesForWire(messages, llm) {
  if (llm?.reasoningContent) return messages;
  return messages.map((message) => {
    if (!message || typeof message !== 'object' || !('reasoning_content' in message)) return message;
    const { reasoning_content: _drop, ...rest } = message;
    return rest;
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

/**
 * 组装一轮要用的工具：委员自己的 read/write + 每个 MCP 服务器暴露的工具。
 * 常驻模式下这个结果会被复用，不必每轮重连 MCP——那是每轮一两秒的开销。
 */
export async function createRuntime({ member, memberDir, emit, getSessionId }) {
  // 内置文件工具已搬进 my-agent-base MCP；内核不再自带任何工具，挂了才有。
  const tools = [];
  const specs = member.mcpServers ?? [];
  const sessions = [];
  const startedAt = Date.now();

  // 并行连接：三个服务器串行时会串出 1～4 秒首字延迟。allSettled 保证
  // 一个服务器挂了只影响它自己，其他工具照常可用。
  const results = await Promise.allSettled(specs.map(async (spec) => {
    const at = Date.now();
    const session = connect(spec);
    try {
      const list = await session.start();
      return { session, list, ms: Date.now() - at };
    } catch (error) {
      // start 失败时子进程可能已经拉起来了：不关就会留下一个没人管的服务器进程。
      session.close();
      throw error;
    }
  }));

  const servers = [];
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    const settled = results[index];
    if (settled.status === 'rejected') {
      const error = settled.reason;
      servers.push({ server: spec.serverName, ok: false, error: String(error?.message ?? error).slice(0, 200) });
      emit?.({ type: 'status', phase: 'mcp_failed', server: spec.serverName, error: String(error?.message ?? error) });
      continue;
    }
    const { session, list, ms } = settled.value;
    sessions.push(session);
    servers.push({ server: spec.serverName, ok: true, ms, tools: list.length });
    for (const tool of list) {
      const wireName = wireToolName(spec.serverName, tool.name);
      // 同名工具不覆盖：覆盖会让先连上的服务器静默失效，排障时极难发现。
      if (tools.some((item) => item.name === wireName)) {
        emit?.({ type: 'status', phase: 'mcp_tool_conflict', server: spec.serverName, tool: wireName });
        continue;
      }
      tools.push({
        name: wireName,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        // signal 一路传到 MCP 的 tools/call：点停止时卡在工具里的调用要能立刻断。
        execute: async (args, ctx = {}) => textOf(await session.call(tool.name, args, ctx.signal), {
          serverName: spec.serverName,
          toolName: tool.name,
        }),
      });
    }
  }

  const mcpMs = Date.now() - startedAt;
  if (specs.length > 0) emit?.({ type: 'status', phase: 'mcp_ready', ms: mcpMs, servers });
  return {
    tools,
    stats: { mcpMs, servers },
    close() {
      for (const session of sessions) session.close();
    },
  };
}

/**
 * 每轮自动取记忆背景：
 *   1. 先调 memory_context（本地检索，带主题词覆盖判断）；
 *   2. 如果它说命中弱（weak_coverage / topic_miss / no_match…）或没条目，
 *      再用 memory_search 拿 top 5——疑问句往往只有 search 能命中。
 * 返回格式化文本；没有记忆 MCP / 都失败 → null（不拖垮整轮）。
 */
const MEMORY_WEAK = new Set(['weak_coverage', 'topic_miss', 'topic_absent', 'low_confidence', 'no_match', 'budget_too_small', 'unconsolidated']);

// 口语问句里的疑问词、人称、客套话会把检索带偏（"我师兄叫什么名字" 命中的全是无关条目）。
// 去掉这些词，只留实词给 memory_search 用；memory_context 仍用原句（它要完整句子判主题）。
const QUERY_STOP = [
  '我们', '你们', '他们', '我', '你', '他', '她', '它',
  '的', '了', '吗', '呢', '啊', '吧', '呀',
  '什么', '啥', '叫', '名字', '称呼',
  '直接答', '别调工具', '不要调工具', '帮我', '告诉我', '说一下', '一下',
  '能不能', '可不可以', '是不是', '到底', '究竟', '为什么', '怎么', '如何', '多少', '哪里', '谁',
  '查一下', '查查', '看看', '找找', '搜索', '请',
  '？', '?', '！', '!', '。', '，', ',', '、', '：', ':', '；', ';', '\n',
];

function cleanQuery(text) {
  let out = String(text ?? '');
  for (const word of QUERY_STOP) out = out.split(word).join(' ');
  return out.replace(/\s+/g, ' ').trim();
}

async function prefetchMemory(runtime, text) {
  const ctxTool = runtime.tools.find((item) => item.name === 'mcp__memory__memory_context');
  const searchTool = runtime.tools.find((item) => item.name === 'mcp__memory__memory_search');
  if (!ctxTool && !searchTool) return null;

  const task = String(text ?? '').slice(0, 300);
  const keywords = cleanQuery(task);
  let strong = null;

  if (ctxTool) {
    try {
      const raw = await ctxTool.execute({ task, budget: 1500 });
      const parsed = JSON.parse(String(raw ?? ''));
      const memories = Array.isArray(parsed.memories) ? parsed.memories : [];
      const weak = memories.length === 0 || (parsed.warnings ?? []).some((code) => MEMORY_WEAK.has(code));
      if (!weak) strong = parsed;
    } catch {
      /* 上下文检索失败就退到 search */
    }
  }

  const lines = [];
  if (strong) {
    if (strong.context_summary) lines.push(`摘要：${strong.context_summary}`);
    for (const item of strong.memories ?? []) {
      lines.push(`- [${item.id}] ${item.title}`);
      if (item.body) lines.push(`  ${String(item.body).replace(/\s+/g, ' ').slice(0, 600)}`);
    }
    return lines.join(String.fromCharCode(10));
  }

  if (searchTool) {
    try {
      const raw = await searchTool.execute({ query: keywords || task, topK: 5 });
      const items = JSON.parse(String(raw ?? ''));
      for (const item of Array.isArray(items) ? items : []) {
        const snippet = String(item.snippet ?? '').replace(/\s+/g, ' ').slice(0, 160);
        lines.push(`- [${item.id}] ${item.title}（相关度 ${Number(item.score ?? 0).toFixed(0)}）${snippet ? `：${snippet}` : ''}`);
      }
    } catch {
      /* 检索失败就不注入 */
    }
  }
  return lines.length > 0 ? lines.join(String.fromCharCode(10)) : null;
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

// ---------------- 上下文自动压缩 ----------------
// 为什么需要：这一版把整轮消息（含工具调用结果）都落盘了，会话一长就会把上下文撑爆。
// 规则：按模型真实 contextWindow 算预算，超过比例就压较老的一段，只留最近一段；原文先备份，不丢。
// 以前写死 12K token：1M 上下文的模型还没用上一成就在压，每压一次多花一次模型调用。
const COMPACT_FALLBACK_TRIGGER_TOKENS = 12000;
const COMPACT_FALLBACK_TRIGGER_BYTES = 80 * 1024;
const COMPACT_FALLBACK_KEEP_BYTES = 24 * 1024;

function clampRatio(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || num >= 1) return fallback;
  return num;
}

/**
 * 压缩预算：触发阈值、保留量都从模型声明来。
 *   contextWindow  模型声明的上下文（tokens）
 *   maxTokens      输出预留（tokens）
 *   compactAtTokens 绝对阈值（可选，按模型或 provider 配）
 *   compactRatio   触发比例（默认 0.75，直接作用在 contextWindow 上：到 75% 就压）
 *   keepRecentRatio 保留最近一段的比例（默认 0.15）
 * 没有 contextWindow 时退回老的字节、token 阈值（手机上的小模型、未声明的自定义端点）。
 */
export function compactBudget(llm = {}) {
  const context = Number(llm.contextWindow);
  const maxOut = Number(llm.maxTokens);
  const reserve = Number.isFinite(maxOut) && maxOut > 0 ? maxOut : 0;
  const usable = Number.isFinite(context) && context > 0 ? Math.max(0, Math.floor(context - reserve)) : 0;
  // 委员长要求：到上下文 75% 再压。输出预留仍然守（不能压到一半把窗口顶爆），
  // 所以取「75% 上下文」与「窗口减输出预留」里更小的那个。
  const ratio = clampRatio(llm.compactRatio, 0.75);
  const keepRatio = clampRatio(llm.keepRecentRatio, 0.15);
  const absolute = Number(llm.compactAtTokens);
  const byRatio = context > 0 ? Math.floor(context * ratio) : 0;
  const triggerTokens = Number.isFinite(absolute) && absolute > 0
    ? Math.floor(absolute)
    : (context > 0 ? Math.max(1, Math.min(byRatio, usable > 0 ? usable : byRatio)) : COMPACT_FALLBACK_TRIGGER_TOKENS);
  const keepTokens = Math.max(6000, Math.floor(triggerTokens * keepRatio));
  return {
    contextWindow: Number.isFinite(context) && context > 0 ? context : null,
    usable,
    triggerTokens,
    keepTokens,
    // 没有 contextWindow 的模型仍用字节兜底：字节比 token 估得准一点
    triggerBytes: usable > 0 ? null : COMPACT_FALLBACK_TRIGGER_BYTES,
    keepBytes: usable > 0 ? null : COMPACT_FALLBACK_KEEP_BYTES,
  };
}

/** 粗估 token：中文约 2 字/token，英文约 4 字符/token，混排取 2.5 作除数。 */
function estimateTokens(messages) {
  try {
    return Math.ceil(JSON.stringify(messages).length / 2.5);
  } catch {
    return 0;
  }
}

function sizeOf(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return 0;
  }
}

export function flattenForSummary(messages) {
  const parts = [];
  for (const item of messages) {
    if (item.role === 'tool') {
      // 先裁再摘：工具结果只留 300 字，但把里面的绝对路径捞出来——摘要里丢了路径，
      // 压缩后委员就再也找不到那份成品或日志了。
      const raw = String(item.content ?? '');
      const paths = [...new Set((raw.match(/[A-Za-z]:[\\/][^\s"'，；）]+/g) ?? []).slice(0, 3))];
      const hint = paths.length ? `；路径：${paths.join('、')}` : '';
      parts.push(`工具结果：${raw.slice(0, 300)}${hint}`);
      continue;
    }
    const content = typeof item.content === 'string' ? item.content : '';
    const calls = Array.isArray(item.tool_calls) ? item.tool_calls.map((c) => c.function?.name).filter(Boolean) : [];
    parts.push(`${item.role}: ${content.slice(0, 1200)}${calls.length ? ` [调用 ${calls.join('、')}]` : ''}`);
  }
  return parts.join(String.fromCharCode(10));
}

async function summarizeOlder(messages, llm, signal, emit, onUsage) {
  let out = '';
  try {
    for await (const chunk of streamChat({
      baseUrl: llm.baseUrl,
      apiKey: llm.apiKey,
      model: llm.model,
      thinking: llm.thinking,
      messages: [
        {
          role: 'system',
          content: [
            '你在压缩一段正在进行的对话。只输出摘要，不要客套。',
            '必须保留：用户明确的要求与决定、已确认的事实（路径、读数、结论）、未完成的事、失败的原因。',
            '可以删掉：寒暄、重复、工具输出的细节、已经作废的方案。',
            '用中文，尽量短，不超过 1500 字。',
          ].join(String.fromCharCode(10)),
        },
        { role: 'user', content: flattenForSummary(messages) },
      ],
      temperature: 0,
      maxTokens: 2000,
      signal,
    })) {
      if (chunk.type === 'text') out += chunk.text;
      else if (chunk.type === 'usage' && onUsage) onUsage(chunk.usage);
    }
  } catch (error) {
    if (error?.name === 'AbortError') throw error; // 停止时不要再往下走「总结失败、保持原样」
    emit?.({ type: 'status', phase: 'compact_error', error: String(error?.message ?? error) });
    return '';
  }
  return out.trim();
}

async function compactHistory({ memberDir, sessionId, history, llm, emit, signal, onUsage }) {
  if (history.length < 8) return history;
  // 小上下文模型（手机上的 8K 级服务）压不了：压缩请求本身就会超过 ctx，白跑一轮。
  if (Number.isFinite(llm?.contextWindow) && llm.contextWindow <= 16384) {
    emit?.({ type: 'status', phase: 'compact_skipped', reason: 'model_context_too_small', contextWindow: llm.contextWindow });
    return history;
  }
  const bytes = sizeOf(history);
  const tokens = estimateTokens(history);
  const budget = compactBudget(llm);
  if (tokens < budget.triggerTokens) return history;
  if (budget.triggerBytes !== null && bytes < budget.triggerBytes) return history;

  // 从尾部往前保留最近的一段；切分点不要落在一半的工具调用上
  let keep = [];
  let keepTokens = 0;
  let keepBytes = 0;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const messageTokens = estimateTokens([history[index]]);
    const size = sizeOf(history[index]);
    const tooBig = budget.keepBytes === null
      ? (keep.length >= 4 && keepTokens + messageTokens > budget.keepTokens)
      : (keep.length >= 4 && keepBytes + size > budget.keepBytes);
    if (tooBig) break;
    keep.unshift(history[index]);
    keepTokens += messageTokens;
    keepBytes += size;
  }
  // 切分点后面紧跟 tool 结果时，把它连同前面的 assistant(tool_calls) 一起交给摘要那一段，
  // 否则保留区会以一条孤立的 tool 消息开头，下一轮请求直接被上游拒。
  while (keep.length > 0 && keep[0].role === 'tool') keep.shift();
  const older = history.slice(0, history.length - keep.length);
  if (older.length < 4 || keep.length === 0) return history;

  emit?.({ type: 'status', phase: 'compacting', olderMessages: older.length, bytesBefore: bytes, tokensBefore: tokens, triggerTokens: budget.triggerTokens, keepTokens: budget.keepTokens });
  const summary = await summarizeOlder(older, llm, signal, emit, onUsage);
  if (summary === '') {
    // 总结失败（或返回空）：保持原样，并把原因明确报出来，不静默丢历史
    emit?.({ type: 'status', phase: 'compact_failed', reason: 'empty_summary' });
    return history;
  }

  const merged = [
    { role: 'user', content: `## 之前对话的摘要（自动压缩，原文已备份）${String.fromCharCode(10, 10)}${summary}` },
    { role: 'assistant', content: '好，我接着这个摘要往下做。' },
    ...keep,
  ];

  const file = sessionFile(memberDir, sessionId);
  try {
    fs.copyFileSync(file, `${file}.before-compact-${Date.now()}.bak`);
  } catch {}
  rewriteHistory(memberDir, sessionId, merged);
  emit?.({ type: 'status', phase: 'compacted', bytesAfter: sizeOf(merged), bytesBefore: bytes });
  return merged;
}

/**
 * 本轮用量累加器：一步一次请求，每次都要把这一步的 usage 加进来。
 * 面板、落盘、今日统计都读这个总额；只留最后一步的 usage 会让多步的一轮少记一到两个数量级
 * （2026-12-13 实测：19 个有读数的轮次里 6 个是多步，少记 1.8～124 倍）。
 */
function newUsageTotal() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0 };
}

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += num(usage.prompt_tokens);
  total.completion_tokens += num(usage.completion_tokens);
  total.total_tokens += num(usage.total_tokens);
  total.cached_tokens += num(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens);
  total.reasoning_tokens += num(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens);
  total.steps += 1;
}

export async function runTurn({ member, memberDir, sessionId, text, attachments, emit, signal, llm, runtime, mode }) {
  const startedAt = Date.now();
  // 本轮从一开始就建累加器：历史压缩也算钱，压缩请求的 usage 也计进来。
  const turnUsage = newUsageTotal();
  // 这个会话的运行中队列：服务器写、这里在回合边界取
  const queuePath = queueFileOf(memberDir, sessionId);
  const planMode = mode === 'plan';
  emit({ type: 'status', phase: 'turn_start', turn: 1, at: startedAt, mode: planMode ? 'plan' : 'normal' });
  appendEvent(memberDir, sessionId, { type: 'turn/start', turn: 1, mode: planMode ? 'plan' : 'normal' });

  const ownRuntime = runtime === undefined;
  const active = runtime ?? await createRuntime({ member, memberDir, emit, getSessionId: () => sessionId });
  const tools = active.tools;
  const availableTools = planMode ? tools.filter(planAllows) : tools;

  // 人格与核心记忆由 persona MCP 提供；基础段落由 my-agent-base MCP 提供。
  // 两个都不挂时系统提示词为空——这是「全部可关」的预期效果。
  // 两个内部 MCP 并行取，首字延迟从「两者相加」变成「取较慢的那个」。
  const personaTool = tools.find((tool) => tool.name === 'mcp__persona__identity');
  const briefingTool = tools.find((tool) => tool.name === 'mcp__my-agent-base__briefing');
  const identityTask = personaTool
    ? (async () => {
      try {
        const value = await personaTool.execute({});
        if (typeof value === 'string' && value.trim() !== '') {
          emit({ type: 'status', phase: 'identity', chars: value.length });
          return value.trim();
        }
      } catch (error) {
        emit({ type: 'status', phase: 'identity_failed', error: String(error?.message ?? error) });
      }
      return '';
    })()
    : Promise.resolve('');
  const briefingTask = briefingTool
    ? (async () => {
      try {
        const value = await briefingTool.execute({});
        if (typeof value === 'string' && value.trim() !== '') {
          emit({ type: 'status', phase: 'briefed', chars: value.length });
          return value.trim();
        }
      } catch (error) {
        emit({ type: 'status', phase: 'briefing_failed', error: String(error?.message ?? error) });
      }
      return '';
    })()
    : Promise.resolve('');
  // 身份、基础段、历史压缩、记忆预取互不依赖，一起等；首字前少串几次本地/网络往返。
  const historyTask = compactHistory({ memberDir, sessionId, history: loadHistory(memberDir, sessionId), llm, emit, signal, onUsage: (usage) => addUsage(turnUsage, usage) });
  const memoryTask = prefetchMemory(active, text);
  const [identityText, briefingText, history, memory] = await Promise.all([identityTask, briefingTask, historyTask, memoryTask]);
  let system = '';
  if (identityText) system = identityText;
  if (briefingText) system += `${system ? String.fromCharCode(10, 10) : ''}${briefingText}`;
  if (memory !== null) {
    system += `${String.fromCharCode(10, 10)}## 记忆背景（每轮自动检索，已给过，不必再调 memory_context）${String.fromCharCode(10)}${memory}`;
    emit({ type: 'status', phase: 'memory_prefetched', chars: memory.length });
  }
  if (planMode) {
    system += `${String.fromCharCode(10, 10)}${PLAN_SECTION}`;
    emit({ type: 'status', phase: 'plan_mode', blockedTools: tools.length - availableTools.length });
  }

  // 长任务交接：有记录就放进系统提示词（换模型、刷新、压缩之后仍能接上）。
  const handoff = await readHandoff(memberDir, sessionId);
  if (handoff) {
    const text = renderHandoff(handoff);
    if (text !== '') {
      system += `${String.fromCharCode(10, 10)}## 任务交接（上次记的；标「未核实」的是推断）${String.fromCharCode(10)}${text}`;
      emit({ type: 'status', phase: 'handoff_loaded', chars: text.length });
    }
  }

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
  appendHistory(memberDir, sessionId, [messages[turnStart]]);
  // 这三个是「内部工具」：内核自己调用并把结果拼进提示词，不该再挂给模型，否则它会重复调。
  // memory_context 在记忆已注入时才隐藏；identity / briefing 永远隐藏。
  const hiddenTools = new Set(['mcp__persona__identity', 'mcp__my-agent-base__briefing']);
  if (memory !== null) hiddenTools.add('mcp__memory__memory_context');
  const chatTools = availableTools.filter((tool) => !hiddenTools.has(tool.name));

  system += `${String.fromCharCode(10, 10)}长任务（跨多轮、会换模型、中途要停）在阶段完成时用 handoff_update 记一笔：目标、验收、已核实事实（带来源）、已完成、产物路径、失败、未决、下一步；只记结论与指针，推断标 verified:false。`;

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
      appendHistory(memberDir, sessionId, [message]);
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
          const current = calls.get(key) ?? { id: '', name: '', args: '' };
          if (chunk.id) current.id = chunk.id;
          if (chunk.name) current.name = chunk.name;
          current.args += chunk.args ?? '';
          calls.set(key, current);
        }
      }

      if (stepUsage) { addUsage(turnUsage, stepUsage); stepUsage = null; }
      emit({ type: 'status', phase: 'step_end', turn: 1, step, usage: lastUsage ?? undefined });
      appendEvent(memberDir, sessionId, { type: 'step/end', step, usage: lastUsage ?? null, ms: Date.now() - stepStartedAt });
      // 每一步的正文也落盘，别等整轮结束（面板重启会打断 finally）。
      if (stepText !== '') appendEvent(memberDir, sessionId, { type: 'step/text', step, text: stepText });

      if (calls.size === 0) {
        // 交回正文的这一轮也要进历史，否则下一轮模型看不到自己上次回答了什么
        if (stepText !== '') {
          const reply = withReasoning({ role: 'assistant', content: stepText }, stepReasoning, llm);
          messages.push(reply);
          appendHistory(memberDir, sessionId, [reply]);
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
          appendHistory(memberDir, sessionId, [message]);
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
          id: call.id || `call_${step}_${index}`,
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
      appendHistory(memberDir, sessionId, [assistantMessage]);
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
        emit({ type: 'tool_call', callId: call.id, tool: call.function.name, input: args });
        appendEvent(memberDir, sessionId, {
          type: 'tool/call', callId: call.id, tool: call.function.name,
          input: JSON.stringify(args).slice(0, 600),
        });
      }

      const executeToolCall = async ({ call, args, argsError }) => {
        const toolStartedAt = Date.now();
        let resultText = '';
        let status = 'completed';
        // 参数坏了就不执行：回一条结构化 tool_result 让模型自己改，
        // 而不是把坏参数当空对象跑下去（可能触发工具的默认行为或误操作）。
        if (argsError) {
          return { call, status: 'error', resultText: argsError, ms: Date.now() - toolStartedAt };
        }
        const tool = chatTools.find((item) => item.name === call.function.name);
        if (!tool) {
          status = 'error';
          resultText = `没有这个工具：${call.function.name}`;
        } else {
          try {
            if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
            // remember 由委员级 MCP 提供，它自己不知道当前会话；这里补给来源会话。
            // remember 与交接工具由 MCP 提供，它们不知道当前会话：这里补给它们。
            const toolArgs = /__(remember|handoff_update|handoff_read)$/.test(tool.name)
              ? { ...args, session_id: sessionId }
              : args;
            resultText = await tool.execute(toolArgs, { signal });
          } catch (error) {
            status = 'error';
            if (error?.name === 'AbortError') throw error; // 停止不是工具出错，不能吞
            resultText = String(error?.message ?? error);
          }
        }
        return { call, status, resultText, ms: Date.now() - toolStartedAt };
      };

      const finishToolCall = (outcome) => {
        const { call, status, resultText, ms } = outcome;
        const clipped = clipResult(resultText);
        emit({ type: 'tool_result', callId: call.id, status, result: clipped, ms, bytes: Buffer.byteLength(resultText, 'utf8') });
        const toolMessage = { role: 'tool', tool_call_id: call.id, content: clipped };
        messages.push(toolMessage);
        appendHistory(memberDir, sessionId, [toolMessage]);
        pendingToolCalls.delete(call.id);
        appendEvent(memberDir, sessionId, {
          type: 'tool/result', callId: call.id, tool: call.function.name, status,
          ms, bytes: Buffer.byteLength(resultText, 'utf8'),
        });
        // 交接写入发生在 MCP 进程里；内核只按工具名补一条事件，面板与后续排查能看到
        if (status === 'completed' && call.function.name.endsWith('__handoff_update')) {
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
          if (outcome.status === 'fulfilled') finishToolCall(outcome.value);
          else if (abortError === null) abortError = outcome.reason;
        }
        if (abortError !== null) throw abortError;
      } else {
        for (const item of toolCalls) finishToolCall(await executeToolCall(item));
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
      appendHistory(memberDir, sessionId, [toolMessage]);
      emit({ type: 'tool_result', callId, status: 'error', result: note });
      appendEvent(memberDir, sessionId, { type: 'tool/result', callId, status: 'error', skipped: true });
    }
    pendingToolCalls.clear();
    turnError = String(error?.message ?? error);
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
      role: llm.role ?? null,
    });
  }

  emit({ type: 'final', sessionId, reason: { kind: 'completed' }, model: llm.model, role: llm.role ?? null, text: answer, usage: lastUsage ?? undefined, turnUsage: { ...turnUsage }, durationMs: Date.now() - startedAt, firstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null, mcpMs: active.stats?.mcpMs ?? null });
  return answer;
}
