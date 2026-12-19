// P1-1 SSRF / DNS rebinding：公网目标校验、逐跳重定向、固定 IP 连接。全部离线注入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAddress, resolvePublicTarget, safeFetchText,
  isLoopbackAddress, isLoopbackBaseUrl, isPolicyError, validateHttpUrl,
} from '../server/net-policy.mjs';

test('classifyAddress：回环/私网/链路本地/IPv4-mapped/NAT64 内网都判为非公网', () => {
  const blocked = [
    '127.0.0.1', '127.1.2.3', '10.0.0.1', '172.16.5.4', '192.168.1.1',
    '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1', '240.0.0.1',
    '::1', '::', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1',
  ];
  for (const address of blocked) {
    assert.equal(classifyAddress(address).public, false, `${address} 必须判为非公网`);
  }
  const allowed = ['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888', '64:ff9b::808:808'];
  for (const address of allowed) {
    assert.equal(classifyAddress(address).public, true, `${address} 应判为公网`);
  }
});

test('resolvePublicTarget：IP 字面量回环被拒、公网放行', async () => {
  await assert.rejects(() => resolvePublicTarget('http://127.0.0.1:8788/v1/models'), /非公网地址/);
  const target = await resolvePublicTarget('http://8.8.8.8:8080/v1/models');
  assert.equal(target.address, '8.8.8.8');
});

test('resolvePublicTarget：DNS 任一记录是私网就整体拒绝（不全挑可用的）', async () => {
  const lookup = async () => [
    { address: '8.8.8.8', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ];
  await assert.rejects(() => resolvePublicTarget('http://api.example.com/v1/models', { lookup }), /解析到非公网地址 127\.0\.0\.1/);
  const goodLookup = async () => [{ address: '8.8.8.8', family: 4 }];
  const target = await resolvePublicTarget('http://api.example.com/v1/models', { lookup: goodLookup });
  assert.equal(target.address, '8.8.8.8', '固定到已校验的公网地址');
});

test('safeFetchText：重定向逐跳校验，跳回内网地址被拒', async () => {
  const resolveTarget = async (url) => {
    const parsed = new URL(url);
    // 第一跳域名是公网；重定向目标是回环，必须在第二跳被拦下。
    if (parsed.hostname === 'api.example.com') return { url: parsed, hostname: parsed.hostname, address: '8.8.8.8', family: 4 };
    if (parsed.hostname === '127.0.0.1') {
      const verdict = classifyAddress(parsed.hostname);
      if (!verdict.public) throw new Error(`拒绝访问非公网地址：${parsed.hostname}`);
    }
    return { url: parsed, hostname: parsed.hostname, address: parsed.hostname, family: 4 };
  };
  const requestHop = async (target) => {
    if (target.hostname === 'api.example.com') {
      return { status: 302, headers: { location: 'http://127.0.0.1:8788/admin' }, text: '' };
    }
    return { status: 200, headers: {}, text: '不应到达' };
  };
  await assert.rejects(
    () => safeFetchText('http://api.example.com/v1/models', { resolveTarget, requestHop }),
    /拒绝访问非公网地址/,
  );
});

test('safeFetchText：公网域名请求成功、逐跳重定向到另一公网地址也放行', async () => {
  const resolveTarget = async (raw) => {
    const url = new URL(raw);
    return { url, hostname: url.hostname, address: '1.1.1.1', family: 4 };
  };
  let hop = 0;
  const requestHop = async () => {
    hop += 1;
    if (hop === 1) return { status: 301, headers: { location: 'https://cdn.example.org/models' }, text: '' };
    return { status: 200, headers: {}, text: '{"data":[]}' };
  };
  const result = await safeFetchText('http://api.example.com/models', { resolveTarget, requestHop });
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"data":[]}');
  assert.equal(hop, 2, '重定向后请求了第二跳');
});

/* ---------------- 本地 provider 路由：按路由显式 allowLoopback ---------------- */

test('isLoopbackAddress / isLoopbackBaseUrl：只认 127/8、::1 与解析全为回环的 localhost', async () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('127.8.9.10'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('10.0.0.1'), false);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), false, 'IPv4-mapped 不算这里的回环');
  assert.equal(isLoopbackAddress('localhost'), false);

  assert.equal(await isLoopbackBaseUrl('http://127.0.0.1:8788/v1'), true);
  assert.equal(await isLoopbackBaseUrl('http://127.2.3.4:8788/v1'), true);
  assert.equal(await isLoopbackBaseUrl('http://[::1]:8788/v1'), true);
  assert.equal(await isLoopbackBaseUrl('http://10.0.0.1:8788/v1'), false);
  assert.equal(await isLoopbackBaseUrl('http://[fc00::1]:8788/v1'), false);
  assert.equal(await isLoopbackBaseUrl('http://example.com/v1'), false);
  assert.equal(await isLoopbackBaseUrl('not a url'), false);

  const localLookup = async () => [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  assert.equal(await isLoopbackBaseUrl('http://localhost:8788/v1', { lookup: localLookup }), true);
  const mixedLookup = async () => [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.5', family: 4 }];
  assert.equal(await isLoopbackBaseUrl('http://localhost:8788/v1', { lookup: mixedLookup }), false, '解析结果不全是回环就不算');
  const failingLookup = async () => { throw new Error('ENOTFOUND'); };
  assert.equal(await isLoopbackBaseUrl('http://localhost:8788/v1', { lookup: failingLookup }), false);
});

