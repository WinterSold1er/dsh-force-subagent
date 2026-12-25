# dsh-force-subagent

用 `/using-agent-team` 命令或宿主「开启智能体团队协作」开关按会话开启"强制委派"提示的 DSH 宿主插件，零依赖、无构建（纯 ESM）。

## 行为

插件在 `apply` 里向 `systemPrompt` 注册一个 section（`force-subagent:agent-team`，order 57），并注册 `/using-agent-team` 命令。命令每次执行都向模型投递一条 `source.kind = 'force-subagent'` 的 notice：带 `<task>` 走 `agent.steer`（空闲起一轮、运行中下一步送达），`on` / 裸命令 / `off` 走 `agent.inject`（不唤醒）；会话中途输入立即生效。

| 输入 | 行为 |
| :--- | :--- |
| `/using-agent-team`、`on` | 立即开启本会话提醒（有 Team 服务时同步写回按钮状态），之后每轮都注入强制委派提示，持续到 `off`；命令自身投递一条开启提醒。 |
| `/using-agent-team <task>` | 立即开启并下达任务（同样同步写回按钮状态）：投递一条含任务原文的提醒，此后每轮注入的提示尾部持续带上该任务（原文只去首尾空白），直到 `off`。 |
| `/using-agent-team off` | 关闭本会话提醒（`text` 返回 `''`），并投递一条关闭提醒；有 Team 服务时同步写回按钮状态。 |
| 未执行过命令的会话 | 不注入（`text` 返回 `''`）。 |

### 与宿主「开启智能体团队协作」开关双向绑定

- **统一开关来源**：DSH 0.4+ 的会话有 `agentTeam` 投影（`{ enabled, tasks, ... }`，宿主「开启智能体团队协作」按钮通过 `agentTeams.setEnabled` 写入 `team/mode` 事件并刷新投影）。有该投影时插件一切开关读取——section 文本、`tools/pre-execute` 各门禁、子代理路由注入、`self_work_intent` / `dispatch_judgement`——都以投影 `enabled` 为准：**按钮关即插件关**，即使历史 `command/run` 为 on。唯一例外是下条的窄兼容回退。
- **命令写回按钮**：`/using-agent-team` 命令 handler 在宿主提供 `agentTeams.setEnabled` 时，先对根会话调用 `setEnabled(root, state.enabled, signal)` 同步写回 Team mode，成功后才按原逻辑投递 notice 并返回 success；非根会话返回 error（不投递、不调用 `setEnabled`），同步失败返回 error（不投递、不抛异常，可重试）。没有 `agentTeams` / `setEnabled` 的旧宿主跳过同步，保持旧的 `command/run` 语义。
- **旧宿主兼容**：没有 `agentTeam` 投影（无 `sessionProjections` 服务、未注册该投影、或 `enabled` 不是 boolean）时，开关判定完全回退到 `/using-agent-team` 的 `command/run` 事件（`parseCommandInput` 取最后一条命令），行为不变。投影读取失败按 ctx warn-once 后同样回退，不阻塞提示、门禁与路由。
- **task 保留与按钮 off→on**：有投影且 `enabled=true` 时，历史命令下达的 task 仅当最后一次 `/using-agent-team <task>` 的 `command/run` 事件之后没有 `team/mode {enabled:false}` 才保留；按钮 off→on 不会复活旧任务，事件不可读时保守不带 task。
- **存量会话兼容回退**：历史仅执行过 `/using-agent-team`、从未使用过 Team 开关 / 任务板的会话（会话中完全不存在 `team/mode` 与 `team/task` 事件），即使 DSH 0.4 投影因无 `team/mode` 事件而投影 `enabled:false`，只要旧 `command/run` 为 enabled（含带 task），插件按兼容回退保持原状态（section / 门禁 / 路由注入照旧开启，task 保留）。新会话（无 `command/run`）仍为关闭。事件读不到时保守不回退。
- **升级注意**：一旦会话使用过 Team 开关或任务板——出现过任意 `team/mode` 或 `team/task` 事件（包括按钮关写的 `team/mode {enabled:false}`）——即不再回退，严格以 Team 投影为准：按钮关即插件关。用按钮与 `/using-agent-team` 统一开关后，两者经 `setEnabled` 写回与投影读取双向同步。

### 委派提示与门禁

- **按会话自适应，不静态假设工具存在**：提示词按当前会话实际可见的委派工具分三档——team 档（探测到看板 `team_task_create`，用 `team_task_create` 拆解登记）、standard 档（没有看板但有 `subagent` / `subagent_fork`，用 `todo_write` 登记后单轮并行 `subagent` 派成员）、无委派能力档（连 `subagent` / `subagent_fork` 都探测不到：直说没有委派能力、直接执行，不教不存在的工具）。rc.2 默认 standard；在会话里打开 Team 开关后 `team_task_*` 可见，才进入 team 档。
- **只点名当前存在的工具**：注入文案与提醒只说该档位真实可用的名字；`spawn_teammate`、`interrupt_agent`、`subagent_role`、`close_subagent` 这类已删除或未注册的名字不会成为当前档位的行动指令。
- **只提醒、不阻断**：`tools/pre-execute` 从不返回 `deny`；命中判据只投递一条前缀 `[team-gate]` 的提醒，随后 `return next()` 照常执行。Lead 门禁按段（每条真人消息之后）分**派发前 / 派发后**两个阶段分别计数：首次命中受门禁工具立即提醒，之后每累计 3 次受门禁工具调用再提醒一次（即该段该阶段第 1、4、7、10… 次）；用户中途插话（新的用户消息）或新 turn 开始自动重置计数；已派发后 `read` / `grep` / `glob` 仍豁免且不计数。提醒文案包含当前是本段第 N 次受门禁调用。
- **Lead 编排型自查 `self_work_intent`**：Lead 专用工具 `self_work_intent({ reason })`（`reason` 必填非空），语义是「编排型自查声明」。配套的新委派决策规则（【先判断】有序步骤）：**调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询类任务必须拆成子任务派发 subagents，Lead 不先自行调研、也不得调用本工具**；非调研类任务（实现、修改、配置、部署、修复等）只有在「先做少量定向自查能显著帮助拆分与编排」时才允许先做**最小范围自查**（不顺手完成实现），自查后立即派发；调用本工具前需按上述步骤逐项判断，并把任务类型、缺少的编排信息、自查范围与自查后的拆分派发方案写进 `reason`。Lead 按【先判断】三步逐项判断后、在调用任何其他工具之前，必须调用 Lead 专用工具 `dispatch_judgement({ task_type, path, reason })` 声明【先判断】的结果与理由（任务类型 + 选择的路径 + 为什么）；该工具调用按宿主内建工具调用 UI 呈现（宿主 ui-tool 的通用工具调用行 GenericToolCard 原样渲染 `dispatch_judgement`，插件不注册任何自定义 toolview / 不自定义工具行），不要写成可见回复正文的纯文本，也不要只写在内部思考里；该要求至少出现在系统提示的 `leadNudge` 与 `[team-gate]` 提醒的 `leadGateReminder` 中（`/using-agent-team` notice 同步提示）。这是提示层软要求：插件不做 HTTP/API 层强制校验、也不阻断其是否调用，门禁仍只提醒、工具照常执行，不构成硬性保证；`dispatch_judgement` 在 `ORCHESTRATION_TOOLS` 编排豁免集合中，调用本身不触发 `[team-gate]` 提醒、不消耗受门禁计数、不算 Lead 亲自下场，也不关闭本段提醒（关闭提醒仍只由 `self_work_intent` 负责，当路径为「先做最小范围调研再派发」时按原规则另行调用）；`delegationTier === 'none'`（无委派工具）时不出现该工具提示（直接执行）。`dispatch_judgement` 与 `self_work_intent` 共用同一 `ctx.tools.register` 注册块：`tools` 服务 / `register` 缺失时静默降级，两个工具都不注册且提示 / notice 文案不点名 `dispatch_judgement`，不保留公屏纯文本兜底；`register` 抛错时只 warn 一次。`dispatch_judgement` 的 `execute` 校验三个字段非空（空 → `ok:false`）、仅 Lead 可用（成员 / 非 Agent-Team 会话被拒 `ok:false`）、永不抛错，成功返回 `ok:true` 含三字段的记录文案。`self_work_intent` 调用成功后关闭当前段的 `[team-gate]` 提醒（`dispatch_judgement` 调用成功不关闭提醒），下一条真人消息或新一轮开始后自动恢复。状态为内存态（`WeakMap`，不落盘，宿主重启 / 插件重载后恢复默认提醒）；工具调用本身留在会话记录中供用户查看，且工具自身调用不触发门禁；成员或未开启 Agent-Team 的会话调用被拒（返回 `ok: false`）；schema / execute 的拒绝分支不受本次政策更新影响。
- **「已完成成员」门禁只在 team 档运行**：判定先看向板能力（`caps.board`，即本会话探测到 `team_task_create`）。standard 档（rc.2 默认、Team 开关 OFF）没有看板、也没有「成员名下任务全部 completed」这个判据，整条停用，纪律由注入文案承担；team 档下向已完成成员 `send_message`、或把它 claim / reassign 成任务 owner，会投递一条 `[team-gate] TEAM_MEMBER_FINISHED:` 提醒（仍放行）。
- **命令 notice 也按档位给结论**：`/using-agent-team` 的 notice 不是统一文案，按能力探测分三态——**未确认档（中性）**：命令是本会话第一个动作（还没有任何一轮提示注入或门禁先于它运行），或探测失败只拿到安全默认 → 只说「本会话的真实工具面尚未确认……以本轮系统提示的 Agent-Team 段为准」，既不承诺能委派、也不断言没有委派工具；**非 `none` 档（正面，team / standard）**：`capabilitiesFromNames` 探测到非空的真实工具名集合、确认有看板或 `subagent` / `subagent_fork` → 要求 Lead 只做架构与调度、实现与测试必须委派；**`none` 档（否定）**：探测成功但连 `subagent` 都探测不到 → 明说「本会话未检测到委派工具，强制委派提示不生效」。三档流程细节由每轮注入的提示承担。
- **以找问题为主旨的排查 / 审计 / 诊断任务的提示词规则（已落地，逐成员粒度）**：当 Lead 的主要任务本身就是找问题、排查 bug、根因定位、审计或诊断（而非实现任务开工前的勘察 / 摸底），每轮注入的提示明确要求**按「子代理是否动手」二分**——只有**纯「瞪眼」分析型子代理**（只读代码 / 看 diff / 纯推理，不跑命令、不复现、不改文件）才命名 `reviewer` 家族（`reviewer` / `reviewer-1` / `reviewer-2` / `audit-reviewer` 等）走「审查代码模型」；**实操型子代理**（跑命令、复现、抓日志、跑测试、连服务调试、改代码）用普通命名（`worker-1` / `debugger` / `investigator` 等）走默认成员 / 子代理模型，**严禁整支队伍统一命名 `reviewer`**；子任务按模块 / 检查维度 / 范围（`read_scopes`）互斥扇出，取证纪律：纯分析不跑命令、不复现、不改代码，实操可跑命令 / 复现 / 抓日志但不擅自改业务代码。该排查类指引已经写入每轮注入的提示与门禁（`index.js` 的 `leadNudge`、`memberNudge`（nested 档）、`leadClause`、`leadGateReminder` 均已落地）：`leadNudge` 写明「开发类任务中审查代码的成员 / 子代理建议命名为 reviewer（如 name: "reviewer"）；只有纯"瞪眼"分析型的子代理（只读代码、看 diff、纯推理找问题，不跑命令、不复现、不改文件）才命名为 reviewer / reviewer-1 / *-reviewer 以分配审查代码模型；要跑命令、复现、抓日志、跑测试、连服务调试或改代码的实操型排查，以及实现任务开工前的勘察 / 摸底，一律用普通命名（worker-1、debugger、investigator 等）走预设成员 / 子代理模型；严禁把整支队伍统一命名 reviewer。无 name 的 workflow 等纯分析型任务以「代码审查:」「代码审计:」这类明确的分析型前缀命名 label。」；`memberNudge` 的 nested 档写明「判断标准逐成员适用：只有纯"瞪眼"分析型的下级子代理（只读代码推理，不跑命令、不复现、不改文件）才设为审查员（name 用 reviewer / reviewer-1 / *-reviewer）；要跑命令、复现、抓日志、跑测试、连服务调试或改代码的实操型子代理用普通命名走预设模型，不得命名 reviewer；实现任务开工前的勘察 / 摸底子代理同样用普通命名走预设模型，不得命名 reviewer；」；`leadClause` 的非 none 档写明「你是 Lead：只做架构、拆解、调度、仲裁与最终验收；实现与测试（以及找问题 / 排查类工作）必须委派——只有纯"瞪眼"分析型的排查子代理（只读代码推理，不跑命令、不复现、不改文件）才命名为 reviewer（如 name: "reviewer" / "reviewer-1"）以分配审查代码模型；要动手的实操型排查用普通命名走预设成员 / 子代理模型，实现任务开工前的勘察 / 摸底同样走预设模型（本会话真实可用的委派工具见系统提示的 Agent-Team 段）。」；`leadGateReminder` 已派发（dispatched）档的放行提醒正文写明「[team-gate] 提醒：本轮已派发成员，但你仍在亲自执行${category}「${tool}」，本段第 ${count} 次受门禁调用——派发不等于放手：实现、排查与执行必须由成员完成（只有纯"瞪眼"分析型排查子代理命名为 reviewer 走审查代码模型；要跑命令、复现、抓日志、跑测试、改代码的实操型排查与开工前勘察 / 摸底走预设成员 / 子代理模型），Lead 只做拆分、派发、合并与校验。本次调用已放行；${cadence}，用户插话后或新的 turn 开始后会再提醒一次。${judgementInstruction}${optOutHint}」（模板占位原样保留：`${category}` / `${tool}` / `${count}` 为运行时代入的工具归类名、工具名与本段第 N 次受门禁调用计数；`${cadence}` 定义为「首次命中立即提醒，之后每累计 ${GATE_REMIND_EVERY} 次受门禁调用会再提醒一次」，其中 `GATE_REMIND_EVERY` 当前为 3；`${judgementInstruction}` 仅在具备委派工具且两 Lead 工具已注册成功（`optOutReady`）时追加 `dispatch_judgement` 声明【先判断】结果与理由的句子，`none` 档或未就绪时为空串；`${optOutHint}` 仅在 `self_work_intent` 注册成功时追加关闭提示，内容按 Lead 委派政策更新（编排型自查声明，见上条）转述为：调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询类任务必须派发 subagents、不得调用 `self_work_intent`；非调研类任务仅在少量定向自查显著帮助拆分与编排时才可先做最小范围自查，调用前按【先判断】步骤逐项判断并把结论写进 `reason`，成功后本段提醒关闭（下一条真人消息或新 turn 自动恢复）；`optOutReady` 为 false 时文案不出现该工具名（其中 `SELF_WORK_TOOL` 为 `self_work_intent`）。以上 `leadNudge` / `memberNudge` / `leadClause` / `leadGateReminder` 提醒正文引语逐字取自 `index.js` 现行实现（逐成员粒度）的对应字符串；`${optOutHint}` 关闭提示为按新政策（编排型自查声明）的准确转述，最终逐字措辞以 `index.js` 对应字符串为准。此前「整支队伍统一命名 reviewer」的全队口径已废弃，替换为上述逐成员二分口径（label 教学同时去掉「问题排查:」前缀——该前缀不携带「是否动手」信息，只保留「代码审查:」「代码审计:」这类分析型前缀）。实现任务开工前的勘察 / 摸底（先摸清结构、定位相关文件、理解现有实现）仍走预设的成员 / 子代理模型，不得把勘察误判为排查流。
- **监控面是「除编排动作外的全部工具」**：`subagent` / `subagent_fork` / `workflow` / `send_message` / `wait_agent` / `list_agents` / `interrupt_agent` / `todo_write` / `ask_user_question` / `skill` / `job_*` / 探测到的 `team_task_*` 放行不提醒；Lead 专用 `self_work_intent`（编排型自查声明、显式关闭本段提醒，见上）与 `dispatch_judgement`（【先判断】声明、不关闭本段提醒，见上）同样在豁免之列，调用它们本身不触发提醒、不消耗受门禁计数；其余工具（含 `mcp__*`、未枚举的插件工具）一律按 Lead 亲自下场提醒，不再维护易漂移的白名单。
- **派发过一次不等于整轮免检**：只有 `read` / `grep` / `glob` 在本轮已派发时静默（作为校验产物的豁免，且不计数）；`write` / `edit` / `bash` / `run_code` 等即使本轮已派发过，在派发后（本段）再命中仍会提醒。派发前与派发后各独立计数、各自按「第 1、4、7… 次」节奏提醒（见上「只提醒、不阻断」）；插话后该段重新计数，新的 turn 开始后重新计数。
- **命令与 Team 开关双向绑定**：`/using-agent-team on|off|<task>` 的解析沿用 `parseCommandInput`；有 `agentTeam` 投影时开关以投影 `enabled` 为准且命令 handler 调 `agentTeams.setEnabled(root, enabled, signal)` 写回（仅根会话可切换），无投影旧宿主回退最后一条 `command/run` 事件；从未出现 `team/mode` 与 `team/task` 事件的存量会话在投影 `enabled:false` 时按兼容回退保留旧 `command/run` 状态；成员会话的开关从 Lead 会话回溯。
- **fail-open**：判定依据读不到（无 session、事件不可读、找不到 `turn/start`）时放行并只 warn 一次，不卡死宿主、不刷日志。
- **teammate**：已开启会话的成员注入成员版提醒——nested 成员的第一个业务工具调用必须委派，flat 成员自己执行并在完成后交回 Lead；flat 不因模式放宽 Lead 侧提醒。

