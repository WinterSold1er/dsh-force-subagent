/**
 * /using-agent-team 与宿主「开启智能体团队协作」开关（agentTeams / team/mode / agentTeam 投影）
 * 双向绑定测试。
 *
 * 覆盖：
 *  - 有 agentTeam 投影时以投影为准（按钮关即插件关，即使历史 command/run 为 on）；
 *    唯一例外是窄兼容回退：会话从未出现 team/mode 与 team/task 且 legacy enabled 时，
 *    投影 false 按旧 command/run 状态（含 task）回退；出现过任意生命周期事件即严格关闭；
 *  - 无投影 / 投影无法判定 / 投影读取抛错（warn-once）回退旧 command/run 语义；
 *  - task 保留规则：按钮 off→on 不复活旧 task；
 *  - 命令 handler 同步写回根会话 Team mode（非根拒绝、setEnabled 失败返回 error 且不 deliver、无 agentTeams 跳过）。
 *
 * 运行：node --test tests/team-mode-binding.test.js
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply } = plugin
const COMMAND_NAME = 'using-agent-team'
const GATE_EVENT = 'tools/pre-execute'
const TOOL_SET = { id: 'team-mode-binding-tool-set' }
const TEAM_TOOL_NAMES = [
  'team_task_create', 'team_task_list', 'team_task_claim', 'team_task_update',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent', 'todo_write',
  'bash', 'read', 'grep', 'glob', 'write', 'edit', 'run_code', 'web_fetch', 'web_search', 'read_image', 'pwsh',
]
const PROVIDERS = {
  spawn: { name: 'spawn', capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true } },
}

const runEvent = (args) => ({ type: 'command/run', data: { name: COMMAND_NAME, args } })
const teamModeEvent = (enabled) => ({ type: 'team/mode', data: { enabled } })
const teamTaskEvent = () => ({ type: 'team/task', data: { version: 2, task: { id: 'task-1' } } })
const turnStart = (turn = 1) => ({ type: 'turn/start', data: { turn } })
const humanMessage = () => ({ type: 'user/message', data: { source: { kind: 'user' } } })
const closedEvents = () => [turnStart(1), humanMessage()]

/** 最小宿主：systemPrompt / commands / tools / subagents 齐全，sessionProjections / agentTeams 可按需注入。 */
function createHost({
  projectionService,
  agentTeams,
  projectionGetThrows = false,
  rootOfThrows = false,
} = {}) {
  const warnings = []
  const sections = []
  const commands = []
  const onCalls = []
  const startedCalls = []
  const registeredTools = []
  const services = {
    systemPrompt: { section: (definition) => { sections.push(definition) } },
    commands: { register: (definition) => { commands.push(definition) } },
    tools: {
      definitions: () => TEAM_TOOL_NAMES.map((name) => ({ name })),
      register: (definition) => { registeredTools.push(definition) },
    },
  }
  if (projectionService !== undefined) services.sessionProjections = projectionService
  if (agentTeams !== undefined) services.agentTeams = agentTeams
  const subagents = {
    startActivation: async function (spec) {
      startedCalls.push({ spec, self: this })
      return { kind: 'started' }
    },
    getProvider: (name) => PROVIDERS[name],
    rootOf: (agent) => {
      if (rootOfThrows) throw new Error('rootOf exploded')
      if (agent === undefined || agent === null) throw new TypeError('rootOf needs an agent')
      return agent.root ?? agent
    },
  }
  services.subagents = subagents
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    get: (name) => {
      if (name === 'sessionProjections' && projectionGetThrows) {
        throw new Error('projection get exploded')
      }
      return services[name]
    },
    inject: (deps, callback) => {
      callback({
        effect: (factory) => factory(),
        fiber: ctx.fiber,
        settings: ctx.settings,
        logger: ctx.logger,
      })
      return () => {}
    },
    effect: (factory) => factory(),
    fiber: { uid: 'test-fiber' },
    settings: { configure: () => () => {} },
    on: (...args) => {
      onCalls.push(args)
      return () => {}
    },
  }
  return { ctx, services, subagents, warnings, sections, commands, onCalls, startedCalls, registeredTools }
}

/**
 * 假 sessionProjections 服务。mode: 'getProjections' | 'snapshot' | 'both'。
 * values 可以是固定对象或 (session) => values（记录调用参数供断言）。
 */
