# DSH Agent Team 宿主插件 API 契约

面向实现者：写一个 DSH 宿主插件，用 `/using-agent-team` 命令按会话开启**系统提示词 section** 提醒（不是伪造 user 消息）；命令未开启或已 `off` 时不注入，其余时间完全惰性。

**路径缩写**（全文声明一次）：`TREE` = `/home/csy/Code/installer/deepseek-harness-0.2.1-rc.3`；`AT` = `packages/experimental/agent-team/src`；`TAT` = `packages/experimental/tool-agent-team/src`；`SP` = `packages/core/system-prompt/src`。其余 `packages/...`、`vendor/...` 路径均相对 `TREE`。

> **版本边界（0.2.2-rc.2 起）**：本文的 `agentTeams.tryMembership` / `TeamMembership` / `team/member` 花名册 / `agent-team.maxMembers` 均为 0.2.2-rc.1 及更早的宿主契约，rc.2 已删除：`tryMembership` 与 `membership` 不再有实现，会话只追加 `team/mode` 与 `team/task`，`agent-team` 的 Config 只剩 `maxTasks` 与 `defaultEnabled`（写入已删除的键会让服务在构造期抛 `TEAM_INVALID_CONFIG`）。插件侧的现行口径见 [README.md](../README.md) 的《宿主版本边界》与 `index.js` 的 `resolveMembership` / `readCapacity`；成员容量改由 `subagent` 服务的 volatile `maxActiveSubagents` 与 `maxDepth` 决定。本文保留作历史取证与注入点分析参考，其中的行号与结论不得当作 rc.2 的现行契约。

## 当前实现口径：命令门控的 `systemPrompt.section`

`index.js` 现在声明 `export const inject = ['commands', 'systemPrompt', 'subagents', 'tools']`，在 `apply` 里注册**一个** section 和一个命令、包裹 `subagents.startActivation` 注入子代理模型路由；不挂 `agent/pre-step`、不追加 user 消息、不写自定义会话事件类型：

```js
export const inject = ['commands', 'systemPrompt', 'subagents', 'tools']

export function apply(ctx) {
  const systemPrompt = ctx.get('systemPrompt')
  const commands = ctx.get('commands')
  if (!systemPrompt || !commands) { /* logger.warn 点名缺失服务 */ return }  // 插件停用

  systemPrompt.section({
    name: 'force-subagent:agent-team',
    order: 57,
    text: (context) => {
      // 从后往前找最后一条 command/run；args === 'off' 返回 ''，其余返回提醒
    },
  })
  commands.register({ name: 'using-agent-team', /* handler 只返回一行文本 */ })
}
```

六条不变量：

1. **inject 声明依赖**：Cordis 在 `commands`、`systemPrompt` 与 `subagents` 都就绪后才调用 `apply`（`subagents` 是子代理模型路由注入、包裹 `startActivation` 的前提）；`tools` 是能力探测与 Lead 显式关闭工具注册的软依赖：缺失时按探测失败降级（standard 档文案 + 每次 apply 一条 warn），且 `self_work_intent` 与 `dispatch_judgement` 两个 Lead 工具都不注册（提醒文案相应不提这两个工具），不阻塞 apply；`register` 抛错时只 warn 一次（见本节末的口径注记）；`apply` 内 `ctx.get` 是一次性快照，返回空（isolate 场景）时 `ctx.logger.warn` 点名缺失服务并 `return`，插件停用而非静默降级。
2. **状态不落盘**：门控派生自宿主已记录的 `command/run` 事件（`packages/interaction/commands/src/index.ts:373-378`），按会话天然隔离、幂等。
3. **最新命令胜出**：`text` 从事件数组尾部向前找第一条 `command/run` 且 `data.name === 'using-agent-team'`；`args === 'off'` 返回 `''`，裸命令 / `on` / `<task>` 返回提醒，找不到事件返回 `''`。
4. **section 名与顺序固定**：`force-subagent:agent-team`、order 57（与 director 的 `orchestrate-mode`/55 相邻但不撞值）。
5. **同名命令冲突**：`commands.register` 抛 "already registered" 时 `ctx.logger.warn` 点名 `dsh-plugin-subagent-director` 并提示升级/卸载，只跳过命令注册，section 照常工作；其他错误原样抛出。
6. **不伪造消息、不加钩子**：没有 fake user message、没有 `agent/pre-step`、没有自定义 session 事件类型；零依赖。

> **Lead 门禁提醒口径（2026-12-18 起）**：`tools/pre-execute` 的 Lead 门禁按段（每条真人消息之后）分派发前 / 派发后两阶段分别计数：首次命中受门禁工具立即提醒，之后每累计 3 次受门禁工具调用再提醒一次（第 1、4、7、10… 次）；用户插话或新 turn 自动重置计数；已派发后 `read` / `grep` / `glob` 仍豁免且不计数。提醒仍只投递 `[team-gate]` notice 并放行（全插件无 deny，软提醒契约不变）。新增 Lead 专用工具 `self_work_intent({ reason })`（`reason` 必填非空）经 `ctx.tools.register` 注册，语义为「编排型自查声明」（Lead 委派政策更新）：调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询类任务必须拆成子任务派发 subagents，Lead 不先自行调研、也不得调用本工具；非调研类任务（实现、修改、配置、部署、修复等）仅在「少量定向自查能显著帮助拆分与编排」时才允许先做最小范围自查（不顺手完成实现），自查后立即派发；调用前按【先判断】步骤逐项判断，并把任务类型、缺少的编排信息、自查范围与自查后的拆分派发方案写进 `reason`。Lead 按【先判断】三步逐项判断后、在调用任何其他工具之前，必须调用新增的 Lead 专用工具 `dispatch_judgement({ task_type, path, reason })` 声明【先判断】的结果与理由（任务类型 + 选择的路径 + 为什么）；该工具调用按宿主内建工具调用 UI 呈现（宿主 ui-tool 的通用工具调用行 GenericToolCard 原样渲染 `dispatch_judgement`，插件不注册任何自定义 toolview / 不自定义工具行），不要写成可见回复正文的纯文本，也不要只写在内部思考里；该要求至少出现在系统提示的 `leadNudge` 与 `[team-gate]` 提醒的 `leadGateReminder` 中（`/using-agent-team` notice 同步提示），属提示层软要求、非 HTTP/API 层强制，插件不做 HTTP/API 层强制校验，不构成硬性保证。`dispatch_judgement` 与 `self_work_intent` 共用同一 `ctx.tools.register` 注册块：`tools` 服务 / `register` 缺失时静默降级，两个工具都不注册且提示 / notice 文案不点名 `dispatch_judgement`，不保留公屏纯文本兜底；`register` 抛错时只 warn 一次。`dispatch_judgement` 的 `execute` 校验三个字段非空（空 → `ok:false`）、仅 Lead 可用（成员 / 非 Agent-Team 会话被拒 `ok:false`）、永不抛错，成功返回 `ok:true` 含三字段的记录文案；它在 `ORCHESTRATION_TOOLS` 编排豁免集合中，调用本身不触发 `[team-gate]` 提醒、不消耗受门禁计数、不算 Lead 亲自下场，也不关闭本段提醒（关闭提醒仍只由 `self_work_intent` 负责，当路径为「先做最小范围调研再派发」时按原规则另行调用）；`delegationTier === 'none'`（无委派工具）时不出现该工具提示（直接执行）。`self_work_intent` 调用成功后关闭当前段的提醒（`dispatch_judgement` 调用成功不关闭提醒），下一条真人消息或新 turn 自动恢复；状态为内存态（`WeakMap`，不落盘、与不变量 2 一致，宿主重启 / 插件重载后恢复默认提醒），工具调用留在会话记录中供用户查看，工具自身调用不触发门禁；schema / execute 的拒绝分支不受政策更新影响。系统提示 section（`leadGateSentence` / flat 附录）与 `/using-agent-team` 命令 notice 的关闭提示同步新政策口径（调研类必须派发、不得调用本工具；关闭提示不逐字转述）。逐项细节见 [docs/rc2-compat.md](rc2-compat.md) §3；设计依据：`docs/superpowers/specs/2026-12-18-lead-gate-recurring-reminder-design.md`。

> 下文关于 `agent/pre-step` 消息级追加与按角色 scoped section 的分析是**历史方案/参考**（保留角色判定、引用相等、投影故障等结论，对任何注入点都成立）；当前 `index.js` 只用全局 `systemPrompt.section`，开关来自宿主 `command/run`，不查 `tryMembership`。

