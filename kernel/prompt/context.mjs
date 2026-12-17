// Prompt Composer 的上下文模块：运行环境、工作区/执行引擎说明、brief、偏好、remember 与 memory 使用口径。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { permissionPolicyOf } from '../permissions.mjs';

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function envSection({ member = {}, workspaces = [], workspace = '', writeRoots = [], cwd = '', mounted = [], executionContext = null, resources = [], envKeys = [] }) {
  const policy = permissionPolicyOf(member);
  const roleLabel = policy.kind === 'central' ? '中央委员' : `特派委员（${policy.permissionLevel === 'restricted' ? '受限' : policy.permissionLevel === 'user' ? '用户权限' : '管理员权限'}档位）`;
  const writeLine = policy.kind === 'central'
    ? `- 可写目录（中央写入权；内置 write/edit 强制边界）：${(writeRoots.length ? writeRoots : policy.writeRoots).join('、')}。中央资料/笔记/分析报告/决策草稿可直接写，不强制走 staging。`
    : policy.permissionLevel === 'restricted'
      ? '- 权限：全盘读取（秘密目录除外，仍受 Windows ACL 限制）；中央区域（C:/central）可直接写；受限档位下工作区里的项目修改和命令执行必须通过 agent-toolkit Toolkit 能力完成，普通写入/执行工具不能绕过 Toolkit。'
      : `- 权限：全盘读取与写入（秘密目录除外，仍受 Windows ACL 限制）；以当前 Windows 身份长期运行；可直接使用 process_run，Toolkit 可选（简单任务直接做，复杂/需恢复/需验证的任务用 Toolkit）。`;
  const now = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date());
  const targets = workspaces.length ? workspaces : (workspace ? [workspace] : []);
  const lines = [
    '## 运行环境（每轮现场生成，变了以这里为准）',
    `- 现在：${now}（北京时间）`,
    `- 系统：${os.type()} ${os.release()}（${process.platform}、${os.arch()}）`,
    `- 进程目录（Host 进程 cwd）：${cwd || '（未配置）'}`,
  ];
  if (executionContext) {
    lines.push(
      '- 任务执行上下文（临时，仅本次会话；不是 Agent 身份）：',
      `  - 任务目标：${executionContext.task || '（未写，以本轮用户消息为准）'}`,
      `  - 任务工作区（执行资源）：${targets.join('、') || '（未绑定；需要工具时由任务指定）'}`,
      `  - 任务 cwd：${executionContext.cwd || '（未单独指定）'}`,
      `  - 资源路径（只作为上下文引用，不自动授予权限）：${resources.length ? resources.join('、') : '（无）'}`,
      `  - 任务环境变量名（不显示值）：${envKeys.length ? envKeys.join('、') : '（无）'}`,
      '  - Workspace 由当前任务的执行上下文决定，不是 Agent 身份属性；写权限边界仍按下方可写目录规则执行。',
    );
  } else {
    lines.push(
      `- 工作区：${targets.join('、') || '（未绑定固定工作区；需要执行引擎时由任务上下文指定）'}`,
      '- 旧版委员配置中的 workspace/workshop/workspaces 仅兼容读取；Agent 身份不依赖固定 Workspace。',
    );
  }
  lines.push(
    `- 角色与权限：${roleLabel}；读取范围：全盘（秘密目录除外，受 Windows ACL 限制）。`,
    writeLine,
    `- 研究规划模式：${policy.researchPlanning ? '可用（特派委员专属；研究阶段只调查，规划阶段才出 Plan，不执行修改）' : '不可用（中央委员没有研究规划模式）'}`,
    `- 已接的 MCP：${mounted.length ? mounted.join('、') : '（无）'}`,
    '- 基础文件工具 read/write/edit/ls/grep/glob/find 与会话、记忆草稿、交接、规划、Skill 工具由 Host 直接提供，不依赖 MCP。',
    '- 机器事实（路径、端口、版本、进程）按任务需要查 machine 服务，不要猜；未查到时说不确定，不要把整份机器事实库塞进上下文。',
  );
  return lines.join(String.fromCharCode(10));
}

