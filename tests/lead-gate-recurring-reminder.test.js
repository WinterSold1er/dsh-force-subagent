/**
 * Lead 门禁「持续重提醒 + self_work_intent 显式关闭」契约测试（设计稿 2026-12-18-lead-gate-recurring-reminder-design.md）。
 * 契约（权威）：
 *   1. 计数与重提醒：Lead 门禁（tools/pre-execute）在每段（每条真人消息之后）分派发前 / 派发后两个阶段
 *      分别计数（计数键 = 阶段 + 最后一个 turn/start 下标 + 本轮真人消息条数 N）：
 *      第 1 次命中受门禁工具立即提醒，之后每累计 3 次（count===1 或 (count-1)%3===0，即 1、4、7、10…）
 *      再提醒一次；其它命中只放行、不提醒。新 turn/start 或真人插话（N 变化）→ 键变化 → 从第 1 次重新计数；
 *      派发后 phase 切到 post-dispatch 独立计数；read / grep / glob 在已派发后豁免且不计数。
 *      提醒文案：前缀 [team-gate] 提醒：、含「本次调用已放行」「本段第 N 次受门禁调用」与每累计 3 次说明；
 *      未派发含「还没有派发成员」、已派发含「本轮已派发成员，但你仍在亲自执行」、插话变体含「插话」。
 *   2. 新工具 self_work_intent：经 ctx.get('tools').register(tool) 注册（name='self_work_intent'，
 *      parameters.reason 必填非空 string，output schema 含 ok/message，execute(args, exec)）。
 *      成功 → ok:true，本段后续受门禁调用不再投递提醒（也不计数）；下一条真人消息或新 turn 自动恢复
 *      （新段从第 1 次重新提醒）。reason 缺失 / 空串 / 全空白 → ok:false 且不关闭；成员身份
 *      （membership.role==='teammate' 或 session.header.delegationDepth>=1）→ ok:false 含「仅 Lead」；
 *      未开启 /using-agent-team、无 session、无 turn/start → ok:false 不抛错。工具自身调用不触发提醒。
 *      2026-12-18「编排型自查」文案契约（worker-policy-impl）：description 必须写清编排型自查语义
 *      （含「编排」「调研」，并含「不得调用」或「先判断」约束）；reason 参数描述必须要求按【先判断】
 *      步骤化写明（含 ①②③④ 或「步骤」）；成功 message 契约为
 *      「已记录本段编排型自查声明并关闭 [team-gate] 提醒；下一条真人消息或新一轮开始后自动恢复。」
 *   3. 降级：tools 服务没有 register 方法 → 插件不崩、不新增任何注册相关 warn（静默降级），提醒文案
 *      不含 self_work_intent；register 抛错 → fail-open（不崩、warn 一次、文案不点名工具）。
 *   4. none 档（工具面探测不到任何委派工具）不豁免提醒与关闭提示：计数节律（1/4/7…）照常，
 *      optOutReady=true 时 none 档正文与插话变体同样追加 self_work_intent 关闭提示（与其它档位一致）。
 * 夹具风格与 tests/lead-gate-per-turn-reminder.test.js 一致：agent.inject 收集 notices、tools.definitions
 * 探测 team 档、toolSet 稳定对象；本文件额外捕获 tools.register 以断言注册契约与降级分支。
 * 运行：node --test tests/lead-gate-recurring-reminder.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply } = plugin

const GATE_EVENT = 'tools/pre-execute'
const COMMAND_NAME = 'using-agent-team'
const SELF_WORK_TOOL = 'self_work_intent'
const JUDGEMENT_TOOL = 'dispatch_judgement'

/** 探测成 team 档：team_task_create 可见 + 全套委派工具（提醒里的 team_task_create → subagent 出路依赖它）。 */
const TEAM_TOOL_NAMES = [
  'team_task_create', 'team_task_list', 'team_task_claim', 'team_task_update',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent', 'todo_write',
  'bash', 'read', 'grep', 'glob', 'write', 'edit', 'run_code', 'web_fetch', 'web_search', 'read_image', 'pwsh',
]
/** 本步 toolSet 的替身：capabilitiesFor 按它做探测缓存，必须是稳定对象。 */
const TOOL_SET = { id: 'recurring-tool-set' }

const runEvent = (args) => ({ type: 'command/run', data: { name: COMMAND_NAME, args } })
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const toolCall = (name) => ({ type: 'tool/call', data: { name } })
/** 真人用户消息：source.kind === 'user'，计入本轮真人消息条数 N。 */
const humanMessage = () => ({ type: 'user/message', data: { source: { kind: 'user' } } })

/**
 * createHost：withToolsRegister=false 模拟 tools 服务没有 register 方法（静默降级夹具）；
 * registerThrows 传入错误文本时 register 被调用即抛错（注册失败夹具）；
 * toolNames 自定义 tools.definitions 返回的工具面（如 ['bash'] → delegationTier 'none'）。
 */
function createHost({ withToolsRegister = true, registerThrows, toolNames = TEAM_TOOL_NAMES } = {}) {
  const warnings = []
  const onCalls = []
  const registeredTools = []
  const tools = { definitions: () => toolNames.map((name) => ({ name })) }
  if (withToolsRegister) {
    tools.register = (tool) => {
      if (registerThrows !== undefined) throw new Error(registerThrows)
      registeredTools.push(tool)
    }
  }
  const services = {
    systemPrompt: { section: () => {} },
    commands: { register: () => {} },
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
    on: (...args) => {
      onCalls.push(args)
    },
  }
  return { ctx, onCalls, warnings, registeredTools }
}

/** 一个夹具 = 一次 apply（独立计数状态）+ 一个 Lead 会话；events 数组可变，用于追加插话 / 新 turn。 */
function leadFixture(events, hostOptions) {
  const host = createHost(hostOptions)
  apply(host.ctx)
  const agent = {
    id: 'lead-1',
    session: { id: 'session-lead-1', snapshotEvents: () => events },
    notices: [],
    inject(message) {
      this.notices.push(message)
    },
  }
  return { host, agent }
}

