// Prompt Composer 的上下文模块：运行环境 + 任务执行上下文（唯一一份角色/权限/工作区描述）
// + 执行引擎（受限制档说明不放行；可执行/用户/管理员档在确需执行引擎时给完整指导）+ brief / remember / memory 使用口径 / 用户偏好。
// 规则：同一事实只在一个 section 里讲；不再像旧版那样在 envSection 与 workshopSection 各讲一遍角色和权限。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { permissionPolicyOf, PERMISSION_LEVEL_LABELS } from '../permissions.mjs';

const NL = String.fromCharCode(10);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function permissionLabel(policy) {
  const label = PERMISSION_LEVEL_LABELS[policy.permissionLevel] ?? '受限制';
  return `中央委员（${label}档）`;
}

function roleSectionText(policy) {
  const mode = policy.researchPlanning
    ? '研究规划模式可用（会话模式，所有中央委员都能开启；研究阶段只调查，规划阶段出 Plan，不执行修改）'
    : '研究规划模式不可用';
  const level = policy.permissionLevel;
  if (level === 'restricted') {
    return `角色与权限：${permissionLabel(policy)}。读取全盘（秘密目录除外，受 Windows ACL 限制）；可以使用读类 MCP 工具。除此之外的写文件、执行命令、agent-toolkit 等工具均不可用。${mode}。`;
  }
  if (level === 'executable') {
    return `角色与权限：${permissionLabel(policy)}。读取全盘（秘密目录除外，受 Windows ACL 限制）与读类 MCP 工具同受限制档；若已连接 agent-toolkit 且注册了工作区，可在注册工作区使用 agent-toolkit 全部工具。其余写文件与命令执行工具仍不可用。${mode}。`;
  }
  if (level === 'admin') {
    return `角色与权限：${permissionLabel(policy)}。以管理员权限的提升进程长期运行（由用户确认并经 UAC 开启）；可使用内置写、process_run 与全部已接 MCP（秘密目录除外，仍受 Windows ACL 限制）。${mode}。`;
  }
  return `角色与权限：${permissionLabel(policy)}。以当前 Windows 用户身份长期运行，是用户的化身；在用户授权下可执行所能做到的一切：内置写文件、process_run 与全部已接 MCP（秘密目录除外，仍受 Windows ACL 限制）。${mode}。`;
}

function envSection({
  member = {}, workspaces = [], writeRoots = [], cwd = '', mounted = [],
  executionContext = null, resources = [], envKeys = [],
}) {
  const policy = permissionPolicyOf(member);
  const now = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' }).format(new Date());
  const targets = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const lines = [
    '## 运行环境（每轮现场生成，变了以这里为准）',
    `- 现在：${now}（北京时间）；系统：${os.type()} ${os.release()}（${process.platform}、${os.arch()}）`,
    `- 进程目录（Host 进程 cwd）：${cwd || '（未配置）'}`,
    `- ${roleSectionText(policy)}`,
  ];
  if (policy.allowAnyWrite) {
    lines.push('- 可写范围：除秘密目录外的路径（秘密目录在文件/搜索入口拒绝）；写边界以代码为准。');
  } else if (policy.permissionLevel === 'executable') {
    lines.push('- 可写范围：无。内置 write/edit 与 process_run 不可用；注册工作区内的写入与执行只能通过 agent-toolkit（可执行档）。');
  } else {
    lines.push('- 可写范围：无。受限制档只能读（全盘，秘密目录除外）与使用读类 MCP 工具；写文件、执行命令、agent-toolkit 都不可用，需要时由用户改权限档位。');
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
    '- 共享 Chrome 受控例外：任务确实需要时允许 browser.launch 启动规定的共享 Chrome（同一 Profile/CDP 9235）；其他 browser 页面执行/抓取/写操作仍按档位与本地严格白名单限制，不能换浏览器或清登录态。',
    '- 机器事实（路径、端口、版本、进程）按任务需要查 machine 服务，不要猜；没查到时说不确定，不要把整份机器事实库塞进上下文。',
  );
  return lines.join(NL);
}

