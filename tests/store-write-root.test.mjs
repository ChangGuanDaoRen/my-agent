// 四档权限的写边界对外投影：面板/API 返回的 writeRoot/writeRoots/writeUnrestricted 必须与 kernel/permissions.mjs 一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { memberShell } from '../server/store.mjs';
import { permissionPolicyOf } from '../kernel/permissions.mjs';

function shellOf(member) {
  return memberShell({ sessions: [], writeRoot: '', writeRoots: [], mcp: [], ...member });
}

test('受限制档：没有写根（writeRoot 为空、writeRoots 空、writeUnrestricted false）', () => {
  const detail = shellOf({ id: 'm-restricted', profile: { permissionLevel: 'restricted' } });
  assert.equal(detail.writeUnrestricted, false);
  assert.equal(detail.writeRoot, '');
  assert.deepEqual(detail.writeRoots, []);
});

test('可执行档：同样没有内置写根', () => {
  const detail = shellOf({ id: 'm-executable', profile: { permissionLevel: 'executable' } });
  assert.equal(detail.writeUnrestricted, false);
  assert.equal(detail.writeRoot, '');
  assert.deepEqual(detail.writeRoots, []);
});

test('用户与管理员档：allowAnyWrite 时 writeRoot/writeRoots 为空，writeRootExists=true', () => {
  for (const level of ['user', 'admin']) {
    const detail = shellOf({ id: 'm-' + level, profile: { permissionLevel: level } });
    assert.equal(detail.writeUnrestricted, true, level);
    assert.equal(detail.writeRoot, '', level);
    assert.deepEqual(detail.writeRoots, [], level);
    assert.equal(detail.writeRootExists, true, level);
  }
});

test('旧 kind=central 记录按默认受限制档处理（不再是特殊写根）', () => {
  const detail = shellOf({ id: 'm-central', kind: 'central', writeRoot: 'C:/central', writeRoots: ['C:/central'] });
  assert.equal(detail.permissionLevel, 'restricted');
  assert.equal(detail.writeUnrestricted, false);
  assert.equal(detail.writeRoot, '');
  assert.deepEqual(detail.writeRoots, []);
});

test('四档对照 permissionPolicyOf：restricted / executable / user / admin 的投影一致', () => {
  const cases = [
    ['restricted', { profile: { permissionLevel: 'restricted' } }],
    ['executable', { profile: { permissionLevel: 'executable' } }],
    ['user', { profile: { permissionLevel: 'user' } }],
    ['admin', { profile: { permissionLevel: 'admin' } }],
  ];
  for (const [name, raw] of cases) {
    const member = { id: `m-${name}`, ...raw };
    const detail = shellOf(member);
    const policy = permissionPolicyOf(member);
    assert.equal(detail.writeUnrestricted, policy.allowAnyWrite, `${name}: writeUnrestricted 应与 allowAnyWrite 一致`);
    assert.deepEqual(detail.writeRoots, policy.writeRoots, `${name}: writeRoots 应与 permissionPolicyOf 一致`);
    assert.equal(detail.writeRoot, policy.allowAnyWrite ? '' : (policy.writeRoots[0] ?? ''), `${name}: writeRoot 应为策略根或空`);
  }
});