详细兼容矩阵（rc.2 破坏性变更、门禁逐项、排查与验证命令）见 [docs/rc2-compat.md](docs/rc2-compat.md)；设计目标见 [docs/rc2-flat-mode-design.md](docs/rc2-flat-mode-design.md)。

## 两种模式（`mode`）

`mode` 取值 `'nested'`（默认）| `'flat'`，在插件设置里切换；非法值按 `'nested'` 处理。

- `nested`：现状——Lead 派成员，成员必须再派 subagent 干活。
- `flat`：成员不派子代理、成员自己执行；Lead 每收到一条成员消息先判定该成员本次任务是否完成，完成即软踢出：当前会话有 `interrupt_agent` 时用它中断该成员（Team 开关同时打开时再用 `team_task_update` 关闭任务），没有该工具时以 `send_message` 交回结果、此后不再唤醒该成员；之后不再 `send_message`、不再复用该成员。
- 宿主（rc.1 / rc.2）没有删除成员的 API，flat 的「踢出」是软踢出（中断当前 turn 或交回后不再唤醒），委派记录仍然存在。
- flat 不放宽 Lead 提醒：Lead 自己的取证类、实现类与执行类工具同样按上文《行为》的判据投递提醒后放行；成员自己执行这些工具不受该提醒约束。

## 子代理模型路由（默认 deepseek-v4.1-flash，可配置）

`/using-agent-team` 或宿主「开启智能体团队协作」按钮开启的会话里，插件在 `apply` 中包裹 `ctx.subagents.startActivation`：开启态下所有**本地 in-process 子代理**（teammate、普通 `subagent`、`subagent_fork`、`workflow`）的 `request.agentOptions` 都强制为默认路由 `provider = 'dsh-opencode-go'`、`model = 'deepseek-v4.1-flash'`；该默认值可由插件 Config 的 `member` / `subagent` 字段分别覆盖，`enabled: false` 时完全透传（不注入、不删 `reasoningEffort`）。子代理不再继承 Lead 的 LLM 路由。**本插件是默认路由的唯一来源，不依赖 `dsh-plugin-subagent-director` 提供任何模型默认值。**

插件 Config（`index.js` 的 `export const Config`，根节点 `.volatile()`）：

| Config 字段 | 默认值 | 行为 |
| :--- | :--- | :--- |
| `enabled` | `true`（bool） | `false` = 完全透传：不注入 `agentOptions`，也不删 `reasoningEffort`。 |
| `mode` | `'nested'` | `'flat'` = 只用成员、成员不派子代理，Lead 收到成员消息判定完成后软踢出（有 `interrupt_agent` 才中断，否则交回后不再唤醒；软踢出 ≠ 删除）；非法值按 nested 处理并 warn 一次。 |
| `member.provider` / `member.model` | `dsh-opencode-go` / `deepseek-v4.1-flash` | 命中成员判别的子代理用这条路由；flat 模式下成员不派子代理，该路由不生效。 |
| `subagent.provider` / `subagent.model` | `dsh-opencode-go` / `deepseek-v4.1-flash` | 未命中成员判别的子代理用这条路由。 |
| `reviewer.provider` / `reviewer.model`（可选第三类路由，也可写在 `workspaces[key].reviewer`） | 无默认值（schema 两段默认空串，`DEFAULT_CONFIG` 里不含 `reviewer` 键） | 仅当该次激活被识别为「审查代码」时参与判定（判据见下表《审查代码路由》）。provider 与 model 必须同时非空：只配一半（只有 provider 或只有 model）整条忽略并 warn 一次（warn-once = 同一配置位置每进程只提醒一次：全局 `reviewer` 与某个 `workspaces.<key>.reviewer` 各算一次，配置改好后同一位置再次半残不会在本进程内重复提醒；重启或热重载重新 apply 后才重新计数），绝不注入残缺路由。优先级：工作区 `reviewer` → 全局 `reviewer` → 该激活原本的 `member` / `subagent` 路由。未配置时注入行为与引入该字段前完全一致（向后兼容）。 |
| `engineRestart.provider` / `engineRestart.model`（可选第四类路由，也可写在 `workspaces[key].engineRestart`） | 无默认值（schema 两段默认空串，`DEFAULT_CONFIG` 里不含 `engineRestart` 键） | 仅当该次激活被 `index.js` 的 `isEngineRestartActivation(spec, request)` 识别为「引擎重启」时参与判定（判据见下文《引擎重启路由》）。语义与 `reviewer` 完全一致：provider 与 model 必须同时非空，只配一半整条忽略并 warn 一次（warn-once 去重键是「配置位置」，全局 `engineRestart` 与某个 `workspaces.<key>.engineRestart` 各算一次），绝不注入残缺路由。优先级：工作区 `engineRestart` → 全局 `engineRestart` → 工作区 `reviewer` → 全局 `reviewer` → 该激活原本的 `member` / `subagent` 路由。未配置时注入行为与引入该字段前完全一致（向后兼容，`kind` 与 `KIND_LABEL` 均不变）。 |

