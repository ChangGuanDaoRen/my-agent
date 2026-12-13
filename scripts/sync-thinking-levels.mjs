// 从 pi 的模型配置同步思考档位：只复制 reasoning 与 thinkingLevelMap 两个字段。
// 依据：pi 的 docs/models.md「Map thinking levels」——档位由模型声明，null 表示该档位不提供。
// 跑法：node scripts/sync-thinking-levels.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PI = process.env.PI_MODELS ?? path.join(os.homedir(), '.pi', 'agent', 'models.json');
const LOCAL = 'models.json';

const pi = JSON.parse(fs.readFileSync(PI, 'utf8'));
const local = JSON.parse(fs.readFileSync(LOCAL, 'utf8'));
const providers = pi.providers ?? pi;
let copied = 0;

for (const [providerName, provider] of Object.entries(local.providers ?? {})) {
  const piProvider = providers[providerName];
  if (!piProvider || !Array.isArray(piProvider.models)) continue;
  const byId = new Map(piProvider.models.map((model) => [model.id, model]));
  for (const model of provider.models ?? []) {
    const source = byId.get(model.id);
    if (!source) continue;
    if (source.reasoning !== undefined) model.reasoning = source.reasoning === true;
    if (source.thinkingLevelMap !== undefined) model.thinkingLevelMap = source.thinkingLevelMap;
    if (model.reasoning || model.thinkingLevelMap) copied += 1;
  }
}

fs.writeFileSync(LOCAL, `${JSON.stringify(local, null, 2)}\n`, 'utf8');
console.log(`同步完成：${copied} 个模型带思考档位`);
