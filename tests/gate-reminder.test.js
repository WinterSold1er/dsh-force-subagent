/**
 * task-22 软门禁（放行 + 提醒）与 flat 并行派发提示的专用测试。
 * 断言口径：
 *  - 软门禁（成员侧、wait_agent、已完成成员，以及 Lead 侧全部点名工具）：门禁命中后处理器不得返回 { kind:'deny' }，且必须调用 next 恰好一次（工具真的执行了）。
 *  - Lead 点名集合（取证工具 bash / pwsh / read / read_image / grep / glob / web_fetch / web_search
 *    + 实现工具 write / edit / apply_patch / str_replace_editor
 *    + 执行工具 run_code / terminal_open / terminal_read / terminal_send / terminal_signal，
 *    task-4 / task-8 / task-11）：
 *    判据命中同样只提醒、不拦截——提醒点名工具与出路 team_task_create / subagent，next 恰好一次；
 *    计数键 = 阶段（pre-dispatch / post-dispatch）+ 最后一个 turn/start 的下标 + 本轮真人消息条数 N：
 *    每段（每条真人消息之后）每阶段独立计数，第 1 次命中立即提醒，之后每累计 3 次（1、4、7…）再提醒一次；
 *    用户插话后 N 变化或新的 turn/start → 键变化 → 从第 1 次重新计数；派发后 read / grep / glob 豁免且不计数。
 *    Lead 提示词必须预先告知这套「提醒 + 放行」口径。
 *  - 提醒：调用方 Agent 的 inject 恰好收到 1 条 notice（source.form === 'notice'），正文以 [team-gate] 开头、
 *    点名被劝阻的工具，并给出正确做法（委派 / spawn 新成员 / 先登记任务 / 先处理已有结果）。
 *  - 去重：同一会话同一 key 反复命中只投递一次；不同已完成成员各投递一次。
 *  - 反例（证明断言不是恒真）：同一夹具把 Lead 开关换成 off → 0 条提醒；未命中判据的正常调用 → 0 条提醒。
 *  - fail-open：会话 Agent 没有 inject 方法、或 inject 抛错 → 工具仍放行（next 一次）且只 warn 一次。
 * 运行：node --test tests/gate-reminder.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply } = plugin

const GATE_EVENT = 'tools/pre-execute'
const COMMAND_NAME = 'using-agent-team'
const PREFIX = '[team-gate]'
const FINISHED_PREFIX = '[team-gate] TEAM_MEMBER_FINISHED:'

/** 本文件统一探测成 team 档：team_task_create 可见（看板流程 + 已完成成员门禁启用）+ 全套委派工具。 */
const TEAM_TOOL_NAMES = [
  'team_task_create', 'team_task_list', 'team_task_claim', 'team_task_update',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent', 'todo_write',
  'bash', 'read', 'grep', 'glob', 'write', 'edit', 'run_code', 'web_fetch', 'web_search', 'read_image', 'pwsh',
]
/** 本步 toolSet 的替身：capabilitiesFor 按它做探测缓存，必须是稳定对象。 */
const TOOL_SET = { id: 'test-tool-set' }

/** 真实 ctx 的最小形状（与 tests/mode-flat.test.js 同一套夹具）。 */
function createHost({ agentTeams, withToolsRegister = true } = {}) {
  const sections = []
  const registered = []
  const registeredTools = []
  const warnings = []
  const onCalls = []
  const toolsService = { definitions: () => TEAM_TOOL_NAMES.map((name) => ({ name })) }
  // withToolsRegister=false 模拟 tools 服务没有 register 方法的降级夹具（self_work_intent 静默降级场景）。
  if (withToolsRegister) toolsService.register = (definition) => { registeredTools.push(definition) }
  const ctx = {
    logger: { warn: (message) => { warnings.push(message) } },
    get: (service) => (
      service === 'systemPrompt' ? { section: (definition) => { sections.push(definition) } }
        : service === 'commands' ? { register: (definition) => { registered.push(definition) } }
          : service === 'agentTeams' ? agentTeams
            : service === 'tools' ? toolsService
              : undefined
    ),
    on: (...args) => { onCalls.push(args) },
    effect: (factory) => factory(),
    fiber: { uid: 'test-fiber' },
    settings: { configure: () => () => {} },
    inject: (deps, callback) => callback({
      effect: (factory) => factory(),
      fiber: { uid: 'test-fiber' },
      settings: { configure: () => () => {} },
      logger: ctx.logger,
    }),
  }
  return { ctx, warnings, onCalls, sections, registered, registeredTools }
}

