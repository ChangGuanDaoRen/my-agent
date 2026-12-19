// 附件/图片进模型消息的纯辅助逻辑（从 agent.mjs 抽出，保持原行为与导出兼容）。
import fs from 'node:fs';
import pathMod from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = pathMod.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = process.env.MY_AGENT_HOME
  ? pathMod.resolve(process.env.MY_AGENT_HOME)
  : pathMod.dirname(pathMod.dirname(HERE));

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const TEXT_ATTACHMENT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'json', 'jsonl', 'log', 'yml', 'yaml', 'xml', 'html', 'htm', 'ini', 'toml', 'js', 'ts', 'mjs', 'cjs', 'py', 'css', 'sh', 'bat', 'ps1']);
const OFFICE_ATTACHMENT_EXT = new Set(['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt']);
const ATTACHMENT_TEXT_MAX = 200 * 1024;

function imageAttachments(text) {
  const out = [];
  for (const match of String(text ?? '').matchAll(/!\[[^\]]*\]\(\/uploads\/([A-Za-z0-9._-]+)\)/g)) {
    const name = match[1];
    const ext = pathMod.extname(name).slice(1).toLowerCase().replace('jpg', 'jpeg');
    if (!IMAGE_EXT.has(ext)) continue;
    try {
      const buf = fs.readFileSync(pathMod.join(ROOT_DIR, 'data', 'uploads', name));
      out.push({ mime: `image/${ext}`, base64: buf.toString('base64'), name });
    } catch { /* 文件不在就当没有 */ }
  }
  return out;
}

/** 把非图片附件变成给模型看的文字说明（按存储名找：文本直接读，PDF 读 pdftotext 的 .txt，Office 明确说提不出来）。 */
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

export function withVision(text, model, attachmentList, declared) {
  const images = [];
  const seen = new Set();
  const add = (item) => {
    const key = String(item.name ?? '');
    if (key !== '' && seen.has(key)) return;
    if (key !== '') seen.add(key);
    images.push(item);
  };
  for (const item of imageAttachments(text)) add(item);
  const extra = (Array.isArray(attachmentList) ? attachmentList : [])
    .filter((item) => item && typeof item.url === 'string')
    .map((item) => ({
      name: item.url.split('/').pop(),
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
  const supportsVision = declared !== false;
  if (!supportsVision) {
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