async function callGate(host, tool, agent) {
  const handlers = host.onCalls.filter(([event]) => event === GATE_EVENT).map(([, handler]) => handler)
  assert.equal(handlers.length, 1, `apply 必须恰好注册 1 个 ${GATE_EVENT} 处理器，实际 ${handlers.length} 个`)
  let nextCalls = 0
  const next = () => {
    nextCalls += 1
    return Promise.resolve({ kind: 'allow', via: 'next' })
  }
  const decisions = []
  let threw
  try {
    for (const handler of handlers) {
      decisions.push(await handler({
        callId: `call-${tool}`,
        name: tool,
        arguments: {},
        agent,
        toolSet: TOOL_SET,
        signal: new AbortController().signal,
      }, next))
    }
  } catch (error) {
    threw = error
  }
  return { nextCalls, decisions, threw }
}

/** 命中判据后的放行判据：不抛异常、恰好一条决策且来自 next()、无 deny、next 恰好一次。 */
async function assertAllowed(host, tool, agent, label) {
  const { nextCalls, decisions, threw } = await callGate(host, tool, agent)
  assert.equal(threw, undefined, `${label} / ${tool}：门禁处理器不得抛异常，实际抛出：${threw instanceof Error ? threw.message : String(threw)}`)
  assert.equal(decisions.length, 1, `${label} / ${tool}：必须恰好一条门禁决策，实际 ${decisions.length} 条`)
  assert.deepEqual(decisions[0], { kind: 'allow', via: 'next' }, `${label} / ${tool}：必须放行且返回值来自 next()，不得 deny，实际：${JSON.stringify(decisions[0])}`)
  assert.equal(nextCalls, 1, `${label} / ${tool}：next 必须恰好 1 次，实际 ${nextCalls} 次`)
}

const reminderText = (notice) => String(notice?.content?.[0]?.text ?? '')

/** 从注册捕获里取出 self_work_intent 工具定义（必须恰好注册一次）。 */
function findSelfWorkTool(host) {
  const found = host.registeredTools.filter((tool) => tool?.name === SELF_WORK_TOOL)
  assert.equal(found.length, 1, `必须恰好注册 1 个 ${SELF_WORK_TOOL} 工具，实际 ${found.length} 个`)
  return found[0]
}

/** 从注册捕获里取出 dispatch_judgement 工具定义（必须恰好注册一次）。 */
function findJudgementTool(host) {
  const found = host.registeredTools.filter((tool) => tool?.name === JUDGEMENT_TOOL)
  assert.equal(found.length, 1, `必须恰好注册 1 个 ${JUDGEMENT_TOOL} 工具，实际 ${found.length} 个`)
  return found[0]
}

/** 提醒文案的契约要点逐条核对（注册成功夹具专用）。 */
function assertReminderContract(text, label, statePattern) {
  assert.match(text, /^\[team-gate\] 提醒：/, `${label}：提醒前缀必须是「[team-gate] 提醒：」，实际「${text}」`)
  assert.match(text, /本次调用已放行/, `${label}：必须说明本次调用已放行（软门禁不拦截），实际「${text}」`)
  assert.match(text, /本段第 \d+ 次受门禁调用/, `${label}：必须点明本段受门禁调用计数，实际「${text}」`)
  assert.match(text, /每累计 3 次/, `${label}：必须说明重提醒周期（每累计 3 次再提醒一次），实际「${text}」`)
  assert.match(text, statePattern, `${label}：必须命中状态文案「${statePattern}」，实际「${text}」`)
  // 2026-12-18「编排型自查」关闭提示契约：新 optOutHint 必须点明调研边界、编排语义与不得调用约束。
  assert.match(text, /self_work_intent/, `${label}：注册成功时提醒必须给出 self_work_intent 关闭方式，实际「${text}」`)
  assert.match(text, /reason/, `${label}：关闭提示必须说明要写明 reason，实际「${text}」`)
  assert.match(text, /调研/, `${label}：关闭提示必须点明调研类任务边界（「调研」），实际「${text}」`)
  assert.match(text, /编排/, `${label}：关闭提示必须点明编排型自查语义（「编排」），实际「${text}」`)
  assert.match(text, /不得调用/, `${label}：关闭提示必须说明不得调用约束（如调研类任务不得调用 self_work_intent），实际「${text}」`)
}

/** dispatch_judgement 判断要求：具备委派工具且两工具注册成功时，必须先调用该工具以工具调用 UI 呈现，不写可见回复正文纯文本、不只写在内部思考里。 */
function assertDispatchJudgement(text, label) {
  assert.ok(text.includes('dispatch_judgement'), `${label}：必须点名 dispatch_judgement 工具，实际「${text}」`)
  assert.ok(text.includes('工具调用 UI'), `${label}：必须说明以工具调用 UI 呈现，实际「${text}」`)
  assert.ok(text.includes('不要写成可见回复正文的纯文本'), `${label}：必须明确不要写成可见回复正文的纯文本，实际「${text}」`)
  assert.ok(/不要只写在内部思考/.test(text), `${label}：必须明确不得只写在内部思考里，实际「${text}」`)
  assert.ok(text.includes('调用任何其他工具之前'), `${label}：dispatch_judgement 必须在调用任何其他工具之前完成，实际「${text}」`)
  assert.ok(/【先判断】的?结果|判断.*结果/.test(text) && /结果与理由|结果.*理由/.test(text), `${label}：必须写出判断结果与理由，实际「${text}」`)
  assert.ok(text.includes('task_type') && text.includes('path') && text.includes('reason'), `${label}：必须点名 task_type / path / reason 三个字段，实际「${text}」`)
  assert.ok(!text.includes('公屏'), `${label}：新契约不得再要求写公屏，实际「${text}」`)
}

function assertNoDispatchJudgement(text, label) {
  assert.ok(!text.includes('dispatch_judgement'), `${label}：不得点名 dispatch_judgement，实际「${text}」`)
  assert.ok(!text.includes('公屏'), `${label}：不得要求写公屏，实际「${text}」`)
  assert.ok(!/不要只写在内部思考/.test(text), `${label}：不得保留旧判断呈现要求，实际「${text}」`)
}

/* ────────────────────────── 1. 注册契约 ────────────────────────── */

