import { api, h, when, hasSelection, fmtUptime, fmtK, toast } from './api.js';
import { connectLive, debounce } from './live.js';

let state = null;
let info = null;
let sessions = [];
let todayData = null;
let timer = null;

const $ = (id) => document.getElementById(id);

// 读侧标题兜底：空/空白/旧版自动生成的字面量「空」显示默认占位，不把污染标题摆到面板上。
function displaySessionTitle(session) {
  const raw = String(session?.title ?? '').trim();
  if (raw === '') return '新会话';
  if (raw === '空' && session?.titleSource !== 'manual' && session?.titleLocked !== true) return '新会话';
  return raw;
}

async function load() {
  // 一个请求拿全（原来是 state/info/sessions 三个，手机上三次隧道往返）
  try {
    const boot = await api('/api/bootstrap');
    state = boot.state;
    info = boot.info;
    sessions = boot.sessions?.sessions ?? boot.sessions ?? [];
    // 新接口把今日统计并进 bootstrap，少一次手机上的隧道往返；旧服务退回单独请求。
    todayData = boot.today ?? await api('/api/today').catch(() => null);
  } catch {
    // 旧接口兜底
    const [stateData, infoData, sessionData, today] = await Promise.all([
      api('/api/state'),
      api('/api/info').catch(() => null),
      api('/api/sessions').catch(() => ({ sessions: [] })),
      api('/api/today').catch(() => null),
    ]);
    state = stateData;
    info = infoData;
    sessions = sessionData.sessions ?? [];
    todayData = today;
  }
  render();
}

function render() {
  const s = state.stats;
  $('stats').innerHTML = `
    <div class="stat"><div class="n">${s.members}</div><div class="l">委员</div></div>
    <div class="stat"><div class="n">${s.sessions}</div><div class="l">会话</div></div>
    <div class="stat"><div class="n">${s.running}</div><div class="l">运行中</div></div>
    <div class="stat"><div class="n">${activeToday()}</div><div class="l">今日活跃</div></div>`;
  $('memberHint').textContent = `${state.members.length} 个委员 · 点击方框进入`;
  renderMembers();
  renderFeed();
  renderRuntime();
}

/* 最近活动：跨委员的会话流。指挥部该看到的不是“有几个委员”，
   而是“最近在干什么”——这里就是那一条线。 */
function renderFeed() {
  const box = $('feed');
  if (!box) return;
  box.innerHTML = '';
  const recent = [...sessions]
    .sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0)
      || String(b.updatedAt ?? b.createdAt).localeCompare(String(a.updatedAt ?? a.createdAt)))
    .slice(0, 8);
  if (!recent.length) {
    box.append(Object.assign(document.createElement('div'), { className: 'empty', textContent: '还没有会话；点一个委员开始第一句' }));
    return;
  }
  for (const session of recent) {
    // 整条就是一个动作：用 button，天生可 Tab、Enter/Space 都能触发，也有焦点框。
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'feed-item';
    const who = document.createElement('div');
    who.className = 'who';
    who.textContent = session.memberName;
    const what = document.createElement('div');
    what.className = 'what';
    what.textContent = displaySessionTitle(session);
    const stampNode = document.createElement('div');
    stampNode.className = 'when';
    if (session.running) stampNode.textContent = '运行中';
    else if (session.queued) stampNode.textContent = '排队中';
    else if (session.unread) { stampNode.textContent = '未读'; stampNode.classList.add('unread'); }
    else stampNode.textContent = when2(session.updatedAt ?? session.createdAt);
    row.append(who, what, stampNode);
    row.addEventListener('click', (event) => { if (hasSelection()) { event.preventDefault(); return; } location.href = `/member/${session.memberId}?session=${session.id}`; });
    box.append(row);
  }
}

function when2(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const diff = Date.now() - d.getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.round(hr / 24);
  if (day < 7) return `${day} 天前`;
  return `${d.getMonth() + 1}-${d.getDate()}`;
}