const runEvent = (args) => ({ type: 'command/run', data: { name: COMMAND_NAME, args } })
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const toolCall = (name, callId = `call-${name}`) => ({ type: 'tool/call', data: { name, callId } })
const memberEvent = (id, name) => ({
  type: 'team/member',
  data: { version: 2, teamId: 'team-1', member: { id, name, role: 'teammate', phase: 'active' } },
})
const taskEvent = (id, status, revision = 1, ownerId) => ({
  type: 'team/task',
  data: {
    version: 2,
    teamId: 'team-1',
    task: { id, subject: `task ${id}`, status, revision, blockedBy: [], ...(ownerId === undefined ? {} : { ownerId }) },
  },
})

/** 带 notice 投递通道的会话 Agent：复刻宿主 Agent 的 agent.inject，notices 供断言提醒条数。 */
function agentOf({ id = 'a1', events = [], membership, brokenInject } = {}) {
  const agent = {
    id,
    session: { events },
    notices: [],
    membership,
    inject(message) {
      if (brokenInject !== undefined) throw new Error(brokenInject)
      this.notices.push(message)
    },
  }
  if (brokenInject === 'no-method') delete agent.inject
  return agent
}

const membershipOf = ({ role = 'teammate', id = 'm1', name = 'worker-1', rootEvents = [runEvent('on')] } = {}) => ({
  role,
  id,
  name,
  root: { session: { events: rootEvents } },
})

const applyGate = (mode) => {
  const host = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })
  apply(host.ctx, { mode })
  return host
}

/** 跑真实登记的门禁处理器；next 计数判定工具是否真的被放行。 */
async function runGate(host, tool, agent, args = {}, callId = `call-${tool}`) {
  const handlers = host.onCalls.filter(([event]) => event === GATE_EVENT).map(([, handler]) => handler)
  assert.equal(handlers.length, 1, `apply 必须恰好注册 1 个 ${GATE_EVENT} 处理器，实际 ${handlers.length} 个`)
  let nextCalls = 0
  const decisions = []
  let threw
  try {
    for (const handler of handlers) {
      decisions.push(await handler({ name: tool, arguments: args, callId, agent, toolSet: TOOL_SET, signal: new AbortController().signal }, () => { nextCalls += 1 }))
    }
  } catch (error) {
    threw = error
  }
  return { decisions, threw, nextCalls, notices: agent.notices ?? [] }
}

const noticeText = (notice) => notice?.content?.[0]?.text ?? ''

/** 放行 + 恰好一条提醒。 */
async function assertRemindedOnce({ tool, host, agent, args, callId }, { label, hint }) {
  const { decisions, threw, nextCalls, notices } = await runGate(host, tool, agent, args, callId)
  assert.equal(threw, undefined, `${label}：门禁处理器不得抛异常，实际 ${threw instanceof Error ? threw.message : String(threw)}`)
  assert.equal(decisions.filter((d) => d?.kind === 'deny').length, 0, `${label}：软门禁不得 deny，实际 ${JSON.stringify(decisions)}`)
  assert.equal(nextCalls, 1, `${label}：工具必须被放行（next 恰好一次），实际 ${nextCalls} 次`)
  assert.equal(notices.length, 1, `${label}：必须恰好投递 1 条提醒，实际 ${notices.length} 条`)
  const text = noticeText(notices[0])
  assert.ok(text.startsWith(PREFIX), `${label}：提醒必须以 ${PREFIX} 开头，实际「${text}」`)
  assert.equal(notices[0]?.source?.form, 'notice', `${label}：提醒必须走 notice 通道，实际 ${JSON.stringify(notices[0]?.source)}`)
  assert.match(text, new RegExp(tool), `${label}：提醒必须点名工具「${tool}」，实际「${text}」`)
  assert.match(text, hint, `${label}：提醒必须给出正确做法（命中「${hint}」），实际「${text}」`)
  return { notices }
}