字段缺省或非法时逐项回退默认值；未配置时的行为与引入 Config 之前一致（固定默认路由、不透传）。根节点 `.volatile()` 使 settings 服务把本插件暴露为可写命名空间，namespace 即插件 entry id `dsh-force-subagent`；覆盖写在 profile 的 `cordis.patch.yml`——在 `- id: dsh-force-subagent` 条目下加 `config:` 块；web profile 默认挂载 HMR，改完该文件会触发 dispose + 重新 apply，**无需重启**。

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: dsh-force-subagent
  config:
    enabled: true            # false = 完全透传：不注入 agentOptions、不删 reasoningEffort
    member:                  # childId 命中 root 会话 team/member 事件 member.id 集合的子代理
      provider: dsh-opencode-go
      model: deepseek-v4.1-flash
    subagent:                # 其余子代理（含带 childId 但不在集合里的）
      provider: dsh-opencode-go
      model: deepseek-v4.1-flash
    # reviewer:              # 可选：审查代码的激活（如 name: "reviewer"）单独用的路由；整段省略 = 不启用
    #   provider: dsh-opencode-go
    #   model: deepseek-v4.1-flash
    # engineRestart:         # 可选：引擎重启的激活（如 name: "engine-restart" / "engine-restart-minor"，重启 basalt 等自部署推理引擎）单独用的路由；整段省略 = 不启用
    #   provider: dsh-opencode-go
    #   model: hy4-flash
    # workspaces:            # 可选：按工作区覆盖同类路由，键是工作区目录（旧形状 `workspace.path`；DSH 0.4+ 由 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 解析，拿不到才退回 `String(workspaceId)`）
    #   /home/csy/Code/Github/dsh-force-subagent:
    #     reviewer:          # 只给这个工作区的审查代码激活换模型；该条目没写的 member / subagent 回退 `DEFAULT_CONFIG` 默认路由（不是全局 `Config.member` 的覆盖值）
    #       provider: dsh-opencode-go
    #       model: deepseek-v4.1-flash
    #     engineRestart:     # 只给这个工作区的引擎重启激活换模型（如 strata-platform 的 basalt 运维）
    #       provider: dsh-opencode-go
    #       model: hy4-flash
```

工作区 key 语义（宿主 `workspaceKey` / `workspaceKeyFor`）：优先用旧形状 `workspace.path`；DSH 0.4 起 `Workspace` 记录不再带 `path`，改由 `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 取默认环境主目录作为 key，`sessionIds` 命中、`parentSession` 上溯与 `session.cwd` 比对共用同一解析逻辑；只有确实拿不到目录时才回退 `String(workspace.id)`（UUID）。`environments` 缺失、读取抛错、`mainDirectory` 抛错或返回空路径、`defaultEnvironmentId` 缺失时一律 fail-open（不抛异常），并按失败原因每进程只 warn 一次；旧 JSON fixture（带合法 `path`）行为不变。

只写部分字段即可，其余逐项回退默认，例如只换非成员子代理的模型：`config: { subagent: { model: some-model } }`。两条可选路由 `reviewer` / `engineRestart` 不适用逐项回退：各自要么 provider 与 model 都配齐、要么整段省略，只配一半会被整条忽略（并 warn 一次，同一配置位置每进程只提醒一次），不会被补成默认路由。注入侧读取的是 `apply(ctx, config)` 时的配置；配置文件或设置页改动由 HMR 重新 apply；宿主侧源码 `index.js` 改动需要重启 dsh web host，而浏览器侧 `client.js` 改动由 client-hmr 自动重建并重跑 `apply`，无需重启（见 §部署）。新 `model` 必须同时出现在 `subagent-model-selection-settings.config.allowedModels`，否则核心在 `assertAllowedModelSelection` 抛「not allowed」。

