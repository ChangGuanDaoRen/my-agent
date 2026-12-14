// 从 pi 的 models.json 生成 my-agent 的模型目录（不含密钥，只留环境变量名）。
// 用法: node import-pi-models.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PI_MODELS = process.env.PI_MODELS ?? path.join(os.homedir(), '.pi', 'agent', 'models.json');
const OUT = path.join(import.meta.dirname, 'models.json');

const pi = JSON.parse(fs.readFileSync(PI_MODELS, 'utf8'));
const keyEnvOf = (provider) => `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;

const providers = {};
for (const [name, provider] of Object.entries(pi.providers ?? {})) {
  if (!provider || typeof provider !== 'object') continue;
  const models = (provider.models ?? [])
    .filter((model) => model && typeof model.id === 'string')
    .map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      contextWindow: model.contextWindow ?? 1000000,
      maxTokens: model.maxTokens ?? 128000,
    }));
  if (models.length === 0) continue;
  providers[name] = {
    displayName: provider.name ?? name,
    api: provider.api ?? 'openai-completions',
    baseURL: provider.baseUrl ?? provider.baseURL,
    keyEnv: keyEnvOf(name),
    models,
  };
}

const catalog = {
  default: { provider: 'work-hub', model: 'deepseek-v4.1-flash' },
  providers,
};
fs.writeFileSync(OUT, `${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
console.log(`wrote ${OUT}: ${Object.keys(providers).length} providers, ${Object.values(providers).reduce((n, p) => n + p.models.length, 0)} models`);