test('门禁 1 Lead 取证门禁：本轮无派发就 read → 放行 + 一条点名提醒；同轮再取证不重复提醒，新的 turn/start 后再提醒一次；off 对照放行', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const host = applyGate('flat')
  const agent = agentOf({ id: 'lead-1', events })
  const first = await runGate(host, 'read', agent)
  assert.equal(first.decisions.filter((d) => d?.kind === 'deny').length, 0, `Lead 无派发取证不得返回 deny，实际 ${JSON.stringify(first.decisions)}`)
  assert.equal(first.nextCalls, 1, `取证必须放行（next 恰好一次），实际 ${first.nextCalls} 次`)
  assert.equal(agent.notices.length, 1, `必须投递一条提醒，实际 ${agent.notices.length} 条`)
  const reminder = noticeText(agent.notices[0])
  assert.match(reminder, /read/, `提醒必须点名被放行的工具，实际「${reminder}」`)
  assert.match(reminder, /team_task_create/, `提醒必须点名出路 team_task_create，实际「${reminder}」`)
  assert.match(reminder, /subagent/, `提醒必须点名出路 subagent，实际「${reminder}」`)
  // 同一轮再取证一次：判据仍命中、同样放行，但轮次令牌已记录 → 不再重复提醒。
  const again = await runGate(host, 'read', agent)
  assert.equal(again.nextCalls, 1, '第二次取证同样放行')
  assert.equal(agent.notices.length, 1, `同一轮不得重复提醒，实际 ${agent.notices.length} 条`)
  // 新的 turn/start（新的用户消息）到来：轮次令牌变化 → 再提醒一次。
  events.push(turnStart(2))
  const nextTurn = await runGate(host, 'read', agent)
  assert.equal(nextTurn.nextCalls, 1, '新一轮同样放行')
  assert.equal(agent.notices.length, 2, `新的 turn/start 后必须重新提醒一次，实际 ${agent.notices.length} 条`)
  // 反例：同一夹具把开关关掉，门禁完全不干预。
  const offHost = applyGate('flat')
  const offAgent = agentOf({ id: 'lead-off', events: [runEvent('on'), turnStart(1), runEvent('off'), turnStart(2)] })
  const off = await runGate(offHost, 'read', offAgent)
  assert.equal(off.nextCalls, 1, 'off 后必须放行')
  assert.equal(offAgent.notices.length, 0, `off 后不得投递提醒，实际 ${offAgent.notices.length} 条`)
})

test('门禁 1b Lead 本轮只有 team_task_create（没有派发）：bash 同样只提醒 + 放行（只建看板不算把活派出去）', async () => {
  const host = applyGate('flat')
  const agent = agentOf({ id: 'lead-2', events: [runEvent('on'), turnStart(1), toolCall('team_task_create')] })
  const { decisions, nextCalls, notices } = await runGate(host, 'bash', agent)
  assert.equal(decisions.filter((d) => d?.kind === 'deny').length, 0, `只建看板不下场派活，取证不得 deny，实际 ${JSON.stringify(decisions)}`)
  assert.equal(nextCalls, 1, `必须放行（next 恰好一次），实际 ${nextCalls} 次`)
  assert.equal(notices.length, 1, `必须投递一条提醒，实际 ${notices.length} 条`)
  assert.match(noticeText(notices[0]), /「bash」/, `提醒必须点名工具 bash，实际「${noticeText(notices[0])}」`)
})

test('门禁 2 flat 成员派子代理：放行 + 只提醒一次（点名 flat 模式与自己执行）', async () => {
  const host = applyGate('flat')
  const agent = agentOf({ id: 'mate-flat', membership: membershipOf({ rootEvents: [runEvent('on')] }) })
  await assertRemindedOnce({ tool: 'subagent', host, agent }, { label: 'flat 成员派子代理', hint: /自己执行/ })
  const again = await runGate(host, 'workflow', agent)
  assert.equal(again.nextCalls, 1, 'flat 下 workflow 同样放行')
  assert.equal(agent.notices.length, 1, `同一成员会话只提醒一次委派，实际 ${agent.notices.length} 条`)
})

