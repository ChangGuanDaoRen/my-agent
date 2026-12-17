// 委员类型 × 权限档位 × Toolkit Workspace 三个独立维度。
// 类型（kind）只决定角色；权限档位（profile.permissionLevel）只对特派委员有意义，决定 Windows/操作边界；
// Workspace 只是 Toolkit 任务的执行资源，不能拿来判断委员身份或权限档位。
export const PERMISSION_LEVELS = ['restricted', 'user', 'admin'];
export const CENTRAL_WRITE_ROOT = 'C:/central';

export function permissionLevelOf(member) {
  if (!member || member.kind !== 'dispatched') return 'central';
  const value = String(member.profile?.permissionLevel ?? '').trim();
  return PERMISSION_LEVELS.includes(value) ? value : 'restricted';
}

export function normalizePermissionProfile(member) {
  if (!member || typeof member !== 'object') return member;
  if (!member.profile || typeof member.profile !== 'object' || Array.isArray(member.profile)) member.profile = {};
  if (member.kind === 'dispatched') {
    if (!PERMISSION_LEVELS.includes(member.profile.permissionLevel)) member.profile.permissionLevel = 'restricted';
  } else {
    delete member.profile.permissionLevel;
  }
  return member;
}

export function permissionPolicyOf(member) {
  const level = permissionLevelOf(member);
  if (level === 'central') {
    return {
      kind: 'central', permissionLevel: 'central', role: 'central',
      readScope: 'full-except-secrets', writeScope: 'central',
      allowAnyWrite: false, writeRoots: [CENTRAL_WRITE_ROOT],
      directExec: false, toolkitRequiredForWorkspace: false,
      toolkitOptional: true, researchPlanning: false,
    };
  }
  if (level === 'restricted') {
    return {
      kind: 'dispatched', permissionLevel: 'restricted', role: 'dispatched',
      readScope: 'full-except-secrets', writeScope: 'central',
      allowAnyWrite: false, writeRoots: [CENTRAL_WRITE_ROOT],
      directExec: false, toolkitRequiredForWorkspace: true,
      toolkitOptional: false, researchPlanning: true,
    };
  }
  return {
    kind: 'dispatched', permissionLevel: level, role: 'dispatched',
    readScope: 'full-except-secrets', writeScope: 'full-except-secrets',
    allowAnyWrite: true, writeRoots: [],
    directExec: true, toolkitRequiredForWorkspace: false,
    toolkitOptional: true, researchPlanning: true,
  };
}
