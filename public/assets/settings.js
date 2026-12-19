import { api, h, toast } from './api.js';
import { connectLive, debounce } from './live.js';

let state = null;
let info = null;
let log = null;
let today = null;
const TABS = new Set(['model', 'mcp', 'skills', 'logs']);
let tab = TABS.has(location.hash.slice(1)) ? location.hash.slice(1) : 'model';
let skills = [];
let editingSkill = null;
let providerConfigs = {};
// 每个提供方最近一次「测试」结果：写进卡片里的常驻提示（不随 toast 3.6 秒消失，状态刷新重画也还在）。
const providerTestNotes = new Map();
let providerModalOpen = false;
// 表单里有没保存的输入：有就不重画，否则一轮跑完推来的 state 会把刚打的一半内容冲掉。
// 每次主动重画（切标签、保存后）都会把它清掉，见 render() 末尾。
let formDirty = false;

const $ = (id) => document.getElementById(id);

async function load() {
  const [stateData, infoData, logData, todayData, mcpData, configData] = await Promise.all([
    api('/api/state'),
    api('/api/info').catch(() => null),
    api('/api/logs').catch(() => ({ log: null })),
    api('/api/today').catch(() => null),
    api('/api/mcp').catch(() => ({ mcp: null })),
    api('/api/models/config').catch(() => ({ providers: {} })),
  ]);
  state = stateData;
  // state 里只给 MCP 的名字/传输/入口；环境变量与 headers 只在设置页单独取。
  if (mcpData.mcp) state.mcp = mcpData.mcp;
  providerConfigs = configData.providers ?? {};
  info = infoData;
  log = logData.log;
  today = todayData;
  render();
}

function render() {
  // 标签是链接（href="#model" …）：能中键新开、浏览先后退也能回来；这里只同步选中态
  for (const link of document.querySelectorAll('#tabs .tab')) {
    const on = link.dataset.tab === tab;
    link.setAttribute('aria-selected', on ? 'true' : 'false');
    link.tabIndex = on ? 0 : -1;
  }
  $('body').setAttribute('aria-labelledby', `tab-${tab}`);
  if (tab === 'model') renderModel();
  if (tab === 'mcp') renderMcp();
  if (tab === 'skills') renderSkills();
  if (tab === 'logs') renderLogs();
  formDirty = false;
}

// 加载失败不再把整页换掉一行字：给错误原因和一个「重新加载」按钮。
function renderLoadError(error) {
  $('body').innerHTML = `<div class="card load-error"><div class="grow"><div class="t">设置读不出来</div><div class="s">${h(error.message)}</div></div><button class="btn primary" id="retryLoad">重新加载</button></div>`;
  $('retryLoad').onclick = (event) => { event.target.disabled = true; event.target.textContent = '重新加载中…'; load().catch(renderLoadError); };
}

// 只要在表单区里动过手就算脏，不区分是哪个字段。
document.addEventListener('input', (event) => {
  if (event.target.closest('#body')) formDirty = true;
});