test('resolvePublicTarget：默认仍拒绝回环；allowLoopback 只多放行回环，其它私网仍然拒绝', async () => {
  await assert.rejects(() => resolvePublicTarget('http://127.0.0.1:8788/v1/models'), /非公网地址/);
  const v4 = await resolvePublicTarget('http://127.0.0.1:8788/v1/models', { allowLoopback: true });
  assert.equal(v4.address, '127.0.0.1');
  const v6 = await resolvePublicTarget('http://[::1]:8788/v1/models', { allowLoopback: true });
  assert.equal(v6.address, '::1');
  for (const url of [
    'http://10.0.0.1/v1/models', 'http://172.16.5.4/v1/models', 'http://192.168.1.1/v1/models',
    'http://169.254.169.254/v1/models', 'http://100.64.0.1/v1/models', 'http://0.0.0.0/v1/models',
    'http://[fc00::1]/v1/models', 'http://[fe80::1]/v1/models', 'http://[::ffff:127.0.0.1]/v1/models',
  ]) {
    await assert.rejects(() => resolvePublicTarget(url, { allowLoopback: true }), /非公网地址/, `${url} 即使 allowLoopback 也必须拒绝`);
  }
});

test('resolvePublicTarget：allowLoopback 下 DNS 混合结果仍逐条校验（回环+公网可，回环+其他私网拒）', async () => {
  const mixedLoopback = async () => [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  const ok = await resolvePublicTarget('http://localhost:8788/v1/models', { lookup: mixedLoopback, allowLoopback: true });
  assert.equal(ok.address, '127.0.0.1');
  const loopPublic = async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }];
  const mixed = await resolvePublicTarget('http://dual.example/v1/models', { lookup: loopPublic, allowLoopback: true });
  assert.equal(mixed.address, '8.8.8.8');
  const loopPrivate = async () => [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.5', family: 4 }];
  await assert.rejects(
    () => resolvePublicTarget('http://bad.example/v1/models', { lookup: loopPrivate, allowLoopback: true }),
    /非公网地址 10\.0\.0\.5/,
  );
});

test('safeFetchText：allowLoopback 逐跳生效——回环→回环放行，回环→其他私网被拒', async () => {
  let hop = 0;
  const okHop = async () => {
    hop += 1;
    if (hop === 1) return { status: 302, headers: { location: 'http://127.0.0.1:9999/models' }, text: '' };
    return { status: 200, headers: {}, text: '{"data":[{"id":"m"}]}' };
  };
  const ok = await safeFetchText('http://127.0.0.1:8788/v1/models', { allowLoopback: true, requestHop: okHop });
  assert.equal(ok.ok, true);
  assert.equal(hop, 2, '第二跳仍是回环，允许');

  let hop2 = 0;
  const badHop = async () => {
    hop2 += 1;
    if (hop2 === 1) return { status: 302, headers: { location: 'http://10.0.0.5/secret' }, text: '' };
    return { status: 200, headers: {}, text: '不应到达' };
  };
  await assert.rejects(
    () => safeFetchText('http://127.0.0.1:8788/v1/models', { allowLoopback: true, requestHop: badHop }),
    /非公网地址/,
  );
  assert.equal(hop2, 1, '重定向到其他私网不得再发请求');
});

test('策略拒绝与网络失败分开标记：拒绝访问/URL 校验是 policy，DNS 失败不是', async () => {
  let policyError = null;
  try { await resolvePublicTarget('http://127.0.0.1:8788/v1/models'); } catch (error) { policyError = error; }
  assert.equal(isPolicyError(policyError), true, '拒绝非公网地址属于安全策略拒绝');

  let urlError = null;
  try { validateHttpUrl('ftp://example.com/v1'); } catch (error) { urlError = error; }
  assert.equal(isPolicyError(urlError), true, 'URL 校验失败属于安全策略拒绝');

  let dnsError = null;
  const failingLookup = async () => { throw new Error('ENOTFOUND'); };
  try { await resolvePublicTarget('http://nope.example/v1/models', { lookup: failingLookup }); } catch (error) { dnsError = error; }
  assert.equal(isPolicyError(dnsError), false, 'DNS 查找失败属于网络失败，不是策略拒绝');
  assert.match(String(dnsError?.message), /域名解析失败/);
});
