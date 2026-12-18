# Lead 委派提醒：持续重提醒 + Lead 显式关闭（设计稿）

日期：2026-12-18
状态：待用户批准（批准前不改产品代码）

## 意图与原因

会话 `eac6cb16`（电视逐版本推送不测试）在 12-18 恢复后，turn 13 唯一一条真人消息
（seq 1487）之后，Lead 第一次调 `bash` 时门禁触发了一条 `[team-gate]` 提醒（seq 1492），
之后 09:38 → 10:00 连续 60 次 `bash` + 2 次 `job_kill` 全部静默放行，直到用户 10:00:20
追问「你为什么不使用subagent」才派发成员。

根因：提醒是「每段（每条真人消息之后）派发前 1 条 + 派发后 1 条」的软提醒且只提醒一次；
模型无视一次后，同段内没有任何后续压力、没有升级、没有不阻断的退出通道。

目标：
1. 在本段内让提醒持续出现：模型不能无视一次就静默做完整段。
2. 给 Lead 一个显式动作关闭本段提醒——「自己干」必须是有意申报（工具调用留在会话记录里，
   用户看得见），而不是忘记了委派。

## 目标 / 非目标

目标：
- 每段（每条真人消息之后）的派发前阶段与派发后阶段分别计数：首次命中受门禁工具立即提醒；
  之后每累计 3 次受门禁工具调用再提醒一次，直到本段结束。
- 新增 Lead 专用工具，暂名 `self_work_intent`，参数 `{ reason: string }`（必填）：
  调用成功后关闭当前段的 `[team-gate]` 提醒；下一条真人消息或新 turn 自动恢复提醒。
- 更新提醒文案与系统提示中的规则说明（含关闭方式、使用过的次数）。
- 更新测试与文档。

非目标：
- 不做任何 deny / 阻断；不改工具权限或工具面。
- 不改成员侧门禁、wait_agent 空转提醒等其他门禁。
- 不把关闭状态持久化到磁盘/跨宿主重启；不做跨会话关闭。
- 不改 team_task / goal / 团队共享看板机制。
- v1 不做「每条真人消息进入模型前的预告注入」：系统提示每轮已包含完整规则；实测模型在
  看到首条提醒后仍继续 bash，关键缺的是后续压力；而预告会对闲聊类消息也发「派发」指令、
  污染用户原文/增加 token。用「首次命中立即提醒 + 周期重提醒」替代。

## 方案与取舍

- 方案 A 阶梯式硬门禁（deny）：确定性最强，但要拒绝工具调用；历史 `6c22663` 硬拦 →
  `a6329bc` 当天改回软提醒，不选。
- 方案 B 持续升级软提醒 + Lead 显式关闭（已选）：不阻断任何工作流，改动集中在现有
  `tools/pre-execute` 门禁；风险是反复提醒仍可能被无视，用显式关闭把「故意自己做」留痕。
- 方案 C 工具面隔离（Lead 不注册执行工具）：最彻底，但要改宿主 preset/权限与验证方式，
  小活也必须起成员，不选。

关闭方式取「注册一个工具」而非 assistant 文本标记（不可靠）或复用 `/using-agent-team off`
（用户斜杠命令，模型不能调用）：工具调用自动落在会话事件流里，可审计。

## 设计细节

### 1. 计数与重提醒（`index.js`，`tools/pre-execute` Lead 门禁）

- 新增 `WeakMap<session, Map<string, number>> gateCounts`（与 `remindedKeys` 相同的会话对象
  生命周期，不落盘）。
- 受门禁判定沿用现有逻辑（`isOrchestrationTool` 之外；`read`/`grep`/`glob` 仅在已派发后豁免；
  会话未开启 `/using-agent-team` 或 `delegationTier === 'none'` 时保持现状）。
- 命中受门禁工具时：
  - `segmentKey = `${turnStart}:${humanMessageCount}``（现有 `turnAnchorFromEvents` 锚点）；
  - `phase = dispatched ? 'post-dispatch' : 'pre-dispatch'`；
  - `count = ++gateCounts[session][`${phase}:${segmentKey}`]`；
  - 当 `count === 1 || (count - 1) % GATE_REMIND_EVERY === 0` 时投递提醒（`GATE_REMIND_EVERY = 3`，
    1、4、7…）；其余命中只放行，不追加提醒。