const PROVIDER_PRESETS = [
  { name: 'openai', displayName: 'OpenAI', baseURL: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY' },
  { name: 'deepseek', displayName: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', keyEnv: 'DEEPSEEK_API_KEY' },
  { name: 'openrouter', displayName: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
  { name: 'dashscope', displayName: '阿里云百炼', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyEnv: 'DASHSCOPE_API_KEY' },
  { name: 'zhipu', displayName: '智谱', baseURL: 'https://open.bigmodel.cn/api/paas/v4', keyEnv: 'ZHIPU_API_KEY' },
  { name: 'llama-cpp', displayName: '本地 llama.cpp', baseURL: 'http://127.0.0.1:8080/v1', keyEnv: '', local: true },
  { name: 'ollama', displayName: '本地 Ollama', baseURL: 'http://127.0.0.1:11434/v1', keyEnv: '', local: true },
];

function renderModel() {
  const providers = Object.entries(state.models.providers);
  const cards = providers.map(([name, provider]) => {
    const config = providerConfigs[name] ?? null;
    const keyText = !config
      ? '密钥状态未知'
      : config.hasDirectKey
        ? (config.directKeyLocal ? '本地服务，不用密钥' : '密钥写在配置里')
        : config.hasKey
          ? '密钥已配置'
          : '缺密钥';
    const keyTitle = config?.keyEnv ? `环境变量 ${config.keyEnv}` : '';
    const keyClass = !config ? '' : config.hasKey ? 'ok' : 'bad';
    const isDefault = state.models.default.provider === name;
    const models = provider.models.map((model) => `<span class="kbd${isDefault && model === state.models.default.model ? ' default' : ''}" title="${h(model)}">${h(model)}</span>`).join(' ');
    // 显示名和内部 id 相同的时候不再重复一遍 id；不同才留作标签
    const same = (provider.displayName || name).toLowerCase() === name.toLowerCase();
    const testNote = providerTestNotes.get(name);
    return `<div class="member-card provider-card">
      <div class="top"><b title="${h(name)}">${h(provider.displayName || name)}</b>${same ? '' : `<span class="badge">${h(name)}</span>`}${isDefault ? '<span class="badge muted">默认</span>' : ''}</div>
      <div class="meta">${provider.models.length} 个模型 · <span class="provider-key ${keyClass}" title="${h(keyTitle)}">${h(keyText)}</span></div>
      <div class="meta mono provider-url" title="${h(config?.baseURL || '')}">${h(config?.baseURL || '（配置接口未加载）')}</div>
      <div class="model-chips">${models}</div>
      <div class="provider-actions">
        <button class="btn ghost sm" data-provider-test="${h(name)}">测试</button>
        <span class="test-note${testNote ? (testNote.ok ? ' ok' : ' bad') : ''}" data-provider-note="${h(name)}" title="${h(testNote?.text ?? '')}">${h(testNote?.text ?? '')}</span>
        <button class="btn ghost sm" data-provider-edit="${h(name)}">编辑</button>
        <button class="btn ghost sm danger" data-provider-del="${h(name)}">删除</button>
      </div>
    </div>`;
  }).join('');

  $('body').innerHTML = `
    <div class="card"><div class="section-title"><h2>全局默认模型</h2><span class="hint">新委员从这里起步</span><div class="grow"></div><button class="btn sm" id="refreshCapabilities" title="重新请求各提供方的 /models，更新思考档位与图片能力">刷新能力</button></div>
      <div class="row default-pick"><label for="defaultProvider">提供方</label><select id="defaultProvider"></select><label for="defaultModel">模型</label><select id="defaultModel"></select><button class="btn primary" id="saveDefault">保存默认</button></div>
      <div class="hint">已在用的委员不跟着变，去各自的设置页改模型。</div></div>
    <div class="card"><div class="section-title"><h2>模型提供方</h2><span class="hint" id="providerCount">${providers.length} 个</span><div class="grow"></div><button class="btn sm" id="newProvider">＋ 新建提供方</button></div>
      <div class="member-grid provider-grid">${cards || '<div class="empty">还没有提供方。点「新建提供方」加一个兼容端点。</div>'}</div></div>`;

  const provider = $('defaultProvider');
  const model = $('defaultModel');
  for (const name of Object.keys(state.models.providers)) {
    const config = providerConfigs[name];
    const option = document.createElement('option');
    option.value = name;
    option.textContent = `${state.models.providers[name].displayName || name}${config && !config.hasKey ? '（缺密钥）' : ''}`;
    provider.appendChild(option);
  }
  provider.value = state.models.default.provider;
  const fill = () => {
    model.innerHTML = '';
    const ids = state.models.providers[provider.value]?.models ?? [];
    for (const id of ids) { const option = document.createElement('option'); option.value = id; option.textContent = id; model.appendChild(option); }
    model.value = ids.includes(state.models.default.model) ? state.models.default.model : (ids[0] ?? '');
  };
  provider.onchange = fill; fill();
  $('saveDefault').onclick = async () => {
    if (!model.value) return toast('这个提供方没有可选模型');
    try {
      await api('/api/models/default', { method: 'POST', body: JSON.stringify({ provider: provider.value, model: model.value }) });
      await load(); toast('默认模型已保存');
    } catch (error) { toast(`保存失败：${error.message}`); }
  };
  $('newProvider').onclick = () => openProviderForm(null);
  $('refreshCapabilities').onclick = async () => {
    const button = $('refreshCapabilities');
    button.disabled = true; button.textContent = '刷新中…';
    try {
      const result = await api('/api/models/refresh', { method: 'POST', body: '{}' });
      await load(); toast(`已刷新 ${result.providers} 个提供方的能力`);
    } catch (error) {
      toast(`刷新失败：${error.message}`);
    } finally {
      button.disabled = false; button.textContent = '刷新能力';
    }
  };

  for (const button of document.querySelectorAll('[data-provider-test]')) button.onclick = () => testProvider(button.dataset.providerTest, button);
  for (const button of document.querySelectorAll('[data-provider-edit]')) button.onclick = () => openProviderForm(button.dataset.providerEdit);
  for (const button of document.querySelectorAll('[data-provider-del]')) button.onclick = () => deleteProvider(button.dataset.providerDel);
}

async function testProvider(name, button) {
  const oldText = button.textContent;
  const note = document.querySelector(`[data-provider-note="${CSS.escape(name)}"]`);
  const setNote = (text, ok) => {
    providerTestNotes.set(name, { text, ok });
    if (!note) return;
    note.textContent = text;
    note.className = `test-note ${ok ? 'ok' : 'bad'}`;
    note.title = text;
  };
  button.disabled = true; button.textContent = '测试中…';
  try {
    const result = await api(`/api/models/providers/${encodeURIComponent(name)}/test`, { method: 'POST', body: '{}' });
    const text = result.ok ? `${name} 连上了：${result.count} 个模型` : `失败：${result.error ?? '未知错误'}`;
    setNote(text, Boolean(result.ok));
    toast(text);
  } catch (error) {
    const text = `测试失败：${error.message}`;
    setNote(text, false);
    toast(text);
  } finally {
    button.disabled = false; button.textContent = oldText;
  }
}

async function deleteProvider(name) {
  const yes = await ask({ title: `删除提供方「${name}」？`, text: '还有委员在用它，或者它是全局默认，会先被拒绕。', ok: '删除' });
  if (!yes) return;
  try {
    await api(`/api/models/providers/${encodeURIComponent(name)}`, { method: 'DELETE' });
    await load(); toast('已删除');
  } catch (error) { toast(`删除失败：${error.message}`); }
}

function addModelRow(container, model = {}) {
  const row = document.createElement('div');
  row.className = 'model-row';
  const image = model.image === true || (Array.isArray(model.input) && model.input.includes('image'));
  row.innerHTML = `
    <input data-field="id" value="${h(model.id ?? '')}" placeholder="模型 id，例如 gpt-4o-mini" autocomplete="off">
    <input data-field="contextWindow" type="number" min="1" step="1" value="${h(model.contextWindow ?? 128000)}" title="上下文窗口（tokens）">
    <input data-field="maxTokens" type="number" min="1" step="1" value="${h(model.maxTokens ?? 16384)}" title="最大输出（tokens）">
    <label class="check"><input data-field="reasoning" type="checkbox" ${model.reasoning === true ? 'checked' : ''}>思考</label>
    <label class="check"><input data-field="image" type="checkbox" ${image ? 'checked' : ''}>图片</label>
    <button class="btn ghost sm danger" data-remove="1" title="移除这一行">移除</button>`;
  row.querySelector('[data-remove]').onclick = () => row.remove();
  container.append(row);
  return row;
}

function readModelRows(container) {
  return [...container.querySelectorAll('.model-row')].map((row) => ({
    id: row.querySelector('[data-field="id"]').value.trim(),
    contextWindow: row.querySelector('[data-field="contextWindow"]').value,
    maxTokens: row.querySelector('[data-field="maxTokens"]').value,
    reasoning: row.querySelector('[data-field="reasoning"]').checked,
    image: row.querySelector('[data-field="image"]').checked,
  })).filter((model) => model.id !== '');
}

function openProviderForm(name) {
  const config = name ? providerConfigs[name] : null;
  if (name && !config) return toast('没有这个提供方');
  providerModalOpen = true;
  const mask = document.createElement('div');
  mask.className = 'modal';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', name ? `编辑提供方 ${name}` : '新建提供方');
  const box = document.createElement('form');
  box.className = 'modal-box provider-form form';
  const local = config?.hasDirectKey === true;
  box.innerHTML = `
    <h3>${name ? `编辑提供方：${h(name)}` : '新建提供方'}</h3>
    <div class="hint">只支持 OpenAI Chat Completions 兼容端点。名字、URL 和模型 id 都会原样用于请求；密钥不会写进 models.json。</div>
    ${name ? '' : `<label for="pvPreset">常用预设（可选）</label><select id="pvPreset"><option value="">自定义</option>${PROVIDER_PRESETS.map((preset) => `<option value="${h(preset.name)}">${h(preset.displayName)}（${h(preset.baseURL)}）</option>`).join('')}</select>`}
    <label for="pvName">名字（内部 id）</label><input id="pvName" value="${h(name ?? '')}" placeholder="例如 my-gateway" autocomplete="off" ${name ? 'readonly' : ''}>
    <label for="pvDisplay">显示名</label><input id="pvDisplay" value="${h(config?.displayName ?? '')}" placeholder="例如 我的网关" autocomplete="off">
    <label for="pvBase">Base URL</label><input id="pvBase" value="${h(config?.baseURL ?? '')}" placeholder="https://api.example.com/v1" autocomplete="off">
    <label class="check" for="pvLocal"><input id="pvLocal" type="checkbox" ${local ? 'checked' : ''}>本地服务，不需要真密钥（写占位 apiKey）</label>
    <div id="pvKeyFields">
      <label for="pvKeyEnv">密钥环境变量名</label><input id="pvKeyEnv" value="${h(config?.keyEnv ?? '')}" placeholder="例如 MY_GATEWAY_API_KEY" autocomplete="off">
      <label for="pvKeyValue">密钥值（可选，只写入 vault.json，不回显）</label><input id="pvKeyValue" type="password" value="" placeholder="${config?.hasKey ? '留空表示不改' : '粘贴一次，之后不再显示'}" autocomplete="new-password">
      <div class="hint">环境变量名可留空：填了密钥值就自动用「提供方名_API_KEY」。</div>
      <div class="hint">密钥存到 <code>C:/agent/key/vault.json</code> 的 env.&lt;名字&gt;；models.json 里只留变量名。</div>
    </div>
    <div class="section-title"><h2>模型</h2><div class="grow"></div><button type="button" class="btn sm" id="pvFetch">拉取模型列表</button><button type="button" class="btn sm" id="pvAddModel">添加一行</button></div>
    <div class="hint" id="pvDiscover">拉取会请求 Base URL 的 /models；拉不到也可以手动填。</div>
    <div class="model-head"><span>模型 id</span><span>上下文</span><span>最大输出</span><span>思考</span><span>图片</span><span></span></div>
    <div id="pvModels"></div>
    <div class="row"><button type="button" class="btn" id="pvCancel">取消</button><button type="submit" class="btn primary" id="pvSave">保存</button></div>`;
  mask.append(box);
  mask.onclick = (event) => { if (event.target === mask) closeProviderForm(mask); };
  const onKey = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); closeProviderForm(mask); }
  };
  document.addEventListener('keydown', onKey);
  mask._onKey = onKey;
  document.body.append(mask);
  (name ? box.querySelector('#pvDisplay') : box.querySelector('#pvName'))?.focus();

  const rows = box.querySelector('#pvModels');
  for (const model of config?.models ?? []) addModelRow(rows, model);
  if (!config?.models?.length) addModelRow(rows, {});

  const localBox = box.querySelector('#pvLocal');
  const keyFields = box.querySelector('#pvKeyFields');
  const syncLocal = () => { keyFields.classList.toggle('hidden', localBox.checked); };
  localBox.onchange = syncLocal; syncLocal();
  const presetBox = box.querySelector('#pvPreset');
  if (presetBox) presetBox.onchange = () => {
    const preset = PROVIDER_PRESETS.find((item) => item.name === presetBox.value);
    if (!preset) return;
    box.querySelector('#pvName').value = preset.name;
    box.querySelector('#pvDisplay').value = preset.displayName;
    box.querySelector('#pvBase').value = preset.baseURL;
    box.querySelector('#pvKeyEnv').value = preset.keyEnv;
    localBox.checked = preset.local === true;
    syncLocal();
  };

  box.querySelector('#pvAddModel').onclick = () => addModelRow(rows, {});
  box.querySelector('#pvCancel').onclick = () => closeProviderForm(mask);
  box.querySelector('#pvFetch').onclick = async () => {
    const button = box.querySelector('#pvFetch');
    const status = box.querySelector('#pvDiscover');
    button.disabled = true; button.textContent = '拉取中…';
    status.textContent = '正在请求 /models…';
    try {
      const result = await api('/api/models/providers/discover', {
        method: 'POST',
        body: JSON.stringify({
          baseURL: box.querySelector('#pvBase').value.trim(),
          keyEnv: box.querySelector('#pvKeyEnv').value.trim(),
          keyValue: box.querySelector('#pvKeyValue').value.trim(),
          local: localBox.checked,
        }),
      });
      const existing = new Set(readModelRows(rows).map((model) => model.id));
      let added = 0;
      for (const model of result.models ?? []) {
        if (existing.has(model.id)) continue;
        addModelRow(rows, model);
        existing.add(model.id);
        added += 1;
      }
      status.textContent = `端点返回 ${result.models.length} 个模型，新增 ${added} 行；已有的保留。`;
    } catch (error) {
      status.textContent = `拉取失败：${error.message}。可以手动填模型 id。`;
    } finally {
      button.disabled = false; button.textContent = '拉取模型列表';
    }
  };

  // 回车即保存：表单交上来的和点按钮是同一条路
  box.onsubmit = async (event) => {
    event.preventDefault();
    const save = box.querySelector('#pvSave');
    const models = readModelRows(rows);
    if (models.length === 0) return toast('至少加一个模型');
    save.disabled = true; save.textContent = '保存中…';
    try {
      const result = await api('/api/models/providers', {
        method: 'POST',
        body: JSON.stringify({
          name: box.querySelector('#pvName').value.trim(),
          displayName: box.querySelector('#pvDisplay').value.trim(),
          baseURL: box.querySelector('#pvBase').value.trim(),
          keyEnv: box.querySelector('#pvKeyEnv').value.trim(),
          keyValue: localBox.checked ? '' : box.querySelector('#pvKeyValue').value.trim(),
          local: localBox.checked,
          create: !name,
          models,
        }),
      });
      closeProviderForm(mask);
      await load();
      toast(result.defaultChanged ? `提供方已保存；默认模型改成 ${result.default.model}` : '提供方已保存');
    } catch (error) {
      toast(`保存失败：${error.message}`);
      save.disabled = false; save.textContent = '保存';
    }
  };
}

