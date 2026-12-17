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
let pinned = false;
let lastSent = null;
let baseTitle = '';
const PLAN_KEY = `my-agent:plan-mode:${memberId}`;
let planMode = false;
let researchStage = 'research';
let researchStageBusy = false;
try { planMode = localStorage.getItem(PLAN_KEY) === '1'; } catch { /* 隐私模式 */ }
const PERMISSION_LABELS = { restricted: '受限', user: '用户权限', admin: '管理员权限', central: '中央' };
function researchPlanningAllowed() { return member?.kind === 'dispatched'; }
function permissionLabelOf(m) {
  if (!m) return '';
  return m.kind === 'central' ? '中央委员' : `特派委员 · ${PERMISSION_LABELS[m.permissionLevel] ?? '受限'}`;
}
function syncResearchStageFromSession() {
  const phase = currentSession?.researchPlan?.phase === 'planning' ? 'planning' : 'research';
  researchStage = phase;
}
let composerKey = '';
// 运行中队列：steer（下一轮请求前注入）与 followup（这一轮结束后执行）
let queueItems = [];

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
      outboxDrop(pending.id);
      sendNotice(verdict.via === 'running'
        ? '上一次那条消息其实已经发出去了（这一轮还在跑），跑完会出现在下面的记录里。'
        : '上一次那条消息其实已经发出去了（刷新前就发成功了），下面是已保存的对话。');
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

async function load({ transcript = true, state: refreshState = true } = {}) {
  closeCommandMenu();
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
  if (!streaming && !live) setStatus(member.status === 'running' ? 'run' : 'idle', member.status === 'running' ? '运行中' : '空闲');
  // 轮次结束时只刷新外壳；重画 transcript 会把已展开的工具步骤折回去并闪一下。
  if (transcript) renderTranscript();
}

/* ---------------- 侧栏 ---------------- */

function renderSide() {
  const side = $('side');
  const oldList = side.querySelector('.side-list');
  const oldScroll = oldList ? oldList.scrollTop : 0;
  side.innerHTML = '';

  const top = el('div', 'side-top');
  top.append(el('div', 'mark', member.name.slice(0, 1)));
  const who = el('div', 'who');
  const envInfo = member.executionEnvironment;
  const envLabel = member.kind === 'dispatched'
    ? ` · ${envInfo?.mode === 'elevated' ? (envInfo.state === 'running' ? '提升环境已启动' : '提升环境未启动') : (envInfo?.state === 'ready' ? '执行环境就绪' : '执行环境')}`
    : '';
  who.append(el('div', 'n', member.name), el('div', 'm', `${permissionLabelOf(member)} · ${member.model.model}${envLabel}`));
  if (member.tagline) who.append(el('div', 'm tag', member.tagline));
  top.append(who);
  side.append(top);

  const fresh = el('button', 'side-new', '＋ 新会话');
  fresh.onclick = createSession;
  side.append(fresh, el('div', 'side-label', '会话'));

  const list = el('div', 'side-list');
  if (!member.sessions.length) list.append(el('div', 'empty-note', '还没有会话；发第一条消息会自动建一个'));
  const ordered = [...member.sessions].sort((a, b) => ((a.archived ? 1 : 0) - (b.archived ? 1 : 0))
    || (b.running ? 1 : 0) - (a.running ? 1 : 0)
    || String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)));
  for (const session of ordered) {
    const row = el('button', `side-item${currentSession?.id === session.id ? ' on' : ''}${session.archived ? ' archived' : ''}`);
    row.dataset.sid = session.id;
    row.append(el('span', 't', session.title));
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
      renderTranscript();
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
  const here = el('span', 'crumb now', `${member.name} · ${currentSession?.title ?? '未选会话'}`);
  here.title = here.textContent;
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

  ensureLiveStrip();
  paintLivePanel();
}

/* 状态行：启动中 / 连接 MCP / 等模型 / 执行工具 / 空闲。
   数据来自 mcp_ready、first_token、tool_call、done 四个事件。 */
/* 状态事件只负责两件事：一是记住当前阶段（决定工具/思考要不要出现），
   二是把「有话要说」的那几条写成提示行。常规态不写——那样每小时都会有人看一遍
   「等模型」，而真正该看得见的是「压缩历史」「MCP 连不上」。 */
function setStatus(phase, text, opts = {}) {
  const value = text || (phase === 'idle' ? '空闲' : '运行中');
  if (phase === 'run' && liveState.phase !== 'run') {
    liveState.turnStartedAt = Date.now();
    liveState.tools = [];
    liveState.thinking = '';
    liveState.turnUsage = newUsage();
    liveState.note = '';
    liveState.noteBad = false;
    // 新的一轮旁白 seq 从 1 重新开始，旧的记录不能拦住新句子。
    liveState.saySeq = 0;
    liveState.activity = '';
  }
  if (phase !== 'run') liveState.tool = null;
  liveState.phase = phase;
  liveState.text = value;
  // 阶段提示不再占顶部那片区域：坏消息用 toast 说一次，常规态不打扰。
  if (opts.note && phase === 'bad') {
    try { toast(value); } catch { /* 页面未就绪时就算了 */ }
  }
  if (opts.note) {
    liveState.note = value;
    liveState.noteBad = phase === 'bad';
  }
  ensureLiveTicker();
  paintLivePanel();
}

/* header 下方那条实时区：上面是工具流（滚动），中间是思考（可展开），下面两行状态。
   两行分别是：在干什么（+本轮已用多久）、正在/刚跑的工具。
   用量只留输入卡下方那一处（.cusage）：同一读数放两处，人会不知道该信哪个。
   读数全部来自已有事件（status / tool_call / tool_result / thinking / done），不另发请求。 */
