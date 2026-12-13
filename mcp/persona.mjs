#!/usr/bin/env node
// persona MCP（人格）：把委员的 persona.md 与 memory/core.md 作为可勾选的一段提示词。
//
// 内核不再无条件注入人格；挂了这个 MCP，内核每轮调用 identity 工具拿文本拼进系统提示词。
// 不挂就什么都不注入——这是「人格也可以关掉」的实现。
//
// 启动参数：--context <base64(JSON)> { memberDir }
// 协议：MCP / JSON-RPC 2.0 over stdio。
import readline from 'node:readline';
import { buildIdentity } from './persona-prompt.mjs';

function decodeContext(argv) {
  const index = argv.indexOf('--context');
  if (index === -1) return {};
  try {
    return JSON.parse(Buffer.from(argv[index + 1] ?? '', 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

const ctx = decodeContext(process.argv.slice(2));
const memberDir = String(ctx.memberDir ?? '');

const tools = [
  {
    name: 'identity',
    description: '内部使用：返回本委员的人格与核心记忆（persona.md + memory/core.md）。内核每轮调用一次。',
    parameters: { type: 'object', properties: {} },
    execute: async () => buildIdentity({ memberDir }),
  },
];

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

const rl = readline.createInterface({ input: process.stdin });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    replyError(null, -32700, 'parse error');
    return;
  }
  if (message.id === undefined) return;

  const { id, method, params } = message;
  try {
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'persona', version: '1.0.0' },
      });
      return;
    }
    if (method === 'tools/list') {
      reply(id, {
        tools: tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters })),
      });
      return;
    }
    if (method === 'tools/call') {
      const tool = tools.find((item) => item.name === params?.name);
      if (!tool) {
        replyError(id, -32602, `unknown tool: ${params?.name}`);
        return;
      }
      try {
        const text = await tool.execute(params?.arguments ?? {});
        reply(id, { content: [{ type: 'text', text: String(text ?? '') }] });
      } catch (error) {
        reply(id, { isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] });
      }
      return;
    }
    replyError(id, -32601, `method not found: ${method}`);
  } catch (error) {
    replyError(id, -32603, String(error?.message ?? error));
  }
});

rl.on('close', () => process.exit(0));
