// 我们自己的模型客户端：OpenAI 兼容的 /chat/completions 流式调用。
// 不依赖任何第三方 SDK；只做三件事——组请求、读 SSE、把增量吐成事件。
// 事件形状：
//   { type: 'thinking', text }      推理增量（有的提供方叫 reasoning_content）
//   { type: 'text', text }          正文增量
//   { type: 'tool_call', index, id, name, args }   工具调用增量（按 index 合并）
//   { type: 'usage', usage }        用量（最后一个 chunk 常有）

// 0 = 不设空闲超时（2026-12-13 用户令「不要加限制」）。想要上限就在 models.json 里给模型写 timeoutMs。
const DEFAULT_TIMEOUT_MS = 0;

function endpointOf(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (base === '') throw new Error('LLM_NO_BASE_URL');
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

export { endpointOf };

/** 把我们的工具描述转成 OpenAI 的 tools 数组。 */
export function toWireTools(tools) {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }));
}

async function* readSse(response, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error('ABORTED'), { name: 'AbortError' });
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(String.fromCharCode(10));
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed.startsWith(':')) continue;
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') return;
        try {
          yield JSON.parse(payload);
        } catch {
          // 半截的 JSON 不常见，但断流时会有；交给下一轮 buffer 处理
        }
      }
    }
    // 断流时最后一帧可能没有换行，不能把它丢在 buffer 里。
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const payload = tail.slice(5).trim();
      if (payload !== '' && payload !== '[DONE]') {
        try { yield JSON.parse(payload); } catch { /* 半截 JSON 就放弃 */ }
      }
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
}

/**
 * 一次流式调用。返回异步生成器，调用方按需消费。
 * messages 用 OpenAI 形状：{ role, content, tool_calls?, tool_call_id? }
 */
/**
 * temperature 在 DeepSeek 思考模式下不起作用（上游忽略），所以它不能当确定性保障；
 * 要可重复的判定就让模型输出结构化结果再用 verify 校验，不要靠 temperature=0。
 */
