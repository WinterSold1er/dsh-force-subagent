/**
 * dispatch_judgement 工具契约（独立文件）：双注册与降级、门禁豁免、提示层三面、分工。
 * 与 lead-gate-recurring-reminder.test.js 的 R1/R20-R22 互补：那里钉 execute 与提醒计数细节，
 * 这里钉「两个 register 都成功才点名」「register 缺失 / 抛错的静默与单 warn」「section / 门禁 / notice
 * 三面一致」以及「dispatch 成功不关闭提醒、self_work_intent 仍可关闭」。
 * 运行：node --test tests/dispatch-judgement.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply } = plugin

const GATE_EVENT = 'tools/pre-execute'
const COMMAND_NAME = 'using-agent-team'
const SELF_WORK_TOOL = 'self_work_intent'
const JUDGEMENT_TOOL = 'dispatch_judgement'

const TEAM_TOOL_NAMES = [
  'team_task_create', 'team_task_list', 'team_task_claim', 'team_task_update',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent', 'todo_write',
  'bash', 'read', 'grep', 'glob', 'write', 'edit', 'run_code', 'web_fetch', 'web_search', 'read_image', 'pwsh',
]
const TOOL_SET = { id: 'dispatch-judgement-tool-set' }

const runEvent = (args) => ({ type: 'command/run', data: { name: COMMAND_NAME, args } })
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const toolCall = (name) => ({ type: 'tool/call', data: { name } })
const humanMessage = () => ({ type: 'user/message', data: { source: { kind: 'user' } } })

function createHost({ withToolsRegister = true, registerThrows, registerThrowsOn, toolNames = TEAM_TOOL_NAMES } = {}) {
  const warnings = []
  const onCalls = []
  const sections = []
  const commands = []
  const registeredTools = []
  let registerAttempts = 0
  const tools = { definitions: () => toolNames.map((name) => ({ name })) }
  if (withToolsRegister) {
    tools.register = (definition) => {
      registerAttempts += 1
      if (registerThrows !== undefined) throw new Error(registerThrows)
      // registerThrowsOn：第几次 register 抛错（1=第一个，2=第二个 dispatch_judgement）。
      if (registerThrowsOn !== undefined && registerAttempts === registerThrowsOn) {
        throw new Error(`register exploded on attempt ${registerAttempts}`)
      }
      registeredTools.push(definition)
    }
  }
  const services = {
    systemPrompt: { section: (definition) => { sections.push(definition) } },
    commands: { register: (definition) => { commands.push(definition) } },
    agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined },
    tools,
  }
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    effect: (factory) => factory(),
    fiber: { uid: 'test-fiber' },
    settings: { configure: () => () => {} },
    inject: (deps, callback) => callback({
      effect: (factory) => factory(),
      fiber: ctx.fiber,
      settings: ctx.settings,
      logger: ctx.logger,
    }),
    get: (service) => services[service],
    on: (...args) => { onCalls.push(args) },
  }
  return {
    ctx, onCalls, warnings, sections, commands, registeredTools,
    get registerAttempts() { return registerAttempts },
  }
}

function leadFixture(events, hostOptions) {
  const host = createHost(hostOptions)
  apply(host.ctx)
  const agent = {
    id: 'lead-1',
    session: { id: 'session-lead-1', snapshotEvents: () => events },
    notices: [],
    inject(message) { this.notices.push(message) },
  }
  return { host, agent, events }
}

async function callGate(host, tool, agent) {
  const handlers = host.onCalls.filter(([event]) => event === GATE_EVENT).map(([, handler]) => handler)
  assert.equal(handlers.length, 1, `apply 必须恰好注册 1 个 ${GATE_EVENT} 处理器，实际 ${handlers.length} 个`)
  let nextCalls = 0
  const decisions = []
  for (const handler of handlers) {
    decisions.push(await handler({
      callId: `call-${tool}`,
      name: tool,
      arguments: {},
      agent,
      toolSet: TOOL_SET,
      signal: new AbortController().signal,
    }, () => { nextCalls += 1; return Promise.resolve({ kind: 'allow', via: 'next' }) }))
  }
  assert.equal(nextCalls, 1, `${tool} 必须放行（next 恰好一次），实际 ${nextCalls} 次`)
  assert.equal(decisions.filter((d) => d?.kind === 'deny').length, 0, `${tool} 不得 deny`)
  return decisions
}

const reminderText = (notice) => String(notice?.content?.[0]?.text ?? '')

function sectionText(host, agent) {
  assert.equal(host.sections.length, 1, '必须恰好注册一个 systemPrompt section')
  return host.sections[0].text({ agent, toolSet: TOOL_SET })
}

function findTool(host, name) {
  const found = host.registeredTools.filter((tool) => tool?.name === name)
  assert.equal(found.length, 1, `必须恰好注册 1 个 ${name}，实际 ${found.length} 个`)
  return found[0]
}

function assertDispatchJudgement(text, label) {
  assert.ok(text.includes(JUDGEMENT_TOOL), `${label}：必须点名 ${JUDGEMENT_TOOL}，实际「${text}」`)
  assert.ok(text.includes('工具调用 UI'), `${label}：必须说明工具调用 UI 呈现，实际「${text}」`)
  assert.ok(text.includes('不要写成可见回复正文的纯文本'), `${label}：必须禁止可见回复正文纯文本，实际「${text}」`)
  assert.ok(/不要只写在内部思考/.test(text), `${label}：必须禁止只写在内部思考里，实际「${text}」`)
  assert.ok(text.includes('调用任何其他工具之前'), `${label}：必须在调用任何其他工具之前调用，实际「${text}」`)
  assert.ok(!text.includes('公屏'), `${label}：不得要求写公屏，实际「${text}」`)
}

function assertNoLeadToolNames(text, label) {
  assert.ok(!text.includes(JUDGEMENT_TOOL), `${label}：不得点名 ${JUDGEMENT_TOOL}，实际「${text}」`)
  assert.ok(!text.includes(SELF_WORK_TOOL), `${label}：不得点名 ${SELF_WORK_TOOL}，实际「${text}」`)
  assert.ok(!text.includes('公屏'), `${label}：不得要求写公屏，实际「${text}」`)
}

/** none 档：工具已注册时仍带 self_work_intent 关闭提示（R17/R18），但不得出现 dispatch_judgement 与公屏。 */
function assertNoDispatchOnly(text, label) {
  assert.ok(!text.includes(JUDGEMENT_TOOL), `${label}：不得点名 ${JUDGEMENT_TOOL}，实际「${text}」`)
  assert.ok(!text.includes('公屏'), `${label}：不得要求写公屏，实际「${text}」`)
  assert.ok(!/不要只写在内部思考/.test(text), `${label}：不得保留旧判断呈现要求，实际「${text}」`)
}

