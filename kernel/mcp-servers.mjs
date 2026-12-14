// 把 data/mcp.json 里的服务定义变成「这个委员这一轮要起的进程」。
// 单独成文件是为了能测：一个委员管多个工作区时，要起多份 my-workshop，
// 服务名与目录的映射一旦错位，工序就会跑到别的工作区里。
import { workshopTargets, workshopServers } from './workshops.mjs';
import { loadModel } from './model.mjs';

export function buildMcpServers({ member = {}, memberDir = '', catalog = {}, root = '' } = {}) {
  const ROOT = root;
  const mounted = Array.isArray(member.mcp) ? member.mcp : [];
  // 工作区列表与「哪个工作区用哪个服务名」先算好：车间型服务按它逐个起进程，
  // 基础包也拿同一份映射写进提示词，两边才对得上。
  const targets = workshopTargets(member);
  // 车间型服务会被身体复制成多份，所以「已占用名」里要排除它自己，
  // 只算别的服务（memory / browser 那些）——否则单工作区也会被迫改名成 my-workshop-<目录>。
  const takenNames = Object.keys(catalog).filter((name) => name !== 'my-workshop');
  const workshopMap = mounted.includes('my-workshop')
    ? workshopServers('my-workshop', targets, takenNames)
    : [];
  // 车间里的模型默认跟当前委员同一个：把解析好的 provider/model/key 与思考档位传给 my-workshop。
  // 面板手动跑自己的实例时不经过这里，仍用 my-workshop 自己的配置。
  const workshopLlmEnv = (() => {
    try {
      const llm = loadModel(member);
      const spec = {
        level: member.model?.thinkingLevel ?? '',
        // DeepSeek 这类用 thinkingType 表达；llama 的 chat_template_kwargs 在 llm.thinking 里
        thinking: llm.thinking ?? (llm.thinkingType ? { type: llm.thinkingType } : null),
        reasoning_effort: llm.reasoningEffort ?? null,
      };
      return {
        ...(llm.baseUrl ? { MY_WORKSHOP_LLM_BASE_URL: llm.baseUrl } : {}),
        ...(llm.apiKey ? { MY_WORKSHOP_LLM_KEY: llm.apiKey } : {}),
        ...(llm.model ? { MY_WORKSHOP_LLM_MODEL: llm.model } : {}),
        MY_WORKSHOP_LLM_THINKING: JSON.stringify(spec),
      };
    } catch {
      return {};
    }
  })();
  const servers = [];
  for (const name of mounted) {
    const spec = catalog[name];
    if (!spec) continue;
    if (spec.transport !== 'stdio') continue;
    const baseArgs = [...(spec.args ?? [])];
    const baseEnv = { ...(spec.env ?? {}) };
    const push = (serverName, args, env) => {
      servers.push({
        serverName,
        command: spec.command,
        args,
        env,
        cwd: spec.cwd,
        // 超时可按服务器覆盖：慢服务器（如浏览器）给长一点，本地脚本给短一点。
        ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}),
        ...(spec.listTimeoutMs ? { listTimeoutMs: spec.listTimeoutMs } : {}),
      });
    };
    // 车间型服务：一个工作区一个进程，把该工作区目录传下去。
    if (spec.workshopArg) {
      const mapping = workshopMap.length > 0 ? workshopMap : workshopServers('my-workshop', targets, takenNames);
      if (mapping.length === 0) { push(name, baseArgs, baseEnv); continue; }
      for (const { serverName, workspace } of mapping) {
        const args = [...baseArgs, '--workshop', workspace];
        const env = { ...baseEnv, ...workshopLlmEnv };
        delete env.MY_WORKSHOP_DATA_DIR;
        push(serverName, args, env);
      }
      continue;
    }
    // 基础包：把委员目录、可写目录、工作区清单与 MCP 映射传过去，它据此拼提示词、管写权限。
    if (spec.contextArg) {
      const context = {
        memberDir,
        writeRoots: member.writeRoots ?? [member.writeRoot ?? member.workshop].filter(Boolean),
        workspace: targets[0] ?? member.workshop ?? member.writeRoot ?? member.workspace ?? '',
        workspaces: targets,
        workshopServers: workshopMap,
        cwd: member.cwd ?? process.cwd(),
        mcp: mounted,
        root: ROOT,
      };
      push(name, [...baseArgs, '--context', Buffer.from(JSON.stringify(context), 'utf8').toString('base64')], baseEnv);
      continue;
    }
    push(name, baseArgs, baseEnv);
  }
  return servers;
}

