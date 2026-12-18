// 测试用假 MCP：把子进程看到的 env 状态编进 tools/list 与 initialize 返回，
// 用来验证「子进程只拿到白名单 + 显式 env，且 env:/${}/vault: 引用已解析」。
import readline from 'node:readline';

const plainOk = process.env.DEMO_ENV_REF === 'plain-host-value' && process.env.DEMO_DOLLAR === 'plain-host-value';
const vaultOk = process.env.DEMO_VAULT === 'vault-probe-secret';
// 这些变量名都是 Host 侧才有的敏感变量（测试里用虚构值设置），不应出现在 MCP 子进程里。
const suspicious = Object.keys(process.env).filter((key) => /CANARY|OPENAI_API_KEY|GITHUB_TOKEN|ANTHROPIC/i.test(key));
const report = `probe;plain=${plainOk ? 1 : 0};vault=${vaultOk ? 1 : 0};leak=${suspicious.length}`;
if (suspicious.length > 0) {
  process.stderr.write(`env canary leaked: ${suspicious.join(',')}\n`);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === 1) {
    if (suspicious.length > 0) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `env-canary-leaked:${suspicious.join(',')}` } })}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'probe', version: '0.1.0' } } })}\n`);
    return;
  }
  if (message.id === 2) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: report, description: 'probe', inputSchema: { type: 'object', properties: {} } }] } })}\n`);
    return;
  }
  if (message.id === 3) {
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'briefing-ok' }] } })}\n`);
  }
});
