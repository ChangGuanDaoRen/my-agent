// 规划模式：Host 自己管理提示词约束与工具白名单，不再依赖外部基础包 MCP。
import fs from 'node:fs';
import path from 'node:path';

// 与 dsh 的差别：dsh 把「硬性只读」交给沙箱轴，模式本身只贡献提示词；
// 我们这套工具没有沙箱轴，所以仍用工具过滤把写类工具挡掉——目的相同：规划期间不能动东西。
export const PLAN_BLOCKED = new Set(['write', 'edit', 'remember', 'memory_add', 'memory_supersede', 'machine_append']);

export const PLAN_WRITE_TOOL = 'write_plan';

export const PLAN_SECTION = [
  '## 当前模式：规划（只调查与设计，产出是一份文件）',
  '- 这一轮只调查与设计：读文件、查资料、问委员长；不改其他文件、不派工作流执行、不写记忆。',
  '- 产出只有一样：把规划写成一份文件，用 write_plan（标题 + 正文）。它是规划模式里唯一能写东西的工具。',
  '- 那份文件里写：目标；已核实的事实（每句带证据，没证据的标「我推断」）；步骤与验收；风险与不做的事；需要点头的决定（一次只问一件，说清不做的后果）。',
  '- 聊天里只回两样：文件路径一行，以及需要点头的决定（没有就不写）。不要把规划的正文再抄一遍。',
  '- 不确定的地方写「不确定」，不要用肯定句盖过去。',
  '- 写完就停：等委员长点头再动手；非要动手才能验证的，在文件里写清需要做什么。',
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
