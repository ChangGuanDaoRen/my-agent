// 任务级模型角色：按角色挑模型、优先级明确、能力不符直接报错并给候选；配置字段归一。
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'myagent-roles-'));
process.env.MY_AGENT_HOME = home;
process.env.MY_KEY_DIR = path.join(home, 'key');
fs.mkdirSync(process.env.MY_KEY_DIR, { recursive: true });
fs.writeFileSync(path.join(process.env.MY_KEY_DIR, 'vault.json'), JSON.stringify({ env: { K1: 'sk-test-only' } }));
fs.writeFileSync(path.join(home, 'models.json'), JSON.stringify({
  default: { provider: 'p1', model: 'general-m' },
  roles: { reasoning: { provider: 'p1', model: 'think-m' }, judge: { provider: 'p2', model: 'judge-m' }, vision: { provider: 'p1', model: 'text-only' } },
  providers: {
    p1: { baseURL: 'http://127.0.0.1:9/v1', keyEnv: 'K1', models: [{ id: 'general-m' }, { id: 'think-m', maxOutput: 999 }, { id: 'text-only' }, { id: 'see-m', vision: true }] },
    p2: { baseURL: 'http://127.0.0.1:9/v1', keyEnv: 'K1', apiKey: 'sk-second', models: [{ id: 'judge-m' }] },
  },
}));

let model;
before(async () => { model = await import('../kernel/model.mjs'); });

test('字段归一：maxOutput → maxTokens，vision:true → input 含 image，input 字符串变数组', () => {
  assert.equal(model.normalizeModelFields({ maxOutput: 4096 }).maxTokens, 4096);
  assert.equal(model.normalizeModelFields({ maxOutput: 100, maxTokens: 200 }).maxTokens, 200, '显式 maxTokens 优先');
  assert.deepEqual(model.normalizeModelFields({ vision: true }).input, ['text', 'image']);
  assert.deepEqual(model.normalizeModelFields({ input: 'text' }).input, ['text']);
});

test('角色优先级：委员覆盖 > models.json 的 roles > 委员当前模型（general 专用）', () => {
  assert.equal(model.resolveRoleChoice({ roles: { reasoning: { provider: 'p2', model: 'judge-m' } } }, { roles: { reasoning: { provider: 'p1', model: 'think-m' } } }, 'reasoning').source, 'member');
  assert.equal(model.resolveRoleChoice({ model: { provider: 'p1', model: 'general-m' } }, { roles: { reasoning: { provider: 'p1', model: 'think-m' } } }, 'reasoning').model, 'think-m');
  const general = model.resolveRoleChoice({ model: { provider: 'p1', model: 'general-m' } }, { default: { provider: 'p2', model: 'judge-m' } }, 'general');
  assert.equal(general.source, 'member.model');
  assert.equal(model.resolveRoleChoice({}, {}, 'coding'), null);
});

test('loadModel 带 role：按角色取模型与归一后的 maxTokens；事件里能记到 role', () => {
  const llm = model.loadModel({ model: { provider: 'p1', model: 'general-m' } }, { role: 'reasoning' });
  assert.equal(llm.model, 'think-m');
  assert.equal(llm.maxTokens, 999, 'maxOutput 要当 maxTokens 用');
  assert.equal(llm.role, 'reasoning');
  assert.equal(model.loadModel({ model: { provider: 'p1', model: 'general-m' } }).role, null);
});

test('能力不符不静默替换：vision 角色给了非视觉模型就报错并列出候选', () => {
  assert.throws(() => model.loadModel({ roles: { vision: { provider: 'p1', model: 'text-only' } } }, { role: 'vision' }),
    (error) => /MODEL_ROLE_UNCAPABLE:vision:p1\/text-only/.test(error.message) && /p1\/see-m/.test(error.message));
  const ok = model.loadModel({ roles: { vision: { provider: 'p1', model: 'see-m' } } }, { role: 'vision' });
  assert.equal(ok.model, 'see-m', '委员显式指定视觉模型就可用');
});

test('没配角色就明说；角色名写错列出可用角色', () => {
  assert.throws(() => model.loadModel({}, { role: 'coding' }), /MODEL_ROLE_UNSET:coding/);
  assert.throws(() => model.loadModel({}, { role: 'printer' }), /MODEL_ROLE_UNKNOWN:printer（可用：general、reasoning/);
});

test('压缩阈值：默认到上下文 75% 才压；显式 compactAtTokens 优先；输出预留仍守', async () => {
  const { compactBudget } = await import('../kernel/agent.mjs');
  assert.equal(compactBudget({ contextWindow: 128000, maxTokens: 8000 }).triggerTokens, 96000);
  assert.equal(compactBudget({ contextWindow: 1000000, maxTokens: 128000 }).triggerTokens, 750000);
  assert.equal(compactBudget({ contextWindow: 128000, compactAtTokens: 50000 }).triggerTokens, 50000);
  assert.equal(compactBudget({ contextWindow: 1000, maxTokens: 500 }).triggerTokens, 500, '输出预留大时不能压到超窗口');
});