test('D1 双注册：register 恰好被调用两次且顺序为 self_work_intent → dispatch_judgement，两者都成功才就绪', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(host.registerAttempts, 2, `register 必须恰好调用两次，实际 ${host.registerAttempts} 次`)
  assert.deepEqual(host.registeredTools.map((tool) => tool?.name), [SELF_WORK_TOOL, JUDGEMENT_TOOL])
  assert.deepEqual(host.warnings, [], `双注册成功不得 warn，实际：${JSON.stringify(host.warnings)}`)
  const judgement = findTool(host, JUDGEMENT_TOOL)
  assert.equal(typeof judgement.execute, 'function')
  assert.equal(typeof judgement.output?.render, 'function')
  assert.deepEqual([...(judgement.parameters.required ?? [])].sort(), ['path', 'reason', 'task_type'])
  // 就绪可观察证明：section 与门禁提醒都点名 dispatch_judgement。
  const { host: readyHost, agent } = leadFixture([runEvent('on'), turnStart(1)])
  assertDispatchJudgement(sectionText(readyHost, agent), 'D1 ready section')
})

test('D2 register 缺失：两工具都不注册、无新 warn，section / 门禁提醒 / notice 都不点名两个工具', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { withToolsRegister: false })
  assert.equal(host.registerAttempts, 0, '没有 register 方法时不得尝试注册')
  assert.equal(host.registeredTools.length, 0)
  assert.deepEqual(host.warnings, [], `register 缺失必须静默降级，实际：${JSON.stringify(host.warnings)}`)
  assertNoLeadToolNames(sectionText(host, agent), 'D2 降级 section')
  await callGate(host, 'bash', agent)
  assert.equal(agent.notices.length, 1, '降级仍须提醒')
  assertNoLeadToolNames(reminderText(agent.notices[0]), 'D2 降级门禁提醒')
  // notice：先装配 section 产生快照，再跑命令；降级时 notice 不点名。
  const command = host.commands.find((definition) => definition.name === COMMAND_NAME)
  assert.ok(command, '必须注册 using-agent-team 命令')
  const injected = []
  const result = command.handler({ rawInput: 'on', agent: { id: 'cmd-agent', inject: (message) => injected.push(message) } })
  assert.equal(result.kind, 'success')
  assert.equal(injected.length, 1)
  assertNoLeadToolNames(injected[0]?.content?.[0]?.text ?? '', 'D2 降级 notice')
})

