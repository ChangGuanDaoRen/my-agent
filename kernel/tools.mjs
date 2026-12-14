// 我们自己的文件工具：read / write / edit / ls / grep / glob / remember。
// 写只允许落在委员被授权的目录里；读不限，但会拦二进制与大文件。
// 这些是委员自己的手，不是车间的工人——工人由 MCP 提供。
//
// 2026-12-12 A档改造：
//   read   二进制探测、任意大小分段读、首行给总行数与本次范围（原来 512KB 直接拒）
//   write  原子写（临时文件 + rename，失败退回直写）、覆盖回显旧大小
//   edit   返回统一 diff、CRLF 锚点不匹配给专门错误
//   grep / glob  新增，不走 shell（中文路径与编码下比拼命令行稳）
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { searchSessions } from './session.mjs';

// 二进制探测只看开头这么多字节。
const BINARY_SNIFF_BYTES = 8 * 1024;
// 读文件与 grep 都不设体积上限（2026-12-13 用户令「不要加限制」）：读走流式，
// grep 也改成逐行流式，多大的文件都不会一次读进内存。

// 遍历时要跳过的目录：都不是委员要读的业务内容，进去只会浪费时间。
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.svn', '.hg', 'dist', 'build', 'out', '.next', '.nuxt',
  '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode', 'coverage', '.turbo',
]);

