#!/usr/bin/env node
// my-agent-base MCP：委员的「基础生产包」。
//
// 原来这些段和工具写死在内核里，委员关不掉；现在搬成一个可开关的 stdio MCP：
//   段落：运行环境 / 技能索引 / 车间与派活说明 / remember 规则 / memory 规则（仅挂 memory 时）
//         / 工作方式 / 输出格式 / 交回前自查 / preferences.md
//   工具：briefing + read / write / edit / ls / grep / glob / search_sessions / remember
// 内核只保留 persona.md 与 memory/core.md 的注入。
//
// 启动参数：--context <base64(JSON)> { memberDir, writeRoots, workspace, mcp, root }
// 协议：MCP / JSON-RPC 2.0 over stdio，一行一条消息，stdout 只输出 JSON。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createFileTools } from '../kernel/tools.mjs';
import { createHandoffTools } from '../kernel/handoff-tool.mjs';
import { buildBriefing } from './base-prompt.mjs';
import { readFile as githubReadFile, listIssues as githubListIssues, getIssue as githubGetIssue, searchRepos as githubSearchRepos, searchCode as githubSearchCode } from './github.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.dirname(HERE);

function decodeContext(argv) {
  const index = argv.indexOf('--context');
  if (index === -1) return {};
  try {
    return JSON.parse(Buffer.from(argv[index + 1] ?? '', 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

const ctx = decodeContext(process.argv.slice(2));
const memberDir = String(ctx.memberDir ?? '');
const writeRoots = Array.isArray(ctx.writeRoots) ? ctx.writeRoots.filter(Boolean) : [];
const workspace = String(ctx.workspace ?? '');
const workspaces = Array.isArray(ctx.workspaces) ? ctx.workspaces.filter(Boolean) : [];
const workshopServers = Array.isArray(ctx.workshopServers) ? ctx.workshopServers.filter((item) => item && item.serverName && item.workspace) : [];
const cwd = String(ctx.cwd ?? '');
const mounted = Array.isArray(ctx.mcp) ? ctx.mcp : [];
const root = String(ctx.root ?? DEFAULT_ROOT);

const fileTools = createFileTools({
  writeRoot: writeRoots[0],
  writeRoots,
  memberDir,
  getSessionId: () => '',
});

function loadMember() {
  try {
    return JSON.parse(fs.readFileSync(path.join(memberDir, 'member.json'), 'utf8'));
  } catch {
    return {};
  }
}

const tools = [
  {
    name: 'briefing',
    description: '内部使用：返回本委员的基础提示词（运行环境、技能索引、车间说明、remember 规则、memory 规则、工作方式、输出格式、自查、偏好）。内核每轮调用一次。',
    parameters: { type: 'object', properties: {} },
    execute: async () => buildBriefing({
      member: loadMember(), memberDir, writeRoots, workspace, workspaces, workshopServers, cwd, mounted, root,
    }),
  },
  // 规划模式只出文件（2026-12-13）：写一个专用口子，落在委员目录的 plans/ 下。
  // 为什么不用 write：write 能写任何授权目录，规划期间只需写这一份文件；
  // 窄口子比“放开 write 然后靠自觉”更靠得住。
  {
    name: 'write_plan',
    description: '把一份规划写成文件，存在委员目录的 plans/ 下，返回文件绝对路径。规划模式下的唯一产出方式。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '规划标题，用来命名文件（如「对话页版式调整」）' },
        content: { type: 'string', description: '规划正文（Markdown）' },
      },
      required: ['content'],
    },
    execute: async (input) => {
      if (!memberDir) throw new Error('PLAN_NO_MEMBER_DIR：不知道这位委员的目录，写不了规划文件');
      const dir = path.join(memberDir, 'plans');
      fs.mkdirSync(dir, { recursive: true });
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      const slug = String(input?.title ?? '规划')
        .replace(/[\\/:*?"<>|\s]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || '规划';
      const file = path.join(dir, `${stamp}-${slug}.md`);
      const body = String(input?.content ?? '');
      fs.writeFileSync(file, body, 'utf8');
      return `${file}${String.fromCharCode(10)}（${body.split(String.fromCharCode(10)).length} 行）`;
    },
  },
  // GitHub 只读：不单独起 HTTP MCP，省掉内核 transport；写操作一律不给。
  {
    name: 'github_read_file',
    description: '读 GitHub 仓库里的文件正文，或列目录。参数 repo=owner/name，path=文件或目录，ref 可选（分支/标签/commit）。只读。',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '仓库，写成 owner/name' },
        path: { type: 'string', description: '文件或目录路径（空表示仓库根）' },
        ref: { type: 'string', description: '可选：分支、标签或 commit' },
      },
      required: ['repo'],
    },
    execute: (input) => githubReadFile(input),
  },
  {
    name: 'github_list_issues',
    description: '列一个 GitHub 仓库的 issue（不含 PR）。只读。',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '仓库，写成 owner/name' },
        state: { type: 'string', enum: ['open', 'closed', 'all'], description: '默认 open' },
        limit: { type: 'number', description: '最多几条，1–100，默认 20' },
      },
      required: ['repo'],
    },
    execute: (input) => githubListIssues(input),
  },
  {
    name: 'github_get_issue',
    description: '读一个 GitHub issue 的正文与评论（默认带评论）。只读。',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '仓库，写成 owner/name' },
        number: { type: 'number', description: 'issue 编号' },
        comments: { type: 'boolean', description: '是否带评论，默认 true' },
      },
      required: ['repo', 'number'],
    },
    execute: (input) => githubGetIssue(input),
  },
  {
    name: 'github_search_repos',
    description: '按关键词搜 GitHub 仓库，返回 full_name、星数和简介。只读。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，可用 GitHub 搜索语法' },
        limit: { type: 'number', description: '最多几条，1–30，默认 10' },
      },
      required: ['query'],
    },
    execute: (input) => githubSearchRepos(input),
  },
  {
    name: 'github_search_code',
    description: '搜 GitHub 代码，需要 GITHUB_TOKEN；可限定 repo。只读。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，可用 GitHub 搜索语法' },
        repo: { type: 'string', description: '可选：限定 owner/name' },
        limit: { type: 'number', description: '最多几条，1–30，默认 10' },
      },
      required: ['query'],
    },
    execute: (input) => githubSearchCode(input),
  },
  ...fileTools,
  // 长任务交接也挂在这个 MCP 上：内核不保留任何非 MCP 工具
  ...createHandoffTools(memberDir),
];

/* ---------------- MCP 协议 ---------------- */

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    replyError(null, -32700, 'parse error');
    return;
  }
  if (message.id === undefined) return; // 通知不回

  const { id, method, params } = message;
  try {
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'my-agent-base', version: '1.0.0' },
      });
      return;
    }
    if (method === 'tools/list') {
      reply(id, {
        tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })),
      });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const tool = tools.find((item) => item.name === name);
      if (!tool) {
        replyError(id, -32602, `unknown tool: ${name}`);
        return;
      }
      try {
        const text = await tool.execute(params?.arguments ?? {});
        reply(id, { content: [{ type: 'text', text: String(text ?? '') }] });
      } catch (error) {
        reply(id, { isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] });
      }
      return;
    }
    replyError(id, -32601, `method not found: ${method}`);
  } catch (error) {
    replyError(id, -32603, String(error?.message ?? error));
  }
});

rl.on('close', () => process.exit(0));
