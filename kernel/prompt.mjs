// 兼容入口：Prompt Composer 已拆到 kernel/prompt/ 各模块；保留导出给旧测试/调用。
export { composeSystemPrompt, renderMcpInstructions, collectProjectRules, resolveAgentRoot } from './prompt/composer.mjs';
export { buildIdentity } from './prompt/persona.mjs';
export { loadRules, renderRules } from './prompt/rules.mjs';
export { availableSkills, discoverSkills, loadSkill, readSkillReference, resolveSkillsRoot } from './prompt/skills.mjs';

export function buildSystemPrompt() {
  return '';
}
