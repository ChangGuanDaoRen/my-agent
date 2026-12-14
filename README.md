# my-agent

本地面板 + 委员服务：每个委员有自己的人格、记忆、模型和 MCP；每个委员可以开多个会话；常驻内核进程跑多轮，起不来时退回一轮一进程。你是委员长，面板是委员长控制台。

- 面板：`http://127.0.0.1:8790`（`start.cmd` 启动）；打开是「委员会控制台」概览，点委员方框进入单独页面
- 默认委员：委员A、委员B（首次启动自动创建；你是委员长）
- 默认工作区：`C:/agent/workspace`
- 权限：可以读所有文件；**所有委员只能写 `C:/agent`**（特派委员也一样，工作区里的成品由 my-workshop 的 `promote-file` 交付）
- 工作区：一个委员可以管多个工作区（`member.workspaces`），每个工作区一份 my-workshop 工具；第一个是主车间
- 模型目录：`models.json`（把 `models.example.json` 复制过去再改；密钥只用环境变量或密钥库，不写在这里）
- 内核：`kernel/`（自己写的，约 2000 行）：模型客户端、工具、MCP 客户端、会话记录、agent 循环；不依赖任何外部 agent 框架

## 快速开始

Windows 上双击 `start.cmd`（关窗即停），或手动：

```sh
cp models.example.json models.json   # 填 baseURL、模型 id 与密钥环境变量名
node server/index.mjs
```

浏览器打开 `http://127.0.0.1:8790`。首次启动会在 `data/members/` 下创建两个中央委员。

`MY_AGENT_PANEL_PORT` 换端口（默认 8790）。面板**默认只监听 `127.0.0.1`**：它能改委员、起进程、读密钥，默认不该开给整个局域网。
手机要走同一 WiFi 直连时才设 `MY_AGENT_HOST=0.0.0.0`，并且**必须**同时设 `MY_AGENT_TOKEN=<足够长的随机串>`，否则启动直接退出；
走远程入口（可选侧车）隧道不受影响：它从本机回环连进来，不需要令牌。
`MY_AGENT_WORKSHOP_URL=http://127.0.0.1:8791` 让任务卡片带「在 my-workshop 面板里打开」的链接（不配就不显示；链接只拼 `?run=<runId>`，不猜工作区）。
`MY_AGENT_NO_SIDECARS=1` 只起面板本身，不随面板拉起远程入口（8789）与 cloudflared 隧道——拿别的端口起一个实例做验证时用。

## 一次消息发生了什么

1. 面板把消息 POST 给 `server/api.mjs`，带 `accept: text/event-stream`，走流式分支。
2. `server/runner.mjs` 优先复用该委员的常驻内核进程 `kernel/main.mjs --serve`（stdin 一行一个请求、stdout 一行一个事件）；起不来时退回「拉一个 `--json` 进程、跑一轮、退出」。env 带 `MY_AGENT_MEMBER_DIR`、`MY_AGENT_SESSION_ID`。
3. `kernel/main.mjs` 读 `member.json`（模型、MCP 勾选、车间、写根），从 `models.json` 取路由、从密钥库取 key。每个委员一个常驻进程，后续轮次复用同一组 MCP 连接；空闲 30 分钟回收。
4. `kernel/agent.mjs` 调两个内部 MCP 取系统提示词：`persona` 给 `persona.md` 与 `memory/core.md`，`my-agent-base` 给运行环境、技能索引、车间说明、remember 与 memory 规则、工作方式、输出格式、自查与偏好；再把这两个内部工具从模型工具表里隐藏。其余工具全部来自委员勾选的 MCP（文件工具也在 `my-agent-base` 里）；PDF 附件在上传时转成文本注入。
5. 循环：请求模型（流式）→ 有工具调用就执行 → 结果回填 → 再请求，直到模型交回正文；步数不设上限（`models.json` 里显式写了 `maxSteps` 才生效），跑满会报 `STEP_LIMIT`，不会假装完成。
6. 每步按行输出事件：`session / status / thinking / text / tool_call / tool_result / final`。
7. `server/runner.mjs` 的 `streamTurn` 边读边推：每个事件 `data: {...}` 一条 SSE 给浏览器；结束后写 transcript（助手那条连同 `steps` 工具事件），推一条 `done`。

## 系统提示词

内核本身不再拼长提示词，只把两个内部 MCP 的输出按顺序接起来；不挂这两个 MCP 时系统提示词为空。

| 顺序 | 段 | 来源 |
|---:|---|---|
| 0 | 人格与核心记忆 | `persona` MCP 的 `identity`：`data/members/<id>/persona.md` 与 `memory/core.md` |
| 1 | 运行环境 | `my-agent-base` MCP 的 `briefing`：时间、系统、工作目录、可写目录、已接 MCP |
| 2 | 技能索引 | `briefing`：`data/skills.json` 只取启用的，只给名字、用途、全文路径；全文在 `data/skills/<id>.md` |
| 3 | 车间与派活 | `briefing`：`member.json` 的 `workshop`；派活手册只在挂了 `my-workshop` 时出现 |
| 4 | 经验与记忆规则 | `briefing`：`remember` 记什么；挂了 `memory` 才教 `memory_*` |
| 5 | 工作方式与输出格式 | `briefing`：先看清再动手、结论先行、中英不加空格等 |
| 6 | 交回前自查 | `briefing`：结论、验证、空格、不贴命令 |
| 7 | 委员长偏好 | `briefing`：`data/preferences.md`，对所有委员生效 |
| 8 | 记忆背景 | 内核每轮自动检索并注入（不是常驻提示词） |
| 9 | 计划模式 | 内核只在打开计划模式时追加；同时隐藏 write、edit、remember、my-workshop 等写工具 |

> 委员把技能和 MCP 全关掉后，系统提示词确实是空的；这时 token 主要来自会话历史本身，不是提示词在偷偷加载。

同一套内核，换一份 persona、core、MCP，就是另一个委员。

## agent 循环