> **口径注记（`self_work_intent` 注册降级与设计稿的授权偏离）**：不变量 1 中「`register` 抛错时只 warn 一次」是现行实现口径；设计稿（`docs/superpowers/specs/2026-12-18-lead-gate-recurring-reminder-design.md` §2）写的是「`tools` 服务缺失或注册抛错时 fail-open（warn 一次）」，当前 `index.js` 把这两件事分成两档：`tools` 服务或 `register` 缺失 → **静默降级**（不新增 warn，`optOutToolReady` 保持 false，提醒与 nudge 文案不点名不存在的 `self_work_intent`）；`register` 抛错 → `ctx.logger.warn` 一次。偏离理由：正常宿主 `inject` 已声明 `tools`，服务缺失时能力探测路径（`fallbackCapabilities` → `noteToolProbeFallback`，「宿主 tools 服务不可用（无法读取本会话真实工具清单）」）已有 warn-once 可观测性，注册处不必重复告警；降级后文案不点名不存在的工具，用户侧无可感知差异。`dispatch_judgement` 与 `self_work_intent` 共用同一注册块，降级口径相同：缺失时两个工具都不注册且文案不点名 `dispatch_judgement`，`register` 抛错时只 warn 一次。

## TL;DR / 结论速览

- 角色判定唯一入口是 `ctx.agentTeams.tryMembership(agent)`：成员返回 `TeamMembership`（`role` 为 `'lead'` 或 `'teammate'`），非成员返回 `undefined`；`role === 'lead'` **不是**"处于 team 模式"的证据，任何没有 subagent descriptor 的 root agent 都走 `AT/roster.ts:112` 的默认分支被认成 lead。
- 必须传实时活着的同一个 `Agent` 对象引用：`AT/roster.ts:90` 用 `this.ctx.agents.get(agent.id) !== agent` 做引用相等校验，传 id 或过期对象会静默退化为 `undefined`。
- `tryMembership` 同步、无 I/O、对调用者不抛错；`membership()` 会抛 `TEAM_NOT_MEMBER`（`AT/roster.ts:76-82`），每轮 assemble 的热路径只能用前者。
- systemPrompt 的 `text` 提供器在每次 assemble 时重新求值、无缓存（`SP/index.ts:658-667`）；当前实现在全局 `ctx.systemPrompt.section` 注册，用 `context.agent.session` 读命令事件（`context.agent` 只作备选）。
- 门禁由 `export const inject = ['commands', 'systemPrompt', 'subagents', 'tools']` 保证：服务未就绪时 Cordis 不调用 `apply`，`ctx.get` 返回空时插件 warn 并停用；`subagents` 只用于包裹 `startActivation` 注入子代理模型路由；本插件不再依赖 `agentTeams`，开关来自会话内 `command/run` 事件（§6 为历史方案参考）；`tools` 是能力探测与 `self_work_intent` / `dispatch_judgement` 注册的软依赖：缺失时按探测失败降级（standard 档文案 + 每次 apply 一条 warn）且不注册这两个工具（提醒文案相应不提它们），不阻塞 apply。

## 0. 版本与证据基线

- `dsh` 命令解析到 `/home/csy/Code/installer/deepseek-harness/apps/cli/lib/bin.js`，版本 0.2.1-alpha.4。
- 但当前 GUI（http://127.0.0.1:3080）的宿主进程实际是 `/home/csy/Code/installer/deepseek-harness-0.2.1-rc.3/apps/cli/lib/bin.js web --port 3080`，版本 0.2.1-rc.3。
- 已用 `diff -rq` 确认两棵树的 `packages/experimental/agent-team/src` 与 `packages/experimental/tool-agent-team/src` 完全一致，因此下文的行号对两份安装都成立；文档统一按 rc.3 引用。
- 包名：`@deepseek-ai/dsh-experimental-agent-team`（v0.2.1-rc.3）；工具层 `@deepseek-ai/dsh-experimental-tool-agent-team`。

## 1. `ctx.agentTeams` 服务契约

服务注册与键名：

```
AT/index.ts:36-38
declare module '@deepseek-ai/cordis' {
  interface Context {
    agentTeams: TeamService
```

`AT/index.ts:76` → `super(ctx, 'agentTeams')`（服务键名字面量就是 `'agentTeams'`）。

服务自身依赖，`AT/index.ts:57`：`static inject = ['agents', 'sessions', 'sessionPersistence', 'sessionProjections', 'subagents']`。

公开方法（均以 `Agent` 作为调用者凭据）：

| 方法 | 位置 | 签名 | 说明 |
| --- | --- | --- | --- |
| `membership` | `AT/index.ts:116-118` | `membership(agent: Agent): TeamMembership` | 转发 `this.roster.membership(agent)`；非成员会抛错 |
| `tryMembership` | `AT/index.ts:219-221` | `tryMembership(agent: Agent): TeamMembership \| undefined` | 转发 `this.roster.tryMembership(agent)`；不抛错 |
| `listMembers` | `AT/index.ts:125-127` | `listMembers(agent: Agent): TeamMemberView[]` | 先取 membership 再列 roster |
| `spawnTeammate` | `AT/index.ts:135-137` | `async spawnTeammate(caller: Agent, request: SpawnTeammateRequest): Promise<SpawnTeammateResult>` | |
| `listTasks` | `AT/index.ts:178-180` | `listTasks(caller: Agent): TeamTaskView[]` | 同步 |
| `waitForChange` | `AT/index.ts:199-` | `async waitForChange(caller: Agent, timeoutMs: number, signal: AbortSignal): Promise<TeamWaitResult>` | 首行即 `this.roster.membership(caller)` |
| `sendMessage` | `AT/index.ts:223-248`（实现 `sendAdmitted`） | 内部：`private async sendAdmitted(caller, request): Promise<SendTeamMessageResult>` | 见 §4 |

成员身份结构 —— **定义在 roster.ts 而不是 types.ts**，`AT/roster.ts:27-33`：

```ts
/** Caller identity inside one implicit Team. */
export interface TeamMembership {
  readonly root: Agent
  readonly id: TeamId
  readonly role: 'lead' | 'teammate'
  readonly name: string
}
```

四个字段都是必填、无可选。没有独立的 role 类型别名，`'lead' | 'teammate'` 是内联联合（另见 `AT/types.ts:62`、`AT/types.ts:104`）。经 `AT/index.ts:32` 再导出。

注意 `AT/types.ts:59-69` 的 `TeamMemberView` 是 roster 行视图（含 `status`/`diagnostics` 等），**不是** membership，不要混用。

## 2. 角色判定语义（核心）

`membership` 只是 `tryMembership` 的抛错包装，`AT/roster.ts:76-82`：

```ts
membership(agent: Agent): TeamMembership {
  const membership = this.tryMembership(agent)
  if (membership === undefined) {
    throw new TeamError(`agent "${agent.id}" is not a member of an active Agent Team`, 'TEAM_NOT_MEMBER')
  }
  return membership
}
```

`tryMembership` 完整实现，`AT/roster.ts:89-119`：

```ts
tryMembership(agent: Agent): TeamMembership | undefined {
  if (this.ctx.agents.get(agent.id) !== agent) return undefined
  try {
    const parentId = agent.session.header.parentSession
    if (parentId !== undefined) {
      const root = this.ctx.agents.get(parentId)
      if (root !== undefined) {
        const member = this.journal.state(root).members.find(candidate => candidate.id === agent.id)
        if (member?.phase === 'active' || member?.phase === 'provisioning') {
          return { root, id: TeamId(root.id), role: 'teammate', name: member.name }
        }
        if (this.subagentDescriptor(agent)) return undefined   // AT/roster.ts:103
        return { root: agent, id: TeamId(agent.id), role: 'lead', name: 'lead' }
      }
    }
    if (this.subagentDescriptor(agent)) return undefined       // AT/roster.ts:111
    return { root: agent, id: TeamId(agent.id), role: 'lead', name: 'lead' }  // AT/roster.ts:112
  } catch {
    return undefined
  }
}
```

三种对象的返回值：

| 对象 | 返回 | 依据 |
| --- | --- | --- |
| Agent team 的 root lead（**即使尚未 spawn 任何成员**） | `{ role: 'lead', name: 'lead', root: agent, id: TeamId(agent.id) }` | `AT/roster.ts:112`；判定不依赖 roster 里是否有 teammate，也不依赖是否 spawn 过 |
| 由 `spawnTeammate` 产生的 teammate | `{ role: 'teammate', name: member.name, root: <Lead agent>, id: TeamId(root.id) }` | `AT/roster.ts:96-99`；要求 durable member 的 `phase` 为 `active` 或 `provisioning` |
| 非 team 的普通 subagent | `undefined` | `AT/roster.ts:103` 或 `:111`：只要自己 session 的 suffix 里存在 subagent descriptor 就返回 undefined |

`subagentDescriptor`，`AT/roster.ts:467-471`：

```ts
private subagentDescriptor(agent: Agent): boolean {
  // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
  return foldSubagentDescriptor(agent.session.snapshotEvents(agent.session.inheritedEventCount)) !== undefined
}
```

即：只读该 agent 自己 `inheritedEventCount` 之后的 suffix 事件，折出 `subagent/descriptor` 记录即视为 provider-owned subagent。

关键推论（必须写进文档）：

- `role === 'lead'` **不是**"这个会话是 team 模式"的证据——任何非 subagent-descriptor 的 root agent 都会被认成 `lead`（`AT/roster.ts:112` 是默认分支）。
- 身份校验在 `AT/roster.ts:90`：`this.ctx.agents.get(agent.id) !== agent` 直接 `undefined`。**必须传实时活着的同一个 Agent 对象引用**，传 id 或过期对象会得到 undefined。
- 普通 subagent 被 `:111`/`:103` 先行拦截，所以"非成员不注入"只需判 `tryMembership(...) === undefined`。

