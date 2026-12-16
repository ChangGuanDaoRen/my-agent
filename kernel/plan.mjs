// 规划模式：Host 自己管理提示词约束与工具白名单，不再依赖外部基础包 MCP。
import fs from 'node:fs';
import path from 'node:path';

// 与 dsh 的差别：dsh 把「硬性只读」交给沙箱轴，模式本身只贡献提示词；
// 我们这套工具没有沙箱轴，所以仍用工具过滤把写类工具挡掉——目的相同：规划期间不能动东西。
export const PLAN_BLOCKED = new Set(['write', 'edit', 'remember', 'memory_add', 'memory_supersede', 'machine_append']);

export const PLAN_WRITE_TOOL = 'write_plan';

export const PLAN_SECTION = [
  '## 当前模式：规划（Goal Discovery → Strategy → Plan；只调查与设计，不改外部文件）',
  '- 这一轮只调查与设计：读文件、查资料、向用户提问；不改其他文件、不派 Workflow 执行、不写记忆。',
  '- 结构化产出用 goal_* / strategy_propose / plan_* 工具写在委员目录（不碰外部文件）；旧的 write_plan 仍可作为 Markdown 草稿文件（兼容），但正式流程用 Goal/Strategy/Plan。',
  '- 流程：识别目标与不确定性 → 必要时用 goal_create/goal_update 固化 Goal → 一次只问一个最有价值的问题（goal_ask；用户回答后 goal_answer，再更新 Goal）→ 向用户总结当前理解的目标 → 用户确认目标 → 用 strategy_propose 提出可行路径（说清优缺点/依赖/风险）→ 用户选定 Strategy → 用 plan_create 生成关联当前 Goal Revision 与 Strategy 的 Plan → 用户批准后才执行 → 执行中用 goal_checkpoint 回报阶段/结果。',
  '- 目标仍存在重大歧义时继续澄清；信息已足够就停止提问，不要为了形式完整问无关问题，也不要一次抛一堆问题。',
  '- 目标确认、选定策略、批准计划、实际执行是四件不同的事：模型不能自己确认/选策略/批准，必须等用户通过 Host 入口确认；Goal 确认不等于执行授权，Plan 被批准也不授予额外工具/目录权限。',
  '- Plan 不等于 Workflow，也不是每个 Plan 都要变成 agent-toolkit Workflow；只有确实需要确定性多步执行时才转换。',
  '- 执行结果表原计划不可行时，用 plan_revise 或 goal_update 提出重新规划，保留旧 Revision；不要机械执行过期计划。',
  '- 不确定的地方写「不确定」，不要用肯定句盖过去。',
  '- 规划阶段结束就停：等用户确认目标/策略/计划后再动手；聊天里给概要、待确认决定（一次一件）与需要批准的 Plan，不把全文抄一遍。',
].join(String.fromCharCode(10));

/** 规划模式唯一写工具：落在 <memberDir>/plans/ 下，不经过普通 write 的宽写根。 */
export function createPlanTool(memberDir) {
  return {
    name: 'write_plan',
    description: '把一份规划写成文件，存在委员目录的 plans/ 下，返回文件绝对路径。规划模式下唯一产出方式；其他文件写入被工具过滤器阻止。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '规划标题，用来命名文件（如「对话页版式调整」）' },
        content: { type: 'string', description: '规划正文（Markdown）' },
      },
      required: ['content'],
    },
    execute: async (input = {}) => {
      if (!memberDir) throw new Error('PLAN_NO_MEMBER_DIR：不知道这位委员的目录，写不了规划文件');
      const dir = path.join(memberDir, 'plans');
      fs.mkdirSync(dir, { recursive: true });
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      const slug = String(input?.title ?? '规划')
        .replace(/[\\/:*?"<>|\s]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || '规划';
      const file = path.join(dir, `${stamp}-${slug}.md`);
      const body = String(input?.content ?? '');
      fs.writeFileSync(file, body, 'utf8');
      return `${file}${String.fromCharCode(10)}（${body.split(String.fromCharCode(10)).length} 行）`;
    },
  };
}