| 文件 | 干什么 |
|---|---|
| `kernel/main.mjs` | 入口：读参数、读委员、组装 MCP、跑一轮、按行吐事件 |
| `kernel/agent.mjs` | 循环本体：请求 → 工具 → 回填 → 再请求；重复检测按参数指纹（时间戳等易变字段归一化），同一工具连续 12 次也停；MCP 并行连接；每步写事件与用量（含首 token 耗时与 MCP 连接耗时） |
| `kernel/llm.mjs` | OpenAI 兼容的流式客户端（自己解析 SSE，无第三方 SDK） |
| `kernel/mcp.mjs` | MCP 客户端（自己起子进程、自己走 JSON-RPC）；断线指数退避重连、可配超时、超 100KB 的结果落盘 |
| `kernel/tools.mjs` | 文件工具的实现（read、write、edit、ls、grep、glob、search_sessions、remember）；由 `my-agent-base` MCP 暴露，写与改只在授权目录内，write 为原子写，edit 返回 diff |
| `kernel/session.mjs` | 历史与事件：消息行（带 role）与事件行（`turn/start`、`step/end`、`tool/call`、`tool/result`、`turn/end`）写同一份 jsonl；读历史只取带 role 的行，事件用于排障与用量统计 |
| `kernel/prompt.mjs` | 空壳；提示词已搬进 `persona` 与 `my-agent-base` MCP |
| `mcp/persona.mjs` | persona MCP：提供 `identity`（persona.md 与 core.md） |
| `mcp/base.mjs` | my-agent-base MCP：提供 `briefing` 与文件工具 |
| `mcp/base-prompt.mjs` | briefing 的段落拼装（环境、技能、车间、规则、输出格式、偏好） |
| `machine` 说明服务不在本仓库 | `machine` MCP 由外部服务提供（可选） |

## 会话分支与基准

- **复制为分支**：会话菜单里的「复制为分支」把当前会话完整复制成新会话（标题带「（分支）」），原会话文件一字不动；换模型或换方案时先复制，再在新会话里试。接口 `POST /api/members/<id>/sessions/<sid>/fork`。没有做多级会话树与并排对比，分支就是一次独立复制。
- **离线基准**：`npm run benchmark`（`benchmarks/run.mjs`）用假模型与假工具跑内核真实循环，覆盖单轮、工具、并行、追加指令、后续任务、交接、工具失败、多轮八个场景；输出通过数、耗时、模型请求、工具调用、token，明细在 `benchmarks/last-run.json`（不入库）。改代码前 `node benchmarks/run.mjs --save` 存基线，改完再跑一次，`node benchmarks/compare.mjs` 打逐场景差异（耗时、请求、工具、token，以及通过变失败的回归）。真实模型评测按 `benchmarks/manual.md` 手动跑，不进 CI。

## 长任务交接

长任务不靠聊天记录硬撑：每个会话可以有一份交接记录 `data/members/<id>/handoff/<sessionId>.json`。

- 字段：目标、当前状态、验收、已核实的事实（带来源）、已完成、产物路径、失败与踩坑、未决、下一步；推断标 `verified:false`，与核实过的事实分开。
- 每轮开头由内核读进系统提示词（`## 任务交接`），换模型、刷新会话、历史压缩之后都能接上；记录为空就不占位置。
- 模型用 `my-agent-base` MCP 提供的 `handoff_update` 更新（默认追加去重，`replace:true` 才整段替换），`handoff_read` 读全文；内核不保留任何非 MCP 工具，会话 id 由内核调用前注入。
- 只存结论与指针（路径、runId），不复制大段正文；合并按事实文本与产物路径去重，先推断后核实会升级为已核实。
- 写盘是临时文件加 rename 的原子写；坏文件当没有，不会让一轮起不来。

## 工具并行

模型一条回复里给出多个工具调用时，不再一律按顺序 `await`：

- **整批都是可信只读**才并行：内置 `read`、`ls`、`grep`、`glob`、`search_sessions`、`memory_context`、`memory_search`、`memory_get`、`memory_recall`；MCP 的只读动词按后缀认——`__list`、`__inspect`、`__status`、`__stats`、`__result`、`__wait`、`__validate_program`。
- **只要有一条写、记忆修改、`run_*`、`cancel`、`resume` 或未知 MCP，整批串行**：读可能依赖同一批里刚写的东西，不能为了快把顺序拆了。
- 安全属性只看本地白名单（`kernel/agent.mjs` 的 `isParallelReadOnly`），**不采信外部 MCP 自报的 `readOnlyHint`**。
- 结果按模型原始 `tool_call` 顺序回填：先按顺序发 `tool_call` 事件，执行完再按顺序写 `tool` 消息；一条失败只影响它自己的状态，不丢其他结果。
- 停止时：还没开始的调用直接中止（补齐占位结果，保持 `tool_calls` 与结果成对）；已经在跑的工具按它自己的 `AbortSignal` 合作取消。

## 表现统计

面板右上角「表现统计」（`/stats`，接口 `GET /api/stats?days=7`）从会话 jsonl 的 `turn/end` 与 `tool/result` 聚合，不新开账本、不自动刷新：

- 按模型：轮数、失败数、平均耗时、首 token 平均、输入／输出／缓存／推理／合计 token；模型在 `models.json` 里配了 `pricing: { input, output }`（每百万 token 的价格）才算费用，没配显示「未配价格」，不拿 0 冒充免费。
- 按工具：调用次数、失败数、失败率、平均耗时、返回字节；按天：轮数、失败、token；错误码按前缀归类（如 `LLM_HTTP_500`）。
- 数据来源只有已有事件：`turn/end` 带 `model`、`role`、`usage`、`durationMs`、`firstTokenMs`、`mcpMs`；`tool/result` 带工具名、状态、耗时、字节。坏行跳过，不影响整份统计。
- 窗口默认 7 天，可调 30、90；这是查询范围，不是对任务加限制。

## 运行中追加指令与后续任务

一轮还在跑的时候发消息不再被丢掉（以前输入框提示「结束后发送」，实际代码直接 return）。现在收进会话级队列 `data/members/<id>/sessions/<sessionId>.queue.json`：