function workshopSection({ member = {}, workspace = '', workspaces = [], workshopServers = [], writeRoots = [], mounted = [], hasExecutionContext = false }) {
  const policy = permissionPolicyOf(member);
  const kind = policy.kind === 'dispatched' ? `特派委员（${policy.permissionLevel === 'restricted' ? '受限' : policy.permissionLevel === 'user' ? '用户权限' : '管理员权限'}档位）` : '中央委员';
  const targets = hasExecutionContext
    ? (Array.isArray(workspaces) ? workspaces : [])
    : ((Array.isArray(workspaces) && workspaces.length > 0)
      ? workspaces
      : [workspace || member.workshop || member.workspace].filter(Boolean));
  const roots = (Array.isArray(writeRoots) && writeRoots.length > 0)
    ? writeRoots
    : (Array.isArray(member.writeRoots) && member.writeRoots.length > 0 ? member.writeRoots : policy.writeRoots);
  const writable = roots.length ? roots.join('、') : '（未配置，写操作会被拒）';
  const writeRule = policy.kind === 'central'
    ? `你是中央委员（智囊团/参谋），不是项目经理或总调度器；没有研究规划模式。你可以与委员长讨论、分析、评审方案，也可以读取本机资料并写入中央区域 ${writable}（直接写即可，不强制走 Toolkit staging）；工作区里的成品交给工作流引擎的交付能力交付。`
    : policy.permissionLevel === 'restricted'
      ? '受限档位：读取全盘（秘密目录除外）和直接写中央区域 C:/central 是共同权限；工作区里的项目修改、命令执行必须通过 agent-toolkit Toolkit 能力完成（包括用 Toolkit 的 process.run 在工作区内执行命令），不能用内置 write/edit 绕过 Toolkit 直接写工作区，也没有直接命令执行工具。Workspace 只是本次任务执行资源，不代表委员身份或 Windows 用户。'
      : `特派委员 ${policy.permissionLevel === 'user' ? '用户权限' : '管理员权限'}档位：以当前 Windows 身份长期运行，读取/写入除秘密目录外的路径，可直接使用 process_run 或文件工具；Toolkit 是可选的，用于多步骤、恢复、验证与交付。Workspace 只是 Toolkit 任务执行资源，不是 Windows 用户身份。`;
  if (targets.length === 0) return `## 角色与工作区\n${kind}。Agent 身份不绑定固定工作区；当前任务未指定执行工作区（任务级 Workspace 由宿主在会话执行上下文中配置）。${writeRule}`;

  const toolkitServers = (Array.isArray(workshopServers) ? workshopServers : [])
    .filter((item) => item && item.serverName && item.workspace);
  if (!toolkitServers.length && !mounted.includes('agent-toolkit') && !mounted.includes('my-workshop')) {
    return `## 角色与工作区\n${kind}。你负责的工作区：${targets.join('、')}；${writeRule}`;
  }

  const primary = toolkitServers[0]?.serverName ?? (mounted.includes('agent-toolkit') ? 'agent-toolkit' : 'my-workshop');
  const lines = [
    `## 角色与工作区（${kind} / 工作流负责人）`,
    `你负责 ${targets.length} 个工作区，每个工作区一套执行引擎工具：`,
    ...targets.map((dir) => {
      const found = toolkitServers.find((item) => item.workspace === dir);
      return found ? `- ${dir}（工具前缀 mcp__${found.serverName}__）` : `- ${dir}（未挂对应执行引擎工具，只能读）`;
    }),
    writeRule,
    '',
    policy.permissionLevel === 'restricted'
      ? '执行入口：受限档位下 Toolkit 是你执行工作区操作的唯一主要入口；需要确定性的多步处理、模型生成/语义判定、结构化校验、并行或可恢复执行时交给工作流引擎（agent-toolkit）。不要自己重写一套 Workflow Runtime。'
      : '执行分工：简单直接的任务可直接用 Host 工具/process_run 完成；复杂、长时间、需暂停恢复/验证/交付的任务交给 agent-toolkit。Toolkit 是可选工具，不要为了用而用，也不要放弃它提供的恢复和验证能力。',
    '调度顺序：',
    `1. 先看能力：用 mcp__${primary}__list（或 capability_list）看摘要；需要完整合同再 capability_get / list {id}，以服务当前注册的规范 ID 为准，不猜旧名。`,
    '2. 拆中间物：从材料到产物需要哪些中间数据；确定每步输入输出，引用写 $input.x 或 $steps.<id>.output.x。',
    '3. 写可判输入：参数写成能判对错的句子；需要结构化数据时给 schema，不写空泛质量词。',
    `4. 预检：组好工序先 mcp__${primary}__validate_program（格式、能力、引用、类型、map、commit 都查；不执行、不花钱）；预检不过先改工序。`,
    `5. 运行与等待：短工序直接 run_inline / run_program 带 waitMs 拿回执；多条独立工序先启动（waitMs=0）再分别 wait，有依赖的等前一条产物；不要反复 inspect 轮询。`,
    '6. 真值与验收：inspect/wait 的 steps[].output 是摘要，需要完整字段用 result 按步取；机械条件用校验能力，语义判断用 judge 并传原文参照；验收未过不交付。',
    '7. 取消与不确定：wait 超时只表示没等完；cancel 回执 cancelling 不等于 cancelled，需要 inspect 看到 cancelled。非幂等步骤超时/断连可能是 OUTCOME_UNKNOWN，先用查询核实，不自动重发。',
    '8. 汇报：每步状态、产物位置/大小/哈希、验收结论；失败说明哪一步与影响，不绕过验收直接交付。',
    '',
    '工作区不止一个时，用该工作区对应前缀调用；不要把工作区 A 的工序跑到 B 里。runId 只在所属工作区数据根下有意义，汇报与任务卡要带工作区归属。',
  ];
  return lines.join(String.fromCharCode(10));
}

