// 旧运行时的插件参考实现：当前 kernel 不加载 plugins/，这个文件不会被面板或内核引用。
// 保留它只是为了让以后要加「会话内切模型」时有现成的参数形状可抄。
// my-agent 的模型选择工具：让模型在会话中切换后续步骤使用的 provider/model。
// 目录来自项目根目录的 models.json（由 import-pi-models.mjs 生成，不含密钥）。
// 这里直接注册普通对象，避免从项目外解析运行时包。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'select-model';
export const inject = ['tools'];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CATALOG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'models.json'), 'utf8'));

export function apply(ctx) {
  ctx.tools.register({
    name: 'select_model',
    description:
      '切换当前会话后续步骤使用的模型。provider 和 model 必须来自 models.json；只影响之后开始的步骤。',
    parameters: {
      provider: { type: 'string', required: true, description: '提供方名，例如 openai 或 example-gateway' },
      model: { type: 'string', required: true, description: '模型 id，例如 gpt-4o-mini' },
    },
    output: {
      schema: {
        type: 'object',
        required: ['provider', 'model'],
        additionalProperties: false,
        properties: {
          provider: { type: 'string' },
          model: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `model -> ${value.provider}/${value.model}` }],
    },
    async execute(args, exec) {
      const provider = CATALOG.providers?.[args.provider];
      if (!provider) throw new Error(`MODEL_NOT_FOUND: provider ${args.provider}`);
      if (!provider.models.some((item) => item.id === args.model)) {
        throw new Error(`MODEL_NOT_FOUND: ${args.provider}/${args.model}`);
      }
      if (!exec.agent?.model?.select) throw new Error('MODEL_SELECT_UNAVAILABLE: no agent');
      exec.agent.model.select({ provider: args.provider, model: args.model });
      return { provider: args.provider, model: args.model };
    },
  });
}
