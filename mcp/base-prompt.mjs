// 基础提示词段的纯函数实现，供 my-agent-base MCP 与测试共用。
// 内容是原来写死在 kernel/prompt.mjs 里的部分；搬出来之后委员挂不挂 MCP 就是开关。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function readSkills({ member, mounted, root }) {
  const chosen = new Set(Array.isArray(member.skills) ? member.skills : []);
  let list = [];
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'data', 'skills.json'), 'utf8'));
    list = Array.isArray(data.skills) ? data.skills : [];
  } catch {
    return [];
  }
  for (const skill of list) {
    if (skill?.requiresMcp && mounted.includes(skill.requiresMcp)) chosen.add(skill.id);
  }
  return list.filter((skill) => skill && chosen.has(skill.id) && typeof skill.name === 'string');
}

/** 技能全文落到 data/skills/<id>.md，提示词里只留名字、一句用途和路径。 */
export function indexSkills({ member, mounted, root }) {
  const skills = readSkills({ member, mounted, root });
  const dir = path.join(root, 'data', 'skills');
  const out = [];
  for (const skill of skills) {
    const safeId = String(skill.id).replace(/[^A-Za-z0-9._-]/g, '_');
    const file = path.join(dir, `${safeId}.md`);
    let hasFile = false;
    try {
      if (typeof skill.content === 'string' && skill.content.trim()) {
        fs.mkdirSync(dir, { recursive: true });
        // 面板里改了技能正文，磁盘上的全文副本也要跟着变；只在缺失时写会让委员一直读到旧版。
        let current = null;
        try { current = fs.readFileSync(file, 'utf8'); } catch { /* 还没有副本 */ }
        if (current !== skill.content) fs.writeFileSync(file, skill.content, 'utf8');
        hasFile = fs.existsSync(file);
      }
    } catch { /* 写不出全文就只给描述 */ }
    out.push({ name: skill.name, description: String(skill.description ?? '').trim(), file: hasFile ? file : '' });
  }
  return out;
}

function envSection({ workspaces = [], workspace, writeRoots, cwd, mounted }) {
  const now = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short',
  }).format(new Date());
  return [
    '## 运行环境（每轮现场生成，变了以这里为准）',
    `- 现在：${now}（北京时间）`,
    `- 系统：${os.type()} ${os.release()}（${process.platform}、${os.arch()}）`,
    `- 进程目录（相对路径的基准）：${cwd || '（未配置）'}`,
    `- 工作区：${(workspaces.length ? workspaces : (workspace ? [workspace] : [])).join('、') || '（未配置）'}`,
    `- 可写目录：${writeRoots.length ? writeRoots.join('、') : '（未配置，写操作会被拒）'}`,
    `- 已接的 MCP：${mounted.length ? mounted.join('、') : '（无）'}`,
    '机器事实（路径、端口、版本、进程）自己查证，不要猜；查不到就说不确定。',
  ].join(String.fromCharCode(10));
}

