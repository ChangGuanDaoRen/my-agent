// 原子文件写入小工具（Phase 3）：临时文件 → 完整写入 → fsync → 原子 rename。
// 失败时清理临时文件且不动原文件；io 可注入便于故障测试。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function defaultIo() { return fs; }

export function atomicWriteFileSync(file, data, options = {}) {
  const io = options.io ?? defaultIo();
  const encoding = options.encoding ?? 'utf8';
  const label = options.label ?? 'ATOMIC_WRITE';
  io.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = options.tmpFile ?? `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = io.openSync(tmp, 'w');
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), encoding);
    let offset = 0;
    while (offset < buffer.length) {
      const written = io.writeSync(fd, buffer, offset, buffer.length - offset);
      if (!Number.isInteger(written) || written <= 0) throw new Error('write returned 0 bytes');
      offset += written;
    }
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = null;
    io.renameSync(tmp, file);
    // 目录项同步是额外保证；Windows 上目录 fsync 可能不支持，忽略该平台的目录句柄限制。
    try {
      const dirFd = io.openSync(path.dirname(file), 'r');
      try { io.fsyncSync(dirFd); } finally { io.closeSync(dirFd); }
    } catch { /* 目录 fsync 非所有平台可用；文件已 fsync 且原子替换 */ }
    return { file, tmp, bytes: buffer.length };
  } catch (error) {
    try { if (fd !== null) io.closeSync(fd); } catch { /* ignore */ }
    try { io.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    const wrapped = new Error(`${label}_FAILED:${error?.message ?? error}`);
    wrapped.code = `${label}_FAILED`;
    wrapped.cause = error;
    throw wrapped;
  }
}
