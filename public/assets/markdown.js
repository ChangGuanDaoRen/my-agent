// 零依赖 markdown 渲染（只给委员页用）。
// 原则：先转义、再拼标签；不引外部库、不执行任何 HTML。
// 支持：标题、粗体/斜体/删除线、行内代码、代码块、有序/无序列表、引用、
//       表格、水平线、链接（只放行 http/https）。
export function renderMarkdown(input) {
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
  const NL = String.fromCharCode(10);

  const inline = (raw) => {
    // 行内代码先抽出来占位，避免里面的 * _ 被当成强调
    const codes = [];
    let out = esc(raw).replace(/`([^`]+)`/g, (_, code) => {
      codes.push(code);
      return `\u0000${codes.length - 1}\u0000`;
    });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    out = out.replace(/!\[([^\]]*)\]\((\/uploads\/[A-Za-z0-9._-]+|https?:\/\/[^)\s]+)\)/g, '<img src="$2" alt="$1" loading="lazy" class="msg-img">');
    out = out.replace(/\[([^\]]+)\]\((\/uploads\/[A-Za-z0-9._-]+|https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    out = out.replace(/\u0000(\d+)\u0000/g, (_, index) => `<code>${esc(codes[Number(index)])}</code>`);
    return out;
  };

  const lines = String(input ?? '').replace(/\r\n?/g, NL).split(NL);
  const out = [];
  let para = [];
  const flush = () => {
    if (para.length === 0) return;
    out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 代码块
    if (/^\s*```/.test(line)) {
      flush();
      const lang = line.replace(/^\s*```/, '').trim();
      const body = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      i += 1;
      const cls = lang ? ` class="lang-${esc(lang)}"` : '';
      out.push(`<div class="code-block"><button type="button" class="code-copy">复制代码</button><pre><code${cls}>${esc(body.join(NL))}</code></pre></div>`);
      continue;
    }

    // 标题
    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      flush();
      const level = head[1].length;
      out.push(`<h${level}>${inline(head[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // 水平线
    if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
      flush();
      out.push('<hr>');
      i += 1;
      continue;
    }

    // 引用
    if (/^>\s?/.test(line)) {
      flush();
      const body = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        body.push(lines[i].replace(/^>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${body.map(inline).join('<br>')}</blockquote>`);
      continue;
    }

    // 表格：本行含 |，下一行是分隔行
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
      flush();
      const cells = (row) => row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((cell) => cell.trim());
      const header = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(cells(lines[i]));
        i += 1;
      }
      out.push(
        `<table><thead><tr>${header.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead>`
        + `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
      );
      continue;
    }

    // 列表
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      flush();
      const ordered = /\d/.test(item[2]);
      const items = [];
      while (i < lines.length) {
        const m = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        items.push(m[3]);
        i += 1;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((text) => `<li>${inline(text)}</li>`).join('')}</${tag}>`);
      continue;
    }

    // 空行断段
    if (line.trim() === '') {
      flush();
      i += 1;
      continue;
    }

    para.push(line);
    i += 1;
  }
  flush();
  return out.join(NL);
}
