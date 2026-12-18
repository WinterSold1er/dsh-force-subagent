/**
 * Lead 门禁「按段 × 阶段独立计数 + 持续重提醒 + 插话后重新计数」的专用测试。
 * 契约（2026-12-18 持续重提醒设计稿）：计数键 = 阶段（派发前 pre-dispatch / 派发后 post-dispatch）
 *   + 会话事件里最后一个 turn/start 的下标 + 本轮真人消息条数 N（只有 source.kind === 'user' 的
 *   user/message 计入 N）。每段（每条真人消息之后）每阶段独立计数：命中受门禁工具第 1 次立即提醒，
 *   之后每累计 3 次（count===1 或 (count-1)%3===0，即 1、4、7、10…）再提醒一次；其它命中只放行、
 *   不提醒。用户插话（追加一条真人消息）后 N 变化、或新的 turn/start 到来 → 键变化 → 该段从第 1 次
 *   重新计数；派发后 phase 切换 → post 计数独立从 1 开始；read / grep / glob 仅在已派发后豁免且不计数。
 *   T1 同一轮连续两次命中：第 1 次提醒、第 2 次静默（未派发态）；
 *   T2 新的 turn/start（新的用户消息开新一轮）之后新段从第 1 次重新提醒；同段累计到第 4 次再提醒 —— 本文件核心；
 *   T3 本轮已经 subagent 派发 → 命中工具仍放行，但「已派发」不再构成整轮静默：实现/执行类按 post 阶段
 *     独立计数（第 1 次提醒、第 2、3 次静默），仅 read / grep / glob 在已派发后按校验豁免不提醒不计数；
 *   T4 源码断言：index.js 中 kind: 'deny' 出现 0 次，插件不返回任何拒绝结果；
 *   T5 17 个点名工具（取证 8 + 实现 4 + 执行 5）逐个：同段内放行 + 第 1 次提醒（第 2 次静默，未派发态）；
 *   T-A 插话重新计数：同一 turn 内追加第 2 条真人消息（N 变化）→ 派发前新段从第 1 次重新提醒（插话变体文案）；
 *   T-B 机器消息不得触发重提醒（force-subagent / system-reminder 等不计入 N），防递归；
 *   T-C 插话后已派发：插话后出现 DISPATCH_TOOLS → 非校验类工具按 post-dispatch 阶段独立计数提醒（N 变化 → 新键），文案走「插话变体」；
 *   T-D 回归：插话后开新 turn 仍然重新触发（新 turn 令牌重置，N=0 → 正常文案，不走插话变体）；
 *   T-E 派发前第 1 次 + 派发后独立计数第 1 次：先 bash（pre 第 1 次提醒）→ subagent 派发 → bash
 *     再次 → 得到 post-dispatch 第 1 次提醒（合计 2 条）；post 第 2 次静默。
 *   T-E2 未派发态同段连续 5 次命中：第 1、4 次各提醒一次（2、3、5 次静默）；
 *   T-E3 分阶段独立计数与段重置：每段派发前 / 派发后各自从第 1 次重新计数（≤3 次命中不再追加）。
 * 夹具与 tests/lead-gate-bypass-tools.test.js 同一口径：真实 Session 只暴露 snapshotEvents()，
 * Agent 的提醒通道是 agent.inject（notice 形态）。
 * rc.2 起能力由本步工具面探测：夹具显式提供 tools.definitions(scope, toolSet) 并让 exec 带 toolSet，
 * 统一探测成 team 档（含 team_task_create），避免走「探测失败 → standard 安全默认」的告警路径。
 * tools 服务同时提供 register 捕获（self_work_intent 注册成功 → 提醒文案含关闭提示）；
 * register 缺失 / 抛错的降级分支见 tests/lead-gate-recurring-reminder.test.js。
 * fail-open 场景见 tests/lead-gate.test.js（L8）。
 * 运行：node --test tests/
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import * as plugin from '../index.js'

const { apply } = plugin

const GATE_EVENT = 'tools/pre-execute'
const COMMAND_NAME = 'using-agent-team'

/** 与 index.js 的三组点名集合逐字对齐；任一组被改写都会在这里转红，而不是静默失守。 */
const EVIDENCE_TOOLS = ['bash', 'read', 'grep', 'glob', 'web_fetch', 'web_search', 'read_image', 'pwsh']
const IMPLEMENTATION_TOOLS = ['write', 'edit', 'apply_patch', 'str_replace_editor']
const EXECUTION_TOOLS = ['run_code', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_signal']

const runEvent = (args) => ({ type: 'command/run', data: { name: COMMAND_NAME, args } })
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const toolCall = (name) => ({ type: 'tool/call', data: { name } })
/** 真人用户消息（steer 落地后写入同一 turn 的 user/message）：source.kind === 'user'；turn 号不变。 */
const humanMessage = () => ({ type: 'user/message', data: { source: { kind: 'user' } } })
/** 机器消息（插件自己注入 / 系统上下文等）：不计入本轮真人消息条数。 */
const machineMessage = (kind) => ({ type: 'user/message', data: { source: { kind } } })

/** 本文件统一探测成 team 档：team_task_create 可见（看板流程）+ 全套委派工具，T5 的「team_task_create → subagent」出路依赖它。 */
const TEAM_TOOL_NAMES = [
  'team_task_create', 'team_task_list', 'team_task_claim', 'team_task_update',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent', 'todo_write',
  'bash', 'read', 'grep', 'glob', 'write', 'edit', 'run_code', 'web_fetch', 'web_search', 'read_image', 'pwsh',
]
/** 本步 toolSet 的替身：capabilitiesFor 按它做探测缓存，必须是稳定对象。 */
const TOOL_SET = { id: 'test-tool-set' }

function createHost() {
  const warnings = []
  const onCalls = []
  const registeredTools = []
  const services = {
    systemPrompt: { section: () => {} },
    commands: { register: () => {} },
    agentTeams: { tryMembership: () => undefined },
    tools: {
      definitions: () => TEAM_TOOL_NAMES.map((name) => ({ name })),
      register: (tool) => { registeredTools.push(tool) },
    },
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

/** 一个夹具 = 一次 apply（独立的去重状态）+ 一个 Lead 会话。events 数组可变，用于追加新的 turn/start。 */
function leadFixture(events) {
  const host = createHost()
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

test('T1 同一轮内连续两次 bash：两次都放行，第 1 次提醒、第 2 次静默（未达再提醒点）', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
  await assertAllowed(host, 'bash', agent, 'T1 第一次')
  await assertAllowed(host, 'bash', agent, 'T1 第二次')
  assert.equal(agent.notices.length, 1, `T1：同段第 2 次命中必须静默（只允许第 1 次那条提醒），实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /^\[team-gate\] 提醒：/, `T1：提醒前缀必须是「[team-gate] 提醒：」，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `T1：首条提醒必须点明本段受门禁调用计数，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /每累计 3 次/, `T1：提醒必须说明重提醒周期（每累计 3 次），实际「${reminderText(agent.notices[0])}」`)
  assert.deepEqual(host.warnings, [], `T1：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})

test('T2 新的 turn/start 之后新段从第 1 次重新提醒；同段换工具累计到第 4 次再提醒一次', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'T2 第一轮')
  assert.equal(agent.notices.length, 1, `T2：第一轮必须投递一条提醒，实际 ${agent.notices.length} 条`)
  // 本轮只建看板（team_task_create）不算派发：同段再命中（第 2 次）仍放行且静默。
  events.push(toolCall('team_task_create'))
  await assertAllowed(host, 'read', agent, 'T2 同轮第二次')
  assert.equal(agent.notices.length, 1, `T2：同段第 2 次命中不得提醒，实际 ${agent.notices.length} 条`)
  // 新的 turn/start（新的用户消息开新一轮）到来 → 段键变化 → 新段从第 1 次重新提醒。
  events.push(turnStart(2))
  await assertAllowed(host, 'bash', agent, 'T2 新一轮')
  assert.equal(agent.notices.length, 2, `T2：新的 turn/start 后新段第 1 次必须提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /^\[team-gate\] 提醒：/, `T2：第二条提醒同样必须是 [team-gate] 提醒，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /本段第 1 次受门禁调用/, `T2：新段提醒必须从第 1 次重新计数，实际「${reminderText(agent.notices[1])}」`)
  // 新段内换工具继续累计：第 2、3 次静默（换工具不重置计数）。
  for (const tool of ['grep', 'glob']) await assertAllowed(host, tool, agent, `T2 新一轮 / ${tool}`)
  assert.equal(agent.notices.length, 2, `T2：新段第 2、3 次命中（换工具）不得提醒，实际 ${agent.notices.length} 条`)
  // 累计到第 4 次（再提醒点）→ 再提醒一次，文案点明「本段第 4 次」。
  await assertAllowed(host, 'write', agent, 'T2 新段第 4 次')
  assert.equal(agent.notices.length, 3, `T2：同段累计第 4 次命中必须再提醒一次，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[2]), /本段第 4 次受门禁调用/, `T2：第 4 次提醒必须点明计数，实际「${reminderText(agent.notices[2])}」`)
})

test('T3 本轮已 subagent 派发：命中工具仍放行，post-dispatch 独立计数（第 1 次提醒、第 2、3 次静默）', async () => {
  const { host, agent } = leadFixture([runEvent('on'), turnStart(1), toolCall('team_task_create'), toolCall('subagent')])
  for (const tool of ['bash', 'write', 'run_code']) await assertAllowed(host, tool, agent, `T3 ${tool}`)
  // 新口径：实现/执行类在已派发后仍提醒（只提醒、不拦），post 阶段独立计数：第 1 次提醒、第 2、3 次静默。
  assert.equal(agent.notices.length, 1, `T3：post 第 1 次提醒后第 2、3 次必须静默，实际 ${agent.notices.length} 条`)
  assert.match(
    reminderText(agent.notices[0]),
    /本轮已派发成员，但你仍在亲自执行/,
    `T3：提醒必须点明「本轮已派发」态，实际「${reminderText(agent.notices[0])}」`,
  )
  assert.match(reminderText(agent.notices[0]), /「bash」/, `T3：首条提醒必须点名当次工具 bash，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `T3：post 阶段计数必须从第 1 次独立开始，实际「${reminderText(agent.notices[0])}」`)
  // 新口径：已派发后 read / grep / glob 视为校验产物，豁免提醒（同轮条数不变）。
  for (const tool of ['read', 'grep', 'glob']) await assertAllowed(host, tool, agent, `T3 校验 ${tool}`)
  assert.equal(agent.notices.length, 1, `T3：已派发后校验类工具不得刷新提醒，实际 ${agent.notices.length} 条`)
  assert.deepEqual(host.warnings, [], `T3：不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})

test('T4 源码断言：index.js 中 kind: \'deny\' 出现 0 次（插件不返回任何拒绝结果）', () => {
  const source = readFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), 'utf8')
  const denies = source.match(/kind:\s*'deny'/g) ?? []
  assert.equal(denies.length, 0, `index.js 不得出现 kind: 'deny'，实际 ${denies.length} 次`)
  const prefixes = source.match(/LEAD_EVIDENCE_DENIED/g) ?? []
  assert.equal(prefixes.length, 0, `index.js 不得残留 deny 文案前缀 LEAD_EVIDENCE_DENIED，实际 ${prefixes.length} 次`)
})

test('T5 17 个点名工具逐个（取证 8 + 实现 4 + 执行 5）：同段内放行 + 第 1 次提醒（第 2 次静默）', async (t) => {
  assert.equal(
    EVIDENCE_TOOLS.length + IMPLEMENTATION_TOOLS.length + EXECUTION_TOOLS.length,
    17,
    '点名工具必须是 17 个：取证 8 + 实现 4 + 执行 5',
  )
  for (const [category, tools] of [['取证', EVIDENCE_TOOLS], ['实现', IMPLEMENTATION_TOOLS], ['执行', EXECUTION_TOOLS]]) {
    assert.equal(
      tools.length,
      { 取证: 8, 实现: 4, 执行: 5 }[category],
      `T5：${category}类必须是 ${category === '取证' ? 8 : category === '实现' ? 4 : 5} 个，实际 ${tools.length} 个`,
    )
    for (const tool of tools) {
      await t.test(`${category} ${tool}`, async () => {
        const { host, agent } = leadFixture([runEvent('on'), turnStart(1)])
        await assertAllowed(host, tool, agent, `T5 ${tool} 第一次`)
        await assertAllowed(host, tool, agent, `T5 ${tool} 第二次`)
        assert.equal(agent.notices.length, 1, `T5 / ${tool}：同段第 2 次命中必须静默（恰好 1 条提醒），实际 ${agent.notices.length} 条`)
        const reminder = reminderText(agent.notices[0])
        assert.match(reminder, new RegExp(`「${tool}」`), `T5 / ${tool}：提醒必须点名该工具，实际「${reminder}」`)
        assert.match(reminder, /本段第 1 次受门禁调用/, `T5 / ${tool}：提醒必须点明本段计数，实际「${reminder}」`)
        assert.match(reminder, /team_task_create[\s\S]*subagent/, `T5 / ${tool}：提醒必须给出 team_task_create → subagent 出路，实际「${reminder}」`)
        assert.deepEqual(host.warnings, [], `T5 / ${tool}：不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
      })
    }
  }
})

