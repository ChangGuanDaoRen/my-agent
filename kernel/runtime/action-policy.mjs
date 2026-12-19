// Phase 5.2：本地 Action Policy Evaluation 与 Action 参数指纹。
// 仅依据 Host 本地权限/会话模式/显式审批配置；不信任 MCP 自报 annotations。
import crypto from 'node:crypto';
import { isToolAllowedForMember, isPlanAllowed } from '../mcp/policy.mjs';
import { permissionLevelOf, permissionPolicyOf } from '../permissions.mjs';

export const ACTION_POLICY_VERSION = 'phase5-local-policy-1';

export function canonicalJson(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalJson(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalJson(value[key]);
    }
    return out;
  }
  return value;
}

export function sha256Canonical(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalJson(value)), 'utf8').digest('hex');
}

/** 审批指纹：绑定 Action 身份（run/step/action/providerCallId）与工具名/参数；参数变化即失效。 */
export function actionFingerprintOf(action) {
  if (!action || typeof action !== 'object') return null;
  return sha256Canonical({
    actionId: action.actionId ?? null,
    runId: action.runId ?? null,
    stepId: action.stepId ?? null,
    providerCallId: action.providerCallId ?? null,
    tool: action.name ?? null,
    input: action.input ?? null,
  });
}

function approvalConfigOf(member) {
  const sources = [member?.approvalPolicy, member?.approval].filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  const lists = [];
  for (const source of sources) {
    for (const key of ['requiredTools', 'requireTools', 'requireApprovalFor', 'tools']) {
      if (Array.isArray(source[key])) lists.push(...source[key]);
    }
  }
  const envList = String(process.env.MY_AGENT_APPROVAL_TOOLS ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  lists.push(...envList);
  const requiredTools = [...new Set(lists.map((item) => String(item)).filter(Boolean))].sort();
  const requireAll = sources.some((source) => source.requireAll === true);
  const version = sources.map((source) => source.version).find((item) => typeof item === 'string' && item.trim() !== '') ?? null;
  return { requiredTools, requireAll, version };
}

export function approvalPolicyVersionOf(member) {
  const config = approvalConfigOf(member);
  if (config.version) return config.version;
  return `${ACTION_POLICY_VERSION}:${permissionPolicyOf(member).permissionLevel}:${config.requireAll ? 'all' : ''}${config.requiredTools.join(',')}`;
}

export function permissionSnapshotOf(member, { planMode = false, planStage = 'research', requiredTools = [], requireAll = false } = {}) {
  const policy = permissionPolicyOf(member);
  return {
    permissionLevel: policy.permissionLevel,
    role: policy.role,
    profileRevision: member?.profile?.profileRevision ?? null,
    directExec: policy.directExec,
    allowAnyWrite: policy.allowAnyWrite,
    toolkit: policy.toolkit,
    planMode: Boolean(planMode),
    researchStage: planMode ? planStage : null,
    requiredTools,
    requireAll,
  };
}

/**
 * 本地 Policy Evaluation：allow / deny / require_approval。
 * deny 永远优先于历史审批；require_approval 只对当前工具/参数生成一次性 Action 审批，不改变权限档位。
 */
export function evaluateActionPolicy({
  member = {}, tool = null, toolName = '', allowedTools = null, allTools = null,
  planMode = false, planStage = 'research',
} = {}) {
  const name = String(tool?.name ?? toolName ?? '');
  if (!name) return { effect: 'deny', code: 'ACTION_POLICY_DENIED', reason: '工具名为空' };
  const exists = Boolean(tool) || (Array.isArray(allTools) && allTools.some((item) => item?.name === name));
  if (!exists) return { effect: 'deny', code: 'ACTION_POLICY_DENIED', reason: `没有这个工具：${name}` };
  if (Array.isArray(allowedTools) && !allowedTools.some((item) => item?.name === name)) {
    return { effect: 'deny', code: 'TOOL_POLICY_DENIED', reason: `工具不在当前权限或会话模式允许名单内：${name}` };
  }
  if (!tool) return { effect: 'deny', code: 'TOOL_POLICY_DENIED', reason: `没有这个工具：${name}` };
  if (!isToolAllowedForMember(tool, member)) {
    return { effect: 'deny', code: 'TOOL_POLICY_DENIED', reason: `工具不在当前权限允许名单内：${name}` };
  }
  if (planMode && !isPlanAllowed(tool, { stage: planStage })) {
    return { effect: 'deny', code: 'TOOL_POLICY_DENIED', reason: `研究规划模式禁止该工具：${name}` };
  }
  const config = approvalConfigOf(member);
  const requires = config.requireAll || config.requiredTools.includes(name);
  if (requires) {
    return {
      effect: 'require_approval',
      reason: `本地审批策略要求审批：${name}`,
      policyVersion: approvalPolicyVersionOf(member),
      permissionSnapshot: permissionSnapshotOf(member, {
        planMode, planStage, requiredTools: config.requiredTools, requireAll: config.requireAll,
      }),
    };
  }
  return {
    effect: 'allow', reason: 'allowed', policyVersion: approvalPolicyVersionOf(member),
    permissionSnapshot: permissionSnapshotOf(member, {
      planMode, planStage, requiredTools: config.requiredTools, requireAll: config.requireAll,
    }),
  };
}

/** 恢复/派发前校验审批是否仍绑定当前 Action 与指纹（纯校验，不执行工具）。 */
export function approvalMatchesAction(approval, action) {
  if (!approval || !action) return { ok: false, code: 'APPROVAL_MISSING', reason: '没有审批记录' };
  if (approval.status !== 'approved' || approval.decision !== 'approved') {
    return { ok: false, code: 'APPROVAL_NOT_APPROVED', reason: `审批状态 ${approval.status ?? 'missing'}` };
  }
  if (approval.actionId !== action.actionId || approval.runId !== action.runId || approval.stepId !== action.stepId) {
    return { ok: false, code: 'APPROVAL_ACTION_MISMATCH', reason: '审批绑定的 Action 身份不匹配' };
  }
  const current = actionFingerprintOf(action);
  if (!current || current !== approval.actionFingerprint) {
    return { ok: false, code: 'APPROVAL_FINGERPRINT_MISMATCH', reason: 'Action 参数已变化，原审批失效' };
  }
  return { ok: true, code: 'OK', fingerprint: current };
}
