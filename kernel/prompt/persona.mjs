// 人格与核心记忆纯函数（原 agent-persona/prompt.mjs 合并进 Host 内部 Prompt Composer）。
import fs from 'node:fs';
import path from 'node:path';

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 拼出委员的人格提示词。
 * persona.md 与 memory/core.md 都为空时返回空串——此时不注入，不占 token。
 */
export function buildIdentity({ memberDir = '' } = {}) {
  if (!memberDir) return '';
  const parts = [];
  const persona = readText(path.join(memberDir, 'persona.md'));
  if (persona !== '') parts.push(persona);
  const core = readText(path.join(memberDir, 'memory', 'core.md'));
  if (core !== '') parts.push(`长期记忆（核心）：${String.fromCharCode(10)}${core}`);
  return parts.join(String.fromCharCode(10, 10));
}
