// 委员设置页：分节（人格 / 记忆 / 技能 / 模型 / MCP / 特派 / 信息），独立于对话页。
import { connectLive, debounce } from './live.js';
const $ = (id) => document.getElementById(id);
const memberId = location.pathname.split('/').filter(Boolean)[1];

let state = null;
let member = null;
let section = (location.hash || '#info').slice(1);

const SECTIONS = [['info', '概览'], ['mcp', 'MCP'], ['skills', '技能'], ['dispatch', '特派'], ['memory', '记忆'], ['persona', '人格']];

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

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(parent, label, node, note) {
  const wrap = el('div', 'sect');
  wrap.append(el('div', 'note', label), node);
  if (note) wrap.append(el('div', 'note', note));
  parent.append(wrap);
  return wrap;
}

function btn(parent, text, variant, onClick) {
  const button = el('button', `btn${variant ? ' ' + variant : ''}`, text);
  // 所有保存/导出/销毁按钮统一兜住异常：面板是不会报错的页面最让人抓瞎。
  button.onclick = async (event) => {
    // 点过按钮就算表单一轮结束：否则一次保存后 formDirty 会一直是 true，设置页再也不自动刷新。
    formDirty = false;
    try { await onClick(event); }
    catch (error) { toast(`${text}失败：${error.message}`); }
  };
  parent.append(button);
  return button;
}

async function load() {
  const [stateData, memberData] = await Promise.all([api('/api/state'), api(`/api/members/${memberId}`)]);
  state = stateData;
  member = memberData;
  document.title = `${member.name} · 委员设置`;
  $('title').textContent = `${member.name} · 设置`;
  $('back').onclick = () => { location.href = `/member/${member.id}`; };
  renderRail();
  renderBody();
}

function renderRail() {
  const rail = $('rail');
  rail.innerHTML = '';
  // 顶上先放这是谁：左栏通到窗口顶之后，没有这块就只剩一小截标签悬在空白里
  const top = el('div', 'rail-top');
  top.append(el('b', '', member?.name ?? '委员'), el('span', '', '委员设置'));
  rail.append(top);
  for (const [key, label] of SECTIONS) {
    const button = el('button', key === section ? 'on' : '', label);
    button.onclick = () => { section = key; history.replaceState(null, '', `#${key}`); renderRail(); renderBody(); };
    rail.append(button);
  }
}

// 表单里有没保存的输入：有就不重画。state 一来就 renderBody 的话，手打一半的人格、
// 核心记忆或 MCP 选择会被静默冲掉。每次主动重画（切换左栏、保存后重拉）都会清掉它。
let formDirty = false;

document.addEventListener('input', (event) => {
  if (event.target.closest('#body')) formDirty = true;
});

function renderBody() {
  const body = $('body');
  body.innerHTML = '';
  const inner = el('div', 'inner');
  body.append(inner);
  if (section === 'info') viewInfo(inner);
  else if (section === 'mcp') viewMcp(inner);
  else if (section === 'skills') viewSkills(inner);
  else if (section === 'dispatch') viewDispatch(inner);
  else if (section === 'memory') viewMemory(inner);
  else viewPersona(inner);
  formDirty = false;
}

/* ---------------- 各节 ---------------- */

function viewPersona(box) {
  box.append(el('h2', '', '人格'));
  const area = el('textarea', '');
  area.rows = 16;
  area.value = member.persona ?? '';
  area.style.cssText = 'width:100%;padding:8px 12px;border:0.5px solid var(--hair-3);border-radius:var(--r-md);font-size:14px;line-height:22px;resize:vertical';
  const sect = el('div', 'sect');
  sect.append(area, el('div', 'note', '人格只由委员长改；委员只能在记忆收件箱里提议。下一轮生效。'));
  box.append(sect);
  const row = el('div', 'btnrow');
  btn(row, '保存人格', 'primary', async () => {
    await api(`/api/members/${member.id}/persona`, { method: 'POST', body: JSON.stringify({ text: area.value }) });
    toast('人格已保存');
  });
  box.append(row);
}

