// MCP Manager + Runtime：Host 内置工具与外部 MCP 工具的统一注册、连接元数据与生命周期管理。
// 内置工具（文件/会话/记忆草稿/交接/规划/Skill）不依赖 MCP；MCP 服务自述与工具由本地策略管理。
import path from 'node:path';
import { connect, toolResultOf } from './client.mjs';
import { createToolRegistry } from './registry.mjs';
import { RETIRED_MCP_NAMES } from './policy.mjs';
import { createHostTools } from '../tools/index.mjs';
import { resolveSkillsRoot } from '../prompt/skills.mjs';
import { sessionExecutionContext } from '../execution-context.mjs';
import { workspaceKey, findWorkspace } from '../workshops.mjs';
import { resultDigest } from '../tool-journal.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');

function wireToolName(server, tool) {
  return `mcp__${server}__${tool}`;
}

/** 稳定的工具 Schema 签名：多工作区共用定义前比较 inputSchema/outputSchema（键排序）。 */
export function toolSchemaSignature(tool) {
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = stable(value[key]);
      return out;
    }
    return value;
  };
  return JSON.stringify({ inputSchema: stable(tool?.inputSchema ?? {}), outputSchema: stable(tool?.outputSchema ?? null) });
}

/** 给多工作区收敛后的工具参数加上可选的 workspace 路由参数（不改远程 schema 的必填项与其他字段）。 */
function withWorkspaceParameter(schema) {
  const base = schema && typeof schema === 'object' && !Array.isArray(schema) ? schema : { type: 'object' };
  const props = base.properties && typeof base.properties === 'object' && !Array.isArray(base.properties) ? base.properties : {};
  if (Object.prototype.hasOwnProperty.call(props, 'workspace')) return base;
  return {
    ...base,
    type: base.type ?? 'object',
    properties: {
      ...props,
      workspace: {
        type: 'string',
        description: '可选：工作区目录（本会话已配置的工作区；不传用当前任务主工作区，可用列表见系统提示执行引擎段）',
      },
    },
  };
}

/**
 * 为一个委员创建一轮运行环境：
 *   · 内置工具始终可用（文件、会话、remember、handoff、write_plan、skill_*）；
 *   · 外部 MCP 按 member.mcpServers 并行连接；旧 persona / agent-base / my-agent-base 被忽略（不再依赖）；
 *   · 记录每个 MCP 的服务身份、版本、instructions、capabilities、工具摘要与连接状态；
 *   · 本地工具注册表检测重名，后连上的同名工具不覆盖先连上的。
 */
