/**
 * dsh-force-subagent wait_agent 空转门禁测试（task-22 起为软门禁）。
 * 契约（权威）：
 *   判据 = 本 turn（事件里最后一个 turn/start 之后）里最后一个 tool/call 的工具名是 wait_agent
 *   （排除本次调用自身：宿主在钩子前已写入该事件）→ 放行 + 投递一次提醒（相邻两次 wait_agent 之间没有任何有效动作）；其余情况放行且不提醒。
 *   fail-open：readEvents 抛错 → 放行且 warn 恰好一次。
 *   真实 apply(ctx) 登记的门禁处理器，不 mock 处理器自身。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply } = plugin

const GATE_EVENT = 'tools/pre-execute'
const COMMAND_NAME = 'using-agent-team'

/** 真实 ctx 的最小形状：与既有门禁测试同一套 createHost。 */
function createHost({ agentTeams } = {}) {
  const onCalls = []
  const warnings = []
  const services = {
    systemPrompt: { section: () => {} },
    commands: { register: () => {} },
    agentTeams,
  }
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    effect: (factory) => factory(),
    fiber: { uid: 'test-fiber' },
    settings: { configure: () => () => {} },
    inject: (deps, callback) => callback({
      effect: (factory) => factory(),
      fiber: ctx.fiber ?? { uid: 'test-fiber' },
      settings: ctx.settings ?? { configure: () => () => {} },
      logger: ctx.logger,
    }),
    get: (service) => services[service],
    on: (...args) => {
      onCalls.push(args)
    },
  }
  return { ctx, onCalls, warnings }
}

const runEvent = (args) => ({ type: 'command/run', data: { name: COMMAND_NAME, args } })
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const toolCall = (name, callId) => ({ type: 'tool/call', data: { name, callId } })

/**
 * 当前调用自身的 tool/call 事件。真实宿主在 pre-execute 钩子之前就把它写入 session
 * （packages/core/agent-loop/src/tool-calls.ts:168→170），夹具必须复刻这条，否则会掩盖
 * 「判据命中当前调用自己」的缺陷。
 */
const currentCall = (name) => toolCall(name, `call-${name}`)

/** Lead 会话：真实形状只暴露 snapshotEvents()；tryMembership 未命中。notices/inject 复刻宿主 Agent 的 notice 投递通道，供软门禁提醒断言。 */
const leadAgent = (events) => {
  const agent = {
    id: 'lead-1',
    session: { snapshotEvents: () => events },
    notices: [],
    inject(message) { this.notices.push(message) },
  }
  return agent
}
const leadHost = () => createHost({ agentTeams: { tryMembership: () => undefined } })

/** 成员会话：真实 TeamMembership 形状，root.session 是 Lead 会话。 */
const teammateAgent = (leadEvents, ownEvents) => ({
  id: 'mate-1',
  session: { snapshotEvents: () => ownEvents },
  notices: [],
  inject(message) { this.notices.push(message) },
  membership: {
    role: 'teammate',
    id: 'team-1',
    name: 'worker-1',
    root: { session: { snapshotEvents: () => leadEvents } },
  },
})
const memberHost = () => createHost({ agentTeams: { tryMembership: (agent) => agent?.membership ?? undefined } })

const execOf = (name, agent) => ({
  callId: `call-${name}`,
  name,
  arguments: {},
  agent,
  signal: new AbortController().signal,
})

/** 取出插件真实登记的门禁处理器（不是 mock）。 */
const gateHandlers = (host) =>
  host.onCalls.filter(([event]) => event === GATE_EVENT).map(([, handler]) => handler)

/** 调用真实处理器链：next 计数判定放行是否真的生效，decisions 为已 await 的返回值。 */
async function gateOutcome(host, exec) {
  const handlers = gateHandlers(host)
  const nextResult = { kind: 'allow', via: 'next' }
  let nextCalls = 0
  const next = () => {
    nextCalls += 1
    return Promise.resolve(nextResult)
  }
  const decisions = []
  let threw
  try {
    for (const handler of handlers) decisions.push(await handler(exec, next))
  } catch (error) {
    threw = error
  }
  return { decisions, threw, handlerCount: handlers.length, nextCalls }
}

/** 放行判据：不抛异常、无 deny、next 恰好一次。 */
async function assertAllowed(t, host, tool, agent, label) {
  const handlers = gateHandlers(host)
  assert.ok(
    handlers.length >= 1,
    `${label} / ${tool}：apply 未注册 ${GATE_EVENT} 处理器；实际监听：[${host.onCalls.map(([event]) => String(event)).join(', ') || '无'}]`,
  )
  const { decisions, threw, nextCalls } = await gateOutcome(host, execOf(tool, agent))
  assert.equal(
    threw,
    undefined,
    `${label} / ${tool}：门禁处理器不得抛异常，实际抛出：${threw instanceof Error ? threw.message : String(threw)}`,
  )
  assert.equal(
    decisions.filter((decision) => decision?.kind === 'deny').length,
    0,
    `${label} / ${tool}：不得 deny，实际 ${JSON.stringify(decisions)}`,
  )
  assert.equal(nextCalls, 1, `${label} / ${tool}：放行路径 next 必须恰好 1 次，实际 ${nextCalls}`)
}