test('R1 self_work_intent 注册契约：register 收到 name / parameters.reason（必填非空 string）/ output(ok,message) / execute', () => {
  const host = createHost()
  apply(host.ctx)
  const tool = findSelfWorkTool(host)
  assert.equal(tool.name, SELF_WORK_TOOL, `工具名必须是 ${SELF_WORK_TOOL}`)
  assert.equal(typeof tool.description, 'string')
  assert.ok(tool.description.length > 0, 'description 不得为空')
  // 2026-12-18「编排型自查」契约：description 必须写清编排型自查语义——调研类任务不得调用（或按【先判断】步骤判断）。
  assert.match(tool.description, /编排/, `R1：description 必须含「编排」语义（编排型自查），实际「${tool.description}」`)
  assert.match(tool.description, /调研/, `R1：description 必须含「调研」类任务边界，实际「${tool.description}」`)
  assert.ok(
    /不得调用/.test(tool.description) || /先判断/.test(tool.description),
    `R1：description 必须含「不得调用」或「先判断」约束（调研类任务不得调用），实际「${tool.description}」`,
  )
  assert.equal(tool.parameters?.type, 'object', 'parameters 必须是 object schema')
  assert.ok(Array.isArray(tool.parameters.required) && tool.parameters.required.includes('reason'), 'reason 必须在 required 里')
  const reasonSchema = tool.parameters.properties?.reason
  assert.equal(reasonSchema?.type, 'string', 'reason 必须是 string')
  assert.ok(Number(reasonSchema?.minLength) >= 1, `reason 必须 minLength>=1（非空），实际 minLength=${reasonSchema?.minLength}`)
  // reason 参数描述必须要求按【先判断】步骤化写明（①②③④ 或明确的步骤化要求）。
  const reasonDescription = String(reasonSchema.description ?? '')
  assert.ok(
    /[①②③④]/.test(reasonDescription) || /步骤/.test(reasonDescription),
    `R1：reason 参数描述必须要求按【先判断】步骤写明（含 ①②③④ 或「步骤」），实际「${reasonDescription}」`,
  )
  const outputProps = tool.output?.schema?.properties ?? {}
  assert.equal(outputProps.ok?.type, 'boolean', 'output schema 必须含 ok:boolean')
  assert.equal(outputProps.message?.type, 'string', 'output schema 必须含 message:string')
  assert.equal(typeof tool.execute, 'function', '必须提供 execute(args, exec)')
  assert.deepEqual(host.warnings, [], `注册成功不得产生任何 warn，实际：${JSON.stringify(host.warnings)}`)
  // 同一注册块紧随其后注册 dispatch_judgement：恰好两个工具、顺序固定，两者都成功才就绪。
  assert.deepEqual(host.registeredTools.map((registered) => registered?.name), [SELF_WORK_TOOL, JUDGEMENT_TOOL],
    `必须恰好注册 self_work_intent 与 dispatch_judgement 两个工具且顺序固定，实际：${JSON.stringify(host.registeredTools.map((registered) => registered?.name))}`)
  const judgement = findJudgementTool(host)
  assert.equal(judgement.name, JUDGEMENT_TOOL)
  assert.equal(typeof judgement.description, 'string')
  assert.ok(judgement.description.length > 0, 'dispatch_judgement description 不得为空')
  assert.match(judgement.description, /工具调用 UI/, `R1：dispatch_judgement description 必须说明工具调用 UI 呈现，实际「${judgement.description}」`)
  assert.match(judgement.description, /不要写成可见回复正文的纯文本/, `R1：dispatch_judgement description 必须禁止可见回复正文纯文本，实际「${judgement.description}」`)
  assert.equal(judgement.parameters?.type, 'object', 'dispatch_judgement parameters 必须是 object schema')
  assert.deepEqual([...(judgement.parameters.required ?? [])].sort(), ['path', 'reason', 'task_type'],
    `dispatch_judgement required 必须恰好为 task_type / path / reason，实际：${JSON.stringify(judgement.parameters.required)}`)
  assert.equal(judgement.parameters.additionalProperties, false, 'dispatch_judgement additionalProperties 必须为 false')
  for (const field of ['task_type', 'path', 'reason']) {
    const schema = judgement.parameters.properties?.[field]
    assert.equal(schema?.type, 'string', `dispatch_judgement ${field} 必须是 string，实际：${JSON.stringify(schema)}`)
    assert.ok(Number(schema?.minLength) >= 1, `dispatch_judgement ${field} 必须 minLength>=1，实际 minLength=${schema?.minLength}`)
  }
  const judgementOutput = judgement.output?.schema ?? {}
  assert.equal(judgementOutput.properties?.ok?.type, 'boolean', 'dispatch_judgement output schema 必须含 ok:boolean')
  assert.equal(judgementOutput.properties?.message?.type, 'string', 'dispatch_judgement output schema 必须含 message:string')
  assert.deepEqual([...(judgementOutput.required ?? [])].sort(), ['message', 'ok'], 'dispatch_judgement output required 必须为 ok / message')
  assert.equal(judgementOutput.additionalProperties, false, 'dispatch_judgement output additionalProperties 必须为 false')
  assert.equal(typeof judgement.output?.render, 'function', 'dispatch_judgement output 必须提供 render')
  assert.equal(typeof judgement.execute, 'function', 'dispatch_judgement 必须提供 execute(args, exec)')
})

/* ────────────────────────── 2. 计数与重提醒 ────────────────────────── */

test('R2 连续 10 次 bash：第 1、4、7、10 次提醒，第 2、3、5、6、8、9 次静默（共 4 条）', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  for (let i = 1; i <= 10; i += 1) await assertAllowed(host, 'bash', agent, `R2 第 ${i} 次`)
  assert.equal(agent.notices.length, 4, `R2：10 次命中只应在 1、4、7、10 提醒（共 4 条），实际 ${agent.notices.length} 条`)
  const counts = agent.notices.map((notice) => (reminderText(notice).match(/本段第 (\d+) 次受门禁调用/) ?? [])[1])
  assert.deepEqual(counts, ['1', '4', '7', '10'], `R2：提醒必须落在第 1、4、7、10 次计数点，实际 ${JSON.stringify(counts)}`)
  for (const [index, notice] of agent.notices.entries()) {
    assertReminderContract(reminderText(notice), `R2 第 ${index + 1} 条提醒`, /还没有派发成员/)
  }
  assert.deepEqual(host.warnings, [], `R2：正常计数不得产生 warn，实际：${JSON.stringify(host.warnings)}`)
})