export async function createRuntime({ member = {}, memberDir = '', emit, getSessionId, root = '' } = {}) {
  const agentRoot = root || (process.env.MY_AGENT_HOME ? path.resolve(process.env.MY_AGENT_HOME) : DEFAULT_ROOT);
  const skillsRoot = resolveSkillsRoot({ root: agentRoot });
  const writeRoots = (Array.isArray(member.writeRoots) ? member.writeRoots : []).filter(Boolean);
  if (writeRoots.length === 0 && member.writeRoot) writeRoots.push(member.writeRoot);

  const runtimeSessionId = typeof getSessionId === 'function' ? getSessionId() : '';
  const executionContext = member.executionContext ?? sessionExecutionContext(member, runtimeSessionId);
  const hostTools = createHostTools({
    member,
    memberDir,
    root: agentRoot,
    skillsRoot,
    writeRoot: member.writeRoot,
    writeRoots,
    getSessionId,
    executionContext,
  });

  const registry = createToolRegistry();
  for (const tool of hostTools) registry.register(tool);

  const rawSpecs = Array.isArray(member.mcpServers) ? member.mcpServers : [];
  const specs = rawSpecs.filter((spec) => {
    if (!spec || typeof spec.serverName !== 'string' || spec.serverName === '') return false;
    if (RETIRED_MCP_NAMES.has(spec.serverName)) {
      emit?.({ type: 'status', phase: 'mcp_retired_ignored', server: spec.serverName });
      return false;
    }
    return true;
  });

  const sessions = [];
  const mcpServers = [];
  const servers = [];
  const startedAt = Date.now();
  // 多工作区执行引擎（spec.workspaceEntry）：多个后端进程共享同一套对外工具名，
  // 只在 Host 注册一次，调用时按 workspace 参数路由到对应工作区的进程。
  const workspaceGroups = new Map();
  const plainSessions = [];
  const groupOfSpec = (spec) => (typeof spec.workspaceEntry === 'string' ? spec.workspaceEntry.trim() : '');
  const ensureGroup = (entry) => {
    if (!workspaceGroups.has(entry)) workspaceGroups.set(entry, { entry, entries: [] });
    return workspaceGroups.get(entry);
  };

  // 并行连接：一个服务器挂了只影响它自己，内置工具与其它 MCP 照常可用。
  const results = await Promise.allSettled(specs.map(async (spec) => {
    const at = Date.now();
    const session = connect(spec);
    try {
      const list = await session.start();
      return { session, list, ms: Date.now() - at };
    } catch (error) {
      session.close();
      throw error;
    }
  }));

  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index];
    const settled = results[index];
    const entryName = groupOfSpec(spec);
    // 分组的后端进程只用分组入口名对外；没分组的服务保持原名。
    const displayName = entryName || spec.serverName;
    if (settled.status === 'rejected') {
      const error = settled.reason;
      const message = String(error?.message ?? error).slice(0, 200);
      servers.push({ server: displayName, ok: false, error: message, ...(spec.workspace ? { workspace: spec.workspace } : {}) });
      mcpServers.push({ serverName: displayName, ok: false, connected: false, error: message, workspace: spec.workspace ?? null });
      emit?.({ type: 'status', phase: 'mcp_failed', server: displayName, error: message });
      if (entryName) ensureGroup(entryName).entries.push({ spec, ok: false, error: message });
      continue;
    }
    const { session, list, ms } = settled.value;
    sessions.push(session);
    const meta = typeof session.metadata === 'function' ? session.metadata() : { serverName: spec.serverName, instructions: session.instructions?.() ?? '' };
    const instructions = typeof session.instructions === 'function' ? String(session.instructions() ?? '').trim() : '';
    const record = {
      ...meta,
      serverName: displayName,
      ...(entryName && spec.serverName !== displayName ? { backendServerName: spec.serverName } : {}),
      ok: true,
      connected: true,
      instructions,
      workspace: spec.workspace ?? null,
      ...(spec.workspaceDefault ? { workspaceDefault: true } : {}),
      tools: (Array.isArray(list) ? list : []).map((tool) => ({
        name: String(tool?.name ?? ''),
        description: String(tool?.description ?? ''),
        schemaHash: resultDigest(toolSchemaSignature(tool)),
      })),
    };
    mcpServers.push(record);
    servers.push({ server: displayName, ok: true, ms, tools: Array.isArray(list) ? list.length : 0, ...(spec.workspace ? { workspace: spec.workspace } : {}) });

    if (entryName) {
      ensureGroup(entryName).entries.push({ spec, ok: true, session, tools: Array.isArray(list) ? list : [] });
      continue;
    }
    const registeredNames = new Set();
    for (const tool of Array.isArray(list) ? list : []) {
      const wireName = wireToolName(spec.serverName, tool.name);
      const registered = registry.register({
        name: wireName,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        outputSchema: tool.outputSchema ?? null,
        execute: async (args, ctx = {}) => toolResultOf(await session.call(tool.name, args, ctx.signal), {
          serverName: spec.serverName,
          toolName: tool.name,
          outputSchema: tool.outputSchema,
        }),
      });
      if (!registered) {
        emit?.({ type: 'status', phase: 'mcp_tool_conflict', server: spec.serverName, tool: wireName });
      } else registeredNames.add(wireName);
    }
    plainSessions.push({ session, spec, registeredNames });
  }

  // 多工作区分组：只注册一套工具（入口名），每次调用按 workspace 参数路由到对应工作区进程。
  // 不信任远程 annotations；workspace 只接受本组成员工作区，传其他目录直接拒绝（不放宽任何路径权限）。
  for (const group of workspaceGroups.values()) {
    const entries = group.entries;
    const okEntries = entries.filter((item) => item.ok);
    if (okEntries.length === 0) continue;
    const primary = okEntries.find((item) => item.spec.workspaceDefault) ?? okEntries[0];
    const workspaces = entries.map((item) => item.spec.workspace).filter((item) => typeof item === 'string' && item !== '');
    const defaultWorkspace = primary.spec.workspace ?? '';
    const route = new Map();
    for (const item of okEntries) {
      if (typeof item.spec.workspace === 'string' && item.spec.workspace !== '') route.set(workspaceKey(item.spec.workspace), item);
    }
    const failed = new Map();
    for (const item of entries) {
      if (item.ok) continue;
      if (typeof item.spec.workspace === 'string' && item.spec.workspace !== '') failed.set(workspaceKey(item.spec.workspace), item.error ?? '');
    }
    for (const tool of primary.tools) {
      const toolName = String(tool?.name ?? '');
      if (toolName === '') continue;
      const wireName = wireToolName(group.entry, toolName);
      const registered = registry.register({
        name: wireName,
        description: tool.description ?? '',
        parameters: withWorkspaceParameter(tool.inputSchema),
        execute: async (args, ctx = {}) => {
          const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
          const hasWorkspace = Object.prototype.hasOwnProperty.call(input, 'workspace');
          const requested = hasWorkspace ? input.workspace : undefined;
          delete input.workspace;
          let targetWorkspace = defaultWorkspace;
          if (requested !== undefined && requested !== null && !(typeof requested === 'string' && requested.trim() === '')) {
            if (typeof requested !== 'string') throw new Error('WORKSPACE_INVALID: workspace 参数必须是工作区目录字符串');
            targetWorkspace = findWorkspace(workspaces, requested);
            if (!targetWorkspace) throw new Error(`WORKSPACE_UNKNOWN:${String(requested).slice(0, 120)} 不在本会话工作区里；可用：${workspaces.join('、')}（参数只能选已配置工作区，不能借此访问其他目录）`);
          }
          const chosen = route.get(workspaceKey(targetWorkspace));
          if (!chosen) {
            const reason = failed.get(workspaceKey(targetWorkspace));
            throw new Error(`WORKSPACE_UNAVAILABLE:${targetWorkspace}${reason ? `（${reason}）` : ''}`);
          }
          const targetTool = (Array.isArray(chosen.tools) ? chosen.tools : []).find((item) => String(item?.name ?? '') === toolName);
          if (!targetTool) {
            throw new Error(`WORKSPACE_TOOL_SCHEMA_MISMATCH:${targetWorkspace}:${toolName}（目标工作区没有这个工具，拒绝用其他工作区的 Schema 调用）`);
          }
          if (toolSchemaSignature(targetTool) !== toolSchemaSignature(tool)) {
            throw new Error(`WORKSPACE_TOOL_SCHEMA_MISMATCH:${targetWorkspace}:${toolName}（输入/输出 Schema 与主工作区不一致，拒绝调用）`);
          }
          const result = await chosen.session.call(toolName, input, ctx.signal);
          return toolResultOf(result, { serverName: chosen.spec.serverName, toolName, outputSchema: targetTool.outputSchema });
        },
      });
      if (!registered) {
        emit?.({ type: 'status', phase: 'mcp_tool_conflict', server: group.entry, tool: wireName });
      }
    }
  }

  const mcpMs = Date.now() - startedAt;
  if (specs.length > 0) emit?.({ type: 'status', phase: 'mcp_ready', ms: mcpMs, servers });
  // 同一组分工作区的后端进程提供同一份 instructions：按 (入口名, 文本) 去重，避免注入十几份重复自述。
  const mcpInstructions = [];
  const seenInstructions = new Set();
  for (const item of mcpServers) {
    if (!item.ok || !item.instructions) continue;
    const key = `${item.serverName}\u0000${item.instructions}`;
    if (seenInstructions.has(key)) continue;
    seenInstructions.add(key);
    mcpInstructions.push({ server: item.serverName, text: item.instructions });
  }
  return {
    tools: registry.list(),
    registry,
    mcpServers,
    mcpInstructions,
    stats: { mcpMs, servers, conflicts: registry.conflicts() },
    /** 回合边界刷新工具列表（通知只标脏，不直接改权限）；返回新增/变更/移除的工具名。 */
    async refreshTools() {
      const changes = { added: [], updated: [], removed: [], errors: [] };
      for (const entry of plainSessions) {
        if (!entry.session.toolsChanged?.()) continue;
        try {
          const tools = await entry.session.refreshTools();
          const nextNames = new Set();
          for (const tool of Array.isArray(tools) ? tools : []) {
            const name = String(tool?.name ?? '');
            if (!name) continue;
            const wireName = wireToolName(entry.spec.serverName, name);
            nextNames.add(wireName);
            const toolDef = {
              name: wireName,
              description: tool.description ?? '',
              parameters: tool.inputSchema ?? { type: 'object', properties: {} },
              outputSchema: tool.outputSchema ?? null,
              execute: async (args, ctx = {}) => toolResultOf(await entry.session.call(name, args, ctx.signal), {
                serverName: entry.spec.serverName, toolName: name, outputSchema: tool.outputSchema,
              }),
            };
            if (registry.has(wireName)) {
              const prev = registry.get(wireName);
              const changed = prev.description !== toolDef.description
                || JSON.stringify(prev.parameters) !== JSON.stringify(toolDef.parameters);
              registry.replace(wireName, { ...prev, ...toolDef });
              if (changed) changes.updated.push(wireName);
            } else {
              registry.register(toolDef);
              changes.added.push(wireName);
            }
          }
          for (const prevName of [...entry.registeredNames]) {
            if (!nextNames.has(prevName)) {
              registry.remove(prevName);
              entry.registeredNames.delete(prevName);
              changes.removed.push(prevName);
            }
          }
          for (const name of nextNames) entry.registeredNames.add(name);
        } catch (error) {
          changes.errors.push({ server: entry.spec.serverName, error: String(error?.message ?? error) });
          emit?.({ type: 'status', phase: 'mcp_refresh_failed', server: entry.spec.serverName, error: String(error?.message ?? error).slice(0, 200) });
        }
      }
      return changes;
    },
    close() {
      for (const session of sessions) session.close();
    },
  };
}