- **追加指令（steer）**：在「当前工具执行完、下一轮模型请求开始前」注入。不假装能打断正在跑的工具；注入时上一轮的 `tool_calls` 与工具结果已经成对，不会破坏配对。
- **后续任务（followup）**：等这一轮正文交回之后，按队列顺序自动再开一轮；队列里的顺序就是执行顺序。
- 面板：运行中按 Enter 是追加指令，Alt+Enter（或右侧「排到下一轮」胶囊）是后续任务；队列贴在输入卡上方，能逐条撤掉，刷新页面不会丢；停止这一轮不会清空队列。同一句话 5 秒内连发两次只排一条。
- 内核每轮开始与交回正文时各查一次队列；`steer/applied`、`followup/start` 事件写进会话 jsonl，面板能看到注入过什么。

## Workshop 任务卡片

my-agent 调 my-workshop 的 `run_program`、`run_inline`、`wait` 后，工具结果里有 `{state, live, summary}`（wait 还多 `waitedMs`、`timedOut`）。面板不再把这段 JSON 原样贴出来，而是画成一张卡片：

- 工序名、runId（可复制）、状态（成功／失败／已取消／运行中，超时先说「还在跑」）；
- 逐步：步骤 id 与能力、耗时、试了几次、批量进度（已完成／总数、成功、失败）、失败原因；
- 模型用量：输入、输出、合计 token；
- 验收：`judge` 与 `verify-data` 这类步骤全过才显示「验收通过」，没过指出是哪一步；
- 产物：交付（`promote-file`）与暂存（`write-file`）分开，带大小、sha256 前 12 位、重名改名标记，路径可复制；覆盖过旧文件时给出备份路径；
- 配了 `MY_AGENT_WORKSHOP_URL` 才有「在面板里打开」的链接；把它配到车间一级（如 `http://127.0.0.1:8791/w/我的车间`）才会带上工序与 `?run=`，只配到根就只落到控制台——不猜工作区。文本类产物还多一个「预览」入口，点开就是那条运行的面板页。

卡片只读这一次工具结果，不额外轮询；没有 `runId` 与 `steps` 的工具结果仍走原来的通用渲染。解析逻辑在 `public/assets/workshop-card.js`（纯函数，可在 node 里测试）。

## 面板

### 概览 `/`

打开直接是「委员会控制台」：标题下四个状态（委员/会话/MCP/运行中），再下面一个跨会话搜索框（标题和正文都能搜），然后是委员方框，最下面是运行状态摘要。右上角是「全局设置 / 刷新 / 新建委员」。

委员方框显示状态（空闲/运行中）、中央/特派、模型、会话数、写根；点方框进入 `/member/<id>`，右下角可以销毁。

### 委员页 `/member/<id>`

头部保留状态点、会话菜单和「设置」；销毁是不可逆操作，只放在设置页的「危险操作」里。当前会话会写进地址栏的 `?session=<sid>`，刷新和复制链接都能回到同一段对话。

日常细节：输入 `/` 打开命令（新会话、计划模式、停止、清空、导出、模型、设置、记忆、体检、帮助）；草稿和已上传附件按会话存在浏览器里，切会话或刷新不丢；一轮运行中仍可继续打字；文件可拖进输入区，上传显示百分比；图片点开灯箱；代码块可单独复制；`edit` 工具的加减行有底色；会话有新回复时侧栏和概览显示未读点。计划模式在输入卡左下角一键开关，开启后这一轮只读调查、不给模型写文件和派车间的工具，交回方案后再关掉执行；`/doctor` 检查 Node、数据目录、委员配置、各 provider 的密钥、MCP 命令与参数文件、模型能力缓存。

外壳照 dsh 的布局规格重写，样式是我们的文件 `public/assets/shell.css`，不引用 dsh 的样式包：

| 位置 | dsh 规格 | 我们的值 |
|---|---|---|
| 侧栏宽 | `SIDEBAR_DEFAULT = 280`（264–420，折叠 56） | 280px 默认，264–420可拖（存 localStorage） |
| 侧栏内边距 | 6px 8px | 6px 8px |
| 头像行高 | 60 | 60px |
| 新建会话 | 高 38、圆角 12、0.5px 描边、白底、14/22 500 | 同 |
| 会话行 | 高 32、圆角 12、左右 3px 透明描边、行距 2 | 同 |
| 图标按钮 | 28×28 圆角 8 | 同 |
| 头部 | 上内边距 10、左右 28/20、标题行 30、0.5px 下边线 | 同 |
| 内容列 | `clamp(680px, 64%, 880px)` | `clamp(680px, 82%, 1080px)`（委员长要求边距更小，故意放宽） |
| 滚动区 | margin-right 2、`scrollbar-gutter: stable` | 同 |
| 用户气泡 | 底色 rgb(237,243,254)、圆角 20、内边距 10/16、14/22、右对齐、最大宽 0.702×内容列 | 同 |
| 助手正文 | 无气泡，14/24 | 同 |
| 工具步骤 | 13/24 次级文字 + 灰点 | 同 |
| 输入卡 | 最大宽 = 内容列 + 32、圆角 28、`elevation-soft` 阴影、上内边距 8 | 同 |
| 发送 / 停止 | 同一个 `css.primary`：32×32 圆形、`rgb(65,118,230)` 底、白图标（空闲箭头 / 运行中方块） | 同 |
| 输入框 | 最小高 36、内边距 4/8/0/14、14/24 | 同 |
| 工具行 | 内边距 4/8/8、间距 12 | 同 |
| 吸底 | 上沿 36px 渐隐、左右留白 16 | 同 |
| 圆角刻度 | 4 / 8 / 12 / 16 / 20 / 28 | 同 |
| 按钮 | 高 36 / 28、圆角 12 / 8、主按钮黑底 14/22、焦点环 2px #4176e6 | 同 |

结构是 dsh 的两栏：`.frame` 网格（侧栏 `--side-w` / 中栏 1fr），中栏是「头部 + 滚动区 + 吸底输入卡」。侧栏分界有 20px 拖拽热区（`.handle`，pointer capture，264–420，宽度存 localStorage）。原 dsh 的右栏我们不做——委员的设置全在 `/member/<id>/settings` 独立页。

