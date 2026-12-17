// Host 内置工具集：文件工具、会话检索、remember、handoff、规划写入、Skill 加载。
// 这些工具由 my-agent 直接执行，不通过 MCP 子进程；写边界仍由文件工具的真实路径校验强制。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createFileTools } from './filesystem.mjs';
import { searchSessions as searchSessionLogs } from '../session.mjs';
import { createHandoffTools } from '../handoff-tools.mjs';
import { createPlanTool } from '../plan.mjs';
import { loadSkill, readSkillReference, resolveSkillsRoot } from '../prompt/skills.mjs';
import { legacyWorkspaceFields, redactExecutionContext } from '../execution-context.mjs';
import { createGoalTools } from '../goal-tools.mjs';
import { createProcessTools } from './process.mjs';
import { permissionPolicyOf } from '../permissions.mjs';

export function createHostTools({
  member = {},
  memberDir = '',
  root = '',
  skillsRoot = '',
  writeRoot = '',
  writeRoots = [],
  getSessionId = () => '',
  executionContext = null,
} = {}) {
  const tools = [];

  // 文件工具：所有委员全盘读（秘密目录在 filesystem 入口拒绝）；写边界由类型×权限档位决定。
  // 中央委员 / 受限特派委员只能写中央区域；user/admin 特派委员可写全盘（仍排除秘密目录）。
  const policy = permissionPolicyOf(member);
  const explicitRoots = (Array.isArray(writeRoots) ? writeRoots : []).filter(Boolean);
  if (explicitRoots.length === 0 && writeRoot) explicitRoots.push(writeRoot);
  const resolvedRoots = policy.allowAnyWrite ? [] : (explicitRoots.length > 0 ? explicitRoots : policy.writeRoots);
  const files = createFileTools({
    writeRoot: resolvedRoots[0] ?? '',
    writeRoots: resolvedRoots,
    memberDir,
    getSessionId,
    allowAnyWrite: policy.allowAnyWrite,
  });
  tools.push(...files);
  tools.push(...createProcessTools({ permissionPolicy: policy }));

  // 与 glob 同义的 find 别名：有些模型习惯叫 find，保留同一个实现，避免两套遍历逻辑漂移。
  const globTool = files.find((tool) => tool.name === 'glob');
  if (globTool) {
    tools.push({
      ...globTool,
      name: 'find',
      description: '按模式查找文件（find / glob 同义），返回绝对路径。支持 ** 递归、* 单段、? 单字符；默认跳过 node_modules、.git 等目录。',
    });
  }

  tools.push({
    name: 'search_sessions',
    description: '在当前委员的历史会话里按关键词搜消息（跨会话）。何时用：想找「以前哪次聊过这件事」、翻了半天面板会话列表时。失败时：没有命中会直说，不会编。',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '关键词，中文不用分词，按子串匹配' },
        limit: { type: 'number', description: '最多返回几条，默认 20，上限 50' },
      },
    },
    execute: async (args = {}) => {
      const query = String(args?.query ?? '').trim();
      if (query === '') throw new Error('SEARCH_SESSIONS_NO_QUERY');
      if (!memberDir) throw new Error('SEARCH_SESSIONS_NO_MEMBER_DIR');
      const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20));
      const hits = searchSessionLogs(memberDir, query, limit);
      if (hits.length === 0) return `没有命中（关键词：${query}）`;
      const lines = hits.map((hit) => `[${hit.sessionId}] ${hit.role === 'user' ? '你' : '我'}：${hit.snippet}`);
      return `命中 ${hits.length} 条${String.fromCharCode(10)}${lines.join(String.fromCharCode(10))}`;
    },
  });

  tools.push({
    name: 'remember',
    description: '把一句值得跨会话留下的话写进待确认的记忆箱。何时用：委员长明确的口径与禁令、踩过的坑、定下的方案。不要记读数和临时状态；面板确认后才会进核心记忆。',
    parameters: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string', description: '一句话一义，不超过 500 字' },
        type: { type: 'string', enum: ['事实', '偏好', '决策', '禁止'], description: '这条属于哪一类' },
      },
    },
    execute: async (args = {}, ctx = {}) => {
      const text = String(args?.text ?? '').trim();
      if (text === '') throw new Error('REMEMBER_EMPTY');
      if (text.length > 500) throw new Error(`REMEMBER_TOO_LONG:${text.length}`);
      if (!memberDir) throw new Error('REMEMBER_NO_MEMBER_DIR');

      const inbox = path.join(memberDir, 'memory', 'inbox.jsonl');
      await fsp.mkdir(path.dirname(inbox), { recursive: true });
      try {
        const existing = (await fsp.readFile(inbox, 'utf8'))
          .split(String.fromCharCode(10))
          .filter(Boolean)
          .map((line) => { try { return JSON.parse(line); } catch { return null; } })
          .filter(Boolean);
        if (existing.some((item) => item.text === text)) return '这句话已经在待确认的记忆箱里，没有重复记。';
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }

      const sessionId = typeof args?.session_id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(args.session_id)
        ? args.session_id
        : (typeof ctx?.sessionId === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(ctx.sessionId)
          ? ctx.sessionId
          : (typeof getSessionId === 'function' ? getSessionId() : ''));
      const entry = { at: new Date().toISOString(), type: String(args?.type ?? '事实'), text, ...(sessionId ? { sessionId } : {}) };
      await fsp.appendFile(inbox, `${JSON.stringify(entry)}${String.fromCharCode(10)}`, 'utf8');
      return '已记入待确认的记忆箱；在面板「记忆」里确认后才会进核心记忆。';
    },
  });

  tools.push(...createHandoffTools(memberDir));
  tools.push(createPlanTool(memberDir));
  tools.push(...createGoalTools({ memberDir, getSessionId }));

  tools.push({
    name: 'execution_context_read',
    description: '读取当前会话的任务执行上下文（任务目标、任务工作区、cwd、资源路径与环境变量名）。何时用：需要确认这次任务被映射到哪些工作区/资源时；它不改变权限，也不能写入新工作区（工作区由 Host 用户设置）。',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      const ctx = executionContext ?? member.executionContext ?? null;
      return JSON.stringify({
        executionContext: redactExecutionContext(ctx),
        legacyWorkspaceFields: legacyWorkspaceFields(member),
        authorityWorkspaces: Array.isArray(member.authority?.workspaces) ? member.authority.workspaces : [],
        permissionLevel: policy.permissionLevel,
        readableScope: policy.readScope,
        writableScope: policy.writeScope,
        writableRoots: resolvedRoots,
        writeUnrestricted: policy.allowAnyWrite,
        directExec: policy.directExec,
        toolkitRequiredForWorkspace: policy.toolkitRequiredForWorkspace,
        researchPlanning: policy.researchPlanning,
        note: member.kind === 'dispatched'
          ? (policy.permissionLevel === 'restricted'
            ? '受限档位：读取全盘（秘密目录除外），中央区域可直接写；工作区里的项目修改与命令执行必须通过 Toolkit 能力完成。'
            : `特派委员 ${policy.permissionLevel} 档位：以当前 Windows 身份长期运行；读取全盘（秘密目录除外），可写除秘密目录外的路径，可直接使用 process_run 或选择 Toolkit。`)
          : '中央委员：读取全盘（秘密目录除外），写入限于中央区域；不是总调度器，不拥有研究规划模式。',
      }, null, 2);
    },
  });

  const resolvedSkillsRoot = skillsRoot || resolveSkillsRoot({ root });
  tools.push({
    name: 'skill_load',
    description: '按名称加载一个已发现技能（Skill）的完整 SKILL.md 正文。何时用：任务命中技能索引里的名称与用途时，先加载全文再按步骤执行；不要凭名字猜内容。',
    parameters: {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string', description: '技能 name（见系统提示词的技能索引）' } },
    },
    execute: async (args = {}) => {
      const skill = loadSkill({ name: args?.name, root, skillsRoot: resolvedSkillsRoot });
      return `# 技能：${skill.name}${String.fromCharCode(10, 10)}${skill.body}`;
    },
  });
  tools.push({
    name: 'skill_read_reference',
    description: '按需读取某个技能 references/ 目录下的补充资料。何时用：SKILL.md 明确指引读取某个 references 文件时；只能读该技能目录内 references/ 下的普通文件。',
    parameters: {
      type: 'object',
      required: ['name', 'path'],
      properties: {
        name: { type: 'string', description: '技能 name' },
        path: { type: 'string', description: '相对于技能目录的 references 路径，例如 references/operations.md' },
      },
    },
    execute: async (args = {}) => {
      return readSkillReference({ name: args?.name, path: args?.path, root, skillsRoot: resolvedSkillsRoot });
    },
  });

  return tools;
}