test('R3 连续 6 次 bash → 恰好 2 条提醒：第 1 次与第 4 次（文案含「本段第 4 次受门禁调用」）', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  for (let i = 1; i <= 6; i += 1) await assertAllowed(host, 'bash', agent, `R3 第 ${i} 次`)
  assert.equal(agent.notices.length, 2, `R3：6 次命中只应在第 1、4 次提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `R3：首条提醒必须是第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[1]), /本段第 4 次受门禁调用/, `R3：第二条提醒必须点明第 4 次计数，实际「${reminderText(agent.notices[1])}」`)
})

test('R4 派发前 / 派发后独立计数：pre 第 1 次提醒后派发，post 第 1、4 次各提醒（合计 3 条）', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'R4 pre 第 1 次')
  assert.equal(agent.notices.length, 1, `R4：pre 第 1 次必须提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /还没有派发成员/, `R4：pre 提醒必须是未派发态文案，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `R4：pre 提醒必须从第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
  // 派发成员（DISPATCH_TOOLS）→ phase 切到 post-dispatch，计数独立从 1 开始。
  events.push(toolCall('subagent'))
  await assertAllowed(host, 'bash', agent, 'R4 post 第 1 次')
  assert.equal(agent.notices.length, 2, `R4：post 第 1 次必须独立提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /本轮已派发成员，但你仍在亲自执行/, `R4：post 提醒必须点明「本轮已派发」态，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /本段第 1 次受门禁调用/, `R4：post 计数必须从第 1 次独立开始，实际「${reminderText(agent.notices[1])}」`)
  // post 第 2、3 次静默；第 4 次再提醒。
  await assertAllowed(host, 'bash', agent, 'R4 post 第 2 次')
  await assertAllowed(host, 'bash', agent, 'R4 post 第 3 次')
  assert.equal(agent.notices.length, 2, `R4：post 第 2、3 次命中必须静默，实际 ${agent.notices.length} 条`)
  await assertAllowed(host, 'bash', agent, 'R4 post 第 4 次')
  assert.equal(agent.notices.length, 3, `R4：post 第 4 次必须再提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[2]), /本段第 4 次受门禁调用/, `R4：post 第二条提醒必须点明第 4 次计数，实际「${reminderText(agent.notices[2])}」`)
  assert.match(reminderText(agent.notices[2]), /本轮已派发成员，但你仍在亲自执行/, `R4：post 第二条提醒必须保持已派发态文案，实际「${reminderText(agent.notices[2])}」`)
})

test('R5 已派发后 read / grep / glob 豁免且不计数：3 次校验后 bash 仍是 post 第 1 次（提醒）', async () => {
  const events = [runEvent('on'), turnStart(1), toolCall('subagent')]
  const { host, agent } = leadFixture(events)
  for (const tool of ['read', 'grep', 'glob']) await assertAllowed(host, tool, agent, `R5 校验 ${tool}`)
  assert.equal(agent.notices.length, 0, `R5：已派发后校验类豁免不得提醒，实际 ${agent.notices.length} 条`)
  await assertAllowed(host, 'bash', agent, 'R5 校验后 bash')
  assert.equal(agent.notices.length, 1, `R5：校验豁免后 bash 必须仍是 post 第 1 次提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `R5：校验工具不得消耗 post 计数，实际「${reminderText(agent.notices[0])}」`)
})

test('R6 新 turn/start 重置计数：上一段已累计到第 4 次，新段从第 1 次重新提醒（不走插话变体）', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  for (let i = 1; i <= 4; i += 1) await assertAllowed(host, 'bash', agent, `R6 turn1 第 ${i} 次`)
  assert.equal(agent.notices.length, 2, `R6：上一段应有第 1、4 次共 2 条提醒，实际 ${agent.notices.length} 条`)
  events.push(turnStart(2))
  await assertAllowed(host, 'bash', agent, 'R6 turn2 第 1 次')
  assert.equal(agent.notices.length, 3, `R6：新 turn 第 1 次必须重新提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[2]), /本段第 1 次受门禁调用/, `R6：新 turn 必须从第 1 次重新计数，实际「${reminderText(agent.notices[2])}」`)
  assert.doesNotMatch(reminderText(agent.notices[2]), /插话了一条新指令/, `R6：新 turn 无真人消息（N=0）不得使用插话变体，实际「${reminderText(agent.notices[2])}」`)
})

test('R7 真人插话重置计数：同段第 2、3 次静默后插话 → 新段第 1 次提醒（插话变体）；机器消息不重置', async () => {
  const events = [runEvent('on'), turnStart(1), humanMessage()]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'R7 段1 第 1 次')
  await assertAllowed(host, 'bash', agent, 'R7 段1 第 2 次')
  await assertAllowed(host, 'bash', agent, 'R7 段1 第 3 次')
  assert.equal(agent.notices.length, 1, `R7：同段第 2、3 次命中必须静默，实际 ${agent.notices.length} 条`)
  // 插话：同一 turn 内追加真人消息 → N 变化 → 新段从第 1 次重新计数。
  events.push(humanMessage())
  await assertAllowed(host, 'bash', agent, 'R7 插话后第 1 次')
  assert.equal(agent.notices.length, 2, `R7：插话后新段第 1 次必须提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /插话/, `R7：N >= 2 的提醒必须是插话变体（含「插话」），实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /本段第 1 次受门禁调用/, `R7：插话后必须从第 1 次重新计数，实际「${reminderText(agent.notices[1])}」`)
  // 对照：机器消息不计入 N → 插话段第 2 次命中仍静默（防递归）。
  events.push({ type: 'user/message', data: { source: { kind: 'system-reminder' } } })
  await assertAllowed(host, 'bash', agent, 'R7 机器消息后第 2 次')
  assert.equal(agent.notices.length, 2, `R7：机器消息不得触发重提醒，实际 ${agent.notices.length} 条`)
})

/* ────────────────────────── 3. self_work_intent execute ────────────────────────── */