## 3. 副作用、抛错与性能

- `tryMembership` **查询不创建团队**。它只读投影：`AT/journal.ts:29-34`

```ts
state(root: Agent): TeamState {
  const projection = this.ctx.sessionProjections.stateOf(root.session, 'agentTeam')
  if (projection === undefined) throw new Error('Agent Teams projection is not registered')
  if (projection.failure !== undefined) throw new Error(projection.failure)
  return projection
}
```

  即：投影未注册或投影失效时 `state()` 会 **throw**，但这些 throw 被 `AT/roster.ts:113-118` 的 `catch { return undefined }` 吞掉。所以 `tryMembership` 对调用者永不抛错（并因此把"投影故障"与"非成员"都归为 undefined —— 这是一个语义损失，见风险）。
- `membership()` 会抛 `TEAM_NOT_MEMBER`。**热路径（每轮 systemPrompt 回调）只能用 `tryMembership`**。
- 调用是**同步**的，无 I/O、无 await、无锁；成本 = 一次 `agents.get` + 一次投影读取 + 小数组 `find`。可以每轮每 assembly 调用。
- 不要在 text 回调里调用 `listMembers`/`listTasks`/`spawnTeammate`（会走 roster/任务板，属于有状态操作）。

## 4. Lead → teammate 消息的投递形态与可挂钩子

投递内容前缀，`AT/index.ts:230-233`：

```ts
const content = [
  { type: 'text' as const, text: `Team message from ${membership.name}:` },
  ...structuredClone(request.content),
]
```

投递路径，`AT/index.ts:237-247`：

```ts
const source = { kind: 'agent-message' as const, form: 'relay' as const, senderSessionId: caller.id }
let messageId
if (target.id === root.id) {
  const input = createUserMessage({ content, source })
  root.steer(input)
  messageId = input.id
} else {
  messageId = await steerHostSubagentPrompt(this.ctx.subagents, root, target.id, content, source, request.signal)
}
```

结论：teammate 收到的是一条 **user 角色**的消息，以 `Team message from <lead name>:` 开头（lead 名为 `'lead'`，见 `AT/roster.ts:112`），经 `steerHostSubagentPrompt` 注入目标 subagent session，并带 `source.kind='agent-message'`、`form='relay'`、`senderSessionId`。

**不存在**"team 消息到达"的专用 cordis 事件。该包内没有为消息投递 emit 事件；可用的生命周期钩子只有 agent 级事件，参考 `TAT/index.ts:423-424`：

```ts
ctx.on('agent/created', ({ agent }) => { maybeInstall(agent) })
ctx.on('agent/disposed', ({ agent }) => {
```

（历史结论）当时认为"收到 Lead 消息时提醒"无法靠事件实现，只能靠**每轮重新求值的动态 systemPrompt**；`agent/pre-step` 确实存在（每个 step 的决策点给出本次消息批次），一度据此做过消息级追加，但当前实现回到命令门控的 `systemPrompt.section`（见文首「当前实现口径」），消息级追加仅作历史参考。

等价性论证（模板）：

> systemPrompt 的 `text` 提供器在**每次 assemble 时重新求值**（`SP/index.ts:61-66` 明确 "provider evaluated at each assembly"；实现见 `SP/index.ts:658-667`），而 agent-loop 每轮都会 assemble 一次（`packages/core/agent-loop/src/agent.ts:272`），并在回合中刷新 context（`agent.ts:411`）。Lead→teammate 的消息是以 user 角色 steer 进入目标 session 并驱动新一轮的，所以"消息到达"必然伴随一次新的 assemble。=> 每轮动态渲染的提醒，在"每条 Lead 消息之后至少出现一次"这一点上覆盖了"收到消息时提醒"。
>
> 差异（必须诚实写明）：它不保证"同一条消息内只提醒一次"，也不保证提醒出现在消息文本紧邻位置；提醒始终位于 system prompt 而不进入会话历史。若要求严格的"消息到达即触发"语义，需上游新增事件，当前版本不支持。

## 5. systemPrompt 侧如何拿到"当前 Agent"

`AssembleContext` 基础声明只有两个字段，`SP/index.ts:42-50`：

```ts
export interface AssembleContext {
  scope?: ScopeKey
  signal?: AbortSignal
}
```

**但它被 augmentation 扩展了**，`packages/core/agent/src/runtime-types.ts:18-23`：

```ts
declare module '@deepseek-ai/dsh-system-prompt' {
  interface AssembleContext {
    /** Agent for this assembly; absent on diagnostics. When present, `scope` must identify the same agent. */
    agent?: Agent
  }
}
```

并在 agent 派发时填充，`packages/core/agent/src/dispatch.ts:174-176`：

```ts
export function assembleContextFor(agent: Agent, signal?: AbortSignal): AssembleContext {
  return { agent, scope: agent, ...signal === undefined ? {} : { signal } }
}
```

于是有两条可行策略：

- **策略 A（推荐，官方同款）**：注册时闭包捕获 agent，`text` 内用闭包 agent 查 `ctx.agentTeams.tryMembership(agent)`。参考实现 `TAT/index.ts:168-190`：`const scoped = agent.ctx`（:169），`scoped.systemPrompt.section({...})`（:173-177），`scoped.systemPrompt.context({...})`（:178-190），其 `text` 内直接 `ctx.agentTeams.membership(agent)`（:183）——不读 `context.agent`。
- **策略 B**：全局注册一个 section，在 `text(context)` 里读 `context.agent`；必须处理 `undefined`（诊断性 assemble 无 agent），且类型可见性依赖是否引入 `dsh-agent` 的 augmentation。

每次求值：`SP/index.ts:658-667` 在 assemble 里逐条调用 `section.text(context)`；`SP/index.ts:673` + `SP/index.ts:380-383` 处理 context。**没有缓存**。

半回合刷新只刷 context 不刷 section：`SP/index.ts:582-602` 的 `refreshContext` 只重建 `contexts` 并 `return { ...assembly, contexts }`；`PromptContext` 的注释也写明是 "evaluated at assembly and admission refresh"（`SP/index.ts:84`）。=> 若希望提醒在回合中刷新，用 `context`；每轮一次够用则用 `section`。

空文本不会产生空标题：`renderPrompt` 有 `.filter(text => text.length > 0)`（`SP/index.ts:293`），`renderContextSections` 同样（`SP/index.ts:336`）。=> `text` 返回 `''` 是安全的不注入方式。

作用域与继承：`assemble` 用 `this.layers.chainLayers(scope)` 合并 scope 链，"Scoped sections shadow globals before the deterministic order sort"（`SP/index.ts:614-632`）。=> 全局注册的 section 对**所有** agent（含 teammate）生效；`agent.ctx` 上注册的 section 只对该 agent 生效。

## 6. 门禁：如何判定"处于 agent team 模式"（历史方案参考）

- 谁启用 agent team：**profile bundle 层**。`~/.dsh/profiles/web/package.json` 的 `dsh.profile.bundles` 明确列有 `@deepseek-ai/dsh-experimental-agent-team-profile`；`dsh --profile web --dump-config` 里由该 bundle 插入三个插件：`agent-team`（`@deepseek-ai/dsh-experimental-agent-team`）、`tool-agent-team`、`ui-agent-team`。
- 该 profile 层同时禁用 subagent 工具：`packages/experimental/agent-team-profile/cordis.patch.yml` 对 `tool-subagent-control`、`tool-subagent-list-agents`、`tool-subagent`、`tool-subagent-fork` 设 `disabled: true`；`--dump-config` 复核一致（`tool-subagent`、`tool-subagent-fork` 均 `disabled: true`）。
- 服务存在 = 插件加载的判据，不是"该 agent 是成员"的判据：`inject` 里的服务缺失时 cordis 不进入 ACTIVE，`vendor/cordis/src/fiber.ts:611-617` 的 `_refresh()` 只要任一注入服务缺失就置 `INACTIVE`，`fiber.ts:316-318` 在发布后逐个 `_checkImpl(name)` 再 `_refresh()`。=> 历史方案用 `export const inject = ['agentTeams']` 让插件在无 agent-team 的部署里根本不 apply；当前实现的 inject 是 `['commands', 'systemPrompt', 'subagents', 'tools']`（`tools` 是能力探测的软依赖：缺失时按探测失败降级，即 standard 档文案 + 每次 apply 一条 warn，不阻塞 apply）。
- `TeamService` 本身是**全局单例、无 per-agent 门禁**（`AT/index.ts:56-108`，构造函数即注册服务）。=> 服务存在只说明"部署有 agent team 能力"；某个 agent 是否成员仍必须每轮 `tryMembership` 判定。
- 实测风险：磁盘上的 profile 配置把 `tool-subagent`/`tool-subagent-fork` 置为 `disabled: true`，但当前运行中的会话仍暴露 `subagent`/`subagent_fork` 工具。=> **运行中的 host 早于当前磁盘配置启动**；不得用"配置文件内容"推断运行时行为，一律以运行时服务/结果为准。

