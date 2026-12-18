// Prompt Composer 的上下文模块：运行环境 + 任务执行上下文（唯一一份角色/权限/工作区描述）
// + 执行引擎（仅在确需执行引擎时给特派委员完整指导）+ brief / remember / memory 使用口径 / 用户偏好。
// 规则：同一事实只在一个 section 里讲；不再像旧版那样在 envSection 与 workshopSection 各讲一遍角色和权限。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { permissionPolicyOf } from '../permissions.mjs';

const NL = String.fromCharCode(10);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function permissionLabel(policy) {
  if (policy.kind === 'central') return '中央委员';
  const level = policy.permissionLevel === 'user' ? '用户权限' : policy.permissionLevel === 'admin' ? '管理员权限' : '受限';
  return `特派委员（${level}档位）`;
}

function roleSectionText(policy) {
  const mode = policy.researchPlanning
    ? '研究规划模式可用（特派专属；研究阶段只调查，规划阶段出 Plan，不执行修改）'
    : '研究规划模式不可用（中央委员没有研究规划模式）';
  if (policy.kind === 'central') {
    return `角色与权限：中央委员（智囊团/参谋，负责分析、讨论、评审与提供意见；不是项目经理、总调度器或工作流负责人）。读取全盘（秘密目录除外，受 Windows ACL 限制）。${mode}。`;
  }
  if (policy.permissionLevel === 'restricted') {
    return `角色与权限：${permissionLabel(policy)}。读取全盘（秘密目录除外，受 Windows ACL 限制）；中央区域 C:/central 可直接写；受限档位下工作区里的项目修改与命令执行只能通过 agent-toolkit Toolkit 能力完成，没有 process_run，不能用内置 write/edit 绕过 Toolkit 写工作区。${mode}。`;
  }
  return `角色与权限：${permissionLabel(policy)}。全盘读取与写入（秘密目录除外，仍受 Windows ACL 限制），以当前 Windows 身份长期运行；可直接使用 process_run 或内置文件工具，agent-toolkit 可选（复杂/需恢复/需验证/需交付的任务用）。${mode}。`;
}

function envSection({
  member = {}, workspaces = [], writeRoots = [], cwd = '', mounted = [],
  executionContext = null, resources = [], envKeys = [],
}) {
  const policy = permissionPolicyOf(member);
  const now = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
  const targets = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const roots = policy.kind === 'central'
    ? (writeRoots.length ? writeRoots : policy.writeRoots)
    : (policy.allowAnyWrite ? [] : (writeRoots.length ? writeRoots : policy.writeRoots));
  const lines = [
    '## 运行环境（每轮现场生成，变了以这里为准）',
    `- 现在：${now}（北京时间）；系统：${os.type()} ${os.release()}（${process.platform}、${os.arch()}）`,
    `- 进程目录（Host 进程 cwd）：${cwd || '（未配置）'}`,
    `- ${roleSectionText(policy)}`,
  ];
  if (policy.kind === 'central') {
    lines.push(`- 可写目录（中央写入权；内置 write/edit 强制边界）：${roots.join('、') || '（未配置，写操作会被拒）'}。中央资料/笔记/分析报告/决策草稿可直接写，不强制走 staging。`);
  } else if (policy.permissionLevel === 'restricted') {
    lines.push(`- 可写目录：${(roots.length ? roots : ['C:/central']).join('、')}（中央区域直接写）。`);
  } else {
    lines.push('- 可写范围：除秘密目录外的路径（秘密目录在文件/搜索入口拒绝）；写边界以代码为准。');
  }
  if (executionContext) {
    lines.push(
      '- 任务执行上下文（临时，仅本次会话；不是 Agent 身份）：',
      `  - 任务目标：${executionContext.task || '（未写，以本轮用户消息为准）'}`,
      `  - 任务工作区（执行资源，Workspace 不是 Agent 身份属性）：${targets.join('、') || '（未绑定；需要工具时由任务指定）'}`,
      `  - 任务 cwd：${executionContext.cwd || '（未单独指定）'}`,
      `  - 资源路径（只作为上下文引用，不自动授予权限）：${resources.length ? resources.join('、') : '（无）'}`,
      `  - 任务环境变量名（不显示值）：${envKeys.length ? envKeys.join('、') : '（无）'}`,
    );
  } else {
    lines.push(
      `- 工作区：${targets.join('、') || '（未绑定固定工作区；需要执行引擎时由任务上下文指定）'}`,
      '- 旧版配置里的 workspace/workshop/workspaces 只作兼容读取；Agent 身份不依赖固定 Workspace。',
    );
  }
  lines.push(
    `- 已接的 MCP：${mounted.length ? mounted.join('、') : '（无）'}`,
    '- 基础文件工具 read/write/edit/ls/grep/glob/find、会话检索、remember、交接、规划、Goal/Plan、Skill 加载由 Host 直接提供，不依赖 MCP。',
    '- 机器事实（路径、端口、版本、进程）按任务需要查 machine 服务，不要猜；没查到时说不确定，不要把整份机器事实库塞进上下文。',
  );
  return lines.join(NL);
}