function createProjectionService({
  values = {},
  mode = 'getProjections',
  getProjectionsThrows = false,
  snapshotThrows = false,
} = {}) {
  const calls = { getProjections: [], snapshot: [] }
  const resolveValues = (session) => (typeof values === 'function' ? values(session) : values)
  const service = {}
  if (mode !== 'snapshot') {
    service.getProjections = (session, keys) => {
      calls.getProjections.push({ session, keys })
      if (getProjectionsThrows) throw new Error('getProjections exploded')
      return { asOfSeq: 1, values: resolveValues(session) }
    }
  }
  if (mode !== 'getProjections') {
    service.snapshot = (session, keys) => {
      calls.snapshot.push({ session, keys })
      if (snapshotThrows) throw new Error('snapshot exploded')
      return { asOfSeq: 1, values: resolveValues(session) }
    }
  }
  return { service, calls }
}

/** Lead agent：会话事件可读（events 数组），同时记录 inject / steer 投递。 */
function leadAgent(events = []) {
  const notices = []
  const steers = []
  const session = { id: 's-lead', header: { id: 's-lead', delegationDepth: 0 }, events }
  return {
    id: 'lead-1',
    name: 'lead',
    session,
    notices,
    steers,
    inject(message) { notices.push(message) },
    steer(message) { steers.push(message) },
  }
}

/** rc.2 团队成员：rootOf 指向 Lead，delegationDepth=1。 */
function memberAgent(lead, events = closedEvents()) {
  const notices = []
  const steers = []
  return {
    id: 'member-1',
    name: 'impl',
    root: lead,
    session: { id: 's-member', header: { id: 's-member', delegationDepth: 1 }, events },
    notices,
    steers,
    inject(message) { notices.push(message) },
    steer(message) { steers.push(message) },
  }
}

function gateHandlers(host) {
  return host.onCalls.filter(([event]) => event === GATE_EVENT).map(([, handler]) => handler)
}

/** 调真实 pre-execute 处理器：必须恰好放行一次、不得 deny。 */
async function callGate(host, tool, agent, args = {}) {
  const handlers = gateHandlers(host)
  assert.equal(handlers.length, 1, `apply 必须恰好注册 1 个 ${GATE_EVENT} 处理器，实际 ${handlers.length} 个`)
  let nextCalls = 0
  const decisions = []
  for (const handler of handlers) {
    decisions.push(await handler({
      callId: `call-${tool}`,
      name: tool,
      arguments: args,
      agent,
      toolSet: TOOL_SET,
      signal: new AbortController().signal,
    }, () => {
      nextCalls += 1
      return Promise.resolve({ kind: 'allow', via: 'next' })
    }))
  }
  assert.equal(nextCalls, 1, `${tool} 必须放行（next 恰好一次），实际 ${nextCalls} 次`)
  assert.equal(decisions.filter((decision) => decision?.kind === 'deny').length, 0, `${tool} 不得 deny`)
}

const sectionText = (host, agent) => {
  assert.equal(host.sections.length, 1, 'apply 必须恰好注册一个 systemPrompt section')
  return host.sections[0].text({ agent, toolSet: TOOL_SET })
}

const commandOf = (host) => {
  const command = host.commands.find((definition) => definition.name === COMMAND_NAME)
  assert.ok(command, `必须注册 /${COMMAND_NAME} 命令`)
  return command
}

const noticeText = (notice) => String(notice?.content?.[0]?.text ?? '')

/** 扁平 SubagentActivationSpec（rc.2 生产形状）。 */
const childSpec = (agent, { provider = 'spawn', label = 'impl', agentOptions } = {}) => ({
  delivery: 'parent',
  provider,
  label,
  prompt: [{ type: 'text', text: 'do work' }],
  parent: agent,
  ...(agentOptions === undefined ? {} : { agentOptions }),
  signal: new AbortController().signal,
})

const projectionWarningCount = (warnings) => warnings.filter((message) => /agentTeam 投影/.test(String(message))).length

