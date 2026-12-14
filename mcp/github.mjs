// GitHub 只读工具：给基础包（my-agent-base）用，不单独起 HTTP MCP。
// 只做「取」：读文件/列目录、看 issue、搜仓库、搜代码；不建分支、不提交、不发 PR。
// 令牌从 GITHUB_TOKEN 或 GH_TOKEN 读；没有令牌也能读公开仓库（会受未认证限流）。
const API = 'https://api.github.com';

function token() {
  return String(process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '').trim();
}

export function parseRepo(value) {
  const repo = String(value ?? '').trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    throw new Error(`GITHUB_BAD_REPO：仓库要写成 owner/name，收到「${repo}」`);
  }
  return repo;
}

function apiPath(pathName) {
  return String(pathName ?? '').split('/').filter((part) => part !== '' && part !== '.').map(encodeURIComponent).join('/');
}

async function request(pathName, { fetchImpl = fetch, accept = 'application/vnd.github+json' } = {}) {
  const res = await fetchImpl(`${API}${pathName}`, {
    headers: {
      accept,
      'user-agent': 'my-agent-base-github-read',
      ...(token() ? { authorization: `Bearer ${token()}` } : {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let message = text;
    try { message = JSON.parse(text)?.message ?? text; } catch { /* 原样 */ }
    throw new Error(`GITHUB_HTTP_${res.status}：${String(message).slice(0, 300)}`);
  }
  return { res, text, json: () => JSON.parse(text) };
}

export async function readFile(input = {}, options = {}) {
  const repo = parseRepo(input.repo);
  const file = apiPath(input.path);
  if (!file) throw new Error('GITHUB_BAD_PATH：要给文件路径');
  const ref = String(input.ref ?? '').trim();
  const { json } = await request(`/repos/${repo}/contents/${file}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`, options);
  const data = json();
  if (Array.isArray(data)) {
    return `目录 ${repo}/${file || '.'}（${data.length} 项）：\n${data.map((item) => `${item.type === 'dir' ? '[目录]' : '[文件]'} ${item.name}`).join('\n')}`;
  }
  if (data.encoding !== 'base64' || typeof data.content !== 'string') {
    throw new Error(`GITHUB_NOT_TEXT：${repo}/${file} 不是可直接读取的文本文件`);
  }
  const content = Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
  return `${repo}/${data.path}${ref ? ` @ ${ref}` : ''}（${content.split('\n').length} 行）\n\n${content}`;
}

export async function listIssues(input = {}, options = {}) {
  const repo = parseRepo(input.repo);
  const state = ['open', 'closed', 'all'].includes(String(input.state)) ? String(input.state) : 'open';
  const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
  const { json } = await request(`/repos/${repo}/issues?state=${state}&per_page=${limit}`, options);
  const rows = json().filter((item) => !item.pull_request);
  return rows.length === 0 ? `${repo} 没有 ${state} 的 issue` : rows.map((item) => `#${item.number} [${item.state}] ${item.title}${item.labels?.length ? `（${item.labels.map((label) => label.name).join('、')}）` : ''}`).join('\n');
}

export async function getIssue(input = {}, options = {}) {
  const repo = parseRepo(input.repo);
  const number = Number(input.number);
  if (!Number.isInteger(number) || number <= 0) throw new Error('GITHUB_BAD_ISSUE：要给 issue 编号');
  const { json } = await request(`/repos/${repo}/issues/${number}`, options);
  const issue = json();
  let out = `#${issue.number} [${issue.state}] ${issue.title}\n${issue.body ?? '（无正文）'}`;
  if (input.comments !== false && issue.comments > 0) {
    const list = (await request(`/repos/${repo}/issues/${number}/comments?per_page=100`, options)).json();
    out += `\n\n评论（${list.length}）：\n${list.map((item) => `- ${item.user?.login ?? '?'}：${String(item.body ?? '').slice(0, 1000)}`).join('\n')}`;
  }
  return out;
}

export async function searchRepos(input = {}, options = {}) {
  const query = String(input.query ?? '').trim();
  if (!query) throw new Error('GITHUB_BAD_QUERY：要给搜索词');
  const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 30);
  const { json } = await request(`/search/repositories?q=${encodeURIComponent(query)}&per_page=${limit}`, options);
  return json().items.map((item) => `${item.full_name} ★${item.stargazers_count}：${item.description ?? ''}`).join('\n') || '没有结果';
}

export async function searchCode(input = {}, options = {}) {
  if (!token()) throw new Error('GITHUB_TOKEN_MISSING：搜代码要 GITHUB_TOKEN（未认证接口不开放代码搜索）');
  const query = String(input.query ?? '').trim();
  if (!query) throw new Error('GITHUB_BAD_QUERY：要给搜索词');
  const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 30);
  const repo = String(input.repo ?? '').trim();
  const q = repo ? `${query} repo:${parseRepo(repo)}` : query;
  const { json } = await request(`/search/code?q=${encodeURIComponent(q)}&per_page=${limit}`, { ...options, accept: 'application/vnd.github.text-match+json' });
  return json().items.map((item) => `${item.repository.full_name}/${item.path}`).join('\n') || '没有结果';
}