/**
 * 执行引擎说明：
 *   - 中央委员：不给执行引擎操作指南（参谋/评审不是工作流负责人），挂载了也只说明能力属性。
 *   - 特派委员：只在确实挂了 agent-toolkit/工作区执行引擎进程时给完整调度指导；没挂就说明未挂载，不编造工具。
 * 工作区 → 工具前缀映射只在有执行引擎时列一次。
 */
function executionEngineSection({ member = {}, workspaces = [], workshopServers = [], mounted = [] }) {
  const policy = permissionPolicyOf(member);
  const targets = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const toolkitServers = (Array.isArray(workshopServers) ? workshopServers : [])
    .filter((item) => item && item.serverName && item.workspace && targets.includes(item.workspace));
  const hasToolkit = toolkitServers.length > 0 || mounted.includes('agent-toolkit') || mounted.includes('my-workshop');

  if (policy.kind === 'central') {
    if (!hasToolkit) return '';
    return [
      '## 执行引擎（已挂载 agent-toolkit；中央委员仅作能力参考）',
      '- 中央委员是参谋/评审者，不承担工作流负责人或项目执行职责；需要确定性多步执行/交付时，把工序与验收方案交用户或承担该任务的特派委员。',
      targets.length ? `- 当前会话任务工作区（执行资源）：${targets.join('、')}（仅作上下文，不代表身份）。` : '',
    ].filter(Boolean).join(NL);
  }

  const lines = [];
  if (!hasToolkit) {
    lines.push('## 执行引擎（未挂载 agent-toolkit）', '- 当前没有挂载 agent-toolkit / 工作区执行引擎；需要执行引擎时先按本机配置挂载，不要自己重写一套 Workflow Runtime。');
    if (targets.length) lines.push(`- 当前会话任务工作区（尚未绑定执行引擎进程）：${targets.join('、')}`);
    return lines.join(NL);
  }

  lines.push('## 执行引擎（agent-toolkit；特派委员任务）');
  if (targets.length) {
    lines.push('工作区 → 执行引擎工具前缀：');
    for (const dir of targets) {
      const found = toolkitServers.find((item) => item.workspace === dir);
      lines.push(found ? `- ${dir} → mcp__${found.serverName}__` : `- ${dir}：未挂对应执行引擎进程（未绑定时不能用它执行工作区操作）`);
    }
    lines.push('- 工作区不止一个时用对应前缀调用，不要把工作区 A 的工序跑到 B；runId 只在所属工作区数据根下有意义，汇报要带工作区归属。');
  } else {
    lines.push('- 当前任务未指定工作区；需要执行引擎时由任务执行上下文指定工作区。');
  }
  lines.push(policy.permissionLevel === 'restricted'
    ? '执行入口：受限档位下 agent-toolkit 是工作区操作的主要入口；需要确定性多步处理、模型生成/语义判定、结构化校验、并行或可恢复执行时交给工作流引擎，不要自己重写 Workflow Runtime。'
    : '执行分工：简单直接的任务直接用 Host 文件工具或 process_run；复杂、长时间、需暂停恢复/验证/交付的任务交给 agent-toolkit（可选，不为用而用，也不放弃它的恢复与验证能力）。');

  const primary = toolkitServers[0]?.serverName ?? (mounted.includes('agent-toolkit') ? 'agent-toolkit' : 'my-workshop');
  lines.push(...toolkitWorkflowGuidance(primary));
  return lines.join(NL);
}

