// 委员页：只做对话（侧栏 + 会话 + 吸底输入卡）。设置全在 /member/<id>/settings 页。
// 过程（思考 / 工具调用 / 工具结果）都渲染成可展开的 details。

import { renderMarkdown } from './markdown.js';
import {
  workshopReceiptOf, workshopArtifacts, workshopAcceptance, workshopProgress, workshopUsage,
  summarizeWorkshopStep, workshopTaskKey, workshopRunUrl as workshopRunUrlOf,
  workshopStatusText as workshopStatusTextOf,
  workshopStatusText as statusTextOf,
} from './workshop-card.js';
import { connectLive, debounce } from './live.js';

const $ = (id) => document.getElementById(id);
// 触屏设备（手机）：没有 Shift 键，回车必须留给换行，发送只能点按钮。
const COARSE_POINTER = window.matchMedia('(pointer: coarse)').matches;
const memberId = location.pathname.split('/').filter(Boolean)[1];
const NL = String.fromCharCode(10);

let state = null;
let member = null;
let currentSession = null;
let streaming = false;
let live = null;
/**
 * 当前这一页是否正看着一轮在跑：
 *   · streaming=true —— 自己发的 POST 流还在读；
 *   · live 非空 —— 实时区在（包括刷新/断线后由全局 SSE 接上的被动 live，ensurePassiveLive 只在会话 running 时创建）。
 * 停止入口（/stop 不依赖 streaming）、发送键图标、Esc、/stop 命令都以它为准，不能只看 streaming。
 */
function turnRunning() {
  return Boolean(streaming || live);
}
let lastSent = null;
// 编辑历史用户消息：发送前先截断到该消息之前，再把新内容作为新消息发出。
let pendingEdit = null;
let baseTitle = '';
const PLAN_KEY = `my-agent:plan-mode:${memberId}`;
let planMode = false;
let researchStage = 'research';
let researchStageBusy = false;
try { planMode = localStorage.getItem(PLAN_KEY) === '1'; } catch { /* 隐私模式 */ }
const PERMISSION_LABELS = { restricted: '受限制', executable: '可执行', user: '用户', admin: '管理员' };
function researchPlanningAllowed() { return true; }
function permissionLabelOf(m) {
  if (!m) return '';
  return `中央委员 · ${PERMISSION_LABELS[m.permissionLevel] ?? '受限制'}`;
}
function syncResearchStageFromSession() {
  const phase = currentSession?.researchPlan?.phase === 'planning' ? 'planning' : 'research';
  researchStage = phase;
}
let composerKey = '';
let modelMenuOpen = null;
let modelMenuSeq = 0;
// 运行中队列：steer（下一轮请求前注入）与 followup（这一轮结束后执行）
let queueItems = [];
let queueSignature = '';

// 读侧显示标题：空串/纯空白或旧版自动生成留下的字面量「空」→ 默认占位；不把污染标题显示给用户。
function displaySessionTitle(session) {
  if (!session) return '未选会话';
  const raw = String(session.title ?? '').trim();
  if (raw === '') return '新会话';
  if (raw === '空' && session.titleSource !== 'manual' && session.titleLocked !== true) return '新会话';
  return raw;
}

// 把当前会话写进地址栏：刷新、复制链接、从概览点进来都回到同一段对话。
function setSessionInUrl(session) {
  const url = new URL(location.href);
  if (session?.id) url.searchParams.set('session', session.id);
  else url.searchParams.delete('session');
  history.replaceState(null, '', url.toString());
}

// 草稿按会话存在 localStorage：切会话或刷新不会丢已经打了一半的话。
const DRAFT_PREFIX = 'my-agent:draft';
function draftKeyFor(sessionId) {
  return `${DRAFT_PREFIX}:${memberId}:${sessionId ?? 'new'}`;
}
function saveDraft() {
  const input = $('input');
  if (!input) return;
  try {
    const value = input.value;
    if (value.trim() === '') localStorage.removeItem(draftKeyFor(currentSession?.id));
    else localStorage.setItem(draftKeyFor(currentSession?.id), value);
  } catch { /* 隐私模式禁 localStorage 就算了 */ }
}
function clearDraft(sessionId) {
  try { localStorage.removeItem(draftKeyFor(sessionId ?? currentSession?.id)); } catch {}
}
function restoreDraft() {
  const input = $('input');
  if (!input) return;
  let value = '';
  try { value = localStorage.getItem(draftKeyFor(currentSession?.id)) ?? ''; } catch {}
  if (input.value === value) return;
  // 后台 load() 可能在一轮发送收尾时跑：如果这时输入框已经被另一次恢复/用户写入放了文字，
  // 而本地草稿刚被这次发送清空，不要把正在显示的文字抹掉；反过来把当前输入落回草稿。
  if (input.value.trim() !== '' && value === '') {
    saveDraft();
    return;
  }
  input.value = value;
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 336)}px`;
  syncSendState();
}

/* ---------------- 未确认的发送（outbox） ----------------
 * 发消息时先把「这一次要发什么」落一份到 localStorage，再动输入框。之后分三种结局：
 *   accepted        收到服务端 accepted 事件，或会话记录/运行状态证明服务端收下了；
 *   not-accepted    请求失败且核对确认服务端没有这条 → 内容还给用户（附件一起）；
 *   unknown         核对不了 → 保留记录，提示人自己决定，绝不自动重发。
 *
 * 三条硬约束（这一轮补的）：
 *   1. 持久化失败必须让调用方知道，且**不能**趁机清空输入框；
 *   2. 记录按 submissionId 分开存，未确认的提交不会被新提交静默覆盖；
 *   3. 一切修改/删除都按 id 进行；异步核对期间新起的提交不会被旧流程碰掉。
 * 旧版存的是单条对象，读的时候自动迁移，不需要用户做任何事。
 */
const OUTBOX_PREFIX = 'my-agent:outbox';
function outboxKey() { return `${OUTBOX_PREFIX}:${memberId}`; }

function outboxStore() {
  try {
    const raw = localStorage.getItem(outboxKey());
    if (!raw) return { v: 2, items: [] };
    const parsed = JSON.parse(raw);
    // 兼容上一版：单条 { id, sessionId, text, ... }
    if (parsed && typeof parsed.text === 'string' && !Array.isArray(parsed.items)) {
      return { v: 2, items: [parsed] };
    }
    if (parsed && Array.isArray(parsed.items)) {
      return {
        v: 2,
        items: parsed.items.filter((item) => item && typeof item.id === 'string' && typeof item.text === 'string'),
      };
    }
    return { v: 2, items: [] };
  } catch {
    return { v: 2, items: [] };
  }
}

/** 写回 outbox：成功与否必须让调用方知道（以前是静默吞掉）。 */
function saveOutboxStore(store) {
  try {
    if (!store.items.length) localStorage.removeItem(outboxKey());
    else localStorage.setItem(outboxKey(), JSON.stringify({ v: 2, items: store.items }));
    return { ok: true };
  } catch (error) {
    const name = String(error?.name ?? '');
    const message = String(error?.message ?? error);
    const quota = name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || /quota|exceed/i.test(message);
    return { ok: false, quota, error: message };
  }
}

function outboxList() { return outboxStore().items; }
function outboxFind(id) { return outboxList().find((item) => item.id === id) ?? null; }
function outboxPut(record) {
  const store = outboxStore();
  const at = store.items.findIndex((item) => item.id === record.id);
  if (at >= 0) store.items[at] = { ...store.items[at], ...record };
  else store.items.push(record);
  return saveOutboxStore(store);
}
function outboxPatch(id, patch) {
  const store = outboxStore();
  const at = store.items.findIndex((item) => item.id === id);
  if (at < 0) return { ok: true, missing: true };
  store.items[at] = { ...store.items[at], ...patch };
  return saveOutboxStore(store);
}
/** 只按 id 删一条；绝不「清空全部」（否则可能删掉别人刚起的新提交）。 */
function outboxDrop(id) {
  const store = outboxStore();
  const next = store.items.filter((item) => item.id !== id);
  if (next.length === store.items.length) return { ok: true, missing: true };
  return saveOutboxStore({ v: 2, items: next });
}

/**
 * 会话记录里有没有这次提交。
 * 新记录带 submissionId → 精确比对；没有这个字段的旧记录 → 退回「正文 + 时间窗」。
 * 关键是：正文相同但 submissionId 不同的记录**不算**（那就是另一次提交）。
 */
async function sessionHasUserMessage(submission) {
  const sessionId = submission?.sessionId;
  if (!sessionId) return null;
  let data = null;
  try {
    data = await api(`/api/members/${memberId}/sessions/${encodeURIComponent(sessionId)}`);
  } catch {
    return null;
  }
  const list = Array.isArray(data?.transcript) ? data.transcript : [];
  const wanted = String(submission.text ?? '').trim();
  const since = Number(submission.at);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const item = list[i];
    if (item?.role !== 'user') continue;
    if (typeof item.submissionId === 'string' && item.submissionId !== '') {
      if (item.submissionId === submission.id) return true;
      continue; // 别人（或别的提交）的同文消息，不算
    }
    const at = Date.parse(item.at ?? '');
    if (Number.isFinite(since) && Number.isFinite(at) && at < since - 60000) break;
    if (String(item.text ?? '').trim() === wanted) return true;
  }
  return false;
}

/** 这个委员用的模型提供方有没有配好：没配就是「一发消息就失败」，得先说清楚。 */
function modelConfigured() {
  const wanted = member?.model?.provider;
  if (!wanted) return true; // 没指定就按全局默认走，失败时再报
  const providers = state?.models?.providers ?? {};
  const provider = providers[wanted];
  if (!provider) return false;
  return Array.isArray(provider.models) ? provider.models.length > 0 : true;
}

/**
 * 首页/首次使用的「拦路问题」提示：模型没配、写根不存在。
 * 这两种情况以前只会在发消息之后炸出一句内部错误，人不知道去哪改。
 */
function paintSetupNotice() {
  if (!member) return;
  const problems = [];
  if (!modelConfigured()) {
    problems.push(`这个委员用的模型提供方「${member.model.provider}」没有配置（或没有模型）：现在发消息会失败。去设置页加一个提供方（baseURL + 模型），或在 models.json 里写。`);
  }
  if (member.writeRootExists === false) {
    problems.push(`这个委员的写根不存在：${member.writeRoot}。发消息会因为目录不存在失败，先建目录或改委员设置。`);
  }
  if (!problems.length) {
    document.querySelector('.send-notice.setup')?.remove();
    return;
  }
  // 发送失败的提示优先：那是「刚发生的事」，不能被首次配置提示顶掉
  if (document.querySelector('.send-notice:not(.setup)')) return;
  const existing = document.querySelector('.send-notice.setup');
  if (existing && existing.dataset.text === problems.join('|')) return;
  const bar = sendNotice('', [['打开委员设置', () => { location.href = `/member/${member.id}/settings`; }], ['配置模型', () => { location.href = '/settings'; }]], { allowEmpty: true });
  if (!bar) return;
  bar.classList.add('setup');
  bar.dataset.text = problems.join('|');
  bar.querySelector('.txt').textContent = problems.join(' ');
}

/** 这个会话现在是不是有轮次在跑：有，就说明服务端确实收下了我们那条消息。 */
async function sessionTurnRunning(sessionId) {
  try {
    const data = await api(`/api/members/${memberId}?shell=1`);
    const found = (data?.sessions ?? []).find((item) => item.id === sessionId);
    return found ? found.running === true : false;
  } catch {
    return null; // 连状态都读不到：只能算「无法确认」
  }
}

/**
 * 判断一次提交在服务端到底是什么状态，不猜：
 *   accepted      会话记录里已经有这次提交（submissionId 精确比对），或这个会话正在跑；
 *   not-accepted  记录里没有、也没有在跑 → 可以安全放回输入框；
 *   unknown       读不到会话状态 → 只保留草稿，绝不自动重发。
 */
async function resolveSubmission(submission) {
  const inTranscript = await sessionHasUserMessage(submission);
  if (inTranscript === true) return { outcome: 'accepted', via: 'transcript' };
  // 会话记录里明确没有这条：即使此刻有**另一条**新消息正在跑，也不能把旧提交误判成已接受。
  if (inTranscript === false) return { outcome: 'not-accepted', via: 'transcript' };
  // 读不到会话记录时才参考运行状态：正在跑至少不能自动重发。
  const running = await sessionTurnRunning(submission.sessionId);
  if (running === true) return { outcome: 'accepted', via: 'running' };
  if (running === null) return { outcome: 'unknown', via: 'state' };
  return { outcome: 'unknown', via: 'transcript' };
}

/** 输入区上方的一条常驻提示：说明这次发送现在处于什么状态（不是一闪就没的 toast）。 */
function sendNotice(text, actions = [], { allowEmpty = false } = {}) {
  const composer = document.querySelector('.composer');
  if (!composer) return null;
  if (!text && !allowEmpty) return null;
  document.querySelector('.send-notice')?.remove();
  const bar = el('div', 'send-notice');
  bar.append(el('span', 'txt', text));
  for (const [label, run] of actions) {
    const button = el('button', 'link', label);
    button.type = 'button';
    button.onclick = () => { bar.remove(); run?.(); };
    bar.append(button);
  }
  const close = el('button', 'x', '×');
  close.type = 'button';
  close.title = '知道了';
  close.onclick = () => bar.remove();
  bar.append(close);
  composer.prepend(bar);
  return bar;
}

/** 存储写不进去时怎么说：说清「没发出去」和「为什么」，并给出可操作的两条路。 */
function storageFailureNotice(result) {
  const why = result?.quota
    ? '浏览器的存储空间满了（附件或很长的正文占满）'
    : '这个浏览器禁止了本地存储（隐私模式、站点设置或扩展拦了）';
  const text = `没法可靠保存这次提交：${why}。消息没有发出去，输入框里的内容原样留着。清理浏览器存储或换一个浏览器再试。`;
  sendNotice(text, [['知道了', null]]);
  toast('消息没有发出：无法保存提交记录');
}

/**
 * 把一次没发出去的提交还给用户（正文+附件）。
 * 输入框里已经有用户正在写的内容时**不覆盖**：改成挂起（restore-pending），
 * 在提示条上给一个「取回上一条」按钮，由人决定什么时候换。
 */
function restoreSubmission(submission, note, { force = false } = {}) {
  const input = $('input');
  const currentText = String(input?.value ?? '');
  const hasOwnText = currentText.trim() !== '';
  const hasOwnAttachments = pendingAttachments.length > 0;
  if (!force && (hasOwnText || hasOwnAttachments)) {
    const pending = { ...submission, state: 'restore-pending' };
    const saved = outboxPut(pending);
    if (!saved.ok) {
      // 连挂起都存不下：至少把提示说清楚，内容仍在 outbox 的旧副本里（若之前写成功过）
      sendNotice('这条没发出去的消息暂时存不下来，请先复制下面提示里的内容再清理存储。');
      return false;
    }
    sendNotice(`${note} 输入框里已经有你在写的内容，所以没有覆盖。`, [
      ['取回上一条', () => takeBackPending(submission.id)],
      ['丢掉这条', () => { outboxDrop(submission.id); sendNotice('已丢掉那条没发出去的内容。'); }],
    ]);
    return false;
  }
  if (input) {
    input.value = submission.text;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 336)}px`;
  }
  if (Array.isArray(submission.attachments) && submission.attachments.length) {
    pendingAttachments = submission.attachments.slice();
    renderAttachmentTray();
    savePendingAttachments();
  }
  outboxDrop(submission.id);
  // 立刻落成草稿：后面还会 load() 一次，它会用 localStorage 里的草稿覆盖输入框。
  // 不存的话，刚放回来的正文会被 restoreDraft() 清掉。
  saveDraft();
  syncSendState();
  if (note) sendNotice(note);
  return true;
}

/** 用户在提示条上点「取回上一条」：明确的操作，才允许覆盖正在写的内容。 */
function takeBackPending(id) {
  const submission = outboxFind(id);
  if (!submission) { sendNotice('那条内容已经不在草稿里了。'); return; }
  const input = $('input');
  const hasOwn = String(input?.value ?? '').trim() !== '' || pendingAttachments.length > 0;
  if (hasOwn && !confirm('输入框里已经有内容，用这条没发出去的消息替换掉？')) return;
  // 用户已经明确点过按钮（必要时还确认过），这里允许覆盖输入框
  restoreSubmission({ ...submission, state: 'not-accepted' }, '已把上一条没发出去的内容放回输入框。', { force: true });
}

/**
 * 输入框空着时，把「挂起待取回」的旧提交放回来（例如刷新之后）。
 * 输入框里有内容就什么都不做——绝不覆盖用户正在写的字。
 */
function restorePendingIfIdle() {
  if (String($('input')?.value ?? '').trim() !== '') return;
  if (pendingAttachments.length > 0) return;
  const sid = currentSession?.id ?? null;
  if (!sid) return;
  const list = pendingRestores().filter((item) => item.sessionId === sid);
  if (!list.length) return;
  const first = list[0];
  const ok = restoreSubmission({ ...first, state: 'not-accepted' }, '上一条没发出去的内容已放回输入框（没有自动重发）。');
  if (ok && list.length > 1) {
    sendNotice(`还有 ${list.length - 1} 条没发出去的内容挂着，点「取回上一条」逐条取回。`, [
      ['取回上一条', () => takeBackPending(list[1].id)],
    ]);
  }
}

/** 挂起等待取回的那些（按时间从旧到新）。 */
function pendingRestores() {
  return outboxList().filter((item) => item.state === 'restore-pending').sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

/**
 * 页面加载/切会话时核对 outbox：这一次到底发出去没有。
 * 只对「同一个提交 + 同一个会话」核对一次（load() 每 15 秒被调一次，不能反复打接口）。
 * 全程按 id 读改，异步期间用户新起的提交不会被这里删掉或改掉。
 */
let outboxRecoveryMark = '';
// 正在提交/收尾的那一次：由 sendTurn 自己负责判定与提示，页面加载时的核对要让开，
// 否则同一个提交会被两处各解释一次，提示自相矛盾。
let activeSubmission = '';
async function recoverOutbox() {
  if (activeSubmission) return;
  const sid = currentSession?.id ?? null;
  if (!sid) return;
  for (const pending of outboxList()) {
    if (pending.sessionId !== sid) continue; // 不是当前会话的那条：留着，切过去再核对
    const mark = `${pending.id}:${sid}`;
    if (outboxRecoveryMark === mark) continue;
    outboxRecoveryMark = mark;
    const verdict = await resolveSubmission(pending);
    // 异步期间用户可能已经把这条处理掉/换掉了：只处理「还是同一条、同一状态」的情况
    const current = outboxFind(pending.id);
    if (!current || current.state !== pending.state) continue;
    if (verdict.outcome === 'accepted') {
      // 已确认发出的那条：直接丢掉 outbox 记录即可，不再显示输入区上方的「已发出」提示栏
      // （via 'running' 与 'transcript' 都不显示；2026-12-19 委员长当场要求）。
      outboxDrop(pending.id);
      continue;
    }
    if (verdict.outcome === 'not-accepted') {
      restoreSubmission(current, '上一次的发送没成功，内容已放回输入框，附件也在（没有自动重发）。');
      continue;
    }
    // 无法确认：允许下一次 load 再核对一次（那时状态可能已经能读到了）
    outboxRecoveryMark = '';
    sendNotice('上一次的发送状态无法确认，草稿已保留，刷新也不会丢；先看下面的对话记录，确认没有再发送。', [
      ['放回输入框', () => takeBackPending(pending.id)],
    ]);
  }
}

const ATTACH_PREFIX = 'my-agent:attachments';
function attachKeyFor(sessionId) {
  return `${ATTACH_PREFIX}:${memberId}:${sessionId ?? 'new'}`;
}
function savePendingAttachments() {
  try {
    const key = attachKeyFor(currentSession?.id);
    if (pendingAttachments.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(pendingAttachments));
  } catch { /* 隐私模式禁 localStorage 就算了 */ }
}
function clearAttachmentsKey(key) {
  try { localStorage.removeItem(key); } catch {}
}
function restorePendingAttachments() {
  let list = [];
  try { list = JSON.parse(localStorage.getItem(attachKeyFor(currentSession?.id)) ?? '[]'); } catch {}
  pendingAttachments = Array.isArray(list)
    ? list.filter((item) => item && typeof item.url === 'string')
    : [];
  renderAttachmentTray();
  syncSendState();
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: options.body ? { 'content-type': 'application/json' } : {},
    cache: 'no-store',
    ...options,
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
  return data;
}

const h = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let toastTimer = null;
function toast(text) {
  const node = $('toast');
  node.textContent = text;
  node.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), 2600);
}

// 文字都能选中复制之后，点一下会话行会连带切走；拖动选过字就别切。
function hasSelection() {
  const selection = window.getSelection();
  return Boolean(selection && selection.toString().trim());
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/* 图标直接用 dsh InputBar.tsx 里的 path：箭头是实心 fill，不是描边 */
function iconArrow() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.innerHTML = '<path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor"/>';
  return svg;
}

function iconStop() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.innerHTML = '<rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor"/>';
  return svg;
}

/* ---------------- 载入 ---------------- */

async function load({ transcript = true, state: refreshState = true, toBottom = false } = {}) {
  closeCommandMenu();
  closeModelMenu();
  const [stateData, memberData] = await Promise.all([
    refreshState || !state ? api('/api/models') : Promise.resolve(null),
    api(`/api/members/${memberId}?shell=1`),
  ]);
  if (stateData) state = stateData;
  member = memberData;
  if (!currentSession || !member.sessions.some((item) => item.id === currentSession.id)) {
    const wanted = new URLSearchParams(location.search).get('session');
    // 没有指定会话时选最近有内容的一个；地址栏里明确指定了（包括刚建的空会话），就照它来。
    const filled = member.sessions.filter((item) => (item.messageCount ?? item.transcript?.length ?? 0) > 0);
    const byRecent = [...filled].sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0)
      || String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
    const latest = byRecent[0] ?? member.sessions[member.sessions.length - 1] ?? null;
    currentSession = member.sessions.find((item) => item.id === wanted) ?? latest;
  }
  // 用刚拉到的对象替换内存里的旧对象：否则轮次结束后标题、running、updatedAt 都是旧的。
  if (currentSession) currentSession = member.sessions.find((item) => item.id === currentSession.id) ?? currentSession;
  if (!researchPlanningAllowed()) planMode = false;
  syncResearchStageFromSession();
  setSessionInUrl(currentSession);
  // SSE 作用域跟随当前会话：断线重连时带上 afterSeq（最后收到的 seq）续传漏掉的事件。
  connectLive(onTurn, { memberId, sessionId: currentSession?.id ?? '', getAfterSeq: () => seqOf(currentSession?.id) });
  baseTitle = `${member.name} · 委员`;
  if (!document.hidden) document.title = baseTitle;
  renderSide();
  renderHead();
  // 一轮结束、改名这类刷新不需要重建模型下拉；只有 provider/model/思考档位真的变了才重建。
  const signature = composerSignature();
  if (signature !== composerKey) renderComposer();
  else updateBusy();
  restoreDraft();
  restorePendingAttachments();
  if (!streaming) await recoverOutbox();
  if (!streaming) restorePendingIfIdle();
  paintSetupNotice();
  await loadQueue();
  scheduleRunPanelRefresh();
  if (!streaming && !live) setStatus(member.status === 'running' ? 'run' : 'idle', member.status === 'running' ? '运行中' : '空闲');
  // 轮次结束时只刷新外壳；重画 transcript 会把已展开的工具步骤折回去并闪一下。
  if (transcript) renderTranscript({ toBottom });
}

/* ---------------- 侧栏 ---------------- */