| 事项 | 行为 |
| :--- | :--- |
| 判别依据 | 三件事：① root 会话 `effectiveCommandState(ctx, gateSession).enabled === true`（有 `agentTeam` 投影时以投影 `enabled` 为准——从未出现 `team/mode` 与 `team/task` 事件且旧 `command/run` 为 enabled 的存量会话投影 `enabled:false` 时按兼容回退保留旧状态；无投影回退最后一条 `command/run`），其中 `gateSession = membership.root.session ?? parent.session`（teammate 父会话自身没有 `command/run` 记录，必须回溯团队 root）；② `subagents.getProvider(...)?.capabilities?.agentOptions === true`（公开访问器，`packages/subagent/subagent/src/index.ts` 的 `getProvider`）；③ 成员判定 = `childId` ∈ root 会话 `team/member` 事件登记的 `member.id` 集合；`childId` 存在本身不是判据。 |
| 成员 / 子代理路由选择 | ③ 命中 → 用 Config 的 `member` 路由，否则 → 用 `subagent` 路由（两条可配成不同模型）。`member.id` 集合只来自父会话的 `team/member` 事件（agent-team 在 `startActivation` 之前写入，`member.id` 即预分配的 `childId`）；`childId` 存在本身不算命中——子代理续跑也可能带。读事件失败按「非成员」处理并 `ctx.logger.warn` 一次。 |
| 审查代码路由（`reviewer`，可选第三类） | 只有当该次激活被 `index.js` 的 `isReviewerActivation(spec, request)` 识别为「审查代码」时，才去查 `reviewer` 路由。判定从严到宽三段，`description` / 提示文案里的「审查」二字从不参与判定：① 激活给了 `name`（`subagent` / `subagent_fork` 的显式成员名）时**只认名字本身**——`reviewer`、`reviewer-1`、`code-reviewer`、`adversarial-reviewer`、`review`、`code-review` 这一类（`REVIEWER_NAME_RE`）；名字是明确的命名意图，给了非 reviewer 的名字即使 label 写着「实现审查代码模型」也不改判，绝不回落到 label。② 没有 `name` 时看 `request.agentPreset`（宿主 preset id 与成员名同一套语法）。③ 两者都没有（未命名的激活：未给 `name` 的 `subagent` / `subagent_fork`、`workflow` 等）才看 `label`：label 分支最前先跑一道 `REVIEWER_HANDSON_LABEL_RE` 实操表达排他——label 任意位置出现实操表达（绝大多数动词与裸词都要求宾语或排除标识符语境：英文配对族必须带宾语，保留的裸词加标识符语境负向前视；中文动词绑定宾语并带标识符形态负向前视；另叠加结构性判据 S1–S5（动词 + ASCII 命令串、CLI 工具专名组、英文测试词组、中文动词 + 英文测试名、口语实操）兜底枚举漏网，详见下文《label 兜底判据补充》；仍存在少量假阴性——把含标识符的纯审查 label 回退默认路由，方向安全）即判 `false`，回退默认成员 / 子代理路由（`name` / `agentPreset` 分支在其之前已返回、不受影响，详见下文《label 兜底判据补充》）；未命中排他，才只认「这条任务本身就是审查代码」的写法，label 判据三条（`REVIEWER_LABEL_RE`、`REVIEWER_INVESTIGATION_LABEL_RE`、「整条 label 小写后本身就是一个 reviewer 名字」的 `REVIEWER_NAME_RE`）；`REVIEWER_INVESTIGATION_LABEL_RE` 锚定开头（`^\s*(?:please\s+)?` 只容忍前置空白与 `please` 礼貌前缀，整体不区分大小写），识别纯排查/找问题/只读审计前缀（中文族 `问题排查`、`故障排查`、`缺陷排查`、`根因排查`、`代码排查`、`排查问题`、`排查故障`、`排查缺陷`、`排查根因`、`找问题`、`查找问题`、`定位问题`、`根因分析`、`故障诊断`、`代码诊断`、`代码审计`、`安全审计`、`架构审计`、`只读审计`、`只读排查`；英文族 `code` / `security` / `architecture` / `root[\s_-]*cause` 绑定 `audit` / `investigation` / `triage` / `diagnosis` / `troubleshooting`，以及 `investigat` / `diagnos` / `audit` / `troubleshoot` 带可选 `(?:e|ing)?` 后缀（`investigate` / `investigating` / `diagnose` / `diagnosing` / `audit` / `auditing` / `troubleshoot` / `troubleshooting`）绑定可选冠词（`the` / `this` / `that` / `a` / `an`）+ 宾语（`code` / `codebase` / `repo` / `repository` / `diff` / `pr` / `changes` / `bug` / `bugs` / `issue` / `issues` / `error` / `errors` / `crash` / `crashes` / `failure` / `failures` / `root[\s_-]*cause` / `problem` / `problems`）；词组之后必须紧跟结尾或分隔符（`$` / `[\s:：\-—(（]`）。严格排除实现/修复复合意图，不破坏 R13/R14/R16 边界契约（锚定开头、禁止任意位置子串匹配、实现类与非纯审查对象 label 一律不命中）：中文复合动词前瞻：排除 label 中任意位置出现 `排查并` / `定位并` / `诊断并` / `审计并` / `调查并` 或 `并修复` / `并修改` / `并改写` / `并解决` / `并实现` / `并重构` / `并开发`（如「排查并修复」）；中文修复动词前瞻：排除分隔符（`:` / `：` / `-` / `—` / `,` / `/` / `&` / `、` / `，`）或中文连接词（`然后` / `再`）后紧跟中文修复/实现动词（`修复` / `修改` / `改写` / `解决` / `实现` / `重构` / `开发`）——拦中文复合意图（如「问题排查:修复」「排查-修复」）；英文修复动词前瞻：排除分隔符（`:` / `：` / `-` / `—` / `,` / `/` / `&`）或英文连接词（`and` / `then` / `to` / `for`）+ 可选空白 + 可选冠词（`the` / `a` / `an`）+ 修复/实现动词（`fix` / `patch` / `implement` / `resolve` / `refactor` / `update` / `edit` / `develop` / `build` / `add`）或勘察/理解动词（`understand` / `learn` / `study` / `inspect` / `survey` / `explore` / `review` / `prepare` / `read`）——拦英文复合意图（如「investigate and fix」「investigate for fix」「investigate the codebase to understand it」）；bug/failure 后紧跟 fix 前瞻：排除 `bug` / `issue` / `error` / `crash` / `failure` 后紧跟 `fix` / `fixes` / `fixing` / `patch` / `patching` 的复合词（如「investigate crash fixing」「investigate failure patch」）——含否定词的纯只读约束（如「问题排查：只读取证，不修改代码」「investigate crash without fixing」）不被误杀，仍按纯排查前缀命中；中文对象词前瞻：覆盖全部 20 个中文排查/审计前缀（`问题排查` / `故障排查` / `缺陷排查` / `根因排查` / `代码排查` / `排查问题` / `排查故障` / `排查缺陷` / `排查根因` / `找问题` / `查找问题` / `定位问题` / `根因分析` / `故障诊断` / `代码诊断` / `代码审计` / `安全审计` / `架构审计` / `只读审计` / `只读排查`），紧跟 `[\s:：\-—]*` 连接符后接 `工具` / `面板` / `页面` / `功能` / `能力` / `脚本` / `系统` / `平台` / `服务` / `插件` / `开发` / `实现` / `修复` / `改造` / `重构`（15 个开发/实现对象词）一律判 `false`。按钮条件前瞻：`按钮` 不在静态清单中——仅当中文排查/审计前缀紧跟 `[\s:：\-—]*` + `按钮` + `[\s:：\-—]*` + 开发/实现类对象词（`工具` / `面板` / `页面` / `功能` / `能力` / `脚本` / `系统` / `平台` / `服务` / `插件` / `组件` / `开发` / `实现` / `修复` / `改造` / `重构`）时判 `false`（如「代码审计：按钮开发」「问题排查：按钮修复」「安全审计：按钮页面」）；裸「按钮」或「按钮 + 故障描述」仍是 A 类、判 `true`（如「问题排查：按钮无响应」「问题排查：按钮点击异常」「只读审计：按钮无法提交」）。理由：静态排除「按钮」会把 A 类必填正例 `问题排查：按钮无响应` 判成 `false`，故改为条件排除。英文对象词前瞻：英文排查/审计短语紧跟 `[\s:：\-—]*` 连接符后接 `tool` / `panel` / `button` / `page` / `feature` / `capability` / `script` / `ui` / `dashboard` / `log` / `widget` / `module`（单复数）同样判 `false`（如「代码排查工具开发」「审计面板」「investigate dashboard」「audit modules」）；勘察意图前瞻：排除 label 中任意位置出现勘察 / 摸底 / 调研 / 理解现状词表——中文勘察动词族（`勘察` / `摸底` / `调研` / `摸清` / `探查` / `探索` / `了解` / `熟悉` / `读懂` / `通读` / `梳理` / `初步掌握` / `先看一下` / `先看一下这个` / `看一下` / `看一眼`）与中文结构/现状对象（`代码结构` / `结构` / `架构` / `现有实现` / `实现细节` / `现状` / `方案`；「模块」「设计」先后刻意移出该词表——它们是代码标识符 / 模块名 / 分析对象名的高频组成部分，收进勘察对象词会把纯代码审查误判成勘察：「代码审计：日志采集模块」「代码审计：instrument 埋点设计」「代码审计：压测工具设计」这类纯分析 / 审查 label 会被误拦成勘察类、回退默认路由，而「代码排查: 先看一下这个模块」仍由勘察动词「看一下」兜住，「了解设计 / 熟悉设计 / 梳理设计 / 摸底设计」这类真正的勘察意图仍由勘察动词族兜住，故不需要它们）、英文勘察动词族（`recon` / `explore` / `survey` / `understand` / `familiarize` / `look into` / `inspect` / `assess` / `prepare` / `learn` / `walk through` / `read through`）与英文结构对象（`structure` / `design` / `architecture` / `implementation details` / `how ... works` / `codebase structure`）之一，即「勘察 / 摸底 / 调研 / 理解现状」类 label（如 `勘察代码结构`、`investigate the codebase structure`）一律判 `false`——「排查工具开发」「审计面板」这类实现/修复复合意图与非纯审查对象 label 因不命中纯前缀或被上述负向前瞻拦下，一律不命中。上述负向前瞻在 `index.js` 中按序排列，共 8 条（中文复合动词前瞻、中文修复动词前瞻、英文修复动词前瞻、bug/failure 后紧跟 fix 前瞻、中文对象词前瞻、按钮条件前瞻、英文对象词前瞻、勘察意图前瞻）。`REVIEWER_LABEL_RE` 一律锚定在 label 开头（`^\s*(?:please\s+)?` 只容忍前置空白与 `please` 礼貌前缀），审查词组之后必须紧跟结尾 `$` 或分隔符 `[\s:：\-—(（]`；词组族为 ① `code[\s_-]*review(?:er)?`（`code review`、`code-review`、`codereview`、`code reviewer`），② `review` / `reviewing` 后必须接明确的代码审查宾语（可带冠词 `the` / `this` / `that` / `a` / `an`，宾语 `code` / `diff` / `pr` / `changes` / `impl\w*` / `patch` / `commit` / `pull request`，如 `review the diff`、`review impl`、`reviewing changes`），或整条 label 就是 `review` / `reviewing`，或 `review` / `reviewing` 紧跟冒号或左括号且其后只有**数字**轮次编号并到此结束（词族 `round` / `pass` / `iter` / `iteration` / `轮` / `第` / `批` / `次` + 可选空白 + 可选 `#` + **必需的数字**，或裸 `#数字` / 纯数字；命中例 `review: round 2`、`review: round2`、`review: 第 3`、`review (第 3)`、`review (#3)`、`review (2)`；`review: round two`、`review: 3rd`、`review: 第 2 轮`、`review: 批次 7`、`review: round 2 附加说明` 都不命中——编号必须是数字且位于 label 结尾，缺冒号或左括号的 `review #3`、`review round 2` 也不命中）——带非代码宾语的写法（`review 需求文档`、`review 面板文案`、`review the docs`、`review 配置迁移`）一律不算，③ 中文族 `代码审查`、`审查代码`、`对抗审查`、`代码评审`、`评审代码`；判据一律锚定在 label 开头，**不做任意位置的子串匹配**（旧版曾有一条非锚定的 `REVIEWER_LABEL_PHRASE_RE`（`/\bcode[\s_-]+review(?:er)?\b/`），已删除）。中文实现类任务的 label（`实现审查代码模型`、`修复代码审查bug`）、以及英文审查词组只出现在 label 中间或末尾的实现类 label（`修复 code review 面板的崩溃`、`实现 code review 能力`、`给 code-review 加个按钮`、`修复 code review 的 bug`、`implement code review feature`、`add code review button`）都不算——这类文案里的 `code review` 是待处理的对象，不是这条任务自身的意图。误判代价不对称：假阳性会把实现类任务送进审查代码模型（有害），假阴性只是回退到原本的 `member` / `subagent` 路由（安全），故该判据严格优先、宁可漏判。命中后的优先级链：`workspaces[key].reviewer` → 全局 `Config.reviewer` → 该激活原本的 `member` / `subagent` 路由（`reviewer` 未配置时 `resolveRoute` 返回 `undefined`，`kind` 与注入路由都与引入该字段前完全一致）。注入语义与既有两条路由完全一致：写顶层 `agentOptions` 的 provider/model、无条件删 `reasoningEffort`、rc.1 嵌套形状同步写回、入参 `spec` 不被就地修改（见下一行《严格覆盖》），模型覆盖留痕同样适用（`kind` 显示为「审查代码」）。Lead 每轮注入的提示里也带一句「开发类任务中审查代码的成员 / 子代理建议命名为 reviewer（如 name: "reviewer"）；只有纯"瞪眼"分析型的子代理（只读代码、看 diff、纯推理找问题，不跑命令、不复现、不改文件）才命名为 reviewer / reviewer-1 / *-reviewer 以分配审查代码模型；要跑命令、复现、抓日志、跑测试、连服务调试或改代码的实操型排查，以及实现任务开工前的勘察 / 摸底，一律用普通命名（worker-1、debugger、investigator 等）走预设成员 / 子代理模型；严禁把整支队伍统一命名 reviewer。无 name 的 workflow 等纯分析型任务以「代码审查:」「代码审计:」这类明确的分析型前缀命名 label。」，让命名与这套识别规则对齐。**以找问题为主旨的排查 / 审计 / 诊断任务下，只有纯「瞪眼」分析型子代理（只读代码 / 看 diff / 纯推理，不跑命令、不复现、不改文件）必须设为审查员**（优先显式使用 `REVIEWER_NAME_RE` 命名的 `reviewer` / `reviewer-1` / `*-reviewer`），走审查代码模型、只读取证；**实操型子代理（跑命令、复现、抓日志、跑测试、连服务调试、改代码）用 `worker-1` / `debugger` / `investigator` 等普通命名走默认成员 / 子代理模型**——这是正确口径而非路由丢失，不得命名 reviewer，也不擅自修改业务代码（发现问题以报告交回 Lead）；实现任务开工前的勘察 / 摸底（先摸清结构、定位相关文件、理解现有实现）仍走预设的成员 / 子代理模型，不得把勘察误判为排查流；补充设计说明：**显式 `name` 优先于 `label`**——若 Lead 显式把子代理命名为 `reviewer` / `reviewer-1` 等，即使 label 写的是勘察类文案，仍走审查代码模型；这是刻意的 tie-break（显式命名是 Lead 的明确意图），勘察流不误判靠提示词引导 + 未命名激活的 label 判据双通道保证（未命名激活才看 label，勘察词表触发勘察意图前瞻）。 |
| 严格覆盖 | 命中即写 Config 的 `provider` / `model`：配置优先于调用方显式给的 `agentOptions`（force 语义），不拼混合路由；`reasoningEffort` 一律删除——调用方显式给了也删，核心只在「路由已变更**且**调用方未显式给」时才清继承档位（见 `packages/subagent/subagent/src/child-agent.ts` 里该条件分支），不能指望核心兜底。其余 `agentOptions` 字段（`maxTokens` 等）保留，入参 `spec` 不被就地改写（组装新 `spec`）。 |
| 模型覆盖留痕（注入模型 ≠ 会话当前模型） | 注入已经发生之后才补留痕，`resolveRoute` 的判定口径一行未动，**覆盖优先不变**（工作区 `workspaces[key][kind]` > 全局 `Config[kind]`）。触发条件：注入的 `provider` / `model` ≠ `gateSession` 的当前模型选择；会话模型取自 `sessionModelSelection`，口径与宿主一致——宿主投影 `modelSelection` 的 `next ?? lastUsed`（`next = pending ?? lastUsed`，见 `packages/core/agent/src/model-selection.ts` 的 `modelSelection` 单元：状态字段 `lastUsed` / `pending`，view 暴露 `next`），只比 `provider` + `model`，`reasoningEffort` 不参与比较。留痕两条：① `ctx.logger.warn` 一条，含 session id、会话模型、注入模型与覆盖来源（来源三态逐字取自代码：`工作区 <key> 的 <kind> 条目覆盖` / `未命中任何 workspace key，取全局路由` / `workspace key <key> 无 <kind> 条目，取全局路由`；`kind` 的称呼按 `KIND_LABEL`：`member` → 「成员」、`subagent` → 「子代理」、`reviewer` → 「审查代码」、`engineRestart` → 「引擎重启」）；② 一条前缀 `[team-gate] MODEL_OVERRIDE:` 的模型可见提醒，复用软门禁既有通道 `remindOnce`（`agent.inject` + notice）。去重口径：同一会话 + 同一注入路由 `kind\|provider/model` 只留痕一次（`WeakMap<会话对象, Set<routeKey>>`，随会话回收）。fail-open：读不到投影 / `modelSelection` 单元未注册 / `provider` 与 `model` 不成对 → 判定不了就不比较、不告警；投影 `snapshot` 抛错 → 只 warn 一次并说明「本次模型覆盖留痕跳过（注入照常执行）」，注入照常、不抛异常；`logger.warn` 自身抛错时 `console.error` 兜底一次并计数，不让告警通道故障被空 catch 吞掉。 |
| 外部 provider | `acp` / `codex` / `claude-code` / `dsh-sdk` 等 `capabilities.agentOptions === false`，原样放行、不注入（它们不收子代理 `agentOptions`，注入会被核心以 UNSUPPORTED_CAPABILITY 拒）。不按 provider 名字特判。 |
| 能力判定 | 用公开访问器 `subagents.getProvider(name)`；拿不到 provider（无 `getProvider` / 返回 `undefined` / 非对象）→ fail-open 不注入、不 warn。 |
| 生效条件 | 仅当统一开关判定为开启：有 `agentTeam` 投影时以投影（宿主「开启智能体团队协作」按钮或命令写回）为准；无投影旧宿主回退 `/using-agent-team` 最后一条 `command/run`。 |
| 会话状态不可读 / `getProvider` 抛错 | fail-open：不注入、不抛，`ctx.logger.warn` 只打一次，命令与 `tools/pre-execute` 门禁照旧。 |
| 卸载 / 热重载 | 真实宿主下服务方法经 traceable Proxy 读取（每次读取返回新的函数 Proxy），故 disposer 不做身份比较，改为 `delete` 本插件写入的自有影子属性，让宿主 prototype 方法随之恢复（回写原引用会留下影子属性永久遮蔽原型新方法）；卸载后再次 `apply` 会重新安装包裹。重复 `apply` 由 Symbol 守卫去重，并按次 warn 一次。 |

