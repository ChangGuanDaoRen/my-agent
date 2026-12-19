// 四档权限（不再区分委员类型，一律称中央委员）。权限档位（profile.permissionLevel）决定能看到与能调用什么；
// Workspace 只是 Toolkit 任务的执行资源，不能拿来判断权限档位。
//
// - restricted 受限制：全盘读取（秘密目录除外）＋读类 MCP 工具；其余工具（写文件、执行命令、agent-toolkit 等）均不能用。
// - executable 可执行：在受限制基础上，已连接 agent-toolkit 且注册了工作区时，可在注册工作区使用 agent-toolkit 全部工具。
// - user 用户：以当前 Windows 用户身份运行，是用户的化身；可使用内置写、process_run 与全部已接 MCP。
// - admin 管理员：同用户档，并以管理员提升进程长期运行（UAC 确认后开启）。
export const PERMISSION_LEVELS = ['restricted', 'executable', 'user', 'admin'];
export const DEFAULT_PERMISSION_LEVEL = 'restricted';
export const PERMISSION_LEVEL_LABELS = {
  restricted: '受限制',
  executable: '可执行',
  user: '用户',
  admin: '管理员',
};

export function normalizePermissionLevel(value) {
  const text = String(value ?? '').trim();
  return PERMISSION_LEVELS.includes(text) ? text : DEFAULT_PERMISSION_LEVEL;
}

export function permissionLevelOf(member) {
  return normalizePermissionLevel(member?.profile?.permissionLevel);
}

export function normalizePermissionProfile(member) {
  if (!member || typeof member !== 'object') return member;
  if (!member.profile || typeof member.profile !== 'object' || Array.isArray(member.profile)) member.profile = {};
  member.profile.permissionLevel = permissionLevelOf(member);
  return member;
}

export function permissionPolicyOf(member) {
  const level = permissionLevelOf(member);
  // 用户与管理员档才可直接写文件、直接执行命令；受限制与可执行档没有内置写与 process_run。
  const writable = level === 'user' || level === 'admin';
  return {
    permissionLevel: level,
    role: 'central',
    readScope: 'full-except-secrets',
    writeScope: writable ? 'full-except-secrets' : 'none',
    allowAnyWrite: writable,
    writeRoots: [],
    directExec: writable,
    // agent-toolkit：受限制档不能用；可执行档在注册工作区可用全部工具；用户与管理员档全部可用。
    toolkit: level !== 'restricted',
    toolkitRequiredForWorkspace: level === 'executable',
    // 研究规划是会话模式（所有中央委员可用），不再是某类委员的专属。
    researchPlanning: true,
  };
}