function renderSide() {
  const side = $('side');
  const oldList = side.querySelector('.side-list');
  const oldScroll = oldList ? oldList.scrollTop : 0;
  side.innerHTML = '';

  const top = el('div', 'side-top');
  // 卡头只显示委员名称（12-19 委员长要求）：头像方块、权限、模型、执行环境、简介全都不显示。
  top.append(el('div', 'n', member.name));
  side.append(top);

  const fresh = el('button', 'side-new', '＋ 新会话');
  fresh.onclick = createSession;
  side.append(fresh, el('div', 'side-label', '会话'));

  const list = el('div', 'side-list');
  // 空会话（一条消息都没有的「新会话」）不进列表，除非是当前正在看的那个或正在跑：
  // 连点「＋ 新会话」或用接口建出来的空会话会把真会话挤到下面（12-19 实测堆了 11 个同名空会话）。
  const isEmptySession = (session) => (session.messageCount ?? session.transcript?.length ?? 0) === 0;
  const ordered = [...member.sessions]
    .filter((session) => !isEmptySession(session) || session.id === currentSession?.id || session.running || session.queued)
    .sort((a, b) => ((a.archived ? 1 : 0) - (b.archived ? 1 : 0))
      || ((b.running ? 2 : 0) + (b.queued ? 1 : 0)) - ((a.running ? 2 : 0) + (a.queued ? 1 : 0))
      || String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
  if (!ordered.length) list.append(el('div', 'empty-note', '还没有会话；发第一条消息会自动建一个'));
  for (const session of ordered) {
    const row = el('button', `side-item${currentSession?.id === session.id ? ' on' : ''}${session.archived ? ' archived' : ''}`);
    row.dataset.sid = session.id;
    row.append(el('span', 't', displaySessionTitle(session)));
    if (session.archived) {
      const badge = el('span', 'arch-badge', '已归档');
      badge.title = '已归档：可在会话菜单里取消归档';
      row.append(badge);
    }
    if (session.queued) {
      const badge = el('span', 'arch-badge queue-badge', '排队中');
      badge.title = '已接收，正在等同一委员的前一轮结束；尚未开始执行';
      row.append(badge);
    }
    // 一个会话最多一个点：正在跑就显示空心环（这时候「未读」没意义），否则才提示未读实心点。
    if (session.running) {
      const dot = el('span', 'run-dot', '');
      dot.title = '这个会话正在跑';
      row.append(dot);
    } else if (session.unread) {
      const dot = el('span', 'unread-dot', '');
      dot.title = '有新内容没看';
      row.append(dot);
    }
    const more = el('span', 'more', '⋯');
    more.title = '改名 / 导出 / 清空 / 删除';
    row.append(more);
    row.onclick = (event) => {
      if (event.target === more) { event.stopPropagation(); sessionMenu(session, more); return; }
      if (hasSelection()) return;
      if (streaming) return toast('等这一轮跑完或先停止');
      currentSession = session;
      syncResearchStageFromSession();
      setSessionInUrl(session);
      toggleDrawer(false);
      renderSide();
      renderHead();
      // 切会话＝新进入一个会话页面：滚到底。
      renderTranscript({ toBottom: true });
      renderComposer();
      updateBusy();
      if (!streaming && !live) setStatus(member.status === 'running' ? 'run' : 'idle', member.status === 'running' ? '运行中' : '空闲');
    };
    list.append(row);
  }
  side.append(list);
  list.scrollTop = oldScroll;

  // 侧栏底部不再放「委员设置」：右上角已经有「⚙ 设置」，一个页面两个入口只会让人多点一次
  // 或者猜「两处设置是不是不一样」（2026-12-13 用户令：把左下的删了）。
}

/* ---------------- 头部 ---------------- */

function renderHead() {
  const head = $('head');
  head.innerHTML = '';
  const titles = el('div', 'titles');
  // 返回键统一放左上角第一项：先去控制台，再看当前所在。
  const back = el('button', 'crumb back', '← 委员会控制台');
  back.onclick = () => { location.href = '/'; };
  const hereText = `${member.name} · ${currentSession ? displaySessionTitle(currentSession) : '未选会话'}`;
  const here = el('span', 'crumb now');
  // 文本包一层 span 才能出省略号：.crumb 是 inline-flex，text-overflow 对弹性容器里的匿名文本不生效，
  // 原来会话名被硬切掉一段且没有省略号（12-19 截图）。
  here.append(el('span', 'crumb-text', hereText));
  here.title = hereText;
  titles.append(back, el('span', 'sep', '/'), here);
  head.append(titles);

  // 状态与用量不再占头部：头部只留会话标题与右上角两个按钮（2026-12-13 委员长要求），
  // 实时信息全部下移到 header 下方那条 .live 里（见 liveStrip）。
  const actions = el('div', 'acts');
  const menu = el('button', 'menu-btn', '☰');
  menu.title = '会话列表';
  menu.onclick = () => toggleDrawer();
  actions.append(menu);
  // 销毁是不可逆操作，放到设置页的「危险操作」里；头部只留日常入口，避免误点。
  const settings = el('button', 'pill', '⚙ 设置');
  settings.title = '委员设置';
  settings.onclick = () => { location.href = `/member/${member.id}/settings`; };
  actions.append(settings);
  head.append(actions);

  paintUsage();
}

/* 状态行：启动中 / 连接 MCP / 等模型 / 执行工具 / 空闲。
   数据来自 mcp_ready、first_token、tool_pending、tool_call、done 等事件。
   顶部不再有常驻状态/旁白区域：常规态不显示，异常用 toast 或当前消息内提示；状态与用量收进输入卡下方的可展开详情。 */
function setStatus(phase, text, opts = {}) {
  const value = text || (phase === 'idle' ? '空闲' : '运行中');
  if (phase === 'run' && liveState.phase !== 'run') {
    liveState.turnStartedAt = Date.now();
    liveState.turnEndedAt = 0;
    liveState.tools = [];
    liveState.thinking = '';
    liveState.turnUsage = newUsage();
    liveState.note = '';
    liveState.noteBad = false;
    liveState.firstTokenMs = null;
    liveState.step = 0;
    liveState.toolCalls = 0;
    liveState.toolFailures = 0;
    liveState.toolMs = 0;
    liveState.currentTool = '';
    liveState.activity = '';
    liveState.compaction = null;
  }
  if (phase !== 'run') {
    liveState.tool = null;
    if (phase === 'idle') liveState.turnEndedAt = Date.now();
  }
  liveState.phase = phase;
  liveState.text = value;
  // 常规阶段不再占屏幕；异常（bad）用轻量 toast 说一次。
  if (opts.note && phase === 'bad') {
    try { toast(value); } catch { /* 页面未就绪时就算了 */ }
  }
  if (opts.note) {
    liveState.note = value;
    liveState.noteBad = phase === 'bad';
  }
  ensureLiveTicker();
  paintUsage();
}
function newUsage() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0, known: { cached: false, reasoning: false } };
}

/* 缺失字段与真实 0 要分开：提供方没给 cached/reasoning 时 known=false，界面不把它当 0 展示。 */
function usageFieldKnown(usage, field) {
  if (!usage || typeof usage !== 'object') return false;
  if (usage.known && typeof usage.known === 'object' && typeof usage.known[field] === 'boolean') return usage.known[field];
  if (field === 'cached') return usage.prompt_tokens_details?.cached_tokens !== undefined || usage.cached_tokens !== undefined;
  if (field === 'reasoning') return usage.completion_tokens_details?.reasoning_tokens !== undefined || usage.reasoning_tokens !== undefined;
  return usage[field] !== undefined && usage[field] !== null;
}

function addUsageTo(total, usage) {
  if (!usage || typeof usage !== 'object') return total;
  if (!total.known) total.known = { cached: false, reasoning: false };
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += n(usage.prompt_tokens);
  total.completion_tokens += n(usage.completion_tokens);
  total.total_tokens += n(usage.total_tokens);
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens;
  if (cached !== undefined && cached !== null && Number.isFinite(Number(cached))) { total.cached_tokens += Number(cached); total.known.cached = true; }
  const reasoning = usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens;
  if (reasoning !== undefined && reasoning !== null && Number.isFinite(Number(reasoning))) { total.reasoning_tokens += Number(reasoning); total.known.reasoning = true; }
  total.steps += 1;
  return total;
}

const liveState = {
  phase: 'idle',
  text: '空闲',
  note: '',        // 最近一条异常/阶段提示（只在详情里看）
  noteBad: false,
  turnStartedAt: 0,
  turnEndedAt: 0,
  tool: null,      // { name, startedAt }
  activity: '',    // 来自真实 Tool Event 的人话活动
  lastTool: null,  // { name, status, ms, bytes }
  usage: null,     // 最后一轮「最后一步」的 usage（算当前请求上下文占用用）
  turnUsage: newUsage(),    // 当前这一轮的累计用量
  usageTotal: null,         // 最近一轮的累计总量（整个一轮的花销）
  sessionUsage: null,       // 本会话累计
  lastMeta: null,           // 最近一轮：{ model, provider, contextWindow, context, durationMs, firstTokenMs, toolCalls, step }
  tools: [],       // 当前这一轮的工具流水
  thinking: '',    // 当前这一轮的思考原文（界面在实时「思考」块里展示，见 paintLiveThink）
  firstTokenMs: null,
  step: 0,
  toolCalls: 0,
  toolFailures: 0,
  toolMs: 0,
  currentTool: '',
  conn: 'up',      // SSE 连接状态：up / down
  timer: null,
  context: null,   // 上下文管理总览（/context）
  contextLoading: false,
  contextFetchedAt: 0,
  compaction: null, // 最近一次 compacted 事件（本轮内即时反馈）
  usageContextWindow: null, // 当前 usage 那一轮记录的模型窗口（模型切换后不引用新模型）
};

function fmtSecs(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m${String(s).padStart(2, '0')}s`;
}

/* 轮次耗时与首 Token 用同一精度（0.1s），避免出现「耗时 1s、首字 1.3s」这种看起来矛盾的数字。 */
function fmtDuration(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 60000) return `${(value / 1000).toFixed(1)}s`;
  return fmtSecs(value);
}

function fmtTokens(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

/* 字节数单独格式化：以前借 fmtTokens 再加个 B，会显示成「1.2kB」这种不存在的单位。 */
function fmtBytes(n) {
  const value = Number(n);
  if (!Number.isFinite(value) || value <= 0) return '0B';
  if (value < 1024) return `${Math.round(value)}B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
  return `${(value / 1024 / 1024).toFixed(1)}MB`;
}

/* 工具名说人话：去掉 mcp__服务名__ 前缀，常见工具换成中文动词。
   参数只留一行摘要（路径只留文件名），不当成日志摊在屏幕上。 */
const TOOL_VERBS = {
  read: '读', write: '写', edit: '改', ls: '看目录', grep: '搜', glob: '找文件',
  search_sessions: '翻历史', remember: '记一笔',
  memory_context: '回想', memory_search: '搜记忆', memory_get: '翻记忆', memory_add: '写记忆', memory_supersede: '改记忆',
  machine_search: '查本机', machine_get: '看本机说明', machine_append: '记本机事实',
  run_inline: '开工序', run_program: '开工序', inspect: '看回执', result: '取结果',
  status: '看车间', list: '看清单', resume: '续跑', cancel: '取消', recover: '收尾',
  search: '搜网页', fetch: '抓网页',
};

function toolLabel(name) {
  const parts = String(name ?? '').split('__');
  const short = parts[parts.length - 1] || '工具';
  return TOOL_VERBS[short] ?? short;
}

/** 参数摘要：只取“能安全放进活动摘要”的定位字段（文件名只留末段）。
 *  URL、搜索词、命令、文件内容一律不进摘要——那些放可展开详情。 */
const TOOL_ARG_PATH_FIELDS = ['file_path', 'path', 'file', 'dir', 'dir_path', 'target', 'cwd'];
const TOOL_ARG_NAME_FIELDS = ['name', 'title', 'id', 'skill', 'goalId', 'planId', 'runId', 'stepId'];

function toolArg(input) {
  if (!input || typeof input !== 'object') return '';
  const pathField = TOOL_ARG_PATH_FIELDS.find((k) => typeof input[k] === 'string' && input[k].trim() !== '');
  if (pathField) {
    const value = String(input[pathField]).trim();
    const base = value.split(/[\\/]/).filter(Boolean).pop() ?? value;
    return base.length > 40 ? `${base.slice(0, 40)}…` : base;
  }
  const nameField = TOOL_ARG_NAME_FIELDS.find((k) => typeof input[k] === 'string' && input[k].trim() !== '');
  if (nameField) {
    const value = String(input[nameField]).trim();
    return value.length > 40 ? `${value.slice(0, 40)}…` : value;
  }
  return '';
}

const TOOL_STATUS_TEXT = {
  preparing: '准备参数',
  running: '执行中',
  completed: '完成',
  cancelled: '已取消',
  timeout: '超时',
  error: '失败',
  approval_required: '等待批准',
};
function toolStatusText(status) {
  return TOOL_STATUS_TEXT[status] ?? (status || '');
}

function activityForTool(tool, input, status = 'running', extra = {}) {
  const parts = String(tool ?? '').split('__');
  const short = parts[parts.length - 1] || '工具';
  const arg = toolArg(input);
  const target = arg ? ` ${arg}` : '';
  if (status === 'cancelled') return `已取消：${toolLabel(tool)}${target}`;
  if (status === 'timeout') return `超时：${toolLabel(tool)}${target}`;
  if (status === 'approval_required') return `等待批准：${toolLabel(tool)}${target}`;
  if (status && status !== 'completed' && status !== 'running') {
    return `工具执行失败：${toolLabel(tool)}${target}${extra.error ? `（${String(extra.error).slice(0, 80)}）` : ''}`;
  }
  if (status === 'running') {
    if (short === 'read') return `正在读取${target || '文件'}……`;
    if (short === 'grep' || short === 'glob' || short === 'find' || short === 'ls') return `正在查找${target || '文件'}……`;
    if (short === 'search' || short === 'fetch') return '正在查资料……';
    if (short === 'run_inline' || short === 'run_program' || short === 'workshop_run') return '正在调用 Toolkit Workflow……';
    if (short === 'write' || short === 'edit') return `正在修改${target || '文件'}……`;
    if (short === 'process_run') return '正在运行命令……';
    return `正在调用${toolLabel(tool)}${target}……`;
  }
  if (short === 'read') return `读取了${target || '文件'}`;
  if (short === 'write' || short === 'edit') return `已完成文件修改${target ? '：' + arg : ''}`;
  if (short === 'process_run') return '命令已完成';
  if (short === 'search' || short === 'fetch') return '资料已取回';
  if (short === 'run_inline' || short === 'run_program' || short === 'workshop_run') return 'Toolkit Workflow 已返回结果';
  if (extra.ms || extra.bytes) return `${toolLabel(tool)}完成${extra.ms ? ` · ${fmtSecs(extra.ms)}` : ''}`;
  return `${toolLabel(tool)}完成`;
}

function toolLine(entry) {
  const bits = [toolStatusText(entry.status)];
  if (entry.status === 'running') bits.push(fmtSecs(Date.now() - (entry.startedAt ?? Date.now())));
  else if (Number.isFinite(entry.ms)) bits.push(fmtSecs(entry.ms));
  if (!entry.status || entry.status === 'completed' || entry.status === 'error') {
    if (Number.isFinite(entry.bytes)) bits.push(fmtBytes(entry.bytes));
  }
  return bits.join(' · ');
}

function modelInfoOf() {
  return state?.models?.providers?.[member?.model?.provider]?.modelInfo?.[member?.model?.model] ?? null;
}

/**
 * 当前请求的上下文占用：只认模型真实返回的 usage.prompt_tokens（source=usage）。
 * 窗口优先用这一轮记录里的 contextWindow（模型切换后不引用新模型的窗口），其次当前模型配置。
 * 没有 prompt 读数时返回 null（不拿估算值冒充真实占用）。
 */
function contextInfo(usage, windowOverride = null) {
  const prompt = Number(usage?.prompt_tokens);
  if (!Number.isFinite(prompt) || prompt <= 0) return null;
  let window = Number(windowOverride);
  if (!(window > 0)) window = Number(liveState.usageContextWindow ?? 0);
  if (!(window > 0)) window = Number(liveState.lastMeta?.contextWindow ?? 0);
  if (!(window > 0)) window = Number(modelInfoOf()?.contextWindow ?? 0);
  if (!(window > 0)) return { prompt, window: null, pct: null };
  const pct = (prompt / window) * 100;
  return { prompt, window, pct: pct < 1 ? pct.toFixed(2) : pct.toFixed(1) };
}

function pricingFor(meta = {}) {
  const provider = meta.provider ?? member?.model?.provider;
  const model = meta.model ?? member?.model?.model;
  const info = state?.models?.providers?.[provider]?.modelInfo?.[model];
  return info?.pricing ?? null;
}

/**
 * 费用估算（本地估算，不是真实账单）：
 *   - 没配价格：known=false，不默认当 0
 *   - 缓存输入单独配置 cacheRead 才按它算；没配置时不假定与普通输入同价，缓存部分不计入并标 partial
 */
function costBreakdown(usage, meta = {}) {
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  if (!usage || n(usage.total_tokens) <= 0) return { known: false, reason: 'no-usage' };
  const pricing = pricingFor(meta);
  if (!pricing || !Number.isFinite(pricing.input) || !Number.isFinite(pricing.output)) return { known: false, reason: 'no-pricing' };
  const prompt = n(usage.prompt_tokens);
  const cached = usageFieldKnown(usage, 'cached') ? n(usage.cached_tokens) : 0;
  const output = n(usage.completion_tokens);
  const uncached = Math.max(0, prompt - cached);
  const inputCost = (uncached / 1e6) * pricing.input;
  const outputCost = (output / 1e6) * pricing.output;
  const cacheConfigured = Number.isFinite(pricing.cacheRead);
  const cacheCost = cacheConfigured ? (cached / 1e6) * pricing.cacheRead : null;
  const total = inputCost + outputCost + (cacheCost ?? 0);
  return { known: true, inputCost, outputCost, cacheCost, cacheConfigured, total, partial: cached > 0 && !cacheConfigured };
}

/* 输入卡下面的用量区：默认单行关键指标 + 整条可点击（键盘可操作）的分类详情。
   单行优先顺序：输入/输出/缓存/上下文占用/本会话/本轮/耗时/首字/工具步数/费用（有单价时）。
   宽度不够时自然换行（不横向溢出），窄屏可隐藏次要指标；不再放「详情」文字或独立按钮。
   没有数据时不放固定空白：只留一行「还没有用量读数」。 */
let usageOpen = false;
let usageSignature = '';

function usageSummaryData(running) {
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  // 运行中但这一轮还没拿到任何用量读数（刚发消息、等首字、首步还没回来）时，退回上一轮的完整读数：
  // 底部条保持「输入/输出/缓存/上下文/本会话/本轮/耗时/首字/工具」整行，不塌成「本会话 + 耗时」残行。
  const liveTurn = Boolean(running) && n(liveState.turnUsage?.total_tokens) > 0;
  const turn = liveTurn ? liveState.turnUsage : liveState.usageTotal;
  const session = liveState.sessionUsage;
  const meta = liveState.lastMeta ?? {};
  const items = [];
  if (turn && n(turn.total_tokens) > 0) {
    items.push({ k: 'in', t: `输入 ${fmtTokens(n(turn.prompt_tokens))}` });
    items.push({ k: 'out', t: `输出 ${fmtTokens(n(turn.completion_tokens))}` });
    if (usageFieldKnown(turn, 'cached')) {
      const rate = n(turn.prompt_tokens) > 0 ? `${((n(turn.cached_tokens) / n(turn.prompt_tokens)) * 100).toFixed(1)}%` : '';
      items.push({ k: 'cache', t: `缓存 ${fmtTokens(n(turn.cached_tokens))}${rate ? `（${rate}）` : ''}` });
    }
    const ctx = contextInfo(liveState.usage, liveState.usageContextWindow ?? meta.contextWindow);
    if (ctx) {
      const pct = Number(ctx.pct);
      const cls = ctx.pct !== null && Number.isFinite(pct) && pct >= 75 ? ' bad' : (ctx.pct !== null && Number.isFinite(pct) && pct >= 50 ? ' warn' : '');
      items.push({ k: 'ctx', cls, t: ctx.window ? `上下文 ${ctx.pct}%／${fmtTokens(ctx.window)}` : `上下文 ${fmtTokens(ctx.prompt)} token` });
    }
  }
  if (session && n(session.total_tokens) > 0) items.push({ k: 'all', t: `本会话 ${fmtTokens(n(session.total_tokens))}` });
  if (turn && n(turn.total_tokens) > 0) items.push({ k: 'turn', t: `本轮 ${fmtTokens(n(turn.total_tokens))}` });
  const elapsed = liveTurn
    ? (liveState.turnStartedAt ? Date.now() - liveState.turnStartedAt : null)
    : (Number.isFinite(meta.durationMs) ? meta.durationMs : null);
  if (Number.isFinite(elapsed) && elapsed >= 0) items.push({ k: 'time', t: `耗时 ${fmtDuration(elapsed)}` });
  const firstToken = liveTurn ? liveState.firstTokenMs : (Number.isFinite(meta.firstTokenMs) ? meta.firstTokenMs : liveState.firstTokenMs);
  if (Number.isFinite(firstToken)) items.push({ k: 'ttft', t: `首字 ${firstToken < 1000 ? `${Math.round(firstToken)}ms` : `${(firstToken / 1000).toFixed(1)}s`}` });
  const toolSteps = liveTurn ? liveState.toolCalls : (Number.isFinite(meta.toolCalls) ? meta.toolCalls : null);
  if (Number.isFinite(toolSteps) && toolSteps > 0) items.push({ k: 'tool', t: `工具 ${toolSteps} 步` });
  const cost = costBreakdown(turn, meta);
  if (cost.known) items.push({ k: 'cost', t: `费用 ≈ ${cost.total.toFixed(4)}（本地估算）` });
  return { items, turn, session, meta, liveTurn };
}

function usageDetailGroups(running) {
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const data = usageSummaryData(running);
  const { turn, session, meta, liveTurn } = data;
  const groups = [];

  const turnRows = [];
  if (turn && n(turn.total_tokens) > 0) {
    turnRows.push(['输入 Token', fmtTokens(n(turn.prompt_tokens))]);
    turnRows.push(['输出 Token', fmtTokens(n(turn.completion_tokens))]);
    turnRows.push(['总 Token', fmtTokens(n(turn.total_tokens))]);
    if (usageFieldKnown(turn, 'cached')) {
      const rate = n(turn.prompt_tokens) > 0 ? `${((n(turn.cached_tokens) / n(turn.prompt_tokens)) * 100).toFixed(1)}%` : '未知';
      turnRows.push(['缓存 Token', `${fmtTokens(n(turn.cached_tokens))}（命中率 ${rate}）`]);
    }
    if (usageFieldKnown(turn, 'reasoning')) turnRows.push(['推理 Token', fmtTokens(n(turn.reasoning_tokens))]);
    turnRows.push(['模型', `${meta.model ?? member?.model?.model ?? '未知'}${meta.provider || member?.model?.provider ? `（${meta.provider ?? member?.model?.provider}）` : ''}`]);
  } else {
    turnRows.push(['状态', '本轮暂无用量读数']);
  }
  groups.push({ id: 'turn', title: '本轮用量', rows: turnRows });

  const sessionRows = [];
  if (session && n(session.total_tokens) > 0) {
    sessionRows.push(['累计输入', fmtTokens(n(session.prompt_tokens))]);
    sessionRows.push(['累计输出', fmtTokens(n(session.completion_tokens))]);
    sessionRows.push(['累计总 Token', fmtTokens(n(session.total_tokens))]);
    if (usageFieldKnown(session, 'cached')) sessionRows.push(['累计缓存', fmtTokens(n(session.cached_tokens))]);
    if (usageFieldKnown(session, 'reasoning')) sessionRows.push(['累计推理', fmtTokens(n(session.reasoning_tokens))]);
  } else {
    sessionRows.push(['状态', '本会话还没有用量读数']);
  }
  groups.push({ id: 'session', title: '会话累计', rows: sessionRows });

  const ctxRows = [];
  const ctx = contextInfo(liveState.usage, liveState.usageContextWindow ?? meta.contextWindow);
  if (ctx) {
    ctxRows.push(['当前请求上下文', `${fmtTokens(ctx.prompt)} token（来源：本轮模型 usage）`]);
    ctxRows.push(['模型窗口', ctx.window ? fmtTokens(ctx.window) : '未知（未配置模型窗口）']);
    ctxRows.push(['占用率', ctx.pct !== null ? `${ctx.pct}%` : '未知']);
  } else {
    ctxRows.push(['当前请求上下文', '未知（还没有本轮 usage 读数）']);
  }
  const budget = meta.context?.budget;
  if (budget?.sections) {
    const s = budget.sections;
    ctxRows.push(['本轮输入估算（本地）', `System ${fmtTokens(s.system?.tokens)} · 历史 ${fmtTokens(s.history?.tokens)} · 输入 ${fmtTokens(s.input?.tokens)} · 工具 ${fmtTokens(s.tools?.tokens)} · 附件 ${fmtTokens(s.attachments?.tokens)} · 输出预留 ${fmtTokens(s.outputReserve?.tokens)}`]);
  }
  const context = liveState.context;
  const comp = context?.lastCompaction ?? liveState.compaction ?? null;
  if (comp) {
    const saved = comp.savedTokens ?? Math.max(0, n(comp.tokensBefore) - n(comp.tokensAfter));
    ctxRows.push(['最近压缩', `${fmtTokens(n(comp.tokensBefore))} → ${fmtTokens(n(comp.tokensAfter))}（节省 ${fmtTokens(saved)}，本地估算）`]);
    if (comp.at) ctxRows.push(['最近压缩时间', fmtTime(comp.at)]);
  } else {
    ctxRows.push(['最近压缩', '还没有压缩记录']);
  }
  if (context) {
    ctxRows.push(['活动上下文版本', `v${context.activeVersion ?? 0}（折叠块 ${context.foldedBlockCount ?? 0}，受保护 ${context.protectedCount ?? 0}）`]);
  }
  groups.push({ id: 'context', title: '上下文与压缩', rows: ctxRows });

  const perfRows = [];
  const elapsed = liveTurn
    ? (liveState.turnStartedAt ? Date.now() - liveState.turnStartedAt : null)
    : (Number.isFinite(meta.durationMs) ? meta.durationMs : null);
  if (Number.isFinite(elapsed) && elapsed >= 0) perfRows.push(['本轮耗时', fmtDuration(elapsed)]);
  const ft = liveTurn ? liveState.firstTokenMs : (Number.isFinite(meta.firstTokenMs) ? meta.firstTokenMs : liveState.firstTokenMs);
  if (Number.isFinite(ft)) perfRows.push(['首 Token 时间', ft < 1000 ? `${Math.round(ft)}ms` : `${(ft / 1000).toFixed(1)}s`]);
  const steps = liveTurn ? liveState.step : meta.step;
  if (Number.isFinite(steps) && steps > 0) perfRows.push(['模型请求步数', `${steps} 步`]);
  const tools = liveTurn ? liveState.toolCalls : meta.toolCalls;
  if (Number.isFinite(tools) && tools >= 0) perfRows.push(['工具调用步数', `${tools} 步${liveState.toolFailures ? `（失败 ${liveState.toolFailures}）` : ''}`]);
  if (!perfRows.length) perfRows.push(['状态', '还没有性能读数']);
  groups.push({ id: 'perf', title: '响应性能', rows: perfRows });

  const costRows = [];
  const cost = costBreakdown(turn, meta);
  if (cost.known) {
    costRows.push(['输入成本', `≈ ${cost.inputCost.toFixed(4)}`]);
    costRows.push(['输出成本', `≈ ${cost.outputCost.toFixed(4)}`]);
    if (cost.cacheConfigured) costRows.push(['缓存输入成本', `≈ ${(cost.cacheCost ?? 0).toFixed(4)}`]);
    else if (n(turn?.cached_tokens) > 0) costRows.push(['缓存输入成本', '未配置缓存单价（未计入）']);
    costRows.push(['本轮费用估算', `≈ ${cost.total.toFixed(4)}${cost.partial ? '（缓存部分未计入）' : ''}（按配置单价本地估算，不是账单）`]);
    const sessionCost = costBreakdown(session, meta);
    if (sessionCost.known) costRows.push(['会话累计费用估算', `≈ ${sessionCost.total.toFixed(4)}（本地估算）`]);
  } else {
    costRows.push(['费用', cost.reason === 'no-pricing' ? '未知（未配置模型价格）' : '暂无用量，无法估算']);
  }
  groups.push({ id: 'cost', title: '费用', rows: costRows });
  return groups;
}