function closeProviderForm(mask) {
  providerModalOpen = false;
  if (mask._onKey) document.removeEventListener('keydown', mask._onKey);
  mask.remove();
}

function renderMcp() {
  const rows = Object.entries(state.mcp).map(([name, config]) => `<tr><td><b>${h(name)}</b></td><td>${h(config.transport || 'stdio')}</td><td class="mono" title="${h(config.command || config.url || '')}">${h(config.command || config.url || '')}</td><td><button class="btn ghost sm" data-test="${h(name)}">测试</button><span class="test-note" data-note="${h(name)}"></span><button class="btn ghost sm" data-edit="${h(name)}">编辑</button><button class="btn ghost sm danger" data-del="${h(name)}">删除</button></td></tr>`).join('');
  $('body').innerHTML = `
    <div class="card"><div class="section-title"><h2>MCP 服务器</h2><span class="hint">${Object.keys(state.mcp).length} 个</span></div>
      <div class="table-wrap"><table><thead><tr><th>名字</th><th>传输</th><th>入口</th><th>操作</th></tr></thead><tbody>${rows || '<tr><td colspan="4" class="empty">目录为空</td></tr>'}</tbody></table></div></div>
    <form class="card" id="mcpForm" novalidate><div class="section-title"><h2 id="mcpFormTitle">新增 MCP</h2></div>
      <label for="mcpName">名字</label><input id="mcpName" placeholder="例如 github" autocomplete="off">
      <label for="mcpTransport">传输</label><select id="mcpTransport"><option value="stdio">stdio</option></select>
      <div id="stdioFields"><label for="mcpCommand">command</label><input id="mcpCommand" placeholder="C:\\path\\to\\server.exe" autocomplete="off"><label for="mcpArgs">args（每行一个参数）</label><textarea id="mcpArgs" rows="3"></textarea><label for="mcpEnv">env（JSON，可选）</label><textarea id="mcpEnv" rows="2"></textarea></div>
      <div class="form-actions"><button type="submit" class="btn primary" id="saveMcp">保存</button><button type="button" class="btn" id="resetMcp">清空</button></div>
      <div class="hint">测试会启动一次服务器并 tools/list；编辑同名会覆盖。配置明文存 data/mcp.json。内核目前只支持 stdio 传输。</div></form>`;
  // 测试结果不再只活 3 秒：写回那一行的名字后面，下次测试或重新进页才换
  for (const button of document.querySelectorAll('[data-test]')) button.onclick = async () => {
    const note = document.querySelector(`[data-note="${CSS.escape(button.dataset.test)}"]`);
    button.disabled = true; button.textContent = '测试中…';
    if (note) { note.textContent = ''; note.className = 'test-note'; }
    try {
      const result = await api(`/api/mcp/${button.dataset.test}/test`, { method: 'POST', body: '{}' });
      const text = result.ok ? `${result.tools.length} 个工具` : `失败：${result.error ?? '未知错误'}`;
      if (note) { note.textContent = text; note.className = `test-note ${result.ok ? 'ok' : 'bad'}`; note.title = text; }
      else toast(text);
    } catch (error) {
      if (note) { note.textContent = `失败：${error.message}`; note.className = 'test-note bad'; note.title = error.message; }
      else toast(`失败：${error.message}`);
    } finally { button.disabled = false; button.textContent = '测试'; }
  };
  for (const button of document.querySelectorAll('[data-del]')) button.onclick = async () => {
    const name = button.dataset.del;
    const yes = await ask({ title: `删除 MCP「${name}」？`, text: '配置会从 data/mcp.json 里拿掉，用到它的委员下次开会话就没了。', ok: '删除' });
    if (!yes) return;
    try {
      await api(`/api/mcp/${name}`, { method: 'DELETE' });
      await load(); toast('已删除');
    } catch (error) { toast(`删除失败：${error.message}`); }
  };
  for (const button of document.querySelectorAll('[data-edit]')) button.onclick = () => fill(button.dataset.edit);
  $('mcpForm').onsubmit = (event) => { event.preventDefault(); save(); };
  $('resetMcp').onclick = reset;
}