function viewMemory(box) {
  box.append(el('h2', '', '记忆'));
  const core = el('textarea', '');
  core.rows = 8;
  core.value = member.core ?? '';
  core.style.cssText = 'width:100%;padding:8px 12px;border:0.5px solid var(--hair-3);border-radius:var(--r-md);font-size:14px;line-height:22px;resize:vertical';
  const sect = el('div', 'sect');
  sect.append(el('div', 'note', '核心记忆常驻提示词'), core);
  box.append(sect);
  const save = el('div', 'btnrow');
  btn(save, '保存核心', 'primary', async () => {
    await api(`/api/members/${member.id}/core`, { method: 'POST', body: JSON.stringify({ text: core.value }) });
    toast('核心记忆已保存');
  });
  box.append(save);

  const inboxHead = el('div', 'sect-head');
  inboxHead.append(el('h2', '', '收件箱'));
  if (member.inbox.length) {
    const all = el('button', 'btn sm', `全部转入核心（${member.inbox.length}）`);
    all.onclick = async () => {
      const count = member.inbox.length;
      try {
        await api(`/api/members/${member.id}/inbox/accept`, { method: 'POST', body: '{}' });
        await load();
        toast(`已转入 ${count} 条`);
      } catch (error) { toast(`转入失败：${error.message}`); }
    };
    inboxHead.append(all);
  }
  box.append(inboxHead);
  if (!member.inbox.length) box.append(el('div', 'note', '委员还没有提议过记忆；它会在踩坑或定下口径后自己记一条。'));
  for (const item of member.inbox) {
    const row = el('div', 'item');
    const grow = el('div', 'grow');
    grow.append(el('div', 't wrap', `[${item.type}] ${item.text}`));
    const source = el('div', 's');
    if (item.sessionId) {
      const link = el('a', '', `来源会话 ${item.sessionId}`);
      link.href = `/member/${member.id}?session=${item.sessionId}`;
      source.append(link);
    } else if (item.at) {
      source.append(el('span', '', formatTime(item.at)));
    }
    grow.append(source);
    const keep = el('button', 'btn ghost sm', '收下');
    keep.onclick = async () => {
      try {
        await api(`/api/members/${member.id}/inbox/${item.id}/accept`, { method: 'POST', body: '{}' });
        await load();
        toast('已收下');
      } catch (error) { toast(`收下失败：${error.message}`); }
    };
    const drop = el('button', 'btn danger sm', '丢弃');
    drop.onclick = async () => {
      try {
        await api(`/api/members/${member.id}/inbox/${item.id}`, { method: 'DELETE' });
        await load();
        toast('已丢弃');
      } catch (error) { toast(`丢弃失败：${error.message}`); }
    };
    row.append(grow, keep, drop);
    box.append(row);
  }
}

