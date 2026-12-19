// 工具结果治理、图片落盘、tool 消息组装与 Tool Journal 可恢复消息辅助。
import fs from 'node:fs';
import pathMod from 'node:path';
import crypto from 'node:crypto';
import { ROOT_DIR } from './attachments.mjs';
import { governToolOutput } from '../context/index.mjs';

const TOOL_RESULT_GOVERN_LIMIT = 8000;
const IMAGE_INLINE_MAX_BYTES = 4 * 1024 * 1024;
const IMAGE_MAX_COUNT = 4;
const IMAGE_EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };

function toolResultsDir() {
  return pathMod.join(ROOT_DIR, 'temp', 'mcp-results');
}

function saveToolArtifact(callId, text) {
  try {
    const dir = pathMod.join(toolResultsDir(), 'tools');
    fs.mkdirSync(dir, { recursive: true });
    const safe = String(callId ?? 'tool').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'tool';
    const file = pathMod.join(dir, `${safe}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}.txt`);
    fs.writeFileSync(file, text, 'utf8');
    return file;
  } catch { return null; }
}

/** 大工具结果的分类治理：超过阈值才走；按类别保留摘录并落盘全文；没有真实恢复路径时不裁。 */
export function governToolResultText({ tool = '', text = '', callId = '' } = {}) {
  const raw = String(text ?? '');
  if (raw.length <= TOOL_RESULT_GOVERN_LIMIT) return { text: raw, category: null, truncated: false, savedFile: null };
  let governed;
  try { governed = governToolOutput({ tool, text: raw, maxChars: TOOL_RESULT_GOVERN_LIMIT }); } catch { return { text: raw, category: null, truncated: false, savedFile: null }; }
  if (!governed.truncated) return { text: raw, category: governed.category, truncated: false, savedFile: null };
  const file = saveToolArtifact(callId, raw);
  if (!file) return { text: raw, category: governed.category, truncated: false, savedFile: null };
  const note = `\n\n（工具输出较长：按类别「${governed.category}」保留摘录；原文 ${raw.length} 字符 / ${Buffer.byteLength(raw, 'utf8')} 字节已存盘：${file}；需要时用 read 分段读全文）`;
  return { text: `${governed.excerpt}${note}`, category: governed.category, truncated: true, savedFile: file };
}

export function persistToolImages(callId, images = []) {
  const list = Array.isArray(images) ? images : [];
  const out = [];
  for (let index = 0; index < Math.min(list.length, IMAGE_MAX_COUNT); index += 1) {
    const image = list[index];
    if (!image || typeof image.data !== 'string' || image.data === '') continue;
    let buffer;
    try { buffer = Buffer.from(image.data, 'base64'); } catch { continue; }
    if (buffer.length === 0) continue;
    const mimeType = String(image.mimeType || 'image/png').toLowerCase();
    const ext = IMAGE_EXT_BY_MIME[mimeType] ?? 'png';
    let file = null;
    try {
      const dir = pathMod.join(toolResultsDir(), 'images');
      fs.mkdirSync(dir, { recursive: true });
      const safe = String(callId ?? 'tool').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'tool';
      file = pathMod.join(dir, `${safe}-${index}.${ext}`);
      fs.writeFileSync(file, buffer);
    } catch { file = null; }
    out.push({ path: file, mimeType, bytes: buffer.length, data: image.data, inline: buffer.length <= IMAGE_INLINE_MAX_BYTES });
  }
  if (list.length > IMAGE_MAX_COUNT) out.push({ overflow: list.length - IMAGE_MAX_COUNT });
  return out;
}

export function buildToolMessageContent({ text, images = [], vision = true } = {}) {
  const real = images.filter((item) => typeof item.mimeType === 'string');
  const overflow = images.find((item) => Number.isInteger(item.overflow))?.overflow ?? 0;
  if (real.length === 0 && overflow === 0) return { content: text };
  const describe = real.map((item, index) => `第 ${index + 1} 张：${item.mimeType}，${item.bytes} 字节${item.path ? `，文件 ${item.path}` : ''}`).join('；');
  const more = overflow > 0 ? `；另有 ${overflow} 张图片因数量上限未处理` : '';
  if (!vision) {
    return { content: `${text}\n\n（工具返回了 ${real.length} 张图片，但当前模型不支持图像输入，看不到图片内容：${describe}${more}。不要假装看过图；要看图请换支持视觉的模型。）` };
  }
  const parts = [{ type: 'text', text: `${text}\n\n（工具返回了 ${real.length} 张图片，已随本条消息附图：${describe}${more}）` }];
  for (const item of real) {
    if (item.inline) parts.push({ type: 'image_url', image_url: { url: `data:${item.mimeType};base64,${item.data}` } });
    else parts.push({ type: 'text', text: `（${item.mimeType} 图片 ${item.bytes} 字节超过内联上限，未发送图片本体；文件在 ${item.path}）` });
  }
  return { content: parts };
}

/** 日志里保存可恢复的 tool 消息；图片 base64 不落日志，只留 artifact 说明。 */
export function journalToolMessage(built) {
  const content = built?.content;
  if (typeof content === 'string') return { role: 'tool', content };
  if (Array.isArray(content)) {
    const parts = content.map((part) => (part?.type === 'image_url'
      ? { type: 'text', text: '（图片附件未在恢复日志中重复内联，请查看对应 temp/mcp-results/images 文件）' }
      : part));
    return { role: 'tool', content: parts };
  }
  return { role: 'tool', content: String(content ?? '') };
}

export function noteToolMessage(callId, text) {
  return { role: 'tool', tool_call_id: callId, content: String(text ?? '') };
}