function newUsage() {
  return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0, reasoning_tokens: 0, steps: 0 };
}

function addUsageTo(total, usage) {
  if (!usage || typeof usage !== 'object') return;
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  total.prompt_tokens += n(usage.prompt_tokens);
  total.completion_tokens += n(usage.completion_tokens);
  total.total_tokens += n(usage.total_tokens);
  total.cached_tokens += n(usage.prompt_tokens_details?.cached_tokens ?? usage.cached_tokens);
  total.reasoning_tokens += n(usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens);
  total.steps += 1;
  return total;
}

const liveState = {
  phase: 'idle',
  text: '空闲',
  say: '',         // 旁白：小模型写的人话，三句；刷新后从最近一条回复里接上
  note: '',        // 提示行：只装阶段/异常（压缩、隧道、步数、MCP）
  noteBad: false,
  turnStartedAt: 0,
  tool: null,      // { name, startedAt }
  activity: '',    // 来自真实 Tool Event 的人话活动（不是模型生成的旁白）
  lastTool: null,  // { name, status, ms, bytes }
  usage: null,     // 最后一轮「最后一步」的 usage（算上下文占用用）
  turnUsage: newUsage(),    // 当前这一轮的累计用量
  usageTotal: null,         // 最近一轮的累计总量（整个一轮的花销）
  sessionUsage: null,       // 本会话累计（对话框下方那行显示它）
  tools: [],       // 当前这一轮的工具流水：{ name, arg, status, startedAt, ms, bytes }
  thinking: '',    // 当前这一轮的思考原文（实时区只取尾巴几行）
  timer: null,
};

/* 实时区的骨架只建一次：.live 在 member.html 里，renderHead 每次重建头部不会碰它。 */
function ensureLiveStrip() {
  const strip = $('live');
  if (!strip) return null;
  if (strip.dataset.ready === '1') return strip;
  strip.innerHTML = '';

  // 顶部只留三行旁白（2026-12-13 委员长要求）：工具流水与状态提示不占这片区域。
  const say = el('div', 'live-say');
  say.id = 'liveSay';

  strip.append(say);
  strip.dataset.ready = '1';
  return strip;
}

