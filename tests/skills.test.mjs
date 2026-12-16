// 标准 Agent Skills：发现、frontmatter 校验、按需加载、references 读取、启用/禁用与旧配置兼容。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discoverSkills, parseSkillMarkdown, availableSkills, renderSkillsIndex,
  loadSkill, readSkillReference, readSkillConfig, catalogSkills, saveSkillCatalog, SkillError,
} from '../kernel/prompt/skills.mjs';

const roots = [];
after(() => { for (const dir of roots) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } });

function makeRoot(tag = 'skills') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-' + tag + '-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data', 'skills'), { recursive: true });
  return root;
}

function writeSkill(root, name, { description = '做什么用', body = '正文内容', metadata = '', references = {} } = {}) {
  const dir = path.join(root, 'data', 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const fm = `---\nname: ${name}\ndescription: ${description}\n${metadata ? `metadata:\n${metadata}\n` : ''}---\n\n${body}\n`;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), fm, 'utf8');
  for (const [rel, text] of Object.entries(references)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, 'utf8');
  }
  return dir;
}

test('parseSkillMarkdown：标准 frontmatter 必填、命名/目录一致与长度校验', () => {
  const ok = parseSkillMarkdown('---\nname: demo-skill\ndescription: 一句用途\nmetadata:\n  requires-mcp: agent-toolkit\n---\n\n正文', { dirName: 'demo-skill' });
  assert.equal(ok.name, 'demo-skill');
  assert.equal(ok.description, '一句用途');
  assert.equal(ok.metadata['requires-mcp'], 'agent-toolkit');
  assert.equal(ok.body, '正文');
  assert.throws(() => parseSkillMarkdown('没有 frontmatter'), /SKILL_NO_FRONTMATTER/);
  assert.throws(() => parseSkillMarkdown('---\nname: Bad Name\ndescription: x\n---\n'), /SKILL_BAD_NAME/);
  assert.throws(() => parseSkillMarkdown('---\nname: demo\ndescription: x\n---\n', { dirName: 'other' }), /SKILL_NAME_MISMATCH/);
  assert.throws(() => parseSkillMarkdown('---\nname: demo\ndescription: \n---\n'), /SKILL_BAD_DESCRIPTION/);
});

test('discoverSkills：只读标准目录、跳过隐藏目录、重复名称记录错误不覆盖', () => {
  const root = makeRoot('discover');
  writeSkill(root, 'alpha', { description: '甲' });
  writeSkill(root, 'beta', { description: '乙' });
  fs.mkdirSync(path.join(root, 'data', 'skills', '.hidden'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'skills', '.hidden', 'SKILL.md'), '---\nname: hidden\ndescription: x\n---\n', 'utf8');
  fs.mkdirSync(path.join(root, 'data', 'skills', 'broken'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'skills', 'broken', 'SKILL.md'), 'bad', 'utf8');
  const result = discoverSkills({ root });
  assert.deepEqual(result.skills.map((item) => item.name), ['alpha', 'beta']);
  assert.ok(result.errors.some((item) => item.dir === 'broken'));
});

test('availableSkills：默认全部；显式选择/禁用/旧别名与全局禁用配置都能生效', () => {
  const root = makeRoot('available');
  writeSkill(root, 'alpha', { description: '甲' });
  writeSkill(root, 'agent-toolkit', { description: '旧技能', metadata: '  requires-mcp: agent-toolkit' });
  assert.deepEqual(availableSkills({ root, member: {} }).map((s) => s.name), ['agent-toolkit', 'alpha']);
  assert.deepEqual(availableSkills({ root, member: { skills: ['alpha'] } }).map((s) => s.name), ['alpha']);
  // 旧 ID 别名映射到标准名称
  assert.deepEqual(availableSkills({ root, member: { skills: ['sk-my-workshop'] } }).map((s) => s.name), ['agent-toolkit']);
  assert.deepEqual(availableSkills({ root, member: { disabledSkills: ['alpha'] } }).map((s) => s.name), ['agent-toolkit']);
  fs.writeFileSync(path.join(root, 'data', 'skills.json'), JSON.stringify({ disabled: ['alpha'], aliases: { 'sk-my-workshop': 'agent-toolkit' } }), 'utf8');
  assert.deepEqual(availableSkills({ root, member: {} }).map((s) => s.name), ['agent-toolkit']);
  assert.equal(readSkillConfig({ root }).aliases['sk-my-workshop'], 'agent-toolkit');
  const index = renderSkillsIndex(availableSkills({ root, member: {} }));
  assert.match(index, /可用技能索引/);
  assert.match(index, /agent-toolkit：旧技能/);
  assert.equal(index.includes('正文内容'), false);
});