**label 兜底判据补充：实操表达排他（`REVIEWER_HANDSON_LABEL_RE`，已落地）**：`isReviewerActivation` 的 label 分支在最前面（`REVIEWER_LABEL_RE` / `REVIEWER_INVESTIGATION_LABEL_RE` / `REVIEWER_NAME_RE` 三条判据之前）先跑一道 `REVIEWER_HANDSON_LABEL_RE` 实操表达排他（`index.js` 的 `if (REVIEWER_HANDSON_LABEL_RE.test(label)) return false`）——label 任意位置出现实操表达即判 `false`，回退默认成员 / 子代理路由；`name` / `agentPreset` 分支在其之前已返回、不受影响（显式命名优先契约不变）——**判据只作用于没有 `name` / `agentPreset` 的激活（label 分支）；显式命名 `reviewer` / `reviewer-1` 等永远优先于任何 label 文案，这是用户可依赖的确定性通道**。动词族（整体不区分大小写，`/i`）——**绝大多数英文动词「动词 + 明确实操宾语」配对，保留的少数裸词要求排除标识符语境**：设计要点是裸动词会把代码标识符 / 模块名误判成实操动作——「`debug 模块`」「`observer 模式`」「`run 循环`」「`trace 采样`」「调试器」「复现步骤」「重启后状态」这类标识符一旦命中排他，纯代码审查 label（如「代码审查：debug 模块的实现」应判 `true`）会被误杀出 reviewer 路由、错误回退默认模型，这正是本轮修复的回归。**英文配对族**（宾语前容忍冠词 `the / a / an / this / that`，`run` 族另容忍至多 2 个形容词）：`reproduc\w*` + `bug / issue / error / crash / failure / timeout / problem / behaviou?r / 500 / regression`；`run(?:ning)?` + `tests? / suites? / scripts? / commands? / builds? / lint / specs? / e2e / unit`；`debug(?:ging)?` + `crash / issue / error / bug / service / process / handler / app / server / test / code / build`；`trac\w*` + `request / calls? / process / execution / flow`；`restart\w*` + `service / server / app / process / daemon / container`；`observ\w*` + `behaviou?r / logs? / output / response / failure`；`profil\w*` + `memory / cpu / performance / flamegraph / app / process / allocation`，另有介词语境兜底 `\b(?:with|by|via|using)\s+profil\w*\b`（靠瞪眼不会「profiling」——无宾语的 profiling 仍算实操，如 investigate crash with profiling）。**英文裸词只保留本身即实操的词，但必须排除标识符语境**：工具专名 `curl` / `gdb` / `strace`、`attach`、`instrument`（`\binstrument\w*`）——这五个词同时是代码标识符与审查对象的高频成分（「代码审查：attach 钩子实现」「代码审查：curl 封装实现」「代码审计：instrument 埋点设计」都是纯审查而非实操），故加负向前视：词后 6 字符内一旦出现标识符类名词（`模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑`）即不判实操（`(?:curl|\bstrace\b|\bgdb\b|\battach\b|\binstrument\w*)(?![\s\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑))`）；排除只认「词 + 近邻标识符名词」，「用 strace 跟一下」这类近邻没有标识符名词的实操仍照判实操。其余裸词：`execute`（`\bexecut\w*`）、`collect … logs` / `capture … logs`（`\bcollect\w*.{0,15}\blogs?\b` / `\bcaptur\w*.{0,15}\blogs?\b`）、`stress test / stress-test`（`\bstress[\s-]*test\w*`）、`node *.js`（`\bnode\s+\S*\.js\b`）、`perf record / top / stat`（`\bperf\s+(?:record|top|stat)\b`）。**中文族绑定宾语并对标识符形态加负向前视**（与英文同理——防止把标识符误判为实操）：`复现(?![步骤])` 放过「复现步骤」、`调试(?![器])` 放过「调试器」、`断点(?!(?:逻辑|续))` / `采样(?!(?:逻辑|率))` 放过「断点逻辑 / 断点续传 / 采样逻辑 / 采样率」（「用 perf 采样」的采样后不是率，仍照判实操）、`重启(?:一下|一次)?` 绑定 `服务 / 服务器 / 应用 / 程序 / 进程 / 容器`（放过「重启后状态恢复逻辑」）；`跑 / 运行 / 执行` 共用同一宾语表 `e2e / 集成测试 / 集成用例 / 单元测试 / 单元用例 / 单元 / 回归测试 / 冒烟测试 / 全量测试 / 接口测试 / 测试 / 用例 / 脚本 / 命令 / 程序 / 压测`（「单元」为本轮补入——「跑单元」缩写是终检类别反例），动词与宾语之间容忍 `一下 / 一遍 / 个 / 几 / 全部 / 所有` 等量词与空白（源码为 `(?:跑|运行|执行)(?:一下|一遍|个|几|全部|所有)?\s*(?:e2e|集成测试|集成用例|单元测试|单元用例|单元|回归测试|冒烟测试|全量测试|接口测试|测试|用例|脚本|命令|程序|压测)`）；`执行` 另绑包管理器 / 测试运行器命令 `npm / pnpm / yarn / pytest / node / go test / make / mvn / gradle / ./…`（`执行(?:一下)?\s*(?:npm|pnpm|yarn|pytest|node|go\s+test|make|mvn|gradle|\.\/\S+)`），另有单独的 `执行一下`、`抓包`、`加日志`、`压测`、`部署`——这四个词同时是代码标识符与审查对象的高频成分（「代码审查：部署配置审查」「代码审计：压测工具设计」都是纯审查而非实操），故加负向前视：词后 6 字符内一旦出现标识符类名词（同上 17 词——中文 14：`模块 / 实现 / 设计 / 封装 / 钩子 / 类 / 函数 / 方法 / 组件 / 配置 / 方案 / 率 / 续传 / 逻辑`，英文 3：`hook / wrapper / helper`）即不判实操（`(?:抓包|加日志|压测|部署)(?![\s\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑))`）；排除只认「词 + 近邻标识符名词」，「部署到测试环境复现」「压测复现内存泄漏」这类近邻没有标识符名词的实操仍照判实操；`抓 / 看 / 读 / 打印 / 采集` 绑定有界距离内的 `日志`、`加(?:个|些)?打印`、`压力测试`、`连上` 绑定有界距离内的 `服务器`、连库调试是实操：`连(?:上)?` 绑定 `数据库 / db / mysql / postgres / redis / mongodb / 中间件`（`连(?:上)?\s*(?:数据库|db|mysql|postgres|redis|mongodb|中间件)`）、`观察` 绑定有界距离内的 `现象 / 日志`、`修改代码 / 改代码`（带否定前视，见下）、`perf record / top / stat`、`node *.js`。**「改代码 / 修改代码」族带定长否定前视（lookbehind）**：`(?<![不别勿没未非修])(?<!禁止)(?<!不要)(?<!不用)(?<!不可)(?<!不得)(?<!无需)(?<!无须)(?<!不许)`——「不修改代码 / 禁止修改代码 / 不要改代码」这类只读约束是纯分析而非实操，不被排他误杀，「问题排查：只读取证，不修改代码」这类只读约束正例仍可按排查前缀命中 reviewer 判据；漏拦否定式属假阴性（回退默认路由），安全方向。**结构性判据 S1–S5（本轮新增，枚举判据的兜底）**：枚举判据的宾语表永远补不完——runner（cargo / bazel / jest / phpunit…）、CLI 工具（top / netstat / wrk…）、英文测试类型词是开放集合，终检证明补了 e2e / 集成 / 单元仍漏「跑 smoke test」「执行 cargo test」「用 ab 压一下服务」「top 看 CPU」，而漏判代价不对称（实操成员被送进审查模型），故加五条有界、可证、线性回溯的结构性判据（以下引号内正则均为 `index.js` 源码子串）：**S1 动词 + ASCII 命令串**——`(?:跑|运行|执行)(?:一下|一遍|个|几|全部|所有)?\s*[a-zA-Z0-9._\/\-]+(?:\s+[a-zA-Z0-9._\/\-]+){0,2}(?=[\s:：，,。]|$)`：`跑|运行|执行` 后接 1–3 个 ASCII token（字符集 `[a-zA-Z0-9._/-]`，含 `.` `/` `-` 以覆盖 `./x.sh` 与路径），后接空白 / 标点 / 结尾前瞻——任意 runner（`cargo test`、`bazel build`、`jest`、`bash scripts/x.sh`）都命中，无需枚举 runner；token 类仅 ASCII，「执行 呢」之类绝不命中。**性能设计（勿「简化」）**：token 串必须写成 `[tok]+(?:\s+[tok]+){0,2}`——`\s+` 强制真实空白分隔；天真的 `(?:[tok]+\s*){1,3}` 允许 `\s*` 取空，同一段长 ASCII 串可被组合式切分，失败时 O(n²) 级回溯爆炸；当前写法失败回溯对 token 长度线性（50k 单 token 失败形态实测验证）。**S2 CLI 工具专名组**——`\b(?:perf|strace|ltrace|gdb|lldb|curl|wget|ab|wrk|hey|siege|jmeter|locust|k6|vegeta|tcpdump|wireshark|tshark|top|htop|atop|vmstat|iostat|netstat|ss|lsof|sar|dstat|traceroute|ping|dig|nslookup)(?![\w-])`：工具名本身即实操（无需宾语）；右边界用 `(?![\w-])` 而非 `\b`，防 `top-level` 这类连字符标识符被拆出工具名；裸词带标识符语境排除窗：词后 6 字符内出现标识符类名词（上述 17 词 + 英文 `module / implementation / design / class / function / method / listener`，共 24 词）即不判实操——「代码审查：top 模块的实现」是审查对象不是命令，「问题排查：top 看 CPU」才是实操。**S3 英文测试类型词组**——`\b(?:unit|integration|e2e|smoke|regression|performance|benchmark|load|stress|acceptance)\s+(?:tests?|testing|suite|run|specs?)\b`：「run integration test」「stress test」无需逐词枚举测试类型。**S4 中文动词 + 英文测试名**——`(?:跑|运行|执行)\s*(?:一下\s*)?(?:unit|integration|e2e|smoke|regression|benchmark|performance)\s*(?:test|tests)?`：「跑 smoke test」「执行 performance」命中。**S5 口语实操**——`抓(?:一下|个)?包`、`(?:压一下|压一压|打一下|打流量|施压)`：同样带标识符语境排除窗（「代码审计：抓包钩子设计」是审查抓包钩子的设计而非抓包；「问题排查：抓包」是实操）。中文宾语表保留（它是中文动词的宾语侧，有界且条目少）；枚举的漏网由 S1–S5 兜底：任何「动词 + 命令状宾语」形态都被结构性判据接住。理由：label 是未命名激活（无 `name` / `agentPreset`）唯一的文本线索，旧判据分不出「纯瞪眼分析」与「实操排查」——「问题排查: 复现 xxx 并抓日志」这类实操 label 也会被送进审查代码模型，用户投诉实操子代理被错送审查模型。**判据是结构性的（S1–S5 + 有界枚举），仍无法覆盖全部自然语言变体**：未被排他识别、又命中排查 / 审查前缀的实操表达仍会走审查路由（假阳性方向，是最有害的方向）；同时仍存在少量假阴性（把含标识符的纯审查 label 回退默认路由，方向安全）。因此**提示词命名纪律仍是主要防线**——每轮注入的提示要求只有纯「瞪眼」分析型子代理才命名 `reviewer` 家族、实操型子代理一律普通命名；本排他判据只是未命名激活的兜底网，不是完备覆盖的承诺。提示词侧同步去掉「问题排查:」前缀教学（该前缀不携带「是否动手」信息），只保留「代码审查:」「代码审计:」这类分析型前缀。