test('R8 成功关闭：ok:true；本段后续受门禁调用（bash/read/write）全部静默且不计数；新真人消息后恢复并从第 1 次重新提醒', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'R8 关闭前第 1 次')
  assert.equal(agent.notices.length, 1, `R8：关闭前第 1 次命中必须提醒，实际 ${agent.notices.length} 条`)
  const tool = findSelfWorkTool(host)
  const result = await tool.execute({ reason: '这段只是收尾核对，确实需要我自己完成' }, { agent })
  assert.equal(result.ok, true, `R8：合法 reason 必须 ok:true，实际 ${JSON.stringify(result)}`)
  assert.equal(typeof result.message, 'string')
  assert.ok(result.message.length > 0, 'R8：成功返回必须带 message')
  // 2026-12-18「编排型自查」契约：成功 message =「已记录本段编排型自查声明并关闭 [team-gate] 提醒；下一条真人消息或新一轮开始后自动恢复。」
  assert.match(result.message, /已记录本段编排型自查声明/, `R8：成功文案必须说明已记录编排型自查声明，实际「${result.message}」`)
  assert.match(result.message, /关闭 \[team-gate\] 提醒/, `R8：成功文案必须说明关闭 [team-gate] 提醒，实际「${result.message}」`)
  assert.match(result.message, /下一条真人消息或新一轮开始后自动恢复/, `R8：成功文案必须说明自动恢复条件，实际「${result.message}」`)
  // 本段静默且不计数的可观察证明：连续 4 次受门禁调用（若仍计数，第 4 次会触发再提醒点）。
  for (const gated of ['bash', 'read', 'write', 'bash']) await assertAllowed(host, gated, agent, `R8 关闭后 ${gated}`)
  assert.equal(agent.notices.length, 1, `R8：关闭后本段不得再投递任何提醒，实际 ${agent.notices.length} 条`)
  // 下一条真人消息 → 声明失效，恢复提醒且新段从第 1 次重新计数。
  events.push(humanMessage())
  await assertAllowed(host, 'bash', agent, 'R8 恢复后第 1 次')
  assert.equal(agent.notices.length, 2, `R8：新真人消息后必须恢复提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /本段第 1 次受门禁调用/, `R8：恢复后必须从第 1 次重新计数，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /插话/, `R8：恢复后的提醒 N >= 2 必须走插话变体，实际「${reminderText(agent.notices[1])}」`)
})

test('R9 关闭后新 turn 自动恢复：关闭当段从未提醒过，新 turn 第 1 次命中重新提醒', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  const tool = findSelfWorkTool(host)
  const result = await tool.execute({ reason: '本段由我自己收尾' }, { agent })
  assert.equal(result.ok, true, `R9：合法 reason 必须 ok:true，实际 ${JSON.stringify(result)}`)
  await assertAllowed(host, 'bash', agent, 'R9 关闭后同段')
  await assertAllowed(host, 'write', agent, 'R9 关闭后同段 write')
  assert.equal(agent.notices.length, 0, `R9：关闭后同段不得投递提醒，实际 ${agent.notices.length} 条`)
  events.push(turnStart(2))
  await assertAllowed(host, 'bash', agent, 'R9 新 turn 第 1 次')
  assert.equal(agent.notices.length, 1, `R9：新 turn 必须自动恢复提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `R9：新 turn 必须从第 1 次重新计数，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /还没有派发成员/, `R9：新 turn 未派发态文案，实际「${reminderText(agent.notices[0])}」`)
})

test('R10 reason 缺失 / 空串 / 全空白 → ok:false 且不关闭提醒（后续命中照常提醒）', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  const tool = findSelfWorkTool(host)
  for (const [label, args] of [['缺失', {}], ['空串', { reason: '' }], ['全空白', { reason: '   \t  ' }]]) {
    const result = await tool.execute(args, { agent })
    assert.equal(result.ok, false, `R10 ${label} reason：必须 ok:false，实际 ${JSON.stringify(result)}`)
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0, `R10 ${label} reason：message 不得为空`)
    assert.match(result.message, /编排|【先判断】|步骤/, `R10 ${label} reason：message 必须体现编排型自查新语义，实际「${result.message}」`)
    assert.doesNotMatch(result.message, /有意亲自完成|有意自己干/, `R10 ${label} reason：message 不得再出现旧措辞，实际「${result.message}」`)
  }
  // 拒绝关闭后提醒未被吞掉：第 1 次命中照常提醒。
  await assertAllowed(host, 'bash', agent, 'R10 拒绝后 bash')
  assert.equal(agent.notices.length, 1, `R10：拒绝关闭后提醒必须照常投递，实际 ${agent.notices.length} 条`)
})

test('R11 成员身份拒绝：membership.role=teammate 或 session.header.delegationDepth>=1 → ok:false 含「仅 Lead」', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host } = leadFixture(events)
  const tool = findSelfWorkTool(host)
  const teammate = {
    id: 'mate-1',
    session: { id: 'session-mate', snapshotEvents: () => events },
    membership: { role: 'teammate', id: 'team-1', name: 'worker-1', root: { session: { snapshotEvents: () => events } } },
  }
  const byMembership = await tool.execute({ reason: '我是成员' }, { agent: teammate })
  assert.equal(byMembership.ok, false, `R11 teammate：必须 ok:false，实际 ${JSON.stringify(byMembership)}`)
  assert.match(byMembership.message, /仅 Lead/, `R11 teammate：拒绝文案必须含「仅 Lead」，实际「${byMembership.message}」`)
  const byDepth = {
    id: 'sub-1',
    session: { id: 'session-sub', header: { delegationDepth: 1 }, snapshotEvents: () => events },
  }
  const byDelegationDepth = await tool.execute({ reason: '我是子代理' }, { agent: byDepth })
  assert.equal(byDelegationDepth.ok, false, `R11 delegationDepth=1：必须 ok:false，实际 ${JSON.stringify(byDelegationDepth)}`)
  assert.match(byDelegationDepth.message, /仅 Lead/, `R11 delegationDepth=1：拒绝文案必须含「仅 Lead」，实际「${byDelegationDepth.message}」`)
})

