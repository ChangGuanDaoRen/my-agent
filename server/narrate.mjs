// 旁白（2026-12-13 第二版）：照 pi 的说话插件（narrator.js）的做法。
// 单位是「模型的一个小循环」＝ 思考 → 动作 → 看结果 → 再思考。
// 一个循环里的多个工具调用只算一次；进入下一次思考之前，把这批工具连同结果一起总结。
//
// 三条纪律（借自 narrator.js）：
//  1) 旁路调用：不进主对话上下文，不重试，失败就保持上一句；
//  2) 同一时刻最多一个在飞；在飞期间的触发不打断当前请求，攒到它落地后补最后一次；
//  3) 说人话：禁止工具名、参数、路径、代码、命令、URL 出现在输出里。
// 与第一版的不同：触发从「每次工具调用」改成「每次小循环结束（下一次思考开始前）」；
// prompt 里不再规定句数与行数——显示区是三行视口，内容多就自己滚。
// 花费单独记账（usage），由 finishTurn 落盘、面板在用量行里单列，不并进会话累计。
// 2026-12-14：旁白模型固定 deepseek-v4.1-flash 并关思考（委员长令）。
//   work-hub 优先；拿不到（缺配置/缺 key）才退回委员自己的模型。
import { loadModel } from '../kernel/model.mjs';
import { streamChat } from '../kernel/llm.mjs';

const RECENT_ACTIONS = 8;
const RESULT_CLIP = 300;

// 固定模型：thinkingLevel=off → loadModel 走 deepseek 模式，发 thinking:{type:'disabled'}
const NARRATION_FIXED = [
  { provider: 'work-hub', model: 'deepseek-v4.1-flash', thinkingLevel: 'off' },
];

function loadNarrationModel(member) {
  for (const fixed of NARRATION_FIXED) {
    try {
      return loadModel({ ...member, model: fixed });
    } catch {
      /* 这个 provider 没配或缺 key，试下一个 */
    }
  }
  return loadModel(member);
}

const BAN = [
  '不许出现工具名、函数名、参数名、命令行开关（形如 --force、-rf）、代码片段、JSON、URL。',
  '不许出现文件路径与文件名：不许盘符、斜杠、扩展名。要说「派活的那个扩展」「记账用的脚本」「上次打包的旧文件」。',
  '不许用反引号、Markdown 标记、emoji。',
];

const SYS = [
  '你是这台机器上一位编程助手的旁白员。你说的话显示在对话页顶部的三行视口里，放不下可以滚。',
  '用户只想知道「这台机器现在在替我干什么」，不关心技术细节。',
  '',
  ...BAN,
  '',
  '只写什么：',
  '- 说清这一小轮在干什么、结果怎样，用人话讲。',
  '- 句数不限，写完为止；不评价、不承诺、不复述用户原话。',
  '- 分段就直接换行，段与段之间不留空行。',
  '- 不用「首先、然后、接着、综上、接下来」这类过渡词。',
].join('\n');

const newUsage = () => ({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0 });

function addUsage(total, usage) {
  if (!usage || typeof usage !== 'object') return total;
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += n(usage.prompt_tokens);
  total.completion_tokens += n(usage.completion_tokens);
  total.total_tokens += n(usage.total_tokens);
  total.cached_tokens += n(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens);
  total.reasoning_tokens += n(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens);
  return total;
}

const clip = (text, n) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > n ? `${value.slice(0, n)}…` : value;
};

/* 参数只取第一个字符串字段、截 80 字：旁白的输入允许带工具名与参数，输出才禁止。 */
function briefInput(input) {
  if (!input || typeof input !== 'object') return '';
  const first = Object.entries(input).find(([, value]) => typeof value === 'string');
  if (!first) return Object.keys(input).join(', ');
  return clip(first[1], 80);
}

const brief = (action) => {
  const marks = action.status === 'error' ? ' ✗失败' : '';
  const head = action.arg ? `${action.tool} ${action.arg}${marks}` : `${action.tool}${marks}`;
  const tail = action.out ? ` → ${clip(action.out, RESULT_CLIP)}` : '';
  return `${head}${tail}`;
};

function buildPrompt({ userText, batch, prev, last }) {
  const list = (actions) => {
    const lines = actions.slice(-RECENT_ACTIONS).map((action, index) => `${index + 1}. ${brief(action)}`);
    const text = lines.join('\n');
    return text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
  };
  return [
    `【用户这一轮说的话】\n${userText ? clip(userText, 300) : '（读不到）'}`,
    `【上一小轮】\n${prev.length ? list(prev) : '（这是第一小轮）'}`,
    `【这一小轮，助手依次做了这些】\n${list(batch)}`,
    last ? `【上一句旁白】\n${last}` : '',
    '',
    '写旁白：把这一小轮在干什么、结果怎样说清楚，句数不限。不许出现工具名、命令名、参数、路径、代码。',
  ].filter(Boolean).join('\n');
}

/* 一位委员的一个会话一个旁白器。registry 让 runner 在一轮结束时把花费与最后一句取走落盘。 */
const registry = new Map();
const keyOf = (member, session) => `${member.id}/${session.id}`;

/* 旁白是 Host 自己的可选功能（2026-12-17 改默认关闭）：
   工具调用本身已经能说明运行过程，默认不再额外调模型；用户显式开启（member.narration === true）
   或环境变量 MY_AGENT_NARRATE=on 才生成；MY_AGENT_NARRATE=off 强制关闭。 */
