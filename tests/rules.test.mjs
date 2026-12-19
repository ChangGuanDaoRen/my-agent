// Rules 加载器边界：全局/Host/项目分层、符号链接拒绝、缺失文件不崩、动态生效。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRules, renderRules, resolveRulesRoot, CODE_ROOT } from '../kernel/prompt/rules.mjs';
import { resolveSkillsRoot } from '../kernel/prompt/skills.mjs';

const roots = [];
after(() => { for (const dir of roots) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } });

function makeRules(tag = 'rules') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-' + tag + '-'));
  roots.push(root);
  const rules = path.join(root, 'data', 'rules');
  fs.mkdirSync(path.join(rules, 'global'), { recursive: true });
  fs.mkdirSync(path.join(rules, 'hosts'), { recursive: true });
  fs.writeFileSync(path.join(rules, 'global', '00-a.md'), '# 全局 A\n- 内容 A', 'utf8');
  fs.writeFileSync(path.join(rules, 'global', '10-b.md'), '# 全局 B\n- 内容 B', 'utf8');
  fs.writeFileSync(path.join(rules, 'global', 'README.md'), '目录说明不是规则', 'utf8');
  fs.writeFileSync(path.join(rules, 'hosts', 'my-agent.md'), '# Host\n- Host 内容', 'utf8');
  return root;
}