// 把路径解析成「真实路径」：存在的部分走 realpath（Windows 上会把 junction、符号链接、
// reparse point 展开成真实目标），不存在的尾巴原样接回去——新建文件时目标还不存在。
function realResolve(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      current = fs.realpathSync.native(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
  return tail.length > 0 ? path.join(current, ...tail) : current;
}

function normalizedReal(target) {
  let out;
  try {
    out = fs.realpathSync.native(target);
  } catch {
    out = realResolve(target);
  }
  while (out.length > 1 && (out.endsWith(path.sep) || out.endsWith('/'))) out = out.slice(0, -1);
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

// 用真实路径判断在不在授权目录里：只比字符串前缀的话，在授权目录里放一个指向 C:\Windows
// 的 junction，写 C:/central\link\evil 就会被当成「在 C:/central 里面」。
// 这不是完整沙箱：检查与写入之间仍有 TOCTOU 窗口，真正的隔离要靠操作系统账号。
function inside(target, root) {
  const a = normalizedReal(target);
  const b = normalizedReal(root);
  return a === b || a.startsWith(b + path.sep);
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/** 先写临时文件再 rename；Windows 上目标被占用时退回直写，返回是否走了原子路径。 */
async function writeFileAtomic(file, content) {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    await fsp.writeFile(tmp, content, 'utf8');
    await fsp.rename(tmp, file);
    return true;
  } catch {
    try { await fsp.unlink(tmp); } catch { /* 临时文件可能没建出来 */ }
    await fsp.writeFile(file, content, 'utf8');
    return false;
  }
}

/** 开头若干字节里出现 NUL 就当二进制。UTF-8 中文不会含 NUL。 */
async function looksBinary(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

/** 流式数行并只保留 [offset, offset+limit) 那一段；返回总数与片段。 */
async function readRange(file, offset, limit) {
  const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 64 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const kept = [];
  let total = 0;
  try {
    for await (const line of rl) {
      total += 1;
      if (total >= offset && kept.length < limit) kept.push(line);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { total, kept };
}

/** 生成一段 diff：改动前后各 3 行，旧行前缀 -，新行前缀 +。 */
function makeDiff(fileText, oldText, newText, index) {
  const beforeLines = fileText.slice(0, index).split(/\r?\n/);
  const startLine = beforeLines.length; // 锚点所在行号（1 起）
  const allLines = fileText.split(/\r?\n/);
  const from = Math.max(0, startLine - 1 - 3);
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);
  const afterIndex = startLine - 1 + oldLines.length;
  const to = Math.min(allLines.length, afterIndex + 3);
  const out = [`@@ 第 ${startLine} 行 @@`];
  for (let i = from; i < startLine - 1; i += 1) out.push(`  ${allLines[i] ?? ''}`);
  for (const line of oldLines) out.push(`- ${line}`);
  for (const line of newLines) out.push(`+ ${line}`);
  for (let i = afterIndex; i < to; i += 1) out.push(`  ${allLines[i] ?? ''}`);
  return out.join(String.fromCharCode(10));
}

/**
 * 换行归一化：把 CRLF 折成 LF，并留下「归一化后第 i 个字符 → 原文下标」的映射。
 * 只折叠 \r\n；单独的 \r 保持原样。
 */
function foldNewlines(text) {
  const chars = [];
  const map = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\r' && text[i + 1] === '\n') continue;
    chars.push(text[i]);
    map.push(i);
  }
  return { text: chars.join(''), map };
}

/**
 * 按换行归一化匹配锚点：文件是 CRLF、锚点是 LF 时也能命中（Windows 上的常态）。
 * 命中后回到原文定位，写回时用文件自己的换行，不把 LF 混进 CRLF 文件。
 * 命中 0 次返回 null；次数与唯一性策略仍由调用方决定。
 */
function matchIgnoringNewlines(text, oldText) {
  const file = foldNewlines(text);
  const anchor = String(oldText).replace(/\r\n/g, '\n');
  if (anchor === '') return null;

  const spans = [];
  let at = file.text.indexOf(anchor);
  while (at !== -1) {
    // 右端取「最后一个命中字符」的下标再加 1，不能取下一个字符的下标：
    // 前者会把紧跟在后面的 \r 漏进去，写回后就剩一个 \n，文件变成混用换行。
    const start = file.map[at];
    const end = file.map[at + anchor.length - 1] + 1;
    spans.push([start, end]);
    at = file.text.indexOf(anchor, at + anchor.length);
  }
  if (spans.length === 0) return null;

  // 新内容按文件的换行写：文件是 CRLF 时把 LF 全换成 CRLF，避免同一文件混用。
  const crlf = text.includes('\r\n');
  return {
    count: spans.length,
    index: spans[0][0],
    matched: text.slice(spans[0][0], spans[0][1]),
    replace(newText, all) {
      const piece = crlf ? String(newText).replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : String(newText);
      const targets = all ? spans : spans.slice(0, 1);
      let out = '';
      let cursor = 0;
      for (const [start, end] of targets) {
        out += text.slice(cursor, start) + piece;
        cursor = end;
      }
      return { next: out + text.slice(cursor), piece };
    },
  };
}

function globToRegExp(pattern) {
  let re = '';
  const normalized = String(pattern ?? '').replace(/\\/g, '/');
  for (let i = 0; i < normalized.length; i += 1) {
    const c = normalized[i];
    if (c === '*') {
      if (normalized[i + 1] === '*') {
        i += 1;
        if (normalized[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else re += '.*';
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`, 'i');
}

/** 递归遍历目录；onFile 返回 false 可提前终止。 */
// 遍历不设文件数上限（2026-12-13）：原来 20000 个文件就悄悄停，搜索空间被砍掉一段。
// maxDepth 留着：它是防环的，不是限制使用。
async function walkFiles(root, { onFile, maxFiles = Infinity, maxDepth = 20 } = {}) {
  let visited = 0;
  let stopped = false;
  async function walk(dir, depth) {
    if (stopped || depth > maxDepth) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (stopped) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      visited += 1;
      if (visited > maxFiles) { stopped = true; return; }
      const keep = await onFile(full, entry.name);
      if (keep === false) { stopped = true; return; }
    }
  }
  await walk(root, 0);
  return visited;
}

export function createFileTools({ writeRoot, writeRoots, memberDir, getSessionId }) {
  // 一个委员可以管多个工作区（管理范围），工序车间仍是单值 workshop——两件事，不要混。
  const roots = (Array.isArray(writeRoots) ? writeRoots : []).filter(Boolean);
  if (roots.length === 0 && writeRoot) roots.push(writeRoot);
  const insideAny = (file) => roots.some((root) => inside(file, root));
  const where = roots.join('、');

  return [
    {
      name: 'read',
      description: '读文本文件，按行返回并带行号。何时用：要确认原文、定位片段、看配置。失败时：READ_BINARY 是二进制文件；READ_TOO_LARGE 先用 grep 定位；READ_NOT_FILE 说明给的是目录。大文件会自动分段。',
      parameters: {
        type: 'object',
        required: ['file_path'],
        properties: {
          file_path: { type: 'string', description: '绝对路径' },
          offset: { type: 'number', description: '从第几行开始，默认 1' },
          limit: { type: 'number', description: '最多读多少行，默认 400；不限上限' },
        },
      },
      async execute(args) {
        const file = String(args?.file_path ?? '');
        if (file === '') throw new Error('READ_NO_PATH');
        const stat = await fsp.stat(file);
        if (!stat.isFile()) throw new Error(`READ_NOT_FILE:${file}`);
        if (stat.size > 0 && await looksBinary(file)) {
          throw new Error(`READ_BINARY:${file}（前 ${BINARY_SNIFF_BYTES} 字节含 NUL，是二进制文件；图片、压缩包不要用 read）`);
        }

        const offset = Math.max(1, Math.floor(Number(args?.offset) || 1));
        const limit = Math.max(1, Math.floor(Number(args?.limit) || 400));
        const { total, kept } = await readRange(file, offset, limit);
        if (total === 0) return `${file}（空文件）`;
        if (offset > total) return `${file}（共 ${total} 行；offset=${offset} 超出末尾，最大值是 ${total}）`;

        const end = offset + kept.length - 1;
        const numbered = kept.map((line, index) => `${offset + index}: ${line}`).join(String.fromCharCode(10));
        const head = `${file}（共 ${total} 行；本次第 ${offset}-${end} 行）`;
        const tail = end < total
          ? String.fromCharCode(10) + `（还有 ${total - end} 行；接着读用 offset=${end + 1}）`
          : '';
        return `${head}${String.fromCharCode(10)}${numbered}${tail}`;
      },
    },
    {
      name: 'write',
      description: '写一个文本文件（覆盖，原子写）。何时用：新建文件或整篇重写；只改一处用 edit。失败时：WRITE_OUTSIDE 说明路径不在可写目录里。',
      parameters: {
        type: 'object',
        required: ['file_path', 'content'],
        properties: {
          file_path: { type: 'string', description: '绝对路径，必须在授权目录内' },
          content: { type: 'string', description: '完整内容' },
        },
      },
      async execute(args) {
        const file = String(args?.file_path ?? '');
        const content = String(args?.content ?? '');
        if (file === '') throw new Error('WRITE_NO_PATH');
        if (!insideAny(file)) throw new Error(`WRITE_OUTSIDE:${file}（只能写 ${where} 里面）`);

        let existed = false;
        let oldSize = 0;
        try {
          const stat = await fsp.stat(file);
          existed = stat.isFile();
          oldSize = stat.size;
        } catch { /* 不存在就是新建 */ }

        const nextBytes = byteLength(content);
        const atomic = await writeFileAtomic(file, content);
        const note = atomic ? '' : '（原子写失败，已直接写）';
        if (existed) return `已覆盖 ${file}（旧 ${oldSize} 字节 → 新 ${nextBytes} 字节）${note}`;
        return `已新建 ${file}（${nextBytes} 字节）${note}`;
      },
    },
    {
      name: 'edit',
      description: '按锚点改文件：把oldText换成newText，返回diff。何时用：已有文件局部修改；整篇重写用write。锚点与文件换行不一致（CRLF/LF）会自动匹配，并按文件原换行写回。失败时：EDIT_NOT_UNIQUE 加长锚点或传all；EDIT_NOT_FOUND 先read确认原文。',
      parameters: {
        type: 'object',
        required: ['file_path', 'oldText', 'newText'],
        properties: {
          file_path: { type: 'string', description: '绝对路径，必须在授权目录内' },
          oldText: { type: 'string', description: '要被替换的原文，必须与文件里的内容逐字一致' },
          newText: { type: 'string', description: '替换成什么；空字符串表示删掉' },
          all: { type: 'boolean', description: 'true 时替换全部出现；默认要求唯一' },
        },
      },
      async execute(args) {
        const file = String(args?.file_path ?? '');
        const oldText = String(args?.oldText ?? '');
        const newText = String(args?.newText ?? '');
        const all = args?.all === true;
        if (file === '') throw new Error('EDIT_NO_PATH');
        if (oldText === '') throw new Error('EDIT_EMPTY_ANCHOR（oldText 不能为空，否则会命中每一处）');
        if (!insideAny(file)) throw new Error(`EDIT_OUTSIDE:${file}（只能改 ${where} 里面）`);

        const stat = await fsp.stat(file);
        if (!stat.isFile()) throw new Error(`EDIT_NOT_FILE:${file}`);
        const text = await fsp.readFile(file, 'utf8');

        const exactCount = text.split(oldText).length - 1;
        let count = exactCount;
        let index = exactCount > 0 ? text.indexOf(oldText) : -1;
        let matched = oldText;
        let next = '';
        let eolNote = '';
        if (exactCount > 0) {
          if (exactCount > 1 && !all) throw new Error(`EDIT_NOT_UNIQUE:${exactCount}（锚点命中 ${exactCount} 处，加长锚点或者传 all=true）`);
          next = all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText);
        } else {
          // 逐字没命中时再按换行归一化找一次：中文文件在 Windows 上常是 CRLF，
          // 而模型的锚点几乎总是 LF。原来这里直接报 EDIT_CRLF_MISMATCH，
          // 2026-12-12 实测 53 次工具失败里有 42 次是这条，全是本来能改的编辑。
          const tolerated = matchIgnoringNewlines(text, oldText);
          if (!tolerated) {
            throw new Error(`EDIT_NOT_FOUND:${file}（CRLF/LF 两种换行都试过，锚点仍没命中；先 read 确认原文是否被改过、或含不可见字符）`);
          }
          if (tolerated.count > 1 && !all) throw new Error(`EDIT_NOT_UNIQUE:${tolerated.count}（锚点命中 ${tolerated.count} 处，加长锚点或者传 all=true）`);
          const applied = tolerated.replace(newText, all);
          count = tolerated.count;
          index = tolerated.index;
          matched = tolerated.matched;
          next = applied.next;
          eolNote = `${String.fromCharCode(10)}（锚点与文件的换行不一致，已按换行归一化匹配，并按文件原换行写回）`;
        }
        const atomic = await writeFileAtomic(file, next);
        const atomicNote = atomic ? '' : '（原子写失败，已直接写）';

        const diff = makeDiff(text, matched, newText, index);
        const crlfNote = exactCount > 0 && text.includes('\r\n') && newText.includes('\n') && !newText.includes('\r')
          ? `${String.fromCharCode(10)}（注意：文件是 CRLF，新内容用的是 LF——同一文件混用换行）`
          : '';
        return `已替换 ${all ? count : 1} 处，${file} 现在 ${byteLength(next)} 字节（原 ${byteLength(text)}）${atomicNote}${String.fromCharCode(10)}${diff}${crlfNote}${eolNote}`;
      },
    },
    {
      name: 'ls',
      description: '列一个目录下的文件和子目录（只读一层）。何时用：先看目录里有什么，再决定读哪个；按模式找文件用glob。',
      parameters: {
        type: 'object',
        required: ['dir_path'],
        properties: {
          dir_path: { type: 'string', description: '绝对路径' },
        },
      },
      async execute(args) {
        const dir = String(args?.dir_path ?? '');
        if (dir === '') throw new Error('LS_NO_PATH');
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        if (entries.length === 0) return `${dir}：空目录`;
        const lines = entries
          .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
          .map((entry) => `${entry.isDirectory() ? '[目录]' : '      '} ${entry.name}`);
        return `${dir}：${entries.length} 项${String.fromCharCode(10)}${lines.join(String.fromCharCode(10))}`;
      },
    },
    {
      name: 'grep',
      description: '在目录或文件里按正则搜内容，返回「文件:行号: 文本」。何时用：找关键词、定位行号、不知道文件在哪时先搜。失败时：GREP_BAD_PATTERN 说明正则写错；GREP_PATH_NOT_FOUND 说明根路径不存在。默认跳过node_modules、.git等目录。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则表达式（不是 shell 通配符）' },
          path: { type: 'string', description: '搜索根目录或单个文件，默认当前工作目录' },
          glob: { type: 'string', description: '只搜文件名匹配该模式的文件，例如 *.md 或 **/*.mjs' },
          ignore_case: { type: 'boolean', description: '忽略大小写，默认 false' },
          max_results: { type: 'number', description: '最多返回多少行，默认 100；不限上限' },
        },
        required: ['pattern'],
      },
      async execute(args) {
        const pattern = String(args?.pattern ?? '');
        if (pattern === '') throw new Error('GREP_NO_PATTERN');
        let re;
        try {
          re = new RegExp(pattern, args?.ignore_case === true ? 'i' : '');
        } catch (error) {
          throw new Error(`GREP_BAD_PATTERN:${error?.message ?? error}`);
        }
        const rootArg = String(args?.path ?? process.cwd());
        const maxResults = Math.max(1, Number(args?.max_results) || 100);
        const fileFilter = args?.glob ? globToRegExp(args.glob) : null;
        const hits = [];
        let scanned = 0;

        const scanOne = async (full, name) => {
          if (fileFilter && !fileFilter.test(name)) return true;
          let stat;
          try { stat = await fsp.stat(full); } catch { return true; }
          if (!stat.isFile()) return true;
          // 先看开头有没有 NUL：二进制不逐行匹配。只读 8KB，多大的文件都一样快。
          let head;
          try {
            const handle = await fsp.open(full, 'r');
            try {
              const buf = Buffer.alloc(BINARY_SNIFF_BYTES);
              const { bytesRead } = await handle.read(buf, 0, BINARY_SNIFF_BYTES, 0);
              head = buf.subarray(0, bytesRead);
            } finally { await handle.close(); }
          } catch { return true; }
          if (head.includes(0)) return true;
          scanned += 1;
          // 逐行流式：以前整个文件 readFile 再 split，所以只能限 2MB；现在不设限。
          const stream = fs.createReadStream(full, { encoding: 'utf8', highWaterMark: 64 * 1024 });
          const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
          let lineNo = 0;
          let keepGoing = true;
          try {
            for await (const line of rl) {
              lineNo += 1;
              if (!re.test(line)) continue;
              hits.push(`${full}:${lineNo}: ${line.length > 300 ? `${line.slice(0, 300)}…` : line}`);
              if (hits.length >= maxResults) { keepGoing = false; break; }
            }
          } finally {
            rl.close();
            stream.destroy();
          }
          return keepGoing;
        };

        let stat;
        try { stat = await fsp.stat(rootArg); } catch { throw new Error(`GREP_PATH_NOT_FOUND:${rootArg}`); }
        if (stat.isFile()) {
          await scanOne(rootArg, path.basename(rootArg));
        } else {
          await walkFiles(rootArg, { onFile: scanOne });
        }

        if (hits.length === 0) return `没有匹配（扫描 ${scanned} 个文件；${rootArg}）`;
        const capped = hits.length >= maxResults ? `${String.fromCharCode(10)}（已到上限 ${maxResults} 条，缩小路径或加 glob）` : '';
        return `匹配 ${hits.length} 处（扫描 ${scanned} 个文件）${String.fromCharCode(10)}${hits.join(String.fromCharCode(10))}${capped}`;
      },
    },
    {
      name: 'glob',
      description: '按模式找文件，返回绝对路径。何时用：找某一类文件、读之前先定位。失败时：GLOB_NO_PATTERN 说明没给模式；没匹配会说明搜的根目录与模式。支持**递归、*单段、?单字符，默认跳过node_modules、.git等目录。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '模式，例如 **/*.md、src/*.mjs' },
          path: { type: 'string', description: '搜索根目录，默认当前工作目录' },
          max_results: { type: 'number', description: '最多返回多少条，默认 200；不限上限' },
        },
        required: ['pattern'],
      },
      async execute(args) {
        const pattern = String(args?.pattern ?? '');
        if (pattern === '') throw new Error('GLOB_NO_PATTERN');
        const root = path.resolve(String(args?.path ?? process.cwd()));
        const maxResults = Math.max(1, Number(args?.max_results) || 200);
        const re = globToRegExp(pattern);
        const found = [];

        await walkFiles(root, {
          onFile: async (file) => {
            const rel = path.relative(root, file).replace(/\\/g, '/');
            if (re.test(rel) || re.test(path.basename(file))) {
              found.push(file);
              if (found.length >= maxResults) return false;
            }
            return true;
          },
        });

        if (found.length === 0) return `没有匹配（${root}；模式 ${pattern}）`;
        const capped = found.length >= maxResults ? `${String.fromCharCode(10)}（已到上限 ${maxResults} 条）` : '';
        return `找到 ${found.length} 个${String.fromCharCode(10)}${found.join(String.fromCharCode(10))}${capped}`;
      },
    },
    {
      name: 'search_sessions',
      description: '在当前委员的历史会话里按关键词搜消息（跨会话）。何时用：想找「以前哪次聊过这件事」、翻了半天面板会话列表时。失败时：没有命中会直说，不会编。',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string', description: '关键词，中文不用分词，按子串匹配' },
          limit: { type: 'number', description: '最多返回几条，默认 20，上限 50' },
        },
      },
      async execute(args) {
        const query = String(args?.query ?? '').trim();
        if (query === '') throw new Error('SEARCH_SESSIONS_NO_QUERY');
        if (!memberDir) throw new Error('SEARCH_SESSIONS_NO_MEMBER_DIR');
        const limit = Math.max(1, Number(args?.limit) || 20);
        const hits = searchSessions(memberDir, query, limit);
        if (hits.length === 0) return `没有命中（关键词：${query}）`;
        const lines = hits.map((hit) => `[${hit.sessionId}] ${hit.role === 'user' ? '你' : '我'}：${hit.snippet}`);
        return `命中 ${hits.length} 条${String.fromCharCode(10)}${lines.join(String.fromCharCode(10))}`;
      },
    },
    {
      name: 'remember',
      description: '把一句值得跨会话留下的话写进待确认的记忆箱。何时用：委员长明确的口径与禁令、踩过的坑、定下的方案。不要记读数和临时状态；面板确认后才会进核心记忆。',
      parameters: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', description: '一句话一义，不超过 500 字' },
          type: { type: 'string', enum: ['事实', '偏好', '决策', '禁止'], description: '这条属于哪一类' },
        },
      },
      async execute(args) {
        const text = String(args?.text ?? '').trim();
        if (text === '') throw new Error('REMEMBER_EMPTY');
        if (text.length > 500) throw new Error(`REMEMBER_TOO_LONG:${text.length}`);
        if (!memberDir) throw new Error('REMEMBER_NO_MEMBER_DIR');

        const inbox = path.join(memberDir, 'memory', 'inbox.jsonl');
        await fsp.mkdir(path.dirname(inbox), { recursive: true });
        // 同一句话不重复记：先看已有条目（inbox 通常只有几十条）
        try {
          const existing = (await fsp.readFile(inbox, 'utf8'))
            .split(String.fromCharCode(10))
            .filter(Boolean)
            .map((line) => {
              try { return JSON.parse(line); } catch { return null; }
            })
            .filter(Boolean);
          if (existing.some((item) => item.text === text)) return '这句话已经在待确认的记忆箱里，没有重复记。';
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }

        // MCP 服务器是委员级进程，不知道当前会话；内核调用 remember 时会补一个隐藏的 session_id。
        const sessionId = typeof args?.session_id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(args.session_id)
          ? args.session_id
          : (typeof getSessionId === 'function' ? getSessionId() : '');
        const entry = { at: new Date().toISOString(), type: String(args?.type ?? '事实'), text, ...(sessionId ? { sessionId } : {}) };
        await fsp.appendFile(inbox, `${JSON.stringify(entry)}${String.fromCharCode(10)}`, 'utf8');
        return '已记入待确认的记忆箱；在面板「记忆」里确认后才会进核心记忆。';
      },
    },
  ];
}