export function narrationEnabled(member) {
  if (process.env.MY_AGENT_NARRATE === 'off') return false;
  if (process.env.MY_AGENT_NARRATE === 'on') return true;
  return member?.narration === true;
}

export function createNarrator({ member, session, text, emit }) {
  const state = {
    enabled: narrationEnabled(member),
    model: null,
    userText: String(text ?? ''),
    cycle: [],       // 本小轮：正在做的事（tools）
    byCall: new Map(),
    prev: [],        // 上一小轮（给模型看上下文）
    last: '',        // 上一句旁白
    seq: 0,
    shown: 0,
    inflight: false,
    queued: false,
    ctrl: null,
    closed: false,
    usage: newUsage(),
  };
  try {
    state.model = state.enabled ? loadNarrationModel(member) : null;
  } catch {
    // 模型配置不全时旁白直接缺席：主流程不该因为一段旁白起不来。
    state.model = null;
  }

  async function fire(batch) {
    if (!state.model || state.closed || batch.length === 0) return;
    if (state.inflight) {
      // 在飞时来了新的小轮：等它落地后用最新的这批补发一次。
      state.queuedBatch = batch;
      return;
    }
    state.inflight = true;
    state.queued = false;
    const mine = ++state.seq;
    const ctrl = new AbortController();
    state.ctrl = ctrl;
    const local = newUsage();
    let reply = '';
    try {
      for await (const chunk of streamChat({
        baseUrl: state.model.baseUrl,
        apiKey: state.model.apiKey,
        model: state.model.model,
        messages: [
          { role: 'system', content: SYS },
          { role: 'user', content: buildPrompt({ userText: state.userText, batch, prev: state.prev, last: state.last }) },
        ],
        temperature: 0,
        // 输出不设上限（用户要求）：以前按 pi 的 300 token 截，现在让它把话说完。
        // 思考档位由 loadModel 算好：固定模型 + off → thinkingType disabled（deepseek 类），
        // 由 llm.mjs 映射成上游的 thinking:{type:'disabled'}；不认识的 provider 就留空。
        ...(state.model.thinkingType ? { thinkingType: state.model.thinkingType } : {}),
        ...(state.model.reasoningEffort ? { reasoningEffort: state.model.reasoningEffort } : {}),
        ...(state.model.thinking === false ? { thinking: false } : {}),
        signal: ctrl.signal,
      })) {
        if (chunk.type === 'text') reply += chunk.text;
        else if (chunk.type === 'usage') addUsage(local, chunk.usage);
      }
    } catch (error) {
      // 失败不重试、不报错：屏上保留上一句。但要在服务端日志里留一行，
      // 否则「旁白一直不出现」会变成无人可查的静默失败。
      reply = '';
      console.error(`[narrate] ${member.id}/${session.id} ${String(error?.message ?? error).slice(0, 200)}`);
    }
    addUsage(state.usage, local);
    state.inflight = false;
    state.ctrl = null;
    if (state.closed) return;
    if (reply.trim() !== '' && mine > state.shown) {
      state.shown = mine;
      state.last = reply.trim();
      try {
        emit({ type: 'narrate', seq: mine, text: state.last, usage: local.total_tokens > 0 ? local : undefined });
      } catch {
        // onEvent 抛错不该打断这一轮
      }
    }
    const queued = state.queuedBatch;
    state.queuedBatch = null;
    if (queued && !state.closed) fire(queued);
  }

  /* 一个小轮结束（下一次思考开始前）：把这批动作交出去总结。 */
  function flushCycle() {
    if (state.cycle.length === 0) return;
    const batch = state.cycle;
    state.cycle = [];
    state.byCall.clear();
    state.prev = batch;
    fire(batch);
  }

  const narrator = {
    observe(event) {
      if (state.closed || !event) return;
      // 内核每进入一次思考就发一条 step_start；上一小轮的工具都在它之前跑完了。
      if (event.type === 'status' && event.phase === 'step_start') { flushCycle(); return; }
      if (event.type === 'tool_call') {
        const action = { callId: event.callId, tool: String(event.tool ?? ''), arg: briefInput(event.input), status: 'running', out: '' };
        state.cycle.push(action);
        state.byCall.set(event.callId, action);
        return;
      }
      if (event.type === 'tool_result') {
        const action = state.byCall.get(event.callId);
        if (action) {
          action.status = event.status === 'error' ? 'error' : 'completed';
          action.out = clip(event.result, RESULT_CLIP);
        }
        return;
      }
      // 一轮直接结束（停止/报错）时，没人来 step_start：在这里把最后一批补上。
      if (event.type === 'final') flushCycle();
    },
    close() {
      state.closed = true;
      try { state.ctrl?.abort(); } catch { /* ignore */ }
    },
    snapshot() {
      return { usage: { ...state.usage }, text: state.last };
    },
  };

  registry.set(keyOf(member, session), narrator);
  return narrator;
}

/** 一轮结束时取走花费与最后一句，并让还没落地的请求放手。取走之后 registry 不再保留。 */
export function takeNarration(member, session) {
  const key = keyOf(member, session);
  const narrator = registry.get(key);
  if (!narrator) return null;
  registry.delete(key);
  const snap = narrator.snapshot();
  narrator.close();
  if (!(snap.usage.total_tokens > 0) && !snap.text) return null;
  return snap;
}

/** 没有一轮在跑却有旁白请求在飞（比如面板重启）：整表关掉。 */
export function closeAllNarrators() {
  for (const narrator of registry.values()) narrator.close();
  registry.clear();
}