async function renderSkills() {
  let data;
  try { data = await api('/api/skills'); }
  catch (error) {
    if (tab === 'skills') $('body').innerHTML = `<div class="empty">读取技能库失败：${h(error.message)}</div>`;
    return;
  }
  // 技能列表是异步拉的：用户可能在请求回来前已经切到别的标签，别把页面覆盖回去。
  if (tab !== 'skills') return;
  skills = data.skills ?? [];
  const rows = skills.map((skill) => `<tr><td><b>${h(skill.name)}</b></td><td title="${h(skill.description || '')}">${h(skill.description || '')}</td><td><button class="btn ghost sm" data-skill-edit="${h(skill.id)}">编辑</button><button class="btn ghost sm danger" data-skill-del="${h(skill.id)}">删除</button></td></tr>`).join('');
  const editing = skills.find((item) => item.id === editingSkill) ?? null;
  $('body').innerHTML = `
    <div class="card"><div class="section-title"><h2>技能库</h2><span class="hint">${skills.length} 条</span></div>
      <div class="table-wrap"><table><thead><tr><th>名字</th><th>说明</th><th>操作</th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="empty">技能库为空</td></tr>'}</tbody></table></div></div>
    <form class="card" id="skillForm" novalidate><div class="section-title"><h2>${editing ? `编辑：${h(editing.name)}` : '新增技能'}</h2></div>
      <label for="skillName">名字</label><input id="skillName" value="${editing ? h(editing.name) : ''}" placeholder="例如 审稿" autocomplete="off">
      <label for="skillDesc">一句话说明</label><input id="skillDesc" value="${editing ? h(editing.description || '') : ''}" autocomplete="off">
      <label for="skillContent">内容（什么时候用、怎么做、输出什么）</label><textarea id="skillContent" rows="8">${editing ? h(editing.content || '') : ''}</textarea>
      <div class="form-actions"><button type="submit" class="btn primary" id="saveSkill">保存</button><button type="button" class="btn" id="resetSkill">${editing ? '放弃编辑' : '清空'}</button></div>
      <div class="hint">技能库是全局的；委员在「委员设置 → 技能」里勾选。提示词里只放名字、用途和全文路径，正文存 data/skills/&lt;id&gt;.md，委员需要时自己 read。</div></form>`;

  for (const button of document.querySelectorAll('[data-skill-edit]')) button.onclick = () => { editingSkill = button.dataset.skillEdit; renderSkills(); };
  for (const button of document.querySelectorAll('[data-skill-del]')) button.onclick = async () => {
    const yes = await ask({ title: '删除这个技能？', text: '所有委员对它的勾选也会一起清掉。', ok: '删除' });
    if (!yes) return;
    try {
      await api(`/api/skills/${button.dataset.skillDel}`, { method: 'DELETE' });
      editingSkill = null;
      await renderSkills();
      toast('已删除');
    } catch (error) { toast(`删除失败：${error.message}`); }
  };
  $('resetSkill').onclick = () => { editingSkill = null; renderSkills(); };
  $('skillForm').onsubmit = async (event) => {
    event.preventDefault();
    const name = $('skillName').value.trim();
    if (!name) { toast('技能名不能为空'); $('skillName').focus(); return; }
    try {
      await api('/api/skills', { method: 'POST', body: JSON.stringify({ id: editingSkill ?? undefined, name, description: $('skillDesc').value, content: $('skillContent').value }) });
      editingSkill = null;
      await renderSkills();
      toast('已保存');
    } catch (error) { toast(`保存失败：${error.message}`); }
  };
}