- 新 turn（`turnStart` 变化）或用户插话（`humanMessageCount` 变化）→ key 变化，计数从 1 重新开始；
  派发后 phase 切换 → post 计数从 1 开始。
- 提醒仍走现有 `agent.inject` + `[team-gate]` notice 通道，只投递一次/每次计数点（同 key 不重复）。
- 若该会话已对本段关闭提醒（见 §2），直接 `return next()`，不计数也不提醒。

### 2. 新工具 `self_work_intent`（Lead 显式关闭本段提醒）

- 注册：`ctx.tools.register({ name, description, parameters, output, execute })`（rc.1 当前
  `register(tool)` 无 `when` 可见性谓词；工具全局可见，description 明确「仅在开启 Agent-Team
  强制委派提示的会话里由 Lead 使用；成员调用无效」）。`tools` 服务缺失或注册抛错时 fail-open
  （warn 一次），且提醒文案不再提这个工具（闭包标记 `optOutToolReady`）。
- 参数 schema：`{ reason: string }`，`reason` 必填且非空（`minLength: 1`，`additionalProperties: false`）。
- `execute(args, exec)`：
  1. `exec.agent.session` 缺失 / 成员身份（`membership.role === 'teammate'` 或
     `session.header.delegationDepth >= 1`）→ 返回 `{ ok: false, message: '仅 Lead 可用…' }`；
  2. 会话未开启 `/using-agent-team` → 返回 `{ ok: false, message: '本会话未开启…' }`；
  3. 用 `turnAnchorFromEvents` 算当前 `segmentKey`；写
     `selfWorkSegments.set(session, { segmentKey, reason, at: Date.now() })`；
     返回 `{ ok: true, message: '已关闭本段（当前真人消息之后）的 [team-gate] 提醒；下一条真人消息后自动恢复。' }`。
- 该工具加入门禁豁免（调用它本身不触发提醒）。
- 状态存放：`WeakMap<session, { segmentKey, reason, at }>`；宿主重启/插件重载即清零（默认恢复提醒）。

### 3. 文案

- `leadGateReminder` 增加命中计数与关闭提示：点名工具、本段第 N 次受门禁调用、正确做法，
  以及「若确实有意自己完成本段，调用 `self_work_intent` 写明 reason 关闭本段提醒（用户可见）；
  下一条真人消息后恢复。本次调用已放行；之后每累计 3 次受门禁调用会再提醒一次」。
  `optOutToolReady` 为 false 时不出现工具名。
- 派发后阶段（post-dispatch）与插话变体同样带计数与关闭提示。
- 系统提示 section（`leadGateSentence` / flat 附录）里「每段上限两次」的旧口径改为
  「首次命中立即提醒，之后每累计 3 次受门禁调用再提醒一次；Lead 可调用 `self_work_intent`
  关闭本段提醒（下一条真人消息后恢复）」。注意现有 `LEAD_NUDGE` 字数上限测试（约 650 字），
  同步校对。
- README「只提醒、不阻断」段、`docs/agent-team-api.md` 口径同步更新。

### 4. 测试（`node --test tests/`）

- 更新现有「每段恰好一条」类断言为计数口径。
- 新增：1→4→7 命中提醒、2/3 次静默、pre/post 计数独立、新 turn / 真人插话重置、
  `self_work_intent` 成功后本段静默、下一条真人消息恢复、参数缺失/空 reason 拒绝、
  成员/未开启会话调用被拒、注册失败时文案不提工具、工具自身调用不触发提醒。
- 反向检查：不改 `deny` 行为（软门禁不变量仍成立）。

## 工作量与风险

- 规模：小改动——`index.js` 门禁与工具注册 + 测试 + README/docs；无新依赖、不改宿主。
- 风险：提醒频率略增（观察到的 60 次连续 bash 会变成约 20 条提醒，文案短）；工具全局可见
  （宿主未来支持 `when` 再收窄）；内存态关闭不跨重启（按设计）；Lead 可能滥用关闭 →
  必填 reason 且调用记录在会话里，用户仍可用 `/using-agent-team off` 或直接干预。