function briefSection({ memberDir = '' }) {
  const text = memberDir ? readText(path.join(memberDir, 'brief.md')) : '';
  return text ? `## 这位委员的干活口径（brief.md；语气与人格看 persona）${String.fromCharCode(10)}${text}` : '';
}

function rememberSection() {
  return [
    '## 记忆草稿（remember）',
    '遇到值得跨会话留下的口径、踩坑与方案时，用内置 remember 记一句（一句话一义）；它只进入待确认的记忆箱，面板确认后才进核心记忆。',
    '不要记：一次性的中间产物、能现查的路径和读数、未验证的推测。',
  ].join(String.fromCharCode(10));
}

function memorySection({ mounted = [] }) {
  if (!mounted.includes('memory')) return '';
  return [
    '## 长期记忆（memory MCP）',
    'mcp__memory__ 是长期记忆库：每轮记忆背景会自动检索并注入；要查全文用 memory_get，要换关键词再 memory_search。',
    '只有确定以后还会用到的规则、踩坑、口径才写 memory_add（五件套：标题、正文、类型、来源、为什么记）；旧结论被实测推翻时先 memory_add 新条目，再 memory_supersede 旧的（归档，不物理删）。',
    '不写：读数、临时状态、一次性中间产物、未验证推测；不写凭据。',
  ].join(String.fromCharCode(10));
}

function preferencesSection({ root = '' }) {
  if (!root) return '';
  const text = readText(path.join(path.resolve(root), 'data', 'preferences.md'));
  return text ? `## 用户偏好（所有委员都要遵守）${String.fromCharCode(10)}${text}` : '';
}

export function buildContextSections({ member = {}, memberDir = '', root = '', runtime = {}, workspace = '', workspaces = [], workshopServers = [], writeRoots = [], cwd = '', mounted = [], executionContext = null, resources = [], envKeys = [] } = {}) {
  const sections = [];
  sections.push(envSection({ member, workspaces, workspace, writeRoots, cwd, mounted, executionContext, resources, envKeys }));
  const shop = workshopSection({ member, workspace, workspaces, workshopServers, writeRoots, mounted, hasExecutionContext: Boolean(executionContext) });
  if (shop) sections.push(shop);
  const brief = briefSection({ memberDir });
  if (brief) sections.push(brief);
  sections.push(rememberSection());
  const mem = memorySection({ mounted });
  if (mem) sections.push(mem);
  const pref = preferencesSection({ root });
  if (pref) sections.push(pref);
  return sections.filter(Boolean);
}
