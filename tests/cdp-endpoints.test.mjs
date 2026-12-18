// 浏览器纪律（2026-12-18）：my-agent 的界面验收只用 agent-browser 的共享 Chrome（CDP 9235，同一 profile）。
// 这一组测试锁住：不再有 Edge 默认路径 / MY_UI_EDGE / 临时 profile 启动逻辑；默认端点固定 9235。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cdpFile = path.join(HERE, '..', 'scripts', 'cdp.mjs');
const smokeFile = path.join(HERE, '..', 'scripts', 'ui-smoke.mjs');
const uxFile = path.join(HERE, '..', 'scripts', 'ui-ux-check.mjs');

test('cdp.mjs：默认端点固定为共享 Chrome 的 127.0.0.1:9235，没有 Edge/临时 profile/启动浏览器残留', async () => {
  const cdp = await import('../scripts/cdp.mjs');
  assert.equal(cdp.DEFAULT_CDP_ENDPOINT, 'http://127.0.0.1:9235');
  const source = fs.readFileSync(cdpFile, 'utf8');
  for (const banned of ['msedge', 'MY_UI_EDGE', 'launchBrowser', 'resolveBrowser', 'browserCandidates', '--headless', '--user-data-dir', 'mkdtemp', 'taskkill', "method: 'Browser.close'", 'method: "Browser.close"']) {
    assert.equal(source.includes(banned), false, `cdp.mjs 不应再包含：${banned}`);
  }
  assert.equal(typeof cdp.connectBrowser, 'function');
  assert.equal(typeof cdp.launchBrowser, 'undefined');
  assert.equal(typeof cdp.openPage, 'function');
});

test('ui-smoke / ui-ux-check：连接共享 Chrome（connectBrowser），不再启动浏览器或使用 Edge', () => {
  for (const file of [smokeFile, uxFile]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.equal(source.includes('launchBrowser'), false, `${path.basename(file)} 不应再启动浏览器`);
    assert.equal(source.includes('MY_UI_EDGE'), false, `${path.basename(file)} 不应再用 MY_UI_EDGE`);
    assert.equal(/msedge|Microsoft\/Edge/i.test(source), false, `${path.basename(file)} 不应再提 Edge`);
    assert.equal(source.includes('connectBrowser'), true, `${path.basename(file)} 应通过 connectBrowser 连接共享 Chrome`);
  }
});

test('ui-ux-check：使用隔离的临时 MY_AGENT_HOME，不再改写仓库根 models.json', () => {
  const source = fs.readFileSync(uxFile, 'utf8');
  assert.equal(source.includes('modelsBackup'), false);
  assert.equal(source.includes("path.join(REPO, 'models.json')"), false, '不应把测试配置写到仓库根 models.json');
  assert.match(source, /MY_AGENT_HOME\s*=\s*home/);
  assert.match(source, /mkdtemp/);
  assert.match(source, /path\.join\(home, 'models\.json'\)/);
  assert.match(source, /MY_AGENT_HOME:\s*home/);
});