委员设置页用的是同一套骨架：`.page`（rail | 拖拽手柄 | .main），头部在 `.main` 里，只盖右边内容列，左栏通到窗口顶部；手机端 `.page` 竖排，头部占整行，左栏变横标签条。

### 委员是什么类型（中央 / 特派）

在 `/member/<id>/settings` 的「特派」一节里管：

- 中央委员：`kind=central`，进程目录 `C:/agent/workspace`，写根 `C:/agent`。
- 特派委员：`kind=dispatched`，进程目录仍是 `C:/agent/workspace`（会话历史不因换工作区而断），`workspaces` 里填它负责的工作区（每行一个绝对路径，目录必须存在，否则接口直接 400）。
- **写根两种委员都是 `C:/agent`**，不会因为派到工作区就获得写权限；工作区里的成品由 my-workshop 的 `promote-file` 交付。老的 `member.json` 里「特派写根=工作区」的旧值在读取时收回。（2026-12-13 按委员长要求改：写根统一 `C:/agent`，工作区可多个。）
- 工作区可以多个：每个工作区起一份 my-workshop 工具，第一个叫 `my-workshop`（主车间），其余叫 `my-workshop-<目录名>`（撞名加序号）；提示词里逐个列出目录与对应的工具前缀。
- 车间模型跟随委员：起 my-workshop 时把当前委员解析好的 `baseURL`、模型 id、密钥与思考档位通过 `MY_WORKSHOP_LLM_*` 传下去（`kernel/mcp-servers.mjs`）；派活用的就是委员正在用的同一个模型，档位按委员自己的选择发。手动打开 my-workshop 面板的实例不带这些变量，仍用 my-workshop 自己的 `config.json`；密钥只进进程环境，`GET /api/mcp` 照旧脱敏。
- 切换只改 `member.json` 的 `kind / workspaces / workshop / workspace`（写根固定）；内核下一轮发现工作区变了会重建文件工具与 MCP 连接，人格、记忆、技能、会话都保留。
- 新建委员时也能直接选类型并填一个工作区；更多工作区在设置页加。

### 全局设置 `/settings`

四个分区用链接实现（`#model`/`#mcp`/`#skills`/`#logs`，能中键新开、后退能回来，左右方向键切），页面有自己的 `.settings` 骨架，不再套概览的版式。

- 模型：全局默认模型（写回 `models.json`，只对新委员生效）、提供方卡（名字、地址、密钥状态、全部模型；「测试 / 编辑 / 删除」，删除走确认弹窗）。新建/编辑提供方是一个 `form`：标签真绑到输入框，回车即保存。
- MCP：目录新增/编辑（目前只支持 stdio；args 每行一个，路径里有空格也不会被拆开）、测试（真启服务器 `tools/list`，结果写在那一行后面，不飘走）、删除。
- 技能：技能库列表 + 编辑器（同页切换编辑/新增）；正文存 `data/skills/<id>.md`，提示词里只放名字、用途和路径。
- 运行日志：文件路径、今日错误数、刷新按钮；默认跟随最新行，往上翻读时不跟着跳。
- 表单有没保存的输入时，切分区会先问一句，关页/刷新也有 `beforeunload` 拦。

## 每个委员是不是不同的 agent

是，但不是不同的代码库。同一套 `kernel/` + 每个委员一个常驻内核进程，下面这些按委员不同：

- 系统提示词：`persona` MCP 的人格与核心记忆 + `my-agent-base` MCP 的基础段落（环境、技能、车间、规则、输出格式、偏好）；两个都可以关。
- 工具集：该委员勾选的 MCP。
- 模型：该委员的默认模型（在委员页底部下拉里改，下一轮生效）。
- 权限：写根固定 `C:/agent`（两种委员一样）；工作区只是管理范围。
- 历史：该委员自己的会话与记忆。

所以从模型那一侧看，每个委员收到的 context、可用工具、模型和写权限都不同，等价于不同 agent；只是共用同一套内核代码。

## 委员、会话、记忆

```
data/members/<id>/
  member.json          {id,name,tagline,kind,workspaces,workshop,writeRoot,model,mcp,sessions}
  persona.md           人格（只由你在面板改）
  memory/core.md       核心记忆（常驻提示词）
  memory/inbox.jsonl   会话用 remember 工具写入的候选
  sessions/<sid>.jsonl 面板 transcript（user / assistant，助手带 steps）
  kernel/<sid>.jsonl   模型历史（role 消息）与事件行（用量、工具耗时）

data/preferences.md    用户级偏好（所有委员共享，紧跟人格之后注入）
```

- 委员：持久身份，可以单独管理模型、MCP、人格、核心记忆、技能。
- 技能：技能库是全局的（`data/skills.json`）；委员在设置里勾选。提示词只给名字、用途和全文路径，正文写 `data/skills/<id>.md`，委员需要时自己 read。
- 会话：`sessions/<sid>.jsonl`，每轮一条 user、一条 assistant（助手那条带 `steps` 工具事件）。
- `remember` 工具：会话里写入 `memory/inbox.jsonl`；面板「记忆 → 全部转入核心」后才进入常驻提示词。
- 特派：面板把委员派到一组绝对路径工作区；写根仍是 `C:/agent`，每个工作区各挂一份 my-workshop，其余 MCP 仍按委员自己的选择。

## 权限

写权限由 `kernel/tools.mjs` 的 `inside()` 在工具层强制，不靠提示词：

- 读：不受限制。
- 写：`write` / `edit` 只允许 `member.writeRoots` 里的目录；现在两种委员都只有 `C:/agent`（`store.mjs` 的 `WRITE_ROOT`，读取时强制收回旧值）。
- 注意：MCP 工具（my-workshop、memory 等）由各自服务执行，不受这层文件工具沙箱约束；给委员挂 MCP 前先确认那个服务自己的边界。

2026-12-12 实测：`read` 能读任意路径；`write` 写 `C:/Windows/...` 返回 `WRITE_OUTSIDE`，写授权目录成功（`tests/tools.test.mjs`）。

