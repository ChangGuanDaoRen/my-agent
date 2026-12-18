// 给子进程的环境变量白名单：Host 的模型密钥、GitHub token 等不应泄漏给 MCP/Worker 子进程。
// 子进程真正需要的值由 spec.env / taskEnv 显式传入，或用 env:/vault: 引用在启动前解析。
import { isSensitiveEnvKey, resolveEnvReference } from './execution-context.mjs';

const SAFE_EXACT = new Set([
  'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USER',
  'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'windir', 'WINDIR', 'ComSpec', 'COMSPEC',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'SHELL',
  'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'PYTHONIOENCODING', 'PYTHONUTF8', 'PYTHONUNBUFFERED',
  'MY_AGENT_HOME', 'MY_AGENT_MEMBER_DIR', 'MY_AGENT_SESSION_ID', 'MY_KEY_DIR', 'PHONE_ADB',
]);

/** 返回子进程环境：安全基础变量 + 显式传入的 extra（extra 优先）；永不自动继承宿主秘密变量。 */
export function safeChildEnv(extra = {}, base = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(base ?? {})) {
    if (value === undefined) continue;
    if (!SAFE_EXACT.has(key)) continue;
    if (isSensitiveEnvKey(key)) continue;
    out[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined || value === null) continue;
    out[key] = String(value);
  }
  return out;
}

/**
 * 解析 MCP 配置 env 里的 env:NAME / ${NAME} / vault:KEY 引用。
 * 引用解析不到就直接报错（resolveEnvReference 抛出），绝不把「env:NAME」这种未解析的字面量交给子进程。
 */
export function resolveMcpEnv(specEnv = {}, { env = process.env, vault = null } = {}) {
  const out = {};
  if (!specEnv || typeof specEnv !== 'object' || Array.isArray(specEnv)) return out;
  for (const [key, value] of Object.entries(specEnv)) {
    if (value === undefined || value === null) continue;
    out[key] = resolveEnvReference(key, String(value), { env, vault });
  }
  return out;
}

/**
 * MCP 子进程的统一环境：先解析显式 env 的引用，再走 safeChildEnv（白名单基础变量 + 显式 env）。
 * 正常启动与面板上的「测试/估算」入口都必须走这里，不允许任何路径再继承整份 process.env。
 */
export function mcpChildEnv(specEnv = {}, options = {}) {
  return safeChildEnv(resolveMcpEnv(specEnv, options));
}