test('投影 enabled=true、无 command/run：section 注入、Lead / 成员门禁提醒、startActivation 走成员路由覆盖', async () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: true, tasks: [] } },
    mode: 'both',
  })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx, {
    member: { provider: 'prov-member', model: 'model-member' },
    subagent: { provider: 'prov-sub', model: 'model-sub' },
  })

  const lead = leadAgent(closedEvents())
  const text = sectionText(host, lead)
  assert.ok(text.length > 0, 'Team 投影 enabled=true 且无 command/run 时 section 必须非空')
  assert.match(text, /Agent-Team/)
  assert.deepEqual(projection.calls.getProjections[0].keys, ['agentTeam'], '必须按 agentTeam key 读投影')
  assert.equal(projection.calls.snapshot.length, 0, '有 getProjections 时不得走已弃用的 snapshot')

  // Lead 门禁：Team 开启即生效（无 command/run 记录）。
  await callGate(host, 'bash', lead)
  assert.equal(lead.notices.length, 1, 'Lead 门禁必须投递提醒')
  assert.match(noticeText(lead.notices[0]), /\[team-gate\]/)

  // 成员门禁：成员自身无 command/run，取 root（Lead）会话的 Team 投影。
  const member = memberAgent(lead)
  await callGate(host, 'bash', member)
  assert.equal(member.notices.length, 1, '成员门禁必须按 root 会话 Team 投影生效')
  assert.match(noticeText(member.notices[0]), /\[team-gate\]/)

  // 子代理模型路由：role=lead 的父会话直接派发 → 命中 member 路由覆盖。
  const spec = childSpec(lead, { agentOptions: { provider: 'caller', model: 'caller-model', maxTokens: 7 } })
  await host.subagents.startActivation(spec)
  assert.equal(host.startedCalls.length, 1)
  const forwarded = host.startedCalls[0].spec
  assert.deepEqual(
    forwarded.agentOptions,
    { provider: 'prov-member', model: 'model-member', maxTokens: 7 },
    'Team 投影开启时 startActivation 必须注入成员路由并保留其余 agentOptions',
  )
  assert.notEqual(forwarded, spec, '入参 spec 不得被就地改写')
  assert.equal(spec.agentOptions.provider, 'caller', '调用方 spec 不被污染')
  assert.deepEqual(host.warnings, [], `成功路径不得产生告警，实际：${JSON.stringify(host.warnings)}`)
})

test('投影 enabled=false + 历史 command/run on：section 为空、门禁静默、startActivation 不覆盖', async () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: false, tasks: [] } },
    mode: 'both',
  })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx, {
    member: { provider: 'prov-member', model: 'model-member' },
    subagent: { provider: 'prov-sub', model: 'model-sub' },
  })

  // 显式 team/mode false：会话已使用过 Team 开关，属于 Team 生命周期事件，严格以投影为准。
  const lead = leadAgent([runEvent('on'), teamModeEvent(false), ...closedEvents()])
  assert.equal(sectionText(host, lead), '', 'Team 按钮关闭时即使历史 command/run on，section 也必须为空')
  assert.equal(plugin.effectiveCommandState(host.ctx, lead.session).enabled, false, '按钮关即插件关')

  await callGate(host, 'bash', lead)
  assert.equal(lead.notices.length, 0, 'Team 关闭时 Lead 门禁不得提醒')
  const member = memberAgent(lead)
  await callGate(host, 'bash', member)
  assert.equal(member.notices.length, 0, 'Team 关闭时成员门禁不得提醒')

  const spec = childSpec(lead)
  await host.subagents.startActivation(spec)
  assert.equal(host.startedCalls.length, 1)
  assert.equal(host.startedCalls[0].spec, spec, 'Team 关闭时不得注入路由，原样转发')
  assert.equal(host.startedCalls[0].spec.agentOptions, undefined)
  assert.deepEqual(host.warnings, [], `关闭路径不得产生告警，实际：${JSON.stringify(host.warnings)}`)
})

test('兼容回退：投影 false + 历史 command/run on（含 task）+ 无 team/mode 与 team/task → 回退 legacy', async () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: false, tasks: [] } },
    mode: 'both',
  })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx, {
    member: { provider: 'prov-member', model: 'model-member' },
    subagent: { provider: 'prov-sub', model: 'model-sub' },
  })

  // 带 task：投影默认 false 不得把只用过命令的存量会话误判为关闭，task 必须保留。
  const task = '写一个解析器'
  const lead = leadAgent([runEvent(task), ...closedEvents()])
  assert.deepEqual(
    plugin.effectiveCommandState(host.ctx, lead.session),
    { enabled: true, task },
    '无 Team 生命周期事件时投影 false 必须回退 legacy（含 task）',
  )
  const text = sectionText(host, lead)
  assert.ok(text.length > 0, '兼容回退命中时 section 必须非空')
  assert.ok(text.includes(task), '兼容回退必须保留任务原文')

  // 门禁与路由注入同样按回退后的开启状态生效。
  await callGate(host, 'bash', lead)
  assert.equal(lead.notices.length, 1, '兼容回退命中时 Lead 门禁必须提醒')
  const spec = childSpec(lead)
  await host.subagents.startActivation(spec)
  assert.equal(host.startedCalls[0].spec.agentOptions.provider, 'prov-member', '兼容回退命中时路由注入必须生效')

  // 无 task 的 on：同样回退为纯 enabled。
  const onOnly = leadAgent([runEvent('on')])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, onOnly.session), { enabled: true })
  assert.ok(sectionText(host, onOnly).length > 0)

  // 新会话（无 command/run）仍为关闭：回退只救 legacy enabled 的存量会话。
  const fresh = leadAgent([])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, fresh.session), { enabled: false })
  assert.equal(sectionText(host, fresh), '')
  assert.deepEqual(host.warnings, [], `回退路径不得产生告警，实际：${JSON.stringify(host.warnings)}`)
})

