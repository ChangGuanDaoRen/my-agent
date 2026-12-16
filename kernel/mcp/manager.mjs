// MCP Manager + Runtime：Host 内置工具与外部 MCP 工具的统一注册、连接元数据与生命周期管理。
// 内置工具（文件/会话/记忆草稿/交接/规划/Skill）不依赖 MCP；MCP 服务自述与工具由本地策略管理。
import path from 'node:path';
import { connect, textOf } from './client.mjs';
import { createToolRegistry } from './registry.mjs';
import { RETIRED_MCP_NAMES } from './policy.mjs';
import { createHostTools } from '../tools/index.mjs';
import { resolveSkillsRoot } from '../prompt/skills.mjs';
import { sessionExecutionContext } from '../execution-context.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');

function wireToolName(server, tool) {
  return `mcp__${server}__${tool}`;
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
    if (settled.status === 'rejected') {
      const error = settled.reason;
      const message = String(error?.message ?? error).slice(0, 200);
      servers.push({ server: spec.serverName, ok: false, error: message });
      mcpServers.push({ serverName: spec.serverName, ok: false, connected: false, error: message, workspace: spec.workspace ?? null });
      emit?.({ type: 'status', phase: 'mcp_failed', server: spec.serverName, error: message });
      continue;
    }
    const { session, list, ms } = settled.value;
    sessions.push(session);
    const meta = typeof session.metadata === 'function' ? session.metadata() : { serverName: spec.serverName, instructions: session.instructions?.() ?? '' };
    const instructions = typeof session.instructions === 'function' ? String(session.instructions() ?? '').trim() : '';
    const record = {
      ...meta,
      serverName: spec.serverName,
      ok: true,
      connected: true,
      instructions,
      workspace: spec.workspace ?? null,
      tools: (Array.isArray(list) ? list : []).map((tool) => ({
        name: String(tool?.name ?? ''),
        description: String(tool?.description ?? ''),
      })),
    };
    mcpServers.push(record);
    servers.push({ server: spec.serverName, ok: true, ms, tools: Array.isArray(list) ? list.length : 0 });

    for (const tool of Array.isArray(list) ? list : []) {
      const wireName = wireToolName(spec.serverName, tool.name);
      const registered = registry.register({
        name: wireName,
        description: tool.description ?? '',
        parameters: tool.inputSchema ?? { type: 'object', properties: {} },
        execute: async (args, ctx = {}) => textOf(await session.call(tool.name, args, ctx.signal), {
          serverName: spec.serverName,
          toolName: tool.name,
        }),
      });
      if (!registered) {
        emit?.({ type: 'status', phase: 'mcp_tool_conflict', server: spec.serverName, tool: wireName });
      }
    }
  }

  const mcpMs = Date.now() - startedAt;
  if (specs.length > 0) emit?.({ type: 'status', phase: 'mcp_ready', ms: mcpMs, servers });
  return {
    tools: registry.list(),
    registry,
    mcpServers,
    mcpInstructions: mcpServers.filter((item) => item.ok && item.instructions).map((item) => ({ server: item.serverName, text: item.instructions })),
    stats: { mcpMs, servers, conflicts: registry.conflicts() },
    close() {
      for (const session of sessions) session.close();
    },
  };
}