/**
 * 执行引擎说明（按四档权限）：
 *   - 受限制：agent-toolkit 不放行（挂载了也只说明不放行，不给调度指导）。
 *   - 可执行：只在确实挂了 agent-toolkit/工作区执行引擎进程时给完整调度指导；没挂就说明未挂载，不编造工具。
 *   - 用户/管理员：同可执行，且 Toolkit 是可选项。
 * 工作区 → 工具前缀映射只在有执行引擎时列一次。
 */
function executionEngineSection({ member = {}, workspaces = [], workshopServers = [], mounted = [] }) {
  const policy = permissionPolicyOf(member);
  const targets = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  const toolkitServers = (Array.isArray(workshopServers) ? workshopServers : [])
    .filter((item) => item && item.serverName && item.workspace && targets.includes(item.workspace));
  const hasToolkit = toolkitServers.length > 0 || mounted.includes('agent-toolkit') || mounted.includes('my-workshop');

  if (policy.permissionLevel === 'restricted') {
    if (!hasToolkit) return '';
    return [
      '## 执行引擎（已挂 agent-toolkit；受限制档不放行）',
      '- 当前为受限制档：agent-toolkit 工具不可用。需要执行时由用户把该委员改到可执行档（并注册工作区）或用户档。',
    ].join(NL);
  }

  const lines = [];
  if (!hasToolkit) {
    lines.push('## 执行引擎（未挂载 agent-toolkit）', '- 当前没有挂载 agent-toolkit / 工作区执行引擎；需要执行引擎时先按本机配置挂载，不要自己重写一套 Workflow Runtime。');
    if (targets.length) lines.push(`- 当前会话任务工作区（尚未绑定执行引擎进程）：${targets.join('、')}`);
    return lines.join(NL);
  }

  lines.push('## 执行引擎（agent-toolkit）');
  if (targets.length) {
    lines.push('工作区 → 执行引擎工具前缀：');
    for (const dir of targets) {
      const found = toolkitServers.find((item) => item.workspace === dir);
      lines.push(found ? `- ${dir} → mcp__${found.serverName}__` : `- ${dir}：未挂对应执行引擎进程（未绑定时不能用它执行工作区操作）`);
    }
    const prefixes = [...new Set(toolkitServers.map((item) => item.serverName))];
    if (targets.length > 1 && prefixes.length === 1) {
      // 多工作区收敛：工具名共用一套，工作区通过 workspace 参数路由（不传用当前任务主工作区）。
      const defaultTarget = toolkitServers.find((item) => item.workspaceDefault)?.workspace
        ?? targets.find((dir) => toolkitServers.some((item) => item.workspace === dir)) ?? targets[0];
      lines.push(`- 多个工作区共用同一套 mcp__${prefixes[0]}__ 工具：调用任一工具时带 workspace 参数选择工作区（不传用当前任务主工作区 ${defaultTarget}）；不要把工作区 A 的工序跑到 B；runId 只在所属工作区数据根下有意义，汇报要带工作区归属。`);
    } else if (targets.length > 1) {
      lines.push('- 工作区不止一个时用对应前缀调用，不要把工作区 A 的工序跑到 B；runId 只在所属工作区数据根下有意义，汇报要带工作区归属。');
    }
  } else {
    lines.push('- 当前任务未指定工作区；需要执行引擎时由任务执行上下文指定工作区。');
  }
  lines.push(policy.permissionLevel === 'executable'
    ? '执行入口：可执行档下 agent-toolkit 是注册工作区操作的主要入口（写入与执行都走它）；需要确定性多步处理、模型生成/语义判定、结构化校验、并行或可恢复执行时交给工作流引擎，不要自己重写 Workflow Runtime。'
    : '执行分工：简单直接的任务直接用 Host 文件工具或 process_run；复杂、长时间、需暂停恢复/验证/交付的任务交给 agent-toolkit（可选，不为用而用，也不放弃它的恢复与验证能力）。');

  const primary = toolkitServers[0]?.serverName ?? (mounted.includes('agent-toolkit') ? 'agent-toolkit' : 'my-workshop');
  lines.push(...toolkitWorkflowGuidance(primary));
  return lines.join(NL);
}

// 只有已挂执行引擎且档位放行（可执行/用户/管理员）的委员才收到这段操作指导（可注入 primary 服务名做测试）。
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
    'mcp__memory__ 是长期记忆库：与任务相关的记忆背景会按需检索并注入；要查全文用 memory_get，要换关键词再 memory_search。',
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