test('loadRules：按 global 文件名顺序加载 + host + project，跳过 README', () => {
  const root = makeRules();
  const project = path.join(root, 'AGENTS.md');
  fs.writeFileSync(project, '# 项目\n- 项目内容', 'utf8');
  const loaded = loadRules({ root, projectRules: [project] });
  assert.deepEqual(loaded.files.map((file) => file.scope), ['global', 'global', 'host', 'project']);
  assert.deepEqual(loaded.files.map((file) => file.file), ['00-a.md', '10-b.md', 'my-agent.md', 'AGENTS.md']);
  assert.equal(loaded.files.some((file) => file.file === 'README.md'), false);
  const rendered = renderRules(loaded);
  assert.match(rendered, /## 全局规则/);
  assert.match(rendered, /## Host 适配规则/);
  assert.match(rendered, /## 项目规则/);
  assert.ok(rendered.indexOf('全局 A') < rendered.indexOf('全局 B'));
  assert.equal(rendered.includes('目录说明不是规则'), false);
});

test('缺失 global/host 目录或空文件不崩；errors 如实记录', () => {
  const missing = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-rules-missing-'));
  roots.push(missing);
  const loaded = loadRules({ root: missing });
  assert.equal(loaded.files.length, 0);
  assert.equal(renderRules(loaded), '');
  assert.ok(loaded.errors.some((item) => item.scope === 'global'));
  assert.ok(loaded.errors.some((item) => item.scope === 'host'));
  const emptyRoot = makeRules('empty');
  fs.writeFileSync(path.join(emptyRoot, 'data', 'rules', 'global', '00-a.md'), '  \n', 'utf8');
  const loaded2 = loadRules({ root: emptyRoot });
  assert.ok(loaded2.errors.some((item) => item.file === '00-a.md' && item.code === 'empty'));
});

test('规则文件是符号链接时拒绝读取，不泄露目标内容', (t) => {
  const root = makeRules('symlink');
  const outside = path.join(root, 'outside.md');
  fs.writeFileSync(outside, '# 外部规则\n- 不应读取', 'utf8');
  const target = path.join(root, 'data', 'rules', 'global', '20-link.md');
  try {
    fs.symlinkSync(outside, target);
  } catch {
    t.skip('当前账户无法创建符号链接，跳过');
    return;
  }
  const loaded = loadRules({ root });
  assert.equal(loaded.files.some((file) => file.text.includes('不应读取')), false);
  assert.ok(loaded.errors.some((item) => item.file === '20-link.md' && item.code === 'symlink_rejected'));
});

test('resolveRulesRoot 尊重 MY_AGENT_RULES_DIR / MY_AGENT_HOME，默认指向同级 agent-rules', () => {
  const oldDir = process.env.MY_AGENT_RULES_DIR;
  const oldHome = process.env.MY_AGENT_HOME;
  try {
    delete process.env.MY_AGENT_RULES_DIR;
    delete process.env.MY_AGENT_HOME;
    assert.equal(path.basename(resolveRulesRoot()), 'agent-rules');
    process.env.MY_AGENT_RULES_DIR = 'C:/tmp/custom-rules';
    assert.equal(resolveRulesRoot(), path.resolve('C:/tmp/custom-rules'));
    delete process.env.MY_AGENT_RULES_DIR;
    process.env.MY_AGENT_HOME = 'C:/tmp/custom-home';
    assert.equal(resolveRulesRoot(), path.resolve('C:/tmp/custom-home', 'data', 'rules'));
  } finally {
    if (oldDir === undefined) delete process.env.MY_AGENT_RULES_DIR; else process.env.MY_AGENT_RULES_DIR = oldDir;
    if (oldHome === undefined) delete process.env.MY_AGENT_HOME; else process.env.MY_AGENT_HOME = oldHome;
  }
});

test('规则内容变化再次 load 即生效（无缓存）', () => {
  const root = makeRules('dynamic');
  assert.match(renderRules(loadRules({ root })), /内容 A/);
  fs.writeFileSync(path.join(root, 'data', 'rules', 'global', '00-a.md'), '# 全局 A\n- 内容 A 更新', 'utf8');
  assert.match(renderRules(loadRules({ root })), /内容 A 更新/);
  assert.equal(renderRules(loadRules({ root })).includes('内容 A\n'), false);
});

test('目录化 hosts/<host>/*.md 按文件名加载；data/rules.json 可禁用指定规则文件', () => {
  const root = makeRules('dirhost');
  fs.rmSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent.md'));
  fs.mkdirSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent', '00-host.md'), '# Host 0\n- host 0', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent', '10-extra.md'), '# Host 10\n- host 10', 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'rules', 'hosts', 'my-agent', 'README.md'), '说明不加载', 'utf8');
  const loaded = loadRules({ root });
  assert.deepEqual(loaded.files.filter((f) => f.scope === 'host').map((f) => f.file), ['00-host.md', '10-extra.md']);
  assert.equal(loaded.files.some((f) => f.file === 'README.md'), false);
  fs.writeFileSync(path.join(root, 'data', 'rules.json'), JSON.stringify({ disabled: ['hosts/my-agent/10-extra.md', 'global/10-b.md'] }), 'utf8');
  const filtered = loadRules({ root });
  assert.deepEqual(filtered.files.filter((f) => f.scope === 'global').map((f) => f.file), ['00-a.md']);
  assert.deepEqual(filtered.files.filter((f) => f.scope === 'host').map((f) => f.file), ['00-host.md']);
  assert.equal(filtered.skipped.length, 2);
});

test('MY_AGENT_HOME 等于仓库根时，规则与技能回退到同级 agent-rules / agent-skills（生产真实组合）', () => {
  const oldHome = process.env.MY_AGENT_HOME;
  const oldRulesDir = process.env.MY_AGENT_RULES_DIR;
  const oldSkillsDir = process.env.MY_AGENT_SKILLS_DIR;
  try {
    // runner.mjs 与 run.mjs 在生产里就是这么设的：MY_AGENT_HOME = 仓库根，并显式以它为 root 传给 composer。
    process.env.MY_AGENT_HOME = CODE_ROOT;
    delete process.env.MY_AGENT_RULES_DIR;
    delete process.env.MY_AGENT_SKILLS_DIR;
    const root = process.env.MY_AGENT_HOME;
    assert.equal(resolveRulesRoot({ root }), path.resolve(CODE_ROOT, '..', 'agent-rules'));
    // skillsContainer 会识别标准 <repo>/skills 子目录，返回真正的技能容器目录。
    const skillsRepo = path.resolve(CODE_ROOT, '..', 'agent-skills');
    const skillsContainerPath = path.join(skillsRepo, 'skills');
    const expectSkills = fs.existsSync(skillsContainerPath) ? skillsContainerPath : skillsRepo;
    assert.equal(resolveSkillsRoot({ root }), expectSkills);
    // 不传 root 的旧调用路径也应一致（不能出现「传 root 走 data/、不传走同级」的分裂）。
    assert.equal(resolveRulesRoot(), path.resolve(CODE_ROOT, '..', 'agent-rules'));
    assert.equal(resolveSkillsRoot(), expectSkills);
  } finally {
    if (oldHome === undefined) delete process.env.MY_AGENT_HOME; else process.env.MY_AGENT_HOME = oldHome;
    if (oldRulesDir === undefined) delete process.env.MY_AGENT_RULES_DIR; else process.env.MY_AGENT_RULES_DIR = oldRulesDir;
    if (oldSkillsDir === undefined) delete process.env.MY_AGENT_SKILLS_DIR; else process.env.MY_AGENT_SKILLS_DIR = oldSkillsDir;
  }
});