function activeToday() {
  const today = new Date().toDateString();
  return state.members.filter((m) => m.lastActiveAt && new Date(m.lastActiveAt).toDateString() === today).length;
}

function renderMembers() {
  const box = $('members');
  box.innerHTML = '';
  for (const member of state.members) box.appendChild(memberCard(member));
  const add = document.createElement('button');
  add.type = 'button';
  add.className = 'member-card new-card';
  add.textContent = '＋ 新建委员';
  add.onclick = openCreate;
  box.appendChild(add);
}

function memberCard(member) {
  // 用 <a>：整张卡片就是一个入口，Enter 打开、Tab 可达、能右键「在新标签打开」；
  // 想复制里面的文字时，点和拖选都不会跳页（下面拦一下）。
  const card = document.createElement('a');
  card.className = 'member-card';
  card.href = `/member/${member.id}`;
  card.innerHTML = `
    <div class="top"><span class="status ${member.status}"><span class="d"></span>${member.status === 'running' ? '运行中' : '空闲'}</span><span class="badge">${h(({ restricted: '受限制', executable: '可执行', user: '用户', admin: '管理员' })[member.permissionLevel] ?? '受限制')}</span></div>
    <div class="name">${h(member.name)}</div>
    <div class="meta">${h(state.models.providers[member.model.provider]?.displayName ?? member.model.provider)}/${h(member.model.model)}</div>
    <div class="meta tagline">${member.tagline ? h(member.tagline) : ''}</div>
    <div class="card-rows">
      <div class="row"><span>会话 <b>${member.sessionCount}</b>${member.unreadCount ? ` · ${member.unreadCount}未读` : ''}</span><span>${h(`权限 · ${({ restricted: '受限制', executable: '可执行', user: '用户', admin: '管理员' })[member.permissionLevel] ?? '受限制'}`)}</span></div>
      <div class="row"><span>最近</span><span>${member.lastActiveAt ? when(member.lastActiveAt) : '—'}</span></div>
    </div>
`;
  card.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    // 选中文字（要复制）时别跳页
    if (hasSelection()) { event.preventDefault(); return; }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return; // 交给浏览器按原生链接处理
    event.preventDefault();
    location.href = `/member/${member.id}`;
  });
  // 整张卡片就是入口，不再额外放「进入」按钮
  return card;
}

function renderRuntime() {
  const running = sessions.filter((item) => item.running);
  const today = todayData ?? { tokens: 0, errors: 0, turns: 0, lastError: null };
  const health = info ? '正常' : '无响应';
  $('runtime').innerHTML = `
    <div class="runtime-grid">
      <div class="runtime-item"><div class="k">面板</div><div class="v">${health}</div></div>
      <div class="runtime-item"><div class="k">今日用量</div><div class="v">${fmtK(today.tokens)} tokens</div></div>
      <div class="runtime-item"><div class="k">今日错误</div><div class="v">${today.errors} 次</div></div>
      <div class="runtime-item"><div class="k">今日轮次</div><div class="v">${today.turns} 轮</div></div>
    </div>
    <div class="note-box">
      <div>${today.lastError ? `最近错误：${h(today.lastError.text)}` : '今天没有错误'}</div>
      <div style="margin-top:4px">${running.length ? running.map((item) => `${h(item.memberName)} / ${h(displaySessionTitle(item))}`).join(' · ') : '当前没有运行中的会话'}</div>
      <details style="margin-top:6px"><summary>开发者</summary><div style="margin-top:4px">PID ${info?.pid ?? '—'} · Node ${info?.node ?? '—'} · 运行 ${info ? fmtUptime(info.uptimeSec) : '—'}</div></details>
    </div>`;
}

/* ---------------- 跨会话搜索 ---------------- */
const searchInput = $('search');
const searchHits = $('searchHits');
let searchTimer = null;
let searchSeq = 0;