function paintUsage() {
  const node = $('cusage');
  if (!node) return;
  const running = liveState.phase === 'run';
  const data = usageSummaryData(running);
  const hasAny = Boolean((data.session && Number(data.session.total_tokens) > 0) || (data.turn && Number(data.turn.total_tokens) > 0));
  const signature = JSON.stringify({
    running, open: usageOpen,
    items: data.items, conn: liveState.conn,
    detail: usageDetailGroups(running), ctxVersion: liveState.context?.activeVersion ?? null,
  });
  if (signature === usageSignature && node.firstChild) return;
  usageSignature = signature;
  const hadFocus = document.activeElement?.classList?.contains('cusage-toggle');
  // #cusage 在 #scroll 的吸底输入卡里：清空重建会改内容高度，浏览器可能把 scrollTop 夹小（看起来跳了一下）。
  // 记录重建前的滚动位置，重建完原样写回（同一条同步任务内，不暴露中间帧）。
  const scrollBox = $('scroll');
  const prevScrollTop = scrollBox ? scrollBox.scrollTop : 0;
  node.innerHTML = '';
  node.classList.toggle('on', hasAny);

  // 整条用量信息就是一个按钮：点击/Enter/Space 展开或收起分类详情，不再单独放「详情」文字或按钮。
  const toggle = el('button', 'cusage-toggle cusage-line');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(usageOpen));
  toggle.setAttribute('aria-controls', 'cusageDetail');
  toggle.setAttribute('aria-label', usageOpen ? '收起用量详情' : '展开用量详情');
  toggle.title = usageOpen ? '点击收起用量详情' : '点击展开用量详情';
  const summary = el('span', 'cusage-summary');
  if (data.items.length) {
    for (const part of data.items) summary.append(el('span', `u u-${part.k}${part.cls ?? ''}`, part.t));
  } else {
    summary.append(el('span', 'u u-empty', '还没有用量读数'));
  }
  if (liveState.conn !== 'up') summary.append(el('span', 'u u-conn', '连接断开（自动重连中）'));
  toggle.append(summary);
  toggle.onclick = () => { usageOpen = !usageOpen; usageSignature = ''; paintUsage(); };
  node.append(toggle);

  const detail = el('div', 'cusage-detail');
  detail.id = 'cusageDetail';
  detail.hidden = !usageOpen;
  for (const group of usageDetailGroups(running)) {
    const sec = el('section', 'ud-group');
    sec.append(el('h4', 'ud-title', group.title));
    const dl = el('dl', 'ud-grid');
    for (const [label, value] of group.rows) {
      const cell = el('div', 'ud-item');
      cell.append(el('dt', '', label), el('dd', '', value));
      dl.append(cell);
    }
    sec.append(dl);
    detail.append(sec);
  }
  node.append(detail);
  if (hadFocus) toggle.focus({ preventScroll: true });
  if (scrollBox && scrollBox.scrollTop !== prevScrollTop) scrollBox.scrollTop = prevScrollTop;
  if (usageOpen && !liveState.context && !liveState.contextLoading && Date.now() - (liveState.contextFetchedAt || 0) > 15000) refreshContextState();
}

/* 上下文状态（/context）：详情里的压缩/版本信息与上下文弹窗共用；失败不打扰主流程。 */
async function refreshContextState(force = false) {
  if (!currentSession || liveState.contextLoading) return;
  if (liveState.context && !force) return;
  liveState.contextLoading = true;
  try {
    const data = await api(`/api/members/${member.id}/sessions/${currentSession.id}/context`);
    if (data && !data.error) {
      liveState.context = data;
      usageSignature = '';
      paintUsage();
    }
  } catch { /* 读不到上下文状态就按没有显示 */ }
  finally { liveState.contextLoading = false; liveState.contextFetchedAt = Date.now(); }
}

/* ---------------- 上下文管理弹窗 ---------------- */
let contextModal = null;
let contextModalState = { inspect: null, messages: null, preview: null, source: null, quality: null, busy: false, feedback: '', feedbackBad: false, fromId: '', toId: '' };

function contextReasonText(reason) {
  const map = {
    empty: '会话还是空的',
    too_few_messages: '消息太少（不足 6 条）',
    below_threshold: '还没到自动压缩阈值（可强制压缩）',
    nothing_to_compact: '没有可压缩的较早历史（剩余都受保护或太短）',
    protected_message: '区间包含受保护消息',
    range_overlaps_block: '区间与已有压缩块重叠（先恢复那个块）',
    model_context_too_small: '当前模型窗口太小，不适合压缩',
    session_running: '会话正在运行，等这一轮结束',
    bad_range: '消息区间不合法',
    empty_summary: '摘要模型没有返回内容',
    context_locked: '上下文状态正被另一个进程修改，稍后再试',
  };
  return map[reason] ?? reason ?? '未知原因';
}

function closeContextModal() {
  if (contextModal) { contextModal.remove(); contextModal = null; }
}

function paintContextModal() {
  if (!contextModal) return;
  const box = contextModal.querySelector('.modal-box');
  if (!box) return;
  const stateData = contextModalState;
  const inspect = stateData.inspect;
  const running = Boolean(inspect?.running);
  box.innerHTML = '';
  const head = el('div', 'ctx-modal-head');
  head.append(el('h3', '', '上下文管理'));
  const close = el('button', 'ctx-modal-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', '关闭上下文管理');
  close.onclick = closeContextModal;
  head.append(close);
  box.append(head);

  if (!inspect) {
    box.append(el('div', 'ctx-note', '正在读取上下文状态…'));
    return;
  }

  const summary = el('div', 'ctx-summary');
  const kv = (label, value) => {
    const row = el('div', 'ctx-kv');
    row.append(el('span', 'k', label), el('span', 'v', value));
    return row;
  };
  const est = inspect.occupancy?.estimatedPercent;
  summary.append(
    kv('当前占用（估算）', est === null || est === undefined ? '未知' : `${est}%（本地估算，真实占用看本轮 usage）`),
    kv('模型窗口', inspect.budget?.contextWindow ? `${fmtTokens(inspect.budget.contextWindow)} token` : '未知（模型未声明窗口）'),
    kv('保留的原文', `${inspect.canonical?.messages ?? 0} 条（估算 ${fmtTokens(inspect.canonical?.tokens ?? 0)} token）`),
    kv('活动投影', `${inspect.projected?.messages ?? 0} 条（估算 ${fmtTokens(inspect.projected?.tokens ?? 0)} token）`),
    kv('压缩块', `${inspect.blocks?.length ?? 0} 个（折叠 ${inspect.foldedBlockCount ?? 0}，已恢复 ${inspect.restoredBlockCount ?? 0}）`),
    kv('受保护消息', `${inspect.protectedCount ?? 0} 条`),
    kv('自动压缩', inspect.autoCompact?.enabled ? `开启（阈值 ${fmtTokens(inspect.autoCompact.triggerTokens)} token，到 75% 左右触发）` : '关闭（模型窗口太小）'),
    kv('最近压缩', inspect.lastCompaction ? `${fmtTime(inspect.lastCompaction.at)}，节省 ${fmtTokens(inspect.lastCompaction.savedTokens ?? 0)} token（${inspect.lastCompaction.trigger ?? '自动'}）` : '还没有压缩记录'),
    kv('活动上下文版本', `v${inspect.activeVersion ?? 0}（历史 ${inspect.versions?.length ?? 0} 个版本）`),
  );
  box.append(summary);

  if (running) {
    box.append(el('div', 'ctx-note ctx-warn', '会话正在运行：压缩/恢复会等这一轮结束再做，不会在模型请求进行中改写活动上下文。'));
  }
  if (stateData.feedback) {
    box.append(el('div', `ctx-feedback${stateData.feedbackBad ? ' bad' : ''}`, stateData.feedback));
  }
  box.querySelector('.ctx-feedback')?.setAttribute('aria-live', 'polite');

  const actions = el('div', 'ctx-actions');
  const addBtn = (label, handler, { disabled = false, primary = false, title = '' } = {}) => {
    const btn = el('button', `btn${primary ? ' primary' : ''}`, label);
    btn.type = 'button';
    btn.disabled = disabled || stateData.busy;
    if (title) btn.title = title;
    btn.onclick = handler;
    actions.append(btn);
    return btn;
  };
  addBtn('预览压缩较早历史', () => contextPreview(), { disabled: running, title: '只计算区间与预计节省量，不调模型、不写状态' });
  addBtn('立即压缩较早历史', () => contextRequestCompact(), { disabled: running, primary: true, title: '先出预览，确认后再压缩' });
  addBtn('撤销上一次压缩', () => contextUndo(), { disabled: running || !(inspect.versions ?? []).some((v) => ['compact', 'restore'].includes(v.action)) });
  addBtn('刷新', () => reloadContextInspect());
  box.append(actions);

  if (stateData.preview) {
    const p = stateData.preview;
    const previewBox = el('div', 'ctx-preview');
    previewBox.append(el('div', 'ctx-sub', `压缩预览：${p.range.fromId}–${p.range.toId}（${p.range.messageCount} 条，${p.range.roles?.user ?? 0} 用户 / ${p.range.roles?.assistant ?? 0} 助手 / ${p.range.roles?.tool ?? 0} 工具）`));
    previewBox.append(el('div', 'ctx-note', `预计节省约 ${fmtTokens(p.stats?.estimatedSavedTokens ?? 0)} token（本地估算）；${p.note ?? ''}`));
    if (p.protectedMessages?.length) {
      previewBox.append(el('div', 'ctx-note', `受保护消息（不会被压缩）：${p.protectedMessages.slice(0, 6).map((item) => `${item.id}·${item.label}`).join('、')}${p.protectedMessages.length > 6 ? '…' : ''}`));
    }
    const confirm = el('button', 'btn primary', '确认压缩该区间');
    confirm.type = 'button';
    confirm.disabled = stateData.busy || running;
    confirm.onclick = contextConfirmCompact;
    previewBox.append(confirm);
    box.append(previewBox);
  }

  // 指定区间压缩
  const messages = stateData.messages?.messages ?? [];
  if (messages.length >= 2) {
    const rangeBox = el('div', 'ctx-range');
    rangeBox.append(el('div', 'ctx-sub', '指定消息区间压缩（原文按 m-编号，只在原文与模型请求边界对齐时生效）'));
    const makeSelect = (which) => {
      const select = document.createElement('select');
      select.className = 'ctx-select';
      select.setAttribute('aria-label', which === 'fromId' ? '区间起始消息' : '区间结束消息');
      for (const item of messages) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = `${item.id} · ${item.role}${item.pinned ? ' · 已保护' : ''} · ${String(item.preview ?? '').slice(0, 24)}`;
        if (stateData[which] === item.id) option.selected = true;
        select.append(option);
      }
      select.onchange = () => { contextModalState[which] = select.value; };
      return select;
    };
    const fromSel = makeSelect('fromId');
    const toSel = makeSelect('toId');
    if (!stateData.fromId) contextModalState.fromId = messages[0].id;
    if (!stateData.toId) contextModalState.toId = messages[Math.max(0, messages.length - 2)].id;
    fromSel.value = contextModalState.fromId;
    toSel.value = contextModalState.toId;
    const previewBtn = el('button', 'btn', '预览该区间');
    previewBtn.type = 'button';
    previewBtn.disabled = stateData.busy || running;
    previewBtn.onclick = () => contextPreview({ fromId: contextModalState.fromId, toId: contextModalState.toId });
    const pinBtn = el('button', 'btn', '保护起始消息');
    pinBtn.type = 'button';
    pinBtn.disabled = stateData.busy || running;
    pinBtn.title = '被保护的消息不会进入自动或手动压缩区间';
    pinBtn.onclick = () => contextPin(contextModalState.fromId, false);
    const unpinBtn = el('button', 'btn', '取消保护');
    unpinBtn.type = 'button';
    unpinBtn.disabled = stateData.busy || running;
    unpinBtn.onclick = () => contextPin(contextModalState.fromId, true);
    rangeBox.append(fromSel, toSel, previewBtn, pinBtn, unpinBtn);
    box.append(rangeBox);
  }

  // 压缩块列表
  const blocksBox = el('div', 'ctx-blocks');
  blocksBox.append(el('div', 'ctx-sub', '压缩块（展开查看原文只改显示；恢复到活动上下文才会把原文重新放回后续模型请求）'));
  if (!inspect.blocks?.length) blocksBox.append(el('div', 'ctx-note', '还没有压缩块。'));
  for (const block of inspect.blocks ?? []) {
    const row = el('div', `ctx-block${block.folded ? '' : ' restored'}`);
    const info = el('div', 'ctx-block-info');
    info.append(el('div', 'ctx-block-head', `${block.folded ? '已折叠' : '已恢复'} · ${block.fromId}–${block.toId}（${block.messageCount} 条）· ${fmtTokens(block.tokensBefore)} → ${fmtTokens(block.tokensAfter)} token（估算节省 ${fmtTokens(block.savedTokens ?? 0)}）`));
    info.append(el('div', 'ctx-block-sub', `${block.blockId} · ${block.createdAt ? fmtTime(block.createdAt) : ''} · ${block.model || '未知模型'}${block.tokenSource === 'estimate' ? ' · 本地估算' : ''}`));
    info.append(el('div', 'ctx-block-summary', block.summaryPreview || '（无摘要预览）'));
    const btns = el('div', 'ctx-block-actions');
    const sourceBtn = el('button', 'btn', '展开查看原文');
    sourceBtn.type = 'button';
    sourceBtn.onclick = () => contextLoadSource(block.blockId);
    btns.append(sourceBtn);
    if (block.folded) {
      const restoreBtn = el('button', 'btn', '恢复到活动上下文');
      restoreBtn.type = 'button';
      restoreBtn.disabled = stateData.busy || running;
      restoreBtn.onclick = () => contextRestore(block.blockId);
      btns.append(restoreBtn);
    }
    const qualityBtn = el('button', 'btn', '质量检查');
    qualityBtn.type = 'button';
    qualityBtn.title = '程序化检查：关键路径/ID、约束、工具配对、可恢复引用';
    qualityBtn.onclick = () => contextQuality(block.blockId);
    btns.append(qualityBtn);
    info.append(btns);
    if (stateData.quality?.blockId === block.blockId) {
      const report = stateData.quality.report;
      const q = el('div', `ctx-quality${report.ok ? '' : ' bad'}`);
      q.append(el('div', 'ctx-sub', `质量检查：${report.ok ? '通过' : '有错误'}（失败 ${report.failed ?? 0}，警告 ${report.warnings ?? 0}）`));
      for (const check of report.checks ?? []) {
        if (check.ok) continue;
        q.append(el('div', 'ctx-note ctx-warn', `${check.severity === 'error' ? '错误' : '警告'} · ${check.code}：${check.message}`));
      }
      if ((report.checks ?? []).every((check) => check.ok)) q.append(el('div', 'ctx-note', '全部程序化断言通过。'));
      info.append(q);
    }
    row.append(info);
    blocksBox.append(row);
  }
  box.append(blocksBox);

  // 上下文时间线：为什么压缩、前后规模、节省多少、摘要保留了什么、原文来源、能否撤销
  if (inspect.timeline?.length) {
    const timeline = el('details', 'ctx-timeline');
    timeline.open = true;
    timeline.append(el('summary', '', `上下文时间线（${inspect.timeline.length} 条，最近在前）`));
    const list = el('div', 'ctx-timeline-list');
    for (const item of [...inspect.timeline].reverse().slice(0, 20)) {
      const row = el('div', 'ctx-timeline-row');
      const saved = Number.isFinite(item.savedTokens) ? `，节省约 ${fmtTokens(item.savedTokens)} token（估算）` : '';
      const range = item.fromId && item.toId ? ` · ${item.fromId}–${item.toId}（${item.messageCount ?? '?'} 条）` : '';
      row.append(el('div', 'ctx-timeline-head', `v${item.version} · ${item.kind}${item.branchId && item.branchId !== 'main' ? ` · 分支 ${item.branchId}` : ''}${range} · ${item.at ? fmtTime(item.at) : ''}${saved}`));
      if (item.reason) row.append(el('div', 'ctx-note', `原因：${item.reason}${item.canUndo ? ' · 可撤销' : ''}`));
      if (item.summaryPreview) row.append(el('div', 'ctx-block-summary', `摘要：${item.summaryPreview}`));
      if (item.sourceRef?.file) row.append(el('div', 'ctx-block-sub', `原文：${item.sourceRef.file} [${item.sourceRef.fromIndex}–${item.sourceRef.toIndex}]${item.folded === false ? ' · 已恢复' : ''}`));
      list.append(row);
    }
    timeline.append(list);
    box.append(timeline);
  }

  // 工具输出治理总览（分类与保留策略；不改历史）。没有工具结果也显示一行，说明「暂无工具输出」。
  if (Array.isArray(inspect.toolOutputs)) {
    const tools = el('details', 'ctx-tools');
    tools.append(el('summary', '', `工具输出治理（${inspect.toolOutputs.length} 条）`));
    const list = el('div', 'ctx-tool-list');
    if (inspect.toolOutputs.length === 0) list.append(el('div', 'ctx-tool-row', '暂无工具输出（活动上下文里没有工具结果）'));
    for (const item of inspect.toolOutputs.slice(-10).reverse()) {
      list.append(el('div', 'ctx-tool-row', `${item.id} · ${item.category} · ${item.strategy} · ${fmtBytes(item.bytes)} · ${item.recoverable ? '可恢复原文' : '仅摘要'}`));
    }
    tools.append(list);
    box.append(tools);
  }

  if (stateData.source) {
    const src = el('details', 'ctx-source');
    src.open = true;
    src.append(el('summary', '', `原文：${stateData.source.block.blockId}（${stateData.source.messages.length} 条，只读）`));
    const pre = el('pre', 'ctx-source-pre');
    pre.textContent = stateData.source.messages.map((item) => {
      const body = typeof item.content === 'string' ? item.content : JSON.stringify(item.content ?? item.toolCalls ?? '');
      return `[${item.id}] ${item.role}${item.toolCallId ? ` (${item.toolCallId})` : ''}\n${String(body ?? '').slice(0, 2000)}`;
    }).join('\n\n');
    src.append(pre);
    box.append(src);
  }

  if (inspect.versions?.length) {
    const ver = el('details', 'ctx-versions');
    ver.append(el('summary', '', `版本历史（最近 ${Math.min(8, inspect.versions.length)} 个）`));
    const list = el('div', 'ctx-version-list');
    for (const item of [...inspect.versions].reverse().slice(0, 8)) {
      list.append(el('div', 'ctx-version-row', `v${item.version} · ${item.action}${item.blockId ? ` · ${item.blockId}` : ''} · ${item.at ? fmtTime(item.at) : ''} · ${item.tokensBefore ?? '?'} → ${item.tokensAfter ?? '?'} token（估算）`));
    }
    ver.append(list);
    box.append(ver);
  }
}