test('投影 false + 历史 command/run on + 存在 team/mode {enabled:false}（无 team/task）→ 严格关闭，不回退', async () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: false, tasks: [] } },
  })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx)

  const lead = leadAgent([runEvent('on'), teamModeEvent(false), ...closedEvents()])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, lead.session), { enabled: false })
  assert.equal(sectionText(host, lead), '', '出现过 team/mode false 后不得回退 legacy')

  const withTask = leadAgent([runEvent('写一个解析器'), teamModeEvent(false)])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, withTask.session), { enabled: false }, '带 task 的 legacy 出现 team/mode false 后同样不得复活')

  await callGate(host, 'bash', lead)
  assert.equal(lead.notices.length, 0, '严格关闭时门禁不得提醒')
})

test('投影 false + 历史 command/run on + 存在 team/task（无 team/mode）→ 严格关闭，不回退', async () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: false, tasks: [] } },
  })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx)

  const lead = leadAgent([runEvent('写一个解析器'), teamTaskEvent(), ...closedEvents()])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, lead.session), { enabled: false })
  assert.equal(sectionText(host, lead), '', '仅出现 team/task 也属于 Team 生命周期事件，不得回退 legacy')
  await callGate(host, 'bash', lead)
  assert.equal(lead.notices.length, 0, '严格关闭时门禁不得提醒')
})

test('投影 false + 回退校验阶段事件不可读 → 保守不回退（返回关闭）', () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: false, tasks: [] } },
  })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx)
  let reads = 0
  const session = {
    id: 's-flaky-fallback',
    header: { id: 's-flaky-fallback', delegationDepth: 0 },
    snapshotEvents() {
      reads += 1
      if (reads === 1) return [runEvent('on')]
      throw new Error('second event read failed')
    },
  }
  // commandState 首次读取成功得到 legacy enabled，生命周期校验二次读取抛错 → 保守关闭。
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, session), { enabled: false })
})

test('无 sessionProjections 服务：旧 command/run 语义完全不变', async () => {
  const host = createHost()
  apply(host.ctx, {
    member: { provider: 'prov-member', model: 'model-member' },
    subagent: { provider: 'prov-sub', model: 'model-sub' },
  })

  const enabledLead = leadAgent([runEvent('on'), ...closedEvents()])
  assert.ok(sectionText(host, enabledLead).length > 0, '无投影时 command/run on 必须照旧开启提示')
  await callGate(host, 'bash', enabledLead)
  assert.equal(enabledLead.notices.length, 1, '无投影时 command/run on 必须照旧触发门禁')

  const disabledLead = leadAgent([runEvent('off'), ...closedEvents()])
  assert.equal(sectionText(host, disabledLead), '', '无投影时 command/run off 必须照旧关闭提示')
  assert.equal(plugin.effectiveCommandState(host.ctx, { events: [runEvent('on')] }).enabled, true)
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, { events: [runEvent('off')] }), { enabled: false })

  await host.subagents.startActivation(childSpec(enabledLead))
  assert.equal(host.startedCalls[0].spec.agentOptions.provider, 'prov-member', '无投影时 command/run on 的路由注入照旧')

  await host.subagents.startActivation(childSpec(disabledLead))
  assert.equal(host.startedCalls[1].spec.agentOptions, undefined, '无投影时 command/run off 的路由注入照旧跳过')
})