function hideSearch() {
  searchSeq += 1;
  if (!searchHits) return;
  searchHits.innerHTML = '';
  searchHits.classList.add('hidden');
}

function showSearchNote(text) {
  if (!searchHits) return;
  searchHits.innerHTML = '';
  const note = document.createElement('div');
  note.className = 'hint';
  note.textContent = text;
  searchHits.append(note);
  searchHits.classList.remove('hidden');
}

function renderSearch(hits, query) {
  if (!searchHits) return;
  searchHits.innerHTML = '';
  if (!hits.length) {
    showSearchNote(`没有命中：${query}`);
    return;
  }
  for (const hit of hits) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'search-hit';
    const title = document.createElement('div');
    title.className = 't';
    title.textContent = `${hit.memberName} / ${displaySessionTitle(hit)}`;
    const snippet = document.createElement('div');
    snippet.className = 's';
    // 变量别叫 when：和 api.js 的 when() 同名，后面一改就容易改错一处。
    const stamp = hit.createdAt ? `${when2(hit.createdAt)} · ` : '';
    snippet.textContent = `${stamp}${hit.snippet || '（正文没有可显示的片段）'}`;
    row.append(title, snippet);
    row.addEventListener('click', (event) => {
      if (hasSelection()) { event.preventDefault(); return; }
      location.href = `/member/${hit.memberId}?session=${hit.sessionId}`;
    });
    searchHits.append(row);
  }
  searchHits.classList.remove('hidden');
}

async function runSearch(query) {
  const seq = ++searchSeq;
  showSearchNote('搜索中…');
  try {
    const data = await api(`/api/search?q=${encodeURIComponent(query)}&limit=20`);
    if (seq !== searchSeq) return;
    renderSearch(data.hits ?? [], query);
  } catch (error) {
    if (seq !== searchSeq) return;
    showSearchNote(`搜索失败：${error.message}`);
  }
}

if (searchInput) {
  searchInput.addEventListener('input', () => {
    const query = searchInput.value.trim();
    clearTimeout(searchTimer);
    searchSeq += 1;
    if (!query) { hideSearch(); return; }
    searchTimer = setTimeout(() => runSearch(query), 250);
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') { searchInput.value = ''; hideSearch(); }
  });
}

/**
 * 首次使用最常见的拦路问题：一个模型提供方都没配。
 * 以前这里什么都不说，人能建委员、能发消息，然后收到一句 provider 报错。
 */
function renderSetupWarning() {
  const host = document.querySelector('.overview');
  if (!host) return;
  const providers = state?.models?.providers ?? {};
  const empty = Object.keys(providers).length === 0;
  let bar = document.getElementById('setupWarn');
  if (!empty) { bar?.remove(); return; }
  if (bar) return;
  bar = document.createElement('div');
  bar.className = 'setup-warn';
  bar.id = 'setupWarn';
  const text = document.createElement('span');
  text.textContent = '还没有配置模型提供方：现在新建的委员会发不出消息。先加一个 provider（baseURL + 模型名），再回来。';
  const link = document.createElement('a');
  link.href = '/settings';
  link.textContent = '去设置页配置 →';
  bar.append(text, link);
  host.querySelector('.stats')?.before(bar);
}

function openCreate() {
  $('mName').value = '';
  $('mTagline').value = '';
  $('mKind').value = 'restricted';
  $('mWorkspace').value = '';
  fillModelOptions('');
  $('modal').classList.remove('hidden');
  const noProviders = Object.keys(state?.models?.providers ?? {}).length === 0;
  const note = $('mModelNote');
  if (note) {
    note.hidden = !noProviders;
    note.textContent = noProviders ? '还没有配置模型提供方：可以先建委员，但要发消息之前得去设置页加一个 provider。' : '';
  }
  $('mCreate').disabled = false;
  $('mName').focus();
}

