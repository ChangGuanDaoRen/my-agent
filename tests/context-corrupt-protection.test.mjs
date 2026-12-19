// Stage 1 加固：Context State 损坏后拒绝一切普通写入/压缩/保护；修复必须显式走 repairContextState（先备份）；
// 原子写失败不允许退回直接覆盖原文件。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  contextStateFile, canonicalHistoryFile, readContextState, writeContextState, repairContextState, blankContextState,
} from '../kernel/context/store.mjs';
import {
  compactNow, previewCompact, pinMessage, unpinMessage, restoreBlock, undoLast, ensureContextBranch,
  prepareActiveContext, inspectContext,
} from '../kernel/context/manager.mjs';

const dirs = [];
after(async () => { for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); });

async function tempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeCanonical(memberDir, sessionId, count = 12) {
  const file = canonicalHistoryFile(memberDir, sessionId);
  fss.mkdirSync(path.dirname(file), { recursive: true });
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(JSON.stringify({ role: i % 2 === 0 ? 'user' : 'assistant', content: `第 ${i} 条消息：${'材料'.repeat(200)}` }));
  }
  fss.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
  return count;
}

async function corruptSetup() {
  const memberDir = await tempDir('myagent-ctx-corrupt2-');
  const sessionId = 's-corrupt';
  writeCanonical(memberDir, sessionId);
  const file = contextStateFile(memberDir, sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{"v":2, broken', 'utf8');
  return { memberDir, sessionId, file };
}

test('损坏状态下：手动压缩与预览都返回 context_corrupt，且不改原文件', async () => {
  const { memberDir, sessionId, file } = await corruptSetup();
  const llm = { contextWindow: 20000, maxTokens: 1000 };
  const preview = previewCompact({ memberDir, sessionId, llm, options: { force: true } });
  assert.equal(preview.ok, false);
  assert.equal(preview.reason, 'context_corrupt');

  const result = await compactNow({ memberDir, sessionId, llm, options: { force: true, trigger: 'manual' } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'context_corrupt');
  assert.equal(await fs.readFile(file, 'utf8'), '{"v":2, broken');
});

test('损坏状态下：pin / unpin / restore / undo / ensureContextBranch 全部拒绝，原文件保留', async () => {
  const { memberDir, sessionId, file } = await corruptSetup();
  const cases = [
    () => pinMessage({ memberDir, sessionId, messageId: 'm-1' }),
    () => unpinMessage({ memberDir, sessionId, messageId: 'm-1' }),
    () => restoreBlock({ memberDir, sessionId, blockId: 'blk-unknown' }),
    () => undoLast({ memberDir, sessionId }),
    () => ensureContextBranch({ memberDir, sessionId, lineId: 'b-x', parentLineId: 'main', forkIndex: 0 }),
  ];
  for (const run of cases) {
    let error = null;
    try { await run(); } catch (caught) { error = caught; }
    assert.ok(error, '必须抛错');
    assert.equal(error.code, 'CONTEXT_CORRUPT');
  }
  assert.equal(await fs.readFile(file, 'utf8'), '{"v":2, broken');
});

test('损坏状态下：prepareActiveContext 不压缩、按全文投影继续，并发出 context_corrupt 状态', async () => {
  const { memberDir, sessionId } = await corruptSetup();
  const activeMessages = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `消息 ${i} ${'字'.repeat(200)}` }));
  const events = [];
  const result = await prepareActiveContext({
    memberDir, sessionId, llm: { contextWindow: 20000, maxTokens: 1000 },
    branchId: 'main', activeMessages, emit: (event) => events.push(event),
  });
  assert.ok(events.some((event) => event.type === 'status' && event.phase === 'context_corrupt'));
  assert.equal(result.info.reason, 'context_corrupt');
  assert.equal(result.info.compacted, false);
  assert.equal(result.messages.length, activeMessages.length);
  const inspected = inspectContext({ memberDir, sessionId, llm: { contextWindow: 20000, maxTokens: 1000 } });
  assert.ok(inspected.corrupt);
});

test('repairContextState：先把原文件复制成独立备份，再写空状态；修好后普通操作恢复可用', async () => {
  const { memberDir, sessionId, file } = await corruptSetup();
  const result = await repairContextState(memberDir, sessionId);
  assert.equal(result.repaired, true);
  assert.ok(result.backup && result.backup !== file);
  assert.equal(await fs.readFile(result.backup, 'utf8'), '{"v":2, broken', '备份必须是损坏文件的原文');
  const repaired = readContextState(memberDir, sessionId);
  assert.equal(repaired.corrupt, undefined);
  assert.equal(repaired.blocks.length, 0);
  assert.equal(repaired.repairedFrom, path.basename(result.backup));

  // 修好后 pin 又能用了
  const pinned = await pinMessage({ memberDir, sessionId, messageId: 'm-1' });
  assert.equal(pinned.ok, true);

  // 健康状态再调用 repair 是 no-op
  const again = await repairContextState(memberDir, sessionId);
  assert.equal(again.repaired, false);
  assert.equal(again.reason, 'healthy');
});

test('原子写失败（目标只读）不退回直接覆盖：抛 CONTEXT_WRITE_FAILED，原文件不变', async () => {
  const memberDir = await tempDir('myagent-ctx-ro-');
  const sessionId = 's-ro';
  const file = contextStateFile(memberDir, sessionId);
  const first = writeContextState(memberDir, sessionId, blankContextState(sessionId));
  const before = await fs.readFile(file, 'utf8');
  await fs.chmod(file, 0o444);
  let error = null;
  try { writeContextState(memberDir, sessionId, { ...first, blockHint: 'x' }); } catch (caught) { error = caught; }
  try { await fs.chmod(file, 0o666); } catch { /* ignore */ }
  assert.ok(error, '必须抛错');
  assert.equal(error.code, 'CONTEXT_WRITE_FAILED');
  assert.equal(await fs.readFile(file, 'utf8'), before, '原文件不能被覆盖');
});