2026-12-13 加固：判断「在不在授权目录里」不再比字符串前缀，而是先把存在部分的真实路径展开（Windows 的 junction、符号链接、reparse point），再按真实路径比较。在授权目录里放一个指向外面的目录链接，写入同样被拒（`tests/tools-junction.test.mjs`，建的真是 junction）。这只是路径校验，不是操作系统沙箱：检查与写入之间仍有 TOCTOU 窗口，真要隔离得靠系统账号。

## 网络暴露与访问控制

- 默认绑定 `127.0.0.1`。`MY_AGENT_HOST` 改绑定地址；只要绑的不是回环地址，没有 `MY_AGENT_TOKEN` 就拒绝启动（这个面板没有账号体系，不能裸着开给别的机器）。
- 令牌来源四种都认：`Authorization: Bearer <token>`、`X-My-Agent-Token`、cookie `my-agent-token`、`?token=`（SSE 用）。浏览器首次访问会看到一张最小的令牌登录页，提交后种 cookie。
- 本机来源（含远程入口隧道）不要求令牌，一键启动的流程不变。
- 所有写请求校验 `Origin` 与 `Host` 同源，跨站表单拿不到写口子；没有 `Origin` 的客户端（curl、内核）照常放行。
- `GET /api/mcp` 不再回 `env` 的值：只给命令、参数、工作目录与变量名（`envKeys`），值一律不出。
- 检索与抓取（`mcp/search.mjs`）只放行公网 http/https：域名先解析，落在回环、内网、链路本地就拒；重定向每一跳重新校验。走代理那条兜底路径只校验首跳，这是已知的残留风险。
- 文件写入按真实路径判边界（见「权限」），目录链接带不出去。
- 这些改动都不改变「面板只在本机用」时的启动方式。

## 模型

`models.json` 是唯一模型目录（provider / model / keyEnv），不含密钥。

- 提供方：全局设置 →「模型」→「新建提供方」。填 Base URL（OpenAI Chat Completions 兼容）、密钥环境变量与密钥（可选，写入 vault）、模型 id；可以点「拉取模型列表」请求端点的 `/models` 自动补行。编辑保留原模型的上下文/最大输出/思考/图片标记；删除会先检查全局默认和委员引用。
- 委员默认模型：面板「模型」页保存到 `member.json`。
- 会话内切换：当前内核没有 `select_model` 工具；`plugins/select-model.mjs` 是旧运行时的参考实现，不会被加载。要切换模型在委员页底部的下拉里改。
- 密钥：`kernel/main.mjs` 按 `models.json` 的 `keyEnv`，从环境变量或密钥库（`MY_KEY_DIR` 下的 `vault.json`）取，注入内核进程环境。设置页新建提供方时可以把密钥写进 vault（只写一次、不回显）；`models.json` 里只留 `keyEnv`，不存密钥。
- 任务级模型角色（2026-12-13）：`models.json` 顶层加 `roles`，按活挑模型而不是按厂商排列：
  `"roles": { "reasoning": { "provider": "p1", "model": "think-m" }, "judge": { "provider": "p2", "model": "judge-m" } }`。
  七个角色：`general`、`reasoning`、`coding`、`vision`、`long_context`、`extraction`、`judge`。
  优先级：委员自己的 `roles.<角色>` > `models.json` 的 `roles` > 委员当前模型（仅 general）> 全局默认。
  角色只做默认值与建议，不自动路由：没配就报 `MODEL_ROLE_UNSET`，能力不符（例如 vision 配了不吃图的模型）报 `MODEL_ROLE_UNCAPABLE` 并列出可用候选，绝不静默替换。
  字段归一：`maxOutput` 按 `maxTokens` 处理，`vision: true` 按 `input` 含 `image` 处理，`input` 写字符串会包成数组；显式 `maxTokens` 优先于 `maxOutput`。
  每一步的事件里记 `model` 与 `role`（`turn/end`、`final`），事后能查「这活是谁干的」。
- 思考档位：由 provider 类型决定发什么，不按模型名到处判断。
  - DeepSeek（provider 名、baseURL 或模型 id 里带 deepseek，或 provider 显式写 `thinkingMode: "deepseek"`）：开时发 `thinking: {type:"enabled"}` 与 `reasoning_effort`（low/high/max，minimal 归 low，xhigh 归 max），关时只发 `thinking: {type:"disabled"}`；`reasoning_content` 随助手历史原样回传。档位以模型的 `thinkingLevelMap` 为准，`null` 表示该档不提供。
  - 本地 llama（provider 写了 `forward`，或显式 `thinkingMode: "llama"`）：关思考发 `chat_template_kwargs.enable_thinking=false`。
  - 其他网关（默认）：只发 `reasoning_effort`，按 `thinkingLevelMap` 映射。
  - `provider.reasoningContent` 可覆盖「是否回传推理内容」；新增提供方默认不猜，只有认得出 DeepSeek 才开。
  - DeepSeek 思考模式下 `temperature` 不起作用，不要拿它当确定性保障；要可复核的判定用结构化输出加 verify 校验。
- 上下文压缩：阈值按模型 `contextWindow` 算，默认触发点是「可用量（扣掉 maxTokens 与 20% 余量）的一半」；例如 1M 上下文、128K 输出的模型在约 349K token 才压，不再写死 12K。保留最近约 15%。可按模型或 provider 覆盖：`compactAtTokens`（绝对阈值）、`compactRatio`、`keepRecentRatio`。没有 `contextWindow` 的端点仍用旧的 80KB / 12K token 兜底。压缩前原文备份到 `kernel/<sid>.jsonl.before-compact-<时间>.bak`；总结失败就保持原样并报 `compact_failed`，不静默丢历史。
- 长历史换模型：历史里带 `reasoning_content` 时，切到不认这个字段的 provider 会在发请求前统一摘掉，避免严格的上游 400。

## 附件

上传存到 `data/uploads/<id>.<ext>`，模型能拿到什么取决于格式：