/* 模型下拉：按 provider 分组，默认跟全局默认模型 */
function fillModelOptions(preferred) {
  const select = $('mModel');
  select.innerHTML = '';
  const providers = state?.models?.providers ?? {};
  if (Object.keys(providers).length === 0) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = '（还没有配置模型提供方）';
    select.append(option);
    return;
  }
  for (const [key, provider] of Object.entries(providers)) {
    const group = document.createElement('optgroup');
    group.label = provider.displayName || key;
    for (const modelId of provider.models ?? []) {
      const option = document.createElement('option');
      option.value = `${key}\u0000${modelId}`;
      option.textContent = modelId;
      group.append(option);
    }
    select.append(group);
  }
  const fallback = state?.models?.default ? `${state.models.default.provider}\u0000${state.models.default.model}` : '';
  select.value = preferred || fallback;
  if (!select.value && select.options.length > 0) select.selectedIndex = 0;
}

$('mCancel').onclick = () => {
  const typed = `${$('mName').value}${$('mTagline').value}${$('mWorkspace').value}`.trim() !== '';
  if (typed && !confirm('新建委员的表单还没提交，关掉就没了。确定关闭？')) return;
  $('modal').classList.add('hidden');
};
$('newMember').onclick = openCreate;
$('refresh').onclick = () => load().catch((error) => toast(`刷新失败: ${error.message}`));
let creating = false;
$('mCreate').onclick = async () => {
  // 防重复提交：以前点一下没反应就狂点，一个下午建出 42 个「待定」（2026-12-11）
  if (creating) return;
  const name = $('mName').value.trim();
  if (!name) return toast('名字不能为空');
  const permissionLevel = $('mKind').value;
  const workspace = $('mWorkspace').value.trim();
  // Agent 身份不再强制绑定固定工作区：这里可以留空，任务级工作区由会话执行上下文设置。
  const [provider, model] = String($('mModel').value ?? '').split('\u0000');
  const button = $('mCreate');
  creating = true;
  button.disabled = true;
  button.textContent = '创建中…';
  try {
    const data = await api('/api/members', {
      method: 'POST',
      body: JSON.stringify({
        name,
        tagline: $('mTagline').value.trim(),
        permissionLevel,
        workspace,
        model: provider && model ? { provider, model } : null,
      }),
    });
    $('modal').classList.add('hidden');
    await load();
    location.href = `/member/${data.member.id}`;
  } catch (error) {
    toast(`创建失败: ${error.message}`);
  } finally {
    creating = false;
    button.disabled = false;
    button.textContent = '创建';
  }
};

load()
  .then(() => renderSetupWarning())
  .catch((error) => { $('stats').innerHTML = `<div class="empty">加载失败: ${h(error.message)}</div>`; });
// 新建委员的键盘出口：Esc 关窗（正在创建时不许关，不然会以为没建上又点一遍），
// 名字框里回车直接创建。以前只能拿鼠标去点。
document.addEventListener('keydown', (event) => {
  if ($('modal').classList.contains('hidden')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (creating) return;
    // 已经填了东西就别默默关掉：新建委员的表单不长，但重填一遍也烦
    const typed = `${$('mName').value}${$('mTagline').value}${$('mWorkspace').value}`.trim() !== '';
    if (typed && !confirm('新建委员的表单还没提交，关掉就没了。确定关闭？')) return;
    $('modal').classList.add('hidden');
  } else if (event.key === 'Enter' && event.target === $('mName')) {
    event.preventDefault();
    $('mCreate').click();
  }
});
// 实时：任何写操作都会推 state，收到就重拉；轮询降为 60 秒的兜底。
const refreshLive = debounce(() => { if (!document.hidden) load().catch(() => {}); }, 500);
connectLive((message) => { if (message.type === 'state') refreshLive(); });
timer = setInterval(() => { if (!document.hidden) load().catch(() => {}); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) load().catch(() => {}); });