## 7. role 判定伪代码

```ts
// 注册阶段（每个 agent 一次）
function install(agent, ctx) {
  const scoped = agent.ctx                                  // TAT/index.ts:169
  const role = () => ctx.agentTeams.tryMembership(agent)    // 同步、不抛错
  return scoped.systemPrompt.section({
    name: 'force-subagent-nudge',                           // 必须全局唯一，重复注册会抛
    order: scoped.systemPrompt.getSectionOrder('TEAM_POLICY'),
    text: () => {
      const m = role()
      if (m === undefined) return ''                        // 非成员：空串 => 被 SP/index.ts:293 过滤
      return m.role === 'lead' ? renderLead() : renderTeammate()
    },
  })
}
// 装载阶段
for (const agent of ctx.agents.list()) maybeInstall(agent)   // TAT/index.ts:422
ctx.on('agent/created', ({ agent }) => maybeInstall(agent))  // TAT/index.ts:423
ctx.on('agent/disposed', ({ agent }) => dispose(agent))      // TAT/index.ts:424
// maybeInstall 内先门禁：
//   if (installed.has(agent) || ctx.agentTeams.tryMembership(agent) === undefined) return   // TAT/index.ts:419
```

注意伪代码里"`text` 内再查一次 role"是有意为之：`text` 每轮求值（`SP/index.ts:658-667`），不能在安装时把 role 缓存成常量；而安装门禁与渲染门禁必须都做——前者避免给非成员注册 section，后者覆盖"agent 在安装后才改变身份/被回收"的窗口。

## 8. 风险清单

> 下列条目源自历史"按角色、per-agent scoped section"方案；其中 section 求值、唯一性、作用域的结论对当前全局 section 同样成立，当前实现不查 `tryMembership`。

1. **不要缓存 role**：`text` 每轮重算（`SP/index.ts:658-667`）；把 `tryMembership` 结果提到安装时求值一次，会让 teammate 在 phase 变更后仍渲染旧文案。
2. **必须用 `tryMembership`**：`membership()` 抛 `TEAM_NOT_MEMBER`（`AT/roster.ts:76-82`），在每次 assemble 的热路径上抛错会污染整个 system prompt 组装。
3. **必须传实时 Agent 引用**：`AT/roster.ts:90` 是引用相等校验；捕获过期引用会静默退化为 undefined（不注入），表现为"提示随机消失"。
4. **投影故障与"非成员"不可区分**：`AT/journal.ts:31-32` 的 throw 被 `AT/roster.ts:113-118` 吞成 `undefined`。若团队投影损坏，历史方案下本插件会静默不注入；这是刻意取舍（不让提醒逻辑否决 agent 生命周期），但排查时需要看 `agentTeams` 自身日志。
5. **section 名必须全局唯一**：重复注册抛错（`SP/index.ts:54`、`SP/index.ts:80` 注释 "a duplicate registration throws"）。同一 agent 重复安装会重复插入，须用 `Map<Agent, dispose>` 去重并按 `agent/disposed` 清理（`TAT/index.ts:417`、`:424-427`）。
6. **全局 vs scoped**：全局 `ctx.systemPrompt.section` 会给所有 agent（含 teammate）加上同一段文字，无法按角色区分；按角色必须用 `agent.ctx`（策略 A）。
7. **工具名兼容**：启用 agent-team-profile 的部署里 `tool-subagent`/`tool-subagent-fork` 被禁用（见 §6），teammate 提示若要求"派发 subagent"会指向不可用工具。文案需按部署能力区分或改用中性措辞。
8. **运行态 ≠ 磁盘配置**：见 §6 末条实测证据；任何"仅某种模式生效"的判断都必须以运行时服务/`tryMembership` 结果为准。

## 9. 未解疑问

1. 未找到"team 消息到达"的事件；当前门控已改为读宿主 `command/run` 事件，若上游后续新增消息级事件（如 `agent/message` 或 team 级事件），可改用事件驱动获得严格的一次性提醒语义。
2. `waitForChange` 等长轮询接口的语义未逐行核实到实现末行（仅确认首行取 membership，`AT/index.ts:199-200`）。
3. `teamPolicy(...)` 在 `TAT/index.ts:176` 是以**值**传入（非函数），推断为静态字符串，未逐行核实其定义。
4. 未做运行时实证：所有结论均为源码静态阅读 + `--dump-config` 输出核对，未在真实会话中断言渲染结果。
5. `AssembleContext.agent` 属于 augmentation 扩展（`runtime-types.ts:18-23`），第三方纯 JS 插件不引入类型也能在运行时读到；但该字段的稳定性依赖上游保留该 augmentation，非公开契约的一部分。

## 10. 子代理路由注入的锚点（`getProvider` / `capabilities` 判别）

`/using-agent-team` 开启时，插件包裹 `ctx.subagents.startActivation`，对**所有能接收子代理 `agentOptions` 的本地 in-process provider** 注入默认路由（`provider = 'dsh-opencode-go'` / `model = 'deepseek-v4.1-flash'`，可由插件 Config 的 `member` / `subagent` 字段分别配置；`enabled: false` 时完全透传）：显式 `provider` / `model` 一律被覆盖，`reasoningEffort` 一律删除，其余 `agentOptions` 字段（`maxTokens` 等）保留。成员判定 = `spec.childId` ∈ 父会话 `team/member` 事件登记的 `member.id` 集合（agent-team 在 `startActivation` 前写入该事件，`member.id` 就是预分配的 `childId`）；`childId` 存在本身不是判据。另两个必要条件是父会话 `/using-agent-team` 已开启，且该次激活所选 provider 的 `capabilities.agentOptions === true`。下列行号在 rc.5 树中核对。

**Config 与三条路由**（`index.js` 的 `export const Config` / `resolveConfig` / `DEFAULT_CONFIG` / `optionalRouteSchema` / `resolveRoute`；`reviewer` 是可选第三类）：

| Config 字段 | 默认值 | 注入语义 |
| :--- | :--- | :--- |
| `enabled` | `true` | `false` 时包裹直接 `original.call(this, spec)`：原 `spec` 对象原样转发，`agentOptions` 逐字段不变、`reasoningEffort` 不删、不被默认路由覆盖。 |
| `member.provider` / `member.model` | `dsh-opencode-go` / `deepseek-v4.1-flash` | `spec.childId` 命中 `memberIds(gateSession)`（root 会话 `team/member` 事件的 `member.id` 集合）时采用。 |
| `subagent.provider` / `subagent.model` | `dsh-opencode-go` / `deepseek-v4.1-flash` | 其余激活采用：无 `childId`，或带 `childId` 但不在成员集合里。 |
| `reviewer.provider` / `reviewer.model`（可选，全局或 `workspaces[key].reviewer`） | 无（`optionalRouteSchema` 两段默认空串，`DEFAULT_CONFIG` 不含 `reviewer` 键） | 仅当 `isReviewerActivation(spec, request)` 判定该激活是「审查代码」时才取用；`resolveRoute(live, workspaceKey, 'reviewer')` 返回 `undefined` 时 `kind` 保持 `member` / `subagent`，注入行为与引入该字段前完全一致。**以找问题为主旨的排查 / 审计 / 诊断任务下，只有纯「瞪眼」分析型子代理（只读代码 / 看 diff / 纯推理，不跑命令、不复现、不改文件）必须设为审查员**（优先显式使用 `REVIEWER_NAME_RE` 命名的 `reviewer` / `reviewer-1` / `*-reviewer`），走「审查代码模型」；**实操型子代理（跑命令、复现、抓日志、跑测试、连服务调试、改代码）用普通命名（`worker-1` / `debugger` / `investigator` 等）走默认成员 / 子代理路由**，不属审查员路由——这是正确口径而非路由丢失；实现任务开工前的勘察 / 摸底（先摸清结构、定位相关文件、理解现有实现）仍走预设的成员 / 子代理模型，不得把勘察误判为排查流。 |

配置优先于调用方显式传参（force 语义）：命中后 `agentOptions` 由 `{ ...request.agentOptions, provider: route.provider, model: route.model }` 组装并 `delete agentOptions.reasoningEffort`——调用方给的 provider/model 一定被覆盖，`maxTokens` 一类字段保留，入参 `spec` 不被就地改写。`resolveConfig` 对缺省与非法值（非字符串、空串、非布尔 `enabled`、非对象路由）逐项回退默认且不抛，返回副本，`DEFAULT_CONFIG` 不会被调用方污染。profile 覆盖写法：

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- id: dsh-force-subagent
  config:
    enabled: true
    member: { provider: dsh-opencode-go, model: deepseek-v4.1-flash }
    subagent: { provider: dsh-opencode-go, model: deepseek-v4.1-flash }
    # reviewer: { provider: dsh-opencode-go, model: deepseek-v4.1-flash }   # 可选：整行省略 = 审查代码的激活回退 member / subagent 路由