function viewSkills(box) {
  box.append(el('h2', '', '技能'));
  box.append(el('div', 'note', '技能库是全局的，在「委员会控制台 → 全局设置 → 技能」里维护；这里勾选这个委员要用哪些。'));

  const catalog = member.skills ?? [];
  const selected = new Set(member.skillIds ?? []);
  const effective = new Set(member.effectiveSkillIds ?? []);

  if (!catalog.length) {
    box.append(el('div', 'note', '技能库还是空的，先去全局设置里加一条。'));
    return;
  }

  const list = el('div', '');
  for (const skill of catalog) {
    const auto = skill.requiresMcp && (member.mcp ?? []).includes(skill.requiresMcp);
    const row = el('div', 'item');
    const grow = el('div', 'grow');
    const label = el('label', 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = effective.has(skill.id);
    input.dataset.id = skill.id;
    // 依赖 MCP 的技能：挂了那个 MCP 就自动启用，不给手动取消
    if (auto) input.disabled = true;
    label.append(input, document.createTextNode(skill.name));
    if (auto) label.append(el('span', 'badge', `随 ${skill.requiresMcp} 自动启用`));
    grow.append(label);
    if (skill.description) grow.append(el('div', 's wrap', skill.description));
    row.append(grow);
    list.append(row);
  }
  box.append(list);

  const row = el('div', 'btnrow');
  btn(row, '保存选择', 'primary', async () => {
    // 自动启用的不提交（它由 MCP 决定），只提交手动勾的
    const ids = [...box.querySelectorAll('input[type=checkbox]')]
      .filter((item) => item.checked && !item.disabled)
      .map((item) => item.dataset.id);
    await api(`/api/members/${member.id}/skills`, { method: 'POST', body: JSON.stringify({ ids }) });
    await load();
    toast('技能选择已保存');
  });
  box.append(row);
}

function viewMcp(box) {
  box.append(el('h2', '', 'MCP'));
  box.append(el('div', 'note', '服务器目录在「全局设置」里维护；这里只控制这个委员挂哪些。'));
  const costNodes = new Map();
  for (const name of Object.keys(state.mcp)) {
    const row = el('div', 'item');
    const grow = el('div', 'grow');
    const label = el('label', 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = (member.mcp ?? []).includes(name);
    input.dataset.name = name;
    label.append(input, document.createTextNode(`${name} · ${state.mcp[name].transport || 'stdio'}`));
    const cost = el('span', 'note', ' · 计算中…');
    label.append(cost);
    costNodes.set(name, cost);
    grow.append(label);
    const test = el('button', 'btn ghost sm', '测试');
    test.onclick = async () => {
      test.disabled = true;
      test.textContent = '测试中…';
      try {
        const result = await api(`/api/mcp/${name}/test`, { method: 'POST', body: '{}' });
        toast(result.ok ? `${name}: ${result.tools.length} 个工具` : `${name} 失败: ${result.error}`);
      } catch (error) {
        toast(`测试失败：${error.message}`);
      } finally {
        test.disabled = false;
        test.textContent = '测试';
      }
    };
    row.append(grow, test);
    box.append(row);
  }

  // 实时成本：每个 MCP 挂上后大约多多少 token（工具定义 + 基础包的 briefing）
  api(`/api/mcp/costs?memberId=${encodeURIComponent(member.id)}`).then((data) => {
    for (const [name, node] of costNodes) {
      const cost = data.costs?.[name];
      node.textContent = cost?.ok
        ? ` · 约 ${cost.tokens} tokens（${cost.tools} 个工具）`
        : ` · 算不出（${cost?.error ?? '未知'}）`;
    }
  }).catch(() => {
    for (const node of costNodes.values()) node.textContent = ' · 算不出';
  });

  const row = el('div', 'btnrow');
  btn(row, '保存选择', 'primary', async () => {
    const servers = [...box.querySelectorAll('input[type=checkbox]')].filter((item) => item.checked).map((item) => item.dataset.name);
    await api(`/api/members/${member.id}/mcp`, { method: 'POST', body: JSON.stringify({ servers }) });
    await load();
    toast('MCP 选择已保存');
  });
  box.append(row);
}

function viewDispatch(box) {
  box.append(el('h2', '', '特派'));
  const central = member.kind === 'central';
  const pick = el('div', 'kindpick');
  const centralBtn = el('button', central ? 'on' : '');
  centralBtn.append(el('b', '', '中央委员'), el('span', '', '在委员会办公，写根固定 C:/central（内置文件工具限制）'));
  const dispatchedBtn = el('button', central ? '' : 'on');
  dispatchedBtn.append(el('b', '', '特派委员'), el('span', '', '驻一组工作区，无写根限制（可写任意路径）'));
  pick.append(centralBtn, dispatchedBtn);
  box.append(pick);

  const workspace = el('textarea', '');
  workspace.placeholder = 'C:/projects/A\nC:/projects/B';
  workspace.rows = 3;
  workspace.value = central ? '' : (member.workspaces ?? []).join(String.fromCharCode(10));
  workspace.style.cssText = 'width:100%;margin-top:12px;padding:8px 12px;border:0.5px solid var(--hair-3);border-radius:var(--r-md);font-size:14px;line-height:22px;resize:vertical';
  const rootsNow = (member.writeRoots ?? [member.writeRoot]).join('、');
  const workspacesNow = (member.workspaces ?? []).join('、') || '（未派）';
  box.append(workspace, el('div', 'note', `现在：${central ? '中央委员（写根固定 ' + rootsNow + '，文件工具强制）' : '特派委员（无写根限制，内置 write/edit 可写任意路径）'}。工作区（旧版兼容管理范围）：${workspacesNow}。这里填的工作区只作为旧版兼容；新任务可以在会话执行上下文里按任务指定工作区，Agent 身份不依赖固定目录。每行一个绝对路径。人格、记忆、技能、MCP、会话都保留。`));

  centralBtn.onclick = () => { centralBtn.classList.add('on'); dispatchedBtn.classList.remove('on'); workspace.disabled = true; };
  dispatchedBtn.onclick = () => { dispatchedBtn.classList.add('on'); centralBtn.classList.remove('on'); workspace.disabled = false; workspace.focus(); };
  workspace.disabled = central;

  const row = el('div', 'btnrow');
  btn(row, '应用', 'primary', async () => {
    const kind = dispatchedBtn.classList.contains('on') ? 'dispatched' : 'central';
    try {
      if (kind === 'central') await api(`/api/members/${member.id}/revert`, { method: 'POST', body: '{}' });
      else {
        const dirs = workspace.value.split(String.fromCharCode(10)).map((line) => line.trim()).filter(Boolean);
        if (dirs.length === 0) return toast('至少填一个目录绝对路径');
        await api(`/api/members/${member.id}/dispatch`, { method: 'POST', body: JSON.stringify({ workspaces: dirs }) });
      }
      await load();
      toast('已更新，下一轮生效');
    } catch (error) {
      toast(`失败：${error.message}`);
    }
  });
  box.append(row);
}

function viewInfo(box) {
  box.append(el('h2', '', '概览'));
  const rows = [
    ['名字', member.name],
    ['简介', member.tagline || '—'],
    ['id', member.id],
    ['目录', `data/members/${member.id}`],
    ['类型', member.kind === 'central' ? '中央委员' : '特派委员'],
    ['模型', `${state.models.providers[member.model.provider]?.displayName ?? member.model.provider} / ${member.model.model}`],
    ['进程目录', member.cwd ?? '—'],
    ['工作区', (member.workspaces ?? []).join('、') || '—'],
    ['写根', member.kind === 'dispatched' ? '无限制（特派委员）' : ((member.writeRoots ?? [member.writeRoot]).filter(Boolean).join('、') || '—')],
    ['MCP', (member.mcp ?? []).join('、') || '未挂'],
    ['技能', `${(member.effectiveSkillIds ?? []).length} 个已启用`],
    ['会话', `${member.sessions.length} 个`],
    ['创建', formatTime(member.createdAt)],
    ['最近活跃', member.lastActiveAt ? formatTime(member.lastActiveAt) : '—'],
  ];
  const grid = el('div', 'kv-grid');
  for (const [key, value] of rows) {
    const item = el('div', 'kv-row');
    const text = String(value ?? '—');
    const v = el('div', 'v mono', text);
    v.title = text;
    item.append(el('div', 'k', key), v);
    grid.append(item);
  }
  box.append(grid);

  box.append(el('h2', '', '操作'));
  const row = el('div', 'btnrow');
  btn(row, '导出 JSON', '', async () => {
    const data = await api(`/api/members/${member.id}/export`);
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${member.name}.json`;
    link.click();
    // 立刻 revoke 在部分浏览器会把还没开始的下载掐掉。
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  });
  btn(row, '改名字', '', () => editName(true));
  btn(row, '改简介', '', () => editName(false));
  box.append(row);

  box.append(el('h2', '', '危险操作'));
  box.append(el('div', 'note', '销毁会连带删除这个委员的记忆与会话，不能恢复。'));
  const danger = el('div', 'btnrow');
  btn(danger, '销毁委员', 'danger', async () => {
    if (!confirm(`销毁委员「${member.name}」？记忆和会话会一起删除。`)) return;
    await api(`/api/members/${member.id}`, { method: 'DELETE' });
    location.href = '/';
  });
  box.append(danger);
}

/* 改名 / 改简介：用一个内联输入框，不用 prompt */
function editName(isName) {
  const box = $('body').firstChild;
  if (!box) return;
  const label = isName ? '名字' : '一句话简介';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = label;
  input.value = isName ? member.name : (member.tagline ?? '');
  input.maxLength = isName ? 40 : 60;
  input.style.marginTop = '10px';
  const row = el('div', 'btnrow');
  btn(row, '保存', 'primary', async () => {
    try {
      await api(`/api/members/${member.id}/name`, {
        method: 'POST',
        body: JSON.stringify(isName ? { name: input.value.trim() } : { tagline: input.value.trim() }),
      });
      await load();
      toast('已保存');
    } catch (error) { toast(`保存失败：${error.message}`); }
  });
  box.append(input, row);
  input.focus();
  input.select();
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}


/* ---------------- 左栏拖拽（和委员页侧栏同一套手感） ---------------- */
function initRailResizer() {
  const handle = document.getElementById('railHandle');
  const rail = document.getElementById('rail');
  if (!handle || !rail) return;

  // 和委员页侧栏共用同一把宽度尺：两边拖过之后永远一样宽
  const MIN = 264;
  const MAX = 420;
  const DEF = 280;
  const KEY = 'my-agent:side-w';

  const apply = (px) => {
    const w = Math.max(MIN, Math.min(MAX, Math.round(px)));
    rail.style.setProperty('--rail-w', `${w}px`);
    return w;
  };
  apply(Number(localStorage.getItem(KEY)) || DEF);

  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', '拖动调整左栏宽度，双击复位');

  let active = null;
  let base = 0;
  let startX = 0;

  const width = () => parseFloat(getComputedStyle(rail).getPropertyValue('--rail-w')) || DEF;

  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    try { handle.setPointerCapture(event.pointerId); } catch {}
    active = event.pointerId;
    base = width();
    startX = event.clientX;
    handle.classList.add('dragging');
  });
  // 和委员页一样挂 document：不依赖指针捕获成功，也不依赖事件落在手柄上
  const move = (event) => {
    if (active === null || event.pointerId !== active) return;
    apply(base + (event.clientX - startX));
  };
  const end = (event) => {
    if (active === null) return;
    if (event && event.pointerId === active) apply(base + (event.clientX - startX));
    try { if (handle.hasPointerCapture(active)) handle.releasePointerCapture(active); } catch {}
    active = null;
    handle.classList.remove('dragging');
    localStorage.setItem(KEY, String(width()));
  };
  document.addEventListener('pointermove', move, { passive: true });
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);

  handle.addEventListener('dblclick', () => {
    apply(DEF);
    localStorage.setItem(KEY, String(DEF));
    toast(`左栏宽度复位到 ${DEF}px`);
  });

  handle.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.shiftKey ? 32 : 16;
    const next = apply(width() + (event.key === 'ArrowRight' ? step : -step));
    localStorage.setItem(KEY, String(next));
  });
}

initRailResizer();
load().catch((error) => { $('body').append(el('div', 'note', `加载失败：${error.message}`)); });
// 实时：外部改动（别的页面、内核写盘）也会推 state；弹窗打开或表单有未保存输入时不重画。
const refreshLive = debounce(() => {
  if (document.hidden) return;
  if (document.querySelector('.modal:not(.hidden)')) return;
  if (formDirty) return;
  load().catch(() => {});
}, 500);
connectLive((message) => { if (message.type === 'state') refreshLive(); });