test('门禁 3 nested 成员白名单外：放行 + 只提醒一次（点名委派）', async () => {
  const host = applyGate('nested')
  const agent = agentOf({ id: 'mate-nested', membership: membershipOf({ rootEvents: [runEvent('on')] }) })
  await assertRemindedOnce({ tool: 'bash', host, agent }, { label: 'nested 成员执行类工具', hint: /(委派|subagent)/ })
  const allowed = await runGate(host, 'read', agent)
  assert.equal(allowed.nextCalls, 1, 'nested 白名单内 read 必须放行')
  assert.equal(agent.notices.length, 1, `白名单内工具不得追加提醒，实际 ${agent.notices.length} 条`)
})

test('门禁 4 wait_agent 连续空转：第二次等待放行 + 只提醒一次', async () => {
  const events = [runEvent('on'), turnStart(1), toolCall('wait_agent', 'call-prev'), toolCall('wait_agent', 'call-self')]
  const host = applyGate('nested')
  const agent = agentOf({ id: 'lead-wait', events })
  await assertRemindedOnce(
    { tool: 'wait_agent', host, agent, callId: 'call-self' },
    { label: '相邻两次 wait_agent', hint: /list_agents|team_task_list/ },
  )
  // 反例：两次等待之间夹了有效动作 → 判据不成立，放行且不提醒。
  const busyHost = applyGate('nested')
  const busyAgent = agentOf({ id: 'lead-busy', events: [runEvent('on'), turnStart(1), toolCall('wait_agent', 'call-prev'), toolCall('list_agents', 'call-list'), toolCall('wait_agent', 'call-self')] })
  const busy = await runGate(busyHost, 'wait_agent', busyAgent, {}, 'call-self')
  assert.equal(busy.nextCalls, 1, '中间有有效动作时必须放行')
  assert.equal(busyAgent.notices.length, 0, `中间有有效动作不得提醒，实际 ${busyAgent.notices.length} 条`)
})

test('门禁 5 已完成成员：放行 + 每个已完成成员只提醒一次', async () => {
  const leadEvents = [
    runEvent('on'),
    memberEvent('m1', 'worker-1'),
    taskEvent('t1', 'completed', 2, 'm1'),
    memberEvent('m2', 'worker-2'),
    taskEvent('t2', 'completed', 2, 'm2'),
  ]
  const host = applyGate('flat')
  const lead = agentOf({ id: 'lead-finished', events: leadEvents, membership: membershipOf({ role: 'lead', id: 'lead-1', name: 'lead', rootEvents: leadEvents }) })
  await assertRemindedOnce(
    { tool: 'send_message', host, agent: lead, args: { agent: 'worker-1', message: '再改一轮' } },
    { label: 'Lead 发给已完成成员 worker-1', hint: /subagent/ },
  )
  assert.ok(lead.notices[0].content[0].text.startsWith(FINISHED_PREFIX), `提醒必须保留稳定前缀 ${FINISHED_PREFIX}`)
  const repeated = await runGate(host, 'send_message', lead, { agent: 'worker-1', message: '再改一轮' })
  assert.equal(repeated.nextCalls, 1, '第二次同样放行')
  assert.equal(lead.notices.length, 1, `同一已完成成员只提醒一次，实际 ${lead.notices.length} 条`)
  const other = await runGate(host, 'send_message', lead, { agent: 'worker-2', message: '换个活' })
  assert.equal(other.nextCalls, 1, '发给另一名已完成成员同样放行')
  assert.equal(lead.notices.length, 2, `不同已完成成员应各提醒一次，实际 ${lead.notices.length} 条`)
  // 反例：未完成成员（名下仍有 in_progress）不提醒。
  const busyHost = applyGate('flat')
  const busyEvents = [runEvent('on'), memberEvent('m3', 'worker-3'), taskEvent('t3', 'in_progress', 1, 'm3')]
  const busyLead = agentOf({ id: 'lead-busy-2', events: busyEvents, membership: membershipOf({ role: 'lead', id: 'lead-2', name: 'lead', rootEvents: busyEvents }) })
  const busy = await runGate(busyHost, 'send_message', busyLead, { agent: 'worker-3', message: '继续' })
  assert.equal(busy.nextCalls, 1, '未完成成员必须放行')
  assert.equal(busyLead.notices.length, 0, `未完成成员不得触发提醒，实际 ${busyLead.notices.length} 条`)
})