function reset() {
  $('mcpFormTitle').textContent = '新增 MCP';
  for (const id of ['mcpName', 'mcpCommand', 'mcpArgs', 'mcpEnv']) $(id).value = '';
  $('mcpTransport').value = 'stdio';
}

function fill(name) {
  const config = state.mcp[name];
  if (!config) return;
  $('mcpFormTitle').textContent = `编辑 MCP：${name}`;
  $('mcpName').value = name;
  $('mcpTransport').value = config.transport || 'stdio';
  $('mcpCommand').value = config.command || '';
  $('mcpArgs').value = (config.args || []).join('\n');
  $('mcpEnv').value = config.env ? JSON.stringify(config.env, null, 2) : '';
}

async function save() {
  const name = $('mcpName').value.trim();
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) return toast('名字只能是字母数字下划线中划线，1-32 位');
  const transport = $('mcpTransport').value;
  if (transport !== 'stdio') return toast('内核目前只支持 stdio 传输');
  const config = { transport };
  if (transport === 'stdio') {
    config.command = $('mcpCommand').value.trim();
    if (!config.command) return toast('先填 command');
    // 每行一个参数：路径里的空格不会被拆开。
    config.args = $('mcpArgs').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if ($('mcpEnv').value.trim()) { try { config.env = JSON.parse($('mcpEnv').value); } catch { return toast('env 不是合法 JSON'); } }
  }
  try {
    await api('/api/mcp', { method: 'POST', body: JSON.stringify({ name, config }) });
    await load(); toast('MCP 已保存');
  } catch (error) { toast(`保存失败：${error.message}`); }
}

