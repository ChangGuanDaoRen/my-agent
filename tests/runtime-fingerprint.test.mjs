// P0-2：常驻内核必须感知 kernel 源码变更。源码指纹稳定、可比较、改文件即变化。
// 2026-12-18：补上「子目录也要算」的回归——旧实现只扫顶层，
// 改 kernel/prompt/*.mjs、kernel/context/*.mjs 不会触发常驻内核重建。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtimeFingerprint, fingerprintChanged } from '../kernel/runtime-fingerprint.mjs';

function scratchWithFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'my-agent-fp-'));
  fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'b.mjs'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'notes.txt'), '不参与指纹\n', 'utf8');
  return dir;
}

test('runtimeFingerprint：同一目录稳定，只算 .mjs，与目录顺序无关', () => {
  const dir = scratchWithFiles();
  try {
    const first = runtimeFingerprint(dir);
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.equal(runtimeFingerprint(dir), first);
    // 非 .mjs 文件变化不影响指纹。
    fs.writeFileSync(path.join(dir, 'notes.txt'), '改了，但不算\n', 'utf8');
    assert.equal(runtimeFingerprint(dir), first);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runtimeFingerprint：源码内容/大小变了指纹就变，常驻据此判定重建', () => {
  const dir = scratchWithFiles();
  try {
    const before = runtimeFingerprint(dir);
    fs.writeFileSync(path.join(dir, 'a.mjs'), 'export const a = 1;\nexport const added = true;\n', 'utf8');
    const after = runtimeFingerprint(dir);
    assert.notEqual(after, before);
    assert.equal(fingerprintChanged(after, before), true, '源码变了必须判为过期');
    assert.equal(fingerprintChanged(before, before), false, '源码没变应复用');
    assert.equal(fingerprintChanged('', before), true, '取不到指纹时宁可重建');
    assert.equal(fingerprintChanged(before, ''), true, '旧进程没有指纹时宁可重建');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('子目录里的源码变化也要改变指纹（prompt/context/mcp/tools 都在子目录）', () => {
  const dir = scratchWithFiles();
  try {
    fs.mkdirSync(path.join(dir, 'prompt'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'context'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'prompt', 'rules.mjs'), 'export const rules = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'context', 'manager.mjs'), 'export const manager = 1;\n', 'utf8');
    const before = runtimeFingerprint(dir);

    // 改子目录里的文件：旧实现（只扫顶层）指纹不变，常驻内核会继续跑旧代码。
    fs.writeFileSync(path.join(dir, 'prompt', 'rules.mjs'), 'export const rules = 1;\nexport const added = true;\n', 'utf8');
    const afterPrompt = runtimeFingerprint(dir);
    assert.notEqual(afterPrompt, before, '改 kernel/prompt/*.mjs 必须触发重建');

    fs.writeFileSync(path.join(dir, 'context', 'manager.mjs'), 'export const manager = 2;\n', 'utf8');
    assert.notEqual(runtimeFingerprint(dir), afterPrompt, '改 kernel/context/*.mjs 必须触发重建');

    // 新增子目录文件也要算
    fs.writeFileSync(path.join(dir, 'context', 'extra.mjs'), 'export const extra = 1;\n', 'utf8');
    assert.notEqual(runtimeFingerprint(dir), afterPrompt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('隐藏文件与 .bak-* 备份不参与指纹', () => {
  const dir = scratchWithFiles();
  try {
    const before = runtimeFingerprint(dir);
    fs.writeFileSync(path.join(dir, '.agent.mjs.bak-2026-12-14T02-49-24'), '旧备份\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.hidden.mjs'), 'export const hidden = 1;\n', 'utf8');
    assert.equal(runtimeFingerprint(dir), before, '备份与隐藏文件改动不该让常驻内核重建');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('子目录里同名文件不会互相覆盖（用相对路径而不是 basename）', () => {
  const dir = scratchWithFiles();
  try {
    fs.mkdirSync(path.join(dir, 'a'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'b'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a', 'same.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b', 'same.mjs'), 'export const x = 2;\n', 'utf8');
    const before = runtimeFingerprint(dir);
    fs.writeFileSync(path.join(dir, 'b', 'same.mjs'), 'export const x = 3;\n', 'utf8');
    assert.notEqual(runtimeFingerprint(dir), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('真实 kernel 目录能算出指纹（生产路径不为空）', () => {
  assert.match(runtimeFingerprint(), /^[0-9a-f]{16}$/);
});

test('真实 kernel 目录：改子目录源码后指纹变化（防止回归到只扫顶层）', () => {
  const kernelDir = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'kernel');
  const target = path.join(kernelDir, 'prompt', 'rules.mjs');
  const original = fs.readFileSync(target, 'utf8');
  const before = runtimeFingerprint(kernelDir);
  try {
    fs.writeFileSync(target, `${original}\n// 指纹回归探针\n`, 'utf8');
    assert.notEqual(runtimeFingerprint(kernelDir), before, 'kernel/prompt/rules.mjs 改动必须改变指纹');
  } finally {
    fs.writeFileSync(target, original, 'utf8');
  }
  assert.equal(fs.readFileSync(target, 'utf8'), original, '探针必须把源码恢复原样');
});


test('同长度内容修改且 mtime 被恢复原值：内容哈希仍能识别指纹变化', () => {
  const dir = scratchWithFiles();
  try {
    const file = path.join(dir, 'a.mjs');
    const before = runtimeFingerprint(dir);
    const stat = fs.statSync(file);
    fs.writeFileSync(file, 'export const a = 2;\n', 'utf8'); // 与原文同长度
    fs.utimesSync(file, stat.atime, stat.mtime); // 模拟 mtime 精度/缓存导致相同
    const after = runtimeFingerprint(dir);
    assert.notEqual(after, before, '同长度 + 相同 mtime 修改也必须改变指纹');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('新增/删除/重命名 .mjs 与空目录/读失败：稳定区分；备份与非 mjs 忽略', () => {
  const dir = scratchWithFiles();
  try {
    const base = runtimeFingerprint(dir);
    fs.mkdirSync(path.join(dir, 'nested', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'nested', 'deep', 'x.mjs'), 'export const x = 1;\n', 'utf8');
    const added = runtimeFingerprint(dir);
    assert.notEqual(added, base);
    fs.renameSync(path.join(dir, 'nested', 'deep', 'x.mjs'), path.join(dir, 'nested', 'deep', 'y.mjs'));
    const renamed = runtimeFingerprint(dir);
    assert.notEqual(renamed, added, '相对路径参与指纹');
    fs.rmSync(path.join(dir, 'nested'), { recursive: true, force: true });
    assert.equal(runtimeFingerprint(dir), base, '删除新增文件后恢复原指纹');
    fs.writeFileSync(path.join(dir, 'ignored.mjs.bak-2026-12-19'), 'backup', 'utf8');
    fs.writeFileSync(path.join(dir, 'readme.txt'), 'txt', 'utf8');
    assert.equal(runtimeFingerprint(dir), base, '备份与非 .mjs 不参与');
    assert.equal(runtimeFingerprint(path.join(dir, 'does-not-exist')), '', '读取失败返回空串，不返回伪指纹');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('真实 kernel 内容指纹生成成本可接受（避免明显请求路径退化）', () => {
  const started = performance.now();
  const fp = runtimeFingerprint();
  const ms = performance.now() - started;
  assert.match(fp, /^[0-9a-f]{16}$/);
  assert.ok(ms < 3000, `指纹计算耗时 ${ms.toFixed(1)}ms 应低于 3s（实测 kernel 文件数很少）`);
});
