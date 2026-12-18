// 估算一个 MCP 挂上后会增加多少 token：工具定义（tools/list）+ 基础包的一次 briefing。
// 每个 MCP 起一次进程，结果缓存 5 分钟；失败给 null，不影响别的服务器。
// 子进程环境走统一的安全构建（白名单 + 显式 env 引用解析），绝不继承 Host 全量 process.env。
import { spawn } from 'node:child_process';
import { mcpCatalog, ROOT } from './store.mjs';
import { mcpChildEnv } from '../kernel/child-env.mjs';
import { killProcessTree } from './elevation.mjs';

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();

function contextArgs(config, context) {
  const args = [...(config.args ?? [])];
  if (config.contextArg && context && Object.keys(context).length > 0) {
    args.push('--context', Buffer.from(JSON.stringify(context), 'utf8').toString('base64'));
  }
  return args;
}

/** 起一次进程，拿到工具定义；有 briefing 工具再调一次拿提示词。 */
function measure(name, config, context, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 15_000;
  return new Promise((resolve) => {
    let childEnv;
    try {
      childEnv = mcpChildEnv(config.env ?? {});
    } catch (error) {
      resolve({ ok: false, error: `MCP 环境变量解析失败：${String(error?.message ?? error)}` });
      return;
    }
    let child;
    try {
      child = spawn(config.command, contextArgs(config, context), {
        env: childEnv,
        cwd: config.cwd ?? ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message ?? error) });
      return;
    }
    child.stdin.on('error', () => {});
    let buffer = '';
    let stderr = '';
    let done = false;
    let timer = null;
    let toolChars = 0;
    let toolCount = 0;
    // 正常完成、出错、超时都要结束整棵进程树并等它真的退出，确认不了也要报告。
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      killProcessTree(child.pid)
        .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))
        .then((killed) => {
          try { child.kill(); } catch { /* 已经退出 */ }
          resolve(killed?.ok === false ? { ...value, ok: false, error: `${value?.error ?? '估算结束'}；进程树未能确认退出` } : value);
        });
    };
    const write = (message) => {
      if (done) return;
      try { child.stdin.write(`${JSON.stringify(message)}${String.fromCharCode(10)}`); }
      catch (error) { finish({ ok: false, error: `写 stdin 失败：${error.message}` }); }
    };
    timer = setTimeout(() => finish({ ok: false, error: `超时（${Math.round(timeoutMs / 1000)}s）${stderr.slice(-120) ? `：${stderr.slice(-120)}` : ''}` }), timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-800); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf(String.fromCharCode(10))) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.error && (message.id === 1 || message.id === 2 || message.id === 3)) {
          finish({ ok: false, error: message.error.message ?? 'JSON-RPC error' });
          return;
        }
        // 通知（notifications/initialized）有些简化服务器会回一条 id 为 null 的错误，忽略即可。
        if (message.id === 1) {
          write({ jsonrpc: '2.0', method: 'notifications/initialized' });
          write({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
          continue;
        }
        if (message.id === 2) {
          const tools = message.result?.tools ?? [];
          // 用字符串长度（UTF-16），不是字节数：中文 1 字 3 字节，按字节算会高估三倍。
          toolChars = JSON.stringify(tools).length;
          toolCount = tools.length;
          const briefing = tools.find((tool) => tool.name === 'briefing');
          if (!briefing) {
            finish({ ok: true, tools: toolCount, toolChars, briefingChars: 0, tokens: Math.ceil(toolChars / 2.5) });
            return;
          }
          write({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'briefing', arguments: {} } });
          continue;
        }
        if (message.id === 3) {
          const brief = message.result?.content?.[0]?.text ?? '';
          const briefingChars = brief.length;
          finish({ ok: true, tools: toolCount, toolChars, briefingChars, tokens: Math.ceil((toolChars + briefingChars) / 2.5) });
          return;
        }
      }
    });
    child.on('error', (error) => finish({ ok: false, error: error.message }));
    child.on('exit', (code) => { if (!done) finish({ ok: false, error: `exit ${code}` }); });
    write({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'my-agent-cost', version: '1.0.0' } },
    });
  });
}

export async function mcpCost(name, context = {}, options = {}) {
  const key = `${name}|${JSON.stringify(context)}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const config = mcpCatalog()[name];
  if (!config) return { ok: false, error: 'MCP 不存在' };
  if (config.transport !== 'stdio') return { ok: false, error: '只支持 stdio' };
  const raw = await measure(name, config, context, options);
  const value = raw.ok
    ? {
      ok: true,
      tools: raw.tools ?? 0,
      toolChars: raw.toolChars ?? 0,
      briefingChars: raw.briefingChars ?? 0,
      tokens: Math.ceil(((raw.toolChars ?? 0) + (raw.briefingChars ?? 0)) / 2.5),
      estimated: true, // 按字符数换算，只是估算，不是上游真实 token 计数
      estimate: 'chars/2.5',
    }
    : raw;
  cache.set(key, { at: Date.now(), value });
  return value;
}

export async function mcpCosts(context = {}, names) {
  const list = names ?? Object.keys(mcpCatalog());
  const out = {};
  await Promise.all(list.map(async (name) => {
    out[name] = await mcpCost(name, context).catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
  }));
  return out;
}