async function reloadContextInspect() {
  if (!currentSession) return;
  try {
    const data = await api(`/api/members/${member.id}/sessions/${currentSession.id}/context`);
    contextModalState.inspect = data;
    liveState.context = data;
    usageSignature = '';
    paintUsage();
  } catch (error) {
    contextModalState.feedback = `读取上下文状态失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  paintContextModal();
}

async function reloadContextMessages() {
  if (!currentSession) return;
  try {
    contextModalState.messages = await api(`/api/members/${member.id}/sessions/${currentSession.id}/context/messages?limit=200`);
  } catch { /* 消息列表读不到不影响其他操作 */ }
  paintContextModal();
}

function sessionHasContent(session = currentSession) {
  if (!session) return false;
  return (session.messageCount ?? session.transcript?.length ?? 0) > 0;
}

async function openContextModal() {
  if (!currentSession) { toast('先建一个会话'); return; }
  if (!sessionHasContent(currentSession)) {
    toast('这个会话还没有内容：先发一条消息，再来管理上下文');
    return;
  }
  closeContextModal();
  const mask = el('div', 'modal');
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', '上下文管理');
  const box = el('div', 'modal-box ctx-modal');
  mask.append(box);
  mask.addEventListener('click', (event) => { if (event.target === mask) closeContextModal(); });
  document.body.append(mask);
  contextModal = mask;
  contextModalState = { inspect: null, messages: null, preview: null, source: null, quality: null, busy: false, feedback: '', feedbackBad: false, fromId: '', toId: '' };
  paintContextModal();
  // 键盘用户打开弹窗后焦点进入弹窗（Esc 可关闭）。
  mask.querySelector('.ctx-modal-close')?.focus();
  await Promise.all([reloadContextInspect(), reloadContextMessages()]);
}

async function contextPost(action, body = {}) {
  return api(`/api/members/${member.id}/sessions/${currentSession.id}/context/${action}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

async function contextPreview(range = null) {
  contextModalState.preview = null;
  contextModalState.busy = true;
  contextModalState.feedback = '';
  paintContextModal();
  try {
    const payload = range ? { fromId: range.fromId, toId: range.toId } : { force: true };
    const data = await contextPost('preview', payload);
    if (data.ok === false) {
      contextModalState.feedback = `无法压缩：${contextReasonText(data.reason)}${data.message ? `（${data.message}）` : ''}`;
      contextModalState.feedbackBad = true;
    } else {
      contextModalState.preview = data;
      contextModalState.feedback = `已生成预览：${data.range.fromId}–${data.range.toId}（${data.range.messageCount} 条），预计节省约 ${fmtTokens(data.stats?.estimatedSavedTokens ?? 0)} token（本地估算）。确认后才会真正压缩。`;
      contextModalState.feedbackBad = false;
    }
  } catch (error) {
    contextModalState.feedback = `预览失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  contextModalState.busy = false;
  paintContextModal();
}

async function contextRequestCompact() {
  if (!contextModalState.preview) {
    await contextPreview();
    return;
  }
  await contextConfirmCompact();
}

async function contextConfirmCompact() {
  const preview = contextModalState.preview;
  if (!preview) return;
  contextModalState.busy = true;
  contextModalState.feedback = '正在压缩（调用摘要模型）…';
  contextModalState.feedbackBad = false;
  paintContextModal();
  try {
    const data = await contextPost('compact', { fromId: preview.range.fromId, toId: preview.range.toId });
    if (data.ok === false) {
      contextModalState.feedback = `压缩未执行：${contextReasonText(data.reason)}${data.message ? `（${data.message}）` : ''}`;
      contextModalState.feedbackBad = true;
    } else {
      const block = data.block;
      contextModalState.preview = null;
      contextModalState.feedback = `已压缩 ${block.messageCount} 条（${block.fromId}–${block.toId}），估算节省 ${fmtTokens(block.savedTokens ?? 0)} token；原文仍完整保留在会话历史。`;
      contextModalState.feedbackBad = false;
    }
  } catch (error) {
    contextModalState.feedback = `压缩失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  contextModalState.busy = false;
  await reloadContextInspect();
  await reloadContextMessages();
}

async function contextRestore(blockId) {
  contextModalState.busy = true;
  contextModalState.feedback = '正在恢复…';
  contextModalState.feedbackBad = false;
  paintContextModal();
  try {
    const data = await contextPost('restore', { blockId });
    contextModalState.feedback = data.restored === false ? '该块已经是恢复状态。' : `已恢复 ${blockId}：原文重新进入后续模型请求的活动上下文。`;
    contextModalState.feedbackBad = false;
  } catch (error) {
    contextModalState.feedback = `恢复失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  contextModalState.busy = false;
  await reloadContextInspect();
}

async function contextUndo() {
  contextModalState.busy = true;
  contextModalState.feedback = '正在撤销上一次压缩/恢复…';
  contextModalState.feedbackBad = false;
  paintContextModal();
  try {
    const data = await contextPost('undo');
    if (data.ok === false) {
      contextModalState.feedback = `没有可撤销的压缩（${contextReasonText(data.reason)}）`;
      contextModalState.feedbackBad = true;
    } else {
      contextModalState.feedback = `已撤销上一次${data.undoneAction === 'restore' ? '恢复' : '压缩'}（${data.undoneBlockId ?? '无块'}）；原文从未丢失。`;
      contextModalState.feedbackBad = false;
    }
  } catch (error) {
    contextModalState.feedback = `撤销失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  contextModalState.busy = false;
  await reloadContextInspect();
  await reloadContextMessages();
}

async function contextPin(messageId, unpin) {
  if (!messageId) return;
  contextModalState.busy = true;
  contextModalState.feedback = unpin ? `正在取消保护 ${messageId}…` : `正在保护 ${messageId}…`;
  contextModalState.feedbackBad = false;
  paintContextModal();
  try {
    const data = await contextPost(unpin ? 'unpin' : 'pin', { messageId });
    contextModalState.feedback = unpin
      ? `已取消保护 ${messageId}。`
      : `已保护 ${messageId}：它不会再进入压缩区间（除非先取消保护）。`;
    contextModalState.feedbackBad = false;
    contextModalState.inspect = data.inspect ?? contextModalState.inspect;
  } catch (error) {
    contextModalState.feedback = `保护操作失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  contextModalState.busy = false;
  await reloadContextInspect();
  await reloadContextMessages();
}

async function contextLoadSource(blockId) {
  try {
    const data = await contextPost('source', { blockId });
    contextModalState.source = data;
    contextModalState.feedback = `已展开 ${blockId} 的原文（只读，不改变活动上下文）。`;
    contextModalState.feedbackBad = false;
  } catch (error) {
    contextModalState.feedback = `读取原文失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  paintContextModal();
}

async function contextQuality(blockId) {
  try {
    const report = await contextPost('quality', { blockId });
    contextModalState.quality = { blockId, report };
    contextModalState.feedback = `质量检查（${blockId}）：${report.ok ? '通过' : `有 ${report.failed ?? 0} 个错误`}，${report.warnings ?? 0} 个警告（程序化断言）。`;
    contextModalState.feedbackBad = !report.ok;
  } catch (error) {
    contextModalState.feedback = `质量检查失败：${error.message}`;
    contextModalState.feedbackBad = true;
  }
  paintContextModal();
}

/* 运行中每秒刷一次：时长要一直走，事件只在换阶段时来。 */

/* 运行中每秒刷一次：时长要一直走，事件只在换阶段时来。 */
function ensureLiveTicker() {
  if (liveState.timer) return;
  liveState.timer = setInterval(() => {
    if (liveState.phase === 'run') paintUsage();
  }, 1000);
}

/* ---------------- 过程条目 ---------------- */

/* my-workshop 回执：不丢进 pre 里让人自己读 JSON，做成一张卡（状态、逐步、用量、产物、验收）。
   数据只来自这一次工具结果，不额外轮询；面板链接由 MY_AGENT_WORKSHOP_URL 配置，没配就不显示。 */
/* 复制到剪贴板：优先 Clipboard API，失败时回退到选区 + execCommand。
   旧实现只有 navigator.clipboard.writeText，失败就一句「复制失败」，用户不知道是
   内容为空、权限被拒还是页面失焦（2026-12-18 面板实测「复制整轮」失败且无原因）。
   现在：空内容直接说「没有可复制的内容」；权限问题回退 execCommand；都失败才报失败原因。 */
function copyText(value, label) {
  const text = String(value ?? '');
  if (text.trim() === '') { toast('没有可复制的内容'); return; }
  const done = () => toast(`${label ?? '已复制'}`);
  const fallback = (reason) => {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      area.style.pointerEvents = 'none';
      document.body.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (ok) { done(); return; }
    } catch { /* 落到下面的失败提示 */ }
    toast(`复制失败：${reason}`);
  };
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done, (error) => {
      const name = String(error?.name ?? '');
      if (name === 'NotAllowedError') fallback('浏览器不允许访问剪贴板，请检查页面是否在前台');
      else fallback(name || String(error?.message ?? '未知错误'));
    });
    return;
  }
  fallback('这个浏览器不支持剪贴板接口');
}

/** 面板链接（纯函数在 workshop-card.js，这里只把当前 state 的配置喂进去）。 */
function workshopRunUrl(runId, programId, workshop) {
  return workshopRunUrlOf(runId, programId, workshop, {
    workshopUrls: state?.workshopUrls ?? null,
    workshopUrl: state?.workshopUrl ?? '',
  });
}

function workshopCard(text) {
  const parsed = workshopReceiptOf(text);
  if (!parsed) return null;
  const { summary, receipt } = parsed;
  const card = el('div', 'wcard');
  const steps = (summary.steps ?? []).map((raw) => summarizeWorkshopStep(raw));
  const totalMs = steps.reduce((sum, step) => sum + (step.durationMs ?? 0), 0);

  /* ---------- 第一层：默认只给「哪条工序、什么状态、多久、验收过没过」 ---------- */
  const head = el('div', 'wcard-head');
  head.append(el('span', 'wcard-tag', 'workshop'));
  head.append(el('span', 'wcard-prog', String(summary.programId)));
  const status = String(summary.status ?? '');
  const statusNode = el('span', `wcard-status ${status}`, statusTextOf(status));
  statusNode.title = workshopStatusTextOf(status);
  head.append(statusNode);
  if (totalMs > 0) head.append(el('span', 'wcard-run', `${(totalMs / 1000).toFixed(1)}s`));
  // 多工作区时必须能一眼分清：只用路径末段，完整路径放在详细信息里
  if (typeof summary.workshop === 'string' && summary.workshop !== '') {
    const short = summary.workshop.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || summary.workshop;
    const tag = el('span', 'wcard-workshop', short);
    tag.title = `工作区：${summary.workshop}`;
    head.append(tag);
  }
  const taskKey = workshopTaskKey(summary);
  card.dataset.taskKey = taskKey;
  const copyButton = el('button', 'wcard-copy', taskKey.includes('::') ? '复制身份' : '复制 runId');
  copyButton.type = 'button';
  copyButton.title = taskKey.includes('::') ? `复制「工作区 + runId」：${taskKey}` : `复制 runId：${taskKey}`;
  copyButton.onclick = () => copyText(taskKey, taskKey.includes('::') ? '工作区 + runId 已复制' : 'runId 已复制');
  head.append(copyButton);
  if (receipt.timedOut === true) head.append(el('span', 'wcard-wait', '还在跑，已经先回来了'));
  card.append(head);

  // 失败原因直接可见：不用展开就知道哪一步错了
  const failedStep = steps.find((step) => step.status === 'failed' || step.status === 'abandoned');
  if (failedStep) {
    const line = el('div', 'wcard-error');
    line.textContent = `${failedStep.id}${failedStep.capability ? `（${failedStep.capability}）` : ''}：${failedStep.error || '这一步失败了（展开详细信息看完整输出）'}`;
    card.append(line);
  }

  const progress = workshopProgress(summary);
  if (progress) {
    card.append(el('div', 'wcard-line', `批量进度：已完成 ${progress.done}/${progress.total}（成功 ${progress.succeeded}，失败 ${progress.failed}${progress.running ? `，正在跑 ${progress.running}` : ''}）`));
  }

  const acceptance = workshopAcceptance(summary);
  if (acceptance) {
    card.append(el('div', `wcard-line ${acceptance.passed ? 'ok' : 'bad'}`, acceptance.passed
      ? `验收通过（${acceptance.total} 项）`
      : `验收未过：${acceptance.failed.map((item) => `${item.step} ${item.error}`.trim()).join('；')}`));
  }

  /* ---------- 主要交付文件：默认就要能看到、能预览 ---------- */
  const artifacts = workshopArtifacts(summary);
  const panelUrl = workshopRunUrl(summary.runId, summary.programId, summary.workshop);
  if (artifacts.length > 0) {
    const box = el('div', 'wcard-files');
    for (const item of artifacts.slice(0, 4)) {
      const row = el('div', 'wcard-file');
      row.append(el('span', `wcard-kind ${item.kind}`, item.kind === 'delivered' ? '交付' : '暂存'));
      const name = String(item.path).split(/[\\/]/).pop() || item.path;
      const nameNode = el('code', 'wcard-path', name);
      nameNode.title = item.path;
      row.append(nameNode);
      if (item.bytes !== null) row.append(el('span', 'wcard-tag', item.bytes < 1024 ? `${item.bytes}B` : `${(item.bytes / 1024).toFixed(1)}KB`));
      const copy = el('button', 'wcard-copy', '复制路径');
      copy.type = 'button';
      copy.onclick = () => copyText(item.path, '路径已复制');
      row.append(copy);
      const ext = String(item.path).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
      if (panelUrl && ['svg', 'json', 'md', 'txt', 'csv', 'html', 'js', 'mjs', 'py'].includes(ext)) {
        const preview = el('a', 'wcard-copy', '预览');
        preview.href = panelUrl;
        preview.target = '_blank';
        preview.rel = 'noreferrer';
        row.append(preview);
      }
      box.append(row);
    }
    if (artifacts.length > 4) box.append(el('div', 'wcard-line', `还有 ${artifacts.length - 4} 个产物，展开详细信息查看`));
    card.append(box);
  }

  if (panelUrl !== '') {
    const link = el('a', 'wcard-link', '在 my-workshop 面板里打开');
    link.href = panelUrl;
    link.target = '_blank';
    link.rel = 'noreferrer';
    card.append(link);
  }

  /* ---------- 第二层：审计细节，默认收起 ---------- */
  const models = Array.isArray(summary.models) ? summary.models.filter((item) => typeof item === 'string' && item !== '') : [];
  const usage = workshopUsage(summary);
  const more = el('details', 'wcard-more');
  const moreSummary = el('summary');
  moreSummary.append(el('span', 'caret', '▶'), el('span', '', '详细信息'));
  moreSummary.append(el('span', 'wcard-more-hint', [
    `${steps.length} 步`,
    models.length ? `模型 ${models.join('、')}` : '',
    usage ? `${usage.total} token` : '',
    summary.runId ? 'runId' : '',
  ].filter(Boolean).join(' · ')));
  more.append(moreSummary);

  const detail = el('div', 'wcard-detail');
  // 身份：runId 与工作区都要留着（多工作区同号时靠这两行区分）
  const idLine = el('div', 'wcard-line');
  idLine.append(el('span', 'wcard-label', 'runId'), el('code', 'wcard-path', String(summary.runId)));
  if (typeof summary.workshop === 'string' && summary.workshop !== '') {
    idLine.append(el('span', 'wcard-label', '工作区'), el('code', 'wcard-path', summary.workshop));
  }
  detail.append(idLine);
  if (models.length) {
    detail.append(el('div', 'wcard-line', `模型：${models.join('、')}${summary.modelIsDefaultOnly === true ? `（默认 ${String(summary.model ?? '')} 没用上）` : ''}`));
  }
  if (usage) detail.append(el('div', 'wcard-line', `模型用量：输入 ${usage.prompt} · 输出 ${usage.completion} · 合计 ${usage.total} token`));

  const stepList = el('div', 'wcard-steps');
  for (const [index, step] of steps.entries()) {
    const row = el('div', `wcard-step ${step.status}`);
    row.append(el('span', 'wcard-idx', String(index + 1).padStart(2, '0')));
    row.append(el('span', 'wcard-name', step.id));
    if (step.capability && step.capability !== step.id) row.append(el('span', 'wcard-cap', step.capability));
    if (step.mapped && step.count !== null) row.append(el('span', 'wcard-arg', `×${step.count}`));
    if (step.attempts > 1) row.append(el('span', 'wcard-arg', `试了 ${step.attempts} 次`));
    if (step.progress) row.append(el('span', 'wcard-arg', `${step.progress.done}/${step.progress.total}`));
    row.append(el('span', 'grow'));
    if (step.durationMs !== null) row.append(el('span', 'wcard-tag', `${(step.durationMs / 1000).toFixed(1)}s`));
    row.append(el('span', `wcard-tag ${step.status}`, statusTextOf(step.status)));
    if (step.error) row.title = step.error;
    stepList.append(row);
    if (step.error) stepList.append(el('div', 'wcard-error', step.error));
  }
  detail.append(stepList);

  // 哈希与备份：审计要用，但不必占用默认视图
  for (const item of artifacts) {
    if (!item.sha256 && !item.backup) continue;
    const bits = [`${String(item.path).split(/[\\/]/).pop() || item.path}`];
    if (item.renamed) bits.push('重名，已改名');
    if (item.sha256) bits.push(`sha256 ${item.sha256.slice(0, 12)}…`);
    detail.append(el('div', 'wcard-line', bits.join(' · ')));
    if (item.backup) detail.append(el('div', 'wcard-line', `旧文件已备份：${item.backup}`));
  }
  more.append(detail);
  card.append(more);

  return card;
}

function runCard(text) {
  let data = null;
  try { data = JSON.parse(String(text ?? '')); } catch { return null; }
  if (!data || typeof data.runId !== 'string') return null;
  const card = el('div', 'run-card');
  const head = el('div', 'run-head');
  head.append(el('span', 'run-id', `工序 ${data.runId}`));
  const status = String(data.status ?? '');
  head.append(el('span', `run-status ${status}`, status || '—'));
  card.append(head);
  if (Array.isArray(data.steps)) {
    const list = el('div', 'run-steps');
    for (const step of data.steps.slice(0, 16)) {
      const bits = [`${step.id ?? '?'}`, step.status ?? ''];
      if (Number.isFinite(step.durationMs)) bits.push(`${(step.durationMs / 1000).toFixed(1)}s`);
      list.append(el('span', `run-step ${step.status ?? ''}`, bits.join(' · ')));
    }
    card.append(list);
  }
  return card;
}

function diffPre(text) {
  const pre = el('pre', 'diff');
  for (const line of String(text ?? '').split(NL)) {
    let cls = '';
    if (line.startsWith('+ ')) cls = 'diff-add';
    else if (line.startsWith('- ')) cls = 'diff-del';
    else if (line.startsWith('@@')) cls = 'diff-hunk';
    pre.append(el('div', cls, line === '' ? ' ' : line));
  }
  return pre;
}

function stepRow(step, result) {
  const wrap = el('details', 'step');
  const summary = el('summary');
  summary.append(el('span', 'caret', '▶'), el('span', 'dot'), el('span', 'name', step.tool));
  summary.append(el('span', 'arg', briefArgs(step.input)));
  if (result) {
    const st = result.status || 'error';
    const bad = st === 'error' || st === 'timeout';
    const tag = el('span', `tag${bad ? ' bad' : ''}`, toolStatusText(st));
    summary.append(tag);
  }
  wrap.append(summary);

  const argText = JSON.stringify(step.input ?? {}, null, 2);
  const args = el('pre', '', argText);
  wrap.append(args);
  if (result) {
    const card = workshopCard(result.result) ?? runCard(result.result);
    if (card) {
      // 已经画成卡片就别再贴一遍原始 JSON
      wrap.append(card);
    } else {
      const text = result.result || '（空）';
      wrap.append(step.tool === 'edit' && /@@|^[-+] /m.test(text) ? diffPre(text) : el('pre', '', text));
    }
  }
  return wrap;
}

/** 流式工具行：从「准备参数」到「执行中」再到结果，同一行原地更新。
 *  摘要只放安全定位信息（文件名/名称）；完整参数点开才看，不默认展示 URL/查询词/命令/Token。 */
function toolRowLive({ tool, input = null, status = 'preparing', resultText = null, ms = null, bytes = null }) {
  const wrap = el('details', 'step');
  const summary = el('summary');
  summary.append(el('span', 'caret', '▶'), el('span', 'dot'), el('span', 'name', toolLabel(tool ?? '工具')));
  if (input && typeof input === 'object') summary.append(el('span', 'arg', briefArgs(input)));
  const bad = status === 'error' || status === 'timeout' || status === 'cancelled';
  summary.append(el('span', `tag${bad ? ' bad' : ''}${status === 'preparing' || status === 'running' ? ' live' : ''}`, toolStatusText(status)));
  if (Number.isFinite(ms)) summary.append(el('span', 'arg', fmtSecs(ms)));
  if (Number.isFinite(bytes) && bytes > 0) summary.append(el('span', 'arg', fmtBytes(bytes)));
  wrap.append(summary);
  if (input && typeof input === 'object') wrap.append(el('pre', '', JSON.stringify(input, null, 2)));
  if (resultText !== null) {
    const card = workshopCard(resultText) ?? runCard(resultText);
    if (card) wrap.append(card);
    else wrap.append(el('pre', '', resultText || '（空）'));
  }
  // 失败自动展开；正常结果默认折叠。
  if (bad || (resultText !== null && resultHasFailure(resultText))) wrap.open = true;
  return wrap;
}

function thinkRow(text, { open = false, summary = '' } = {}) {
  const wrap = el('details', 'step think');
  // 默认收起：普通阅读先看结论。折叠时只露三行预览（见 .think-preview），点开看全文。
  wrap.open = open;
  const summaryEl = el('summary');
  const head = el('div', 'think-head');
  const body = String(text ?? '');
  const summaryText = String(summary ?? '');
  const displayBody = body || summaryText;
  const isSummaryOnly = summaryText !== '' && (body === '' || body === summaryText);
  head.append(el('span', 'caret', '▶'), el('span', 'name', isSummaryOnly ? '思考摘要' : '思考'));
  if (displayBody.trim()) head.append(el('span', 'arg', `${displayBody.trim().length} 字`));
  // 预览优先用模型明确给出的用户可读 reasoning_summary；没有才退回已有文本（CSS 限制三行）。
  const previewText = summaryText || displayBody;
  summaryEl.append(head, el('div', 'think-preview', previewText));
  wrap.append(summaryEl, el('div', 'think-body', displayBody));
  return wrap;
}

function updateThinkRow(node, text, summary = '') {
  if (!node) return;
  const body = String(text ?? '');
  const summaryText = String(summary ?? '');
  const displayBody = body || summaryText;
  // 标题与 thinkRow 同口径：有原文就叫「思考」，只有可读摘要才叫「思考摘要」。
  const isSummaryOnly = summaryText !== '' && (body === '' || body === summaryText);
  const nameNode = node.querySelector('.think-head .name');
  if (nameNode) {
    const nextName = isSummaryOnly ? '思考摘要' : '思考';
    if (nameNode.textContent !== nextName) nameNode.textContent = nextName;
  }
  const bodyNode = node.querySelector('.think-body');
  if (bodyNode && bodyNode.textContent !== displayBody) {
    bodyNode.textContent = displayBody;
  }
  const previewNode = node.querySelector('.think-preview');
  const previewText = summaryText || displayBody;
  if (previewNode && previewNode.textContent !== previewText) previewNode.textContent = previewText;
  const argNode = node.querySelector('.think-head .arg');
  if (argNode) argNode.textContent = `${displayBody.trim().length} 字`;
}

/** 「执行了 4 个步骤 · 6.2s · 1 步出错」：过程默认折成一行，要点开才看工具细节。 */
/**
 * 工具结果里是不是「嵌套的失败」：workshop 回执里 summary.status = failed，
 * 或其中某一步失败。工具本身调用成功（completed），但任务失败了——这种也要让过程自动展开，
 * 否则失败原因被折叠藏起来，要人自己点开一层层找。
 */
function resultHasFailure(text) {
  if (typeof text !== 'string') return false;
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return false;
  let data = null;
  try { data = JSON.parse(trimmed); } catch { return false; }
  const summary = data?.summary && typeof data.summary === 'object' ? data.summary : data;
  const status = String(summary?.status ?? '');
  if (status === 'failed' || status === 'abandoned') return true;
  const steps = Array.isArray(summary?.steps) ? summary.steps : [];
  return steps.some((step) => step && (step.status === 'failed' || step.status === 'abandoned'));
}

/** 这个工具结果会不会画成一张卡（workshop 回执 / run 回执）：卡是「主要结果」，不能折进过程里。 */
function hasCardResult(result) {
  if (!result || typeof result.result !== 'string') return false;
  if (workshopReceiptOf(result.result)) return true;
  const text = result.result.trim();
  if (!text.startsWith('{')) return false;
  try { return typeof JSON.parse(text)?.runId === 'string'; } catch { return false; }
}

function procSummary(steps) {
  const calls = steps.filter((step) => step.kind === 'call').length;
  const results = steps.filter((step) => step.kind === 'result');
  // 只有 error / timeout 算「出错」；cancelled 是用户取消，不能混进失败数。
  const failed = results.filter((step) => ['error', 'timeout', 'failed'].includes(step.status)).length;
  const cancelled = results.filter((step) => step.status === 'cancelled').length;
  const totalMs = results.reduce((sum, step) => sum + (Number.isFinite(step.durationMs) ? step.durationMs : 0), 0);
  const bits = [`${calls} 个步骤`];
  if (totalMs) bits.push(`${(totalMs / 1000).toFixed(1)}s`);
  if (failed) bits.push(`${failed} 步出错`);
  if (cancelled) bits.push(`${cancelled} 步取消`);
  return bits.join(' · ');
}

/**
 * 一轮里的过程（工具 + 思考）：
 *   工具默认折成一行摘要（失败时自动展开，错在哪一步仍然一眼可见）；
 *   思考单独一行、默认收起。
 * 全部内容都还在（工具名、参数、输出、耗时、错误、完整思考），点开就能看到。
 */
function stepsBlock(steps) {
  const box = el('div', 'steps');
  const pending = new Map();
  const thinking = [];
  const thinkingSummary = [];
  const cards = [];   // 画成卡的结果放到过程外面：那是这次的主要结果，默认就该看见
  let anyFailure = false;
  for (const step of steps) {
    // 思考統一放到最后（2026-12-13 委员长习惯：上面滚工具，下面看思考）。
    // 以前是按到达顺序插：思考往往在工具之前，就把它顶到上面了。
    // 新旧形状都认：旧记录只有 text；新记录 text 是原文、summary 是可读摘要（折叠预览用摘要，展开看原文）。
    if (step.kind === 'thinking') {
      thinking.push(step.text ?? '');
      if (step.summary) thinkingSummary.push(step.summary);
      continue;
    }
    if (step.kind === 'call') {
      pending.set(step.callId, step);
      const placeholder = stepRow(step, null);
      // 记下 callId：结果回来时按它替换占位行。少了这一步，历史记录里每一步会画成两行。
      if (step.callId) placeholder.dataset.call = step.callId;
      box.append(placeholder);
      continue;
    }
    const call = pending.get(step.callId);
    if (call) {
      const row = stepRow(call, step);
      row.dataset.call = step.callId;
      if ((step.status && step.status !== 'completed') || resultHasFailure(step.result)) {
        anyFailure = true;
        row.open = true;
      }
      const old = [...box.querySelectorAll('details[data-call]')].find((node) => node.dataset.call === step.callId);
      if (hasCardResult(step)) cards.push(row);
      else if (old) old.replaceWith(row);
      else box.append(row);
    }
  }
  const wrap = el('div', 'proc-wrap');
  const cardCalls = steps.filter((step) => step.kind === 'result' && hasCardResult(step)).length;
  const calls = steps.filter((step) => step.kind === 'call').length - cardCalls;
  if (calls) {
    const proc = el('details', 'proc');
    // 失败时直接展开：错误原因不能被折叠藏起来。
    proc.open = anyFailure;
    const summary = el('summary');
    summary.append(el('span', 'caret', '▶'), el('span', 'name', '执行过程'), el('span', 'arg', procSummary(steps)));
    proc.append(summary, box);
    wrap.append(proc);
  }
  for (const row of cards) wrap.append(row);
  // 没有思考内容的轮次不生成空块；两者都有时只画一个 thinkRow（预览用摘要、展开看原文，不重复堆两份）。
  const thinkBody = thinking.join('');
  const thinkSummary = thinkingSummary.join('');
  if (thinkBody.trim() || thinkSummary.trim()) {
    wrap.append(thinkRow(thinkBody.trim() ? thinkBody : thinkSummary, { summary: thinkSummary }));
  }
  return wrap;
}

/** 一轮里工具产出的文件路径（只认结果里带 path 的 JSON）：给人一个直接可点的入口。 */
function artifactPaths(steps) {
  const out = [];
  for (const step of steps) {
    if (step.kind !== 'result' || typeof step.result !== 'string') continue;
    const text = step.result.trim();
    if (!text.startsWith('{')) continue;
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { continue; }
    const path = parsed?.path ?? parsed?.file ?? parsed?.output?.path;
    if (typeof path === 'string' && path && !out.some((item) => item.path === path)) {
      out.push({ path, step: step.callId });
    }
  }
  return out;
}

function briefArgs(input) {
  if (!input || typeof input !== 'object') return '';
  // 摘要行只放安全定位信息（文件名末段 / 名称字段）；搜索词、URL、命令、正文都点开详情再看。
  const safe = toolArg(input);
  if (safe) return safe;
  const keys = Object.keys(input);
  return keys.length ? `${keys.length} 个参数（点开看）` : '';
}

/* 错误框：只看真正的错，MCP 启动日志折进「完整输出」，不再把一屏 stderr 摊在对话里 */
/** 常见内部错误 → 一句人话 + 去哪儿改。原文仍然保留在「完整输出」里，不吞。 */
function friendlyHint(text) {
  const raw = String(text ?? '');
  if (/ENOENT|no such file/i.test(raw)) return '路径不存在：先确认目录/文件还在，或改委员的工作区设置。';
  if (/MCP_CLOSED|MCP 没起来|mcp.*失败/i.test(raw)) return 'MCP 服务没起来：去委员设置里检查 MCP 条目，或在终端手动跑一次看它为什么退出。';
  if (/UNKNOWN_PROVIDER|provider.*not.*found/i.test(raw)) return '模型提供方没配置：去设置页补一个 provider（baseURL + 模型）。';
  if (/401|403|invalid.*api.*key|api key/i.test(raw)) return '模型接口鉴权失败：检查 API key（设置页里的密钥）。';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|socket hang up/i.test(raw)) return '连不上模型接口：检查 baseURL、网络或代理。';
  if (/WORKSPACE|writeRoot|EACCES|EPERM/i.test(raw)) return '写不进去：检查工作区目录是否存在、有没有写权限。';
  if (/超时|timeout/i.test(raw)) return '这一步超时了：看看是不是网络或模型太慢，必要时调大超时。';
  return '';
}

function errorBox(text, onRetry) {
  const lines = String(text ?? '').split(NL).map((line) => line.trim()).filter(Boolean);
  const box = el('div', 'errbox');
  const real = lines.filter((line) => !line.startsWith('[mcp-server]'));
  const head = real[real.length - 1] ?? lines[lines.length - 1] ?? '这一轮失败了，没有输出';
  box.append(el('div', '', head));
  const hint = friendlyHint(text);
  if (hint) box.append(el('div', 'hint', hint));
  const rest = lines.filter((line) => line !== head);
  if (rest.length) {
    const more = el('details', 'err-more');
    more.append(el('summary', '', `完整输出（${rest.length} 行）`), el('pre', '', rest.join(NL)));
    box.append(more);
  }
  if (onRetry) {
    const again = el('button', 'a-copy', '再发一次');
    again.onclick = () => { again.disabled = true; onRetry(); };
    box.append(again);
  }
  return box;
}

function renderTurn(item, ctx = {}) {
  const wrap = el('div', 'turn');
  if (item.role === 'user') {
    const stack = el('div', 'u-stack');
    if (Array.isArray(item.attachments) && item.attachments.length) {
      const tray = el('div', 'u-att');
      for (const att of item.attachments) tray.append(attachmentChip(att));
      stack.append(tray);
    }
    if ((item.text ?? '') !== '') stack.append(el('div', 'u-bubble', item.text));
    const row = el('div', 'u-row');
    row.append(stack);
    if (ctx.copy || ctx.edit) {
      const actions = el('div', 'u-actions');
      if (ctx.copy) {
        const copy = el('button', 'a-copy', '复制');
        copy.type = 'button';
        copy.onclick = ctx.copy;
        actions.append(copy);
      }
      if (ctx.edit) {
        const edit = el('button', 'a-copy', '编辑重发');
        edit.type = 'button';
        edit.title = '编辑这条消息后重发：之后的对话不再进入活动上下文（原文保留可审计）';
        edit.onclick = ctx.edit;
        actions.append(edit);
      }
      row.append(actions);
    }
    wrap.append(row);
    if (item.at) wrap.append(metaRow(item));
    return wrap;
  }
  // 顺序按发生时间排：工具 → 思考 → 正文（2026-12-13 委员长改定）。
  // 之前是「先回答、后过程」（2026-12-12），读起来是先看结论再回头看过程，
  // 思考夹在正文和元信息之间，两边都不好找；现在过程在上、正文在下，与真实先后一致。
  const hasSteps = Array.isArray(item.steps) && item.steps.length > 0;
  if (hasSteps) wrap.append(stepsBlock(item.steps));
  // 正文为空 / 纯空白不生成 .a-body（以前靠 CSS :empty::after 画装饰省略号，那是无意义的占位）。
  const bodyHtml = renderMarkdown(item.text ?? '');
  if (bodyHtml.trim() !== '') {
    const body = el('div', 'a-body');
    body.innerHTML = bodyHtml;
    wrap.append(body);
  }
  // 主要产物入口：正文下面一行路径（点一下复制），不用先展开工具过程去找
  if (hasSteps) {
    const files = artifactPaths(item.steps).slice(0, 3);
    if (files.length) {
      const row = el('div', 'a-files');
      row.append(el('span', 'k', '产物'));
      for (const file of files) {
        const chip = el('button', 'file-chip', file.path);
        chip.type = 'button';
        chip.title = `${file.path}（点击复制路径）`;
        chip.onclick = () => copyText(file.path, '路径已复制');
        row.append(chip);
      }
      wrap.append(row);
    }
  }
  if (String(item.error ?? '') === '已停止') wrap.append(el('div', 'stopped-note', '已停止'));
  else if (item.error) wrap.append(errorBox(item.error, ctx.retry ?? null));
  // 轮次结束但既没有正文、没有工具过程、也没有错误：给出准确状态说明，不留空白框。
  if (bodyHtml.trim() === '' && !hasSteps && !item.error && String(item.text ?? '').trim() === '') {
    wrap.append(el('div', 'a-note', '这一轮没有正文输出'));
  }
  wrap.append(metaRow(item, ctx));
  return wrap;
}

/* 一条 Assistant 记录是否算「有效回答」：有正文、有工具过程，或明确失败/停止。空壳不算。 */
function assistantHasContent(item) {
  if (!item || item.role !== 'assistant') return false;
  if (String(item.text ?? '').trim() !== '') return true;
  if (Array.isArray(item.steps) && item.steps.length > 0) return true;
  if (String(item.error ?? '').trim() !== '') return true;
  return false;
}

/* 消息底部的小字行：时间 + 用量 + 复制 / 重跑 / 复制路径。 */
function metaRow(item, ctx = {}) {
  const meta = el('div', 'a-meta');
  if (item.at) meta.append(el('span', '', fmtTime(item.at)));
  if (item.role !== 'assistant') return meta;

  const bits = [];
  if (Number.isFinite(item.durationMs)) bits.push(`${(item.durationMs / 1000).toFixed(1)}s`);
  // 本轮总额优先（跨步累加）；老记录只有最后一步的 usage，就退回它。
  const total = item.usageTotal ?? item.usage;
  if (Number.isFinite(total?.total_tokens)) bits.push(`${fmtTokens(total.total_tokens)} token`);
  // 上下文窗口优先用这条记录自己的 contextWindow（模型切换后不引用新模型）
  const ctxInfo = contextInfo(item.usage, item.contextWindow ?? null);
  if (ctxInfo) bits.push(ctxInfo.pct !== null ? `上下文 ${ctxInfo.pct}%` : `上下文 ${fmtTokens(ctxInfo.prompt)} token`);
  if (Number.isFinite(item.firstTokenMs)) bits.push(`首字 ${(item.firstTokenMs / 1000).toFixed(1)}s`);
  if (bits.length) meta.append(el('span', 'a-usage', bits.join(' · ')));
  if (ctx.copy) {
    const copy = el('button', 'a-copy', '复制');
    copy.type = 'button';
    copy.onclick = ctx.copy;
    meta.append(copy);
  }
  if (ctx.copyTurn) {
    const copyTurn = el('button', 'a-copy', '复制整轮');
    copyTurn.type = 'button';
    copyTurn.onclick = ctx.copyTurn;
    meta.append(copyTurn);
  }
  if (ctx.regenerate) {
    const again = el('button', 'a-copy', '重新生成');
    again.type = 'button';
    again.title = '截断这一轮并从这条用户消息重新生成（原文保留可审计）';
    again.onclick = () => { again.disabled = true; ctx.regenerate(); };
    meta.append(again);
  }
  return meta;
}

/* 路径按钮的文字用文件名而不是三个一模一样的「复制路径」：并排放三个同样的字，谁也分不清点哪个。 */
function pathLabel(file) {
  const parts = String(file).split(/[\\/]/).filter(Boolean);
  const name = parts[parts.length - 1] ?? String(file);
  return name.length > 22 ? `${name.slice(0, 22)}…` : name;
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = sameYear ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${date} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/* ---------------- 滚动 ----------------
   自动滚动只发生在三种情况（12-19 委员长要求）：
   1) 新进入一个会话页面（初次打开、侧栏切会话、新建/建好会话）；
   2) 在发送框发送消息；
   3) 点发送框右边、「↓」跳到底部按钮（在框外，与发送键同一水平线）。
   流式输出、思考刷新、工具行、轮次结束、断流重画 transcript 都不自动滚动。 */
function scrollToBottom() {
  const box = $('scroll');
  if (!box) return;
  const jump = () => { box.scrollTop = box.scrollHeight; };
  jump();
  // 内容高度下一帧才落定（折行、输入卡高度）：补一帧，避免滚到底还差一截。
  requestAnimationFrame(jump);
}

let renderSeq = 0;
async function renderTranscript({ toBottom = false } = {}) {
  const mine = ++renderSeq;
  const box = $('transcript');
  // 滚动位置由下面的逻辑管：进入页面时滚到底（toBottom），其余重画只按原比例恢复位置。
  // 而且重建期间不能先清空 #transcript：清空后内容高度塌陷，#scroll 的 scrollTop 会被浏览器夹到 0，
  // 大会话重建要几秒，肉眼就是「滑着滑着跳回顶部」（2026-12-19 用户实测）。
  // 现在先把新内容建在离线片段里，加载完一次性替换，再恢复 scrollTop——中间没有「空内容」帧暴露给用户。
  const scrollBox = $('scroll');
  const prevRatio = scrollBox.scrollHeight > 0 ? scrollBox.scrollTop / scrollBox.scrollHeight : 0;
  // 刷新/断线后由全局 SSE 建起来的被动实时区（live）：重建期间不能丢（工具行、思考块都挂在它下面），
  // 历史重建完把它接回最下面，顺序仍是「历史 → 实时区」。
  // 只保留「属于当前会话」的 live：从正在跑的会话切到另一个会话（或新建会话）时，上一段的
  // 实时区（工具行/思考块）不能挂到新会话下面，也不能让新会话被当成「运行中」。
  // 12-19 实测：刷新后点「＋ 新会话」，空「新会话」页里显示着上一会话的工具行和停止按钮。
  if (live && live.sessionId !== currentSession?.id) live = null;
  const keepLive = live;
  if (!keepLive) {
    live = null;
    // 切会话/重渲染时清掉上一段会话的运行态，避免状态串线（工具数、失败数、当前工具、上下文）。
    liveState.tool = null;
    liveState.toolCalls = 0;
    liveState.toolFailures = 0;
    liveState.toolMs = 0;
    liveState.step = 0;
    liveState.currentTool = '';
    liveState.activity = '';
    liveState.thinking = '';
    liveState.compaction = null;
    liveState.context = null;
    liveState.contextLoading = false;
    liveState.contextFetchedAt = 0;
  }
  if (!currentSession) {
    box.replaceChildren(el('div', 'empty-note', '还没有会话。直接在下面说第一句话，会话会自动建好。'));
    return;
  }
  try {
    const data = await api(`/api/members/${member.id}/sessions/${currentSession.id}`);
    if (mine !== renderSeq) return;
    if (data.session) {
      currentSession = { ...currentSession, ...data.session };
      const index = member.sessions.findIndex((item) => item.id === currentSession.id);
      if (index >= 0) member.sessions[index] = currentSession;
      const row = document.querySelector(`.side-item[data-sid="${currentSession.id}"]`);
      row?.querySelector('.unread-dot')?.remove();
    }
    // 新内容先建在离线片段里（不碰 #transcript 现有高度；全部建完再一次性替换）。
    const out = document.createDocumentFragment();
    if (!data.transcript.length) out.append(el('div', 'empty-note', `和${member.name}的第一轮对话，从下面输入框开始。`));
    let lastUser = null;
    for (const [index, item] of data.transcript.entries()) {
      // 空 Assistant 记录（旧数据/中断留下的空壳）不生成空白气泡；有没有回答由下面的 gap-note 说明。
      if (item.role === 'assistant' && !assistantHasContent(item)) continue;
      if (item.role === 'user') lastUser = item;
      const canRetry = lastUser && (String(lastUser.text ?? '').trim() !== '' || (lastUser.attachments?.length ?? 0) > 0);
      const retry = item.role === 'assistant' && canRetry
        ? () => sendTurn({ text: lastUser.text, attachments: lastUser.attachments, mode: planMode ? 'research_plan' : '', researchStage })
        : null;
      const turnCtx = item.role === 'user'
        ? {
          copy: () => copyText(item.text ?? '', '已复制'),
          edit: () => editUserMessage(item, index),
        }
        : {
          retry,
          copy: () => copyText(item.text ?? '', '已复制回答'),
          copyTurn: lastUser ? () => copyText(`【用户】${String(lastUser.text ?? '')}\n\n【助手】${String(item.text ?? '')}`, '已复制整轮') : null,
          regenerate: canRetry ? () => regenerateTurn(item) : null,
        };
      // 单条渲染失败不能把整段对话吞掉：画一条说明，其余照常显示。
      try {
        out.append(renderTurn(item, turnCtx));
      } catch (error) {
        console.error('这一条渲染失败', error);
        out.append(el('div', 'gap-note', `这一条没能渲染出来（数据可能不完整）：${error?.message ?? error}`));
      }
      // 刷新后如果某条用户消息后面没有有效回答（面板/内核中途重启、轮次被中断），别留一片空白：
      // 不能只看下一条 role 是不是 assistant——空壳 Assistant 不算回答；要有正文、工具过程或明确失败。
      if (item.role === 'user') {
        let answered = false;
        for (let j = index + 1; j < data.transcript.length; j += 1) {
          const candidate = data.transcript[j];
          if (!candidate || candidate.role === 'user') break;
          if (assistantHasContent(candidate)) { answered = true; break; }
        }
        if (!answered) {
          const isLast = index === data.transcript.length - 1;
          if (!(isLast && currentSession?.running)) {
            out.append(el('div', 'gap-note', '这一轮没有留下回答（面板或内核中途重启/中断）'));
          }
        }
      }
    }
    // 一次性替换：历史在前，正在跑的实时区（keepLive 或等待期间新建的 live）接在最后。
    // 替换与 scrollTop 恢复在同一个同步任务里完成，浏览器不会先画出「高度塌陷 → 跳顶」的中间帧。
    const liveTurn = live?.turn ?? null;
    if (liveTurn?.parentNode) liveTurn.remove();
    if (liveTurn) box.replaceChildren(out, liveTurn);
    else box.replaceChildren(out);
    // 只有「新进入会话页面」才滚到底（进入时传 toBottom）；其余重画按原比例恢复位置，不往底部跳。
    if (toBottom) scrollToBottom();
    else scrollBox.scrollTop = prevRatio * scrollBox.scrollHeight;
    // 从 transcript 还原用量（刷新后也认账）：本会话累计 + 最后一轮的最后一步（算上下文）。
    liveState.sessionUsage = data.transcript.reduce((sum, item) => (
      item.role === 'assistant' ? mergeUsage(sum, item.usageTotal ?? item.usage) : sum
    ), newUsage());
    // 最后一轮可能是失败/停止（没有 usage）：上下文读数退回最近一条真的有读数的回复，
    // 否则整行到下一次成功之前都是空的。
    const assistants = data.transcript.filter((item) => item.role === 'assistant');
    const withUsage = [...assistants].reverse().find((item) => item.usage);
    const withTotal = [...assistants].reverse().find((item) => item.usageTotal ?? item.usage);
    const metaCandidate = [...assistants].reverse().find((item) => item.usage || item.usageTotal || Number.isFinite(item.durationMs) || Number.isFinite(item.contextWindow) || item.context);
    // 最近一轮没有用量读数（失败/停止/刚开始跑）时，元信息跟着「真正有读数的上一轮」走：
    // 否则底部只剩「本会话 X 耗时 Y」这种残行（12-19 委员长：残行上一边去，底部一直按完整行显示）。
    const lastMetaItem = withUsage ?? withTotal ?? metaCandidate;
    liveState.usage = withUsage?.usage ?? null;
    liveState.usageTotal = withTotal?.usageTotal ?? withTotal?.usage ?? null;
    liveState.usageContextWindow = Number.isFinite(withUsage?.contextWindow) ? withUsage.contextWindow : null;
    liveState.firstTokenMs = Number.isFinite(lastMetaItem?.firstTokenMs) ? lastMetaItem.firstTokenMs : null;
    liveState.lastMeta = lastMetaItem ? {
      model: lastMetaItem.model ?? null,
      provider: lastMetaItem.provider ?? null,
      contextWindow: Number.isFinite(lastMetaItem.contextWindow) ? lastMetaItem.contextWindow : null,
      context: lastMetaItem.context ?? null,
      durationMs: Number.isFinite(lastMetaItem.durationMs) ? lastMetaItem.durationMs : null,
      firstTokenMs: Number.isFinite(lastMetaItem.firstTokenMs) ? lastMetaItem.firstTokenMs : null,
      toolCalls: Array.isArray(lastMetaItem.steps) ? lastMetaItem.steps.filter((step) => step?.kind === 'call').length : null,
      step: null,
    } : null;
    liveState.context = null;
    liveState.compaction = null;
    liveState.contextLoading = false;
    usageSignature = '';
    paintUsage();
    if (currentSession?.id) refreshContextState();
    // 刷新后接上正在跑的轮次：不等事件，先把实时区建出来（内核可能在等首字，几十秒没事件）。
    if (!streaming && !live && currentSession?.running) ensurePassiveLive();
    // 发停止按钮状态重画：被动 live 建起来之后发送键要显示成「停止」（turnRunning() 看 live）。
    updateBusy();
    // Turn Journal：上一轮被强杀/中断时，在会话末尾给出中断状态与未完成调用提示。
    paintJournal(data.journal);
  } catch (error) {
    box.append(el('div', 'empty-note', `读取会话失败：${error.message}`));
  }
}

/** 中断状态提示：进程被强杀后，下次加载会话能看出来是哪一轮、哪些调用没结果。 */
function paintJournal(journal) {
  if (!journal || journal.status !== 'interrupted') return;
  const box = $('transcript');
  if (!box) return;
  const calls = Array.isArray(journal.interruptedCalls) ? journal.interruptedCalls : [];
  const names = calls.map((item) => item?.tool).filter(Boolean).join('、');
  const note = el('div', 'gap-note journal-interrupted',
    `上一轮被中断（${journal.turnId ?? '未知轮次'}）${names ? `；未完成的工具调用：${names}。结果未知，不要自动重试，先核对结果` : '；没有未完成的工具调用'}`);
  box.append(note);
}

/* ---------------- 输入区 ---------------- */

function composerSignature() {
  const providerEntry = state?.models?.providers?.[member.model.provider];
  const info = providerEntry?.modelInfo?.[member.model.model];
  return JSON.stringify({
    provider: member.model.provider,
    model: member.model.model,
    thinking: member.model.thinkingLevel ?? '',
    thinkingMap: info?.thinkingLevelMap ?? null,
    gatewayProvider: info?.gatewayProvider ?? '',
    gatewayProviders: providerEntry?.gatewayProviders ?? [],
    catalog: Object.entries(state?.models?.providers ?? {})
      .map(([key, item]) => `${key}:${(item.models ?? []).join('|')}`).join(','),
  });
}

function renderComposer() {
  composerKey = composerSignature();
  const left = $('cbarLeft');
  const right = $('cbarRight');
  closeModelMenu();
  left.innerHTML = '';
  right.innerHTML = '';

  // 发送框按钮排布（2026-12-20 委员长令）：
  // 左侧：＋附件，右边依次是原右侧那排按钮（排队、权限、上下文、研究规划）；
  // 右侧：发送键左边依次是思考强度、模型名、提供者。
  const attach = el('button', 'attach', '＋');
  attach.title = '添加文件或图片（也可以直接粘贴）';
  attach.setAttribute('aria-label', '添加文件或图片');
  attach.onclick = () => pickImage();
  left.append(attach);

  // 运行中：发送键仍是停止；另外给两个明确的动作，手机上没有 Alt 键也能用。
  if (turnRunning()) {
    const steer = el('button', 'pill queue-add', '追加指令');
    steer.title = '在当前工具结束后、下一次模型请求前注入';
    steer.onclick = () => queueTurn('steer');
    const followup = el('button', 'pill queue-add', '排到下一轮');
    followup.title = '这一轮结束后自动作为新任务执行';
    followup.onclick = () => queueTurn('followup');
    left.append(steer, followup);
  }
  // 权限切换入口、上下文管理、研究规划：全部放在发送框左侧（加号右边）。
  const permSwitch = renderPermissionSwitch();
  if (permSwitch) left.append(permSwitch);
  const ctxBtn = el('button', 'pill ctx-manage-btn', '上下文');
  ctxBtn.type = 'button';
  const ctxReady = sessionHasContent(currentSession);
  ctxBtn.disabled = !ctxReady;
  ctxBtn.setAttribute('aria-label', ctxReady ? '打开上下文管理' : '空会话没有上下文可管理');
  ctxBtn.title = ctxReady
    ? '查看上下文占用、压缩块、保护与版本（不改写原文）'
    : '空会话还没有上下文可管理；先发一条消息';
  ctxBtn.onclick = () => openContextModal();
  left.append(ctxBtn);
  // 研究规划是会话模式，所有中央委员都能开启。
  const planToggle = renderPlanToggle();
  if (planToggle) left.append(planToggle);

  // 右侧：提供者 → 模型名 → 思考强度 → 发送键。
  const providerPick = renderProviderPick();
  if (providerPick) right.append(providerPick);
  right.append(renderModelPick());
  const thinking = renderThinkingPick();
  if (thinking) right.append(thinking);

  const primary = el('button', 'send');
  primary.id = 'primary';
  primary.onclick = () => { if (turnRunning()) stopTurn(); else sendTurn(); };
  right.append(primary);
  // 重建发送键后要把图标/禁用状态一起同步；只调 syncSendState 会在运行中显示成箭头。
  updateBusy();
}

// 权限切换入口：发送框「上下文」左侧，就地切四档（受限制 / 可执行 / 用户 / 管理员）。
const PERMISSION_OPTIONS = [
  ['restricted', '受限制', '读全盘＋读类 MCP；browser.launch 受控例外（共享 Chrome）；其余工具不能用'],
  ['executable', '可执行', '受限制＋已接 agent-toolkit 且注册工作区时用其全部工具'],
  ['user', '用户', '以当前 Windows 用户身份运行（用户化身）'],
  ['admin', '管理员', '管理员权限提升进程（UAC 确认）'],
];
function renderPermissionSwitch() {
  if (!member) return null;
  const level = member.permissionLevel ?? 'restricted';
  const wrap = el('span', 'perm-controls');
  wrap.style.cssText = 'position:relative;display:inline-block';
  const button = el('button', `pill perm-toggle${level === 'admin' ? ' on' : ''}`, `权限：${PERMISSION_LABELS[level] ?? '受限制'}`);
  button.id = 'permToggle';
  button.type = 'button';
  button.title = '切换该委员的权限档位（受限制 / 可执行 / 用户 / 管理员）；点这里就地切换';
  let menu = null;
  const closeMenu = () => { if (menu) { menu.remove(); menu = null; } };
  button.onclick = () => {
    if (menu) { closeMenu(); return; }
    menu = el('div', 'perm-menu');
    menu.style.cssText = 'position:absolute;bottom:36px;right:0;z-index:30;background:#fff;border:1px solid rgba(0,0,0,0.12);border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,0.12);padding:6px;min-width:250px;display:flex;flex-direction:column;gap:4px;';
    for (const [value, name, desc] of PERMISSION_OPTIONS) {
      const item = el('button', `perm-item${value === level ? ' on' : ''}`);
      item.type = 'button';
      item.style.cssText = `text-align:left;border:0;background:${value === level ? 'rgba(0,0,0,0.05)' : 'transparent'};border-radius:8px;padding:8px 10px;cursor:pointer`;
      const title = el('b', '', name);
      const note = el('span', '', desc);
      note.style.cssText = 'display:block;font-size:11px;color:inherit;opacity:.65;margin-top:2px';
      item.append(title, note);
      item.onclick = async () => {
        closeMenu();
        if (value === level) return toast('权限档位没有变化');
        if (!confirm(`把「${member.name}」的权限档位改为「${name}」？切换会重启它的执行环境；有任务在跑时会拒绝切换。`)) return;
        if (value === 'admin' && !confirm('管理员档位会启动独立的 Windows 提升进程，接下来会弹出 UAC。确认继续？')) return;
        try {
          await api(`/api/members/${member.id}/permissions`, { method: 'POST', body: JSON.stringify({ permissionLevel: value, confirm: true }) });
          toast(`权限档位已切换为 ${name}`);
          await load();
        } catch (error) {
          toast(`切换失败：${error.message}`);
        }
      };
      menu.append(item);
    }
    wrap.append(menu);
  };
  wrap.append(button);
  return wrap;
}

function renderPlanToggle() {
  if (!researchPlanningAllowed()) return null;
  const wrap = el('span', 'plan-controls');
  const button = el('button', `pill plan-toggle${planMode ? ' on' : ''}`, planMode ? '研究规划中' : '研究规划');
  button.id = 'planToggle';
  button.type = 'button';
  button.title = planMode
    ? '研究规划：只研究与规划，不修改项目、不执行命令；点一下退出'
    : '研究规划：先研究再做计划；不会实际修改项目或执行命令';
  button.setAttribute('aria-pressed', String(planMode));
  button.onclick = togglePlanMode;
  wrap.append(button);
  if (planMode) {
    const stage = el('button', `pill plan-stage${researchStage === 'planning' ? ' on' : ''}`, researchStageBusy ? '切换中…' : (researchStage === 'planning' ? '规划阶段' : '研究阶段'));
    stage.id = 'researchStageToggle';
    stage.type = 'button';
    stage.disabled = researchStageBusy;
    stage.title = researchStageBusy
      ? '阶段切换中，等这一下请求回来'
      : (researchStage === 'planning' ? '当前：基于研究结果制定计划；点击切回研究阶段' : '当前：只做信息收集与核实；点击进入规划阶段');
    stage.onclick = toggleResearchStage;
    wrap.append(stage);
  }
  return wrap;
}

function updatePlanButton() {
  const button = $('planToggle');
  if (!button) return;
  button.textContent = planMode ? '研究规划中' : '研究规划';
  button.classList.toggle('on', planMode);
  button.setAttribute('aria-pressed', String(planMode));
  button.title = planMode
    ? '研究规划：只研究与规划，不修改项目、不执行命令；点一下退出'
    : '研究规划：先研究再做计划；不会实际修改项目或执行命令';
  updateBusy();
}

function togglePlanMode() {
  if (!researchPlanningAllowed()) return toast('研究规划不可用');
  planMode = !planMode;
  try { localStorage.setItem(PLAN_KEY, planMode ? '1' : '0'); } catch { /* 隐私模式 */ }
  if (planMode) syncResearchStageFromSession();
  renderComposer();
  toast(planMode ? `研究规划：当前${researchStage === 'planning' ? '规划阶段' : '研究阶段'}（不执行修改）` : '已退出研究规划');
}

async function toggleResearchStage() {
  if (!researchPlanningAllowed()) return;
  if (researchStageBusy) return; // 请求还没回来，快速连点不重复发
  const next = researchStage === 'planning' ? 'research' : 'planning';
  const labelOf = (stage) => (stage === 'planning' ? '规划阶段' : '研究阶段');
  if (!currentSession?.id) {
    // 还没开会话：阶段只存在本地，下一轮带上
    researchStage = next;
    renderComposer();
    toast(`已切到${labelOf(next)}（下一轮起生效）`);
    return;
  }
  researchStageBusy = true;
  renderComposer();
  try {
    await api(`/api/members/${member.id}/sessions/${currentSession.id}/research-plan`, {
      method: 'POST',
      body: JSON.stringify({ action: next === 'planning' ? 'start_planning' : 'start_research' }),
    });
    // 请求成功后才改前端状态；失败时保持原阶段
    researchStage = next;
    toast(streaming
      ? `已切到${labelOf(next)}：正在跑的这一轮不受影响，从下一轮生效`
      : `已切到${labelOf(next)}：${next === 'planning' ? '基于已有研究制定计划' : '继续信息收集与核实'}`);
  } catch (error) {
    toast(`切换阶段失败：${error.message}（仍是${labelOf(researchStage)}）`);
  } finally {
    researchStageBusy = false;
    renderComposer();
  }
}

const THINKING_LABELS = { off: '关', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };

/* 档位来自模型声明：thinkingLevelMap 里值为 null 的档位不提供，缺省表示用上游默认。 */
function thinkingLevelsFor(modelId) {
  const provider = state?.models?.providers?.[member.model.provider];
  const info = provider?.modelInfo?.[modelId];
  if (!info?.reasoning) return [];
  const map = info.thinkingLevelMap ?? {};
  return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    .filter((key) => map[key] !== null && map[key] !== undefined)
    .map((key) => ({ key, label: THINKING_LABELS[key] ?? key }));
}
function thinkingLevels() { return thinkingLevelsFor(member.model.model); }

async function saveThinkingLevel(level) {
  try {
    const body = { provider: member.model.provider, model: member.model.model };
    if (level) body.thinkingLevel = level;
    await api(`/api/members/${member.id}/model`, { method: 'POST', body: JSON.stringify(body) });
    if (level) member.model.thinkingLevel = level;
    else delete member.model.thinkingLevel;
    composerKey = composerSignature();
    toast(level ? (THINKING_LABELS[level] ?? level) : '默认');
  } catch (error) {
    toast(`切换失败：${error.message}`);
    renderComposer();
  }
}

function renderThinkingPick() {
  const levels = thinkingLevels();
  if (levels.length === 0) return null;
  const select = el('select', 'select effort-pill');
  select.title = '思考强度';
  select.setAttribute('aria-label', '思考强度');
  // 模型只有一个档位（如 hy4flash-free 仅 high）时只列该档并直接显示它，不给「默认」。
  if (levels.length > 1) {
    const auto = el('option', '', '默认');
    auto.value = '';
    select.append(auto);
  }
  for (const level of levels) {
    const option = el('option', '', level.label);
    option.value = level.key;
    select.append(option);
  }
  select.value = levels.length === 1 ? levels[0].key : (member.model.thinkingLevel ?? '');
  select.onchange = () => saveThinkingLevel(select.value);
  return select;
}

/* 模型来源：网关配置在时固定走 ai-gateway-hub（上游由它统一管），否则退回委员当前 provider。 */
function modelPickerProvider() {
  const providers = state?.models?.providers ?? {};
  if (providers['ai-gateway-hub']) return 'ai-gateway-hub';
  if (providers[member?.model?.provider]) return member.model.provider;
  return Object.keys(providers)[0] ?? '';
}

function modelButtonText() {
  return member?.model?.model || '选择模型';
}

/* 网关提供者（workbuddy / qoder / trae / codearts）从模型目录的 gatewayProvider 得出。 */
function gatewayProvidersFor(providerName) {
  const entry = state?.models?.providers?.[providerName];
  return Array.isArray(entry?.gatewayProviders) ? entry.gatewayProviders : [];
}

function gatewayProviderOf(modelId, providerName = modelPickerProvider()) {
  const info = state?.models?.providers?.[providerName]?.modelInfo?.[modelId];
  return typeof info?.gatewayProvider === 'string' ? info.gatewayProvider : '';
}

function currentGatewayProvider() {
  return gatewayProviderOf(member?.model?.model) || gatewayProvidersFor(modelPickerProvider())[0] || '';
}

function modelsOfGatewayProvider(providerName, gatewayProvider) {
  const entry = state?.models?.providers?.[providerName];
  const ids = entry?.models ?? [];
  if (!gatewayProvider) return ids;
  return ids.filter((id) => gatewayProviderOf(id, providerName) === gatewayProvider);
}

async function chooseGatewayProvider(nextProvider) {
  const providerName = modelPickerProvider();
  const ids = modelsOfGatewayProvider(providerName, nextProvider);
  if (ids.length === 0) { toast(`提供者 ${nextProvider} 没有可用模型`); renderComposer(); return; }
  const keep = ids.includes(member.model.model);
  const nextModel = keep ? member.model.model : ids[0];
  if (nextModel === member.model.model) { renderComposer(); return; }
  await saveModel(providerName, nextModel);
}

function renderProviderPick() {
  const providerName = modelPickerProvider();
  const list = gatewayProvidersFor(providerName);
  if (list.length === 0) return null;
  const select = el('select', 'select provider-pill');
  select.title = '提供者';
  select.setAttribute('aria-label', '提供者');
  for (const gp of list) {
    const option = el('option', '', gp);
    option.value = gp;
    select.append(option);
  }
  const current = currentGatewayProvider();
  if (current) select.value = current;
  select.onchange = () => {
    chooseGatewayProvider(select.value).catch((error) => { toast(`切换提供者失败：${error.message}`); renderComposer(); });
  };
  return select;
}

function closeModelMenu() {
  if (modelMenuOpen) { modelMenuOpen.remove(); modelMenuOpen = null; }
  modelMenuSeq += 1;
  const button = document.querySelector('#modelPickBtn');
  if (button) button.setAttribute('aria-expanded', 'false');
}

function refreshThinkingControl() {
  if (!member) return;
  const old = document.querySelector('.effort-pill');
  const next = renderThinkingPick();
  if (old && next) old.replaceWith(next);
  else if (old && !next) old.remove();
  else if (!old && next) {
    // 思考强度在右侧模型按钮与发送键之间。
    const anchor = document.querySelector('#cbarRight .model-picker');
    if (anchor) anchor.after(next);
    else document.querySelector('#cbarRight')?.append(next);
  }
}

function refreshProviderControl() {
  if (!member) return;
  const old = document.querySelector('.provider-pill');
  const next = renderProviderPick();
  if (old && next) old.replaceWith(next);
  else if (old && !next) old.remove();
  else if (!old && next) {
    const right = document.querySelector('#cbarRight');
    if (right) right.prepend(next);
  }
}

function renderModelMenu(menu, providerName, { loading = false, error = null, upstreamCount = null } = {}) {
  if (!menu) return;
  const provider = state?.models?.providers?.[providerName];
  const allIds = provider?.models ?? [];
  const gatewayProvider = currentGatewayProvider();
  const filteredIds = gatewayProvider ? allIds.filter((id) => gatewayProviderOf(id, providerName) === gatewayProvider) : allIds;
  const ids = filteredIds.length ? filteredIds : allIds;
  const displayName = provider?.displayName || providerName || '模型上游';
  menu.innerHTML = '';
  const head = el('div', 'model-menu-head');
  const scope = gatewayProvider ? `${gatewayProvider} · ` : '';
  if (loading) {
    head.textContent = `正在从上游获取模型…`;
  } else if (error) {
    head.textContent = `获取失败：${error}（显示本地缓存）`;
    head.classList.add('bad');
  } else if (upstreamCount === 0) {
    head.textContent = `${scope}${displayName} 上游暂无可用模型（显示本地缓存）`;
  } else {
    head.textContent = `${scope}${displayName} · 上游可用 ${upstreamCount ?? allIds.length} 个模型`;
  }
  menu.append(head);
  const list = el('div', 'model-menu-list');
  if (loading) {
    const row = el('div', 'model-menu-empty', '请求中…');
    list.append(row);
  } else if (ids.length === 0) {
    list.append(el('div', 'model-menu-empty', '没有可选模型'));
  } else {
    for (const id of ids) {
      const row = el('button', 'model-menu-item');
      row.type = 'button';
      row.setAttribute('role', 'menuitemradio');
      const selected = member.model.provider === providerName && member.model.model === id;
      row.setAttribute('aria-checked', selected ? 'true' : 'false');
      if (selected) row.classList.add('on');
      row.append(el('span', 'model-menu-id', id));
      if (selected) row.append(el('span', 'model-menu-tag', '当前'));
      row.title = id;
      row.onclick = (event) => {
        event.stopPropagation();
        chooseModel(providerName, id);
      };
      list.append(row);
    }
  }
  menu.append(list);
  if (member.model.provider !== providerName) {
    menu.append(el('div', 'model-menu-foot', `当前使用 ${member.model.provider} / ${member.model.model}，选择上面模型后切换到 ${displayName}`));
  }
}

async function openModelMenu(button) {
  const providerName = modelPickerProvider();
  if (!providerName) return toast('还没有配置模型提供方');
  const wrap = button.closest('.model-picker');
  if (!wrap) return;
  const menu = el('div', 'model-menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', '选择模型');
  wrap.append(menu);
  modelMenuOpen = menu;
  button.setAttribute('aria-expanded', 'true');
  const seq = ++modelMenuSeq;
  renderModelMenu(menu, providerName, { loading: true });
  try {
    const result = await api('/api/models/refresh', { method: 'POST', body: JSON.stringify({ provider: providerName }) });
    if (modelMenuOpen !== menu || seq !== modelMenuSeq) return;
    if (result.models) state.models = result.models;
    refreshProviderControl();
    refreshThinkingControl();
    const status = result.status?.[providerName];
    const upstreamCount = status?.ok ? status.count : null;
    const error = status && !status.ok ? (status.error || '刷新失败') : (result.error || null);
    renderModelMenu(menu, providerName, { upstreamCount, error });
  } catch (error) {
    if (modelMenuOpen !== menu || seq !== modelMenuSeq) return;
    renderModelMenu(menu, providerName, { error: String(error?.message ?? error) });
  }
}

async function chooseModel(providerName, modelId) {
  closeModelMenu();
  if (member.model.provider === providerName && member.model.model === modelId) {
    refreshThinkingControl();
    return;
  }
  await saveModel(providerName, modelId);
}

/* 模型切换：只剩一个模型按钮，不放提供商下拉；每按一次从上游拉当前可用模型与档位。 */
function renderModelPick() {
  const wrap = el('div', 'model-picker');
  const button = el('button', 'pill model-pick-btn');
  button.type = 'button';
  button.id = 'modelPickBtn';
  button.title = '模型（每点一次从上游获取可用模型与思考档位）';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-expanded', 'false');
  const label = el('span', 'model-pick-label', modelButtonText());
  const caret = el('span', 'model-pick-caret', '▾');
  caret.setAttribute('aria-hidden', 'true');
  button.append(label, caret);
  button.onclick = (event) => {
    event.stopPropagation();
    if (modelMenuOpen) { closeModelMenu(); return; }
    openModelMenu(button).catch((error) => toast(`刷新模型失败：${error.message}`));
  };
  wrap.append(button);
  return wrap;
}

async function saveModel(provider, model) {
  try {
    const levels = thinkingLevelsFor(model);
    const prev = member.model.thinkingLevel;
    let nextLevel = '';
    if (levels.length === 1) nextLevel = levels[0].key;
    else if (levels.length > 1) nextLevel = levels.some((item) => item.key === prev) ? prev : '';
    const body = { provider, model };
    if (nextLevel) body.thinkingLevel = nextLevel;
    await api(`/api/members/${member.id}/model`, { method: 'POST', body: JSON.stringify(body) });
    member.model = { provider, model };
    if (nextLevel) member.model.thinkingLevel = nextLevel;
    toast('模型已切换，下一轮生效');
    renderComposer();
  } catch (error) {
    toast(`切换失败：${error.message}`);
    renderComposer();
  }
}

/* 空输入时发送键灰掉：像人一样，没写东西就不给点 */
function syncSendState() {
  const primary = $('primary');
  const input = $('input');
  if (!primary || !input) return;
  if (turnRunning()) { primary.disabled = false; return; }
  primary.disabled = input.value.trim() === '' && pendingAttachments.length === 0;
}

function updateBusy() {
  const primary = $('primary');
  const input = $('input');
  const busy = turnRunning();
  if (primary) {
    primary.innerHTML = '';
    primary.append(busy ? iconStop() : iconArrow());
    primary.title = busy ? '停止' : (COARSE_POINTER ? '发送' : '发送（Enter）');
    primary.setAttribute('aria-label', busy ? '停止' : '发送');
    // 没有会话也能直接发：sendTurn 会先自动建会话
    primary.disabled = busy ? false : (($('input')?.value.trim() ?? '') === '' && pendingAttachments.length === 0);
    primary.classList.toggle('busy', busy);
  }
  if (input) {
    // 运行中不再锁输入框：人可以先把下一句打好，等这一轮结束再发。
    input.disabled = false;
    input.placeholder = busy ? '运行中：Enter 追加指令，Alt+Enter 排到下一轮…'
      : planMode ? `研究规划（${researchStage === 'planning' ? '规划阶段' : '研究阶段'}）：只研究/规划，不执行修改…` : '给委员发消息…';
  }
  // 空会话（新建还没发过消息）没有上下文可管理：禁用入口，有了第一条消息再放开。
  const ctxBtn = document.querySelector('.ctx-manage-btn');
  if (ctxBtn) {
    const ctxReady = sessionHasContent(currentSession);
    ctxBtn.disabled = !ctxReady;
    ctxBtn.setAttribute('aria-label', ctxReady ? '打开上下文管理' : '空会话没有上下文可管理');
    ctxBtn.title = ctxReady
      ? '查看上下文占用、压缩块、保护与版本（不改写原文）'
      : '空会话还没有上下文可管理；先发一条消息';
  }
}

async function ensureSession() {
  if (currentSession) return currentSession;
  const data = await api(`/api/members/${member.id}/sessions`, { method: 'POST', body: '{}' });
  currentSession = data.session;
  setSessionInUrl(currentSession);
  await load({ state: false, toBottom: true });
  return currentSession;
}

async function markSessionRead(sessionId) {
  if (!sessionId) return;
  try {
    await api(`/api/members/${member.id}/sessions/${sessionId}/read`, { method: 'POST', body: '{}' });
    if (currentSession?.id === sessionId) {
      currentSession.unread = false;
      const item = member.sessions.find((entry) => entry.id === sessionId);
      if (item) item.unread = false;
      document.querySelector(`.side-item[data-sid="${sessionId}"] .unread-dot`)?.remove();
    }
  } catch { /* 标记失败不影响对话 */ }
}

/** 把队列列表写进界面：只有内容真的变了才重画（轮询节流刷新时不抖 DOM）。 */
function setQueueItems(items) {
  const next = Array.isArray(items) ? items : [];
  const signature = `${currentSession?.id ?? ''}|${JSON.stringify(next.map((item) => [item?.id, item?.kind, item?.text]))}`;
  if (signature === queueSignature) return;
  queueSignature = signature;
  queueItems = next;
  renderQueueRow();
}

// 内核在回合边界取走队列条目后不会单独通知前端（它只发 steer_applied/followup_started 事件）。
// 除了这两个事件，再在工具/状态事件之后节流（1 秒最多一次）刷一次 GET …/queue，空队列就被隐藏。
let lastQueueCheck = 0;
let queueCheckTimer = null;
function refreshQueueSoon(force = false) {
  if (!member || !currentSession) return;
  const now = Date.now();
  const wait = 1000 - (now - lastQueueCheck);
  if (force || wait <= 0) {
    if (queueCheckTimer) { clearTimeout(queueCheckTimer); queueCheckTimer = null; }
    lastQueueCheck = now;
    loadQueue();
    return;
  }
  if (queueCheckTimer) return;
  queueCheckTimer = setTimeout(() => {
    queueCheckTimer = null;
    lastQueueCheck = Date.now();
    loadQueue();
  }, wait);
}

function renderQueueRow() {
  const row = $('queueRow');
  if (!row) return;
  row.innerHTML = '';
  if (queueItems.length === 0) { row.classList.add('hidden'); return; }
  row.classList.remove('hidden');
  row.append(el('span', 'queue-label', '排队'));
  for (const item of queueItems) {
    const chip = el('span', `queue-chip ${item.kind}`);
    chip.append(el('span', 'queue-kind', item.kind === 'steer' ? '指令' : '下一轮'));
    const body = el('span', 'queue-text', String(item.text).slice(0, 40));
    chip.title = item.text;
    chip.append(body);
    const remove = el('button', 'queue-del', '×');
    remove.type = 'button';
    remove.title = '撤掉这条';
    remove.setAttribute('aria-label', '撤掉这条');
    remove.onclick = async () => {
      if (!currentSession) return;
      remove.disabled = true;
      try {
        const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/queue/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        // 队列是「回合边界取走即删」：内核在每一步开始前就会把 steer 取走写进历史。
        // 所以点「×」时这条可能已经生效了，DELETE 返回 removed:false——这时必须说清楚，
        // 不能照旧提示「已撤掉」再让用户以为内容没进模型（2026-12-18 实测：撤不掉且内容被当成本轮回答）。
        setQueueItems(out?.items);
        if (out?.removed) toast('已撤掉');
        else toast('这条已经不在队列里（多半已被这一轮取走生效），撤不掉；要撤销已生效的内容请用「删除最近一轮」');
      } catch (error) {
        remove.disabled = false;
        toast(`撤不掉：${error.message}`);
      }
    };
    chip.append(remove);
    row.append(chip);
  }
}

async function loadQueue() {
  if (!member || !currentSession) { setQueueItems([]); return; }
  let next = [];
  try {
    const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/queue`);
    next = Array.isArray(out?.items) ? out.items : [];
  } catch { next = []; }
  setQueueItems(next);
}

/** 运行中把这句话放进队列：steer 在下一轮模型请求前注入，followup 等这一轮结束再跑。 */
async function queueTurn(kind) {
  const input = $('input');
  const text = String(input?.value ?? '').trim();
  // 只附附件、不写字也是合法的一条消息：附件要跟着队列走，不能只提交正文
  const attachments = pendingAttachments.slice();
  if (!text && attachments.length === 0) { toast('先写一句要追加的话，或附一个文件'); return; }
  try {
    if (!currentSession) await ensureSession();
    if (!currentSession) return toast('先建一个会话');
    const sentAttachKey = attachKeyFor(currentSession.id);
    const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, role: kind, ...(attachments.length > 0 ? { attachments } : {}) }),
    });
    // 入队成功才清本地草稿与附件；失败要留着，用户能直接重试
    pendingAttachments = [];
    renderAttachmentTray();
    clearAttachmentsKey(sentAttachKey);
    input.value = '';
    input.style.height = '';
    clearDraft(currentSession.id);
    syncSendState();
    if (out?.duplicate) toast('这句话已经在队列里了，没有重复排');
    else toast(kind === 'steer' ? '已追加：下一轮模型请求前生效' : '已排到下一轮，当前这轮结束就执行');
    await loadQueue();
  } catch (error) {
    toast(`没排进去：${error.message}`);
  }
}

function editUserMessage(item, transcriptIndex) {
  if (streaming) return toast('等这一轮跑完再编辑');
  pendingEdit = { messageId: item?.messageId ?? '', transcriptIndex, text: item?.text ?? '' };
  const input = $('input');
  input.value = item?.text ?? '';
  input.style.height = '';
  input.dispatchEvent(new Event('input'));
  input.focus();
  toast('编辑后发送：将截断这条消息之后的对话（原文仍保留可审计）');
}

async function regenerateTurn(item) {
  if (streaming) return toast('等这一轮跑完再重新生成');
  if (!currentSession) return;
  try {
    const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/conversation/regenerate`, {
      method: 'POST',
      body: JSON.stringify(item?.fromMessageId ? { fromMessageId: item.fromMessageId } : {}),
    });
    if (!out?.ok) throw new Error(out?.error || '服务端没有返回可重发内容');
    await renderTranscript();
    await sendTurn({ text: out.text ?? '', attachments: out.attachments ?? [] });
  } catch (error) {
    toast(`重新生成失败：${error.message}`);
  }
}

async function deleteLastTurnAction() {
  if (streaming) return toast('等这一轮跑完再删除');
  if (!currentSession) return;
  try {
    const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/conversation/delete-last-turn`, { method: 'POST', body: '{}' });
    if (!out?.ok) throw new Error(out?.error || '删除失败');
    await renderTranscript();
    toast('已删除最近一轮（原文保留，可审计）');
  } catch (error) {
    toast(`删除失败：${error.message}`);
  }
}

async function sendTurn(payload) {
  // 运行中还点发送：不丢这句话，也不假装能打断正在执行的工具——收进队列
  if (streaming) return queueTurn('steer');
  // 刷新后接上的被动实时（正在跑、但这一页不是发起方）：再发消息也要排队，
  // 否则新消息会被插到「上一轮的实时内容」下面，看起来像回复在自己的消息下面。
  if (live && currentSession?.running) return queueTurn('steer');
  closeCommandMenu();
  const input = $('input');
  const text = String(payload?.text ?? input.value).trim();
  const attachments = Array.isArray(payload?.attachments) ? payload.attachments.slice() : pendingAttachments.slice();
  if (!text && attachments.length === 0) return;
  const requestedMode = payload?.mode === 'plan' || payload?.mode === 'research_plan';
  const usePlan = researchPlanningAllowed() && (requestedMode || (payload?.mode === undefined && planMode));
  const mode = usePlan ? 'research_plan' : '';
  const stage = usePlan ? (payload?.researchStage === 'planning' ? 'planning' : (payload?.researchStage === 'research' ? 'research' : researchStage)) : '';
  lastSent = { text, attachments, mode, researchStage: stage };
  const sentDraftSessionId = currentSession?.id;
  const sentAttachKey = attachKeyFor(sentDraftSessionId);
  // 第一句不必先去点「新会话」：自动建一个再发
  if (!currentSession) {
    try { await ensureSession(); } catch (error) { return toast(`建会话失败：${error.message}`); }
  }
  if (!currentSession) return toast('先建一个会话');

  // 编辑历史用户消息：先截断到该消息之前（服务端改的是活动行与 transcript 视图，原文保留），再发新内容。
  if (pendingEdit) {
    const edit = pendingEdit;
    pendingEdit = null;
    try {
      await api(`/api/members/${member.id}/sessions/${currentSession.id}/conversation/truncate`, {
        method: 'POST',
        body: JSON.stringify({
          ...(edit.messageId ? { fromMessageId: edit.messageId } : { transcriptIndex: edit.transcriptIndex }),
          reason: 'edit',
        }),
      });
      await renderTranscript();
    } catch (error) {
      pendingEdit = edit;
      return toast(`编辑失败（没有发送）：${error.message}`);
    }
  }

  // 提交状态：先落一份 outbox，再清输入区。失败时靠它把内容还给人。
  // 存不下就**不发、也不清空**：宁可这一条没发出去，也不能让人以为发了、回头又找不回内容。
  const submission = {
    id: `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    sessionId: currentSession.id,
    text,
    attachments,
    mode,
    researchStage: stage,
    at: Date.now(),
    state: 'pending',
  };
  const saved = outboxPut(submission);
  if (!saved.ok) {
    storageFailureNotice(saved);
    return;
  }
  activeSubmission = submission.id;

  const box = $('transcript');
  box.querySelector('.empty-note')?.remove();
  box.append(renderTurn({ role: 'user', text, attachments, at: new Date().toISOString() }));
  pendingAttachments = [];
  renderAttachmentTray();
  clearAttachmentsKey(sentAttachKey);
  input.value = '';
  input.style.height = '';
  clearDraft(sentDraftSessionId ?? 'new');
  syncSendState();

  const turn = el('div', 'turn');
  const steps = el('div', 'steps');
  const body = el('div', 'a-body');
  // 过程（工具、思考）在上，正文在下；与历史记录（renderTurn → stepsBlock）同一顺序。
  turn.append(steps, body);
  box.append(turn);
  live = { sessionId: currentSession?.id ?? '', turn, steps, body, calls: new Map(), thinkNode: null, thinkingText: '', thinkingSummary: '' };
  live.body.hidden = true;
  // 等首字期间先不占位（见 ensurePassiveLive 的说明）：有内容再显示这一轮
  turn.hidden = true;
  // 发送消息＝三种自动滚到底之一（12-19 委员长要求）：只在这一刻滚一次，之后流式长高不再跟着滚。
  scrollToBottom();

  streaming = true;
  lastPaint = 0;
  updateBusy();
  renderHead();
  setStatus('run', '启动中…');
  let receivedDone = false;
  let accepted = false;
  let failure = null;
  try {
    const response = await fetch(`/api/members/${member.id}/sessions/${currentSession.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      // submissionId 一起发：服务端写进用户消息，恢复时按 id 精确核对这次提交。
      body: JSON.stringify({ text, attachments, submissionId: submission.id, ...(mode ? { mode, researchStage: stage } : {}) }),
    });
    if (!response.ok || !response.body) {
      // 明确被服务器拒（4xx/5xx）：这条肯定没被接受，带上状态码让人能判断
      throw new Error(`HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finished = false;
    while (!finished) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(NL + NL);
      buffer = chunks.pop() ?? '';
      for (const chunk of chunks) {
        const line = chunk.split(NL).find((item) => item.startsWith('data: '));
        if (!line) continue;
        let event;
        try { event = JSON.parse(line.slice(6)); } catch { continue; }
        if (event.type === 'accepted') {
          // 服务端确实收下了这一轮：从这里开始，失败也不再需要把内容放回输入框。
          // 事件里带 submissionId（新服务端）：必须对得上才算；对不上说明这是别人的确认。
          const echoed = typeof event.submissionId === 'string' ? event.submissionId : '';
          if (echoed === '' || echoed === submission.id) {
            accepted = true;
            submission.state = 'accepted';
            outboxPatch(submission.id, { state: 'accepted' });
          }
        }
        handle(event);
        if (event.type === 'done') { finished = true; receivedDone = true; }
      }
    }
    if (!receivedDone) throw new Error('连接在收完之前断了');
  } catch (error) {
    failure = error;
  } finally {
    streaming = false;
    // live 要在 updateBusy 之前释放：turnRunning() 看 streaming || live，
    // 否则正常收尾这一刻还会把发送键画成「停止」。
    live = null;
    // 这里以前多写了一句 liveState.usage = event.usage —— event 在这个作用域里不存在，
    // 每轮结束都会抛 TypeError，后面收尾（状态行、发送键、未读、侧栏刷新）全被跳过。
    // usage 已经在 done 分支里记下了，这里不需要它。
    setStatus('idle', '空闲');
    updateBusy();
    syncSendState();
    $('input')?.focus();
    // 只刷新侧栏/头部（标题可能变了），不重建 transcript：
    // 重建会闪一下，并把已经展开的工具步骤全部折回去。
    // 收尾刷新失败（断网、面板连不上）不能把后面的「这次发送到底成功没有」判断吞掉：
    // finally 里抛出去会直接顶掉失败处理，人就永远等不到提示。
    try { await loadQueue(); } catch { /* 队列读不到不影响这次收尾 */ }
    try { if (!document.hidden) await markSessionRead(currentSession?.id); } catch { /* 同上 */ }
    // 正常收尾时只刷新侧栏/头部；中途断流才重画 transcript 补上真实状态。
    try { await load({ transcript: !receivedDone, state: false }); } catch { /* 同上 */ }
  }

  if (!failure) {
    // 完整跑完：这条已经确认落地，按 id 清掉这一条（不动别的提交）
    outboxDrop(submission.id);
    activeSubmission = '';
    return;
  }

  // 失败分三种：确认已接受 / 确认没接受 / 无法确认。绝不自动重发。
  const verdict = accepted ? { outcome: 'accepted', via: 'event' } : await resolveSubmission(submission);
  if (verdict.outcome === 'accepted') {
    outboxDrop(submission.id);
    sendNotice(verdict.via === 'running'
      ? '这条消息服务端已经收到（这一轮还在跑），只是这边连接断了。跑完会自动出现在下面的记录里，不会重复发送。'
      : '这条消息服务端已经收到，只是这边连接断了。下面显示的是已保存的对话，不会重复发送。');
    activeSubmission = '';
    await load({ transcript: true, state: false });
    return;
  }
  if (verdict.outcome === 'not-accepted') {
    // restoreSubmission 自己决定「直接放回」还是「挂起等你取回」，并在放回时按 id 清掉
    restoreSubmission(submission, `发送失败（${failure.message}），内容已放回输入框，附件也在；确认后再发一次。`);
    // 乐观插入的那条用户消息没被服务端记住：重画 transcript，别在界面上留一条假的
    activeSubmission = '';
    await load({ transcript: true, state: false });
    return;
  }
  // 无法核对（比如整个面板都连不上）：保留 outbox，不擅自放回也不重发
  activeSubmission = '';
  outboxPatch(submission.id, { state: 'unknown' });
  sendNotice(`发送没有成功（${failure.message}），也无法确认服务器是否收到。草稿已保存，刷新也不会丢；先看下面的对话记录再决定要不要重发。`, [
    ['放回输入框', () => takeBackPending(submission.id)],
  ]);
  await load({ transcript: true, state: false });
}

let lastPaint = 0;
// 用量读数也会被高频事件驱动：限到 120ms 一次，不然每个 token 都重排一遍。
let lastStripPaint = 0;
function repaintStrip(force = false) {
  const now = Date.now();
  if (!force && now - lastStripPaint < 120) return;
  lastStripPaint = now;
  paintUsage();
}

/* ---------------- Phase 5：Run 等待/审批/子任务面板 ---------------- */
let runPanelLoading = false;
let runPanelTimer = null;
let runPanelSignature = '';
function scheduleRunPanelRefresh(delay = 120) {
  if (runPanelTimer) clearTimeout(runPanelTimer);
  runPanelTimer = setTimeout(() => { runPanelTimer = null; loadRunPanel().catch(() => {}); }, delay);
}

async function loadRunPanel() {
  const box = $('phase5Panel');
  if (!box || !member || !currentSession || runPanelLoading) return;
  runPanelLoading = true;
  try {
    const data = await api(`/api/members/${member.id}/sessions/${currentSession.id}/runs`);
    if (!currentSession || currentSession.id !== (data?.sessionId ?? currentSession.id)) return;
    const runs = Array.isArray(data?.runs) ? data.runs : [];
    if (runs.length === 0) {
      box.classList.add('hidden'); box.innerHTML = ''; runPanelSignature = '';
      return;
    }
    const signature = JSON.stringify(runs.map((r) => [r.runId, r.status, r.waitingReason, r.approvals.map((a) => [a.approvalId, a.status]), r.resumeRequests.map((q) => [q.resumeRequestId, q.status]), r.children.map((c) => [c.runId, c.status])]));
    if (signature === runPanelSignature) return;
    runPanelSignature = signature;
    box.innerHTML = '';
    box.classList.remove('hidden');
    for (const run of runs) box.append(renderRunPanelCard(run));
  } finally {
    runPanelLoading = false;
  }
}

function renderRunPanelCard(run) {
  const card = el('div', `phase5-card${run.status === 'waiting' ? ' waiting' : ''}`);
  const head = el('div', 'phase5-head');
  head.append(el('span', 'phase5-title', '运行状态'));
  head.append(el('span', `phase5-badge${run.status === 'waiting' ? ' waiting' : ''}${['failed', 'cancelled'].includes(run.status) ? ' bad' : ''}`, `${run.status}${run.waitingReason ? ` · ${run.waitingReason}` : ''}`));
  head.append(el('code', '', run.runId));
  if (run.kind === 'child') head.append(el('span', 'phase5-badge', `child of ${run.parentRunId ?? ''}`));
  card.append(head);
  if (run.request?.text) card.append(el('div', 'phase5-row', `请求：${String(run.request.text).slice(0, 180)}`));
  const pendingInterruption = (run.interruptions ?? []).find((item) => item.status === 'pending') ?? null;
  if (pendingInterruption) {
    card.append(el('div', 'phase5-row', `等待对象：${pendingInterruption.kind} · ${pendingInterruption.reason}（${pendingInterruption.interruptionId}）`));
    if (pendingInterruption.kind === 'approval') {
      const approvalId = pendingInterruption.payload?.approvalId;
      const approval = (run.approvals ?? []).find((a) => a.approvalId === approvalId) ?? null;
      if (approval) {
        card.append(el('div', 'phase5-row', `审批：${approval.status} · 工具 ${approval.tool ?? ''} · Action ${approval.actionId} · 指纹 ${String(approval.actionFingerprint ?? '').slice(0, 12)}…`));
        if (approval.status === 'pending') {
          const actions = el('div', 'phase5-actions');
          const approve = el('button', '', '批准一次');
          const deny = el('button', '', '拒绝');
          const decide = async (decision) => {
            approve.disabled = true; deny.disabled = true;
            try {
              // 决策者身份由服务端按可信请求上下文记录，客户端不得自报。
              await api(`/api/members/${member.id}/sessions/${currentSession.id}/approvals/${approval.approvalId}/decision`, { method: 'POST', body: JSON.stringify({ decision }) });
              toast(decision === 'approved' ? '已批准一次，恢复将重新校验权限' : '已拒绝，工具不会派发');
              runPanelSignature = ''; await loadRunPanel();
            } catch (error) { toast(`审批失败：${error.message}`); approve.disabled = false; deny.disabled = false; }
          };
          approve.onclick = () => decide('approved');
          deny.onclick = () => decide('denied');
          actions.append(approve, deny);
          card.append(actions);
        }
      }
    } else if (pendingInterruption.kind === 'child_run') {
      const ids = pendingInterruption.payload?.childRequestIds ?? [];
      card.append(el('div', 'phase5-row', `等待 ${ids.length} 个 Child Run`));
    } else if (['user_input', 'external_action', 'outcome_reconciliation'].includes(pendingInterruption.kind)) {
      const actions = el('div', 'phase5-actions');
      const input = el('input', '', '');
      input.placeholder = pendingInterruption.kind === 'user_input' ? '输入回复…' : pendingInterruption.kind === 'external_action' ? '外部动作结果…' : '人工核实说明（可选）';
      const button = el('button', '', pendingInterruption.kind === 'outcome_reconciliation' ? '人工核实并恢复' : '提交恢复');
      // 未知副作用的人工核实：结果必须由用户表达，界面绝不预设"失败"。
      let outcomeSelect = null;
      if (pendingInterruption.kind === 'outcome_reconciliation') {
        outcomeSelect = el('select', '', '');
        for (const [value, label] of [
          ['', '请选择外部操作的真实结果…'],
          ['succeeded', '已确认成功'],
          ['failed_confirmed', '已确认失败'],
          ['still_unknown', '仍然无法确认'],
        ]) {
          const option = el('option', '', label);
          option.value = value;
          outcomeSelect.append(option);
        }
        actions.append(outcomeSelect);
      }
      button.onclick = async () => {
        button.disabled = true;
        try {
          let resolution;
          let source = 'user';
          if (pendingInterruption.kind === 'outcome_reconciliation') {
            const outcome = outcomeSelect?.value ?? '';
            if (!outcome) { toast('请先选择外部操作的真实结果'); button.disabled = false; return; }
            if (outcome === 'still_unknown') {
              // 仍无法确认：保留 outcome_unknown 阻断，只记录人工说明，不伪造成功/失败。
              resolution = { verified: true, outcome: 'outcome_unknown', note: input.value || '人工核实：仍无法确认' };
            } else {
              resolution = { verified: true, outcome, note: input.value || '人工核实' };
            }
            source = 'manual_reconciliation';
          } else {
            resolution = pendingInterruption.kind === 'user_input' ? { answer: input.value } : { text: input.value };
          }
          await api(`/api/members/${member.id}/sessions/${currentSession.id}/interruptions/${pendingInterruption.interruptionId}/resolve`, {
            method: 'POST', body: JSON.stringify({
              resolution,
              source,
              idempotencyKey: `ui:${pendingInterruption.interruptionId}:${Date.now().toString(36)}`,
            }),
          });
          toast('已提交恢复请求');
          runPanelSignature = ''; await loadRunPanel();
        } catch (error) { toast(`恢复失败：${error.message}`); button.disabled = false; }
      };
      actions.append(input, button);
      card.append(actions);
    }
  }
  if (run.status === 'waiting') {
    const actions = el('div', 'phase5-actions');
    const cancel = el('button', '', '取消等待中的 Run');
    cancel.onclick = async () => {
      cancel.disabled = true;
      try {
        await api(`/api/members/${member.id}/sessions/${currentSession.id}/runs/${run.runId}/cancel`, { method: 'POST', body: JSON.stringify({ reason: '用户取消等待中的 Run' }) });
        toast('已发送取消（活跃 Child Run 会传播取消）');
        runPanelSignature = ''; await loadRunPanel();
      } catch (error) { toast(`取消失败：${error.message}`); cancel.disabled = false; }
    };
    actions.append(cancel);
    card.append(actions);
  }
  for (const req of run.resumeRequests ?? []) {
    card.append(el('div', 'phase5-row', `ResumeRequest：${req.status} · ${req.source} · ${req.idempotencyKey}`));
  }
  for (const approval of (run.approvals ?? []).filter((a) => a.status !== 'pending')) {
    card.append(el('div', 'phase5-row', `审批结果：${approval.status}${approval.decidedBy ? ` · ${approval.decidedBy}` : ''}`));
  }
  const childBox = el('div', 'phase5-children');
  const children = run.children ?? [];
  if (children.length) {
    card.append(el('div', 'phase5-row', `Child Runs（${children.length}）：`));
    for (const child of children) {
      const childRow = el('div', 'phase5-row');
      childRow.append(el('span', `phase5-badge${child.status === 'waiting' ? ' waiting' : ''}`, `${child.status}${child.waitingReason ? ` · ${child.waitingReason}` : ''}`));
      childRow.append(document.createTextNode(` ${child.runId} `));
      const childReq = (run.childRequests ?? []).find((r) => r.requestId === child.childRequestId);
      if (childReq?.objective) childRow.append(document.createTextNode(`· ${String(childReq.objective).slice(0, 80)}`));
      if (child.childResult) childRow.append(document.createTextNode(` · ${child.childResult.status}: ${String(child.childResult.summary ?? '').slice(0, 120)}`));
      if (childReq && !['completed', 'failed', 'cancelled'].includes(childReq.status)) {
        const btn = el('button', '', '取消此子任务');
        btn.onclick = async () => {
          btn.disabled = true;
          try {
            await api(`/api/members/${member.id}/sessions/${currentSession.id}/runs/${run.runId}/children/${childReq.requestId}/cancel`, { method: 'POST', body: JSON.stringify({ reason: '用户取消单个 Child Run' }) });
            toast('已发送取消该子任务（不影响兄弟）');
            runPanelSignature = ''; await loadRunPanel();
          } catch (error) { toast(`取消失败：${error.message}`); btn.disabled = false; }
        };
        childRow.append(document.createTextNode(' '), btn);
      }
      childBox.append(childRow);
    }
    card.append(childBox);
  }
  const timeline = (run.timeline ?? []).slice(-12);
  if (timeline.length) {
    const list = el('ol', 'phase5-timeline');
    for (const item of timeline) {
      list.append(el('li', '', `${item.type}${item.status ? ` · ${item.status}` : ''}${item.occurredAt ? ` · ${item.occurredAt}` : ''}`));
    }
    card.append(list);
  }
  return card;
}

/* 每个会话最后收到的 seq：断线重连时带 afterSeq 向服务端要漏掉的事件。 */
const seqBySession = new Map();
function noteSeq(sessionId, seq) {
  if (!sessionId || !Number.isInteger(seq)) return;
  const prev = seqBySession.get(sessionId) ?? 0;
  if (seq > prev) seqBySession.set(sessionId, seq);
}
function seqOf(sessionId) { return seqBySession.get(sessionId) ?? 0; }

function paintLive(text, force = false) {
  if (!live) return;
  const now = Date.now();
  if (!force && now - lastPaint < 80) return;
  lastPaint = now;
  const html = renderMarkdown(text ?? '');
  const hasBody = html.trim() !== '';
  live.body.innerHTML = hasBody ? html : '';
  live.body.hidden = !hasBody;
  if (hasBody) revealLive();
}

let lastThinkPaint = 0;
/**
 * 实时思考：默认收起、标题「思考」，展开看原文；沿用 thinkRow（与历史回放同一形状）。
 * 流式 reasoning_content 可能一秒钟几十上百个增量，DOM 更新限到 120ms 一次；首次立即出现。
 * 两种思考都有时不堆两份：折叠预览用 thinking_summary，展开正文用 reasoning_content 原文。
 */
function paintLiveThink(force = false) {
  if (!live) return;
  const raw = live.thinkingText ?? '';
  const summary = live.thinkingSummary ?? '';
  if (raw.trim() === '' && summary.trim() === '') return;
  const now = Date.now();
  if (!force && live.thinkNode && now - lastThinkPaint < 120) return;
  lastThinkPaint = now;
  const body = raw.trim() !== '' ? raw : summary;
  if (!live.thinkNode) {
    live.thinkNode = thinkRow(body, { summary });
    live.steps.append(live.thinkNode);
  } else {
    updateThinkRow(live.thinkNode, body, summary);
  }
  revealLive();
}

/** 这一轮开始有内容了才让它占位（等首字期间不显示空块；status/心跳不触发展开）。 */
function liveHasContent() {
  if (!live) return false;
  if (live.thinkNode) return true;
  if (live.steps && live.steps.childElementCount > 0) return true;
  if (live.body && !live.body.hidden && live.body.innerHTML.trim() !== '') return true;
  if (live.narrateNode) return true;
  if (live.turn?.querySelector?.('.a-note, .stopped-note, .errbox, .a-meta')) return true;
  return false;
}

function revealLive() {
  if (!live?.turn?.hidden) return;
  if (liveHasContent()) live.turn.hidden = false;
}

function handle(event) {
  if (!live) return;
  if (Number.isInteger(event?.seq) && currentSession) noteSeq(currentSession.id, event.seq);
  if (['approval_requested', 'approval_resolved', 'child_requested', 'child_result', 'child_result_recorded'].includes(event?.type)
    || (event?.type === 'status' && ['interruption_waiting', 'child_schedule_failed'].includes(event?.phase))) {
    scheduleRunPanelRefresh();
  }
  // 内核在回合边界把队列条目取走/开始跑 follow-up 时会发这两个事件：立刻刷新排队条（空则隐藏）。
  if (event.type === 'steer_applied' || event.type === 'followup_started') {
    refreshQueueSoon(true);
    return;
  }
  // 没有队列事件时也兜底：工具/状态事件之后节流（1 秒最多一次）刷一次 GET …/queue，取走的 chip 不会一直挂着。
  if (event.type === 'tool_pending' || event.type === 'tool_call' || event.type === 'tool_result' || event.type === 'status') {
    refreshQueueSoon();
  }
  if (event.type === 'thinking') {
    // reasoning_content 原文：展示在实时「思考」块里（默认收起，展开看原文）；只作展示，不进提示词。
    live.thinkingText += event.text ?? '';
    liveState.thinking = live.thinkingText;
    paintLiveThink();
    return;
  }
  if (event.type === 'thinking_summary') {
    // 模型明确给出的用户可读摘要（reasoning_summary）：折叠预览优先用它；与原文同在一个「思考」块里。
    live.thinkingSummary = (live.thinkingSummary ?? '') + (event.text ?? '');
    paintLiveThink();
    return;
  }
  if (event.type === 'status') {
    if (event.phase === 'turn_start') setStatus('run', '启动中…');
    else if (event.phase === 'mcp_ready') {
      const failed = (event.servers ?? []).filter((item) => item.ok === false).length;
      if (failed > 0) setStatus('bad', `MCP 有 ${failed} 个没连上（${Math.round(event.ms)}ms）`, { note: true });
    }
    else if (event.phase === 'first_token') {
      liveState.firstTokenMs = Number.isFinite(event.ms) ? event.ms : null;
    }
    else if (event.phase === 'plan_mode') setStatus('run', `研究规划（${event.stage === 'planning' ? '规划阶段' : '研究阶段'}，已挡掉 ${event.blockedTools ?? 0} 个修改/执行工具）`, { note: true });
    else if (event.phase === 'step_start') {
      liveState.step = Number.isFinite(Number(event.step)) ? Number(event.step) : liveState.step;
      setStatus('run', `等模型（第 ${event.step} 步）`);
    }
    else if (event.phase === 'step_end') {
      if (event.usage) {
        addUsageTo(liveState.turnUsage, event.usage);
        liveState.usage = event.usage;
        repaintStrip(true);
      }
      setStatus('run', '等模型…');
    }
    else if (event.phase === 'mcp_failed') setStatus('bad', `MCP ${event.server} 连不上`, { note: true });
    else if (event.phase === 'mcp_tool_conflict') setStatus('bad', `工具有重名，${event.server} 的那个没挂上`, { note: true });
    else if (event.phase === 'tunnel' && !event.ok) {
      setStatus('bad', `手机隧道不通（${event.error ?? '未知'}）`, { note: true });
    }
    else if (event.phase === 'compacting') setStatus('run', `压缩历史…（${event.olderMessages ?? 0} 条，${fmtBytes(event.bytesBefore)}）`, { note: true });
    else if (event.phase === 'compacted') {
      liveState.compaction = { ...event };
      setStatus('run', `已压缩历史（${fmtTokens(event.tokensBefore)} → ${fmtTokens(event.tokensAfter)} token，估算节省 ${fmtTokens(event.savedTokens ?? 0)}）`, { note: true });
      usageSignature = '';
      repaintStrip(true);
      refreshContextState(true);
    }
    else if (event.phase === 'step_limit') setStatus('bad', `跑满 ${event.maxSteps ?? ''} 步还没交回正文`, { note: true });
    return;
  }
  if (event.type === 'text' && typeof event.text === 'string') {
    paintLive(event.text);
    return;
  }
  if (event.type === 'narrate') {
    // 旁白是可选功能（默认关闭）：收到就把最新一句放在当前消息里，不占顶部区域。
    const text = String(event.text ?? '').trim();
    if (text) {
      if (!live.narrateNode) {
        live.narrateNode = el('div', 'live-narrate');
        if (live.body?.parentNode === live.turn) live.turn.insertBefore(live.narrateNode, live.body);
        else live.turn.append(live.narrateNode);
      }
      live.narrateNode.textContent = text;
      revealLive();
    }
    return;
  }
  if (event.type === 'tool_pending' || event.type === 'tool_call') {
    const existing = live.calls.get(event.callId);
    const isPending = event.type === 'tool_pending';
    const tool = event.tool || existing?.step.tool || '工具';
    const input = isPending ? (existing?.step.input ?? null) : (event.input ?? {});
    const status = isPending ? 'preparing' : 'running';
    const row = toolRowLive({ tool, input, status });
    row.dataset.call = event.callId;
    if (existing) {
      existing.row.replaceWith(row);
      existing.row = row;
      existing.step = { tool, input };
      existing.status = status;
    } else {
      live.calls.set(event.callId, { step: { tool, input }, row, status });
      liveState.toolCalls += 1;
      // 思考固定在工具调用之下：后来的工具行插到思考块前面
      if (live.thinkNode && live.thinkNode.parentNode === live.steps) live.steps.insertBefore(row, live.thinkNode);
      else live.steps.append(row);
    }
    liveState.currentTool = tool;
    liveState.tool = { name: tool, startedAt: existing?.startedAt ?? Date.now() };
    if (!isPending) {
      // 这一步是在调工具：正文区里的「过程性发言」清掉（并隐藏空正文区），最终正文等模型交回最后一段才出现。
      live.body.innerHTML = '';
      live.body.hidden = true;
      liveState.activity = activityForTool(tool, input, 'running');
      setStatus('run', liveState.activity);
    } else {
      repaintStrip(true);
    }
    revealLive();
    return;
  }
  if (event.type === 'tool_result') {
    const entry = live.calls.get(event.callId);
    if (entry) {
      const next = toolRowLive({
        tool: entry.step.tool, input: entry.step.input, status: event.status ?? 'completed',
        resultText: String(event.result ?? ''), ms: event.ms, bytes: event.bytes,
      });
      next.dataset.call = event.callId;
      entry.row.replaceWith(next);
      entry.row = next;
      entry.status = event.status ?? 'completed';
      if (Number.isFinite(event.ms)) liveState.toolMs += event.ms;
      if (event.status && event.status !== 'completed') liveState.toolFailures += 1;
      liveState.lastTool = { name: entry.step.tool, status: event.status, ms: event.ms, bytes: event.bytes };
      liveState.activity = activityForTool(entry.step.tool, entry.step.input, event.status ?? 'completed', { ms: event.ms, bytes: event.bytes, error: event.status && event.status !== 'completed' ? event.result : '' });
      liveState.tool = null;
      liveState.currentTool = '';
    }
    setStatus('run', liveState.tool ? liveState.activity : (liveState.activity || '等模型…'));
    revealLive();
    repaintStrip(true);
    return;
  }
  if (event.type === 'done') {
    // 本轮总额才代表花了多少；usage 只是最后一步，用来算上下文占用。
    const total = event.usageTotal ?? liveState.turnUsage;
    liveState.usageTotal = total;
    liveState.turnUsage = newUsage();
    liveState.usage = event.usage ?? liveState.usage;
    liveState.usageContextWindow = Number.isFinite(event.contextWindow) ? event.contextWindow : liveState.usageContextWindow;
    liveState.sessionUsage = mergeUsage(liveState.sessionUsage, total);
    liveState.lastMeta = {
      model: event.model ?? member?.model?.model ?? null,
      provider: event.provider ?? member?.model?.provider ?? null,
      contextWindow: Number.isFinite(event.contextWindow) ? event.contextWindow : null,
      context: event.context ?? null,
      durationMs: Number.isFinite(event.durationMs) ? event.durationMs : null,
      firstTokenMs: Number.isFinite(event.firstTokenMs) ? event.firstTokenMs : liveState.firstTokenMs,
      toolCalls: liveState.toolCalls,
      step: liveState.step,
    };
    if (Number.isFinite(event.firstTokenMs)) liveState.firstTokenMs = event.firstTokenMs;
    // 把节流最后漏掉的思考增量补上，完成后默认收起（折叠时只露三行预览）
    paintLiveThink(true);
    if (live.thinkNode) live.thinkNode.open = false;
    if (document.hidden) {
      const mark = event.error === '已停止' ? '■ 已停止' : event.error ? '! 失败' : '✓ 完成';
      document.title = `${mark} · ${baseTitle || '委员'}`;
    }
    const answer = typeof event.answer === 'string' ? event.answer : '';
    if (answer.trim() !== '') paintLive(answer, true);
    else { live.body.innerHTML = ''; live.body.hidden = true; }
    if (event.error === '已停止') live.turn.append(el('div', 'stopped-note', '已停止'));
    else if (event.error) live.turn.append(errorBox(event.error, lastSent ? () => sendTurn(lastSent) : null));
    else if (answer.trim() === '' && live.body.hidden && live.steps.childElementCount === 0 && !live.thinkNode && !live.narrateNode) {
      // 轮次结束但没有最终正文、也没有错误/过程：给准确状态说明，不留空白框。
      live.turn.append(el('div', 'a-note', '这一轮没有正文输出'));
    }
    live.turn.append(metaRow({
      role: 'assistant', text: answer, at: new Date().toISOString(),
      usage: event.usage, usageTotal: event.usageTotal, durationMs: event.durationMs, firstTokenMs: event.firstTokenMs,
      model: event.model ?? null, provider: event.provider ?? null,
      contextWindow: Number.isFinite(event.contextWindow) ? event.contextWindow : null,
      context: event.context ?? null,
    }));
    revealLive();
    setStatus('idle', '空闲');
    repaintStrip(true);
    usageSignature = '';
    refreshContextState(true);
  }
}

/* 会话累计：从 transcript 算一遍（刷新后也一样），done 时增量更新。known 标记缓存/推理字段是否真的出现过。 */
function mergeUsage(base, add) {
  const out = base ? { ...base, known: { ...(base.known ?? { cached: false, reasoning: false }) } } : newUsage();
  if (!add) return out;
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  out.prompt_tokens += n(add.prompt_tokens);
  out.completion_tokens += n(add.completion_tokens);
  out.total_tokens += n(add.total_tokens);
  if (usageFieldKnown(add, 'cached')) { out.cached_tokens += n(add.cached_tokens); out.known.cached = true; }
  if (usageFieldKnown(add, 'reasoning')) { out.reasoning_tokens += n(add.reasoning_tokens); out.known.reasoning = true; }
  out.steps += n(add.steps);
  return out;
}

/* ---------------- 图片附件 ---------------- */
// 粘贴图片或点「图片」按钮 → 上传到 data/uploads → 输入框里插入 ![](/uploads/xxx)
/* ---------------- 附件（任何类型）---------------- */
// 粘贴或选文件 → 上传 → 输入卡上方出现小卡片（图片显缩略图，其他显类型+文件名），
// 正文里不会再出现 ![](/uploads/...)。
let pendingAttachments = [];

function attachmentTray() {
  const card = document.querySelector('.ccard');
  let tray = card?.querySelector('.att-tray');
  if (!tray && card) {
    tray = document.createElement('div');
    tray.className = 'att-tray';
    card.insertBefore(tray, card.firstChild);
  }
  return tray;
}

function renderAttachmentTray() {
  const tray = attachmentTray();
  if (!tray) return;
  tray.innerHTML = '';
  if (pendingAttachments.length === 0) {
    tray.style.display = 'none';
    return;
  }
  tray.style.display = 'flex';
  for (const [index, item] of pendingAttachments.entries()) {
    const chip = attachmentChip(item);
    const del = document.createElement('button');
    del.className = 'att-del';
    del.type = 'button';
    del.textContent = '×';
    del.title = '移除';
    del.onclick = (event) => {
      event.stopPropagation();
      pendingAttachments.splice(index, 1);
      renderAttachmentTray();
      savePendingAttachments();
      syncSendState();
    };
    chip.append(del);
    tray.append(chip);
  }
}

/* 附件卡片的两种形态（和主流对话产品一致）：
   图片 = 60×60 圆角缩略图，不显示文件名，右上角悬浮 ×；
   文件 = 200px 宽的卡片：左边类型方块、右边两行（文件名 / 大小）。 */
function attachmentChip(item) {
  const chip = document.createElement('div');
  const sizeText = item.size >= 1024 * 1024
    ? `${(item.size / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(item.size / 1024))} KB`;

  if (item.isImage) {
    chip.className = 'att-chip is-image';
    const img = document.createElement('img');
    img.src = item.url;
    img.alt = item.name ?? '';
    chip.append(img);
    return chip;
  }

  chip.className = 'att-chip is-file';
  const ext = String(item.name ?? '').split('.').pop().toLowerCase();
  const kind = ext === 'pdf' ? 'pdf'
    : ['doc', 'docx'].includes(ext) ? 'doc'
    : ['xls', 'xlsx', 'csv'].includes(ext) ? 'xls'
    : ['zip', 'rar', '7z'].includes(ext) ? 'zip'
    : ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext) ? 'img'
    : ext === 'txt' || ext === 'md' ? 'txt'
    : 'bin';
  const icon = document.createElement('span');
  icon.className = `att-icon kind-${kind}`;
  icon.textContent = (ext || 'file').slice(0, 4).toUpperCase();

  const meta = document.createElement('span');
  meta.className = 'att-meta';
  const name = document.createElement('b');
  name.textContent = item.name ?? '附件';
  const size = document.createElement('i');
  size.textContent = sizeText;
  meta.append(name, size);
  chip.append(icon, meta);
  return chip;
}