test('提醒投递失败不改变工具结果：无 inject 方法 / inject 抛错 → 放行 + warn 一次', async () => {
  const cases = [
    { label: '无 inject 方法', brokenInject: 'no-method' },
    { label: 'inject 抛错', brokenInject: 'inject boom' },
  ]
  for (const { label, brokenInject } of cases) {
    // 软门禁侧（flat 成员派子代理）才会走提醒通道；Lead 取证门禁已改为直接拒绝，不走 inject。
    const host = applyGate('flat')
    const agent = agentOf({
      id: 'mate-broken',
      events: [],
      brokenInject,
      membership: membershipOf({ id: 'mate-broken', name: 'worker-broken', rootEvents: [runEvent('on')] }),
    })
    const { decisions, threw, nextCalls } = await runGate(host, 'subagent', agent)
    assert.equal(threw, undefined, `${label}：投递失败不得把异常抛给调用方`)
    assert.equal(decisions.filter((d) => d?.kind === 'deny').length, 0, `${label}：不得 deny`)
    assert.equal(nextCalls, 1, `${label}：工具必须照常放行`)
    const remindWarns = host.warnings.filter((message) => /提醒/.test(message))
    assert.equal(remindWarns.length, 1, `${label}：必须恰好 warn 一次，实际 ${remindWarns.length} 次：${host.warnings.join(' | ')}`)
    assert.match(remindWarns[0], /\[force-subagent\]/, `${label}：warn 必须点名插件，实际「${remindWarns[0]}」`)
    assert.match(remindWarns[0], /放行/, `${label}：warn 必须说明放行后果，实际「${remindWarns[0]}」`)
  }
})

const PARALLEL_RULES = ['拆成互不依赖的小任务', '单轮内并行 subagent', 'write_scopes 互斥', '不要串行建一个等一个']

const sectionText = (host, agent) => {
  assert.equal(host.sections.length, 1, '必须恰好注册一个 systemPrompt section')
  // rc.2 文案按本步 toolSet 实时探测：必须带 toolSet，否则会走「探测失败 → standard 安全默认」而不是 team 档。
  return host.sections[0].text({ agent, toolSet: TOOL_SET })
}

test('flat 模式提示词：Lead 段要求「拆小任务 + 单轮并行 subagent + write_scopes 互斥 + 不串行」，成员段声明「不派子代理、自己执行、不等其它成员」', () => {
  const leadEvents = [runEvent('on')]
  const host = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })
  apply(host.ctx, { mode: 'flat' })
  const leadText = sectionText(host, agentOf({ id: 'prompt-lead', events: leadEvents }))
  const memberText = sectionText(host, agentOf({ id: 'prompt-member', events: [], membership: membershipOf({ rootEvents: leadEvents }) }))
  // Lead 段才是拆解 / 派发方：四条并行派发口径必须逐字写进 Lead 提示词。
  for (const rule of PARALLEL_RULES) {
    assert.ok(leadText.includes(rule), `Lead 段必须包含「${rule}」，实际提示词为：${leadText}`)
  }
  assert.match(leadText, /flat 模式/, 'Lead 段必须是 flat 模式提示词')
  // 成员段不重复拆解口径（成员不拆任务），但必须声明 flat 语义：不派子代理、自己执行、不等其它成员。
  assert.match(memberText, /flat 模式/, '成员段必须是 flat 模式提示词')
  assert.match(memberText, /不派子代理/, `成员段必须声明「不派子代理」，实际：${memberText}`)
  assert.match(memberText, /你自己执行/, `成员段必须声明自己执行分到的任务，实际：${memberText}`)
  assert.match(memberText, /不要等其它成员/, `成员段必须声明做完即交回、不等其它成员，实际：${memberText}`)
  // 反例：nested 成员段不得出现 flat 口径（断言不是恒真）。
  const nestedHost = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })
  apply(nestedHost.ctx, { mode: 'nested' })
  const nestedText = sectionText(nestedHost, agentOf({ id: 'prompt-nested', events: [], membership: membershipOf({ rootEvents: leadEvents }) }))
  assert.doesNotMatch(nestedText, /flat 模式/, 'nested 成员段不得出现 flat 口径')
})