export async function* streamChat(options) {
  const {
    baseUrl, apiKey, provider, model, messages, tools = [], temperature = 0, maxTokens, signal,
    timeoutMs = DEFAULT_TIMEOUT_MS, reasoningEffort, thinking, thinkingType,
  } = options;

  const controller = new AbortController();
  // 这个超时是「多久没有收到新数据」，不是「整轮多久」：以前一个定时器从头管到尾，
  // 长思考 / 长输出正常出字跑到 3 分钟也会被硬砍，面板还把它显示成「已停止」，
  // 跟用户自己按停止分不出来（2026-12-12 修）。现在每收到一帧就重新计时。
  let idleTimer = null;
  let timedOut = false;
  const arm = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (!(timeoutMs > 0)) return;
    idleTimer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  };
  const disarm = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  };
  const timeoutError = () => new Error(`LLM_TIMEOUT:${Math.max(1, Math.round(timeoutMs / 1000))} 秒没有收到新数据，这一轮已中断`);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  arm();

  const body = {
    // 统一网关要求顶层 provider 显式指定提供者；非网关提供方不传该字段。
    ...(typeof provider === 'string' && provider !== '' ? { provider } : {}),
    model,
    messages,
    stream: true,
    temperature,
    ...(Number.isInteger(maxTokens) ? { max_tokens: maxTokens } : {}),
    // 思考档位的实际值由模型声明（thinkingLevelMap）映射后传入，不直接把档位名发给上游。
    // DeepSeek：thinking.type 控制开关，reasoning_effort 控制档位（none/low/high/max）。
    ...(thinkingType === 'enabled' || thinkingType === 'disabled' ? { thinking: { type: thinkingType } } : {}),
    ...(typeof reasoningEffort === 'string' && reasoningEffort !== '' ? { reasoning_effort: reasoningEffort } : {}),
    ...(tools.length > 0 ? { tools: toWireTools(tools), tool_choice: 'auto' } : {}),
    // 本地推理模型（如 本地模型）默认把 token 耗尽在思考上；模型声明 thinking:false 时按 llama-server 约定关掉
    ...(thinking === false ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  };

  let response;
  try {
    response = await fetch(endpointOf(baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // 本地服务通常不校验 key；空 key 还硬发 Bearer 会被一部分网关直接 401。
        ...(typeof apiKey === 'string' && apiKey !== '' ? { authorization: `Bearer ${apiKey}` } : {}),
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (cause) {
    disarm();
    signal?.removeEventListener?.('abort', onAbort);
    if (timedOut) throw timeoutError();
    if (cause?.name === 'AbortError') throw cause;
    throw new Error(`LLM_NETWORK:${cause?.message ?? cause}`);
  }

  if (response.status === 401) {
    disarm();
    signal?.removeEventListener?.('abort', onAbort);
    throw new Error('LLM_UNAUTHORIZED:密钥被上游拒绝');
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    disarm();
    signal?.removeEventListener?.('abort', onAbort);
    throw new Error(`LLM_HTTP_${response.status}:${text.slice(0, 200)}`);
  }

  // 有些网关会忽略 stream:true 直接回一整段 JSON；不接住就会当成空回答。
  const contentType = String(response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') && !contentType.includes('event-stream')) {
    try {
      const data = await response.json();
      if (data?.error) throw new Error(`LLM_ERROR:${data.error.message ?? JSON.stringify(data.error).slice(0, 200)}`);
      if (data?.usage) yield { type: 'usage', usage: data.usage };
      const message = data?.choices?.[0]?.message ?? {};
      const reasoning = message.reasoning_content ?? message.reasoning;
      if (typeof reasoning === 'string' && reasoning !== '') yield { type: 'thinking', text: reasoning };
      const reasoningSummary = message.reasoning_summary;
      if (typeof reasoningSummary === 'string' && reasoningSummary !== '') yield { type: 'thinking_summary', text: reasoningSummary };
      if (typeof message.content === 'string' && message.content !== '') yield { type: 'text', text: message.content };
      if (Array.isArray(message.tool_calls)) {
        for (let index = 0; index < message.tool_calls.length; index += 1) {
          const call = message.tool_calls[index] ?? {};
          yield {
            type: 'tool_call',
            index,
            id: call.id ?? null,
            name: call.function?.name ?? null,
            args: typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}),
          };
        }
      }
    } finally {
      disarm();
      signal?.removeEventListener?.('abort', onAbort);
    }
    return;
  }

  try {
    for await (const chunk of readSse(response, controller.signal)) {
      arm();
      if (chunk.usage) yield { type: 'usage', usage: chunk.usage };
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      // 注意：不能叫 thinking——外层同名参数是「是否思考」的布尔值，同名会遮蔽它。
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning !== '') yield { type: 'thinking', text: reasoning };
      // 模型显式提供的「用户可读的推理摘要」：优先用于界面预览，不把原始 reasoning_content 当解释文本。
      const reasoningSummary = delta.reasoning_summary;
      if (typeof reasoningSummary === 'string' && reasoningSummary !== '') yield { type: 'thinking_summary', text: reasoningSummary };
      if (typeof delta.content === 'string' && delta.content !== '') yield { type: 'text', text: delta.content };
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          yield {
            type: 'tool_call',
            index: call.index ?? 0,
            id: call.id ?? null,
            name: call.function?.name ?? null,
            args: call.function?.arguments ?? '',
          };
        }
      }
    }
  } catch (error) {
    // 定时器断电与用户停止都表现为 AbortError，必须分开：前者要说「模型没响应」，
    // 后者才说「已停止」。
    throw timedOut ? timeoutError() : error;
  } finally {
    disarm();
    signal?.removeEventListener?.('abort', onAbort);
  }
}
