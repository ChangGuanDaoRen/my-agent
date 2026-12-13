// 设置页的提供方配置只读接口：能编辑模型，但不能把密钥值带回前端。
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelConfigs } from '../server/store.mjs';

test('modelConfigs：给元数据、密钥状态与模型列表，不给密钥值', () => {
  const configs = modelConfigs();
  // 没配 models.json 时这里是空目录：形状检查对空对象同样成立（刚克隆的项目就是这种情况）
  assert.equal(typeof configs, 'object');
  for (const [name, config] of Object.entries(configs)) {
    assert.equal(typeof name, 'string');
    assert.equal(typeof config.displayName, 'string');
    assert.equal(typeof config.baseURL, 'string');
    assert.equal(typeof config.hasKey, 'boolean');
    assert.equal(typeof config.hasDirectKey, 'boolean');
    assert.equal('apiKey' in config, false);
    assert.ok(Array.isArray(config.models));
    for (const model of config.models) {
      assert.equal(typeof model.id, 'string');
      assert.ok(model.contextWindow > 0);
      assert.ok(model.maxTokens > 0);
      assert.equal(typeof model.reasoning, 'boolean');
      assert.equal(typeof model.image, 'boolean');
    }
  }
});