test('sessionProjections 缺少 agentTeam / enabled 非 boolean / 服务缺方法：均回退旧 command/run', async () => {
  const cases = [
    { label: 'values 为空对象', service: createProjectionService({ values: {} }).service },
    { label: 'agentTeam 为 undefined', service: createProjectionService({ values: { agentTeam: undefined } }).service },
    { label: 'agentTeam 非对象（数组）', service: createProjectionService({ values: { agentTeam: [] } }).service },
    { label: 'agentTeam 非对象（null）', service: createProjectionService({ values: { agentTeam: null } }).service },
    { label: 'enabled 非 boolean', service: createProjectionService({ values: { agentTeam: { enabled: 'true' } } }).service },
    { label: 'sessionProjections 无读取方法', service: {} },
  ]
  for (const { label, service } of cases) {
    const host = createHost({ projectionService: service })
    apply(host.ctx)
    const lead = leadAgent([runEvent('on')])
    assert.equal(plugin.teamModeSelection(host.ctx, lead.session), undefined, `${label}：teamModeSelection 必须返回 undefined`)
    assert.ok(sectionText(host, lead).length > 0, `${label}：必须回退 command/run on`)
    assert.deepEqual(plugin.effectiveCommandState(host.ctx, lead.session), { enabled: true }, `${label}：effectiveCommandState 必须回退 legacy`)
    assert.deepEqual(host.warnings, [], `${label}：无法判定不是故障，不得 warn`)
  }
})

test('teamModeSelection：优先 getProjections(session, ["agentTeam"])，无该方法时用 snapshot，返回 boolean', () => {
  const session = { id: 's-proj' }
  const both = createProjectionService({
    values: { agentTeam: { enabled: true } },
    mode: 'both',
    snapshotThrows: true,
  })
  const ctxBoth = { get: () => both.service }
  assert.equal(plugin.teamModeSelection(ctxBoth, session), true)
  assert.deepEqual(both.calls.getProjections.map((call) => call.keys), [['agentTeam']])
  assert.equal(both.calls.snapshot.length, 0, '有 getProjections 时不得调用 snapshot（即使它会抛错）')

  const snap = createProjectionService({
    values: { agentTeam: { enabled: false, tasks: [] } },
    mode: 'snapshot',
  })
  const ctxSnap = { get: () => snap.service }
  assert.equal(plugin.teamModeSelection(ctxSnap, session), false)
  // snapshot-only 回退必须 snapshot(session) 无 keys：传 ['agentTeam'] 会被宿主按 keys
  // 过滤 values、丢掉 modelSelection，使 activationCommandState 的 preloaded 无法复用。
  assert.deepEqual(snap.calls.snapshot.map((call) => call.keys), [undefined])
})

test('投影读取抛错：getProjections / snapshot / ctx.get 各自 warn-once 并回退旧 command/run，不抛异常', () => {
  // 1) getProjections 抛错：优先方法抛错后不回落 snapshot；同一 ctx 多次读取只 warn 一次。
  const getThrows = createProjectionService({
    values: { agentTeam: { enabled: true } },
    mode: 'both',
    getProjectionsThrows: true,
  })
  const hostGet = createHost({ projectionService: getThrows.service })
  apply(hostGet.ctx)
  const leadGet = leadAgent([runEvent('on')])
  let text
  assert.doesNotThrow(() => { text = sectionText(hostGet, leadGet) })
  assert.ok(text.length > 0, '投影读取抛错必须回退 legacy command/run on')
  text = sectionText(hostGet, leadGet)
  assert.ok(text.length > 0)
  assert.equal(getThrows.calls.snapshot.length, 0, 'getProjections 抛错后不得再调用 snapshot')
  assert.equal(projectionWarningCount(hostGet.warnings), 1, `同一 ctx 只 warn 一次，实际：${JSON.stringify(hostGet.warnings)}`)
  assert.match(hostGet.warnings[0], /agentTeam 投影.*getProjections exploded/)

  // 2) 只有 snapshot 且抛错：warn-once、不抛、回退 legacy。
  const snapThrows = createProjectionService({
    values: { agentTeam: { enabled: false } },
    mode: 'snapshot',
    snapshotThrows: true,
  })
  const hostSnap = createHost({ projectionService: snapThrows.service })
  apply(hostSnap.ctx)
  const leadSnap = leadAgent([runEvent('on')])
  assert.doesNotThrow(() => { sectionText(hostSnap, leadSnap) })
  assert.doesNotThrow(() => { sectionText(hostSnap, leadSnap) })
  assert.equal(projectionWarningCount(hostSnap.warnings), 1, `snapshot 抛错同一 ctx 只 warn 一次，实际：${JSON.stringify(hostSnap.warnings)}`)
  assert.match(hostSnap.warnings[0], /agentTeam 投影.*snapshot exploded/)
  assert.ok(sectionText(hostSnap, leadSnap).length > 0, 'snapshot 抛错必须回退 legacy')

  // 3) ctx.get('sessionProjections') 抛错：warn-once、不抛、回退 legacy。
  const hostCtx = createHost({ projectionGetThrows: true })
  apply(hostCtx.ctx)
  const leadCtx = leadAgent([runEvent('on')])
  assert.doesNotThrow(() => { sectionText(hostCtx, leadCtx) })
  assert.doesNotThrow(() => { sectionText(hostCtx, leadCtx) })
  assert.equal(projectionWarningCount(hostCtx.warnings), 1, `ctx.get 抛错同一 ctx 只 warn 一次，实际：${JSON.stringify(hostCtx.warnings)}`)
  assert.match(hostCtx.warnings[0], /agentTeam 投影.*projection get exploded/)
  assert.ok(sectionText(hostCtx, leadCtx).length > 0, 'ctx.get 抛错必须回退 legacy')
})

