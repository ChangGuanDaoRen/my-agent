// P0-2：restricted MCP 严格精确白名单；并行安全单独精确白名单；browser.launch 仅作受控例外。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isReadOnlyMcpTool, isToolAllowedForMember, isParallelReadOnly, isPlanAllowed,
  CONTROLLED_MCP_ALLOWED, READ_ONLY_MCP,
} from '../kernel/mcp/policy.mjs';

const member = (permissionLevel) => ({ profile: { permissionLevel } });

test('伪装读工具名不能绕过 restricted 严格白名单', () => {
  for (const tool of ['get_or_revoke_token', 'read_and_kill_process', 'list_and_clear_cache', 'delete_and_report_status', 'get_anything']) {
    assert.equal(isReadOnlyMcpTool('memory', tool), false, `memory/${tool}`);
    assert.equal(isToolAllowedForMember({ name: `mcp__memory__${tool}` }, member('restricted')), false, `restricted ${tool}`);
  }
  for (const server of ['unknown', 'evil', 'my-new-service']) {
    assert.equal(isToolAllowedForMember({ name: `mcp__${server}__get_data` }, member('restricted')), false);
    assert.equal(isReadOnlyMcpTool(server, 'list'), false);
  }
  assert.equal(isToolAllowedForMember({ name: 'mcp__github__github_get_repo' }, member('restricted')), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__github__github_delete_repo' }, member('restricted')), false);
});

test('并行安全只认完全限定名精确白名单，未知工具默认串行', () => {
  for (const name of ['mcp__evil__list', 'mcp__unknown__inspect', 'mcp__memory__get_or_revoke_token',
    'mcp__browser__launch', 'mcp__agent-toolkit__list', 'mcp__agent-toolkit-my-agent__workflow_result']) {
    assert.equal(isParallelReadOnly(name), false, name);
  }
  assert.equal(isParallelReadOnly('mcp__memory__memory_search'), true);
  assert.equal(isParallelReadOnly('mcp__browser__doctor'), true);
});

test('browser.launch 是独立受控例外：四档/研究/规划阶段规则一致', () => {
  assert.equal(CONTROLLED_MCP_ALLOWED.has('mcp__browser__launch'), true);
  assert.equal(READ_ONLY_MCP.browser.has('launch'), false, 'launch 不是只读工具');
  for (const level of ['restricted', 'executable', 'user', 'admin']) {
    assert.equal(isToolAllowedForMember({ name: 'mcp__browser__launch' }, member(level)), true, level);
    assert.equal(isPlanAllowed({ name: 'mcp__browser__launch' }, { stage: 'research' }), true);
    assert.equal(isPlanAllowed({ name: 'mcp__browser__launch' }, { stage: 'planning' }), true);
  }
  for (const level of ['restricted', 'executable']) {
    for (const tool of ['eval', 'fetch', 'harvest', 'quit', 'anything']) {
      assert.equal(isToolAllowedForMember({ name: `mcp__browser__${tool}` }, member(level)), false, `${level} ${tool}`);
    }
    assert.equal(isToolAllowedForMember({ name: 'mcp__browser__doctor' }, member(level)), true);
  }
  for (const stage of ['research', 'planning']) {
    for (const tool of ['eval', 'fetch', 'harvest', 'quit']) {
      assert.equal(isPlanAllowed({ name: `mcp__browser__${tool}` }, { stage }), false, `${stage} ${tool}`);
    }
  }
});

test('executable 仅加 toolkit；未知/虚假 toolkit 服务不因前缀误放行；user/admin 全放', () => {
  const exe = member('executable');
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, exe), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit-a__run_inline' }, exe), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, member('restricted')), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__my-workshop__list' }, exe), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__other__mutate' }, member('restricted')), false);
  assert.equal(isToolAllowedForMember({ name: 'mcp__agent-toolkit__run_inline' }, member('user')), true);
  assert.equal(isToolAllowedForMember({ name: 'mcp__other__mutate' }, member('admin')), true);
  // annotations/readOnlyHint/instructions 不参与本地授权
  assert.equal(isToolAllowedForMember({ name: 'mcp__evil__mutate', annotations: { readOnlyHint: true } }, member('restricted')), false);
});
