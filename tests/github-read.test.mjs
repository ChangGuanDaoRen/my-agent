// 基础包的 GitHub 只读工具：解析、错误、以及在 MCP tools/list 里真的挂着。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { readFile, listIssues, searchCode, parseRepo } from '../mcp/github.mjs';

const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('github_read_file：base64 正文解码；目录列名字；repo 格式校验', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('/contents/docs')) {
      return ok([{ type: 'dir', name: 'a' }, { type: 'file', name: 'b.md' }]);
    }
    return ok({ type: 'file', encoding: 'base64', path: 'README.md', content: Buffer.from('你好\n世界', 'utf8').toString('base64') });
  };
  const text = await readFile({ repo: 'o/r', path: 'README.md' }, { fetchImpl });
  assert.match(text, /o\/r\/README\.md（2 行）/);
  assert.match(text, /你好\n世界/);
  const dir = await readFile({ repo: 'o/r', path: 'docs' }, { fetchImpl });
  assert.match(dir, /\[目录\] a/);
  assert.throws(() => parseRepo('not-a-repo'), /GITHUB_BAD_REPO/);
});

test('github_list_issues：过滤 PR、拼标题与标签；HTTP 错误带状态', async () => {
  const fetchImpl = async () => ok([
    { number: 1, state: 'open', title: '修一个 bug', labels: [{ name: 'bug' }] },
    { number: 2, state: 'open', title: '这是 PR', pull_request: {} },
  ]);
  const text = await listIssues({ repo: 'o/r' }, { fetchImpl });
  assert.match(text, /#1 \[open\] 修一个 bug（bug）/);
  assert.doesNotMatch(text, /这是 PR/);
  const bad = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  await assert.rejects(() => listIssues({ repo: 'o/r' }, { fetchImpl: bad }), /GITHUB_HTTP_404：Not Found/);
});

test('github_search_code：没有令牌就明确报错，不装成功', async () => {
  const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, GH_TOKEN: process.env.GH_TOKEN };
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  try {
    await assert.rejects(() => searchCode({ query: 'x' }, { fetchImpl: async () => ok({ items: [] }) }), /GITHUB_TOKEN_MISSING/);
  } finally {
    if (saved.GITHUB_TOKEN !== undefined) process.env.GITHUB_TOKEN = saved.GITHUB_TOKEN;
    if (saved.GH_TOKEN !== undefined) process.env.GH_TOKEN = saved.GH_TOKEN;
  }
});

test('my-agent-base 的 tools/list 含 5 个 github_* 只读工具', async () => {
  const script = path.join(import.meta.dirname, '..', 'mcp', 'base.mjs');
  const child = spawn(process.execPath, [script, '--context', Buffer.from(JSON.stringify({ memberDir: '', writeRoots: [], workspace: '', mounted: [], root: process.cwd() }), 'utf8').toString('base64')], { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: child.stdout });
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP 没回 tools/list')), 8000);
    rl.on('line', (line) => {
      let msg = null;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 2) { clearTimeout(timer); resolve(msg.result.tools.map((tool) => tool.name)); }
    });
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  const names = await reply;
  child.kill();
  for (const name of ['github_read_file', 'github_list_issues', 'github_get_issue', 'github_search_repos', 'github_search_code']) {
    assert.ok(names.includes(name), `${name} 不在 tools/list 里`);
  }
});
