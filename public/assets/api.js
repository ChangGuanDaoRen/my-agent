export async function api(path, options = {}) {
  // no-store：面板数据是实时的，浏览器缓存会让「刚确认的记忆」刷新后仍看不到。
  const response = await fetch(path, { headers: { 'content-type': 'application/json' }, cache: 'no-store', ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

export const h = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 屏幕上的字都能选中复制之后，点一下卡片/行会连带导航走。
// 拖动选过字就别跳走，让用户把字复制完。
export function hasSelection() {
  const selection = window.getSelection();
  return Boolean(selection && selection.toString().trim());
}

export const when = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';

export function fmtUptime(sec) {
  const s = Number(sec) || 0;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** token 数：不到一千写整数，别显示「0.0k」；超过一千才用 k。 */
export function fmtK(n) {
  const value = Number(n) || 0;
  if (value < 1000) return String(Math.round(value));
  return `${(value / 1000).toFixed(1)}k`;
}

let toastTimer = null;
export function toast(text) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
}

export function downloadJson(value, filename) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