function pickImage() {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = true;
  input.onchange = () => {
    for (const file of input.files ?? []) uploadAttachment(file);
    input.remove();
  };
  // 必须挂到 DOM 再 click：未挂载的元素在部分浏览器里 click() 会被静默忽略，
  // 表现为点了「＋」什么也没发生（2026-12-18 面板实测；粘贴路径走 paste 事件所以一直可用）。
  // 不在 blur 时移除：文件选择框打开会让元素失焦，change 还没回来就删掉会丢文件。
  // 改为选中后自己移除，另外给一个兜底超时清理取消选择的情况。
  input.style.position = 'fixed';
  input.style.left = '-9999px';
  input.style.opacity = '0';
  document.body.append(input);
  setTimeout(() => input.remove(), 120000);
  input.click();
}

// 用 XHR 而不是 fetch：大文件上传时能看到进度，知道不是卡死了。
function uploadWithProgress(dataUrl, name) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/uploads');
    xhr.setRequestHeader('content-type', 'application/json');
    let lastPercent = -1;
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable || event.total === 0) return;
      const percent = Math.floor((event.loaded / event.total) * 100);
      // 每 10% 更新一次，别让 toast 每 1% 闪一下。
      if (percent !== 100 && percent - lastPercent < 10) return;
      lastPercent = percent;
      toast(`上传 ${name} ${percent}%`);
    };
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* 下面按状态码报错 */ }
      if (xhr.status >= 200 && xhr.status < 300 && data) resolve(data);
      else reject(new Error(data?.error ?? `HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('网络错误'));
    xhr.onabort = () => reject(new Error('上传已取消'));
    xhr.send(JSON.stringify({ dataUrl, name }));
  });
}

async function uploadAttachment(file) {
  if (!file) return;
  let dataUrl = '';
  try {
    dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(new Error('读文件失败'));
      reader.readAsDataURL(file);
    });
  } catch (error) {
    return toast(`读取失败：${error.message}`);
  }
  try {
    const data = await uploadWithProgress(dataUrl, file.name);
    pendingAttachments.push(data);
    renderAttachmentTray();
    savePendingAttachments();
    syncSendState();
    // 上传成功不代表模型读得到：不能提取文字时当场说清楚，别让用户以为它看过
    toast(data.note ? `${data.name}：${data.note}` : `已添加 ${data.name}`);
  } catch (error) {
    toast(`上传失败：${error.message}`);
  }
}

const uploadImage = uploadAttachment;

/* ---------------- 会话操作 ---------------- */

async function createSession() {
  if (streaming) return toast('等这一轮跑完或先停止');
  // 当前已经是空会话就不再新建，避免连点「新会话」堆出一排空记录。
  if (currentSession && (currentSession.messageCount ?? currentSession.transcript?.length ?? 0) === 0) {
    toggleDrawer(false);
    $('input')?.focus();
    toast('当前已经是新会话');
    return;
  }
  try {
    const data = await api(`/api/members/${member.id}/sessions`, { method: 'POST', body: '{}' });
    currentSession = data.session;
    setSessionInUrl(currentSession);
    toggleDrawer(false);
    await load({ state: false, toBottom: true });
    setTimeout(() => $('input')?.focus(), 0);
  } catch (error) {
    toast(`建会话失败：${error.message}`);
  }
}

/* 会话操作菜单：点 ⋯ 弹出真正的菜单，不再让用户输 rename / clear / delete */
let openMenu = null;
function closeMenu() {
  if (openMenu) { openMenu.remove(); openMenu = null; }
}

function sessionMenu(session, anchor) {
  closeMenu();
  const menu = el('div', 'ctx-menu');
  const mk = (label, fn, danger = false) => {
    const b = el('button', `ctx-item${danger ? ' danger' : ''}`, label);
    b.onclick = (event) => { event.stopPropagation(); closeMenu(); fn(); };
    return b;
  };
  menu.append(
    mk('改名', () => renameInline(session)),
    mk('重新生成标题', async () => {
      try {
        toast('正在生成标题…');
        const out = await api(`/api/members/${member.id}/sessions/${session.id}/title/regenerate`, { method: 'POST', body: '{}' });
        const title = String(out?.title ?? '').trim();
        // 防御性拦截：接口即便返回 200，空标题/纯空白也不能提示「已更新」或当成成功；后端不会写回，原标题保留。
        if (!title) {
          toast('生成标题失败：模型返回了空标题，原标题已保留');
          await load({ transcript: false, state: false });
          return;
        }
        toast(`标题已更新：${title}`);
        await load({ transcript: false, state: false });
      } catch (error) { toast(`生成标题失败：${error.message}`); }
    }),
    mk('复制为分支', async () => {
      try {
        const out = await api(`/api/members/${member.id}/sessions/${session.id}/fork`, { method: 'POST', body: '{}' });
        if (out?.session?.id) {
          currentSession = out.session;
          setSessionInUrl(currentSession);
          await load({ state: false, toBottom: true });
          toast('已复制成新会话，原会话没动');
        }
      } catch (error) { toast(`复制失败：${error.message}`); }
    }),
    mk('删除最近一轮', () => deleteLastTurnAction()),
    mk('导出 Markdown', () => {
      window.location.href = `/api/members/${member.id}/sessions/${session.id}/export?format=md`;
    }),
    mk(session.archived ? '取消归档' : '归档', async () => {
      try {
        await api(`/api/members/${member.id}/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ archived: !session.archived }) });
        toast(session.archived ? '已取消归档' : '已归档');
        await load({ state: false });
      } catch (error) { toast(`操作失败：${error.message}`); }
    }),
    mk('清空记录', () => clearSession(session)),
    mk('删除会话', () => deleteSession(session), true),
  );
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 150))}px`;
  menu.style.top = `${rect.bottom + 4}px`;
  openMenu = menu;
  setTimeout(() => document.addEventListener('click', closeMenu, { once: true }));
}

/* 改名：把侧栏那一行的标题就地换成输入框，回车保存 / Esc 取消 */
function renameInline(session) {
  const row = document.querySelector(`.side-item[data-sid="${session.id}"]`);
  const titleNode = row?.querySelector('.t');
  if (!row || !titleNode) return renameSessionPrompt(session);
  const input = document.createElement('input');
  input.className = 'rename-input';
  input.value = displaySessionTitle(session);
  input.maxLength = 80;
  titleNode.replaceWith(input);
  input.onclick = (event) => event.stopPropagation();
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const title = input.value.trim();
    if (save && title && title !== displaySessionTitle(session)) {
      try {
        await api(`/api/members/${member.id}/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
        toast('已改名');
      } catch (error) { toast(`改名失败：${error.message}`); }
    }
    await load({ transcript: false, state: false });
  };
  input.onkeydown = (event) => {
    if (event.key === 'Enter') { event.preventDefault(); finish(true); }
    if (event.key === 'Escape') finish(false);
  };
  input.onblur = () => finish(true);
}