test('T-A 插话后重新计数：N 变化 → 派发前新段从第 1 次重新提醒（插话变体文案）；同段第 2 次静默', async () => {
  const events = [runEvent('on'), turnStart(1), humanMessage()]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'T-A 第一轮')
  assert.equal(agent.notices.length, 1, `T-A：第一轮必须投递 1 条提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /^\[team-gate\] 提醒：/, 'T-A：首条提醒必须是 [team-gate] 提醒前缀')
  assert.match(reminderText(agent.notices[0]), /还没有派发成员/, 'T-A：首条提醒必须是未派发态文案，实际「' + reminderText(agent.notices[0]) + '」')
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `T-A：首条提醒必须点明本段计数，实际「${reminderText(agent.notices[0])}」`)
  // 同轮 N 未变换工具 → 第 2 次命中静默（未达再提醒点）。
  await assertAllowed(host, 'grep', agent, 'T-A 同轮换工具')
  assert.equal(agent.notices.length, 1, `T-A：同段第 2 次命中（N 未变）不得提醒，实际 ${agent.notices.length} 条`)
  // 插话落地：同一 turn 内追加一条真人消息（模拟 agent/inbox/spliced("next-step") → user/message，turn 号不变）。
  events.push(humanMessage())
  await assertAllowed(host, 'bash', agent, 'T-A 插话后')
  // 新口径：插话 → N 变化 → 新段键 → 派发前从第 1 次重新提醒（N >= 2 → 插话变体文案）。
  assert.equal(agent.notices.length, 2, `T-A：插话后新段第 1 次必须提醒（pre-dispatch 重新计数），实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /^\[team-gate\] 提醒：/, `T-A：插话后提醒必须保留前缀，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /插话了一条新指令/, `T-A：插话后提醒 N >= 2 必须使用插话变体，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /「bash」/, `T-A：插话后提醒必须点名当次工具 bash，实际「${reminderText(agent.notices[1])}」`)
  assert.match(reminderText(agent.notices[1]), /本段第 1 次受门禁调用/, `T-A：插话后必须从第 1 次重新计数，实际「${reminderText(agent.notices[1])}」`)
  // 同段内再次命中（第 2 次）不再增加（未达再提醒点）。
  await assertAllowed(host, 'write', agent, 'T-A 插话后换工具')
  assert.equal(agent.notices.length, 2, `T-A：插话后同段第 2 次命中不得增提醒，实际 ${agent.notices.length} 条`)
  // 插话变体文案直用于「N >= 2」的首次提醒落点处。
  const interruptEvents = [runEvent('on'), turnStart(1), humanMessage(), humanMessage()]
  const { host: iHost, agent: iAgent } = leadFixture(interruptEvents)
  await assertAllowed(iHost, 'bash', iAgent, 'T-A 插话变体 第一次')
  assert.equal(iAgent.notices.length, 1, `T-A 插话变体：首次提醒必须恰好 1 条，实际 ${iAgent.notices.length} 条`)
  assert.match(reminderText(iAgent.notices[0]), /插话了一条新指令/, `T-A 插话变体：N >= 2 时必须使用插话变体，实际「${reminderText(iAgent.notices[0])}」`)
  assert.match(reminderText(iAgent.notices[0]), /本段第 1 次受门禁调用/, `T-A 插话变体：必须点明本段计数，实际「${reminderText(iAgent.notices[0])}」`)
  assert.match(reminderText(iAgent.notices[0]), /「bash」/, `T-A 插话变体：必须点名当次工具 bash，实际「${reminderText(iAgent.notices[0])}」`)
  assert.deepEqual(host.warnings, [], `T-A：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
  assert.deepEqual(iHost.warnings, [], `T-A 插话变体：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(iHost.warnings)}`)
})

test('T-B 机器消息不得重触发：force-subagent / system-reminder / agent-instructions 等一律不计入 N', async () => {
  const events = [runEvent('on'), turnStart(1), humanMessage()]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'T-B 第一次')
  assert.equal(agent.notices.length, 1, `T-B：第一次必须投递 1 条提醒，实际 ${agent.notices.length} 条`)
  // 机器消息全部落地：插件自己注入的提醒 + 各种上下文注入 —— 不得改变 N、不得触发重提醒（防递归）。
  for (const kind of ['force-subagent', 'system-reminder', 'agent-instructions', 'time-context', 'runtime-context', 'agent-message', 'skill-catalog']) {
    events.push(machineMessage(kind))
  }
  await assertAllowed(host, 'bash', agent, 'T-B 机器消息后')
  await assertAllowed(host, 'bash', agent, 'T-B 再次')
  assert.equal(agent.notices.length, 1, `T-B：机器消息不得触发重提醒，实际 ${agent.notices.length} 条`)
  assert.deepEqual(host.warnings, [], `T-B：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})