function renderLogs() {
  // 不自动滚动：重画（实时刷新、手动刷新）后原样停在原来的滚动位置，不跟随新行跳到底。
  const previous = document.querySelector('#body .raw');
  const keepTop = previous ? previous.scrollTop : 0;
  $('body').innerHTML = `<div class="card"><div class="section-title"><h2>运行日志</h2><span class="hint" title="${h(log?.file ?? '暂无')}">${h(log?.file ?? '暂无')}</span><span class="hint">今日错误 ${today?.errors ?? 0} 次</span><div class="grow"></div><button class="btn sm" id="reloadLog">刷新</button></div><pre class="raw">${h((log?.lines ?? []).join('\n') || '没有日志')}</pre></div>`;
  const pre = document.querySelector('#body .raw');
  if (pre) pre.scrollTop = keepTop;
  $('reloadLog').onclick = async () => {
    const button = $('reloadLog');
    button.disabled = true; button.textContent = '刷新中…';
    try {
      const data = await api('/api/logs');
      log = data.log;
      renderLogs();
    } catch (error) { toast(`刷新失败：${error.message}`); }
    finally { button.disabled = false; button.textContent = '刷新'; }
  };
}

// 统一的确认框：替掉原生 confirm，和被删对象的卡片用同一套壳，Esc 取消、回车确认。
function ask({ title, text, ok = '确定' }) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'modal';
    mask.setAttribute('role', 'dialog');
    mask.setAttribute('aria-modal', 'true');
    mask.innerHTML = `<div class="modal-box confirm-box form"><div class="t">${h(title)}</div>${text ? `<div class="s">${h(text)}</div>` : ''}<div class="row"><button type="button" class="btn" id="cfNo">取消</button><button type="button" class="btn danger solid" id="cfYes">${h(ok)}</button></div></div>`;
    const done = (value) => {
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(value);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') { event.preventDefault(); done(false); }
      else if (event.key === 'Enter') { event.preventDefault(); done(true); }
    };
    mask.onclick = (event) => { if (event.target === mask) done(false); };
    mask.querySelector('#cfNo').onclick = () => done(false);
    mask.querySelector('#cfYes').onclick = () => done(true);
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    mask.querySelector('#cfYes').focus();
  });
}