| 类型 | 处理 |
|---|---|
| 图片（png / jpeg / webp / gif） | 按 `image_url` 传给支持视觉的模型；一次最多送 4 张，多出来的会明确告诉模型「后 N 张没送」，由它转告用户 |
| TXT / MD / CSV / JSON / 代码等文本 | 直接把文件内容拼进请求（单个超过 200KB 截断并注明），不再走「原文件名.txt」那条错路 |
| PDF | 上传时用 `pdftotext` 转一份 `.txt`；转不出来会说明是扫描件或缺工具 |
| DOCX / XLSX / DOC / XLS 等 | 目前不能可靠提取文字：上传时返回说明、界面 toast 当场讲清，模型侧也被告知「不要假装读过」 |

上传成功与「模型读得到」是两件事：界面上的提示以后者为准。

## MCP

面板「MCP」页维护目录，每个委员勾选自己可用的服务器；每轮把勾选的 stdio 服务器交给内核，常驻进程会复用已建立的连接。

下面是示例配置（在面板的 MCP 页维护，按委员勾选挂载）：

| 名字 | 启动方式 | 工具前缀 |
|---|---|---|
| `memory`（可选） | 自建的记忆服务，给个 node 入口与数据目录 | `mcp__memory__*` |
| `search` | node `mcp/search.mjs`（只读：search / fetch） | `mcp__search__*` |
| `my-workshop` | node `../my-workshop/src/mcp.mjs`；带 `--workshop` | `mcp__my-workshop__*` |
| `my-agent-base` | node `mcp/base.mjs`；带 `--context` | `mcp__my-agent-base__*`（briefing + 文件工具） |
| `persona` | node `mcp/persona.mjs`；带 `--context` | `mcp__persona__*` |
| `machine`（可选） | 自建的本机说明服务，按需挂 | `mcp__machine__*` |

2026-12-09 实测：委员A 能调 `mcp__search__search` 返回标题与 URL；`mcp__my-workshop__list` 返回 5 个程序 / 14 个能力；`memory_context` 命中 2 条。

> 2026-12-09 调整：委员不再挂浏览器 MCP（交互式浏览器是有状态的，属于车间里的一次施工）；`search` 是自研零依赖 MCP，失败时走 17890 代理。旧版本这里写的是 `browser`，已订正。

> 2026-12-09 补实现：`remember` 工具之前只写在文档里、kernel 里并不存在；现在已实现（写 `memory/inbox.jsonl`，同一句去重）。

注意：MVP 把 MCP 配置明文存在 `data/mcp.json`；要放密钥先用环境变量占位，别直接写 token。

## 代码结构

```
server/index.mjs             入口：静态页面 + API 分发 + 种子
server/api.mjs               /api 路由（委员/会话/记忆/MCP/模型/日志）
server/store.mjs             委员、会话、记忆、模型目录的持久化
server/runner.mjs            常驻内核进程复用；回退到一轮一进程；流式转发与 transcript 落盘
server/info.mjs              运行信息与日志
server/mcp-test.mjs          测试 stdio MCP（initialize + tools/list）
server/runtime.mjs           running / children 共享状态
server.mjs                   兼容 shim（转 server/index.mjs）
public/index.html            概览（委员会控制台）
public/member.html           委员页（侧栏 + 对话；设置独立页）
public/settings.html         全局设置
public/assets/shell.css      设计 token + 委员页骨架（唯一 token 来源）
public/assets/ui.css         通用组件：按钮 / 表单 / 卡片 / 徽标 / 弹窗（四页共用）
public/assets/app.css        概览版面（不再定义颜色与控件）；全局设置有自己的 `.settings` 骨架，在 settings-page.css 里
public/assets/api.js         前端公共 API/工具
public/assets/overview.js    概览逻辑
public/assets/member.js      委员页逻辑（SSE 渲染、会话、输入卡、特派）
public/assets/settings.js    全局设置逻辑
kernel/                     我们自己的内核：入口、循环、模型客户端、MCP 客户端、工具、会话、提示词
mcp/search.mjs              委员的检索 MCP（只读：search / fetch）
models.json                 模型目录
run.mjs / run.cmd           命令行入口（转给 kernel/main.mjs）
start.cmd                   面板启动
data/                       委员数据（gitignore）
```

## 内核

`kernel/` 是自己写的：约 2000 行，七个文件，不含任何第三方 agent 框架。

- 模型调用：`kernel/llm.mjs`，直连 OpenAI 兼容端点，自己解析 SSE 与 tool_calls；
- 工具：文件工具在 `kernel/tools.mjs` 实现，但由 `my-agent-base` MCP 暴露；模型能看到的工具完全等于「委员挂了哪些 MCP」；
- MCP：`kernel/mcp.mjs`，子进程 + 换行分帧 JSON-RPC；连接断开自动重连，工具结果超 100KB 落到 `temp/mcp-results/`；
- 会话：`kernel/session.mjs`，一轮一轮追加 JSONL，重开时按原顺序读回；同文件里还有事件行（每步用量、工具调用耗时、工具结果字节数），面板的会话记录里能查到每次的 `usage` 与 `durationMs`；
- 提示词：`persona` MCP 的人格与核心记忆 + `my-agent-base` MCP 的基础段落；`kernel/prompt.mjs` 现在是空壳；
- 循环：`kernel/agent.mjs`，模型 → 工具 → 回填 → 再请求；MCP 并行连接，首 token、MCP 连接、隧道重建与历史压缩都记进事件；
- 不设上限（2026-12-13）：步数、单轮时长、模型空闲超时、MCP 等待、工具结果长度、读文件体积、grep 命中数、附件个数与体积、名字与简介长度——这些都没有内置上限。想收紧就在 `models.json` 里给模型写 `maxSteps` / `timeoutMs`，或给 MCP 写 `timeoutMs`；请求体与上传的内存闸可用 `MY_AGENT_MAX_JSON_MB`（默认 16）、`MY_AGENT_MAX_UPLOAD_MB`（默认 512）调；
- 入口：`kernel/main.mjs`，读委员、组装 MCP、按行吐事件。