test('T-C 插话后已派发：插话后出现 DISPATCH_TOOLS → post-dispatch 阶段独立计数，第 1 次提醒（合计 2 条）', async () => {
  const events = [runEvent('on'), turnStart(1), humanMessage()]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'T-C 第一次')
  assert.equal(agent.notices.length, 1, `T-C：第一次必须投递 1 条提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /还没有派发成员/, `T-C：首条提醒未派发态文案，实际「${reminderText(agent.notices[0])}」`)
  // 插话落地后，本 turn 内确实又派发了成员（tool/call 名字属于 DISPATCH_TOOLS）。
  events.push(humanMessage())
  events.push(toolCall('subagent'))
  await assertAllowed(host, 'write', agent, 'T-C 插话后已派发')
  // 新口径：派发后仍亲自执行（插话后已派发）→ post-dispatch 阶段独立计数从第 1 次开始，合计 2 条。
  assert.equal(agent.notices.length, 2, `T-C：插话后已派发必须按 post-dispatch 第 1 次提醒，实际 ${agent.notices.length} 条`)
  const postReminder = reminderText(agent.notices[1])
  assert.match(postReminder, /^\[team-gate\] 提醒：/, `T-C：post-dispatch 提醒必须保留前缀，实际「${postReminder}」`)
  // 插话落地后 N >= 2，插话变体优先（leadGateReminder 的既有优先级：N > 1 在 dispatched 之前判断）。
  assert.match(postReminder, /插话了一条新指令/, `T-C：插话变体（N >= 2）必须生效，实际「${postReminder}」`)
  assert.match(postReminder, /「write」/, `T-C：post-dispatch 提醒必须点名当次工具 write，实际「${postReminder}」`)
  assert.match(postReminder, /本段第 1 次受门禁调用/, `T-C：post 阶段计数必须从第 1 次独立开始，实际「${postReminder}」`)
  // 同段内再次调用（post 第 2 次）不再增加（未达再提醒点）。
  await assertAllowed(host, 'bash', agent, 'T-C 插话后已派发 再次')
  assert.equal(agent.notices.length, 2, `T-C：插话后同段 post-dispatch 第 2 次命中不得提醒，实际 ${agent.notices.length} 条`)
  assert.deepEqual(host.warnings, [], `T-C：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
  // 反例（证明分段计数对未派发同样生效）：同形状但插话后**没有**派发 → 派发前阶段 N 变化后必须再提醒一次。
  const negativeEvents = [runEvent('on'), turnStart(1), humanMessage()]
  const { host: negHost, agent: negAgent } = leadFixture(negativeEvents)
  await assertAllowed(negHost, 'bash', negAgent, 'T-C 反例 第一次')
  assert.equal(negAgent.notices.length, 1, 'T-C 反例：第一次必须投递 1 条提醒')
  negativeEvents.push(humanMessage())
  await assertAllowed(negHost, 'bash', negAgent, 'T-C 反例 插话后')
  assert.equal(negAgent.notices.length, 2, `T-C 反例：插话后未派发必须按新段第 1 次提醒（pre-dispatch 重新计数），实际 ${negAgent.notices.length} 条`)
  assert.match(reminderText(negAgent.notices[1]), /插话了一条新指令/, `T-C 反例：插话后提醒必须使用插话变体（N >= 2），实际「${reminderText(negAgent.notices[1])}」`)
  assert.match(reminderText(negAgent.notices[1]), /本段第 1 次受门禁调用/, `T-C 反例：插话后必须从第 1 次重新计数，实际「${reminderText(negAgent.notices[1])}」`)
})