**已知假阴性边界（刻意接受，方向安全）**：勘察对象词表 `REVIEWER_RECON_ZH_OBJECTS` 现行为 `代码结构|结构|架构|现有实现|实现细节|现状|方案`——「模块」「设计」先后刻意移出该词表：它们是代码标识符 / 模块名 / 分析对象名的高频组成部分，收进勘察对象词会把纯代码审查误判成勘察，「代码审计：日志采集模块」「代码审计：instrument 埋点设计」「代码审计：压测工具设计」都是纯分析 / 审查 label，实测均判 `true`；「方案」保留——「问题排查：现有方案」这类 label 是典型的「理解现状」勘察意图，必须回退默认，把「方案」移出词表会让它变成 `true`（有害方向）。注意勘察对象前瞻是**全文扫描**（不要求紧跟勘察动词），因此任何含「方案」的 label 即使前缀是审计 / 审查族也会回退默认路由：实测「代码审计：部署方案」→ `false`、「代码审计：压测方案」→ `false`（回退默认，属审查判据的假阴性，方向安全）。对照例子：「代码审查：部署方案」→ `true`——「代码审查」前缀命中 `REVIEWER_LABEL_RE`，而 `isReviewerActivation` 内三条 label 判据按 `REVIEWER_LABEL_RE` → `REVIEWER_INVESTIGATION_LABEL_RE` → `REVIEWER_NAME_RE` 顺序求值，前者先短路，不受勘察判据影响。该边界是刻意取舍，符合既有「宁可漏判、绝不误判」契约：含「方案」的审计 label 回退默认是安全方向的假阴性，不得理解为「含方案的 label 一定走审查模型」。

**引擎重启路由（`engineRestart`，可选第四类）**：`isEngineRestartActivation(spec, request)`（`index.js` 导出）识别「引擎重启」类激活——典型场景是重启 / 切换（cutover）/ 回滚 basalt 等自部署推理引擎的子代理。判据与 `isReviewerActivation` 同一套三段结构、同样从严到宽：① 显式 `name` 只认名字本身，`ENGINE_RESTART_NAME_RE = /^(?:[a-z0-9-]+-)?engine-restart(?:-[a-z0-9]+)*$/`（`engine-restart`、`engine-restart-minor`、`engine-restart-major`、`engine-restart-basalt`、`engine-restart-2` 命中；`restart-worker`、`engine`、`restart`、`engine-restartx` 不命中），给了非引擎重启的名字就是明确的命名意图，即使 label 写着「重启引擎」也不改判、绝不回落到 label；② 无 name 命中时看 `request.agentPreset`（同一正则），preset 不命中时仍看 label（与 reviewer R10 同口径的弱信号）；③ 才看 label，只认 `ENGINE_RESTART_LABEL_RE = /^\s*(?:please\s+)?engine[\s_-]*restart(?:$|[\s:：\-—(（])/i` 这种「label 自身以引擎重启指令开头」的锚定写法（`engine restart: basalt`、`please engine-restart` 命中；`restart the engine`、`重启 basalt 引擎`、任意位置子串不命中）。两套判据互不误伤：engine-restart 系名字绝不命中 `REVIEWER_NAME_RE`，反之亦然；唯一交叠是 `engine-restart-reviewer` / `reviewer-engine-restart` 这类复合名（两者都命中时 apply 内先判 engineRestart，判定确定性由该顺序保证）。命中后的优先级链：`workspaces[key].engineRestart` → 全局 `Config.engineRestart` → `reviewer` 链 → 该激活原本的 `member` / `subagent` 路由；`engineRestart` 未配置（`resolveRoute` 返回 `undefined`）时 `kind` 与注入路由都与引入该路由前完全一致（零回归）。注入语义与既有路由完全一致：写顶层 `agentOptions` 的 provider/model、无条件删 `reasoningEffort`（除非路由自带）、rc.1 嵌套形状同步写回、入参 `spec` 不被就地修改；模型覆盖留痕同样适用（`kind` 显示为「引擎重启」）。测试覆盖：`tests/engine-restart-route.test.js`（ER1–ER15：检测正负例、name 优先、配置归一化与半残 warn-once、优先级链、强制覆盖、未配置零回归、enabled=false 透传、嵌套形状）。

宿主侧解析在 `resolveChildAgentOptions`：显式 `request.agentOptions` 覆盖 parent 路由，故注入即生效。锚点与失效模式见 [docs/agent-team-api.md](docs/agent-team-api.md) §10。

## 启用

```bash
cd /home/csy/Code/Github/dsh-force-subagent
./scripts/install.sh --dry-run   # 预演：只打印将做的改动，不落盘
./scripts/install.sh             # 安装并接线
```

脚本向 `~/.dsh/profiles/web/package.json` 写入 `"dsh-force-subagent": "file:<仓库绝对路径>"` 依赖、
把 `dsh-force-subagent` 追加进 `dsh.profile.bundles`、并创建
`~/.dsh/profiles/web/node_modules/dsh-force-subagent` → 本仓库的符号链接（改动前自动备份 `package.json`）。
脚本还会把 `@deepseek-ai/schemastery` 镜像进本仓库：`index.js` 顶层 `import Schema from '@deepseek-ai/schemastery'` 用它声明 Config，脚本创建
`<仓库>/node_modules/@deepseek-ai/schemastery` → `~/.dsh/profiles/web/node_modules/@deepseek-ai/schemastery` 的符号链接（profile 里没装该包时脚本直接失败）。
**软链缺失时插件加载即失败**（`ERR_MODULE_NOT_FOUND`），宿主不会启动本插件；手工建链也可，但要指向 profile 里那份。

**必须手动重启 dsh web host 才生效**——脚本故意不重启（重启会终止当前 agent 会话）。
完整步骤、验证命令与排错见 [docs/install.md](docs/install.md)。

插件自带 [cordis.patch.yml](cordis.patch.yml)，由 `package.json` 的 `dsh.bundle.patch` 自动应用，注册与开关**无需手改 profile 的 patch 文件**（路由 Config 覆盖仍写在 profile 的 patch 里，见上文示例）。
`dsh plugin --profile web add link:<repo>` 属未验证的替代路径，实测未采用，不要依赖。

## 界面（Web 客户端）

插件在 Web 端提供一块独立面板（main key / 侧栏 id 均为 `dsh-force-subagent`），入口有四处：

| 入口 | 位置 | 说明 |
| :--- | :--- | :--- |
| `sidebar.panellist` | 左侧栏图标 | **常驻入口**；冷启动、无会话时也能打开。 |
| `conversation.hero.options` | 新会话 hero 区 | blank 会话不渲染 header chrome，但渲染这个槽；补上“新会话也要有按钮”。 |
| `conversation.session.header.actions` | 会话头分叉图标 | 非 blank 会话打开面板并自动绑定当前会话所属工作区。 |
| `sidebar.workspaces.session.menu.item` | 会话行「…」菜单 | 与会话头入口等价，适合窄屏。 |

面板行为：

- 顶部状态 chip：就绪 / 加载中 / 不可用 / 未选择工作区 / 允许模型为空。
- 工作区下拉：优先选中入口绑定的工作区；从左侧栏进入时手动选择。保存键是工作区目录路径：客户端取宿主 WorkspaceView 的 `workspace.path`（由环境主目录投影而来），宿主 `workspaceKey` 在 DSH 0.4 下同样经 `environments.mainDirectory(defaultEnvironmentId)` 解析到同一路径，旧形状优先 `workspace.path`，目录都拿不到才退回 `String(workspaceId)`，与宿主契约一致。
- 三张模型路由卡（成员模型 / 子代理模型 / **审查代码模型**）均为 **provider + model 下拉**，不再手输。选项来源：
  - 子代理允许模型策略（`subagent-model-selection-settings`）：策略启用时只列 `allowedModels`，避免写入被宿主 `assertAllowedModelSelection` 拒绝的路由；
  - 否则用宿主模型目录 `ctx.get('remote').session.modelCatalog()`（返回 `{ok, value:{groups, failures}}`，`llm/adapters-updated` 时刷新），provider 分组，loading / error / 空态可见；服务不可用时标 `unavailable` 并只保留当前配置；
  - 当前已配置路由始终并入选项；留空表示继承全局默认（`Config.member` / `Config.subagent`）。