/* 找不到侧栏行时的兜底（理论上用不到） */
async function renameSessionPrompt(session) {
  const title = prompt('会话标题', displaySessionTitle(session));
  if (title === null) return;
  await api(`/api/members/${member.id}/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
  await load({ transcript: false, state: false });
}

async function clearSession(session) {
  if (!confirm(`清空「${displaySessionTitle(session)}」的对话记录？`)) return;
  try {
    await api(`/api/members/${member.id}/sessions/${session.id}/clear`, { method: 'POST', body: '{}' });
    session.messageCount = 0;
    await renderTranscript();
    toast('已清空');
  } catch (error) {
    toast(`清空失败：${error.message}`);
  }
}

async function deleteSession(session) {
  if (!confirm(`删除会话「${displaySessionTitle(session)}」？`)) return;
  try {
    await api(`/api/members/${member.id}/sessions/${session.id}`, { method: 'DELETE' });
    clearDraft(session.id);
    clearAttachmentsKey(attachKeyFor(session.id));
    currentSession = null;
    await load({ state: false, toBottom: true });
    toast('会话已删除');
  } catch (error) {
    toast(`删除失败：${error.message}`);
  }
}

// 停止请求在途去重：连按 Esc 或连点停止按钮时只发一次 /stop。
// 以前一次按键能发出两次请求（两个 document 监听器），连按就是四次（2026-12-18 实测）。
let stopInFlight = false;
async function stopTurn() {
  if (!currentSession) return;
  if (stopInFlight) return;
  stopInFlight = true;
  try {
    const result = await api(`/api/members/${member.id}/sessions/${currentSession.id}/stop`, { method: 'POST', body: '{}' });
    // 三种状态必须分开说：请求已发出 / 已确认停下 / 没停成。
    // 以前只按 stopped 布尔判断，信号没送出去时也会显示成「这一轮已经结束」。
    const state = result?.state;
    if (state === 'stopped') toast('已停止');
    else if (state === 'requested' || state === 'terminating') toast('已发停止请求，等它停');
    else if (state === 'failed') toast(`停止未成功：${String(result?.error ?? '信号没发出去').slice(0, 60)}`);
    else toast('这一轮已经结束');
  } catch (error) {
    toast(`停止失败：${error.message}`);
  } finally {
    stopInFlight = false;
  }
}

/* ---------------- 绑定 ---------------- */

// 面板不做任何自动滚动（12-19 委员长要求：所有自动滚动代码删除，不自动滚动）。
// 手机端键盘：iOS/Android 弹键盘时 visualViewport 会缩，把高度同步给布局，
// 否则输入卡被键盘盖住（2026-12-11 委员长反馈手机端一坨屎）。
if (window.visualViewport) {
  const vv = window.visualViewport;
  const syncViewport = () => {
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
  };
  vv.addEventListener('resize', syncViewport);
  vv.addEventListener('scroll', syncViewport);
  syncViewport();
}

// 手机端：侧栏抽屉（桌面端按钮不显示，点了也无副作用）
function toggleDrawer(open) {
  const side = $('side');
  const scrim = $('scrim');
  if (!side || !scrim) return;
  const next = open === undefined ? !side.classList.contains('drawer') : open;
  side.classList.toggle('drawer', next);
  scrim.classList.toggle('hidden', !next);
}

$('scrim')?.addEventListener('click', () => toggleDrawer(false));
// 跳到底部按钮在发送框（.ccard）右边外面（member.html 静态元素）、与发送键同一水平线：
// 只有点它才滚到底；面板不做自动滚动（12-19 委员长要求）。
$('jumpBottom').onclick = () => scrollToBottom();

// 回车发送，Shift+回车换行；输入法没上屏（composing）时不拦，免得把拼音当回车
// 粘贴图片：挂在 document 捕获阶段，文件走 files 也兼容
// （只挂 input 上时，某些浏览器/输入法路径拿不到 clipboardData.items）
document.addEventListener('paste', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLTextAreaElement) || target.id !== 'input') return;
  const dt = event.clipboardData;
  if (!dt) return;
  const files = [...(dt.files ?? [])];
  if (!files.length) {
    for (const item of dt.items ?? []) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  if (!files.length) return;
  event.preventDefault();
  for (const file of files) uploadImage(file);
}, true);

/* ---------------- 拖放文件 ---------------- */
const composerNode = document.querySelector('.composer');
if (composerNode) {
  const hasFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  composerNode.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    composerNode.classList.add('drag-over');
  });
  composerNode.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  composerNode.addEventListener('dragleave', (event) => {
    if (composerNode.contains(event.relatedTarget)) return;
    composerNode.classList.remove('drag-over');
  });
  composerNode.addEventListener('drop', (event) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length) return;
    event.preventDefault();
    composerNode.classList.remove('drag-over');
    for (const file of files) uploadAttachment(file);
  });
}

/* ---------------- 斜杠命令 ---------------- */
const COMMANDS = [
  { id: 'new', label: '新会话', description: '开一段新对话', run: () => createSession() },
  { id: 'plan', label: '研究规划', description: '先研究再做计划，不执行修改', run: togglePlanMode },
  { id: 'stop', label: '停止', description: '停止正在跑的这一轮', run: () => { if (!turnRunning()) return toast('当前没有在跑'); stopTurn(); } },
  { id: 'clear', label: '清空记录', description: '清空当前会话，需确认', run: () => { if (!currentSession) return toast('还没有会话'); clearSession(currentSession); } },
  { id: 'export', label: '导出 Markdown', description: '导出当前会话', run: () => { if (!currentSession) return toast('还没有会话'); window.location.href = `/api/members/${member.id}/sessions/${currentSession.id}/export?format=md`; } },
  { id: 'model', label: '切换模型', description: '打开模型选择并从上游刷新可用模型', run: () => { const button = document.querySelector('#modelPickBtn'); if (!button) return toast('模型选择还没加载'); button.scrollIntoView({ block: 'nearest' }); button.click(); } },
  { id: 'settings', label: '委员设置', description: '人格、记忆、技能、MCP', run: () => { location.href = `/member/${member.id}/settings`; } },
  { id: 'memory', label: '记忆', description: '打开核心记忆与收件箱', run: () => { location.href = `/member/${member.id}/settings#memory`; } },
  { id: 'doctor', label: '体检', description: '检查模型、密钥、MCP与目录', run: showDoctor },
  { id: 'help', label: '帮助', description: '命令与快捷键', run: showCommandHelp },
];

const cmdMenu = document.createElement('div');
cmdMenu.className = 'cmd-menu hidden';
document.querySelector('.ccard')?.append(cmdMenu);
let cmdList = [];
let cmdIndex = 0;
let cmdQuery = '';

function closeCommandMenu() {
  cmdMenu.classList.add('hidden');
  cmdMenu.innerHTML = '';
  cmdList = [];
  cmdIndex = 0;
  cmdQuery = '';
}

function highlightCommand() {
  [...cmdMenu.children].forEach((node, index) => node.classList.toggle('on', index === cmdIndex));
  cmdMenu.children[cmdIndex]?.scrollIntoView({ block: 'nearest' });
}

function renderCommandMenu() {
  const value = $('input')?.value ?? '';
  const match = /^\/([^\s]*)$/.exec(value);
  if (!match) return closeCommandMenu();
  const query = match[1].toLowerCase();
  const list = COMMANDS.filter((cmd) => cmd.id.includes(query)
    || cmd.label.toLowerCase().includes(query)
    || cmd.description.toLowerCase().includes(query));
  if (!list.length) return closeCommandMenu();
  if (query !== cmdQuery) cmdIndex = 0;
  cmdQuery = query;
  cmdList = list;
  cmdIndex = Math.max(0, Math.min(cmdIndex, list.length - 1));
  cmdMenu.innerHTML = '';
  list.forEach((cmd, index) => {
    const row = el('button', 'cmd-item');
    row.type = 'button';
    row.append(el('b', '', `/${cmd.id}`), el('span', '', cmd.label), el('small', '', cmd.description));
    row.onmouseenter = () => { cmdIndex = index; highlightCommand(); };
    row.onclick = (event) => { event.preventDefault(); runCommand(cmd); };
    cmdMenu.append(row);
  });
  cmdMenu.classList.remove('hidden');
  highlightCommand();
}

function runCommand(cmd) {
  closeCommandMenu();
  const input = $('input');
  if (input) {
    input.value = '';
    input.style.height = '';
  }
  clearDraft();
  syncSendState();
  cmd.run();
}

async function showDoctor() {
  const mask = el('div', 'modal');
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', '体检');
  const box = el('div', 'modal-box');
  box.append(el('h3', '', '体检'));
  const hint = el('div', 'hint', '正在检查…');
  box.append(hint);
  mask.append(box);
  mask.onclick = (event) => { if (event.target === mask) mask.remove(); };
  document.body.append(mask);
  let report;
  try {
    report = await api('/api/doctor');
  } catch (error) {
    hint.textContent = `检查失败：${error.message}`;
    const row = el('div', 'row');
    const close = el('button', 'btn primary', '知道了');
    close.onclick = () => mask.remove();
    row.append(close);
    box.append(row);
    return;
  }
  box.innerHTML = '';
  box.append(el('h3', '', '体检'));
  box.append(el('div', 'hint', report.ok ? '没有发现阻断问题。' : '有阻断问题，先修下面标红的项。'));
  const list = el('div', 'doctor-list');
  for (const check of report.checks ?? []) {
    const row = el('div', `doctor-row ${check.level ?? 'warn'}`);
    row.append(el('span', 'doctor-badge', check.level === 'ok' ? '✓' : check.level === 'warn' ? '!' : '×'));
    const body = el('div', '');
    body.append(el('div', 'doctor-title', check.title ?? ''), el('div', 'doctor-detail', check.detail ?? ''));
    row.append(body);
    list.append(row);
  }
  box.append(list);
  const row = el('div', 'row');
  const close = el('button', 'btn primary', '知道了');
  close.onclick = () => mask.remove();
  row.append(close);
  box.append(row);
}

function showCommandHelp() {
  const mask = el('div', 'modal');
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', '命令与快捷键');
  const box = el('div', 'modal-box');
  box.append(el('h3', '', '命令与快捷键'));
  box.append(el('div', 'hint', '在输入框打 / 打开命令；命令只作用于当前会话。'));
  const list = el('div', 'help-list');
  for (const cmd of COMMANDS) {
    const row = el('div', 'help-row');
    row.append(el('code', '', `/${cmd.id}`), el('span', '', `${cmd.label}：${cmd.description}`));
    list.append(row);
  }
  box.append(list);
  box.append(el('h3', '', '快捷键'));
  const keys = el('div', 'help-list');
  for (const [key, text] of [['Enter', '发送（Shift+Enter 换行）'], ['Esc', '停止正在跑的这一轮'], ['Ctrl+K', '新会话'], ['Ctrl+/', '聚焦输入框']]) {
    const row = el('div', 'help-row');
    row.append(el('code', '', key), el('span', '', text));
    keys.append(row);
  }
  box.append(keys);
  const row = el('div', 'row');
  const close = el('button', 'btn primary', '知道了');
  close.onclick = () => mask.remove();
  row.append(close);
  box.append(row);
  mask.onclick = (event) => { if (event.target === mask) mask.remove(); };
  document.body.append(mask);
}

$('input').addEventListener('keydown', (event) => {
  if (event.isComposing) return; // 输入法没上屏，不拦
  if (!cmdMenu.classList.contains('hidden')) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      cmdIndex = (cmdIndex + (event.key === 'ArrowDown' ? 1 : -1) + cmdList.length) % cmdList.length;
      highlightCommand();
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      runCommand(cmdList[cmdIndex]);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeCommandMenu();
      return;
    }
  }
  if (event.key !== 'Enter') return;
  // 手机上回车 = 换行（没有 Shift 可用），发送点右侧按钮；
  // 手机上回车是换行；桌面 Shift+Enter 换行。
  if (COARSE_POINTER || event.shiftKey) return;
  if (turnRunning()) {
    // 运行中 Enter=追加指令，Alt+Enter=排到下一轮；都不打断正在执行的工具
    // （刷新后接上的被动实时同样按运行中处理，不能把消息当新一轮直接发出去）
    event.preventDefault();
    queueTurn(event.altKey ? 'followup' : 'steer');
    return;
  }
  if (event.altKey) return;
  event.preventDefault();
  sendTurn();
});