test('投影告警通道（logger.warn）自身抛错：不抛、不吞——console.error 兜底一次', () => {
  const projection = createProjectionService({
    values: { agentTeam: { enabled: true } },
    mode: 'snapshot',
    snapshotThrows: true,
  })
  const errorLogs = []
  const originalConsoleError = console.error
  console.error = (message) => { errorLogs.push(String(message)) }
  try {
    const ctx = {
      logger: { warn() { throw new Error('logger sink broken') } },
      get: () => projection.service,
    }
    assert.doesNotThrow(() => {
      assert.equal(plugin.teamModeSelection(ctx, { id: 's-warn-sink' }), undefined)
    }, '告警通道失败不得让 teamModeSelection 抛错')
    // 第二次调用被 warn-once 去重：告警通道只尝试一次，console.error 也只兜底一次。
    assert.doesNotThrow(() => { plugin.teamModeSelection(ctx, { id: 's-warn-sink' }) })
  } finally {
    console.error = originalConsoleError
  }
  assert.equal(errorLogs.length, 1, `logger.warn 失败必须 console.error 兜底一次，实际 ${errorLogs.length} 次：${JSON.stringify(errorLogs)}`)
  assert.match(errorLogs[0], /agentTeam 投影告警通道失败.*logger sink broken/)
})

test('task 保留：投影 true 且 task 后没有 team/mode false → 保留；task 后 false 再 true → 不复活旧 task', () => {
  const projection = createProjectionService({ values: { agentTeam: { enabled: true, tasks: [] } } })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx)

  const task = '写一个解析器'
  const kept = leadAgent([runEvent(task)])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, kept.session), { enabled: true, task }, 'task 后无 team/mode false 必须保留')
  const keptText = sectionText(host, kept)
  assert.match(keptText, /本会话任务/)
  assert.ok(keptText.includes(task), 'section 必须保留任务原文')

  const cleared = leadAgent([runEvent(task), teamModeEvent(false), teamModeEvent(true)])
  assert.deepEqual(
    plugin.effectiveCommandState(host.ctx, cleared.session),
    { enabled: true },
    'task 后出现 team/mode false（即使随后 true）不得复活旧 task',
  )
  const clearedText = sectionText(host, cleared)
  assert.ok(clearedText.length > 0, 'Team 重新开启后 section 必须恢复非空')
  assert.ok(!clearedText.includes('本会话任务'), '不得出现任务段')
  assert.ok(!clearedText.includes(task), '不得复活旧任务原文')

  const offThenTask = leadAgent([teamModeEvent(false), runEvent(task)])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, offThenTask.session), { enabled: true, task }, 'false 在 task 之前不影响保留')

  const onOnly = leadAgent([runEvent('on')])
  assert.deepEqual(plugin.effectiveCommandState(host.ctx, onOnly.session), { enabled: true }, 'legacy 无 task 时只返回 enabled')
})

test('task 保留：事件在 task 校验阶段不可读时保守不带 task（legacy 读取仍正常）', () => {
  const projection = createProjectionService({ values: { agentTeam: { enabled: true, tasks: [] } } })
  const host = createHost({ projectionService: projection.service })
  apply(host.ctx)
  const task = '秘密任务'
  let reads = 0
  const session = {
    id: 's-flaky',
    header: { id: 's-flaky', delegationDepth: 0 },
    snapshotEvents() {
      reads += 1
      if (reads === 1) return [runEvent(task)]
      throw new Error('second event read failed')
    },
  }
  assert.deepEqual(
    plugin.effectiveCommandState(host.ctx, session),
    { enabled: true },
    'task 后事件不可读必须保守不保留 task，仍按投影 enabled=true',
  )
})