- 「审查代码模型」是第三张卡（`#fsx-reviewerProvider` / `#fsx-reviewerModel`），写的是本工作区的 `reviewer` 路由：卡片说明为「审查代码及纯"瞪眼"分析型排查 / 找问题 / 审计子代理（只读代码推理，不跑命令、不复现、不改文件；如 name="reviewer"、"reviewer-1"）单独使用的模型路由；要跑命令、复现、抓日志、跑测试、改代码的实操型排查与实现任务开工前的勘察 / 摸底不要用该命名，仍走成员 / 子代理路由；留空则回退到成员 / 子代理路由」（client.js 卡片文案逐字引用；仅纯分析型排查 / 审计子代理走这张卡——只读代码 / 看 diff / 纯推理、不跑命令、不复现、不改文件；实操型排查与开工勘察走成员 / 子代理路由）。实现任务开工前的勘察 / 摸底（先摸清结构、定位相关文件、理解现有实现）仍走预设的成员 / 子代理模型，不得把勘察误判为排查流。留空提示的口径与前两张不同——`renderRouteCard` 的 `emptyHint` 参数只对这张卡传入「留空则回退到成员 / 子代理路由」；若全局 `Config.reviewer` 已配齐，提示改为「留空则继承全局默认：<provider> / <model>」。候选模型同时并入本工作区已存的 reviewer 路由与全局 reviewer 路由，否则「留空则回退」指向的那个模型选不回来。保存时留空写入的是 `{ provider: '', model: '' }`，宿主侧 `optionalRoute` 归一化为「未配置」。三张卡、校验与禁用提示共用 `ROUTE_GROUPS` 这一张字段表，新增一组路由不会漏掉校验。设置页只写工作区级的 `reviewer`——保存载荷始终只有 `enabled` / `workspaces` / `mode` 三个 `set` op，全局 `Config.reviewer` 只能在 profile 的 `cordis.patch.yml` 里配（或靠「保存设置到所有工作区」把它逐工作区写出来）。
- 保存仍走 `form.mutate([{op:'set', path:['enabled']}, {op:'set', path:['workspaces']}, {op:'set', path:['mode']}], fresh.revision)`（顺序见 client.js）：整条 workspaces 覆写 + revision 围栏；三组路由中任一组 provider 与 model 不成对时保存按钮禁用，不会发出 mutate。
- 启用开关是**全局** `Config.enabled`（影响所有工作区）；模型路由按工作区保存。面板文案明确标注“全局”，保存按钮为“保存设置”，避免误以为开关只作用于当前工作区。
- 「保存设置到所有工作区」（`#fsx-save-all`）：把**选中工作区**的模型路由，连同全局 `enabled` 与 `mode`，一次写入所有**已枚举**的工作区——仍是一次 `form.mutate`、同一个 revision 围栏；配置里已有但当前枚举不到的工作区条目原样保留，不会被这次写入抹掉。它与“保存设置”共用同一个前提（必须先选中工作区，要广播的路由就取自那个工作区的 draft），区别只在范围：“保存设置”只写当前工作区，广播写全部已枚举工作区。本页不存在“只写全局开关 / 模式”的路径，两个保存都要求先选中工作区。
- 两个按钮被禁用时，原因写在保存条下方的可见文案里（同时点名两个按钮），不只是按钮的 `title`——键盘与屏幕阅读器读不到 `title`。不成对时的文案点名是哪张卡（`<卡名>的 provider 与 model 需成对选择`）：三张卡共用一句不带主语的「需成对选择」会把用户支到别的路由上去改。成员容量是全局单值（宿主 `subagent` 命名空间的 `maxActiveSubagents`），不参与该广播，仍由「应用容量」单独写入，详见下文《成员容量与嵌套深度》。
- 工作区服务读取失败、允许模型策略不可读时显示 `role="alert"` 的具体原因，不会退化成“没有工作区”，也不会静默放宽 `allowedModels` 围栏。
- 视觉使用宿主 `--dsw-*` / `--ds-*` CSS 变量，支持深浅色、`:focus-visible` 焦点环、`prefers-reduced-motion` 降级；`role="status"` / `role="alert"` 反馈，无外部字体与新增依赖。

## 内置 skills（随包分发，自动注册）

插件自带 4 个 team 技能：`team-adversarial-gatekeeper`、`team-lead-delegation`、`team-parallel-dispatch`、`team-recursive-orchestration`。它们随包分发（`package.json` 的 `files` 已包含 `skills`），安装后直接出现在技能列表，不需要手工拷贝到 `~/.dsh/skills`。

- 注册方式：走宿主 `skills` 服务的 `skills.registerProvider`。优先延迟注入（`ctx.inject(['skills'], …)`）——插件静态 `inject` 里**没有** `skills`，写进去会让没装 skill 层的宿主整个插件不 apply、门禁静默失效；`ctx.inject` 不可用时退化到 `ctx.get('skills')`，注销器交给 `ctx.effect` 托管。
- 每条 skill 的身份：`rank = 550`（宿主 `BUNDLED_SKILL_RANK = 600` 是打包 provider 与本地 bundled 根共用的口径，本插件取 550，数值上更低）、`source = 'custom'`、`provider = 'dsh-force-subagent'`，`invocation` 为 model + user 均可调用；`name` 取 SKILL.md frontmatter 的 `name`，缺省用目录名，且必须符合宿主语法（小写字母 / 数字 / 连字符）。
- 按需只读加载：`list()` 只扫本包 `skills/<name>/SKILL.md` 的 frontmatter 出候选（`name` / `description` 与可选的 `whenToUse`，正文留到 `get()` 才读）；`get()` 解析完整定义并给出 `resourceBase: { kind: 'directory', path: <该 skill 目录> }`，供正文里的相对引用。目录位置由 `import.meta.url` 推出，是包的装配事实，不是用户配置。
- 降级口径：`skills` 服务缺失（headless 组合 / 未装 skill 层的宿主）安静降级，不抛也不 warn，门禁与委派提示完全不受影响；本包没有 `skills` 目录（ENOENT）按空集合处理；真实的目录读取失败、SKILL.md 缺 frontmatter、skill 名不合法各自 warn 一次（warn-once = 同一原因每进程只提醒一次：模块级 Set 按问题键去重，同一问题在本进程内再次出现不会重复告警；重启 / 热重载重新 apply 后才重新计数）。内置 skills 是增值能力，不会拿门禁 / 提示主功能去换。
- 卸载：provider 由注入 scope 或 `ctx.effect` 托管，插件 scope 销毁时随之注销。
- 与本地技能目录的重名口径（条件式）：宿主 skill registry 跨层由最近的一层直接胜出，`rank` 只在同一层内决定重名、同层 rank 越小越优先——只有当 `~/.dsh/skills`（宿主 `user-dsh` 根，rank 400）与本插件（550）同在 global 层时，才是 400 优先于本插件、本插件优先于同层的宿主打包 bundled 根（600）；若 provider 落在更近的层，同名由本插件胜出，与 550 / 400 的大小无关。当前实际状态（2026-11-18 14:05 起）：`~/.dsh/skills/team-*` 四份旧拷贝已迁移到 `~/.dsh/backups/skills-team-20261118-140511/`，`~/.dsh/skills` 已无同名条目，所以现在命中的是随包 provider（550）；若把旧拷贝放回 `~/.dsh/skills`，同层按 rank 400 胜出。确认命中来源的自检（比对 `list()` 结果的 `source` / `path`）见 [docs/install.md](docs/install.md) 的《内置 skills》一节。

四份 SKILL.md 已按 DSH 0.2.2-rc.2 的真实工具面收编：成员用 `subagent` / `subagent_fork` 拉起（不再有 `spawn_teammate`），看板用 `todo_write` 这类真实工具（不再有 `team_task_*`），模型与思考强度由插件路由配置决定、不由派发参数决定，只有承担纯「瞪眼」分析的审查员成员命名为 `reviewer` 以命中上文「审查代码模型」路由（实操型成员用普通命名，不命名 reviewer）。**以找问题为主旨的排查 / 审计 / 诊断任务下，四份技能一致要求按「子代理是否动手」二分：只有纯「瞪眼」分析型子代理（只读代码 / 看 diff / 纯推理，不跑命令、不复现、不改文件）必须为 `reviewer` 家族命名（`reviewer` / `reviewer-1` / `reviewer-2` / `audit-reviewer` 等）走「审查代码模型」；实操型子代理（跑命令、复现、抓日志、跑测试、连服务调试、改代码）用普通命名（`worker-1` / `debugger` / `investigator` 等）走默认成员 / 子代理模型——严禁整支队伍统一命名 reviewer；子任务按模块 / 检查维度 / 范围（`read_scopes`）互斥扇出，取证纪律：纯分析不跑命令、不复现、不改代码，实操可跑命令 / 复现 / 抓日志但不擅自修改业务代码；实现任务开工前的勘察 / 摸底（先摸清结构、定位相关文件、理解现有实现）仍走预设的成员 / 子代理模型，不得把勘察误判为排查流**；`team-adversarial-gatekeeper` 新增「模式 B：只读排查 / 找问题型审查员（Investigation Mode）」（交付契约：核心结论 + 精确 `file:line` 证据 + 触发路径/复现条件 + 已排除假设 + 修复建议），原有开发交付物对抗门禁模式（模式 A / Gatekeeper Mode）保持不变。

## 部署

- 改 `client.js`：client-hmr 约 500ms stat-poll 自动重建并重跑 `apply`，通常无需重启宿主、无需刷新页面；若浏览器仍显示旧版再刷新一次。
- 改 `index.js`、`package.json`、`cordis.patch.yml`：需要重启 dsh web host（脚本故意不重启）。
- 若 host 日志出现 `ERR_MODULE_NOT_FOUND: '@deepseek-ai/schemastery'`，说明本仓库 `node_modules/@deepseek-ai/schemastery` 软链缺失、插件加载失败：重跑 `./scripts/install.sh`（或手工把该软链指向 profile 里那份）后重启。
- 重启前先把 `dsh-plugin-subagent-director` 升级到已删除 `/using-agent-team` 命令的版本。
- 否则两个插件争同名命令：本插件经 `ctx.logger.warn` 告警（点名 `dsh-plugin-subagent-director`，提示升级或卸载），并**跳过自己的命令注册**——section 提示仍照常工作，只是 `/using-agent-team` 由旧插件处理。其他注册错误原样抛出。

### 全量测试（仓库侧验收，不依赖宿主进程）

```bash
cd /home/csy/Code/Github/dsh-force-subagent
node --test "tests/**/*.test.js"
```

全量口径 = `tests/` 下全部 `*.test.js` **含 `tests/verify/`**（`tests/verify/` 目前仅 1 个文件 `using-agent-team.test.js`，20 个契约用例）。当前基线：**818 tests / 818 pass / 0 fail**（818 是下限，新增用例只增不减）。旧写法 `node --test tests/*.test.js` 只覆盖 `tests/` 顶层 30 个文件、798 个用例，会把 `tests/verify/` 漏在口径外；`node --test tests/` 与上面的 glob 等价（同为 818），但 glob 更明确。

## 禁用 / 卸载