// Esc 的两种用途（都是「退回去」）：先关侧栏抽屉，再考虑停这一轮。
// 以前手机上只能点遮罩关抽屉，键盘用户没有退路。
// 2026-12-18：这里原来和下面「快捷键」监听器各处理一次 Escape + streaming，
// 一次按键触发两个 document 监听器 = 两次 /stop；连按两次 = 4 次请求。
// 现在这里只管抽屉，停止统一交给下面那个监听器。
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('side')?.classList.contains('drawer')) return;
  event.preventDefault();
  event.stopPropagation();
  toggleDrawer(false);
});

// 点输入框和命令菜单以外的地方就收起菜单；点菜单项本身不收起，交给它的 click。
document.addEventListener('pointerdown', (event) => {
  if (!modelMenuOpen) {
    /* 模型弹单开着时，点外面先收起 */
  } else if (!event.target?.closest?.('.model-picker')) {
    closeModelMenu();
  }
  if (cmdMenu.classList.contains('hidden')) return;
  if (cmdMenu.contains(event.target) || event.target === $('input')) return;
  closeCommandMenu();
});

$('input').addEventListener('input', () => {
  syncSendState();
  saveDraft();
  const input = $('input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 336)}px`;
  renderCommandMenu();
});

/* ---------------- 侧栏宽度：拖动分界，264–420，存本地 ---------------- */

const SIDE_MIN = 264;
const SIDE_MAX = 420;
const SIDE_DEFAULT = 280;
const SIDE_COLLAPSE = 240; // 拖到这个宽度以下就自动最小宽度，不给你拖进夹缝里

function currentSideWidth() {
  return parseFloat(getComputedStyle($('frame')).getPropertyValue('--side-w')) || SIDE_DEFAULT;
}

function applySideWidth(px) {
  const width = Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(px)));
  document.getElementById('frame').style.setProperty('--side-w', `${width}px`);
  return width;
}

