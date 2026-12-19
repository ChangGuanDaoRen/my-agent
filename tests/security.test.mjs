// 访问控制与 MCP 响应脱敏：这些是安全边界，不能靠「地址猜不到」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { remoteIsLoopback, tokenFrom, tokenMatches, sameOrigin, validHostHeader } from '../server/auth.mjs';
import { redactMcpCatalog } from '../server/api.mjs';

test('令牌：三种来源都认，长度不同不崩、不泄露；URL query token 不再接受', () => {
  const url = new URL('http://127.0.0.1:8790/api/state?token=from-query');
  assert.equal(tokenFrom({ headers: { authorization: 'Bearer abc' } }, url), 'abc');
  assert.equal(tokenFrom({ headers: { 'x-my-agent-token': 'hdr' } }, url), 'hdr');
  assert.equal(tokenFrom({ headers: { cookie: 'a=1; my-agent-token=cookie%20v; b=2' } }, url), 'cookie v');
  assert.equal(tokenFrom({ headers: {} }, url), '', '?token= 会被浏览器历史/Referer/日志泄露，不再认');
  assert.equal(tokenFrom({ headers: {} }, new URL('http://x/api/state')), '');
});

test('令牌比较：只在完全相等时通过', () => {
  assert.equal(tokenMatches('secret-token-1234', 'secret-token-1234'), true);
  assert.equal(tokenMatches('secret-token-123', 'secret-token-1234'), false);
  assert.equal(tokenMatches('', 'secret'), false);
  assert.equal(tokenMatches('', ''), true);
});

test('本机来源识别：含远程入口隧道用的 IPv4 映射形式', () => {
  assert.equal(remoteIsLoopback('127.0.0.1'), true);
  assert.equal(remoteIsLoopback('::1'), true);
  assert.equal(remoteIsLoopback('::ffff:127.0.0.1'), true);
  assert.equal(remoteIsLoopback('192.168.1.20'), false);
  assert.equal(remoteIsLoopback(''), false);
});

test('Origin 校验：同源放行、跨站拒绝、无 Origin 的客户端放行', () => {
  assert.equal(sameOrigin({ host: '127.0.0.1:8790', origin: 'http://127.0.0.1:8790' }), true);
  assert.equal(sameOrigin({ host: '127.0.0.1:8790', origin: 'http://evil.example' }), false);
  assert.equal(sameOrigin({ host: '127.0.0.1:8790', origin: 'null' }), false);
  assert.equal(sameOrigin({ host: '127.0.0.1:8790' }), true);
  assert.equal(sameOrigin({ host: '127.0.0.1:8790', origin: '不是 URL' }), false);
});

test('Host 头校验（DNS rebinding）：只认回环与配置地址，攻击域名一律拒绝', () => {
  const local = { boundHost: '127.0.0.1', port: 8790, allowAny: false };
  assert.equal(validHostHeader('127.0.0.1:8790', local), true);
  assert.equal(validHostHeader('localhost:8790', local), true);
  assert.equal(validHostHeader('[::1]:8790', local), true);
  assert.equal(validHostHeader('[::ffff:127.0.0.1]:8790', local), true);
  // 恶意网页把域名重绑定到 127.0.0.1 后，浏览器带来的 Host 是攻击者域名。
  assert.equal(validHostHeader('attacker.example:8790', local), false);
  assert.equal(validHostHeader('evil-rebind.com', local), false);
  assert.equal(validHostHeader('', local), false);
  // 局域网模式：任意 Host 放行，由 TOKEN 承担访问控制。
  assert.equal(validHostHeader('phone.local:8790', { boundHost: '0.0.0.0', port: 8790, allowAny: true }), true);
  // 显式绑定非回环地址时，只认这个主机名。
  const bound = { boundHost: '192.168.1.20', port: 8790, allowAny: false };
  assert.equal(validHostHeader('192.168.1.20:8790', bound), true);
  assert.equal(validHostHeader('192.168.1.20:9999', bound), true, '端口在回环/配置地址上不强制，避免代理改写端口误伤');
  assert.equal(validHostHeader('192.168.1.21:8790', bound), false);
});

test('MCP 目录响应不带 env 的值，但保留命令与变量名', () => {
  const redacted = redactMcpCatalog({
    demo: { transport: 'stdio', command: 'node', args: ['x.mjs'], env: { SECRET: 'sk-real', OTHER: 'v' }, cwd: 'C:/x' },
  });
  assert.equal(redacted.demo.command, 'node');
  assert.deepEqual(redacted.demo.args, ['x.mjs']);
  assert.deepEqual(redacted.demo.envKeys.sort(), ['OTHER', 'SECRET']);
  assert.equal(JSON.stringify(redacted).includes('sk-real'), false);
  assert.equal('env' in redacted.demo, false);
});