test('handler 双向绑定：on/task 调 setEnabled(root,true)，off 调 setEnabled(root,false)，再 deliver/steer', async () => {
  const calls = []
  const order = []
  const agentTeams = {
    async setEnabled(...args) {
      order.push('setEnabled')
      calls.push(args)
      return undefined
    },
  }
  const host = createHost({ agentTeams })
  apply(host.ctx)
  const command = commandOf(host)

  const lead = {
    id: 'lead-1',
    name: 'lead',
    session: { id: 's-lead', header: { id: 's-lead', delegationDepth: 0 }, events: [] },
    inject(message) { order.push('inject'); this.injected = (this.injected ?? []).concat(message) },
    steer(message) { order.push('steer'); this.steered = (this.steered ?? []).concat(message) },
  }
  const signal = new AbortController().signal

  let result = await command.handler({ rawInput: 'on', agent: lead, signal })
  assert.deepEqual(result, { kind: 'success', text: '已开启 Agent-Team 强制委派提醒。用 /using-agent-team off 关闭。' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], lead, 'setEnabled 第一参数必须是根 Agent')
  assert.equal(calls[0][1], true, 'on 必须写回 enabled=true')
  assert.equal(calls[0][2], signal, 'setEnabled 必须透传 invocation.signal')
  assert.equal(lead.injected?.length, 1, 'on 走 inject 一次')
  assert.equal(lead.steered, undefined, 'on 不走 steer')
  assert.equal(order.at(-1), 'inject', '同步 setEnabled 必须在 deliver 之前')

  order.length = 0
  result = await command.handler({ rawInput: ' 写一个解析器 ', agent: lead, signal })
  assert.equal(result.kind, 'success')
  assert.match(result.text, /任务已转交给模型/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1][1], true, '带 task 必须写回 enabled=true')
  assert.equal(lead.steered?.length, 1, '带 task 走 steer 一次')
  assert.equal(lead.injected?.length, 1, '带 task 不得再 inject')
  assert.ok(noticeText(lead.steered[0]).includes('写一个解析器'))
  assert.deepEqual(order, ['setEnabled', 'steer'], '同步成功后再 steer')

  order.length = 0
  result = await command.handler({ rawInput: '  OFF  ', agent: lead, signal })
  assert.deepEqual(result, { kind: 'success', text: '已关闭 Agent-Team 强制委派提醒。' })
  assert.equal(calls.length, 3)
  assert.equal(calls[2][1], false, 'off 必须写回 enabled=false')
  assert.equal(lead.injected?.length, 2, 'off 走 inject 一次')
  assert.equal(lead.steered?.length, 1, 'off 不 steer')
  assert.deepEqual(order, ['setEnabled', 'inject'], '同步成功后再 inject')
})

test('handler 非根会话：返回 error、不调 setEnabled、不 deliver', async () => {
  const calls = []
  const agentTeams = { async setEnabled(...args) { calls.push(args) } }
  const host = createHost({ agentTeams })
  apply(host.ctx)
  const command = commandOf(host)
  const lead = leadAgent([])
  const member = memberAgent(lead)

  const result = await command.handler({ rawInput: 'on', agent: member, signal: new AbortController().signal })
  assert.deepEqual(result, {
    kind: 'error',
    text: '/using-agent-team 只能在根会话执行（智能体团队协作开关仅根会话可切换）。',
  })
  assert.equal(calls.length, 0, '非根会话不得调用 setEnabled')
  assert.equal(member.notices.length, 0, '非根失败不得 deliver')
})

test('handler setEnabled 失败：返回 error、不 deliver、不抛；重试成功后可正常 deliver', async () => {
  const calls = []
  let fail = true
  const agentTeams = {
    async setEnabled(...args) {
      calls.push(args)
      if (fail) throw new Error('sync boom')
    },
  }
  const host = createHost({ agentTeams })
  apply(host.ctx)
  const command = commandOf(host)
  const lead = leadAgent([])

  let first
  await assert.doesNotReject(async () => {
    first = await command.handler({ rawInput: 'on', agent: lead, signal: new AbortController().signal })
  }, 'setEnabled reject 不得让 handler 抛出')
  assert.deepEqual(first, { kind: 'error', text: '同步智能体团队协作开关失败：sync boom' })
  assert.equal(calls.length, 1)
  assert.equal(lead.notices.length, 0, '同步失败不得 deliver')
  assert.equal(lead.steers.length, 0, '同步失败不得 steer')

  fail = false
  const signal = new AbortController().signal
  const second = await command.handler({ rawInput: '重试任务', agent: lead, signal })
  assert.equal(second.kind, 'success')
  assert.equal(calls.length, 2)
  assert.equal(calls[1][0], lead)
  assert.equal(calls[1][1], true)
  assert.equal(calls[1][2], signal)
  assert.equal(lead.steers.length, 1, '重试成功必须正常 steer 一次')
  assert.equal(lead.notices.length, 0)
  assert.ok(noticeText(lead.steers[0]).includes('重试任务'))
})