```bash
cd /home/csy/Code/Github/dsh-force-subagent
./scripts/install.sh --uninstall
```

移除依赖、bundles 条目与符号链接（保留备份），随后重启 host 生效。插件作用域销毁时 section、命令与内置 skills provider 随之注销，无需手工清理。

## 宿主版本边界（0.2.2-rc.1 / 0.2.2-rc.2）

插件对两代宿主都能跑，差异集中在工具面与注入文案、成员身份、团队事件与容量四处。

| 判定点 | 0.2.2-rc.1 | 0.2.2-rc.2 |
| :--- | :--- | :--- |
| 成员身份 | `ctx.get('agentTeams').tryMembership(agent)` 直接给出 `role` / `root` / `name` | 该 API 已删除。插件改用委派树推导：`ctx.get('subagents').rootOf(agent)` 返回自己 → Lead；`session.header.delegationDepth === 1` 的后代 → 成员；深度 ≥ 2 不是团队成员，既不按 Lead 也不按成员门禁评估 |
| 团队事件 | `team/member`（花名册）+ `team/task` | 只有 `team/mode` 与 `team/task`。「已完成成员」判定改读 `team/task` 的 `ownerId`，Lead 自身会话 id 作为 owner 不算已完成成员 |
| 成员寻址 | Team 版 `send_message(target=名字)` | `send_message(agent=名字, message=文本)`：参数只有 `agent`（`list_agents` 展示的名字）与 `message`，没有 `target` / `agent_id`，`list_agents` 也没有 `scope`；`team_task_update` 的 `owner` 用模型侧名字，由宿主 `subagents.resolveName` 解析 |
| 成员容量 | 插件把 `maxMembers` 写进 `agent-team` 条目并改写运行时 | 插件不写任何配置文件。容量旋钮是宿主 `subagent` 服务的 volatile 字段 `maxActiveSubagents`（默认 8） |
| 嵌套深度 | 无此约束 | `subagent.maxDepth`（默认 1）。nested 模式要让成员再派子代理，必须 ≥ 2，否则成员派子代理会被宿主拒绝 |
| `agent-team` 可配置项 | `maxMembers` / `maxTasks` / `maxMessageBytes` / `disposalTimeoutMs` | 只剩 `maxTasks` 与 `defaultEnabled`；把已删除的键写进任一 patch 层会让 agent-team 服务在构造期抛 `TEAM_INVALID_CONFIG`，整个 Team 能力失效 |

身份推导是**结构性**的：rc.2 没有花名册，插件只能认出「委派树的根」与「根的直接后代」。Lead 用 `subagent` 派出的成员即深度 1；成员再派的子代理（深度 2）不再受本插件的成员门禁约束，这一点是宿主能力边界，不是插件的放宽。

`spawn_teammate` 在 rc.1 是真实注册的工具，rc.2 已删除；`subagent_role` / `close_subagent` 两代都没有注册。**插件不再保留这些旧工具名常量，也没有把它们放进任何判据集合**（`grep -c spawn_teammate index.js` 计数为 0）：档位、注入文案与门禁只按当前会话探测到的真实工具名决定（`capabilitiesFromNames` → `delegationTier`），同一套逻辑在 rc.1 上照样成立——那里这些工具是真实探测到的，而不是被写死在名字表里。提示词与提醒文案按会话实际工具面分档（见上文《行为》），team 档才提 `team_task_*` / `interrupt_agent`，standard 档只提 rc.2 真实存在的工具；rc.2 的破坏性变更与验证命令见 [docs/rc2-compat.md](docs/rc2-compat.md)。

### 成员容量与嵌套深度

`/team-limit [整数]` 与面板的「团队成员容量」卡片读写同一个来源——宿主 `subagent` 命名空间：读优先取运行中的 subagent 服务（`config.maxActiveSubagents.get()`），其次取 settings 文档里 `ns === 'subagent'` 的条目，两处都读不到就如实报告读不到（不拿内置默认值冒充当前值）；写经 `settings.update('subagent', { maxActiveSubagents })`，深度同写 `maxDepth`，由宿主持久化进 profile 层 patch 并即时生效。插件不打开任何 patch 文件，也不改写别的插件实例；宿主因更高优先级配置层拒绝覆盖时，面板与命令原样贴出宿主原文。

手工固定写法：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: subagent
  config:
    maxActiveSubagents: 1024
    maxDepth: 2
```

### 回滚

- 代码回滚：仓库无自动写入行为，把 `index.js` / `client.js` / `tests/` 恢复到目标版本后重启 dsh web host 即可（改 `index.js` 需要重启，改 `client.js` 由 client-hmr 自动重建）。
- 容量回滚：本插件不再往任何 patch 文件写成员上限；若你在 rc.2 上用过 `/team-limit` 或面板「应用容量」，宿主已把取值写进 profile 层 patch 的 `- id: subagent` 条目——回滚就是删掉该 `config:` 块（或改回原值）并重启 host。残留的 `agent-team.maxMembers` 一类旧键必须一并删除，否则 agent-team 服务构造期即失败。
- 插件卸载：`./scripts/install.sh --uninstall` 后重启 host。

## 契约

开关判定统一走 `effectiveCommandState(ctx, session)`：有 `agentTeam` 投影时以投影 `enabled` 为准（优先 `sessionProjections.getProjections(session, ['agentTeam'])`，无该方法回退已弃用的 `snapshot`；读取失败按 ctx warn-once 后回退旧语义；`enabled=false` 时严格关闭——唯一例外是会话完全没有 `team/mode` 与 `team/task` 事件且旧 `command/run` 为 enabled 时按兼容回退保留旧状态（含 task），`enabled=true` 时按规则保留未被 `team/mode {enabled:false}` 作废的 task），无投影旧宿主回退宿主写入的 `command/run` 会话事件（`text(context)` 内读 `session.snapshotEvents()`）；注入走全局 `systemPrompt.section`（`force-subagent:agent-team`，order 57）。成员身份经 `resolveMembership` 解析：`agentTeams.tryMembership` 存在（rc.1）就原样采用其结论，否则用 `ctx.get('subagents').rootOf(agent)` 加会话头 `delegationDepth` 推导（rc.2，见上文《宿主版本边界》）；`role === 'teammate'` 时取 `root.session` 判开关。`tools/pre-execute` 门禁在 `apply()` 最先独立注册，不依赖 `systemPrompt` / `commands`：这两个服务缺失时仅提示与命令停用（`ctx.logger.warn` + `return`），门禁仍然生效；注册后没有任何一处返回拒绝结果：Lead 侧对「除编排动作外的全部工具」（含 `mcp__*` 与未枚举的插件工具）投递 `[team-gate]` 提醒后 `return next()` 放行（每段按派发前 / 派发后两阶段分别计数：首次命中立即提醒、之后每累计 3 次受门禁调用再提醒一次，两阶段互不吞噬；用户中途插话（新的用户消息）或新 turn 令牌变化后重新分段计数）：`write` / `edit` / `bash` / `run_code` / `terminal_*` 等无论是否派发过都提醒，`read` / `grep` / `glob` 只在本轮已派发时豁免（豁免且不计数），判据见上文《行为》；Lead 专用工具 `self_work_intent`（`reason` 必填非空）经 `ctx.tools.register` 注册，用于在非调研类任务先做最小范围自查前关闭当前段的 `[team-gate]` 提醒（编排型自查声明：调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询类任务必须派发、不得调用本工具，调用前按【先判断】步骤判断并把结论写进 `reason`，见上文《行为》；【先判断】的结论与理由须在调用任何其他工具之前以 Lead 专用工具 `dispatch_judgement({ task_type, path, reason })` 声明，以工具调用 UI 呈现、不要写成可见回复正文的纯文本也不要只写在内部思考里，属提示层软要求、非 HTTP/API 层强制，插件不做 HTTP/API 层强制校验、门禁仍只提醒；`dispatch_judgement` 在 `ORCHESTRATION_TOOLS` 豁免集合中，不触发提醒、不消耗计数、不算亲自下场，也不关闭本段提醒（关闭仍只由 `self_work_intent` 负责）；`delegationTier === 'none'` 时不出现该工具提示）——内存态（`WeakMap`，不落盘，宿主重启 / 插件重载后恢复默认提醒），工具自身调用不触发门禁，两个 Lead 工具共用同一 `ctx.tools.register` 注册块：`tools` 服务 / `register` 缺失时静默降级（两个工具都不注册，提醒文案不提这两个工具名）、`register` 抛错时 `ctx.logger.warn` 一次；`dispatch_judgement` 的 `execute` 只校验三个字段非空、仅 Lead 可用与开关，永不抛错（空 / 非 Lead → `ok:false`，成功 `ok:true` 含三字段记录文案）；成员侧与 flat 成员侧、已完成成员（仅 team 档，先判 `caps.board`）与 `wait_agent` 空转同样一律放行 + 一次 `[team-gate]` 软提醒；判定依据读不到（无 session / 事件不可读 / 找不到 `turn/start`）、身份或事件读不到等异常经闭包变量只 warn 一次（文案说明「门禁未生效，本次放行」）后 `return next()` 放行。不再走 `agent/pre-step` 消息追加；命令 handler 注册在 `apply` 闭包内：若宿主提供 `agentTeams.setEnabled`，先在本会话为根会话时调用 `setEnabled(root, state.enabled, signal)` 同步写回 Team mode（非根或同步失败返回 `{ kind: 'error', text }`，不 deliver、不抛异常；旧宿主无 `agentTeams` / `setEnabled` 时跳过同步），同步成功（或跳过）后再用 `agent.steer`（带 task）或 `agent.inject`（其余）向模型投递 notice，`source.kind` 固定为 `force-subagent`、`form` 为 `notice`，投递失败只 `warn` 一次且命令仍返回 success。子代理路由注入同样在 `apply` 内注册：包裹 `ctx.subagents.startActivation`，按 `effectiveCommandState(ctx, gateSession).enabled` 与 `getProvider(spec.provider)?.capabilities?.agentOptions` 判定、命中即按成员判别选用 Config 的 `member` / `subagent` 路由（被 `isReviewerActivation` 识别为审查代码的激活先取可选的 `reviewer` 路由，未配置则回退前者）严格覆盖（配置优先于调用方显式 `agentOptions`）并一律删除 `reasoningEffort`，包裹经 `ctx.effect` 注销。注入后 `observeRouteOverride` 只在「注入模型 ≠ 会话当前模型」时留痕：一次 `ctx.logger.warn`（session id / 会话模型 / 注入模型 / 覆盖来源）加一条前缀 `[team-gate] MODEL_OVERRIDE:` 的提醒，去重口径是同一会话 + 同一注入路由 `kind|provider/model` 一次；会话模型读自 `sessionModelSelection`（投影 `modelSelection` 的 `next ?? lastUsed`），读不到投影、单元未注册或 provider/model 不成对就不比较不告警，投影读取抛错只 warn 一次且注入照常执行、不抛；覆盖优先不变。接口契约见
[docs/agent-team-api.md](docs/agent-team-api.md) 与 [docs/prompt-plugin-api.md](docs/prompt-plugin-api.md)。