// 只有已挂执行引擎的特派委员才收到这段操作指导（可注入 primary 服务名做测试）。
export function toolkitWorkflowGuidance(primary = 'agent-toolkit') {
  const prefix = `mcp__${primary}__`;
  return [
    '调度顺序：',
    `1. 先看能力：${prefix}list 或 capability_list 看摘要；需要完整合同再 capability_get / list {id}，以服务当前注册的规范 ID 为准，不猜旧名。`,
    '2. 拆中间物：从材料到产物需要哪些中间数据；每步输入输出写清，引用 $input.x 或 $steps.<id>.output.x。',
    '3. 写可判输入：参数写成能判对错的句子；需要结构化数据时给 schema，不写空泛质量词。',
    `4. 预检：组好工序先 ${prefix}validate_program（格式、能力、引用、类型、map、commit 都查；不执行、不花钱）；不过先改工序。`,
    '5. 运行与等待：短工序用 run_inline / run_program 带 waitMs；多条独立工序先启动（waitMs=0）再分别 wait，有依赖的等前一条产物；不反复 inspect 轮询。',
    '6. 真值与验收：inspect/wait 的 steps[].output 是摘要，真值用 result 按步取；机械条件用校验能力，语义判断用 judge 并传原文参照；验收未过不交付。',
    '7. 取消与不确定：wait 超时只是没等完；cancel 回执 cancelling 不等于 cancelled，要 inspect 看到 cancelled。非幂等步骤超时/断连可能是 OUTCOME_UNKNOWN，先查询核实，不自动重发。',
    '8. 汇报：每步状态、产物位置/大小/哈希、验收结论；失败说明哪一步与影响，不绕过验收直接交付。',
  ];
}

function briefSection({ memberDir = '' }) {
  const text = memberDir ? readText(path.join(memberDir, 'brief.md')) : '';
  return text ? `## 这位委员的干活口径（brief.md；语气与人格看 persona）${NL}${text}` : '';
}

function rememberSection() {
  return [
    '## 记忆草稿（remember）',
    '遇到值得跨会话留下的口径、踩坑与方案时，用内置 remember 记一句（一句话一义）；它只进入待确认的记忆箱，面板确认后才进核心记忆。',
    '不要记：一次性的中间产物、能现查的路径和读数、未验证的推测。',
  ].join(NL);
}

function memorySection({ mounted = [] }) {
  if (!mounted.includes('memory')) return '';
  return [
    '## 长期记忆（memory MCP）',
    'mcp__memory__ 是长期记忆库：每轮记忆背景会自动检索并注入；要查全文用 memory_get，要换关键词再 memory_search。',
    '只有确定以后还会用到的规则、踩坑、口径才写 memory_add（五件套：标题、正文、类型、来源、为什么记）；旧结论被实测推翻时先 memory_add 新条目，再 memory_supersede 旧的（归档，不物理删）。',
    '不写：读数、临时状态、一次性中间产物、未验证推测；不写凭据。',
  ].join(NL);
}

function preferencesSection({ root = '' }) {
  if (!root) return '';
  const text = readText(path.join(path.resolve(root), 'data', 'preferences.md'));
  return text ? `## 用户偏好（所有委员都要遵守）${NL}${text}` : '';
}

export function buildContextSections({
  member = {}, memberDir = '', root = '', workspace = '', workspaces = [],
  workshopServers = [], writeRoots = [], cwd = '', mounted = [], executionContext = null,
  resources = [], envKeys = [],
} = {}) {
  const targets = Array.isArray(workspaces) && workspaces.length > 0 ? workspaces : (workspace ? [workspace] : []);
  const sections = [];
  sections.push(envSection({ member, workspaces: targets, writeRoots, cwd, mounted, executionContext, resources, envKeys }));
  const engine = executionEngineSection({ member, workspaces: targets, workshopServers, mounted });
  if (engine) sections.push(engine);
  const brief = briefSection({ memberDir });
  if (brief) sections.push(brief);
  sections.push(rememberSection());
  const mem = memorySection({ mounted });
  if (mem) sections.push(mem);
  const pref = preferencesSection({ root });
  if (pref) sections.push(pref);
  return sections.filter(Boolean);
}