function fmtSecs(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}m${String(s).padStart(2, '0')}s`;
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
  running: '跑着',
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

/* 上下文与窗口：给了 usage（一般只给最后一步）就算占用，窗口数来自 /api/models。 */
function contextInfo(usage) {
  const prompt = Number(usage?.prompt_tokens ?? 0);
  const info = state?.models?.providers?.[member?.model?.provider]?.modelInfo?.[member?.model?.model];
  const window = Number(info?.contextWindow ?? 0);
  if (!(window > 0) || !(prompt > 0)) return null;
  const pct = (prompt / window) * 100;
  return { prompt, window, pct: pct < 1 ? pct.toFixed(2) : pct.toFixed(1) };
}

/* 对话框下方那行用量：全部用汉字说明，字段顺序固定，缺的用「—」占位，
   这样每行长一样、扫一眼就知道动的是哪个数。会话累计与单轮花销是两个问题，
   分开写（「本轮」「旁白」）。数字单位仍用 k/M，因为 128.0k token 比 128000 好认。 */
/* 用量行拆成带颜色的片段（2026-12-13 委员长要求：不同信息不同颜色）。
   间隔号单独画成弱色，别让整行一个颜色糊在一起。 */
/**
 * 输入卡下面那一行：只留三个有用读数（本会话总量 / 本轮 / 上下文占用）。
 * 输入、输出、推理、缓存命中、步数、自动压缩说明都放进 title——需要时悬停就能看到，
 * 平时不占视线。以前这行堆到 6–8 段，读起来像日志。
 */
function usageParts(total, lastUsage, extra = {}) {
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const has = total && n(total.total_tokens) > 0;
  const ctx = contextInfo(lastUsage);
  const parts = [];
  parts.push({ k: 'all', t: has ? `本会话 ${fmtTokens(n(total.total_tokens))}` : '还没有用量' });
  const turn = extra.turn;
  if (turn && n(turn.total_tokens) > 0) parts.push({ k: 'turn', t: `本轮 ${fmtTokens(n(turn.total_tokens))}` });
  if (ctx) {
    const pct = Number(ctx.pct);
    const state = Number.isFinite(pct) && pct >= 75 ? ' bad' : Number.isFinite(pct) && pct >= 50 ? ' warn' : '';
    parts.push({ k: 'ctx', cls: state, t: `上下文 ${ctx.pct}%／${fmtTokens(ctx.window)}` });
  }
  return parts;
}

function paintUsage() {
  const node = $('cusage');
  if (!node) return;
  const total = liveState.sessionUsage;
  const running = liveState.phase === 'run';
  const parts = usageParts(total, liveState.usage, {
    turn: running ? liveState.turnUsage : liveState.usageTotal,
  });
  node.innerHTML = '';
  for (const [index, part] of parts.entries()) {
    if (index > 0) node.append(document.createTextNode('·'));
    node.append(el('span', `u u-${part.k}${part.cls ?? ''}`, part.t));
  }
  node.classList.toggle('on', Boolean(total && Number(total.total_tokens) > 0));
  const ctx = contextInfo(liveState.usage);
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const detail = [];
  if (total && n(total.total_tokens) > 0) {
    detail.push(`本会话累计：输入 ${fmtTokens(total.prompt_tokens)}，输出 ${fmtTokens(total.completion_tokens)}，共 ${fmtTokens(total.total_tokens)} token`);
    detail.push(`缓存命中 ${n(total.prompt_tokens) > 0 ? `${((n(total.cached_tokens) / n(total.prompt_tokens)) * 100).toFixed(1)}%（${fmtTokens(total.cached_tokens)} token 直接命中）` : '—'}`);
    if (n(total.reasoning_tokens) > 0) detail.push(`推理 ${fmtTokens(total.reasoning_tokens)} token`);
  } else {
    detail.push('本会话还没有用量读数');
  }
  const turn = running ? liveState.turnUsage : liveState.usageTotal;
  if (turn && n(turn.total_tokens) > 0) detail.push(`这一轮：输入 ${fmtTokens(turn.prompt_tokens)}，输出 ${fmtTokens(turn.completion_tokens)}，共 ${fmtTokens(turn.total_tokens)} token`);
  if (ctx) detail.push(`当前上下文 ${ctx.prompt} / ${ctx.window} token（${ctx.pct}%）`);
  detail.push('上下文到模型窗口的 75% 会自动压缩历史（原文备份在会话目录）');
  node.title = detail.join('\n');
}

/* 实时区一次画完：旁白（常驻三行）→ 工具流水（滚动）→ 提示行。
   思考不在这一片：它在回复自己那一段的最下面（stepsBlock 已把它放最后），
   这是 2026-12-13 委员长点出来的——同一段思考出现在两处只会让人多确认一次。 */
function paintLivePanel() {
  const strip = ensureLiveStrip();
  if (!strip) return;

  // 旁白是三行固定视口（内容可以更长，自己滚）：只有每一小轮总结一次，
  // 所以一段话可能比三行长。滚动条只在用户真往上翻了才停手，否则跟着最新一句走。
  const say = $('liveSay');
  if (say) {
    // 旁白换段不空行：模型可能回两个换行，这里统一压成一个。
    const sourceText = liveState.activity || liveState.say || liveState.text || '';
    const text = String(sourceText).replace(/\r\n?/g, '\n').replace(/\n\s*\n+/g, '\n').trim();
    const atBottom = say.scrollHeight - say.scrollTop - say.clientHeight < 24;
    if (say.textContent !== text) {
      say.textContent = text;
      say.scrollTop = say.scrollHeight;
    } else if (atBottom) {
      say.scrollTop = say.scrollHeight;
    }
  }

  paintUsage();
}

/* 运行中每秒刷一次：时长要一直走，事件只在换阶段时来。 */
function ensureLiveTicker() {
  if (liveState.timer) return;
  liveState.timer = setInterval(() => {
    if (liveState.phase === 'run') paintLivePanel();
  }, 1000);
}

/* ---------------- 过程条目 ---------------- */

/* my-workshop 回执：不丢进 pre 里让人自己读 JSON，做成一张卡（状态、逐步、用量、产物、验收）。
   数据只来自这一次工具结果，不额外轮询；面板链接由 MY_AGENT_WORKSHOP_URL 配置，没配就不显示。 */
function copyText(value, label) {
  const text = String(value ?? '');
  if (!text) return;
  const done = () => toast(`${label ?? '已复制'}`);
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(done, () => toast('复制失败'));
    return;
  }
  toast('这个浏览器不支持剪贴板');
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

function thinkRow(text, { open = false } = {}) {
  const wrap = el('details', 'step think');
  // 默认收起：普通阅读先看结论。想看推理过程再点开（全文都在，不删）。
  wrap.open = open;
  const summary = el('summary');
  summary.append(el('span', 'caret', '▶'), el('span', 'name', '思考'));
  const body = String(text ?? '');
  if (body.trim()) summary.append(el('span', 'arg', `${body.trim().length} 字`));
  wrap.append(summary, el('div', 'think-body', body));
  return wrap;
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
  const cards = [];   // 画成卡的结果放到过程外面：那是这次的主要结果，默认就该看见
  let anyFailure = false;
  for (const step of steps) {
    // 思考統一放到最后（2026-12-13 委员长习惯：上面滚工具，下面看思考）。
    // 以前是按到达顺序插：思考往往在工具之前，就把它顶到上面了。
    if (step.kind === 'thinking') { thinking.push(step.text ?? ''); continue; }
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
  if (thinking.length) wrap.append(thinkRow(thinking.join('')));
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
    wrap.append(row);
    if (item.at) wrap.append(metaRow(item));
    return wrap;
  }
  // 顺序按发生时间排：工具 → 思考 → 正文（2026-12-13 委员长改定）。
  // 之前是「先回答、后过程」（2026-12-12），读起来是先看结论再回头看过程，
  // 思考夹在正文和元信息之间，两边都不好找；现在过程在上、正文在下，与真实先后一致。
  if (Array.isArray(item.steps) && item.steps.length) wrap.append(stepsBlock(item.steps));
  const body = el('div', 'a-body');
  body.innerHTML = renderMarkdown(item.text ?? '');
  wrap.append(body);
  // 主要产物入口：正文下面一行路径（点一下复制），不用先展开工具过程去找
  if (Array.isArray(item.steps) && item.steps.length) {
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
  wrap.append(metaRow(item, ctx));
  return wrap;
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
  const ctxInfo = contextInfo(item.usage);
  if (ctxInfo) bits.push(`上下文 ${ctxInfo.pct}%`);
  if (Number.isFinite(item.firstTokenMs)) bits.push(`首字 ${(item.firstTokenMs / 1000).toFixed(1)}s`);
  if (bits.length) meta.append(el('span', 'a-usage', bits.join(' · ')));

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

let renderSeq = 0;
async function renderTranscript() {
  const mine = ++renderSeq;
  const box = $('transcript');
  // 重渲染会清空 DOM，滚动位置必须自己保存：用户停在底部才跟到底，
  // 正在往上翻就恢复原比例，不把他的视线拽走（2026-12-12 用户要求）。
  const scrollBox = $('scroll');
  const prevRatio = scrollBox.scrollHeight > 0 ? scrollBox.scrollTop / scrollBox.scrollHeight : 0;
  const wasBottom = pinned;
  box.innerHTML = '';
  live = null;
  if (!currentSession) {
    box.append(el('div', 'empty-note', '还没有会话。直接在下面说第一句话，会话会自动建好。'));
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
    if (!data.transcript.length) box.append(el('div', 'empty-note', `和${member.name}的第一轮对话，从下面输入框开始。`));
    let lastUser = null;
    for (const [index, item] of data.transcript.entries()) {
      if (item.role === 'user') lastUser = item;
      const canRetry = lastUser && (String(lastUser.text ?? '').trim() !== '' || (lastUser.attachments?.length ?? 0) > 0);
      const retry = item.role === 'assistant' && canRetry
        ? () => sendTurn({ text: lastUser.text, attachments: lastUser.attachments, mode: planMode ? 'research_plan' : '', researchStage })
        : null;
      // 单条渲染失败不能把整段对话吞掉：画一条说明，其余照常显示。
      try {
        box.append(renderTurn(item, { retry }));
      } catch (error) {
        console.error('这一条渲染失败', error);
        box.append(el('div', 'gap-note', `这一条没能渲染出来（数据可能不完整）：${error?.message ?? error}`));
      }
      // 刷新后如果某条用户消息后面没有回答（面板/内核中途重启、轮次被中断），别留一片空白：
      // 说清这一轮没留下回答。正在跑的最后一条由实时区占位，不重复提示。
      if (item.role === 'user') {
        const next = data.transcript[index + 1];
        if (!next || next.role !== 'assistant') {
          const isLast = index === data.transcript.length - 1;
          if (!(isLast && currentSession?.running)) {
            box.append(el('div', 'gap-note', '这一轮没有留下回答（面板或内核中途重启/中断）'));
          }
        }
      }
    }
    if (wasBottom) {
      scrollToBottom();
      setTimeout(scrollToBottom, 120);
    } else {
      scrollBox.scrollTop = prevRatio * scrollBox.scrollHeight;
    }
    // 默认不替人往下滚：停在原处，右下角箭头提示还有新内容
    $('tobottom')?.classList.toggle('on', !nearBottom());
    // 从 transcript 还原用量（刷新后也认账）：本会话累计 + 最后一轮的最后一步（算上下文）。
    liveState.sessionUsage = data.transcript.reduce((sum, item) => (
      item.role === 'assistant' ? mergeUsage(sum, item.usageTotal ?? item.usage) : sum
    ), newUsage());
    // 最后一轮可能是失败/停止（没有 usage）：上下文读数退回最近一条真的有读数的回复，
    // 否则整行到下一次成功之前都是空的。
    const assistants = data.transcript.filter((item) => item.role === 'assistant');
    const withUsage = [...assistants].reverse().find((item) => item.usage);
    const withTotal = [...assistants].reverse().find((item) => item.usageTotal ?? item.usage);
    liveState.usage = withUsage?.usage ?? null;
    liveState.usageTotal = withTotal?.usageTotal ?? withTotal?.usage ?? null;
    // 旁白也要能还原：刷新后仍然是上一句人话，花费另行累进。
    const said = [...assistants].reverse().find((item) => typeof item.narration === 'string' && item.narration.trim() !== '');
    liveState.say = said?.narration ?? '';
    liveState.saySeq = 0;
    paintLivePanel();
    // 刷新后接上正在跑的轮次：不等事件，先把实时区建出来（内核可能在等首字，几十秒没事件）。
    if (!streaming && !live && currentSession?.running) ensurePassiveLive();
  } catch (error) {
    box.append(el('div', 'empty-note', `读取会话失败：${error.message}`));
  }
}

/* ---------------- 滚动：只有停在底部时才跟随 ---------------- */

function nearBottom() {
  const scroll = $('scroll');
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 80;
}

function scrollToBottom() {
  const scroll = $('scroll');
  const jump = () => { scroll.scrollTop = scroll.scrollHeight; };
  jump();
  // 内容高度是异步变化的（字体、图片、输入卡自动增高、流式追加）：
  // 同步滚一次之后，在接下来两帧再补齐，避免「滚到底差一截」。
  requestAnimationFrame(() => {
    jump();
    requestAnimationFrame(jump);
  });
  pinned = true;
  $('tobottom').classList.remove('on');
}

// 内容或输入卡变高时，只要还停在底部就重新贴底。
// 覆盖：切换会话后字体加载、流式长文本、输入框多行自动增高。
function watchHeights() {
  if (typeof ResizeObserver !== 'function') return;
  const ro = new ResizeObserver(() => {
    if (pinned) scrollToBottom();
  });
  ro.observe($('transcript'));
  ro.observe(document.querySelector('.composer'));
  // 实时区只在运行时出现（2026-12-13）：它一收一放，上面那块高度就变，
  // 贴底的人得跟着重贴底，否则底部会空出一条。观察的是元素尺寸，不是特性开关。
  const strip = $('live');
  if (strip) ro.observe(strip);
}

function follow() {
  if (pinned) scrollToBottom();
  else $('tobottom').classList.add('on');
}

/* ---------------- 输入区 ---------------- */

function composerSignature() {
  return JSON.stringify({
    provider: member.model.provider,
    model: member.model.model,
    thinking: member.model.thinkingLevel ?? '',
    catalog: Object.entries(state?.models?.providers ?? {})
      .map(([key, item]) => `${key}:${(item.models ?? []).join('|')}`).join(','),
  });
}

function renderComposer() {
  composerKey = composerSignature();
  const left = $('cbarLeft');
  const right = $('cbarRight');
  left.innerHTML = '';
  right.innerHTML = '';

  // 输入卡里只放一个发送键。模型、类型这些是设置，不属于说话的地方——
  // 原来这里塞了 provider 下拉、model 下拉、类型按钮、图片按钮，像个后台表单。
  // 左下角：圆形「＋」，紧挨着模型下拉（委员长要求把模型选择放这儿）
  const attach = el('button', 'attach', '＋');
  attach.title = '添加文件或图片（也可以直接粘贴）';
  attach.setAttribute('aria-label', '添加文件或图片');
  attach.onclick = () => pickImage();
  // 左侧：加号、思考档位、模型选择；右侧：规划开关、发送键。
  left.append(attach);
  const thinking = renderThinkingPick();
  if (thinking) left.append(thinking);
  left.append(renderModelPick());

  const primary = el('button', 'send');
  primary.id = 'primary';
  primary.onclick = () => { if (streaming) stopTurn(); else sendTurn(); };
  // 运行中：发送键仍是停止；另外给两个明确的动作，手机上没有 Alt 键也能用。
  if (streaming) {
    const steer = el('button', 'pill queue-add', '追加指令');
    steer.title = '在当前工具结束后、下一次模型请求前注入';
    steer.onclick = () => queueTurn('steer');
    const followup = el('button', 'pill queue-add', '排到下一轮');
    followup.title = '这一轮结束后自动作为新任务执行';
    followup.onclick = () => queueTurn('followup');
    right.append(steer, followup);
  }
  // 研究规划是特派委员专属模式；入口只在特派委员界面显示。
  const planToggle = renderPlanToggle();
  if (planToggle) right.append(planToggle);
  right.append(primary);
  // 重建发送键后要把图标/禁用状态一起同步；只调 syncSendState 会在运行中显示成箭头。
  updateBusy();
}

function renderPlanToggle() {
  if (!researchPlanningAllowed()) return null;
  const wrap = el('span', 'plan-controls');
  const button = el('button', `pill plan-toggle${planMode ? ' on' : ''}`, planMode ? '研究规划中' : '研究规划');
  button.id = 'planToggle';
  button.type = 'button';
  button.title = planMode
    ? '研究规划（特派委员专属）：只研究与规划，不修改项目、不执行命令；点一下退出'
    : '研究规划（特派委员专属）：先研究再做计划；不会实际修改项目或执行命令';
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
    ? '研究规划（特派委员专属）：只研究与规划，不修改项目、不执行命令；点一下退出'
    : '研究规划（特派委员专属）：先研究再做计划；不会实际修改项目或执行命令';
  updateBusy();
}

function togglePlanMode() {
  if (!researchPlanningAllowed()) return toast('研究规划是特派委员专属模式，中央委员没有这个模式');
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
function thinkingLevels() {
  const provider = state?.models?.providers?.[member.model.provider];
  const info = provider?.modelInfo?.[member.model.model];
  if (!info?.reasoning) return [];
  const map = info.thinkingLevelMap ?? {};
  return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    .filter((key) => map[key] !== null && map[key] !== undefined)
    .map((key) => ({ key, label: THINKING_LABELS[key] ?? key }));
}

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
  const auto = el('option', '', '默认');
  auto.value = '';
  select.append(auto);
  for (const level of levels) {
    const option = el('option', '', level.label);
    option.value = level.key;
    select.append(option);
  }
  select.value = member.model.thinkingLevel ?? '';
  select.onchange = () => saveThinkingLevel(select.value);
  return select;
}

/* 模型切换：提供商 + 模型两个下拉，放在输入框左下角加号右边 */
function renderModelPick() {
  const wrap = el('div', 'model-picker');

  const provider = el('select', 'select model-provider');
  provider.title = '提供商';
  for (const [key, info] of Object.entries(state.models.providers)) {
    const option = el('option', '', info.displayName || key);
    option.value = key;
    provider.append(option);
  }
  const preferred = member.model.provider;
  provider.value = state.models.providers[preferred] ? preferred : (Object.keys(state.models.providers)[0] ?? '');

  const model = el('select', 'select model-name');
  model.title = '模型';
  const fill = () => {
    model.innerHTML = '';
    const ids = state.models.providers[provider.value]?.models ?? [];
    for (const id of ids) {
      const option = el('option', '', id);
      option.value = id;
      model.append(option);
    }
    // 换 provider 后原模型通常不在新列表里：落到第一个，别留下空值去保存。
    model.value = ids.includes(member.model.model) ? member.model.model : (ids[0] ?? '');
  };
  provider.onchange = () => { fill(); if (model.value) saveModel(provider.value, model.value); };
  model.onchange = () => { if (model.value) saveModel(provider.value, model.value); };
  fill();

  wrap.append(provider, model);
  return wrap;
}

async function saveModel(provider, model) {
  try {
    await api(`/api/members/${member.id}/model`, { method: 'POST', body: JSON.stringify({ provider, model }) });
    member.model = { provider, model };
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
  if (streaming) { primary.disabled = false; return; }
  primary.disabled = input.value.trim() === '' && pendingAttachments.length === 0;
}

function updateBusy() {
  const primary = $('primary');
  const input = $('input');
  if (primary) {
    primary.innerHTML = '';
    primary.append(streaming ? iconStop() : iconArrow());
    primary.title = streaming ? '停止' : (COARSE_POINTER ? '发送' : '发送（Enter）');
    primary.setAttribute('aria-label', streaming ? '停止' : '发送');
    // 没有会话也能直接发：sendTurn 会先自动建会话
    primary.disabled = streaming ? false : (($('input')?.value.trim() ?? '') === '' && pendingAttachments.length === 0);
    primary.classList.toggle('busy', streaming);
  }
  if (input) {
    // 运行中不再锁输入框：人可以先把下一句打好，等这一轮结束再发。
    input.disabled = false;
    input.placeholder = streaming ? '运行中：Enter 追加指令，Alt+Enter 排到下一轮…'
      : planMode ? `研究规划（${researchStage === 'planning' ? '规划阶段' : '研究阶段'}）：只研究/规划，不执行修改…` : '给委员发消息…';
  }
}

async function ensureSession() {
  if (currentSession) return currentSession;
  const data = await api(`/api/members/${member.id}/sessions`, { method: 'POST', body: '{}' });
  currentSession = data.session;
  setSessionInUrl(currentSession);
  await load({ state: false });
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
      try {
        const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/queue/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        queueItems = Array.isArray(out?.items) ? out.items : [];
        renderQueueRow();
        toast('已撤掉');
      } catch (error) { toast(`撤不掉：${error.message}`); }
    };
    chip.append(remove);
    row.append(chip);
  }
}

async function loadQueue() {
  if (!member || !currentSession) { queueItems = []; renderQueueRow(); return; }
  try {
    const out = await api(`/api/members/${member.id}/sessions/${currentSession.id}/queue`);
    queueItems = Array.isArray(out?.items) ? out.items : [];
  } catch { queueItems = []; }
  renderQueueRow();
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
  live = { turn, steps, body, calls: new Map(), thinkNode: null, thinkingText: '' };
  // 等首字期间先不占位（见 ensurePassiveLive 的说明）：有内容再显示这一轮
  turn.hidden = true;
  // 不替人往下滚：新内容在上方长大，右下角箭头提示还没看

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
    live = null;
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
// 实时区也会被 thinking / tool 事件高频驱动：限到 120ms 一次，不然每个 token 都重排一遍。
let lastStripPaint = 0;
function repaintStrip(force = false) {
  const now = Date.now();
  if (!force && now - lastStripPaint < 120) return;
  lastStripPaint = now;
  paintLivePanel();
}

function paintLive(text, force = false) {
  if (!live) return;
  revealLive();
  const now = Date.now();
  if (!force && now - lastPaint < 80) return;
  lastPaint = now;
  live.body.innerHTML = renderMarkdown(text);
  follow();
}

/** 这一轮开始有内容了才让它占位（等首字期间不显示空块）。 */
function revealLive() {
  if (live?.turn?.hidden) live.turn.hidden = false;
}

function handle(event) {
  if (!live) return;
  revealLive();
  if (event.type === 'thinking') {
    // 思考只往两处放：实时区（尾巴几行，看现在在想什么）+ 回复最下面那个可展开块（全文）。
    live.thinkingText += event.text ?? '';
    liveState.thinking = live.thinkingText;
    if (!live.thinkNode) {
      live.thinkNode = thinkRow(live.thinkingText);
      live.thinkNode.open = true;
      live.steps.append(live.thinkNode);
    } else {
      const bodyNode = live.thinkNode.querySelector('.think-body');
      bodyNode.textContent = live.thinkingText;
      bodyNode.scrollTop = bodyNode.scrollHeight;
      const first = live.thinkingText.split(NL).find((line) => line.trim()) ?? '';
      live.thinkNode.querySelector('.arg').textContent = first.length > 100 ? `${first.slice(0, 100)}…` : first;
    }
    repaintStrip();
    follow();
    return;
  }
  if (event.type === 'status') {
    if (event.phase === 'turn_start') setStatus('run', '启动中…');
    else if (event.phase === 'mcp_ready') {
      const failed = (event.servers ?? []).filter((item) => item.ok === false).length;
      const suffix = failed > 0 ? `，${failed}个失败` : '';
      if (failed > 0) setStatus('bad', `MCP 有 ${failed} 个没连上（${Math.round(event.ms)}ms）`, { note: true });
    }
    // 首字到了就不在「等模型」了：之前一直写着「等模型（首字 4.8s）」，
    // 实际上已经在出字，看的人会以为卡在请求上。
  // 思考在不在「等模型」不再提示（用户 2026-12-13：首字耗时这条删掉）。
    else if (event.phase === 'plan_mode') setStatus('run', `研究规划（${event.stage === 'planning' ? '规划阶段' : '研究阶段'}，已挡掉 ${event.blockedTools ?? 0} 个修改/执行工具）`, { note: true });
    else if (event.phase === 'step_start') setStatus('run', `等模型（第 ${event.step} 步）`);
    else if (event.phase === 'step_end') {
      // 每一步回来都有 usage：累进本轮总额，实时区第3行就是在跑的数字。
      if (event.usage) {
        addUsageTo(liveState.turnUsage, event.usage);
        liveState.usage = event.usage;
        repaintStrip(true);
      }
      setStatus('run', '等模型…');
    }
    else if (event.phase === 'mcp_failed') setStatus('bad', `MCP ${event.server} 连不上`, { note: true });
    else if (event.phase === 'mcp_tool_conflict') setStatus('bad', `工具有重名，${event.server} 的那个没挂上`, { note: true });
    // 手机本地模型要 adb 隧道：通了不提示（用户 2026-12-13 要求去掉这条噪声），断了才说。
    else if (event.phase === 'tunnel' && !event.ok) {
      setStatus('bad', `手机隧道不通（${event.error ?? '未知'}）`, { note: true });
    }
    // 长对话会触发历史压缩：以前面板上完全看不到，只感觉「突然慢了一下」。
    else if (event.phase === 'compacting') setStatus('run', `压缩历史…（${event.olderMessages ?? 0} 条，${fmtBytes(event.bytesBefore)}）`, { note: true });
    else if (event.phase === 'compacted') setStatus('run', `已压缩历史（${fmtBytes(event.bytesBefore)} → ${fmtBytes(event.bytesAfter)}）`, { note: true });
    else if (event.phase === 'step_limit') setStatus('bad', `跑满 ${event.maxSteps ?? ''} 步还没交回正文`, { note: true });
    return;
  }
  if (event.type === 'text' && typeof event.text === 'string') {
    paintLive(event.text);
    return;
  }
  if (event.type === 'narrate') {
    // 旁白：小模型写的人话。收到就上屏；晚到的旧句子不覆盖新句子（seq 由服务端给）。
    const seq = Number(event.seq ?? 0);
    if (typeof event.text === 'string' && event.text.trim() !== '' && seq >= (liveState.saySeq ?? 0)) {
      liveState.say = event.text.trim();
      liveState.saySeq = seq;
    }
    repaintStrip(true);
    return;
  }
  if (event.type === 'tool_call') {
    const row = stepRow({ tool: event.tool, input: event.input }, null);
    row.dataset.call = event.callId;
    live.calls.set(event.callId, { step: { tool: event.tool, input: event.input }, row });
    // 这一步是在调工具：正文区里的「过程性发言」清掉，别让人以为这是最终回答。
    // 真正的正文要等不再调用工具、模型交回最后一段时才出现。
    live.body.innerHTML = '';
    // 思考固定在工具调用之下：后来的工具行插到思考块前面
    if (live.thinkNode && live.thinkNode.parentNode === live.steps) live.steps.insertBefore(row, live.thinkNode);
    else live.steps.append(row);
    // 工具流水：实时区上方滚动的那一栏；报的是「这一步在干什么」
    liveState.tools.push({ name: event.tool, arg: toolArg(event.input), status: 'running', startedAt: Date.now() });
    liveState.tool = { name: event.tool, startedAt: Date.now() };
    liveState.lastTool = null;
    liveState.activity = activityForTool(event.tool, event.input, 'running');
    setStatus('run', liveState.activity);
    live.steps.scrollTop = live.steps.scrollHeight;
    follow();
    return;
  }
  if (event.type === 'tool_result') {
    const entry = live.calls.get(event.callId);
    if (entry) {
      const next = stepRow(entry.step, { status: event.status, result: String(event.result ?? '') });
      next.dataset.call = event.callId;
      entry.row.replaceWith(next);
      entry.row = next;
      const last = [...liveState.tools].reverse().find((item) => item.name === entry.step.tool && item.status === 'running');
      if (last) {
        last.status = event.status;
        last.ms = event.ms;
        last.bytes = event.bytes;
      }
      liveState.lastTool = { name: entry.step.tool, status: event.status, ms: event.ms, bytes: event.bytes };
      liveState.activity = activityForTool(entry.step.tool, entry.step.input, event.status ?? 'completed', { ms: event.ms, bytes: event.bytes, error: event.status && event.status !== 'completed' ? event.result : '' });
      liveState.tool = null;
    }
    setStatus('run', liveState.tool ? liveState.activity : (liveState.activity || '等模型…'));
    follow();
    return;
  }
  if (event.type === 'done') {
    // 本轮总额才代表花了多少；usage 只是最后一步，用来算上下文占用。
    const total = event.usageTotal ?? liveState.turnUsage;
    liveState.usageTotal = total;
    liveState.turnUsage = newUsage();
    liveState.usage = event.usage ?? liveState.usage;
    liveState.sessionUsage = mergeUsage(liveState.sessionUsage, total);
    if (document.hidden) {
      const mark = event.error === '已停止' ? '■ 已停止' : event.error ? '! 失败' : '✓ 完成';
      document.title = `${mark} · ${baseTitle || '委员'}`;
    }
    if (event.answer) paintLive(event.answer, true);
    if (event.error === '已停止') live.turn.append(el('div', 'stopped-note', '已停止'));
    else if (event.error) live.turn.append(errorBox(event.error, lastSent ? () => sendTurn(lastSent) : null));
    live.turn.append(metaRow({
      role: 'assistant', text: event.answer ?? '', at: new Date().toISOString(),
      usage: event.usage, usageTotal: event.usageTotal, durationMs: event.durationMs, firstTokenMs: event.firstTokenMs,
    }));
    setStatus('idle', '空闲');
    repaintStrip(true);
    follow();
  }
}

/* 会话累计：从 transcript 算一遍（刷新后也一样），done 时增量更新。 */
function mergeUsage(base, add) {
  const out = base ? { ...base } : newUsage();
  if (!add) return out;
  const n = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
  out.prompt_tokens += n(add.prompt_tokens);
  out.completion_tokens += n(add.completion_tokens);
  out.total_tokens += n(add.total_tokens);
  out.cached_tokens += n(add.cached_tokens);
  out.reasoning_tokens += n(add.reasoning_tokens);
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
  input.onchange = () => { for (const file of input.files ?? []) uploadAttachment(file); };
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
    await load({ state: false });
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
    mk('复制为分支', async () => {
      try {
        const out = await api(`/api/members/${member.id}/sessions/${session.id}/fork`, { method: 'POST', body: '{}' });
        if (out?.session?.id) {
          currentSession = out.session;
          setSessionInUrl(currentSession);
          await load({ state: false });
          toast('已复制成新会话，原会话没动');
        }
      } catch (error) { toast(`复制失败：${error.message}`); }
    }),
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
  input.value = session.title;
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
    if (save && title && title !== session.title) {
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
  const title = prompt('会话标题', session.title);
  if (title === null) return;
  await api(`/api/members/${member.id}/sessions/${session.id}`, { method: 'PATCH', body: JSON.stringify({ title }) });
  await load({ transcript: false, state: false });
}

async function clearSession(session) {
  if (!confirm(`清空「${session.title}」的对话记录？`)) return;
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
  if (!confirm(`删除会话「${session.title}」？`)) return;
  try {
    await api(`/api/members/${member.id}/sessions/${session.id}`, { method: 'DELETE' });
    clearDraft(session.id);
    clearAttachmentsKey(attachKeyFor(session.id));
    currentSession = null;
    await load({ state: false });
    toast('会话已删除');
  } catch (error) {
    toast(`删除失败：${error.message}`);
  }
}

async function stopTurn() {
  if (!currentSession) return;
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
  }
}

/* ---------------- 绑定 ---------------- */

watchHeights();

// 手机端键盘：iOS/Android 弹键盘时 visualViewport 会缩，把高度同步给布局，
// 否则输入卡被键盘盖住（2026-12-11 委员长反馈手机端一坨屎）。
if (window.visualViewport) {
  const vv = window.visualViewport;
  const syncViewport = () => {
    document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    if (pinned) scrollToBottom();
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

$('scroll').addEventListener('scroll', () => {
  pinned = nearBottom();
  $('tobottom').classList.toggle('on', !pinned);
});

$('tobottom').onclick = scrollToBottom;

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
  { id: 'plan', label: '研究规划', description: '特派委员专属：先研究再做计划，不执行修改', run: togglePlanMode },
  { id: 'stop', label: '停止', description: '停止正在跑的这一轮', run: () => { if (!streaming) return toast('当前没有在跑'); stopTurn(); } },
  { id: 'clear', label: '清空记录', description: '清空当前会话，需确认', run: () => { if (!currentSession) return toast('还没有会话'); clearSession(currentSession); } },
  { id: 'export', label: '导出 Markdown', description: '导出当前会话', run: () => { if (!currentSession) return toast('还没有会话'); window.location.href = `/api/members/${member.id}/sessions/${currentSession.id}/export?format=md`; } },
  { id: 'model', label: '切换模型', description: '聚焦左下角的提供商与模型', run: () => { const select = document.querySelector('.model-provider'); if (!select) return toast('模型选择还没加载'); select.focus(); select.scrollIntoView({ block: 'nearest' }); } },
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
  if (streaming) {
    // 运行中 Enter=追加指令，Alt+Enter=排到下一轮；都不打断正在执行的工具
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
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if ($('side')?.classList.contains('drawer')) {
    event.preventDefault();
    toggleDrawer(false);
    return;
  }
  if (!streaming) return;
  event.preventDefault();
  stopTurn();
});

// 点输入框和命令菜单以外的地方就收起菜单；点菜单项本身不收起，交给它的 click。
document.addEventListener('pointerdown', (event) => {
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
  if (pinned) scrollToBottom();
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
    modal.remove();
    return;
  }
  if (event.key === 'Escape' && streaming) {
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
  live = { turn, steps, body, calls: new Map(), thinkNode: null, thinkingText: '' };
  // 等首字的时候不再放「运行中，等待模型…」占位：那是一个 40px 上下留白的块，
  // 会把整段对话顶开一屏。状态在顶部实时条上已经有了（运行中 + 已跑多久），
  // 这里先不占位，第一个事件到了再显示这一轮。
  turn.hidden = true;
  // 不要在这里强制贴底：用户可能正在往上翻，接上实时流时不能把他的视线拽走。
  follow();
}

function onTurn(message) {
  if (!message || !member) return;
  if (message.type === 'state') { refreshShell(); return; }
  if (message.type !== 'turn') return;
  if (message.memberId !== member.id) return;
  if (!currentSession || message.sessionId !== currentSession.id) return;
  // 自己发的那一轮走 POST 流，别重复渲染；旁观与刷新后才用全局流。
  if (streaming) return;
  const event = message.event ?? {};
  ensurePassiveLive();
  handle(event);
  if (event.type === 'done') {
    streaming = false;
    live = null;
    liveState.usage = event.usage ?? liveState.usage;
    liveState.usageTotal = event.usageTotal ?? liveState.usageTotal;
    liveState.sessionUsage = mergeUsage(liveState.sessionUsage, event.usageTotal ?? event.usage);
    setStatus('idle', '空闲');
    load({ transcript: true }).catch(() => {});
  }
}

// 先 load 再连：SSE 一连上服务端就补发最近一条 status，那时 member 还是 null 的话
// 这条补发会被 onTurn 开头的守卫挡掉，刷新后两行区就空着了。
load()
  .catch((error) => { $('transcript').append(el('div', 'empty-note', `加载失败：${error.message}`)); })
  .finally(() => connectLive(onTurn, memberId));