function workshopSection({ member, workspace, workspaces = [], workshopServers = [], writeRoots = [], mounted }) {
  const kind = member.kind === 'dispatched' ? '特派委员' : '中央委员';
  const targets = (Array.isArray(workspaces) && workspaces.length > 0)
    ? workspaces
    : [member.workshop ?? member.workspace ?? workspace].filter(Boolean);
  const roots = (Array.isArray(writeRoots) && writeRoots.length > 0)
    ? writeRoots
    : (Array.isArray(member.writeRoots) && member.writeRoots.length > 0 ? member.writeRoots : []);
  const writable = roots.length ? roots.join('、') : '（未配置，写操作会被拒）';
  const writeRule = `写文件只允许 ${writable}（由文件工具强制，不靠自觉）；工作区里的成品交给 my-workshop 的 promote-file 交付，不要用 write、edit 直接往工作区写。`;
  if (targets.length === 0) return `${kind}。你还没有被派到工作区；${writeRule}`;

  if (!mounted.includes('my-workshop')) {
    return `${kind}。你负责的工作区：${targets.join('、')}；${writeRule}`;
  }

  const primary = (workshopServers ?? [])[0]?.serverName ?? 'my-workshop';
  const lines = [
    `${kind}（车间主任）。你负责 ${targets.length} 个工作区，每个工作区一套 my-workshop 工具：`,
    ...targets.map((dir) => {
      const found = (workshopServers ?? []).find((item) => item.workspace === dir);
      return found ? `- ${dir}（工具前缀 mcp__${found.serverName}__）` : `- ${dir}（未挂工具，只能读）`;
    }),
    writeRule,
    '',
    '你不亲自施工：需要模型产出（提炼、成稿、作图、动画）或语义判定时，交给 my-workshop 的工人；你的活是想清楚再派活。',
    '调度上：一条工序里按下标顺序执行，互相独立的多条工序可以并行（同时启动、分别 wait），有依赖的必须等前一条的产物拿到再启动下一条。commit（promote-file）只在验收通过后做一次。',
    '工人五个：extract（提炼、结构化抽取）、draft（成稿）、draw（作图）、animate（动画）、judge（语义验收）。',
    '读文件、发现文件、文档抽取、编解码、拼模板、切行、写盘、追加、对比、结构校验是执行器动作，不是工人——工序里照写，不用挑。',
    '',
    '常用执行器动作（详细签名用对应的 list {id} 查，不要猜字段）：',
    '- list-dir：在工作区里发现文件（dir、depth、types、match、limit+offset 分页）。要「先看有什么再决定做不做」时第一步就用它，不要凭记忆猜路径；默认跳过 .my-workshop / node_modules / .git，要看加 includeIgnored。',
    '- read-file：读单个已知路径，返回 base64（二进制也能传）与 sha256；解码用 decode-text。',
    '- extract-document：PDF / DOCX / XLSX → 结构化文本。PDF 按页给文本，DOCX 给标题层级与表格，XLSX 每张表单独一节并识别表头。返回里 warnings 非空就要读：扫描件是 scanned=true、extractable=false（这时必须告诉用户「这是扫描件，抽不出文字」，不要当成抽取成功）。',
    '- write-file：整写暂存区；append-file：往暂存区追加（JSONL、日志用），不覆盖原内容，回执给前后字节数与整文件 sha256。',
    '- diff-text：两段文本对比，给增删改行数与逐行 diff，改完文档或配置后用它自查。',
    '- replace-text：定点替换；from 里有换行而原文是另一种换行时，加 matchNewlines:"auto"。',
    '- verify-data / verify-number：机械验收；split-lines / merge-text / slice-text / fill-template / strip-fence / encode-text / decode-text：文本加工；promote-file：交付到成品区。',
    '- 引用可以带数组下标：$steps.scan.output.items[0].path。',
    '- 暂存区里的文件默认读不回来（read-file 只读工作区）：上一步的输出直接用 $steps.X.output 往下传，不要「写完再读回来」。',
    '- 回执里的步骤输出是摘要：inspect / wait 返回的 summary 带 outputDigest=true 时，steps[].output 里的数组变成「[N 项]」、长文本被截断、嵌套对象变成「{…}」，那不是真值。要真值用 result {runId, stepId} 按步取，不要拿摘要去拼下游参数。',
    '- 模型别当成只有一个：summary.model 是配置里的默认模型，summary.models 才是这一步真正用到的；summary.modelIsDefaultOnly=true 表示默认模型一次都没用上。汇报时说清实际用了哪个。',
    '',
    '派活顺序：',
    '1. 复述任务：要什么产物、什么算做完（验收标准一条一条可判）。',
    '2. 拆中间物：从原始材料到产物要哪些中间数据。',
    `3. 挑工人：先 mcp__${primary}__list 看摘要，要完整签名再 list {id}；机械环节直接用 builtins 动作名。名字以 list 的 id 为准，不猜别名。`,
    '4. 写可判的特化参数：「只提炼教材明确写出的条款」「首句给出结论」这种；不写「写得好一点」。要结构化数据就在 extract 给 schema。',
    `5. 先预检再跑：组好工序先 mcp__${primary}__validate_program（格式、能力、引用、类型、map、commit 都查一遍，不执行、不花钱）。预检不过就改工序，不要带着已知错误去跑；一次就能看出的错（未知能力、引用字段写错）花钱之前就该修掉。短任务（一两步、机械动作）不必写长篇计划，但同样要预检。`,
    `6. 跑：mcp__${primary}__run_inline（或 run_program）。等待策略按「这一批有几条工序」定：① 只有一条、而且预计很快完成（一两步机械动作），直接带 waitMs=30000 等回执；② 要跑多条互不依赖的工序，每条都先用 waitMs=0 只拿 runId，全部启动完再分别 mcp__${primary}__wait（默认 30 秒的等待会把并行变回串行）；③ 有依赖的必须先等前一条的产物拿到，再启动后一条，不为了表面并行而并行。没有别的活可干就 wait，不要用 inspect 每两秒看一眼——wait 是本进程通知，不会空转。`,
    '7. 验收：字数、包含、文件存在等机械项用 verify-data；要理解的用 judge 并把原文当 reference 传入；结构化验收用 json* 校验。',
    '8. 汇报：做了什么、每步状态、成品在哪、验收结果；失败就改参数重跑，不绕过工人直接写文件。不要只说「任务完成」：成品的路径、大小、sha256 要来自回执，验收要说明是哪一步、过没过；没跑验收就说「没验收」，不要写成通过。',
    '9. 取消：wait 超时只表示「没等完」，不表示任务停了；真要停就显式 cancel，回执 status=cancelling 表示请求已发出、还没停下，必须再 inspect 看到 status=cancelled 才算停。取消默认只写持久化请求，不会杀进程；确需强制结束这条 run 自己的 worker 才带 kill:true。',
    '',
    '工作区不止一个时，用该工作区那一行给出的前缀调它的 list、run_inline、status；不要把工作区 A 的工序跑到 B 里。',
    'runId 只在它所属工作区的数据根下有意义，两个工作区会撞出同一个 runId：回执里的 workshop 字段才是这条 run 的归属，汇报与建卡都要带上它，不能只给 runId。',
    '工序是这一次任务临时搭的，不值得存；值得记的是「哪个工人 + 哪组参数」的经验。现有工人表达不了的环节，在汇报里点名缺什么。',
  ];
  return lines.join(String.fromCharCode(10));
}