/** 软门禁判据（task-22 新口径）：不抛异常、无 deny、next 恰好 1 次（工具照常执行），且提醒恰好投递一次并命中 hint。 */
async function assertReminded(t, host, tool, agent, label, hint) {
  const handlers = gateHandlers(host)
  assert.ok(handlers.length >= 1, `${label} / ${tool}：apply 未注册 ${GATE_EVENT} 处理器`)
  const { decisions, threw, nextCalls } = await gateOutcome(host, execOf(tool, agent))
  assert.equal(
    threw,
    undefined,
    `${label} / ${tool}：门禁处理器不得抛异常，实际抛出：${threw instanceof Error ? threw.message : String(threw)}`,
  )
  assert.equal(
    decisions.filter((decision) => decision?.kind === 'deny').length,
    0,
    `${label} / ${tool}：软门禁不得 deny，实际 ${JSON.stringify(decisions)}`,
  )
  assert.equal(nextCalls, 1, `${label} / ${tool}：放行路径 next 必须恰好 1 次，实际 ${nextCalls}`)
  const notices = agent?.notices ?? []
  assert.equal(notices.length, 1, `${label} / ${tool}：必须恰好投递一条软门禁提醒，实际 ${notices.length} 条`)
  const text = notices[0]?.content?.[0]?.text ?? ''
  assert.equal(typeof text, 'string', `${label} / ${tool}：提醒正文必须是 string`)
  assert.ok(text.length > 0, `${label} / ${tool}：提醒正文不得为空串`)
  assert.equal(notices[0]?.source?.form, 'notice', `${label} / ${tool}：提醒必须走 notice 通道，实际 ${JSON.stringify(notices[0]?.source)}`)
  assert.match(text, hint, `${label} / ${tool}：提醒必须命中「${hint}」，实际为「${text}」`)
}

test('W1 非 wait_agent 工具：不受空转拦截影响，next 恰好 1 次', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const agent = leadAgent([runEvent('on'), turnStart(1), toolCall('wait_agent', 'call-prev-wait'), currentCall('list_agents')])
  await assertAllowed(t, host, 'list_agents', agent, 'W1 非 wait_agent 工具')
})

test('W2 本 turn 第一次 wait_agent：放行（next 1 次）', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const agent = leadAgent([runEvent('on'), turnStart(1), toolCall('team_task_create', 'call-team_task_create'), currentCall('wait_agent')])
  await assertAllowed(t, host, 'wait_agent', agent, 'W2 本轮首次 wait_agent')
})

test('W3 紧邻第二次 wait_agent：放行 + 提醒一次（点名 list_agents / team_task_list）', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const agent = leadAgent([runEvent('on'), turnStart(1), toolCall('wait_agent', 'call-prev-wait'), currentCall('wait_agent')])
  await assertReminded(
    t,
    host,
    'wait_agent',
    agent,
    'W3 相邻两次 wait_agent',
    /list_agents|team_task_list/,
  )
})

test('W4 两次 wait_agent 之间夹了 bash：放行（成员白名单语义保持不变，next 1 次）', async (t) => {
  const host = memberHost()
  apply(host.ctx)
  const leadEvents = [runEvent('on'), turnStart(1)]
  const ownEvents = [turnStart(1), toolCall('wait_agent', 'call-prev-wait'), toolCall('bash', 'call-bash'), currentCall('wait_agent')]
  await assertAllowed(t, host, 'wait_agent', teammateAgent(leadEvents, ownEvents), 'W4 中间夹 bash')
})

test('W5 readEvents 抛错：fail-open 放行且 warn 恰好一次', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const agent = {
    id: 'lead-1',
    session: {
      snapshotEvents: () => {
        throw new Error('snapshot boom')
      },
    },
  }
  await assertAllowed(t, host, 'wait_agent', agent, 'W5 读事件抛错')
  await assertAllowed(t, host, 'wait_agent', agent, 'W5 读事件抛错（第二次）')
  // 新契约：门禁与「工具面探测降级」是两条独立 warn-once 通道，必须分别断言（探测 warn 不能吞掉 fail-open warn）。
  const probeWarnings = host.warnings.filter((message) => /工具面探测降级/.test(message))
  const gateWarnings = host.warnings.filter((message) => !/工具面探测降级/.test(message))
  assert.equal(probeWarnings.length, 1, `探测降级同样必须恰好一次，实际 ${probeWarnings.length}：${host.warnings.join(' | ')}`)
  assert.equal(gateWarnings.length, 1, `门禁 warn 必须恰好一次，实际 ${gateWarnings.length}：${host.warnings.join(' | ')}`)
  assert.match(gateWarnings[0], /wait_agent/, `warn 必须点名 wait_agent，实际为「${gateWarnings[0]}」`)
  assert.match(gateWarnings[0], /snapshot boom/, `warn 必须带原始错误信息，实际为「${gateWarnings[0]}」`)
})