test('T-D 回归：插话后再到达新 turn 仍然重新触发（新 turn 不使用插话变体）', async () => {
  const events = [runEvent('on'), turnStart(1), humanMessage()]
  const { host, agent } = leadFixture(events)
  await assertAllowed(host, 'bash', agent, 'T-D 第一轮')
  assert.equal(agent.notices.length, 1, `T-D：第一轮必须投递 1 条提醒，实际 ${agent.notices.length} 条`)
  events.push(humanMessage())
  await assertAllowed(host, 'bash', agent, 'T-D 插话后')
  // 新口径：插话 → N 变化 → 派发前新段从第 1 次重新提醒（插话变体文案）。
  assert.equal(agent.notices.length, 2, `T-D：插话后必须再提醒一次，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /插话了一条新指令/, `T-D：插话后提醒必须使用插话变体，实际「${reminderText(agent.notices[1])}」`)
  // 新 turn 到来（新的 turn/start）：段键重置，且新 turn 里没有真人消息 → N=0 → 不使用插话变体。
  events.push(turnStart(2))
  await assertAllowed(host, 'bash', agent, 'T-D 新一轮')
  assert.equal(agent.notices.length, 3, `T-D：新 turn 必须再提醒一次，实际 ${agent.notices.length} 条`)
  const newTurnReminder = reminderText(agent.notices[2])
  assert.match(newTurnReminder, /^\[team-gate\] 提醒：/, `T-D：新 turn 提醒必须保留前缀，实际「${newTurnReminder}」`)
  assert.doesNotMatch(newTurnReminder, /插话了一条新指令/, `T-D：新 turn 不得使用插话变体，实际「${newTurnReminder}」`)
  assert.match(newTurnReminder, /还没有派发成员/, `T-D：新 turn 的未派发态文案仍须生效，实际「${newTurnReminder}」`)
  assert.match(newTurnReminder, /本段第 1 次受门禁调用/, `T-D：新 turn 必须从第 1 次重新计数，实际「${newTurnReminder}」`)
  assert.deepEqual(host.warnings, [], `T-D：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})

test('T-E 派发前第 1 次 + 派发后独立计数第 1 次：pre-dispatch 1 条 + post-dispatch 1 条；post 第 2 次静默', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  // 1) 派发前违规：bash → pre 第 1 次提醒。
  await assertAllowed(host, 'bash', agent, 'T-E 派发前 bash')
  assert.equal(agent.notices.length, 1, `T-E：派发前违规必须投递 1 条提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /还没有派发成员/, `T-E：首条提醒必须是未派发态文案，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `T-E：pre 阶段提醒必须点明计数，实际「${reminderText(agent.notices[0])}」`)
  // 2) 派发成员（subagent 工具调用）→ 插话后 dispatched 口径落地。
  events.push(toolCall('subagent'))
  // 3) 派发后再自己调用 bash → post-dispatch 阶段独立计数从第 1 次开始（新口径：互不吞噬）。
  await assertAllowed(host, 'bash', agent, 'T-E 派发后 bash')
  assert.equal(agent.notices.length, 2, `T-E：派发前 + 派发后各 1 条，实际 ${agent.notices.length} 条`)
  const postReminder = reminderText(agent.notices[1])
  assert.match(postReminder, /^\[team-gate\] 提醒：/, `T-E：post-dispatch 提醒必须保留前缀，实际「${postReminder}」`)
  assert.match(postReminder, /本轮已派发成员，但你仍在亲自执行/, `T-E：post-dispatch 提醒必须点明「本轮已派发」态，实际「${postReminder}」`)
  assert.match(postReminder, /「bash」/, `T-E：post-dispatch 提醒必须点名当次工具 bash，实际「${postReminder}」`)
  assert.match(postReminder, /本段第 1 次受门禁调用/, `T-E：post 阶段计数必须从第 1 次独立开始，实际「${postReminder}」`)
  // 4) 再次派发后调用 bash（post 第 2 次）不再重复（未达再提醒点）。
  await assertAllowed(host, 'bash', agent, 'T-E 派发后 bash 第二次')
  assert.equal(agent.notices.length, 2, `T-E：post-dispatch 第 2 次命中不得提醒，实际 ${agent.notices.length} 条`)
  // 5) 派发后 read/grep/glob 仍豁免，不增提醒。
  for (const tool of ['read', 'grep', 'glob']) await assertAllowed(host, tool, agent, `T-E 派发后校验 ${tool}`)
  assert.equal(agent.notices.length, 2, `T-E：派发后校验工具不得增提醒，实际 ${agent.notices.length} 条`)
  assert.deepEqual(host.warnings, [], `T-E：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})

test('T-E2 未派发态同段连续 5 次命中：第 1、4 次各提醒一次（第 2、3、5 次静默）', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  const tools = ['bash', 'write', 'run_code', 'grep', 'bash']
  for (let index = 0; index < tools.length; index += 1) {
    await assertAllowed(host, tools[index], agent, `T-E2 第 ${index + 1} 次（${tools[index]}）`)
  }
  assert.equal(agent.notices.length, 2, `T-E2：同段 5 次命中只在第 1、4 次提醒（2、3、5 静默），实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /还没有派发成员/, `T-E2：未派发态文案，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `T-E2：首条提醒必须点明第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
  assert.match(reminderText(agent.notices[1]), /本段第 4 次受门禁调用/, `T-E2：第二条提醒必须点明第 4 次计数，实际「${reminderText(agent.notices[1])}」`)
  assert.deepEqual(host.warnings, [], `T-E2：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})

test('T-E3 分阶段独立计数与段重置：每段派发前 / 派发后各自从第 1 次重新计数（≤3 次命中不再追加）', async () => {
  const events = [runEvent('on'), turnStart(1)]
  const { host, agent } = leadFixture(events)
  // 第一段（N=1）：未派发 → pre 第 1 次提醒。
  events.push(humanMessage())
  await assertAllowed(host, 'bash', agent, 'T-E3 第一段 未派发')
  assert.equal(agent.notices.length, 1, `T-E3：第一段派发前必须投递 1 条提醒，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[0]), /本段第 1 次受门禁调用/, `T-E3：第一段 pre 提醒必须从第 1 次计数，实际「${reminderText(agent.notices[0])}」`)
  // 第一段确实又派发了 → 非校验类调用 → post-dispatch 独立计数第 1 次提醒（第一段合计 2 条）。
  events.push(toolCall('subagent'))
  await assertAllowed(host, 'write', agent, 'T-E3 第一段 派发后')
  assert.equal(agent.notices.length, 2, `T-E3：第一段派发后必须提醒合计 2 条，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[1]), /本段第 1 次受门禁调用/, `T-E3：第一段 post 提醒必须从第 1 次独立计数，实际「${reminderText(agent.notices[1])}」`)
  // 第一段同段再次调用非校验类工具（post 第 2 次）→ 静默（未达再提醒点）。
  await assertAllowed(host, 'bash', agent, 'T-E3 第一段 派发后再次')
  await assertAllowed(host, 'grep', agent, 'T-E3 第一段 派发后 grep（校验豁免）')
  assert.equal(agent.notices.length, 2, `T-E3：第一段 post 第 2 次命中不得提醒，实际 ${agent.notices.length} 条`)
  // 第二段（N=2，插话）：dispatched 按插话重置（判定口径 = 最后一条真人消息之后是否派发过）→ 派发前提醒再投递一次。
  events.push(humanMessage())
  await assertAllowed(host, 'edit', agent, 'T-E3 第二段 插话后 edit')
  assert.equal(agent.notices.length, 3, `T-E3：第二段派发前必须投递 1 条提醒（插话后重新计数），实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[2]), /本段第 1 次受门禁调用/, `T-E3：第二段 pre 提醒必须从第 1 次重新计数，实际「${reminderText(agent.notices[2])}」`)
  // 第二段确实又派发了 → 非校验类调用 → post-dispatch 独立计数第 1 次提醒（第二段合计 4 条，2 段 × 2 阶段各第 1 次）。
  events.push(toolCall('subagent'))
  await assertAllowed(host, 'write', agent, 'T-E3 第二段 派发后')
  assert.equal(agent.notices.length, 4, `T-E3：第二段派发后合计 4 条，实际 ${agent.notices.length} 条`)
  assert.match(reminderText(agent.notices[3]), /本段第 1 次受门禁调用/, `T-E3：第二段 post 提醒必须从第 1 次独立计数，实际「${reminderText(agent.notices[3])}」`)
  // 第二段同段再次调用（post 第 2 次）→ 静默。
  await assertAllowed(host, 'bash', agent, 'T-E3 第二段 派发后再次')
  assert.equal(agent.notices.length, 4, `T-E3：第二段 post 第 2 次命中不得提醒，实际 ${agent.notices.length} 条`)
  assert.deepEqual(host.warnings, [], `T-E3：判据正常命中不得产生 fail-open warn，实际：${JSON.stringify(host.warnings)}`)
})