test('R12 未开启 / 无 session / 无 turn-start → ok:false 不抛错，且提醒通道不受影响', async () => {
  // 未开启 /using-agent-team：事件里没有 command/run on。
  const offFixture = leadFixture([turnStart(1)])
  const offTool = findSelfWorkTool(offFixture.host)
  const off = await offTool.execute({ reason: '试试能不能关' }, { agent: offFixture.agent })
  assert.equal(off.ok, false, `R12 未开启：必须 ok:false，实际 ${JSON.stringify(off)}`)
  assert.ok(typeof off.message === 'string' && off.message.length > 0, 'R12 未开启：message 不得为空')
  // 无 session（agent 存在但 session 缺失）与 exec 缺 agent：ok:false 不抛错。
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  const tool = findSelfWorkTool(host)
  const noSession = await tool.execute({ reason: 'x' }, { agent: { id: 'no-session' } })
  assert.equal(noSession.ok, false, `R12 无 session：必须 ok:false，实际 ${JSON.stringify(noSession)}`)
  const noAgent = await tool.execute({ reason: 'x' }, {})
  assert.equal(noAgent.ok, false, `R12 无 agent：必须 ok:false，实际 ${JSON.stringify(noAgent)}`)
  // 无 turn/start：段键无从计算。
  const noTurnFixture = leadFixture([runEvent('on')])
  const noTurnTool = findSelfWorkTool(noTurnFixture.host)
  const noTurn = await noTurnTool.execute({ reason: 'x' }, { agent: noTurnFixture.agent })
  assert.equal(noTurn.ok, false, `R12 无 turn/start：必须 ok:false，实际 ${JSON.stringify(noTurn)}`)
  // 上述拒绝都不关闭提醒：正常会话的第 1 次命中照常提醒。
  await assertAllowed(host, 'bash', agent, 'R12 拒绝后 bash')
  assert.equal(agent.notices.length, 1, `R12：拒绝分支不得影响正常提醒，实际 ${agent.notices.length} 条`)
})

test('R13 调用 self_work_intent 工具本身不触发门禁提醒（编排豁免），也不消耗受门禁计数', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  await assertAllowed(host, SELF_WORK_TOOL, agent, 'R13 self_work_intent 自身调用')
  assert.equal(agent.notices.length, 0, `R13：self_work_intent 自身调用不得触发提醒，实际 ${agent.notices.length} 条`)
  // 豁免不消耗计数：随后 bash 仍是本段第 1 次 → 提醒。
  await assertAllowed(host, 'bash', agent, 'R13 豁免后 bash')
  assert.equal(agent.notices.length, 1, `R13：self_work_intent 不得消耗受门禁计数，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `R13：bash 必须仍是第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
})

/* ────────────────────────── 4. 文案契约与降级 ────────────────────────── */

test('R14 提醒文案契约：未派发 / 已派发 / 插话三态都含前缀、已放行、本段计数、每累计 3 次与关闭提示', async () => {
  const preFixture = leadFixture([runEvent('on'), turnStart(1)])
  await assertAllowed(preFixture.host, 'bash', preFixture.agent, 'R14 未派发')
  const postFixture = leadFixture([runEvent('on'), turnStart(1), toolCall('subagent')])
  await assertAllowed(postFixture.host, 'write', postFixture.agent, 'R14 已派发')
  const interruptFixture = leadFixture([runEvent('on'), turnStart(1), humanMessage(), humanMessage()])
  await assertAllowed(interruptFixture.host, 'bash', interruptFixture.agent, 'R14 插话')
  assertReminderContract(reminderText(preFixture.agent.notices[0]), 'R14 未派发态', /还没有派发成员/)
  assertReminderContract(reminderText(postFixture.agent.notices[0]), 'R14 已派发态', /本轮已派发成员，但你仍在亲自执行/)
  assertReminderContract(reminderText(interruptFixture.agent.notices[0]), 'R14 插话变体', /插话/)
})

test('R15 tools 服务没有 register：插件不崩、无任何注册相关 warn（静默降级）、提醒文案不含 self_work_intent', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { withToolsRegister: false })
  // apply 已在夹具内执行且不抛错；静默降级 = 一条 warn 都不新增。
  assert.deepEqual(host.warnings, [], `R15：register 缺失必须静默降级，不得新增任何 warn，实际：${JSON.stringify(host.warnings)}`)
  assert.equal(host.registeredTools.length, 0, 'R15：没有 register 方法时无从注册')
  await assertAllowed(host, 'bash', agent, 'R15 bash')
  assert.equal(agent.notices.length, 1, `R15：降级不影响提醒投递，实际 ${agent.notices.length} 条`)
  const text = reminderText(agent.notices[0])
  assert.doesNotMatch(text, /self_work_intent/, `R15：降级时提醒文案不得点名 self_work_intent，实际「${text}」`)
  assertNoDispatchJudgement(text, 'R15 降级提醒')
  assert.match(text, /^\[team-gate\] 提醒：/, `R15：前缀不变，实际「${text}」`)
  assert.match(text, /本段第 1 次受门禁调用/, `R15：计数口径不受注册降级影响，实际「${text}」`)
  // 计数节律同样不受影响：连续 6 次仍有 2 条。
  for (let i = 2; i <= 6; i += 1) await assertAllowed(host, 'bash', agent, `R15 第 ${i} 次`)
  assert.equal(agent.notices.length, 2, `R15：降级后重提醒节律必须不变，实际 ${agent.notices.length} 条`)
})

test('R16 register 抛错：不崩、warn 一次说明注册失败、optOut 文案不点名工具、计数口径不变', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { registerThrows: 'register exploded' })
  assert.equal(host.warnings.length, 1, `R16：register 抛错必须恰好 warn 一次，实际 ${host.warnings.length} 条：${JSON.stringify(host.warnings)}`)
  assert.match(host.warnings[0], /注册失败|self_work_intent/, `R16：warn 必须说明注册失败原因，实际「${host.warnings[0]}」`)
  await assertAllowed(host, 'bash', agent, 'R16 bash')
  assert.equal(agent.notices.length, 1, `R16：注册失败不影响提醒投递，实际 ${agent.notices.length} 条`)
  assert.doesNotMatch(reminderText(agent.notices[0]), /self_work_intent/, `R16：注册失败时提醒文案不得点名 self_work_intent，实际「${reminderText(agent.notices[0])}」`)
  assertNoDispatchJudgement(reminderText(agent.notices[0]), 'R16 注册失败提醒')
  assert.match(reminderText(agent.notices[0]), /每累计 3 次/, `R16：计数口径不受注册失败影响，实际「${reminderText(agent.notices[0])}」`)
})

/* ────────────────────────── 5. none 档 + optOutReady 关闭提示 ────────────────────────── */