load().catch(renderLoadError);

// 标签是链接，hash 是唯一真相：键盘左右键在标签间跑，焦点也跟着跑
$('tabs').addEventListener('keydown', (event) => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  const links = [...document.querySelectorAll('#tabs .tab')];
  const index = links.indexOf(document.activeElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? links.length - 1
      : (index + (event.key === 'ArrowRight' ? 1 : -1) + links.length) % links.length;
  links[next].focus();
  links[next].click();
});

// 切标签：有没保存的输入就先问一句，不默认把它丢掉
addEventListener('hashchange', () => {
  const next = location.hash.slice(1);
  if (!TABS.has(next) || next === tab) return;
  if (!formDirty) { tab = next; render(); return; }
  const from = tab;
  ask({ title: '这一页还有没保存的输入', text: '切走就丢了。', ok: '不保存，切走' })
    .then((yes) => {
      if (yes) { tab = next; render(); }
      else history.replaceState(null, '', `#${from}`);
    });
});

// 关页 / 刷新的同一种防护
addEventListener('beforeunload', (event) => {
  if (!formDirty) return;
  event.preventDefault();
  event.returnValue = '';
});

// 实时刷新：正在编辑技能或 MCP 表单时不打断，其余变化收到就重拉。
const refreshLive = debounce(() => {
  if (document.hidden) return;
  if (editingSkill || providerModalOpen || formDirty) return;
  load().catch(() => {});
}, 500);
connectLive((message) => { if (message.type === 'state') refreshLive(); });