function saveSideWidth(width) {
  localStorage.setItem('my-agent:side-w', String(width));
}

/* 拖动中跟着手走的宽度小标签：让人知道拖到了哪里 */
function showWidthChip(x, y, width) {
  let chip = document.getElementById('wchip');
  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'wchip';
    chip.className = 'wchip';
    document.body.append(chip);
  }
  chip.textContent = `${width}px`;
  chip.style.left = `${x}px`;
  chip.style.top = `${y}px`;
}

function hideWidthChip() {
  document.getElementById('wchip')?.remove();
}

function initResizer() {
  const frame = $('frame');
  const handle = $('handle');
  if (!frame || !handle) return;
  const saved = Number(localStorage.getItem('my-agent:side-w'));
  applySideWidth(Number.isFinite(saved) && saved > 0 ? saved : SIDE_DEFAULT);

  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', '拖动调整侧栏宽度，双击复位');
  handle.title = '拖动调整侧栏宽度；双击复位；获得焦点后可用左右箭头微调';

  // 拖动逻辑挂在 document 上：不依赖指针捕获成功，也不依赖事件恰好落在手柄上。
  // （之前挂在 handle 上 + 用 requestAnimationFrame 节流，页面不可见时 rAF 不执行，
  //   会留下 hoverRaf 死锁，整个人拖不动——2026-12-10 查到。）
  let drag = null;

  const setDragLine = (on) => {
    if (on) {
      handle.style.setProperty('--h-line-w', '2px');
      handle.style.setProperty('--h-line-c', 'var(--blue, #a14427)');
    } else {
      handle.style.removeProperty('--h-line-w');
      handle.style.removeProperty('--h-line-c');
    }
  };

  const startDrag = (event) => {
    if (event.button !== 0 || drag) return;
    event.preventDefault();
    try { handle.setPointerCapture(event.pointerId); } catch {}
    drag = { id: event.pointerId, base: currentSideWidth(), startX: event.clientX };
    frame.classList.add('dragging');
    setDragLine(true);
    showWidthChip(event.clientX, event.clientY - 22, drag.base);
  };

  const moveDrag = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const raw = drag.base + (event.clientX - drag.startX);
    const width = applySideWidth(raw < SIDE_COLLAPSE ? SIDE_MIN : raw);
    showWidthChip(event.clientX, event.clientY - 22, width);
  };

  const endDrag = (event) => {
    if (!drag) return;
    if (event && event.pointerId !== drag.id) return;
    if (event && typeof event.clientX === 'number') moveDrag(event);
    try { if (handle.hasPointerCapture(drag.id)) handle.releasePointerCapture(drag.id); } catch {}
    drag = null;
    frame.classList.remove('dragging');
    setDragLine(false);
    hideWidthChip();
    saveSideWidth(currentSideWidth());
  };

  // 只让 20px 的手柄起拖。以前还在侧栏内侧 28px 兜底，结果点会话行的 ⋯ 或右半边
  // 会被当成拖拽，菜单打不开、会话也切不过去；手柄本身加宽就够了。
  handle.addEventListener('pointerdown', startDrag);

  document.addEventListener('pointermove', (event) => {
    if (drag) moveDrag(event);
  }, { passive: true });

  document.addEventListener('pointerup', endDrag);
  document.addEventListener('pointercancel', endDrag);

  handle.addEventListener('dblclick', () => {
    const width = applySideWidth(SIDE_DEFAULT);
    saveSideWidth(width);
    toast(`侧栏宽度复位到 ${width}px`);
  });

  handle.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.shiftKey ? 32 : 16;
    const width = applySideWidth(currentSideWidth() + (event.key === 'ArrowRight' ? step : -step));
    saveSideWidth(width);
  });

  const narrow = () => frame.classList.toggle('narrow', window.innerWidth <= 768);
  narrow();
  window.addEventListener('resize', narrow);
}

setInterval(() => {
  if (document.hidden) return;
  if (currentSession && !streaming) loadRunPanel().catch(() => {});
}, 5000);

setInterval(async () => {
  if (document.hidden) return;
  try {
    // 只问这个委员的状态，别每 15 秒把全量 state（含所有 MCP 配置）拉一遍。
    const next = await api(`/api/members/${memberId}/status`);
    if (!member) return;
    // 状态没变就别动两行区：否则每 15 秒把「执行 grep… · 12s」冲成「运行中」，
    // 而这正是刷新后替上看实时流时唯一能看到的东西。
    if (next.status === member.status) return;
    member.status = next.status;
    if (!streaming) setStatus(next.status === 'running' ? 'run' : 'idle', next.status === 'running' ? '运行中' : '空闲');
  } catch {}
}, 15000);

initResizer();

// 快捷键：Esc 停止、Ctrl/Cmd+K 新会话、Ctrl/Cmd+/ 聚焦输入。
// 触屏设备不显示这些提示，但按键仍然可用。
document.addEventListener('keydown', (event) => {
  const lightbox = document.querySelector('.lightbox');
  if (event.key === 'Escape' && lightbox) {
    event.preventDefault();
    lightbox.remove();
    return;
  }
  const modal = document.querySelector('.modal');
  if (event.key === 'Escape' && modal) {
    event.preventDefault();
    if (modal === contextModal) closeContextModal();
    else modal.remove();
    return;
  }
  if (event.key === 'Escape' && modelMenuOpen) {
    event.preventDefault();
    closeModelMenu();
    return;
  }
  // 侧栏抽屉开着时 Esc 是「关抽屉」，不是「停这一轮」：上面那个监听器已经处理，
  // 这里必须让路（同在 document 上，stopPropagation 拦不住同级监听器，只能自己判断）。
  if (event.key === 'Escape' && $('side')?.classList.contains('drawer')) return;
  if (event.key === 'Escape' && turnRunning()) {
    event.preventDefault();
    stopTurn();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    createSession();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key === '/') {
    event.preventDefault();
    $('input')?.focus();
  }
});

function openLightbox(src, alt = '') {
  if (!src) return;
  const mask = el('div', 'lightbox');
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', '图片预览');
  const img = document.createElement('img');
  img.src = src;
  img.alt = alt || '图片预览';
  const close = el('button', 'lightbox-close', '×');
  close.title = '关闭';
  close.setAttribute('aria-label', '关闭预览');
  close.onclick = () => mask.remove();
  mask.onclick = (event) => { if (event.target === mask || event.target === close) mask.remove(); };
  mask.append(img, close);
  document.body.append(mask);
}

// 消息图、附件缩略图点开看原图。
document.addEventListener('click', (event) => {
  const img = event.target?.closest?.('img.msg-img, .u-att img, .att-chip.is-image img');
  if (!img || !img.src) return;
  openLightbox(img.src, img.alt);
});

// 代码块复制：事件挂在 document 上，流式重绘 innerHTML 后按钮依然有效。
document.addEventListener('click', async (event) => {
  const button = event.target?.closest?.('.code-copy');
  if (!button) return;
  const code = button.closest('.code-block')?.querySelector('pre code')?.textContent ?? '';
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
    button.textContent = '已复制';
    setTimeout(() => { button.textContent = '复制代码'; }, 1200);
  } catch {
    toast('复制失败');
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (baseTitle) document.title = baseTitle;
  if (currentSession?.unread) markSessionRead(currentSession.id);
});

/* ---------------- 全局实时通道（含刷新后接上正在跑的轮次） ---------------- */
const refreshShell = debounce(() => { if (!document.hidden) load({ transcript: false }).catch(() => {}); }, 400);

function ensurePassiveLive() {
  if (live) return;
  const box = $('transcript');
  if (!box) return;
  box.querySelector('.empty-note')?.remove();
  const turn = el('div', 'turn');
  const steps = el('div', 'steps');
  const body = el('div', 'a-body');
  turn.append(steps, body);
  box.append(turn);
  live = { sessionId: currentSession?.id ?? '', turn, steps, body, calls: new Map(), thinkNode: null, thinkingText: '', thinkingSummary: '' };
  live.body.hidden = true;
  // 等首字的时候不再放「运行中，等待模型…」占位。
  turn.hidden = true;
  // 刷新/断线后接上的轮次也是「在跑」：发送键要变成停止入口（turnRunning() 看 live）。
  updateBusy();
}

function onTurn(message) {
  if (!message || !member) return;
  if (message.type === 'state') { refreshShell(); return; }
  if (message.type === 'live_status') {
    const next = message.state === 'up' ? 'up' : 'down';
    if (next !== liveState.conn) {
      const prev = liveState.conn;
      liveState.conn = next;
      paintUsage();
      if (next === 'down') toast('与面板的连接断了，正在自动重连…');
      else if (prev === 'down') toast('连接已恢复，未收到的事件已按序号补齐');
    }
    return;
  }
  if (message.type !== 'turn') return;
  if (message.memberId !== member.id) return;
  if (!currentSession || message.sessionId !== currentSession.id) return;
  // 自己发的那一轮走 POST 流，别重复渲染；旁观与刷新后才用全局流。
  if (streaming) return;
  const event = message.event ?? {};
  // 断线重连/回放可能把已经处理过的事件再发一遍：按 seq 去重，避免重复渲染工具行/重复记账。
  const prevSeq = seqOf(message.sessionId);
  if (Number.isInteger(event.seq) && event.seq <= prevSeq) return;
  if (Number.isInteger(event.seq)) noteSeq(message.sessionId, event.seq);
  ensurePassiveLive();
  handle(event);
  if (event.type === 'done') {
    streaming = false;
    live = null;
    updateBusy();
    // handle(done) 已经更新了本轮/会话用量并切回空闲；这里只把记录重新对齐（renderTranscript 会按记录重算累计，不重复记账）
    load({ transcript: true }).catch(() => {});
  }
}

// 先 load 再连：SSE 一连上服务端就补发当前正在跑的那一轮，那时 member 还是 null 的话
// 这条补发会被 onTurn 开头的守卫挡掉，刷新后实时区就空着了。
load({ toBottom: true })
  .catch((error) => { $('transcript').append(el('div', 'empty-note', `加载失败：${error.message}`)); })
  .finally(() => connectLive(onTurn, { memberId, sessionId: currentSession?.id ?? '', getAfterSeq: () => seqOf(currentSession?.id) }));