test('W6 事件含当前调用自身、本 turn 无更早 wait_agent：放行（next 1 次）', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  // 真实时序：宿主先写入本次调用的 tool/call（callId 与 exec 相同），再跑 pre-execute 钩子。
  const agent = leadAgent([runEvent('on'), turnStart(1), currentCall('wait_agent')])
  await assertAllowed(t, host, 'wait_agent', agent, 'W6 事件含当前调用自身')
})

test('W7 当前调用自身 + 更早一条不同 callId 的 wait_agent 且中间无其他工具：放行 + 提醒一次', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const agent = leadAgent([
    runEvent('on'),
    turnStart(1),
    toolCall('wait_agent', 'call-prev-wait'),
    currentCall('wait_agent'),
  ])
  await assertReminded(
    t,
    host,
    'wait_agent',
    agent,
    'W7 当前调用自身 + 更早 wait_agent',
    /list_agents|team_task_list/,
  )
})

test('W8 开关 off：连续两次 wait_agent 均放行（各 next 1 次）', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const events = [runEvent('off'), turnStart(1)]
  const agent = leadAgent(events)
  await assertAllowed(t, host, 'wait_agent', agent, 'W8 off 第一次 wait_agent')
  events.push(toolCall('wait_agent', 'call-prev-wait'))
  await assertAllowed(t, host, 'wait_agent', agent, 'W8 off 第二次 wait_agent')
})

test('W9 无开启记录且 agent 无 session（gateSession 缺失）：放行且不抛错', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  await assertAllowed(t, host, 'wait_agent', { id: 'lead-1' }, 'W9 gateSession 缺失')
})

// ---- 第 3 轮：按 turn + 真人消息条数分键的去重锚点（wait-spin） ----

test('W-N1 同一 turn 连续两次 wait_agent 提醒一次；插话（真人消息）后再空转 → 必须再提醒一次', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const events = [runEvent('on'), turnStart(1), toolCall('wait_agent', 'call-prev-wait'), currentCall('wait_agent')]
  const agent = leadAgent(events)
  await gateOutcome(host, execOf('wait_agent', agent))
  assert.equal(agent.notices.length, 1, 'W-N1：首次空转必须投递 1 条提醒')
  // 同 turn 同 N（仍 0 条真人消息）再次调用 → 不重复提醒（R-1 回归）。
  await gateOutcome(host, execOf('wait_agent', agent))
  assert.equal(agent.notices.length, 1, 'W-N1：同 turn 不插话不得重复提醒')
  // 插话落地：同 turn 内追加一条真人 user/message（模拟 agent/inbox/spliced 落地的「下一步」）。
  events.push({ type: 'user/message', data: { source: { kind: 'user' } } })
  await gateOutcome(host, execOf('wait_agent', agent))
  assert.equal(agent.notices.length, 2, `W-N1：插话后必须再提醒一次，实际 ${agent.notices.length} 条`)
  const text = agent.notices[1]?.content?.[0]?.text ?? ''
  assert.match(text, /list_agents|team_task_list/, `W-N1：插话提醒必须仍是空转文案，实际「${text}」`)
  assert.equal(agent.notices[0]?.content?.[0]?.text, agent.notices[1]?.content?.[0]?.text, 'W-N1：两次提醒文案一致（共用 waitGateReminder）')
})

test('W-N2 追加机器消息（force-subagent / system-reminder）→ 不得重新提醒（防递归）', async (t) => {
  const host = leadHost()
  apply(host.ctx)
  const events = [runEvent('on'), turnStart(1), toolCall('wait_agent', 'call-prev-wait'), currentCall('wait_agent')]
  const agent = leadAgent(events)
  await gateOutcome(host, execOf('wait_agent', agent))
  assert.equal(agent.notices.length, 1, 'W-N2：首次空转必须投递 1 条提醒')
  // 插件自注入 / 系统提醒类消息不计入真人消息条数 → 去重键不变 → 不得重复提醒。
  events.push({ type: 'user/message', data: { source: { kind: 'force-subagent' } } })
  events.push({ type: 'user/message', data: { source: { kind: 'system-reminder' } } })
  await gateOutcome(host, execOf('wait_agent', agent))
  assert.equal(agent.notices.length, 1, `W-N2：机器消息不得触发重提醒，实际 ${agent.notices.length} 条`)
})
