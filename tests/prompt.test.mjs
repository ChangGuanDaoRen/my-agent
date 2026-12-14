// 提示词拆成两半后的测试：
//   kernel/prompt.mjs 只注入 persona.md 与 memory/core.md；
//   mcp/base-prompt.mjs 的 buildBriefing 负责其余可开关的段落。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt } from '../kernel/prompt.mjs';
import { buildBriefing } from '../mcp/base-prompt.mjs';
import { workshopServers } from '../kernel/workshops.mjs';
import { WRITE_ROOT } from '../server/store.mjs';
import { buildIdentity } from '../mcp/persona-prompt.mjs';

const dirs = [];
after(async () => {
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function fixture({ skills = [] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myagent-prompt-'));
  dirs.push(root);
  const memberDir = path.join(root, 'data', 'members', 'm1');
  await fs.mkdir(path.join(memberDir, 'memory'), { recursive: true });
  await fs.writeFile(path.join(memberDir, 'persona.md'), '你是一个测试委员。', 'utf8');
  await fs.writeFile(path.join(memberDir, 'memory', 'core.md'), '核心记忆：只说真话。', 'utf8');
  await fs.writeFile(path.join(root, 'data', 'preferences.md'), '结论先行。', 'utf8');
  await fs.writeFile(path.join(root, 'data', 'skills.json'), JSON.stringify({ skills }), 'utf8');
  const member = {
    name: '测试', kind: 'central', workshop: root, writeRoot: root,
    writeRoots: [root, path.join(root, 'second')], mcp: [], skills: [], cwd: root,
  };
  return { root, memberDir, member, writeRoots: member.writeRoots, workspace: root };
}

const brief = ({ root, memberDir, member, writeRoots, workspace }, mounted = []) => buildBriefing({
  member, memberDir, writeRoots, workspace, cwd: member.cwd, mounted, root,
});

test('内核提示词：全空，人格与基础段都交给 MCP', async () => {
  const { root, memberDir, member } = await fixture();
  assert.equal(buildSystemPrompt({ member, memberDir, root }), '');
});

test('persona MCP：返回 persona 与核心记忆，空目录返回空串', async () => {
  const { memberDir } = await fixture();
  const identity = buildIdentity({ memberDir });
  assert.match(identity, /你是一个测试委员/);
  assert.match(identity, /核心记忆：只说真话/);
  assert.equal(buildIdentity({ memberDir: '' }), '');
});

test('briefing：环境段带时间、系统、可写目录与 MCP 清单', async () => {
  const ctx = await fixture();
  const text = brief(ctx, ['my-agent-base']);
  assert.match(text, /## 运行环境/);
  assert.match(text, /北京时间/);
  assert.match(text, /系统：/);
  assert.match(text, /进程目录（相对路径的基准）：/);
  assert.match(text, /工作区：/);
  assert.match(text, /写文件只允许/);
  assert.match(text, /可写目录：.*second/);
  assert.match(text, /已接的 MCP：my-agent-base/);
});

test('briefing：输出格式段与交回前自查段', async () => {
  const ctx = await fixture();
  const text = brief(ctx, ['my-agent-base']);
  assert.match(text, /输出格式/);
  assert.match(text, /第一句给结论/);
  assert.match(text, /中文与英文、数字之间不加空格/);
  assert.match(text, /交回前自查/);
});

test('briefing：偏好总是注入', async () => {
  const ctx = await fixture();
  const text = brief(ctx, ['my-agent-base']);
  assert.match(text, /委员长的偏好/);
  assert.match(text, /结论先行/);
});

test('briefing：技能只给索引，全文落到 data/skills 并由路径指过去', async () => {
  const longBody = '这是一段很长的技能正文，'.repeat(40);
  const ctx = await fixture({
    skills: [{ id: 'sk-test', name: '测试技能', description: '一句话用途', content: longBody, requiresMcp: 'memory' }],
  });
  ctx.member.mcp = ['memory'];
  const text = brief(ctx, ['my-agent-base', 'memory']);

  assert.match(text, /可用技能/);
  assert.match(text, /测试技能：一句话用途/);
  assert.match(text, /全文：.*sk-test\.md/);
  assert.ok(!text.includes(longBody.slice(0, 60)), '提示词不应包含技能正文');
  const saved = await fs.readFile(path.join(ctx.root, 'data', 'skills', 'sk-test.md'), 'utf8');
  assert.equal(saved, longBody);
});

test('briefing：技能正文改了，磁盘上的全文副本跟着更新', async () => {
  const ctx = await fixture({
    skills: [{ id: 'sk-test', name: '测试技能', description: '用途', content: '旧正文', requiresMcp: 'memory' }],
  });
  ctx.member.mcp = ['memory'];
  brief(ctx, ['my-agent-base', 'memory']);
  const file = path.join(ctx.root, 'data', 'skills', 'sk-test.md');
  assert.equal(await fs.readFile(file, 'utf8'), '旧正文');

  const catalog = JSON.parse(await fs.readFile(path.join(ctx.root, 'data', 'skills.json'), 'utf8'));
  catalog.skills[0].content = '新正文';
  await fs.writeFile(path.join(ctx.root, 'data', 'skills.json'), JSON.stringify(catalog), 'utf8');
  brief(ctx, ['my-agent-base', 'memory']);
  assert.equal(await fs.readFile(file, 'utf8'), '新正文');
});

test('briefing：没挂 my-workshop 就不出现派活手册，挂了才出现', async () => {
  const ctx = await fixture();
  assert.doesNotMatch(brief(ctx, ['my-agent-base']), /派活顺序/);
  ctx.member.mcp = ['my-workshop'];
  assert.match(brief(ctx, ['my-agent-base', 'my-workshop']), /派活顺序/);
});

test('briefing：多个工作区各自给出工具前缀，写根仍然只有一个', async () => {
  const ctx = await fixture();
  ctx.member.kind = 'dispatched';
  ctx.member.mcp = ['my-workshop'];
  const workspaces = [path.join(ctx.root, 'alpha'), path.join(ctx.root, 'beta')];
  const text = buildBriefing({
    member: ctx.member, memberDir: ctx.memberDir, writeRoots: [WRITE_ROOT], workspace: workspaces[0],
    // 多工作区时每个工作区一份工具，名字由目录决定（见 kernel/workshops.mjs）
    workspaces, workshopServers: workshopServers('my-workshop', workspaces),
    cwd: ctx.member.cwd, mounted: ['my-agent-base', 'my-workshop'], root: ctx.root,
  });
  assert.match(text, /alpha（工具前缀 mcp__my-workshop-alpha__）/);
  assert.match(text, /beta（工具前缀 mcp__my-workshop-beta__）/);
  assert.match(text, new RegExp(`写文件只允许 ${WRITE_ROOT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(text, /promote-file/);
});

test('briefing：没挂 memory 就不教 memory_* 工具，挂了才教', async () => {
  const ctx = await fixture();
  assert.doesNotMatch(brief(ctx, ['my-agent-base']), /mcp__memory__/);
  assert.match(brief(ctx, ['my-agent-base', 'memory']), /mcp__memory__/);
});

test('briefing：GitHub 只读段常驻；brief.md 只管干活，不混人格', async () => {
  const ctx = await fixture();
  await fs.writeFile(path.join(ctx.memberDir, 'brief.md'), '先看证据再下结论。', 'utf8');
  const text = brief(ctx, ['my-agent-base']);
  assert.match(text, /## GitHub（只读，基础包自带）/);
  assert.match(text, /github_read_file/);
  assert.match(text, /## 这位委员的干活口径/);
  assert.match(text, /先看证据再下结论/);
  assert.doesNotMatch(text, /你是一个测试委员/, '人格只由 persona 提供，不进基础提示词');
});