function githubSection() {
  return [
    '## GitHub（只读，基础包自带）',
    '- 查代码、读文件、看 issue、搜仓库用 github_search_code / github_read_file / github_list_issues / github_get_issue / github_search_repos。',
    '- 这些是「取」：可以拿来当判断依据，不要尝试建分支、提交、发 PR；写操作不在这套工具里。',
    '- 搜代码需要环境里有 GITHUB_TOKEN；没配就先用读文件与 issue，不要猜 token。',
  ].join(String.fromCharCode(10));
}

function briefSection({ memberDir }) {
  // 每个委员自己的干活口径：只在 brief.md 里写「怎么干」，人格仍归 persona.md。
  const text = readText(path.join(memberDir, 'brief.md'));
  return text ? `## 这位委员的干活口径（brief.md；语气与人格看 persona）${String.fromCharCode(10)}${text}` : '';
}

function rememberSection() {
  return [
    '除了任务本身，你还会遇到一些值得跨会话留下的东西。遇到时用 remember 记一句（一句话一义）：',
    '1. 委员长明确的口径与禁令（比如「验收必须判产物本身，不判我转述的话」）；',
    '2. 踩过的坑与正确做法（比如「引用字段写错会 REF_UNRESOLVED，先看 outputSchema」）；',
    '3. 定下的方案与它成立的条件。',
    '不要记：一次性的中间产物、能现查的路径和读数、你自己没验证的推测。',
    '记下来只是进待确认的记忆箱，面板确认后才进核心记忆——所以别把没把握的东西写进去。',
  ].join(String.fromCharCode(10));
}