test('D3 register 抛错：单次 warn 含「注册失败」，提示不点名工具', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { registerThrows: 'register exploded' })
  assert.equal(host.registerAttempts, 1, '第一个 register 抛错后同一 try 块内第二个不得再尝试')
  assert.equal(host.registeredTools.length, 0)
  assert.equal(host.warnings.length, 1, `register 抛错必须恰好 warn 一次，实际 ${host.warnings.length} 条：${JSON.stringify(host.warnings)}`)
  assert.match(host.warnings[0], /注册失败/, `warn 必须含「注册失败」，实际「${host.warnings[0]}」`)
  assertNoLeadToolNames(sectionText(host, agent), 'D3 抛错 section')
  await callGate(host, 'bash', agent)
  assert.equal(agent.notices.length, 1)
  assertNoLeadToolNames(reminderText(agent.notices[0]), 'D3 抛错门禁提醒')
})

test('D4 门禁豁免：dispatch_judgement 经真实 pre-execute 处理器不提醒、不计数', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  await callGate(host, JUDGEMENT_TOOL, agent)
  assert.equal(agent.notices.length, 0, 'dispatch_judgement 自身调用不得触发提醒')
  await callGate(host, 'bash', agent)
  assert.equal(agent.notices.length, 1, '豁免后 bash 必须提醒')
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `bash 必须仍是第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
})

test('D5 提示层三面：section / 门禁三态 / notice（ready）都含 dispatch_judgement + 工具调用 UI + 禁止纯文本', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  assertDispatchJudgement(sectionText(host, agent), 'D5 section（leadNudge）')

  const pre = leadFixture([runEvent('on'), turnStart(1)])
  await callGate(pre.host, 'bash', pre.agent)
  assertDispatchJudgement(reminderText(pre.agent.notices[0]), 'D5 门禁未派发')

  const post = leadFixture([runEvent('on'), turnStart(1), toolCall('subagent')])
  await callGate(post.host, 'write', post.agent)
  assertDispatchJudgement(reminderText(post.agent.notices[0]), 'D5 门禁已派发')

  const interrupt = leadFixture([runEvent('on'), turnStart(1), humanMessage(), humanMessage()])
  await callGate(interrupt.host, 'bash', interrupt.agent)
  assertDispatchJudgement(reminderText(interrupt.agent.notices[0]), 'D5 门禁插话')

  const noticeFixture = leadFixture([runEvent('on'), turnStart(1)])
  sectionText(noticeFixture.host, noticeFixture.agent)
  const command = noticeFixture.host.commands.find((definition) => definition.name === COMMAND_NAME)
  const injected = []
  command.handler({ rawInput: 'on', agent: { id: 'cmd-agent', inject: (message) => injected.push(message) } })
  assert.equal(injected.length, 1)
  assertDispatchJudgement(injected[0]?.content?.[0]?.text ?? '', 'D5 notice（ready）')
})

test('D6 none 档（含插话）与降级都不含 dispatch_judgement 与公屏要求', async () => {
  const none = leadFixture([runEvent('on'), turnStart(1)], { toolNames: ['bash'] })
  await callGate(none.host, 'bash', none.agent)
  assertNoDispatchOnly(reminderText(none.agent.notices[0]), 'D6 none 门禁')
  const noneInterrupt = leadFixture([runEvent('on'), turnStart(1), humanMessage(), humanMessage()], { toolNames: ['bash'] })
  await callGate(noneInterrupt.host, 'bash', noneInterrupt.agent)
  assertNoDispatchOnly(reminderText(noneInterrupt.agent.notices[0]), 'D6 none 插话')
  // 降级 section 已在 D2 钉死；这里补降级 notice 经 section 快照后的口径。
  const degraded = leadFixture([runEvent('on'), turnStart(1)], { withToolsRegister: false })
  sectionText(degraded.host, degraded.agent)
  const command = degraded.host.commands.find((definition) => definition.name === COMMAND_NAME)
  const injected = []
  command.handler({ rawInput: 'on', agent: { id: 'cmd-agent', inject: (message) => injected.push(message) } })
  assert.equal(injected.length, 1)
  assertNoLeadToolNames(injected[0]?.content?.[0]?.text ?? '', 'D6 降级 notice')
})

test('D7 分工：dispatch_judgement 成功不关闭本段提醒，self_work_intent 成功仍可关闭', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  const judgement = await findTool(host, JUDGEMENT_TOOL).execute(
    { task_type: '实现类', path: '先做最小范围调研再派发', reason: '需要确认模块边界' },
    { agent },
  )
  assert.equal(judgement.ok, true, `dispatch_judgement 前置成功，实际 ${JSON.stringify(judgement)}`)
  await callGate(host, 'bash', agent)
  assert.equal(agent.notices.length, 1, 'dispatch 成功后提醒必须仍在')
  const selfWork = await findTool(host, SELF_WORK_TOOL).execute(
    { reason: '任务类型：实现；缺少编排信息：模块边界；自查范围：只读边界；派发后：按边界拆分派发' },
    { agent },
  )
  assert.equal(selfWork.ok, true, `self_work_intent 前置成功，实际 ${JSON.stringify(selfWork)}`)
  await callGate(host, 'bash', agent)
  await callGate(host, 'write', agent)
  assert.equal(agent.notices.length, 1, 'self_work_intent 成功后本段不得再提醒')
})

test('D8 第二个 register 抛错：第一个已注册但 optOutToolReady 保持 false，单 warn 且三面都不点名两个工具', async () => {
  // 实际语义（index.js 注册块）：两个 register 在同一 try 内、optOutToolReady 在第二个
  // register 之后才置 true；第二个抛错 → catch 只 warn 一次、就绪标志不置位，
  // 但第一个 self_work_intent 的注册已落袋（registeredTools 含它），文案仍按未就绪处理。
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { registerThrowsOn: 2 })
  assert.equal(host.registerAttempts, 2, '第二个 register 必须被尝试，实际尝试次数不是 2')
  assert.deepEqual(host.registeredTools.map((tool) => tool?.name), [SELF_WORK_TOOL],
    '第一个 register 已成功落袋，第二个未注册')
  assert.equal(host.warnings.length, 1, `register 抛错必须恰好 warn 一次，实际 ${host.warnings.length} 条：${JSON.stringify(host.warnings)}`)
  assert.match(host.warnings[0], /注册失败/, `warn 必须含「注册失败」，实际「${host.warnings[0]}」`)
  assert.match(host.warnings[0], /register exploded on attempt 2/, 'warn 必须带上第二次抛错的原文')
  assertNoLeadToolNames(sectionText(host, agent), 'D8 第二个抛错 section（leadNudge）')
  await callGate(host, 'bash', agent)
  assert.equal(agent.notices.length, 1, '未就绪仍须提醒')
  assertNoLeadToolNames(reminderText(agent.notices[0]), 'D8 第二个抛错门禁提醒（leadGateReminder）')
  const command = host.commands.find((definition) => definition.name === COMMAND_NAME)
  assert.ok(command, '必须注册 using-agent-team 命令')
  const injected = []
  const result = command.handler({ rawInput: 'on', agent: { id: 'cmd-agent', inject: (message) => injected.push(message) } })
  assert.equal(result.kind, 'success')
  assert.equal(injected.length, 1)
  assertNoLeadToolNames(injected[0]?.content?.[0]?.text ?? '', 'D8 第二个抛错 notice')
})

test('D9 dispatch_judgement execute：snapshotEvents 抛错（enabledIn/readEvents 失败）→ ok:false 且不抛异常', async () => {
  const host = createHost()
  apply(host.ctx)
  const agent = {
    id: 'lead-1',
    session: {
      id: 'session-lead-1',
      // 不给 events 数组：readEvents 只能走 snapshotEvents()，抛错即 enabledIn 抛错。
      snapshotEvents() { throw new Error('snapshot boom') },
    },
  }
  let result
  assert.doesNotThrow(() => { result = findTool(host, JUDGEMENT_TOOL).execute(
    { task_type: '实现类', path: '直接派发', reason: '边界清晰' },
    { agent },
  ) }, 'execute 必须收敛异常为 ok:false，不得抛错')
  assert.equal(result.ok, false, `读取失败必须 ok:false，实际 ${JSON.stringify(result)}`)
  assert.match(result.message, /读取会话事件失败/, `message 必须说明读取会话事件失败，实际「${result.message}」`)
  assert.match(result.message, /本次未记录【先判断】/, `message 必须说明本次未记录，实际「${result.message}」`)
  assert.match(result.message, /snapshot boom/, 'message 必须带上底层错误原文')
})
