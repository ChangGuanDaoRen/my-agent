// P2 小修复的回归断言：端口占用提示不能写死旧端口；runtime key 两端共用同一源码指纹函数。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

test('端口占用/无权限提示使用 PORT 常量，不再写死 8788/8790 作为实际端口', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.mjs'), 'utf8');
  // 面板的 error handler 是文件里最后一个 server.on('error')，前面那个属于远程入口。
  const at = src.lastIndexOf("server.on('error'");
  const errorBlock = src.slice(at, at + 900);
  assert.match(errorBlock, /const port = PORT/, '应直接使用统一的 PORT 常量');
  assert.doesNotMatch(errorBlock, /process\.env\.MY_AGENT_PANEL_PORT \|\| 8788/, '不能再写死 8788');
  assert.match(src, /MY_AGENT_PANEL_PORT \?\? 8790/, '默认端口仍是 8790');
});

test('runtime 源码指纹：Host 入口/常驻 Runtime Pool 与 elevated-worker 共用同一函数，runtime key 都纳入指纹', () => {
  const main = fs.readFileSync(path.join(ROOT, 'kernel', 'main.mjs'), 'utf8');
  const pool = fs.readFileSync(path.join(ROOT, 'kernel', 'runtime', 'runtime-pool.mjs'), 'utf8');
  const elevated = fs.readFileSync(path.join(ROOT, 'kernel', 'elevated-worker.mjs'), 'utf8');
  assert.match(main, /import \{ runtimeFingerprint \} from '\.\/runtime-fingerprint\.mjs'/);
  assert.match(elevated, /import \{ runtimeFingerprint \} from '\.\/runtime-fingerprint\.mjs'/);
  assert.match(main, /serveHost\(/, 'main 常驻模式委托 Host Service / Runtime Pool');
  assert.match(pool, /import \{ runtimeFingerprint as readCodeFingerprint \} from '\.\.\/runtime-fingerprint\.mjs'/);
  assert.match(pool, /code: codeFingerprint \?\? readCodeFingerprint\(\)/, 'Runtime Pool 的静态 runtime key 必须含源码指纹');
  assert.match(elevated, /code: runtimeFingerprint\(\)/, 'elevated-worker 的 runtime key 必须含源码指纹');
});