test('loadSkill 与 readSkillReference：按需读全文和 references，越界/符号链接/非 references 拒绝', (t) => {
  const root = makeRoot('load');
  const dir = writeSkill(root, 'alpha', { description: '甲', body: 'ALPHA BODY', references: { 'references/guide.md': 'GUIDE TEXT' } });
  fs.writeFileSync(path.join(dir, 'secret.md'), 'SECRET', 'utf8');
  const skill = loadSkill({ name: 'alpha', root });
  assert.equal(skill.body, 'ALPHA BODY');
  assert.match(skill.description, /甲/);
  assert.equal(readSkillReference({ name: 'alpha', path: 'references/guide.md', root }), 'GUIDE TEXT');
  for (const bad of ['references/../secret.md', '../secret.md', '/references/guide.md', 'secret.md', 'references']) {
    assert.throws(() => readSkillReference({ name: 'alpha', path: bad, root }), (error) => error instanceof SkillError);
  }
  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'OUTSIDE', 'utf8');
  const link = path.join(dir, 'references', 'link.md');
  try {
    fs.symlinkSync(outside, link);
    assert.throws(() => readSkillReference({ name: 'alpha', path: 'references/link.md', root }), /SKILL_REFERENCE_SYMLINK/);
  } catch (error) {
    if (error instanceof SkillError) throw error;
    t.skip('当前账户无法创建符号链接，符号链接拒绝未实测');
  }
  assert.throws(() => loadSkill({ name: 'nope', root }), /SKILL_NOT_FOUND/);
});

test('旧格式兼容：没有标准目录时回退 data/skills.json 与 data/skills/<id>.md（只读）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-skills-legacy-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'data', 'skills'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'skills.json'), JSON.stringify({ skills: [{ id: 'sk-old', name: '旧技能', description: '旧描述', requiresMcp: 'my-workshop' }] }), 'utf8');
  fs.writeFileSync(path.join(root, 'data', 'skills', 'sk-old.md'), '旧正文', 'utf8');
  const catalog = catalogSkills({ root });
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].id, 'sk-old');
  assert.equal(catalog[0].content, '旧正文');
  const loaded = loadSkill({ name: 'sk-old', root });
  assert.equal(loaded.legacy, true);
  assert.equal(loaded.body, '旧正文');
});

test('saveSkillCatalog：标准格式新增/更新，移除的 Skill 归档到 .archive 不物理删除', () => {
  const root = makeRoot('save');
  const saved = saveSkillCatalog({ root, skills: [
    { id: 'demo-one', name: '演示一', description: '用途一', content: '正文一', requiresMcp: 'agent-toolkit' },
  ] });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'demo-one');
  assert.equal(saved[0].content, '正文一');
  const raw = fs.readFileSync(path.join(root, 'data', 'skills', 'demo-one', 'SKILL.md'), 'utf8');
  assert.match(raw, /name: demo-one/);
  assert.match(raw, /requires-mcp: "agent-toolkit"/);
  assert.match(raw, /display-name: "演示一"/);
  const updated = saveSkillCatalog({ root, skills: [
    { id: 'demo-one', name: '演示一改', description: '用途一改', content: '正文一改' },
    { id: 'demo-two', name: '演示二', description: '用途二', content: '正文二' },
  ] });
  assert.deepEqual(updated.map((item) => item.id).sort(), ['demo-one', 'demo-two']);
  assert.equal(updated.find((item) => item.id === 'demo-one').content, '正文一改');
  const afterRemove = saveSkillCatalog({ root, skills: [
    { id: 'demo-two', name: '演示二', description: '用途二', content: '正文二' },
  ] });
  assert.deepEqual(afterRemove.map((item) => item.id), ['demo-two']);
  assert.equal(fs.existsSync(path.join(root, 'data', 'skills', 'demo-one')), false);
  const archiveDir = path.join(root, 'data', 'skills', '.archive');
  assert.equal(fs.existsSync(archiveDir), true);
  const archived = fs.readdirSync(archiveDir)[0];
  assert.equal(fs.existsSync(path.join(archiveDir, archived, 'demo-one', 'SKILL.md')), true);
});

test('标准仓库布局：<root>/skills/<name>/SKILL.md 通过 MY_AGENT_SKILLS_DIR / 根目录自动识别', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-skills-repo-'));
  roots.push(repo);
  fs.mkdirSync(path.join(repo, 'skills', 'nested-one', 'references'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'skills', 'nested-one', 'SKILL.md'), '---\nname: nested-one\ndescription: 嵌套布局\n---\n\n正文', 'utf8');
  fs.writeFileSync(path.join(repo, 'skills', 'nested-one', 'references', 'a.md'), '参考', 'utf8');
  const found = discoverSkills({ skillsRoot: repo });
  assert.deepEqual(found.skills.map((item) => item.name), ['nested-one']);
  assert.equal(loadSkill({ name: 'nested-one', skillsRoot: repo }).body, '正文');
  assert.equal(readSkillReference({ name: 'nested-one', path: 'references/a.md', skillsRoot: repo }), '参考');
  const old = process.env.MY_AGENT_SKILLS_DIR;
  try {
    process.env.MY_AGENT_SKILLS_DIR = repo;
    assert.deepEqual(availableSkills({}).map((item) => item.name), ['nested-one']);
    assert.equal(loadSkill({ name: 'nested-one' }).description, '嵌套布局');
  } finally {
    if (old === undefined) delete process.env.MY_AGENT_SKILLS_DIR; else process.env.MY_AGENT_SKILLS_DIR = old;
  }
});