test('R17 none 档（工具面仅 bash，探测不到委派工具）：optOutToolReady=true 时提醒同样追加 self_work_intent 关闭提示，计数节律 1/4 不受影响', async () => {
  // 工具面只有 bash → capabilitiesFromNames 无 board / subagent / fork → delegationTier(caps) === 'none'。
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { toolNames: ['bash'] })
  // register 成功 → optOutToolReady=true；恰好注册一次（findSelfWorkTool 自带断言）。
  findSelfWorkTool(host)
  await assertAllowed(host, 'bash', agent, 'R17 none 档第 1 次')
  assert.equal(agent.notices.length, 1, `R17：none 档第 1 次命中必须提醒，实际 ${agent.notices.length} 条`)
  const text = reminderText(agent.notices[0])
  // 与其它档位共用同一文案契约（前缀 / 已放行 / 本段计数 / 每累计 3 次 / self_work_intent / reason），
  // 且必须命中 none 档签名「没有探测到委派工具」。
  assertReminderContract(text, 'R17 none 档', /没有探测到委派工具/)
  assert.match(text, /本段第 1 次受门禁调用/, `R17：首条提醒必须从第 1 次计数，实际「${text}」`)
  // none 档不豁免计数节律：第 2、3 次静默，第 4 次再提醒（重提醒同样带关闭提示）。
  await assertAllowed(host, 'bash', agent, 'R17 none 档第 2 次')
  await assertAllowed(host, 'bash', agent, 'R17 none 档第 3 次')
  assert.equal(agent.notices.length, 1, `R17：none 档第 2、3 次命中必须静默，实际 ${agent.notices.length} 条`)
  await assertAllowed(host, 'bash', agent, 'R17 none 档第 4 次')
  assert.equal(agent.notices.length, 2, `R17：none 档第 4 次命中必须再提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /本段第 4 次受门禁调用/, `R17：第二条提醒必须点明第 4 次计数，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /self_work_intent/, `R17：none 档重提醒同样必须带 self_work_intent 关闭提示，实际「${reminderText(agent.notices[1])}」`)
  assert.deepEqual(host.warnings, [], `R17：工具面探测非空且 register 成功不得产生 warn，实际：${JSON.stringify(host.warnings)}`)
})

test('R18 none 工具面下的插话变体（N=2）：提醒含「插话」且同样带 self_work_intent 关闭提示', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1), humanMessage(), humanMessage()], { toolNames: ['bash'] })
  findSelfWorkTool(host)
  await assertAllowed(host, 'bash', agent, 'R18 none 档插话第 1 次')
  assert.equal(agent.notices.length, 1, `R18：插话段第 1 次命中必须提醒，实际 ${agent.notices.length} 条`)
  const text = reminderText(agent.notices[0])
  assertReminderContract(text, 'R18 none 档插话变体', /插话/)
  assert.match(text, /self_work_intent/, `R18：none 工具面下的插话变体同样必须带 self_work_intent 关闭提示，实际「${text}」`)
  assert.deepEqual(host.warnings, [], `R18：不得产生 warn，实际：${JSON.stringify(host.warnings)}`)
})

test('R19 dispatch_judgement 判断要求：未派发 / 已派发 / 插话三态都要求先调用工具以工具调用 UI 呈现；none 档无此矛盾指令', async () => {
  const preFixture = leadFixture([runEvent('on'), turnStart(1)])
  await assertAllowed(preFixture.host, 'bash', preFixture.agent, 'R19 未派发')
  assertDispatchJudgement(reminderText(preFixture.agent.notices[0]), 'R19 未派发态')
  const postFixture = leadFixture([runEvent('on'), turnStart(1), toolCall('subagent')])
  await assertAllowed(postFixture.host, 'write', postFixture.agent, 'R19 已派发')
  assertDispatchJudgement(reminderText(postFixture.agent.notices[0]), 'R19 已派发态')
  const interruptFixture = leadFixture([runEvent('on'), turnStart(1), humanMessage(), humanMessage()])
  await assertAllowed(interruptFixture.host, 'bash', interruptFixture.agent, 'R19 插话')
  assertDispatchJudgement(reminderText(interruptFixture.agent.notices[0]), 'R19 插话变体')
  // none 档直说「直接执行」，再要求先调用 dispatch_judgement 声明【先判断】就是矛盾：普通态与插话态都不得出现该提示。
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)], { toolNames: ['bash'] })
  await assertAllowed(host, 'bash', agent, 'R19 none 档')
  assertNoDispatchJudgement(reminderText(agent.notices[0]), 'R19 none 档')
  const { host: steerHost, agent: steerAgent } = leadFixture([runEvent('on'), turnStart(1), humanMessage(), humanMessage()], { toolNames: ['bash'] })
  await assertAllowed(steerHost, 'bash', steerAgent, 'R19 none 档插话')
  assertNoDispatchJudgement(reminderText(steerAgent.notices[0]), 'R19 none 档插话变体')
})

/* ────────────────────────── 6. dispatch_judgement execute ────────────────────────── */