早先复制改名的 `@my-agent/*` 包、`profiles/` 与 `scripts/vendor.mjs` 已经不用了，
2026-12-09 已移出项目（当时放在临时目录，后来已清理，不能再从那里回退）。

## 验证

### 2026-12-10 体系优化（逻辑 / 体验 / 视觉）

改动清单：

- **提示词**：新增 `data/preferences.md`（用户级偏好段，对所有委员生效）；派活手册只在挂了 `my-workshop` 时注入并压缩；默认人格改成四段式模板；新委员默认只挂 `memory`+`search`。
- **会话**：没有会话时直接输入会自动建会话（以前按钮是禁用的）；会话列表新的在最上面；标题由 `store.suggestTitle` 从第一句提取（剥命令式前缀、按句末标点切、超 20 字取逗号前），不再粗暴截 24 字。
- **流式收尾**：一轮结束只刷新侧栏和头部，不再重建整个 transcript（以前每轮结束会闪一下，且把已展开的工具步骤全部折回去）。
- **停止**：`stopSession` 按 `sessionId` 精确停，不再盲停「pending 里最后一个」；内核侧也带 `sessionId` 判断。
- **会话菜单**：⋯ 从「输入 rename/clear/delete」改成浮层菜单；改名在侧栏就地输入框，回车保存、Esc 取消。
- **消息**：助手消息底部加时间戳和「复制」。
- **概览**：卡片显示 tagline；统计第四格从「MCP 服务器」改成「今日活跃」；新建委员弹窗可填简介、可选模型；状态点颜色与委员页统一（赭红）。
- **委员设置**：「信息」页改成「概览」键值表（名字/简介/类型/模型/目录/工作区/写根/MCP/技能/会话/创建/最近活跃），改名改简介用内联输入框，不再用 `prompt()`。
- **清理**：`app.css` 删掉旧三栏版面的死样式（225 行 → 113 行）。

实测读数（2026-12-10）：

- 6 个 JS/MJS 文件 `node --check` 全过。
- 面板 `/`、`/member/<id>`、`/member/<id>/settings`、`/settings`、三个 CSS 全 200；`/api/state` 返回 2 个委员（参谋 + 委员A），参谋 tagline「出谋划策 · 日常交流」、MCP `memory+search`。
- 新建委员带 `tagline` + `model` 实测成功（返回 openai/gpt-4o-mini、memory+search），测试委员已删除。
- `suggestTitle` 单测：「请帮我看看这个报错怎么回事」→「看看这个报错怎么回事」；「麻烦你给我讲讲这个项目的结构」→「讲讲这个项目的结构」；「AlphaProof 是什么？后面还有话」→「AlphaProof 是什么」。
- 真实一轮：`MY_AGENT_MEMBER_DIR=…/m-mxgonb00-c001 node run.mjs --json --session-id s-test-1206 "只回复两个字：ok"` → 2.1 秒返回 `final kind=completed text="ok"`，prompt 8547 tokens（含记忆预取 1082 字），随后删掉了这次测试的会话文件。

### 2026-12-10 设计系统统一（四页同源）

原来四个页面是两套皮：概览/全局设置用 `app.css` 自己的 token（`--fg/--line/--accent`），委员页/委员设置用 `shell.css` 的（`--ink/--hair/--blue`），样式各写一份，`.toast` 和 `.modal` 在概览页甚至没有定义（新建委员弹窗是无样式裸层）。

现在统一成三层：

| 层 | 文件 | 管什么 |
|---|---|---|
| token | `shell.css` 的 `:root` | 颜色、圆角、字号、侧栏几何——**唯一来源** |
| 组件 | `ui.css`（新） | `.btn` / `.icon-btn` / `.form` 控件 / `.card` / `.badge` / `.status` / `.modal` / `.empty` / `.table-wrap` |
| 版面 | `app.css`、`settings-page.css`、`shell.css` 其余部分 | 只管各页布局，不再定义颜色和控件 |

引用顺序固定 **shell.css → ui.css → 页面专属**：

```
index.html           shell + ui + app
settings.html        shell + ui + app
member.html          shell            （对话页不用通用控件）
member-settings.html shell + ui + settings-page
```

同时把概览页从「只看有几个委员」改成「指挥部」：新增**最近活动**（跨委员最近 8 条会话，按最后活跃时间排序，相对时间，点击直达该会话）。直达靠 `?session=<sid>`；委员页会把当前会话同步到地址栏，刷新或复制链接都回到同一段对话。

实测（2026-12-10，CDP）：四页 token 同为 `--ink #1f1e1b / --hair #d5cfbc / --blue #a14427`；按钮统一 36px/12px（小号 28/8）；概览卡片 16px 圆角 + `--shadow-card`；`.modal` fixed/z-index 60/遮罩 `rgba(31,30,27,.28)`，弹窗内输入 12px 圆角；MCP 表格 12 个单元格、表头 `--ink-3`、分割线 `--hair-2`；委员页发送键仍为赭红圆形 32px、输入卡 28px 圆角。

### 2026-12-10 侧栏拖拽重做（委员长两次反馈「拖不动」）

第一次只把热区从 8px 加到 14px、画了一条 1px 浅色线——委员长依然说拖不动。第二次改成「就算不 hover 也能看出这里能拖」：

- 分隔线常态就是 **2px、`--hair-3`**（比背景深一档）。
- 分界线中点悬一个 **26px 高的竖杳子**，常态 opacity .55，hover/拖动时变实并转赭红（Notion / IDE 的做法）。
- 热区 14px；拖动中 3px 赭红 + 热区浅色底 + 鼠标旁的宽度标签。
- 双击复位 280px；键盘左右箭头 ±16（Shift ±32）；拖到 240 以下吸到最小 264。
- **委员设置页的左栏也做成可拖**（与委员页共用 `my-agent:side-w`，默认 280；手机端仍隐藏）。

另一个坑（两次踩到）：`.handle::before` 或 `.rail-handle::before` 上带 `transition: width/background-color` 时，`getComputedStyle(el,'::before')` 会返回旧值，看上去像样式没生效；去掉 transition 后读数正常。以后调试伪元素别带 transition。