/** dispatch_judgement 判断要求：【先判断】的结果与理由必须以工具调用 UI 呈现，不写成可见回复正文纯文本，也不只写在内部思考里。 */
const assertDispatchJudgement = (text, label) => {
  assert.ok(text.includes('dispatch_judgement'), `${label}：必须点名 dispatch_judgement 工具，实际：${text}`)
  assert.ok(text.includes('工具调用 UI'), `${label}：必须说明以工具调用 UI 呈现，实际：${text}`)
  assert.ok(text.includes('不要写成可见回复正文的纯文本'), `${label}：必须明确不要写成可见回复正文的纯文本，实际：${text}`)
  assert.ok(/不要只写在内部思考/.test(text), `${label}：必须明确不得只写在内部思考里，实际：${text}`)
  assert.ok(text.includes('调用任何其他工具之前'), `${label}：dispatch_judgement 必须在调用任何其他工具之前完成，实际：${text}`)
  assert.ok(/【先判断】的?结果|判断.*结果/.test(text) && /结果与理由|结果.*理由/.test(text), `${label}：必须写出判断结果与理由，实际：${text}`)
  assert.ok(text.includes('task_type') && text.includes('path') && text.includes('reason'), `${label}：必须点名 task_type / path / reason 三个字段，实际：${text}`)
  assert.ok(/任务类型|选择的路径|选择路径/.test(text) || text.includes('task_type'), `${label}：必须含任务类型与选择的路径，实际：${text}`)
  assert.ok(!text.includes('公屏'), `${label}：新契约不得再要求写公屏，实际：${text}`)
}

const assertNoDispatchJudgement = (text, label) => {
  assert.ok(!text.includes('dispatch_judgement'), `${label}：降级时不得点名 dispatch_judgement，实际：${text}`)
  assert.ok(!text.includes('公屏'), `${label}：降级时不得要求写公屏，实际：${text}`)
}