test('handler 防御：agent 缺失 / rootOf 抛错 / root 缺失均返回 error，不调 setEnabled、不 deliver、不抛', async () => {
  // agent 缺失
  const calls = []
  const agentTeams = { async setEnabled(...args) { calls.push(args) } }
  const host = createHost({ agentTeams })
  apply(host.ctx)
  const command = commandOf(host)
  let result = await command.handler({ rawInput: 'on' })
  assert.equal(result.kind, 'error')
  assert.match(result.text, /同步智能体团队协作开关失败/)
  assert.equal(calls.length, 0)

  // rootOf 抛错
  const rootOfHost = createHost({ agentTeams, rootOfThrows: true })
  apply(rootOfHost.ctx)
  const rootOfCommand = commandOf(rootOfHost)
  const agent = leadAgent([])
  result = await rootOfCommand.handler({ rawInput: 'on', agent })
  assert.deepEqual(result, { kind: 'error', text: '同步智能体团队协作开关失败：rootOf exploded' })
  assert.equal(calls.length, 0)
  assert.equal(agent.notices.length, 0)

  // rootOf 返回 undefined（无法定位根会话）
  const badRootHost = createHost({ agentTeams })
  badRootHost.subagents.rootOf = () => undefined
  apply(badRootHost.ctx)
  const badRootCommand = commandOf(badRootHost)
  const agent2 = leadAgent([])
  result = await badRootCommand.handler({ rawInput: 'on', agent: agent2 })
  assert.deepEqual(result, { kind: 'error', text: '同步智能体团队协作开关失败：无法定位团队根会话。' })
  assert.equal(calls.length, 0)
  assert.equal(agent2.notices.length, 0)
})

test('handler 无 agentTeams / 无 setEnabled：跳过同步仍成功，保持旧 command/run 行为', async () => {
  const hostNoService = createHost()
  apply(hostNoService.ctx)
  const commandNoService = commandOf(hostNoService)
  const lead1 = leadAgent([])
  const result1 = await commandNoService.handler({ rawInput: 'on', agent: lead1 })
  assert.equal(result1.kind, 'success')
  assert.equal(lead1.notices.length, 1, '无 agentTeams 时仍按原逻辑 inject')
  assert.equal(lead1.steers.length, 0)

  const hostNoMethod = createHost({ agentTeams: { isEnabled: () => true } })
  apply(hostNoMethod.ctx)
  const commandNoMethod = commandOf(hostNoMethod)
  const lead2 = leadAgent([])
  const result2 = await commandNoMethod.handler({ rawInput: '任务', agent: lead2 })
  assert.equal(result2.kind, 'success')
  assert.equal(lead2.steers.length, 1, '无 setEnabled 时仍按原逻辑 steer')
  assert.equal(hostNoMethod.warnings.length, 0, '跳过同步不得 warn')
})

test('handler 缺少 rootOf 时按 root === agent 处理：直接对当前 agent 调 setEnabled', async () => {
  const calls = []
  const agentTeams = { async setEnabled(...args) { calls.push(args) } }
  const host = createHost({ agentTeams })
  host.subagents.rootOf = undefined
  apply(host.ctx)
  const command = commandOf(host)
  const agent = leadAgent([])
  const result = await command.handler({ rawInput: 'off', agent })
  assert.equal(result.kind, 'success')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], agent)
  assert.equal(calls[0][1], false)
})

test('兼容导出：enabledIn 保持 commandState 薄封装，effectiveCommandState 事件不可读仍抛 TypeError', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(plugin.enabledIn({ events: [runEvent('on')] }), true)
  assert.equal(plugin.enabledIn({ events: [runEvent('off')] }), false)
  assert.throws(() => plugin.enabledIn({}), TypeError)
  assert.throws(() => plugin.effectiveCommandState(host.ctx, {}), TypeError)
})
