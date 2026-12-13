# 扩展 my-agent

现在没有插件加载器。`kernel/` 是普通 Node 模块，面板直接 `spawn` 它；`plugins/` 与 `packages/` 那套旧运行时的挂载方式已经不用了（旧文件 2026-12-09 移出项目，`plugins/select-model.mjs` 只剩一份未被加载的参考实现）。

## 要加能力改哪里

| 想加什么 | 改哪里 |
|---|---|
| 模型客户端、SSE、工具调用协议 | `kernel/llm.mjs` |
| 委员自己的文件工具 | `kernel/tools.mjs` 的 `createFileTools` |
| 系统提示词 | `kernel/prompt.mjs` 的 `buildSystemPrompt` |
| agent 循环、重复检测、压缩 | `kernel/agent.mjs` 的 `runTurn` |
| MCP 客户端 | `kernel/mcp.mjs` |
| 面板接口 | `server/api.mjs`、`server/store.mjs` |
| 网页 | `public/` |

## 加一个工具的最小做法

在 `kernel/tools.mjs` 的 `createFileTools` 返回数组里加一项：

```js
{
  name: 'hello',
  description: '打一声招呼。',
  parameters: {
    type: 'object',
    required: ['who'],
    properties: { who: { type: 'string', description: '称呼' } },
  },
  async execute(args) {
    return `hello, ${args.who}`;
  },
}
```

工具名会原样交给模型；MCP 工具会加 `mcp__<服务器名>__` 前缀，避免重名覆盖。写操作必须经过 `insideAny()` 的授权目录检查，不要绕过。

## 加一个 MCP

在面板「全局设置 → MCP」里加 stdio 服务器，或在 `data/mcp.json` 里写：

```json
{
  "demo": {
    "transport": "stdio",
    "command": "node",
    "args": ["C:/agent/tools/demo/server.mjs"],
    "env": {}
  }
}
```

内核只支持 stdio（换行分帧 JSON-RPC），不支持 HTTP 传输。加完后在「委员设置 → MCP」里给委员勾上。
