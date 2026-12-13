// 表现统计页：拉一次 /api/stats，画四张表；不做自动刷新，免得看起来在实时花钱。
const $ = (id) => document.getElementById(id);
const fmt = (value) => (value === null || value === undefined ? '—' : new Intl.NumberFormat('zh-CN').format(value));
const ms = (value) => (value === null || value === undefined ? '—' : value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function table(headers, rows) {
  const wrap = document.createElement('div');
  if (rows.length === 0) { wrap.className = 'note'; wrap.textContent = '这段时间没有记录'; return wrap; }
  const table = document.createElement('table');
  const thead = document.createElement('tr');
  for (const [label, cls] of headers) {
    const th = document.createElement('th');
    th.textContent = label;
    if (cls) th.className = cls;
    thead.append(th);
  }
  table.append(thead);
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const [index, cell] of row.entries()) {
      const td = document.createElement('td');
      if (headers[index][1]) td.className = headers[index][1];
      if (cell instanceof Node) td.append(cell); else td.textContent = String(cell ?? '');
      tr.append(td);
    }
    table.append(tr);
  }
  wrap.append(table);
  return wrap;
}

async function render(days) {
  document.querySelectorAll('[data-days]').forEach((button) => button.classList.toggle('primary', Number(button.dataset.days) === days));
  let data;
  try {
    const response = await fetch(`/api/stats?days=${days}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    data = await response.json();
  } catch (error) {
    $('totals').textContent = `读不到统计：${error.message}`;
    return;
  }
  $('window').textContent = `${data.window.since.slice(0, 10)} 至 ${data.window.until.slice(0, 10)} · ${data.files} 个会话文件`;
  $('totals').textContent = `共 ${fmt(data.totals.turns)} 轮（失败 ${fmt(data.totals.errors)}）· 工具 ${fmt(data.totals.toolCalls)} 次（失败 ${fmt(data.totals.toolErrors)}）· 合计 ${fmt(data.totals.tokens)} token`;

  $('models').replaceChildren(table(
    [['模型', 'mono'], ['角色'], ['轮数', 'num'], ['失败', 'num'], ['平均耗时', 'num'], ['首 token', 'num'], ['输入', 'num'], ['输出', 'num'], ['缓存', 'num'], ['推理', 'num'], ['合计', 'num'], ['费用', 'num']],
    data.byModel.map((item) => [
      item.model, item.role ?? '—', fmt(item.turns), fmt(item.errors), ms(item.avgDurationMs), ms(item.avgFirstTokenMs),
      fmt(item.prompt), fmt(item.completion), fmt(item.cached), fmt(item.reasoning), fmt(item.total),
      item.cost === null ? '未配价格' : item.cost.toFixed(2),
    ]),
  ));

  $('tools').replaceChildren(table(
    [['工具', 'mono'], ['调用', 'num'], ['失败', 'num'], ['失败率', 'num'], ['平均耗时', 'num'], ['返回字节', 'num']],
    data.byTool.map((item) => [item.tool, fmt(item.calls), fmt(item.errors), `${(item.errorRate * 100).toFixed(1)}%`, ms(item.avgMs), fmt(item.bytes)]),
  ));

  $('days').replaceChildren(table(
    [['日期'], ['轮数', 'num'], ['失败', 'num'], ['token', 'num']],
    data.byDay.map((item) => [item.day, fmt(item.turns), fmt(item.errors), fmt(item.total)]),
  ));

  $('errors').replaceChildren(table(
    [['错误码', 'mono'], ['次数', 'num']],
    data.errorsByCode.map((item) => [item.code, fmt(item.count)]),
  ));
}

document.querySelectorAll('[data-days]').forEach((button) => {
  button.addEventListener('click', () => render(Number(button.dataset.days)));
});
render(7);