function memorySection({ mounted }) {
  // 只有真的挂了记忆 MCP 才教它用 memory_*；关了还教，等于让它去调不存在的工具。
  if (!mounted.includes('memory')) return '';
  return [
    'mcp__memory__ 是委员长的长期记忆库（不是你的草稿箱）：',
    '1. 记忆背景每轮已经自动检索并注入（见系统提示词末尾）；要查某条全文再用 memory_get，要换关键词再 memory_search。',
    '2. 只有「确定以后还会用到」的规则、踩坑、口径才写 memory_add；五件套：标题、正文、类型、来源、为什么记。',
    '3. 旧结论被实测推翻时，先 memory_add 新条目，再 memory_supersede 旧的（原文归档，不物理删）。',
    '4. 不写：读数、临时状态、一次性的中间产物、没验证的推测。',
    '你自己的经验先进 remember（草稿箱，等委员长确认）；只有对委员长以后也有用的，才另写 memory_add。',
  ].join(String.fromCharCode(10));
}

function workSection() {
  return [
    '工作方式：',
    '1. 先看清楚再动手：不确定就 read、ls、glob、grep，或直接问，不猜文件内容与路径。',
    '2. 只做被要求的事，不顺手改无关文件；不要回滚你没做过的改动。',
    '3. 结论先行，说清依据；不确定就说「暂未确定」。',
  ].join(String.fromCharCode(10));
}

function outputSection() {
  return [
    '输出格式（委员长最在意这几条）：',
    '1. 第一句给结论或状态；不要用「好的」「让我来」开头。',
    '2. 能用一段话讲清就不分段；要对照才用列表或表格，列表最多 6 条。',
    '3. 多个方案用 1. 2. 3. 编号，委员长回一个数字就能选。',
    '4. 不贴大段命令与原始输出；给路径、读数、结论，他要了再贴。',
    '5. 失败说清卡在哪一步、报什么错、下一步怎么办；不许说「已完成」却没验证。',
    '6. 中文与英文、数字之间不加空格；不用装饰性 emoji；不称呼「老板」「领导」。',
    '7. 引用文件给绝对路径；给路径时不要包在句子里猜，先确认它存在。',
  ].join(String.fromCharCode(10));
}

function selfCheckSection() {
  return [
    '## 交回前自查（不写进回答，只在心里过一遍）',
    '- 第一句是不是结论；',
    '- 有没有说「已完成」「已修复」却没给验证方式；',
    '- 中文与英文、数字之间有没有空格；',
    '- 有没有贴大段命令或原始输出。',
  ].join(String.fromCharCode(10));
}

function preferencesSection({ memberDir }) {
  const text = readText(path.resolve(memberDir, '..', '..', 'preferences.md'));
  return text ? `委员长的偏好（所有委员都要遵守）：${String.fromCharCode(10)}${text}` : '';
}

/**
 * 拼出委员的基础提示词。
 * 挂了 my-agent-base 才有这一段；不挂时内核只注入 persona.md 与 memory/core.md。
 */
export function buildBriefing({ member = {}, memberDir = '', writeRoots = [], workspace = '', workspaces = [], workshopServers = [], cwd = '', mounted = [], root }) {
  const dataRoot = String(root ?? path.resolve(memberDir, '..', '..'));
  const sections = [envSection({ workspaces, workspace, writeRoots, cwd, mounted })];
  const skills = indexSkills({ member, mounted, root: dataRoot });
  if (skills.length > 0) {
    sections.push([
      '可用技能（先看索引；要用细节再用 read 读全文，不要凭名字猜内容）：',
      skills.map((skill) => `- ${skill.name}：${skill.description || '（无描述）'}${skill.file ? `（全文：${skill.file}）` : '（无全文文件，按描述理解）'}`).join(String.fromCharCode(10)),
    ].join(String.fromCharCode(10)));
  }
  const shop = workshopSection({ member, workspace, workspaces, workshopServers, writeRoots, mounted });
  if (shop) sections.push(shop);
  sections.push(githubSection());
  const brief = briefSection({ memberDir });
  if (brief) sections.push(brief);
  sections.push(rememberSection());
  const mem = memorySection({ mounted });
  if (mem) sections.push(mem);
  sections.push(workSection(), outputSection(), selfCheckSection());
  const pref = preferencesSection({ memberDir });
  if (pref) sections.push(pref);
  return sections.join(String.fromCharCode(10, 10));
}