```

**`reviewer` 是可选第三类路由**：`optionalRouteSchema` 与 `routeSchema` 的唯一区别是默认值——两段空串而不是 `DEFAULT_ROUTE`，为的是让「没配 reviewer」在服务端保持 `undefined`；默认值填 `DEFAULT_ROUTE` 会让每次激活都强制覆盖。归一化在 `optionalRoute(value, location, warn)`：provider 与 model 都是非空字符串才算配置了；两段都空 / 缺失 / 非对象 → 返回 `undefined` 且 `resolveConfig` 不挂这个字段（`resolveConfig({})` 因此仍与 `DEFAULT_CONFIG` 深相等）；只配一半 → 整条忽略并按「配置位置」去重 warn 一次（全局 `reviewer` 与某个 `workspaces.<key>.reviewer` 各算一次），绝不注入「provider 配了、模型却是继承值」这种最难排查的残缺路由。`resolveRoute(settings, key, kind)` 对三类路由同一口径：`settings.workspaces[key][kind]` 存在就用它，否则取 `settings[kind]`；`kind = 'reviewer'` 时两层都没有就返回 `undefined`，由调用方回退该激活原本的 `member` / `subagent` 路由。

**审查代码激活的识别**（`isReviewerActivation(spec, request)`，三段从严到宽）：`spec.name` 非空时只认 `REVIEWER_NAME_RE`（`^(?:[a-z0-9-]+-)?reviewer(?:-\d+)?$|^(?:code-)?review(?:-\d+)?$`，即 `reviewer`、`reviewer-1`、`code-reviewer`、`adversarial-reviewer`、`review`、`code-review-1` 这一类），不命中就直接判否、绝不回落到 label；`name` 为空时才试 `request.agentPreset`（同一套名字语法）；两者都空才试 label——label 分支最前面先跑 `REVIEWER_HANDSON_LABEL_RE` 实操表达排他（`index.js` 的 `if (REVIEWER_HANDSON_LABEL_RE.test(label)) return false`，位于 `REVIEWER_LABEL_RE` / `REVIEWER_INVESTIGATION_LABEL_RE` / `REVIEWER_NAME_RE` 三条判据之前），命中即 false；name / agentPreset 分支在其之前已返回、不受影响（显式命名优先契约不变）——**判据只作用于没有 `name` / `agentPreset` 的激活（label 分支）；显式命名 `reviewer` / `reviewer-1` 等永远优先于任何 label 文案，这是用户可依赖的确定性通道**：label 任意位置出现实操表达（整体不区分大小写 `/i`；**绝大多数英文动词「动词 + 明确实操宾语」配对，保留的少数裸词要求排除标识符语境**——否则「`debug 模块`」「`observer 模式`」「`run 循环`」「`trace 采样`」这类代码标识符会被误判成实操，把纯代码审查 label 错误踢回默认模型，这正是本轮修复的回归；排除只认「词 + 近邻标识符名词」，「部署到测试环境复现」「压测复现内存泄漏」「用 strace 跟一下」这类近邻没有标识符名词的实操仍照判实操，不会矫枉过正。英文配对族宾语前容忍冠词 `the / a / an / this / that`，`run` 族另容忍至多 2 个形容词：`reproduc\w*`+`bug/issue/error/crash/failure/timeout/problem/behaviou?r/500/regression`；`run(?:ning)?`+`tests?/suites?/scripts?/commands?/builds?/lint/specs?/e2e/unit`；`debug(?:ging)?`+`crash/issue/error/bug/service/process/handler/app/server/test/code/build`；`trac\w*`+`request/calls?/process/execution/flow`；`restart\w*`+`service/server/app/process/daemon/container`；`observ\w*`+`behaviou?r/logs?/output/response/failure`；`profil\w*`+`memory/cpu/performance/flamegraph/app/process/allocation`，另有介词语境兜底 `\b(?:with|by|via|using)\s+profil\w*\b`（无宾语的 profiling 仍算实操）。英文裸词只保留本身即实操的词，但必须排除标识符语境：工具专名 `curl`/`gdb`/`strace`、`attach`、`instrument`——这五个词同时是代码标识符与审查对象的高频成分（「代码审查：attach 钩子实现」「代码审查：curl 封装实现」「代码审计：instrument 埋点设计」都是纯审查而非实操），词后 6 字符内一旦出现标识符类名词（`模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑`）即不判实操（`(?:curl|\bstrace\b|\bgdb\b|\battach\b|\binstrument\w*)(?![\s\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑))`）；排除只认「词 + 近邻标识符名词」，「用 strace 跟一下」这类近邻没有标识符名词的实操仍照判实操。其余：`execute`、`collect`/`capture`+有界距离`logs`、`stress-test`、`node *.js`、`perf record|top|stat`。中文族绑定宾语并对标识符形态加负向前视（与英文同理——防止把标识符误判为实操）：`复现(?![步骤])`/`调试(?![器])`/`断点(?!(?:逻辑|续))`/`采样(?!(?:逻辑|率))` 放过「复现步骤 / 调试器 / 断点逻辑 / 断点续传 / 采样逻辑 / 采样率」（「用 perf 采样」的采样后不是率，仍照判实操），`重启(?:一下|一次)?` 绑定`服务/服务器/应用/程序/进程/容器`（放过「重启后状态」）；`跑 / 运行 / 执行`+`e2e·集成测试·集成用例·单元测试·单元用例·单元·回归测试·冒烟测试·全量测试·接口测试·测试·用例·脚本·命令·程序·压测`（「单元」为本轮补入——「跑单元」缩写是终检类别反例；动词与宾语之间容忍 `一下/一遍/个/几/全部/所有` 等量词与空白，源码为 `(?:跑|运行|执行)(?:一下|一遍|个|几|全部|所有)?\s*(?:e2e|集成测试|集成用例|单元测试|单元用例|单元|回归测试|冒烟测试|全量测试|接口测试|测试|用例|脚本|命令|程序|压测)`）、`执行`+包管理器 / 测试运行器命令 `npm·pnpm·yarn·pytest·node·go test·make·mvn·gradle·./…`（源码为 `执行(?:一下)?\s*(?:npm|pnpm|yarn|pytest|node|go\s+test|make|mvn|gradle|\.\/\S+)`）、`执行一下`、`抓包`、`加日志`、`加(?:个|些)?打印`、`抓·看·读·打印·采集`+有界距离`日志`、`压测`、`压力测试`、`部署`——`抓包/加日志/压测/部署` 与 `curl/gdb/strace/attach/instrument` 都必须排除标识符语境（词后 6 字符内出现标识符类名词即不判实操，见上）、`连上`+有界距离`服务器`、连库调试是实操：`连(?:上)?`+`数据库·db·mysql·postgres·redis·mongodb·中间件`（源码为 `连(?:上)?\s*(?:数据库|db|mysql|postgres|redis|mongodb|中间件)`）、`观察`+有界距离`现象或日志`、`修改代码·改代码`（带否定前视，见下）、`perf record|top|stat`、`node *.js`）即判 `false`，回退默认成员 / 子代理路由。「改代码 / 修改代码」族带定长否定前视（lookbehind）`(?<![不别勿没未非修])(?<!禁止)(?<!不要)(?<!不用)(?<!不可)(?<!不得)(?<!无需)(?<!无须)(?<!不许)`：「不修改代码 / 禁止修改代码 / 不要改代码」这类只读约束是纯分析而非实操，不被排他误杀——「问题排查：只读取证，不修改代码」这类只读约束正例仍可按排查前缀命中 reviewer 判据（漏拦否定式属假阴性，回退默认路由，安全方向）。**结构性判据 S1–S5（本轮新增，枚举判据的兜底）**：枚举判据的宾语表永远补不完——runner（cargo / bazel / jest / phpunit…）、CLI 工具（top / netstat / wrk…）、英文测试类型词是开放集合，终检证明补了 e2e / 集成 / 单元仍漏「跑 smoke test」「执行 cargo test」「用 ab 压一下服务」「top 看 CPU」，而漏判代价不对称（实操成员被送进审查模型），故加五条有界、可证、线性回溯的结构性判据（以下引号内正则均为 `index.js` 源码子串）：**S1 动词 + ASCII 命令串**——`(?:跑|运行|执行)(?:一下|一遍|个|几|全部|所有)?\s*[a-zA-Z0-9._\/\-]+(?:\s+[a-zA-Z0-9._\/\-]+){0,2}(?=[\s:：，,。]|$)`：`跑|运行|执行` 后接 1–3 个 ASCII token（字符集 `[a-zA-Z0-9._/-]`，含 `.` `/` `-` 以覆盖 `./x.sh` 与路径），后接空白 / 标点 / 结尾前瞻——任意 runner（`cargo test`、`bazel build`、`jest`、`bash scripts/x.sh`）都命中，无需枚举 runner；token 类仅 ASCII，「执行 呢」之类绝不命中。**性能设计（勿「简化」）**：token 串必须写成 `[tok]+(?:\s+[tok]+){0,2}`——`\s+` 强制真实空白分隔；天真的 `(?:[tok]+\s*){1,3}` 允许 `\s*` 取空，同一段长 ASCII 串可被组合式切分，失败时 O(n²) 级回溯爆炸；当前写法失败回溯对 token 长度线性（50k 单 token 失败形态实测验证）。**S2 CLI 工具专名组**——`\b(?:perf|strace|ltrace|gdb|lldb|curl|wget|ab|wrk|hey|siege|jmeter|locust|k6|vegeta|tcpdump|wireshark|tshark|top|htop|atop|vmstat|iostat|netstat|ss|lsof|sar|dstat|traceroute|ping|dig|nslookup)(?![\w-])`：工具名本身即实操（无需宾语）；右边界用 `(?![\w-])` 而非 `\b`，防 `top-level` 这类连字符标识符被拆出工具名；裸词带标识符语境排除窗：词后 6 字符内出现标识符类名词（中文 14 词 `模块/实现/设计/封装/钩子/类/函数/方法/组件/配置/方案/率/续传/逻辑` + 英文 `hook/wrapper/helper` + 英文 `module/implementation/design/class/function/method/listener`，共 24 词）即不判实操——「代码审查：top 模块的实现」是审查对象不是命令，「问题排查：top 看 CPU」才是实操。**S3 英文测试类型词组**——`\b(?:unit|integration|e2e|smoke|regression|performance|benchmark|load|stress|acceptance)\s+(?:tests?|testing|suite|run|specs?)\b`：「run integration test」「stress test」无需逐词枚举测试类型。**S4 中文动词 + 英文测试名**——`(?:跑|运行|执行)\s*(?:一下\s*)?(?:unit|integration|e2e|smoke|regression|benchmark|performance)\s*(?:test|tests)?`：「跑 smoke test」「执行 performance」命中。**S5 口语实操**——`抓(?:一下|个)?包`、`(?:压一下|压一压|打一下|打流量|施压)`：同样带标识符语境排除窗（「代码审计：抓包钩子设计」是审查抓包钩子的设计而非抓包；「问题排查：抓包」是实操）。中文宾语表保留（它是中文动词的宾语侧，有界且条目少）；枚举的漏网由 S1–S5 兜底：任何「动词 + 命令状宾语」形态都被结构性判据接住。label 是未命名激活唯一的文本线索，旧判据分不出「纯瞪眼分析」与「实操排查」，带实操表达的排查 label（如「问题排查: 复现 xxx 并抓日志」）会被错送审查代码模型，用户投诉实操子代理被送进审查模型。**判据是结构性的（S1–S5 + 有界枚举），仍无法覆盖全部自然语言变体**：未被排他识别、又命中排查 / 审查前缀的实操表达仍会走审查路由（假阳性方向，是最有害的方向）；同时仍存在少量假阴性（把含标识符的纯审查 label 回退默认路由，方向安全）。因此**提示词命名纪律仍是主要防线**——每轮注入的提示要求只有纯「瞪眼」分析型子代理才命名 `reviewer` 家族、实操型子代理一律普通命名；本排他判据只是未命名激活的兜底网，不是完备覆盖的承诺。未命中排他前瞻时才走 label 判据三条：`REVIEWER_LABEL_RE`、`REVIEWER_INVESTIGATION_LABEL_RE`、`REVIEWER_NAME_RE`（整条 label 小写后本身就是一个 reviewer 名字）。`REVIEWER_INVESTIGATION_LABEL_RE` 锚定开头（`^\s*(?:please\s+)?` 只容忍前置空白与 `please` 礼貌前缀）、整体不区分大小写，识别纯排查/找问题/只读审计前缀——中文族 `问题排查`、`故障排查`、`缺陷排查`、`根因排查`、`代码排查`、`排查问题`、`排查故障`、`排查缺陷`、`排查根因`、`找问题`、`查找问题`、`定位问题`、`根因分析`、`故障诊断`、`代码诊断`、`代码审计`、`安全审计`、`架构审计`、`只读审计`、`只读排查`；英文族 `code` / `security` / `architecture` / `root[\s_-]*cause` 绑定 `audit` / `investigation` / `triage` / `diagnosis` / `troubleshooting`，以及 `investigat` / `diagnos` / `audit` / `troubleshoot` 带可选 `(?:e|ing)?` 后缀（`investigate` / `investigating` / `diagnose` / `diagnosing` / `audit` / `auditing` / `troubleshoot` / `troubleshooting`）绑定可选冠词（`the` / `this` / `that` / `a` / `an`）+ 宾语（`code` / `codebase` / `repo` / `repository` / `diff` / `pr` / `changes` / `bug` / `bugs` / `issue` / `issues` / `error` / `errors` / `crash` / `crashes` / `failure` / `failures` / `root[\s_-]*cause` / `problem` / `problems`）；词组之后必须紧跟结尾或分隔符（`$` / `[\s:：\-—(（]`），并严格排除实现/修复复合意图，不破坏 R13/R14/R16 边界契约（锚定开头、禁止任意位置子串匹配、实现类与非纯审查对象 label 一律不命中）：中文复合动词前瞻：排除 label 中任意位置出现 `排查并` / `定位并` / `诊断并` / `审计并` / `调查并` 或 `并修复` / `并修改` / `并改写` / `并解决` / `并实现` / `并重构` / `并开发`（如「排查并修复」）；中文修复动词前瞻：排除分隔符（`:` / `：` / `-` / `—` / `,` / `/` / `&` / `、` / `，`）或中文连接词（`然后` / `再`）后紧跟中文修复/实现动词（`修复` / `修改` / `改写` / `解决` / `实现` / `重构` / `开发`）——拦中文复合意图（如「问题排查:修复」「排查-修复」）；英文修复动词前瞻：排除分隔符（`:` / `：` / `-` / `—` / `,` / `/` / `&`）或英文连接词（`and` / `then` / `to` / `for`）+ 可选空白 + 可选冠词（`the` / `a` / `an`）+ 修复/实现动词（`fix` / `patch` / `implement` / `resolve` / `refactor` / `update` / `edit` / `develop` / `build` / `add`）或勘察/理解动词（`understand` / `learn` / `study` / `inspect` / `survey` / `explore` / `review` / `prepare` / `read`）——拦英文复合意图（如「investigate and fix」「investigate for fix」「investigate the codebase to understand it」）；bug/failure 后紧跟 fix 前瞻：排除 `bug` / `issue` / `error` / `crash` / `failure` 后紧跟 `fix` / `fixes` / `fixing` / `patch` / `patching` 的复合词（如「investigate crash fixing」「investigate failure patch」）——含否定词的纯只读约束（如「问题排查：只读取证，不修改代码」「investigate crash without fixing」）不被误杀，仍按纯排查前缀命中；中文对象词前瞻：覆盖全部 20 个中文排查/审计前缀（`问题排查` / `故障排查` / `缺陷排查` / `根因排查` / `代码排查` / `排查问题` / `排查故障` / `排查缺陷` / `排查根因` / `找问题` / `查找问题` / `定位问题` / `根因分析` / `故障诊断` / `代码诊断` / `代码审计` / `安全审计` / `架构审计` / `只读审计` / `只读排查`），紧跟 `[\s:：\-—]*` 连接符后接 `工具` / `面板` / `页面` / `功能` / `能力` / `脚本` / `系统` / `平台` / `服务` / `插件` / `开发` / `实现` / `修复` / `改造` / `重构`（15 个开发/实现对象词）一律判 `false`。按钮条件前瞻：`按钮` 不在静态清单中——仅当中文排查/审计前缀紧跟 `[\s:：\-—]*` + `按钮` + `[\s:：\-—]*` + 开发/实现类对象词（`工具` / `面板` / `页面` / `功能` / `能力` / `脚本` / `系统` / `平台` / `服务` / `插件` / `组件` / `开发` / `实现` / `修复` / `改造` / `重构`）时判 `false`（如「代码审计：按钮开发」「问题排查：按钮修复」「安全审计：按钮页面」）；裸「按钮」或「按钮 + 故障描述」仍是 A 类、判 `true`（如「问题排查：按钮无响应」「问题排查：按钮点击异常」「只读审计：按钮无法提交」）。理由：静态排除「按钮」会把 A 类必填正例 `问题排查：按钮无响应` 判成 `false`，故改为条件排除。英文对象词前瞻：英文排查/审计短语紧跟 `[\s:：\-—]*` 连接符后接 `tool` / `panel` / `button` / `page` / `feature` / `capability` / `script` / `ui` / `dashboard` / `log` / `widget` / `module`（单复数）同样判 `false`（如「代码排查工具开发」「审计面板」「investigate dashboard」「audit modules」）；勘察意图前瞻：排除 label 中任意位置出现勘察 / 摸底 / 调研 / 理解现状词表——中文勘察动词族（`勘察` / `摸底` / `调研` / `摸清` / `探查` / `探索` / `了解` / `熟悉` / `读懂` / `通读` / `梳理` / `初步掌握` / `先看一下` / `先看一下这个` / `看一下` / `看一眼`）与中文结构/现状对象（`代码结构` / `结构` / `架构` / `现有实现` / `实现细节` / `现状` / `方案`；「模块」「设计」先后刻意移出该词表——它们是代码标识符 / 模块名 / 分析对象名的高频组成部分，收进勘察对象词会把纯代码审查误判成勘察：「代码审计：日志采集模块」「代码审计：instrument 埋点设计」「代码审计：压测工具设计」这类纯分析 / 审查 label 会被误拦成勘察类、回退默认路由，而「代码排查: 先看一下这个模块」仍由勘察动词「看一下」兜住，「了解设计 / 熟悉设计 / 梳理设计 / 摸底设计」这类真正的勘察意图仍由勘察动词族兜住，故不需要它们）、英文勘察动词族（`recon` / `explore` / `survey` / `understand` / `familiarize` / `look into` / `inspect` / `assess` / `prepare` / `learn` / `walk through` / `read through`）与英文结构对象（`structure` / `design` / `architecture` / `implementation details` / `how ... works` / `codebase structure`）之一，即「勘察 / 摸底 / 调研 / 理解现状」类 label（如 `勘察代码结构`、`investigate the codebase structure`）一律判 `false`——「排查工具开发」「审计面板」这类实现/修复复合意图与非纯审查对象 label 因不命中纯前缀或被上述负向前瞻拦下，一律不命中。上述负向前瞻在 `index.js` 中按序排列，共 8 条（中文复合动词前瞻、中文修复动词前瞻、英文修复动词前瞻、bug/failure 后紧跟 fix 前瞻、中文对象词前瞻、按钮条件前瞻、英文对象词前瞻、勘察意图前瞻）。该判据只认「找问题主旨」前缀，理由同「宁可漏判、绝不误判」。`REVIEWER_LABEL_RE` 一律锚定在 label 开头——`^\s*(?:please\s+)?` 只容忍前置空白与 `please` 礼貌前缀，词组之后必须紧跟结尾 `$` 或分隔符 `[\s:：\-—(（]`；词组族为 ① `code[\s_-]*review(?:er)?`（`code review` / `code-review` / `codereview` / `code reviewer`），② `review` / `reviewing` 后必须接明确的代码审查宾语（可选冠词 `the` / `this` / `that` / `a` / `an`，宾语 `code` / `diff` / `pr` / `changes` / `impl\w*` / `patch` / `commit` / `pull request`，如 `review the diff`、`review impl`、`reviewing changes`），或整条 label 就是 `review` / `reviewing`（可带尾随空白），或 `review` / `reviewing` 紧跟冒号或左括号且其后只有**数字**轮次编号并到此结束（词族 `round` / `pass` / `iter` / `iteration` / `轮` / `第` / `批` / `次` + 可选空白 + 可选 `#` + **必需的数字**，或裸 `#数字` / 纯数字：命中 `review: round 2`、`review: pass 1`、`review: 第 3`、`review (第 3)`、`review (#3)`、`review (2)`；`review: round two`、`review: 3rd`、`review: 第 2 轮`、`review: 批次 7`、`review: round 2 附加说明` 判否——编号必须是数字且位于 label 结尾，缺冒号或左括号的 `review #3`、`review round 2` 同样判否）——带非代码宾语的写法（`review 需求文档`、`review 面板文案`、`review the docs`、`review 配置迁移`）一律判否，③ 中文族 `代码审查` / `审查代码` / `对抗审查` / `代码评审` / `评审代码`。**不做任意位置的子串匹配，旧版那条非锚定的 `REVIEWER_LABEL_PHRASE_RE`（`/\bcode[\s_-]+review(?:er)?\b/`）已删除**，审查词组只出现在 label 中间或末尾的实现类文案因此不命中。`spec.description` 从不参与判定；中文实现类 label（`实现审查代码模型`、`修复代码审查bug`）不命中。命中后 `kind = 'reviewer'`，`KIND_LABEL` 称它「审查代码」，注入语义与 `member` / `subagent` 完全相同（写顶层 `agentOptions`、删 `reasoningEffort`、rc.1 嵌套形状同步写回、入参 `spec` 不被就地修改）。补充设计说明：**显式 `name` 优先于 `label`**——若 Lead 显式把子代理命名为 `reviewer` / `reviewer-1` 等，即使 label 写的是勘察类文案，仍走审查代码模型；这是刻意的 tie-break（显式命名是 Lead 的明确意图），也是用户唯一可依赖的确定性通道——实操排他判据只作用于未命名激活，永远不覆盖显式 `reviewer-*` 命名，勘察流不误判靠提示词引导 + 未命名激活的 label 判据双通道保证（未命名激活才看 label，勘察词表触发勘察意图前瞻）。

**已知假阴性边界（刻意接受，方向安全）**：勘察对象词表 `REVIEWER_RECON_ZH_OBJECTS` 现行为 `代码结构|结构|架构|现有实现|实现细节|现状|方案`：「模块」「设计」先后刻意移出该词表——它们是代码标识符 / 模块名 / 分析对象名的高频组成部分，收进勘察对象词会把纯代码审查误判成勘察，「代码审计：日志采集模块」「代码审计：instrument 埋点设计」「代码审计：压测工具设计」都是纯分析 / 审查 label，实测均判 `true`；「方案」保留——「问题排查：现有方案」这类 label 是典型的「理解现状」勘察意图，必须回退默认（实测 `false`），把「方案」移出词表会让它变成 `true`（有害方向）。且勘察对象前瞻是**全文扫描**（不要求紧跟勘察动词），任何含「方案」的 label 即使前缀是审计族也会回退默认路由：实测「代码审计：部署方案」→ `false`、「代码审计：压测方案」→ `false`。对照例子：「代码审查：部署方案」→ `true`——「代码审查」前缀命中 `REVIEWER_LABEL_RE`，而 `isReviewerActivation` 内三条 label 判据按 `REVIEWER_LABEL_RE` → `REVIEWER_INVESTIGATION_LABEL_RE` → `REVIEWER_NAME_RE` 顺序求值，前者先短路、不受勘察判据影响。含「方案」的审计 label 回退默认属假阴性（安全方向），符合既有「宁可漏判、绝不误判」契约。

`Config` 根节点 `.volatile()`，可写命名空间即 entry id `dsh-force-subagent`；注入侧读取的是 `apply(ctx, config)` 时的快照；配置文件/设置页改动由 HMR 触发 dispose + 重新 apply，无需重启，只有插件源码改动需要重启 host。换新的 `model` 必须同时把它加进 `subagent-model-selection-settings.config.allowedModels`，否则核心在 `assertAllowedModelSelection` 抛「not allowed」。

| 锚点 | 语义 |
| :--- | :--- |
| `packages/subagent/subagent/src/index.ts:573-575` | `getProvider(name: string): SubagentProvider \| undefined`——公开访问器，按名查 provider 注册表（`list()` 见 `:581-583`）。插件用它取 `spec.provider` 对应的 provider 对象，再读 `capabilities`，不按 provider 名字硬编码。 |
| `packages/subagent/subagent/src/index.ts:631-651` | `assertCapabilities`：`request.agentOptions !== undefined` 而 `!provider.capabilities.agentOptions` 时抛 `SubagentError(..., 'UNSUPPORTED_CAPABILITY')`（文案 `does not support the "agentOptions" capability`）。这是「外部 provider 不能注入」的核心依据，也是插件判据必须与能力位一致的原因。 |
| `packages/subagent/subagent-fork-in-process/src/index.ts:61-62` | 能力声明形状：`readonly capabilities: SubagentCapabilities = { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true }`。`agentOptions: true` 表示该 provider 接受子代理 `agentOptions`（fork 与 in-process spawn 均如此）。 |
| `packages/subagent/tool-subagent/src/index.ts:172` | 工具层同一判据：`config.agentOptions` 非空而 `!subagentProvider.capabilities.agentOptions` 时直接报 `does not support child agentOptions`。 |
| `AT/roster.ts:264`（`childId` 在 `:266`） | teammate 启动调用 `ctx.subagents.startActivation({ delivery: 'parent', childId, provider, ... })`，并显式 `provider`。成员判定 = `spec.childId` ∈ root 会话 `team/member` 事件登记的 `member.id` 集合；`childId` 存在本身不是判据（普通 `subagent` / `workflow` 不传 `childId`，按子代理路由注入）。 |
| `packages/subagent/subagent/src/manager.ts:390` | `const agentOptions = resolveChildAgentOptions(parent, request.agentOptions, childDepth)`；入参 `spec.provider` 决定由哪个 provider 创建子代理。`request.agentOptions` 是插件注入值进入子代理路由的唯一入口。 |
| `packages/subagent/subagent/src/child-agent.ts:98-116` | 先铺 parent 的 `provider` / `model` / `reasoningEffort` / `maxTokens`（`:108-112`），再展开 `...requested`（`:113`）→ `request.agentOptions` 覆盖 parent 路由。 |
| `child-agent.ts:116-117` | 核心只在「路由确已变更**且**调用方未显式给 `reasoningEffort`」时删继承值。插件显式给了 provider/model，但调用方可能自带 `reasoningEffort`，因此插件侧必须自己删——不能指望核心兜底。 |
| `packages/settings/settings/src/index.ts:302-318`（`documentPath` 见 `:292`） | 可写命名空间怎么来：`describe()` 只列出 ACTIVE 且 `volatileForm(schema)` 非空（`:308`）的 profile entry，`ns` 就是 entry id（`:315`，本插件即 `dsh-force-subagent`）。写侧 `:385-388` 先要求 entry 至少有一个 volatile 字段，再逐路径拒绝非 volatile 字段（`Config field "…" is not volatile`），落盘目标即 `documentPath`（profile 的 `cordis.patch.yml`）。插件 Config 根节点 `.volatile()` 就是为了让 `enabled` / `member` / `subagent` 进入这个可写命名空间。 |

**为什么这是插件侧唯一有效缝**：子代理的 LLM 路由只在 `resolveChildAgentOptions` 里定案，输入只有 `parent` 与 `request`；插件不改 profile、不改 `TeamMembership` / journal，也不伪造 `childId`，只在激活入参上写 `agentOptions`。本插件是默认路由的**唯一**来源，不依赖 `dsh-plugin-subagent-director` 提供任何模型默认值。

**为什么外部 provider 不注入**：`acp` / `codex` / `claude-code` / `dsh-sdk` 的 `capabilities.agentOptions === false`（它们的 `agentOptions` 语义是「合并到自己的实例默认值」，见 `types.ts:163-166`），核心在 `assertCapabilities`（`:631-651`）直接以 `UNSUPPORTED_CAPABILITY` 拒绝带 `agentOptions` 的激活。插件因此原样放行：不注入、不 warn、不猜名字——判据只有能力位。

**失效模式**：会话状态不可读（无 session / 事件读不到 / 读取抛错）或 `getProvider` 抛错时，不注入、不抛、`ctx.logger.warn` 只打一次，命令与 `tools/pre-execute` 门禁不受影响；拿不到 provider（无 `getProvider` / 返回 `undefined` / 非对象）时同样不注入，但**不 warn**——provider 未注册不是插件故障。真实宿主的 `subagents` 服务是 traceable Proxy，每次读方法属性都返回新的函数 Proxy（保留 this 绑定），故 disposer 不做身份比较，而是 `delete` 本插件写在服务对象上的自有影子属性，让宿主 prototype 方法随之恢复（不回写原引用：那会留下自有影子属性永久遮蔽原型新方法）；卸载后再次 `apply` 会重新安装包裹，重复 `apply` 由 Symbol 守卫跳过并 warn 一次。需要随升级复核的口径只有一条：上游若把 `provider` 名换成新注册的 in-process provider，注入是否命中取决于其 `capabilities.agentOptions`，与名字无关。


## 11. 内置 skills：随包 provider 注册契约

插件包内 `skills/<name>/SKILL.md` 的 4 个技能（`team-adversarial-gatekeeper`、`team-lead-delegation`、`team-parallel-dispatch`、`team-recursive-orchestration`）由 `installSkillsProvider(ctx)` 注册进宿主 `skills` 服务，不需要把它们拷进 `~/.dsh/skills`。

| 契约点 | 实现 |
| :--- | :--- |
| 注册时机 | `apply` 内调用 `installSkillsProvider(ctx)`。优先 `ctx.inject(['skills'], child => …)` 延迟注入：插件的静态 `inject = ['commands', 'systemPrompt', 'subagents', 'tools']` **不含** `skills`——写进去会让没装 skill 层的宿主整个插件不 apply，门禁静默失效。`ctx.inject` 不是函数时退化到 `ctx.get('skills')`。 |
| provider 形状 | `createPackagedSkillProvider(skillsRoot, onError)` 返回宿主 `registerProvider` 的 create 回调：`{ name: 'dsh-force-subagent', list(options), get(candidate, options) }`。 |
| 候选字段 | `list()` 每项 = frontmatter 出的 `{ name, description, whenToUse?, invocation: { modelInvocable: true, userInvocable: true }, source: 'custom', provider: 'dsh-force-subagent', metadata? }` 加上 `rank: 550`、`locator`（该 skill 目录）、`path`（`SKILL.md`）。`rank` 低于宿主 `BUNDLED_SKILL_RANK = 600`（打包 provider 与本地 bundled 根共用的标准优先级）；`source` 是 prompt 可见的来源桶，不是优先级。 |
| 重名去重 | 宿主 skill registry 的真实契约是「**跨层由最近的一层直接胜出，`rank` 只在同一层内决定重名**」（`packages/skill/skill/src/index.ts` 的 `collectFresh`：「the nearest layer's same-name entry replaces the farther ones … Rank decides duplicates only within one layer」；`SkillCandidate.rank` 的注释同一口径）。provider 落在哪一层由它挂在哪决定——插件若挂在 agent preset 的 standing composition 上就落在该 preset 层。宿主侧常量：`BUNDLED_SKILL_RANK = 600`（同文件）、`USER_DSH_RANK = 400`、`USER_AGENTS_RANK = 500`（`packages/skill/skill-filesystem/src/index.ts`），这些 rank 只在各自层内比较，不能拿来跨层排序。条件式结论（不是无条件事实）：若本插件 provider 与 `~/.dsh/skills` 同在 global 层，两者同层时 400 更小，同名条目（`team-parallel-dispatch` 等）才由 `~/.dsh/skills` 那份胜出、本插件的 550 只在同层内胜过 bundled 根 600；若插件 provider 落在更近的层，同名会由本插件胜出，与 550 / 400 的大小无关。当前实际状态（2026-11-18 14:05 起）：`~/.dsh/skills/team-*` 四份旧拷贝已迁移到 `~/.dsh/backups/skills-team-20261118-140511/`，`~/.dsh/skills` 已无同名条目，因此当前命中的是随包 provider（550）；若日后把旧拷贝放回 `~/.dsh/skills`，同层按 rank 400 胜出。确认命中来源的步骤见 `docs/install.md` 的自检（按当前状态，它会显示随包版本）。 |
| 正文延迟读 | `list()` 只读 frontmatter，正文留到 `get(candidate)`：返回 `{ ...fields, resourceBase: { kind: 'directory', path: <locator> }, path: <SKILL.md>, content: <正文> }`，`resourceBase` 供宿主解析正文里的相对引用。 |
| 目录根 | `PACKAGED_SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'skills')`：包自身的装配事实，不是用户配置。`ENOENT`（本包没有 `skills` 目录）按空候选集合处理，不 warn。 |
| 名字 | frontmatter 的 `name`，缺省用目录名；必须匹配 `SKILL_NAME_RE`（小写字母 / 数字 / 连字符），否则该候选跳过并 warn。 |
| 降级 | 服务缺失（headless 组合 / 未装 skill 层的宿主）：`hasSkills` 为假就安静返回，不抛也不 warn，门禁、委派提示与路由注入照旧。真实的目录读取失败、SKILL.md 缺 frontmatter、名字非法，经 `warnSkills` 同一原因只 warn 一次（模块级 Set、每进程一次，按问题文案去重；同一问题在本进程内再次出现不会重复告警，重启 / 热重载重新 apply 后才重新计数）。 |
| 注销 | `inject` 路径的 provider 由该注入 scope 托管；退化路径把 `registerProvider` 返回的注销器交给 `ctx.effect(…, 'force-subagent:skills provider')`。插件 scope 销毁即注销。 |

四个技能正文已按 0.2.2-rc.2 的真实工具面收编：成员用 `subagent` / `subagent_fork` 拉起（无 `spawn_teammate`），看板用 `todo_write` 这类真实工具，模型与思考强度由 §10 的三张路由卡决定（派发调用不手动传 `provider` / `model` / `reasoning_effort`），审查员成员命名 `reviewer` 以命中「审查代码模型」。**以找问题为主旨的排查 / 审计 / 诊断任务下，四份技能一致要求按「子代理是否动手」二分：只有纯「瞪眼」分析型子代理（只读代码 / 看 diff / 纯推理，不跑命令、不复现、不改文件）必须为 `reviewer` 家族命名（`reviewer` / `reviewer-1` / `reviewer-2` / `audit-reviewer` 等）走「审查代码模型」；实操型子代理（跑命令、复现、抓日志、跑测试、连服务调试、改代码）用普通命名（`worker-1` / `debugger` / `investigator` 等）走默认成员 / 子代理模型——严禁整支队伍统一命名 reviewer；子任务按模块 / 检查维度 / 范围（`read_scopes`）互斥扇出，取证纪律：纯分析不跑命令、不复现、不改代码，实操可跑命令 / 复现 / 抓日志但不擅自修改业务代码；实现任务开工前的勘察 / 摸底（先摸清结构、定位相关文件、理解现有实现）仍走预设的成员 / 子代理模型，不得把勘察误判为排查流**；`team-adversarial-gatekeeper` 新增「模式 B：只读排查 / 找问题型审查员（Investigation Mode）」（交付契约：核心结论 + 精确 `file:line` 证据 + 触发路径/复现条件 + 已排除假设 + 修复建议），原有开发交付物对抗门禁模式（模式 A / Gatekeeper Mode）保持不变。