test('Lead 段提示词：【先判断】有序决策流程（调研/排查/对比/评估类必须派发 subagents；非调研类可先做最小范围编排调研；仅第 ② 步得出需要时才可 self_work_intent，调研类任务不得调用）', () => {
  const host = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })
  apply(host.ctx, { mode: 'flat' })
  const leadText = sectionText(host, agentOf({ id: 'prompt-judge-lead', events: [runEvent('on')] }))
  // 决策流程骨架：【先判断】 + 有序步骤（至少 ①②③ 三步结构）。
  assert.match(leadText, /【先判断/, `Lead 段必须含【先判断】有序决策流程，实际：${leadText}`)
  for (const step of ['①', '②', '③']) {
    assert.ok(leadText.includes(step), `Lead 段决策流程必须含步骤序号「${step}」（至少三步结构），实际：${leadText}`)
  }
  // 决策要素：调研类任务点名、非调研类最小范围编排调研。
  for (const keyword of ['调研', '对比', '评估', '编排', '最小范围']) {
    assert.ok(leadText.includes(keyword), `Lead 段决策流程必须含「${keyword}」，实际：${leadText}`)
  }
  assert.match(leadText, /subagents?/, `Lead 段决策流程必须点名委派出路 subagents，实际：${leadText}`)
  // register 可用（本夹具提供 tools.register）→ optOutReady=true：self_work_intent + 调研类任务不得调用。
  assert.match(leadText, /self_work_intent/, `register 可用时 Lead 段必须告知 self_work_intent，实际：${leadText}`)
  assert.ok(
    /调研类任务[\s\S]{0,200}不得调用/.test(leadText) || /不得调用[\s\S]{0,200}self_work_intent/.test(leadText),
    `register 可用时 Lead 段必须说明调研类任务不得调用 self_work_intent，实际：${leadText}`,
  )
  // 工具调用 UI 要求（flat + optOutReady）：判断结果与理由必须先调用 dispatch_judgement，以工具调用 UI 呈现。
  assertDispatchJudgement(leadText, 'flat/optOutReady Lead 段')
  // 降级夹具（withToolsRegister=false）：仍不点名 self_work_intent（既有口径保留），但决策流程与工具注册无关、必须存在。
  const degradeHost = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined }, withToolsRegister: false })
  apply(degradeHost.ctx, { mode: 'flat' })
  assert.equal(degradeHost.sections.length, 1, '降级夹具也必须恰好注册一个 systemPrompt section')
  const degradeText = degradeHost.sections[0].text({ agent: agentOf({ id: 'prompt-judge-degrade', events: [runEvent('on')] }), toolSet: TOOL_SET })
  assert.doesNotMatch(degradeText, /self_work_intent/, `register 缺失时 Lead 段不得点名 self_work_intent，实际：${degradeText}`)
  assert.match(degradeText, /【先判断/, `降级夹具的【先判断】决策流程必须存在（计数与文案流程与工具注册无关），实际：${degradeText}`)
  // dispatch_judgement 提示与工具注册绑定：降级（optOutReady=false）Lead 段不得点名工具，也不得要求写公屏。
  assertNoDispatchJudgement(degradeText, '降级/optOutReady=false Lead 段')
})

