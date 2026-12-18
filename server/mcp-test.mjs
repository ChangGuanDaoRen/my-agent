// 测试一个 stdio MCP：启动一次、initialize、tools/list，然后杀掉。
// 子进程环境走统一的安全构建（白名单 + 显式 env 引用解析），绝不继承 Host 全量 process.env。
import { spawn } from 'node:child_process';
import { mcpCatalog, ROOT } from './store.mjs';
import { mcpChildEnv } from '../kernel/child-env.mjs';
import { killProcessTree } from './elevation.mjs';

export function testMcp(name, options = {}) {
  const config = mcpCatalog()[name];
  if (!config) throw new Error('MCP 不存在: ' + name);
  if (config.transport !== 'stdio') throw new Error('目前只测试 stdio');
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 12_000;
  let childEnv;
  try {
    childEnv = mcpChildEnv(config.env ?? {});
  } catch (error) {
    return Promise.resolve({ ok: false, error: `MCP 环境变量解析失败：${String(error?.message ?? error)}` });
  }
  return new Promise((resolve) => {
    const child = spawn(config.command, config.args ?? [], {
      env: childEnv,
      cwd: config.cwd ?? ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdin.on('error', () => { /* 服务器提前退出时写 stdin 会 EPIPE，不能让它冒成未捕获异常 */ });
    let buffer = '';
    let stderr = '';
    let done = false;
    let timer = null;
    const tail = () => stderr.split(String.fromCharCode(10)).filter((line) => line.trim()).slice(-2).join(' ');
    // 无论正常完成、出错还是超时，都要结束整棵进程树并等它真的退出，确认不了也要报告。
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      killProcessTree(child.pid)
        .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))
        .then((killed) => {
          try { child.kill(); } catch { /* 已经退出 */ }
          resolve(killed?.ok === false ? { ...value, ok: false, error: `${value?.error ?? '测试结束'}；进程树未能确认退出` } : value);
        });
    };
    const write = (message) => {
      if (done) return;
      try { child.stdin.write(`${JSON.stringify(message)}${String.fromCharCode(10)}`); }
      catch (error) { finish({ ok: false, error: `写 stdin 失败：${error.message}` }); }
    };
    timer = setTimeout(() => finish({ ok: false, error: `测试超时（${Math.round(timeoutMs / 1000)}s）${tail() ? `：${tail()}` : ''}` }), timeoutMs);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-1200); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf(String.fromCharCode(10))) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if ((message.id === 1 || message.id === 2) && message.error) {
            return finish({ ok: false, error: message.error.message ?? 'JSON-RPC error' });
          }
          if (message.id === 1) {
            write({ jsonrpc: '2.0', method: 'notifications/initialized' });
            write({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
          }
          if (message.id === 2) finish({ ok: true, tools: (message.result?.tools ?? []).map((tool) => tool.name) });
        } catch {}
      }
    });
    child.on('error', (error) => finish({ ok: false, error: error.message }));
    child.on('exit', (code) => { if (!done) finish({ ok: false, error: `exit ${code}${tail() ? `：${tail()}` : ''}` }); });
    write({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'my-agent-panel', version: '0.1.0' } },
    });
  });
}