实测（CDP 9225，Edge 158）：委员页常态 2px 线 + 杳子 opacity 0.55 → 按下 3px `rgb(161,68,39)`、杳子 opacity 1；拖拽 280→330 并保存；设置页 176→216 并保存，双击回 176。


### 2026-12-10 拖拽真正的 bug（第三次反馈后查清）

前两轮都在调「可见性」，但真正的故障是：**pointermove 监听挂在 `.handle` 上，并用 `requestAnimationFrame` 做节流**。页面不可见时 rAF 不执行，`hoverRaf` 变成非 0 后永远清不掉，整段拖拽逻辑直接死锁——表现就是「怎么拖都没反应」。

另外发现验证手段本身不可靠：CDP 的 `Input.dispatchMouseEvent` 在这个后台窗口只派发 `pointermove`、**不派发 `pointerdown`**（页面探针 `down=[]`），所以不能用它证明「用户真实鼠标能拖」。以后验证拖拽用页面内合成 `PointerEvent`，并明确告知用户这只是逻辑验证。

现在的实现（不依赖任何易碎条件）：

- 拖动状态挂在 **document** 的 `pointermove` / `pointerup` 上，不依赖指针捕获是否成功，也不依赖事件恰好落在手柄上。
- 去掉 rAF 节流（改为直接判断）。
- 手柄 20px 热区；侧栏内侧 **28px** 也能起拖；指针靠近时全页 `cursor: col-resize`。
- 头部加 **⇔ 按钮**：点一下在 240 / 280 / 360 三档循环，拖拽失灵也能调宽。

实测：合成 pointerdown + document pointermove → 360px → 380px 生效并保存；⇔ 按钮 280 → 360 → 264 → 360。

2026-12-10 晚，委员长确认能拖之后要求「把那个样式改回去」，并问「为什么左右相对不一样大」。据此收尾：

- 视觉回退：去掉常驻 26px 竖把手和全页 `col-resize` 光标；分隔线回到 **1px `--hair`**，hover 2px `--hair-3`，**只有拖动中**才是 2px 赭红 + 宽度数字。热区 20px 和 document 级监听保留（不影响观感）。
- 宽度统一：原来委员页侧栏默认 280、委员设置页左栏默认 176，是两个独立默认值，所以看起来「左右不一样大」。现在两处共用 `my-agent:side-w` 与 264–420 范围、默认 280、双击复位 280，左栏分隔线也统一成 1px `--hair`。拖任意一页，另一页刷新后同宽。

实测：委员页 280 / 设置页 280；设置页拖动 280→320 保存并双击回 280；委员页合成事件 360→380。

### 早期实测

```sh
node run.mjs "只回复两个字：ok"
node run.mjs --json "只回复两个字：ok"
start.cmd
```

2026-12-02 实测：
- 面板 `/api/state` 返回委员A、委员B，状态 `idle`；统计 `members=2, sessions=0, mcp=3, running=0`；`/`、`/settings`、`/member/<id>`、`/assets/*` 均 200。
- 委员A 第一轮返回「我是中央委员 A，你（委员长）是我的用户。…ok」；第二轮同一会话返回「继续」。
- 面板管理：`/api/info` → Node v26.13.1、profile 19 行、42 个包；MCP 测试 my-workshop → 7 个工具；会话改名/清空/删除、委员改名/导出/销毁、收件箱逐条收下/丢弃均通过。
- 三个 MCP 实际调用：browser doctor → CDP 9225 在线、代理 17890 正常；my-workshop list → 3 个程序/6 个能力；memory_search → 10 条。
- `remember` 写入 inbox：`{type:fact, text:"my-agent 的默认工作区是 C:/agent/workspace。"}`。
- 技能：给委员A 加「技能测试」后发「测试技能」→ 返回 `skill-ok`；模型 provider/model 保存成功；MCP 测试 my-workshop → 7 个工具。
- 写权限：`C:/agent` 成功，`C:/agent/tools` 拒绝。
- 写权限之外的沙箱、会话恢复、MCP 工具调用都按上面实测。

2026-12-06 实测（自己实现的委员页 + 流式）：
- 面板 `/api/state`：`members=3, sessions=3, mcp=3, running=0`；`/`、`/member/<id>`、`/settings` 均 200。
- `POST /api/members/<id>/sessions/<sid>/messages` 带 `accept: text/event-stream` → 200、`content-type: text/event-stream`；事件顺序 `accepted, session, status×2, text, status×2, final, done`。
- 流式一轮问「一句话说你是谁、你的写根在哪」→ 回答「我是中央委员 A … 写根在 C:/agent … ok」；transcript 落两行 `user,assistant`。
- 特派：`POST /dispatch {workspaces:[...]}` → `kind=dispatched`、`workspaces` 记下全部、写根仍是 `C:/agent`；`POST /revert` → `kind=central`、工作区清空。
- 多工作区实测（2026-12-13）：派到两个目录后提示词列出两个工作区与各自前缀（`my-workshop`、`my-workshop-<目录名>`），写工作区被 `WRITE_OUTSIDE` 拒，写 `C:/agent` 通过。
- 技能：「测试技能」→ 返回 `skill-ok`；MCP 测试 my-workshop → 7 个工具；模型 provider/model 保存成功。

## 边界

- 一轮一个进程的旧模式：常驻内核（`--serve`）已落地，每委员一个进程、一轮一个请求；起不来时自动退回「一轮一进程」。
- 「停止」：切换这个会话的取消令牌（常驻模式下不杀进程）；已经产生的文本不会补全，下一轮从已有 transcript 继续。
- 记忆只做到「人格 + 核心记忆 + 收件箱」，还没有自动检索/反思；`remember` 只是写入待确认的收件箱。
- MCP 已接 memory/search/my-workshop 并实测；配置仍明文存 `data/mcp.json`，密钥用环境变量占位。
- 特派功能已用真实车间（两个示例车间）跑过：run 落在 `<车间>/.my-workshop/runs/`。
- 启动不依赖 dsh：面板与内核都只依赖本机 Node。