test('门禁口径：Lead 段必须预先告知「取证 + 实现 + 执行」会收到按段计数重提醒（每累计 3 次）并照常执行，成员段同为「放行 + 提醒」', () => {
  const host = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })
  apply(host.ctx, { mode: 'flat' })
  const leadText = sectionText(host, agentOf({ id: 'wording-lead', events: [runEvent('on')] }))
  const memberText = sectionText(host, agentOf({ id: 'wording-member', events: [], membership: membershipOf({ rootEvents: [runEvent('on')] }) }))
  // rc.2 文案不再逐个枚举工具名（被点名的工具由提醒正文按当次真实调用给出）：提示词只声明「取证 / 实现 / 执行 + mcp__*」口径。
  for (const category of ['取证', '实现', '执行']) {
    assert.ok(leadText.includes(category), `Lead 段必须声明「${category}」类工具会触发提醒，实际提示词：${leadText}`)
  }
  assert.match(leadText, /mcp__\*/, `Lead 段必须声明 mcp__* 等插件工具同样纳入提醒，实际：${leadText}`)
  assert.match(leadText, /\[team-gate\]/, `Lead 段必须给出提醒前缀 [team-gate]，实际：${leadText}`)
  assert.match(leadText, /提醒/, `Lead 段必须说明这些工具会收到提醒，实际：${leadText}`)
  assert.match(leadText, /工具照常执行/, `Lead 段必须说明工具照常执行（不是拒绝），实际：${leadText}`)
  // 持续重提醒口径（2026-12-18 设计稿）：首次命中立即提醒，之后每累计 3 次再提醒一次；旧「每段上限两次」口径不得残留。
  assert.match(leadText, /每累计 3 次/, `Lead 段必须说明重提醒周期（之后每累计 3 次受门禁调用会再提醒一次），实际：${leadText}`)
  assert.doesNotMatch(leadText, /每段上限两次|各最多收到一条|派发前最多提醒一次|派发后最多提醒一次/, `Lead 段不得再出现旧「每段上限两次」口径，实际：${leadText}`)
  // register 可用（本夹具提供 tools.register）→ 提示词必须告知 self_work_intent 关闭方式。
  assert.match(leadText, /self_work_intent/, `register 可用时 Lead 段必须告知 self_work_intent 关闭方式，实际：${leadText}`)
  assert.match(leadText, /新一轮[\s\S]*再提醒一次/, `Lead 段必须说明新的用户消息开新一轮后会再提醒一次，实际：${leadText}`)
  assert.match(leadText, /team_task_create[\s\S]*subagent/, `Lead 段必须给出出路 team_task_create → 单轮内并行 subagent，实际：${leadText}`)
  // 反例（断言不是恒真）：Lead 段与成员段都不得宣称硬拒绝。
  assert.doesNotMatch(leadText, /LEAD_EVIDENCE_DENIED|已被门禁拒绝|会被拒绝|会被硬拒|已被门禁拦/, `Lead 段不得宣称硬拒绝，实际：${leadText}`)
  assert.doesNotMatch(memberText, /已被门禁拒绝|会被拒绝|已被门禁拦/, `成员段不得宣称硬拒绝，实际：${memberText}`)
  for (const [name, text] of [['Lead 段', leadText], ['成员段', memberText]]) {
    assert.match(text, /放行但立即提醒|放行并投递|仍会成功|工具照常执行/, `${name}必须说明「放行 + 提醒」的软门禁口径`)
  }
  // 口径不随模式变松：nested 的 Lead 段同样预先告知「提醒 + 放行」。
  const nestedLeadHost = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })
  apply(nestedLeadHost.ctx, { mode: 'nested' })
  const nestedLeadText = sectionText(nestedLeadHost, agentOf({ id: 'wording-nested-lead', events: [runEvent('on')] }))
  assert.match(nestedLeadText, /\[team-gate\]/, `nested Lead 段必须同样给出提醒前缀 [team-gate]，实际：${nestedLeadText}`)
  assert.match(nestedLeadText, /工具照常执行/, `nested Lead 段必须同样说明工具照常执行，实际：${nestedLeadText}`)
  assert.doesNotMatch(nestedLeadText, /LEAD_EVIDENCE_DENIED|会被硬拒|会被拒绝|已被门禁拦/, `nested Lead 段不得宣称硬拒绝，实际：${nestedLeadText}`)
  for (const category of ['取证', '实现', '执行']) {
    assert.ok(nestedLeadText.includes(category), `nested Lead 段必须同样声明「${category}」类工具，实际：${nestedLeadText}`)
  }
  assert.match(nestedLeadText, /mcp__\*/, `nested Lead 段必须同样声明 mcp__* 工具口径，实际：${nestedLeadText}`)
  // 降级夹具：tools 服务没有 register 方法 → 静默降级（不新增任何 warn），提示词不点名 self_work_intent，
  // 但重提醒周期口径不变（计数与工具注册无关）。
  const degradeHost = createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined }, withToolsRegister: false })
  apply(degradeHost.ctx, { mode: 'flat' })
  assert.equal(degradeHost.sections.length, 1, '降级夹具也必须恰好注册一个 systemPrompt section')
  const degradeText = degradeHost.sections[0].text({ agent: agentOf({ id: 'wording-degrade', events: [runEvent('on')] }), toolSet: TOOL_SET })
  assert.doesNotMatch(degradeText, /self_work_intent/, `register 缺失时 Lead 段不得点名 self_work_intent，实际：${degradeText}`)
  assert.match(degradeText, /每累计 3 次/, `register 缺失不影响重提醒周期口径，实际：${degradeText}`)
  assert.deepEqual(degradeHost.warnings, [], `register 缺失必须静默降级，不得新增任何 warn，实际：${JSON.stringify(degradeHost.warnings)}`)
})

test('软门禁提醒正文（成员侧 flat，工具已执行）：不得沿用硬拒绝口径', () => {
  const gateHost = applyGate('flat')
  const agent = agentOf({ id: 'wording-gate', events: [], membership: membershipOf({ id: 'mate-wording', name: 'worker-wording', rootEvents: [runEvent('on')] }) })
  return runGate(gateHost, 'subagent', agent).then(({ notices }) => {
    const text = noticeText(notices[0])
    assert.doesNotMatch(text, /已被门禁拒绝|禁止直接执行/, '软门禁提醒正文不得沿用硬拒绝口径')
    assert.match(text, /本次已放行/, `软门禁必须说明本次已放行，实际「${text}」`)
  })
})