test('R20 dispatch_judgement execute：三个字段逐个缺失 / 空白 / 非字符串 → ok:false；成员两路与未开启 → ok:false；Lead 成功含三字段实际值；畸形输入不抛错', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  const tool = findJudgementTool(host)
  const valid = { task_type: '实现类', path: '直接派发', reason: '模块边界清晰' }
  const badArgs = [
    ['全部缺失', {}],
    ['缺 task_type', { path: valid.path, reason: valid.reason }],
    ['缺 path', { task_type: valid.task_type, reason: valid.reason }],
    ['缺 reason', { task_type: valid.task_type, path: valid.path }],
    ['task_type 空串', { ...valid, task_type: '' }],
    ['path 全空白', { ...valid, path: '  \t ' }],
    ['reason 全空白', { ...valid, reason: '   ' }],
    ['task_type 非字符串', { ...valid, task_type: 123 }],
    ['path 为 null', { ...valid, path: null }],
  ]
  for (const [label, args] of badArgs) {
    const result = await tool.execute(args, { agent })
    assert.equal(result.ok, false, `R20 ${label}：必须 ok:false，实际 ${JSON.stringify(result)}`)
    assert.equal(typeof result.message, 'string')
    assert.ok(result.message.length > 0, `R20 ${label}：message 不得为空`)
    assert.match(result.message, /task_type.*path.*reason/, `R20 ${label}：拒绝文案必须点名三个字段，实际「${result.message}」`)
  }
  // 成员身份两路：delegationDepth>=1 与 membership.role==='teammate'。
  const byDepth = { id: 'sub-dj', session: { id: 'session-dj-depth', header: { delegationDepth: 1 }, snapshotEvents: () => events } }
  const depthResult = await tool.execute(valid, { agent: byDepth })
  assert.equal(depthResult.ok, false, `R20 delegationDepth=1：必须 ok:false，实际 ${JSON.stringify(depthResult)}`)
  assert.match(depthResult.message, /仅 Lead/, `R20 delegationDepth=1：拒绝文案必须含「仅 Lead」，实际「${depthResult.message}」`)
  const teammate = {
    id: 'mate-dj',
    session: { id: 'session-dj-mate', snapshotEvents: () => events },
    membership: { role: 'teammate', id: 'team-1', name: 'worker-dj', root: { session: { snapshotEvents: () => events } } },
  }
  const teammateResult = await tool.execute(valid, { agent: teammate })
  assert.equal(teammateResult.ok, false, `R20 teammate：必须 ok:false，实际 ${JSON.stringify(teammateResult)}`)
  assert.match(teammateResult.message, /仅 Lead/, `R20 teammate：拒绝文案必须含「仅 Lead」，实际「${teammateResult.message}」`)
  // 未开启 /using-agent-team。
  const offFixture = leadFixture([turnStart(1)])
  const offResult = await findJudgementTool(offFixture.host).execute(valid, { agent: offFixture.agent })
  assert.equal(offResult.ok, false, `R20 未开启：必须 ok:false，实际 ${JSON.stringify(offResult)}`)
  assert.ok(typeof offResult.message === 'string' && offResult.message.length > 0, 'R20 未开启：message 不得为空')
  // Lead 成功：ok:true 且 message 含三个字段的实际值。
  const ok = await tool.execute(valid, { agent })
  assert.equal(ok.ok, true, `R20 Lead 成功：必须 ok:true，实际 ${JSON.stringify(ok)}`)
  for (const value of Object.values(valid)) {
    assert.ok(ok.message.includes(value), `R20 Lead 成功：message 必须含实际字段值「${value}」，实际「${ok.message}」`)
  }
  assert.match(ok.message, /已记录【先判断】/, `R20 Lead 成功：message 必须说明已记录【先判断】，实际「${ok.message}」`)
  // 畸形输入：exec / session 缺失、args 缺失或为 null → ok:false 且不抛错。
  const malformed = [
    ['无 exec', [valid, undefined]],
    ['空 exec', [valid, {}]],
    ['无 session', [valid, { agent: { id: 'no-session' } }]],
    ['args 为 null', [null, { agent }]],
    ['args 与 exec 皆缺', [undefined, undefined]],
  ]
  for (const [label, callArgs] of malformed) {
    let result
    assert.doesNotThrow(() => { result = tool.execute(...callArgs) }, `R20 ${label}：execute 不得抛错`)
    assert.equal(result?.ok, false, `R20 ${label}：必须 ok:false，实际 ${JSON.stringify(result)}`)
  }
})

test('R21 调用 dispatch_judgement 本身不触发门禁提醒、不消耗受门禁计数；成功后不关闭本段提醒', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, JUDGEMENT_TOOL, agent, 'R21 dispatch_judgement 自身调用')
  assert.equal(agent.notices.length, 0, `R21：dispatch_judgement 自身调用不得触发提醒，实际 ${agent.notices.length} 条`)
  await assertAllowed(host, 'bash', agent, 'R21 豁免后 bash')
  assert.equal(agent.notices.length, 1, `R21：dispatch_judgement 不得消耗受门禁计数，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `R21：bash 必须仍是第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
  // execute 成功也只记录判断、不关闭提醒：随后受门禁调用仍提醒。
  const result = await findJudgementTool(host).execute(
    { task_type: '实现类', path: '直接派发', reason: '边界清晰' },
    { agent },
  )
  assert.equal(result.ok, true, `R21：dispatch_judgement execute 成功前置，实际 ${JSON.stringify(result)}`)
  await assertAllowed(host, 'bash', agent, 'R21 execute 成功后 bash')
  assert.equal(agent.notices.length, 1, `R21：dispatch_judgement 成功不得关闭本段提醒（第 2 次命中静默是计数节律，第 4 次仍提醒），实际 ${agent.notices.length} 条`)
  await assertAllowed(host, 'bash', agent, 'R21 execute 成功后 bash 第 3 次')
  await assertAllowed(host, 'bash', agent, 'R21 execute 成功后 bash 第 4 次')
  assert.equal(agent.notices.length, 2, `R21：dispatch_judgement 成功后计数必须照常走到第 4 次提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /本段第 4 次受门禁调用/, `R21：execute 成功后第 4 次仍须提醒，实际「${reminderText(agent.notices[1])}」`)
})

test('R22 dispatch_judgement 与 self_work_intent 分工：dispatch 成功不关闭提醒，self_work_intent 成功仍可关闭', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  const judgement = await findJudgementTool(host).execute(
    { task_type: '实现类', path: '先做最小范围调研再派发', reason: '需要确认模块边界' },
    { agent },
  )
  assert.equal(judgement.ok, true, `R22：dispatch_judgement 前置成功，实际 ${JSON.stringify(judgement)}`)
  await assertAllowed(host, 'bash', agent, 'R22 dispatch 成功后 bash')
  assert.equal(agent.notices.length, 1, `R22：dispatch 成功后提醒必须仍在，实际 ${agent.notices.length} 条`)
  const selfWork = await findSelfWorkTool(host).execute(
    { reason: '任务类型：实现；缺少编排信息：模块边界；自查范围：只读边界；派发后：按边界拆分派发' },
    { agent },
  )
  assert.equal(selfWork.ok, true, `R22：self_work_intent 前置成功，实际 ${JSON.stringify(selfWork)}`)
  for (const gated of ['bash', 'read', 'write', 'bash']) await assertAllowed(host, gated, agent, `R22 self_work 关闭后 ${gated}`)
  assert.equal(agent.notices.length, 1, `R22：self_work_intent 成功后本段不得再提醒，实际 ${agent.notices.length} 条`)
})
