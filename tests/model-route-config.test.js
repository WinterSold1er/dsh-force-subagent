/**
 * 模型路由配置测试：resolveConfig 深合并与回退、成员/子代理路由分流、enabled 透传。
 * 运行：node --test tests/
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply, resolveConfig, normalizeRoute, Config, isReviewerActivation, memberIds, DEFAULT_CONFIG, DEFAULT_ROUTE } = plugin

const COMMAND_NAME = 'using-agent-team'

/** 开启 Agent-Team 的 command/run 事件（parseCommandInput('') 解析为 enabled: true）。 */
const enableEvent = () => ({ type: 'command/run', data: { name: COMMAND_NAME, args: '' } })
/** agent-team 在 startActivation 之前写入的成员登记事件；member.id 就是 childId。 */
const memberEvent = (id) => ({ type: 'team/member', data: { version: 2, teamId: 'team-1', member: { id } } })
/** 真实结构：request.parent 是 Agent，其 .session 才暴露 events（与 index.js 既有 commandState 用法一致）。 */
const sessionWith = (...events) => ({ events: [enableEvent(), ...events] })

function createSubagents({ agentOptions = true } = {}) {
  const calls = []
  return {
    calls,
    startActivation(spec) {
      calls.push(spec)
      return { ok: true }
    },
    getProvider: () => ({ capabilities: { agentOptions } }),
  }
}

function createHost(subagents, warnings) {
  const disposers = []
  // 与 tests/mode-flat.test.js 同一口径：systemPrompt / commands 必须给到位。缺任何一个都会让
  // apply 自己告警「服务未就绪」，那条无关告警会污染 reviewer 用例的 warn 计数断言。
  const systemPrompt = { sections: [], section: (definition) => { systemPrompt.sections.push(definition) } }
  const commands = { registered: [], register: (definition) => { commands.registered.push(definition) } }
  const ctx = {
    inject: (deps, callback) => callback({
      effect: (factory) => factory(),
      fiber: ctx.fiber ?? { uid: 'test-fiber' },
      settings: ctx.settings ?? { configure: () => () => {} },
      logger: ctx.logger,
    }),
    logger: { warn: (message) => warnings.push(message) },
    get: (service) => (
      service === 'subagents' ? subagents
        : service === 'systemPrompt' ? systemPrompt
          : service === 'commands' ? commands
            : undefined
    ),
    on: () => {},
    effect: (fn) => { disposers.push(fn()) },
  }
  return { ctx, disposers }
}

function install(config, options) {
  const subagents = createSubagents(options)
  const warnings = []
  const host = createHost(subagents, warnings)
  apply(host.ctx, config)
  return { subagents, warnings, ctx: host.ctx, disposers: host.disposers }
}

test('默认路由不回归：与历史硬编码一致', () => {
  assert.deepEqual(DEFAULT_ROUTE, { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' })
  assert.deepEqual(DEFAULT_CONFIG, {
    enabled: true,
    mode: 'nested',
    member: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' },
    subagent: { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' },
    workspaces: {},
  })
  assert.deepEqual(resolveConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({}), DEFAULT_CONFIG)
})

test('空配置时成员与子代理都走默认路由', () => {
  const { subagents } = install(undefined)
  subagents.startActivation({
    childId: 'child-a',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: {} },
  })
  assert.equal(subagents.calls.length, 1)
  assert.equal(subagents.calls[0].request.agentOptions.provider, DEFAULT_ROUTE.provider)
  assert.equal(subagents.calls[0].request.agentOptions.model, DEFAULT_ROUTE.model)
})

test('成员 childId 走 member 路由，其余 agentOptions 原样透传', () => {
  const config = { member: { provider: 'p-member', model: 'm-member' }, subagent: { provider: 'p-sub', model: 'm-sub' } }
  const { subagents } = install(config)
  const spec = {
    childId: 'child-a',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: { maxTokens: 64, reasoningEffort: 'high' } },
  }
  subagents.startActivation(spec)

  const sent = subagents.calls[0]
  assert.equal(sent.request.agentOptions.provider, 'p-member')
  assert.equal(sent.request.agentOptions.model, 'm-member')
  assert.equal(sent.request.agentOptions.maxTokens, 64)
  assert.equal('reasoningEffort' in sent.request.agentOptions, false)
  assert.equal('provider' in spec.request.agentOptions, false, '入参 spec 不得被就地改写')
})

test('非成员带 childId 不误判：走 subagent 路由', () => {
  const config = { member: { provider: 'p-member', model: 'm-member' }, subagent: { provider: 'p-sub', model: 'm-sub' } }
  const { subagents } = install(config)
  subagents.startActivation({
    childId: 'stranger',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: {} },
  })
  assert.equal(subagents.calls[0].request.agentOptions.provider, 'p-sub')
  assert.equal(subagents.calls[0].request.agentOptions.model, 'm-sub')
})

test('无 childId 的普通 subagent 走 subagent 路由', () => {
  const config = { member: { provider: 'p-member', model: 'm-member' }, subagent: { provider: 'p-sub', model: 'm-sub' } }
  const { subagents } = install(config)
  subagents.startActivation({
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: {} },
  })
  assert.equal(subagents.calls[0].request.agentOptions.provider, 'p-sub')
})

test('enabled=false 完全透传：原 spec 对象转发、reasoningEffort 保留', () => {
  const { subagents } = install({ enabled: false, member: { provider: 'p-member', model: 'm-member' } })
  const spec = {
    childId: 'child-a',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: { reasoningEffort: 'high', maxTokens: 8 } },
  }
  subagents.startActivation(spec)

  assert.equal(subagents.calls[0], spec, '必须原对象转发，不得复制或改写')
  assert.equal(subagents.calls[0].request.agentOptions.reasoningEffort, 'high')
  assert.equal(subagents.calls[0].request.agentOptions.maxTokens, 8)
  assert.equal('provider' in subagents.calls[0].request.agentOptions, false)
})

test('部分配置深合并：缺省字段各自回退', () => {
  const value = resolveConfig({ member: { provider: 'p-member' }, subagent: { model: 'm-sub' } })
  assert.equal(value.member.provider, 'p-member')
  assert.equal(value.member.model, DEFAULT_ROUTE.model)
  assert.equal(value.subagent.provider, DEFAULT_ROUTE.provider)
  assert.equal(value.subagent.model, 'm-sub')
  assert.equal(value.enabled, true)
})

test('非法配置回退默认且不抛', () => {
  assert.deepEqual(resolveConfig(null), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({ enabled: 'yes', member: 42, subagent: [] }), DEFAULT_CONFIG)
  assert.equal(resolveConfig({ member: { provider: '', model: 7 } }).member.provider, DEFAULT_ROUTE.provider)
  assert.equal(resolveConfig({ member: { provider: '', model: 7 } }).member.model, DEFAULT_ROUTE.model)
})

test('memberIds 只认 team/member 事件的 member.id', () => {
  const ids = memberIds({
    events: [
      memberEvent('child-a'),
      { type: 'other', data: { member: { id: 'ignored' } } },
      { type: 'team/member', data: { member: { name: 'no-id' } } },
      memberEvent('child-b'),
    ],
  })
  assert.deepEqual([...ids].sort(), ['child-a', 'child-b'])
  assert.equal(memberIds({}).size, 0)
  assert.equal(memberIds(undefined).size, 0)
  assert.equal(memberIds({ snapshotEvents: () => [memberEvent('child-c')] }).has('child-c'), true)
})

test('会话未开启 /using-agent-team 时不注入路由', () => {
  const { subagents } = install({ member: { provider: 'p-member', model: 'm-member' } })
  subagents.startActivation({
    childId: 'child-a',
    provider: 'p-origin',
    request: { parent: { session: { events: [] } }, agentOptions: { reasoningEffort: 'keep' } },
  })
  assert.equal('provider' in subagents.calls[0].request.agentOptions, false)
  assert.equal(subagents.calls[0].request.agentOptions.reasoningEffort, 'keep')
})

test('provider 未声明 agentOptions 能力时不注入', () => {
  const { subagents } = install({}, { agentOptions: false })
  subagents.startActivation({
    childId: 'child-a',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: { reasoningEffort: 'keep' } },
  })
  assert.equal('provider' in subagents.calls[0].request.agentOptions, false)
  assert.equal(subagents.calls[0].request.agentOptions.reasoningEffort, 'keep')
})

test('重复 apply 不叠加包裹', () => {
  const subagents = createSubagents()
  const warnings = []
  const host = createHost(subagents, warnings)
  apply(host.ctx, {})
  apply(host.ctx, {})
  assert.equal(
    warnings.some((message) => String(message).includes('包裹已安装')),
    true,
    '第二次 apply 应命中已包裹分支并告警',
  )
})

test('开启态但父会话无任何 team/member 事件：带 childId 也必须走 subagent 路由', () => {
  const { subagents } = install({
    member: { provider: 'p-member', model: 'm-member' },
    subagent: { provider: 'p-sub', model: 'm-sub' },
  })
  subagents.startActivation({
    childId: 'child-a',
    provider: 'p-origin',
    request: { parent: { session: sessionWith() }, agentOptions: {} },
  })
  const sent = subagents.calls[0].request.agentOptions
  assert.deepEqual({ provider: sent.provider, model: sent.model }, { provider: 'p-sub', model: 'm-sub' },
    '成员集合为空时不得走 member 路由')
  assert.notEqual(sent.model, 'm-member', '不得误用 member 路由')
})

test('enabled=false：显式 provider/model/reasoningEffort/maxTokens 必须逐字段原样转发', () => {
  const { subagents } = install({
    enabled: false,
    member: { provider: 'p-member', model: 'm-member' },
    subagent: { provider: 'p-sub', model: 'm-sub' },
  })
  const requested = { provider: 'p', model: 'm', reasoningEffort: 'max', maxTokens: 123 }
  const session = () => sessionWith(memberEvent('child-a'))
  subagents.startActivation({ childId: 'child-a', provider: 'p-origin', request: { parent: { session: session() }, agentOptions: requested } })
  subagents.startActivation({ childId: 'stranger', provider: 'p-origin', request: { parent: { session: session() }, agentOptions: requested } })

  assert.equal(subagents.calls.length, 2, '透传仍必须逐次调用原 startActivation')
  assert.deepEqual(subagents.calls[0].request.agentOptions, { provider: 'p', model: 'm', reasoningEffort: 'max', maxTokens: 123 },
    '成员激活的 agentOptions 必须原样转发，不被 member 路由覆盖')
  assert.deepEqual(subagents.calls[1].request.agentOptions, requested, '非成员同样透传，不被 subagent 路由覆盖')
  assert.equal('reasoningEffort' in subagents.calls[0].request.agentOptions, true, 'enabled=false 不得删 reasoningEffort')
  assert.notEqual(subagents.calls[0].request.agentOptions.provider, DEFAULT_ROUTE.provider, '不得被默认路由覆盖')
  assert.deepEqual(requested, { provider: 'p', model: 'm', reasoningEffort: 'max', maxTokens: 123 }, '入参 agentOptions 不得被就地改写')
})

test('只配 subagent.model：注入侧 provider 回退默认、model 生效，member 保持全默认；DEFAULT_CONFIG 不被污染', () => {
  const { subagents } = install({ subagent: { model: 'm2' } })
  subagents.startActivation({ childId: 'child-a', provider: 'p-origin', request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: {} } })
  subagents.startActivation({ childId: 'stranger', provider: 'p-origin', request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: {} } })

  const member = subagents.calls[0].request.agentOptions
  const subagent = subagents.calls[1].request.agentOptions
  assert.deepEqual({ provider: member.provider, model: member.model }, DEFAULT_CONFIG.member, '未配置的 member 必须保持默认路由')
  assert.deepEqual({ provider: subagent.provider, model: subagent.model }, { provider: DEFAULT_CONFIG.subagent.provider, model: 'm2' },
    '只给 model 时 provider 必须回退默认、model 必须换成配置值')
  assert.notEqual(subagent.model, DEFAULT_CONFIG.subagent.model, 'model 必须真的被替换')
  assert.equal(subagent.provider, DEFAULT_CONFIG.subagent.provider, 'provider 不得被顺手改掉')

  const copy = resolveConfig({})
  assert.notEqual(copy, DEFAULT_CONFIG, 'resolveConfig 必须返回副本，不得交出 DEFAULT_CONFIG')
  copy.member.model = 'tampered'
  copy.enabled = false
  assert.equal(DEFAULT_CONFIG.enabled, true, 'DEFAULT_CONFIG 不得被调用方改动污染')
  assert.equal(DEFAULT_CONFIG.member.model, DEFAULT_ROUTE.model, 'DEFAULT_CONFIG 不得被调用方改动污染')
})

test('重复 apply 的 Symbol 守卫（行为侧）：一次激活只让底层执行一次，已生效路由不被替换', () => {
  const subagents = createSubagents()
  const warnings = []
  const host = createHost(subagents, warnings)
  apply(host.ctx, {})
  apply(host.ctx, { subagent: { model: 'm2' } })

  subagents.startActivation({ childId: 'stranger', provider: 'p-origin', request: { parent: { session: sessionWith(memberEvent('child-a')) }, agentOptions: {} } })
  assert.equal(subagents.calls.length, 1, '重复 apply 不得叠加包裹')
  assert.equal(subagents.calls[0].request.agentOptions.model, DEFAULT_CONFIG.subagent.model,
    '第二次 apply 的 config 不得替换已生效的路由')
  assert.equal(warnings.filter((message) => String(message).includes('包裹已安装')).length, 1,
    `重复 apply 必须恰好 warn 一次，实际：${JSON.stringify(warnings)}`)
})

/** teammate 父会话没有自己的 command/run 记录；只有团队 root 会话才有。 */
function createTeammateHost({ rootEnabled }) {
  const warnings = []
  const calls = []
  const rootSession = {
    events: rootEnabled
      ? [{ type: 'command/run', data: { name: 'using-agent-team', args: 'on' } }]
      : [],
  }
  const teammateSession = { events: [] }
  const subagents = {
    calls,
    startActivation(spec) { calls.push(spec); return { ok: true } },
    getProvider: () => ({ capabilities: { agentOptions: true } }),
  }
  const parent = { session: teammateSession }
  const agentTeams = {
    tryMembership: (agent) => (agent === parent ? { role: 'teammate', root: { session: rootSession } } : undefined),
  }
  const ctx = {
    inject: (deps, callback) => callback({
      effect: (factory) => factory(),
      fiber: { uid: 'teammate-fiber' },
      settings: { configure: () => () => {} },
      logger: { warn: () => {} },
    }),
    logger: { warn: (message) => warnings.push(message) },
    get: (name) => (name === 'subagents' ? subagents : name === 'agentTeams' ? agentTeams : undefined),
    on: () => {},
    effect: (factory) => factory(),
    fiber: { uid: 'teammate-fiber' },
    settings: { configure: () => () => {} },
  }
  return { ctx, subagents, warnings, rootSession, teammateSession, parent }
}

test('缺陷1 回归：teammate 父会话自身无 command/run 记录时，仍按团队 root 会话注入 subagent 路由', () => {
  const host = createTeammateHost({ rootEnabled: true })
  apply(host.ctx, { member: { provider: 'p-member', model: 'm-member' }, subagent: { provider: 'p-sub', model: 'm-sub' } })

  host.subagents.startActivation({ provider: 'spawn', request: { parent: host.parent, agentOptions: {} } })

  assert.equal(host.subagents.calls[0].request.agentOptions.provider, 'p-sub', 'root 已开启时必须注入子代理路由')
  assert.equal(host.subagents.calls[0].request.agentOptions.model, 'm-sub')
})

test('缺陷1 回归：root 会话未开启 /using-agent-team 时不注入（teammate 父会话同样适用）', () => {
  const host = createTeammateHost({ rootEnabled: false })
  apply(host.ctx, {})

  host.subagents.startActivation({ provider: 'spawn', request: { parent: host.parent, agentOptions: { reasoningEffort: 'keep' } } })

  assert.equal('provider' in host.subagents.calls[0].request.agentOptions, false, 'root 未开启不得注入')
  assert.equal(host.subagents.calls[0].request.agentOptions.reasoningEffort, 'keep')
})

test('缺陷2 回归：非法 mode 在子代理路由路径也必须告警（不得静默回退），且逐次激活只 warn 一次', () => {
  const { subagents, warnings } = install({ mode: 'bogus' })
  subagents.startActivation({
    childId: 'child-mode-warn',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-mode-warn')) }, agentOptions: {} },
  })
  const modeWarnings = warnings.filter((message) => /mode 取值非法/.test(message))
  assert.equal(modeWarnings.length, 1, `非法 mode 必须告警恰好一次，实际 warnings=${JSON.stringify(warnings)}`)
  assert.match(modeWarnings[0], /回退 'nested'/)

  subagents.startActivation({ provider: 'p-origin', request: { parent: { session: sessionWith() }, agentOptions: {} } })
  assert.equal(
    warnings.filter((message) => /mode 取值非法/.test(message)).length,
    1,
    '每次子代理激活都重新解析配置，逐次告警会刷屏',
  )
})

// ── reviewer（审查代码模型）路由：配置解析、优先级链与注入 ────────────────────

const REVIEWER_ROUTE = { provider: 'review-prov', model: 'review-model' }
/**
 * reviewer 用例的 warn 口径：夹具已提供 systemPrompt / commands 服务，apply 不该再出现
 * 「服务未就绪」这类无关告警。这里不过滤而是先证明这一点——否则「不得告警」的断言会被
 * 无关告警污染，真正的 reviewer 告警反而被掩盖。
 */
const reviewWarnings = (warnings) => {
  const notReady = warnings.filter((message) => /服务未就绪/.test(message))
  assert.deepEqual(notReady, [], `夹具必须提供 systemPrompt / commands 服务，否则 warn 计数断言失真：${JSON.stringify(notReady)}`)
  return warnings
}

test('R0 默认配置不挂 reviewer 字段：DEFAULT_CONFIG 与 resolveConfig(空) 仍深相等', () => {
  assert.equal('reviewer' in DEFAULT_CONFIG, false, 'DEFAULT_CONFIG 不得新增 reviewer 键')
  assert.equal('reviewer' in resolveConfig(undefined), false, '未配置 reviewer 不得挂 reviewer: undefined')
  assert.equal('reviewer' in resolveConfig({}), false)
  assert.equal('reviewer' in resolveConfig({ reviewer: { provider: '', model: '' } }), false, '面板留空写回的两段空串等于未配置')
  assert.equal('reviewer' in resolveConfig({ reviewer: {} }), false)
  assert.equal('reviewer' in resolveConfig({ reviewer: null }), false)
  assert.deepEqual(resolveConfig({ reviewer: { provider: '', model: '' } }), DEFAULT_CONFIG)
})

test('R1 全局 reviewer 配齐才生效；只配一半整条忽略并 warn-once', () => {
  const warnings = []
  const warn = (message) => warnings.push(message)
  assert.deepEqual(resolveConfig({ reviewer: REVIEWER_ROUTE }, warn).reviewer, REVIEWER_ROUTE)

  assert.equal('reviewer' in resolveConfig({ reviewer: { provider: 'only-p', model: '' } }, warn), false, '缺 model 不得注入残缺路由')
  assert.equal('reviewer' in resolveConfig({ reviewer: { provider: '', model: 'only-m' } }, warn), false, '缺 provider 不得注入残缺路由')
  assert.equal('reviewer' in resolveConfig({ reviewer: { provider: 42, model: 'm' } }, warn), false, '非字符串不得算配置')

  const halfWarnings = warnings.filter((message) => /只配置了一半/.test(message))
  assert.equal(halfWarnings.length, 1, `半残 reviewer 路由必须恰好告警一次，实际 ${halfWarnings.length} 次：${JSON.stringify(halfWarnings)}`)
  assert.match(halfWarnings[0], /reviewer/)

  // 同一处半残配置在每次实时解析里都会重来，逐次告警会刷屏。
  resolveConfig({ reviewer: { provider: 'only-p', model: '' } }, warn)
  resolveConfig({ reviewer: { provider: '', model: 'only-m' } }, warn)
  assert.equal(warnings.filter((message) => /只配置了一半/.test(message)).length, 1, 'warn-once 失效：重复解析仍在告警')
})

test('R2 工作区 reviewer 逐项解析：配齐才挂字段，半残告警且不挂', () => {
  const warnings = []
  const value = resolveConfig({
    workspaces: {
      '/repo/a': { reviewer: REVIEWER_ROUTE },
      '/repo/b': { reviewer: { provider: 'half', model: '' } },
      '/repo/c': { reviewer: { provider: '', model: '' } },
    },
  }, (message) => warnings.push(message))

  assert.deepEqual(value.workspaces['/repo/a'].reviewer, REVIEWER_ROUTE)
  assert.equal('reviewer' in value.workspaces['/repo/b'], false, '半残配置不得留在工作区条目里')
  assert.equal('reviewer' in value.workspaces['/repo/c'], false)
  assert.deepEqual(Object.keys(value.workspaces['/repo/c']), ['member', 'subagent'], '未配 reviewer 的工作区条目形状不得变化')
  assert.equal(warnings.filter((message) => /只配置了一半/.test(message)).length, 1, '/repo/b 的半残配置必须告警一次')
  assert.match(warnings.find((message) => /只配置了一半/.test(message)), /\/repo\/b/)
})

test('R3 审查代码的激活命中 reviewer 路由：Lead 直系与 teammate 的下级都改用 reviewer 路由', () => {
  const config = { member: { provider: 'm-p', model: 'm-m' }, subagent: { provider: 's-p', model: 's-m' }, reviewer: REVIEWER_ROUTE }

  const member = install(config)
  member.subagents.startActivation({
    childId: 'child-reviewer',
    name: 'reviewer',
    provider: 'spawn',
    label: 'review impl',
    request: { parent: { session: sessionWith(memberEvent('child-reviewer')) }, agentOptions: { reasoningEffort: 'high', temperature: 0.2 } },
  })
  assert.deepEqual(
    { provider: member.subagents.calls[0].request.agentOptions.provider, model: member.subagents.calls[0].request.agentOptions.model },
    REVIEWER_ROUTE,
    '成员身份的 reviewer 必须走 reviewer 路由而不是 member 路由',
  )
  assert.equal(member.subagents.calls[0].request.agentOptions.reasoningEffort, undefined, '注入必须照旧删除 reasoningEffort')
  assert.equal(member.subagents.calls[0].request.agentOptions.temperature, 0.2, '其余 agentOptions 字段保留')

  const descent = install(config)
  descent.subagents.startActivation({
    name: 'code-reviewer',
    provider: 'spawn',
    label: 'do work',
    request: { parent: { session: sessionWith() }, agentOptions: {} },
  })
  assert.deepEqual(
    { provider: descent.subagents.calls[0].request.agentOptions.provider, model: descent.subagents.calls[0].request.agentOptions.model },
    REVIEWER_ROUTE,
    'teammate 的下级只要是审查代码，同样走 reviewer 而不是 subagent 路由',
  )
  assert.deepEqual(reviewWarnings(descent.warnings), [], '正常注入不得追加 reviewer 相关告警')
})

test('R4 reviewer 未配置：审查代码的激活完全回退原有 member / subagent 路由，行为与改动前一致', () => {
  const member = install({ member: { provider: 'm-p', model: 'm-m' }, subagent: { provider: 's-p', model: 's-m' } })
  member.subagents.startActivation({
    childId: 'child-reviewer-2',
    name: 'reviewer-1',
    provider: 'spawn',
    label: 'review impl',
    request: { parent: { session: sessionWith(memberEvent('child-reviewer-2')) }, agentOptions: {} },
  })
  assert.deepEqual(
    { provider: member.subagents.calls[0].request.agentOptions.provider, model: member.subagents.calls[0].request.agentOptions.model },
    { provider: 'm-p', model: 'm-m' },
    '没配 reviewer 时成员就是成员，不得因为名字是 reviewer 就落默认路由',
  )

  const plain = install({ member: { provider: 'm-p', model: 'm-m' }, subagent: { provider: 's-p', model: 's-m' }, reviewer: REVIEWER_ROUTE })
  plain.subagents.startActivation({
    name: 'impl',
    provider: 'spawn',
    label: '实现审查代码模型',
    request: { parent: { session: sessionWith() }, agentOptions: {} },
  })
  assert.deepEqual(
    { provider: plain.subagents.calls[0].request.agentOptions.provider, model: plain.subagents.calls[0].request.agentOptions.model },
    { provider: 's-p', model: 's-m' },
    '配了 reviewer 也不能把实现类成员抢过去：label 里有「审查代码」不算审查任务',
  )
})

test('R5 工作区 reviewer 覆盖全局 reviewer，未命中的工作区回退全局 reviewer', () => {
  const scoped = { provider: 'ws-review-prov', model: 'ws-review-model' }
  const installed = install({
    reviewer: REVIEWER_ROUTE,
    workspaces: { '/repo/a': { reviewer: scoped } },
  })
  const workspaceSession = (cwd) => ({ events: [enableEvent()], cwd, header: { cwd } })

  installed.subagents.startActivation({
    name: 'reviewer',
    provider: 'spawn',
    label: 'review',
    request: { parent: { session: workspaceSession('/repo/a') }, agentOptions: {} },
  })
  assert.deepEqual(
    { provider: installed.subagents.calls[0].request.agentOptions.provider, model: installed.subagents.calls[0].request.agentOptions.model },
    scoped,
    '工作区 reviewer 必须优先于全局 reviewer',
  )

  installed.subagents.startActivation({
    name: 'reviewer',
    provider: 'spawn',
    label: 'review',
    request: { parent: { session: workspaceSession('/repo/other') }, agentOptions: {} },
  })
  assert.deepEqual(
    { provider: installed.subagents.calls[1].request.agentOptions.provider, model: installed.subagents.calls[1].request.agentOptions.model },
    REVIEWER_ROUTE,
    '未命中工作区条目时回退全局 reviewer',
  )
  assert.deepEqual(installed.warnings, [], '两级 reviewer 都在时不得告警')
})

test('R6 工作区只配了 member / subagent 时，审查代码的激活回退全局 reviewer 而不是工作区 member', () => {
  const installed = install({
    reviewer: REVIEWER_ROUTE,
    workspaces: { '/repo/a': { member: { provider: 'ws-m-p', model: 'ws-m-m' }, subagent: { provider: 'ws-s-p', model: 'ws-s-m' } } },
  })
  const cwd = '/repo/a'
  installed.subagents.startActivation({
    name: 'reviewer',
    provider: 'spawn',
    label: 'review',
    request: { parent: { session: { events: [enableEvent()], cwd, header: { cwd } } }, agentOptions: {} },
  })
  assert.deepEqual(
    { provider: installed.subagents.calls[0].request.agentOptions.provider, model: installed.subagents.calls[0].request.agentOptions.model },
    REVIEWER_ROUTE,
    'reviewer 优先级链是 工作区 reviewer > 全局 reviewer > member / subagent：工作区没配 reviewer 就落到全局 reviewer',
  )
})

test('R7 enabled=false 时 reviewer 同样完全不生效：整体透传', () => {
  const installed = install({ enabled: false, reviewer: REVIEWER_ROUTE })
  const agentOptions = { provider: 'caller-p', model: 'caller-m', reasoningEffort: 'low' }
  installed.subagents.startActivation({ name: 'reviewer', provider: 'spawn', label: 'review', request: { parent: { session: sessionWith() }, agentOptions } })
  assert.equal(installed.subagents.calls[0].request.agentOptions, agentOptions, 'enabled=false 必须连对象身份都不改')
})

// ── isReviewerActivation：reviewer 路由的判据边界 ──────────────────────────────
// 三段判定（name → agentPreset → label），从严到宽：文案里出现「审查」二字绝不误判成审查任务。

/** 生产扁平形状：宿主 spec 与 request 同源（index.js 里 request === spec）。 */
const flatActivation = ({ name, label, agentPreset } = {}) => {
  const spec = { provider: 'spawn', prompt: [{ type: 'text', text: 'work' }], signal: new AbortController().signal }
  if (name !== undefined) spec.name = name
  if (label !== undefined) spec.label = label
  if (agentPreset !== undefined) spec.agentPreset = agentPreset
  return spec
}
const verdict = ({ name, label, agentPreset } = {}) => isReviewerActivation(flatActivation({ name, label, agentPreset }), flatActivation({ name, label, agentPreset }))

test('R8 isReviewerActivation：name 命中 reviewer / review 家族（含编号与连字符前缀），大小写与首尾空白不影响判定', () => {
  for (const [name, expected] of [
    ['reviewer', true], ['reviewer-1', true], ['reviewer-12', true], ['code-reviewer', true],
    ['adversarial-reviewer', true], ['review', true], ['code-review', true], ['code-review-1', true],
    ['Reviewer', true], ['  reviewer  ', true], ['REVIEW-2', true],
    ['coder', false], ['impl-reviewer-ui', false], ['reviewer-ui', false], ['reviewerx', false],
    ['senior_reviewer', false], ['bug-review', false], ['review-model-config', false], ['', false],
  ]) {
    assert.equal(verdict({ name, label: 'impl' }), expected, `name=${JSON.stringify(name)} 的判定必须是 ${expected}`)
  }
})

test('R9 isReviewerActivation：给了 name 就只认 name，label 再像审查任务也不得改判', () => {
  for (const [name, label] of [
    ['coder', '实现审查代码模型'], ['coder', '代码审查'], ['coder', 'code review'], ['coder', 'review'],
    ['impl-reviewer-ui', '对抗审查'], ['impl', '代码审查'], ['reviewer-ui', '代码审查'],
  ]) {
    assert.equal(verdict({ name, label }), false, `name=${JSON.stringify(name)} + label=${JSON.stringify(label)}：名字是非审查名字，必须判 false`)
  }
  // 反向同样成立：name 是审查名字时，label 是实现类文案也判 true（判定不因 label 动摇）。
  assert.equal(verdict({ name: 'reviewer', label: '实现审查代码模型' }), true, 'name 命中即算审查任务')
})

test('R10 isReviewerActivation：无 name 时 agentPreset 命中 reviewer 家族；preset 不命中时仍看 label，但 label 必须自身是明确审查意图', () => {
  assert.equal(verdict({ agentPreset: 'reviewer' }), true, 'preset=reviewer 必须命中')
  assert.equal(verdict({ agentPreset: 'code-reviewer', label: 'impl' }), true, 'preset 命中时不必再看 label')
  assert.equal(verdict({ agentPreset: 'reviewer-1', label: '实现审查代码模型' }), true, 'preset 命中不得被实现类 label 动摇')
  assert.equal(verdict({ agentPreset: 'coder', label: 'impl' }), false, 'preset 与 label 都不是审查任务')
  assert.equal(verdict({ agentPreset: 'coder', label: '代码审查' }), true, 'preset 是弱信号：不是 reviewer 时 label 仍然兜底')
  assert.equal(verdict({ agentPreset: 'coder', label: '修复代码审查bug' }), false, 'preset 不命中 + 实现类 label 必须判 false')
})

test('R11 isReviewerActivation：无 name 无 preset 时只认「这条任务本身就是审查代码」的 label', () => {
  for (const [label, expected] of [
    ['代码审查', true], ['审查代码', true], ['对抗审查', true], ['代码评审', true], ['评审代码', true],
    ['code review', true], ['code-review', true], ['codereview', true], ['review', true], ['review impl', true],
    ['reviewer', true], ['code review: round 2', true],
    ['实现审查代码模型', false], ['修复代码审查bug', false], ['审查一下这段代码', false], ['审查', false],
    ['代码', false], ['impl', false], ['implement review model fix', false], ['do work', false],
  ]) {
    assert.equal(verdict({ label }), expected, `label=${JSON.stringify(label)} 的判定必须是 ${expected}`)
  }
})

test('R12 isReviewerActivation：缺字段 / 非法字段 / 空 label 不抛，一律 false（含 spec 与 request 都为 undefined）', () => {
  assert.equal(isReviewerActivation(undefined, undefined), false, 'spec 与 request 都缺失不得抛')
  assert.equal(isReviewerActivation({}, {}), false)
  assert.equal(isReviewerActivation(flatActivation({ label: '' }), flatActivation({ label: '' })), false, '空 label 不是审查任务')
  assert.equal(isReviewerActivation(flatActivation({ label: '   ' }), flatActivation({ label: '   ' })), false, '只有空白的 label 不是审查任务')
  assert.equal(verdict({ name: 42, label: 'impl' }), false, '非字符串 name 按「未给 name」处理，不因非法值抛异常')
  assert.equal(verdict({ name: 42, label: '代码审查' }), true, '非字符串 name 视同未给 name：此时判定落到 label，不得静默丢掉审查任务')
  assert.equal(verdict({ label: 42 }), false, '非字符串 label 按未给 label 处理')
  // 同一份字段在扁平与嵌套两种入参形状下判定必须一致：注入路径两条都走。
  assert.equal(isReviewerActivation({ name: 'code-reviewer', label: 'impl' }, { agentPreset: 'reviewer' }), true, '嵌套形状同样按 name 判定')
})

// 实现类 label：审查词组只是「待处理的对象」，不是这条任务自身的意图。判据必须锚定在 label 开头的
// 审查意图，一旦退回非锚定子串匹配（旧 REVIEWER_LABEL_PHRASE_RE 的写法），R13 / R14 必须变红。
const IMPL_LABEL_SAMPLES = [
  '修复 code review 面板的崩溃', '实现 code review 能力', '给 code-review 加个按钮', '修复 code review 的 bug',
  'implement code review feature', 'add code review button',
]

test('R13 isReviewerActivation：Lead 实测复现的误判样例（实现类 label）修复后必须判 false', () => {
  for (const label of IMPL_LABEL_SAMPLES) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是实现类任务：审查词组不在 label 开头，必须判 false（否则实现任务会被送进审查代码模型）`)
  }
  // 实现类 label 也不许被 preset 这种弱信号翻案。
  for (const label of IMPL_LABEL_SAMPLES) {
    assert.equal(verdict({ agentPreset: 'coder', label }), false, `preset=coder + label=${JSON.stringify(label)}：preset 不命中且 label 是实现类，必须判 false`)
  }
})

test('R14 isReviewerActivation：不变式 —— 审查词组只出现在 label 中间 / 末尾时一律 false（禁止任意位置子串匹配）', () => {
  const phrases = ['code review', 'code-review', 'codereview', 'code reviewer', 'Code Review']
  const wrappers = [
    (p) => `修复 ${p} 面板的崩溃`, (p) => `实现 ${p} 能力`, (p) => `给 ${p} 加个按钮`, (p) => `修复 ${p} 的 bug`,
    (p) => `fix the ${p} crash`, (p) => `add ${p} button`, (p) => `implement ${p} feature`,
    (p) => `面板崩溃修复（${p}）`, (p) => `任务：${p} 崩溃修复`,
  ]
  for (const phrase of phrases) {
    for (const wrap of wrappers) {
      const label = wrap(phrase)
      assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)}：审查词组 ${JSON.stringify(phrase)} 不在 label 开头，属实现类任务，必须判 false（判据必须锚定在 label 开头）`)
    }
  }
  // 同一组 label 不得因为「label 里含 reviewer 这个词」被 name 判据捞回来：name 判据同样锚定。
  for (const label of ['修复 reviewer 面板崩溃', 'reviewer 面板崩溃修复', 'implement reviewer routing', '修复 code-review 崩溃', '面板 bug：code review 崩溃', '审查代码模型配置迁移']) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)}：整条 label 不是 reviewer 名字也不是开头审查意图，必须判 false`)
  }
})

test('R15 isReviewerActivation：锚定不得过头 —— 开头即审查意图的 label 仍须命中（防止用「一律 false」糊弄 R13/R14）', () => {
  for (const label of [
    '代码审查', '审查代码', '对抗审查', '代码评审', '评审代码',
    'code review this diff', 'code-review the diff', 'code reviewer needed', 'review the diff', 'review impl',
    'review the code', 'reviewing changes', 'please code review this diff',
    '  code review this diff  ', '\nreview the diff\n',
  ]) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 以审查意图开头，必须判 true（漏判只回退 member/subagent 路由，但这里不该漏）`)
  }
})

test('R16 isReviewerActivation：裸 review 的宾语不许任意 —— 只有代码审查宾语、整条结束或轮次编号标注才命中', () => {
  // 宾语可选时（旧写法 review(?:ing)?(?:\\s+(?:code|diff|pr|changes|impl\\w*))?），
  // 下面四条「评审别的对象」的 label 全部误判为 true，与「宁可漏判」的口径冲突。
  for (const [label, expected] of [
    ['review 需求文档', false], ['review 面板文案', false], ['review the docs', false], ['review 配置迁移', false],
    ['review docs', false], ['review requirements', false], ['review the plan', false], ['review 文案', false],
    ['please review 需求文档', false], ['review 需求文档 第二轮', false],
    ['review the diff', true], ['review impl', true], ['review the code', true], ['reviewing changes', true],
    ['review: round 2', true], ['review', true], ['reviewing', true], ['please review the diff', true],
    ['review commit', true], ['reviewing patch changes', true],
  ]) {
    assert.equal(verdict({ label }), expected, `label=${JSON.stringify(label)} 的判定必须是 ${expected}`)
  }
  // 收紧只作用于「review 开头 + 宾语」这一族；code review 词组族与中文族不得被连带砍掉。
  for (const label of ['code review', 'code-review the diff', 'code reviewer needed', '代码审查', '评审代码']) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 属于 code review / 中文审查词组族，收紧后仍必须判 true`)
  }
})

// ── isReviewerActivation：排查 / 审计 / 找问题 label 的判据边界 ───────────────
// 三段判定里「无 name、无 agentPreset 命中」的最后一道 label 闸，只认「这条任务本身就是
// 一场排查 / 找问题 / 只读审计」的 label（REVIEWER_INVESTIGATION_LABEL_RE，index.js）。
// 本组服从同一口径：开发排查工具 / 复合修复实现意图 / 显式非审查名字一律 false，
// 而单纯「问题排查：…」「代码审计: …」「investigate / audit / troubleshoot …」类 label 必须 true。

test('R17 isReviewerActivation：排查 / 审计 / 找问题类 label（无 name、无 agentPreset 命中）必须判 true', () => {
  const positive = [
    '问题排查：登录超时', '故障排查 - 内存泄漏', '代码审计: 路由层', '找问题：并发竞态',
    '根因分析: 启动失败', 'investigate root cause of crash', 'audit the codebase', 'audit the codebase for vulnerabilities',
    'troubleshoot error in router', 'please code audit: auth', 'security audit - api',
    // 只读约束正例：只读排查 / 审计并显式禁止修改，仍须判 true（确保不被误判为开发/修复类）。
    '问题排查：按钮无响应', '问题排查：只读取证，不修改代码', '问题排查：仅排查不修复',
    '代码审计：禁止修改业务代码', 'investigate crash without fixing', 'audit codebase (read-only, do not fix)',
  ]
  for (const label of positive) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是排查 / 审计类任务：必须判 true（否则实现类任务会被漏进 member / subagent 路由）`)
  }
  // 无命中 agentPreset（如 coder）不得翻案：同一 label 在 preset 不命中时仍须判 true。
  for (const label of positive) {
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，label 判定不得被弱信号推翻`)
  }
  // 对照组：agentPreset 命中 reviewer 家族时无论 label 是什么都判 true（name/preset 优先）。
  for (const label of positive) {
    assert.equal(verdict({ label, agentPreset: 'reviewer' }), true, `label=${JSON.stringify(label)} + preset=reviewer：preset 命中必须判 true`)
  }
})

test('R18 isReviewerActivation：排查 / 审计类 label 的反例必须判 false（复合修复 / 开发工具 / 面板）', () => {
  // 复合「先查后改 / 修复实现」意图：label 里含「排查/定位/诊断/审计/调查并」或「并 修复/修改/…」即判 false。
  const composite = [
    '排查并修复登录 bug', '定位并修改路由问题', 'investigate and fix crash', 'diagnose and resolve timeout',
  ]
  for (const label of composite) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是「先查后改」复合意图：必须判 false`)
  }
  // 开发排查工具 / 面板类 label：排查 / 审计词组后紧跟工具 / 面板 / 功能 / 能力 / 开发 等对象词。
  const devTool = [
    '问题排查功能开发', '排查工具开发', '代码审计面板修复', '修复排查面板崩溃',
    '实现问题排查能力', 'implement audit log',
  ]
  for (const label of devTool) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是开发排查工具 / 面板类任务（排查对象词紧随词组）：必须判 false`)
  }
  // 中文冒号复合「先查后改 / 开发」意图：词组后紧跟冒号 + 修复/开发动词（如「排查问题：修复接口返回空」）——必须判 false。
  const colonComposite = [
    '排查问题：修复接口返回空', '问题排查：修复接口返回空', '代码审计：修复 SQL 注入', '问题排查：开发新功能', '代码审计：开发后台页面',
  ]
  for (const label of colonComposite) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是中文冒号复合修复 / 开发意图：必须判 false`)
  }
  // 中文空白隔开开发对象：词组与「工具/面板/脚本/…」对象词之间用空白隔开（无分隔符）——必须判 false。
  const zhWhitespaceDevObject = [
    '排查问题 工具开发', '定位问题 面板', '找问题 脚本', '只读审计 面板',
  ]
  for (const label of zhWhitespaceDevObject) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是中文空白隔开开发对象类任务：必须判 false`)
  }
  // 英文开发对象词：词组后紧跟 tool / feature / panel / page / script 等开发对象词（无分隔符）——必须判 false。
  const enDevObject = [
    'code audit tool', 'code audit feature', 'security audit panel', 'security audit page', 'root cause investigation script',
  ]
  for (const label of enDevObject) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是英文开发对象词类任务：必须判 false`)
  }
  // 英文复合修复 / 实现意图：分隔符或连词后紧跟 fix / implement / …——必须判 false。
  const enCompositeFix = [
    'code audit: implement dashboard', 'investigate crash - fix null pointer', 'troubleshoot error & fix it',
    'investigate the bug fix', 'investigate the issue to fix it',
  ]
  for (const label of enCompositeFix) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是英文复合修复 / 实现意图：必须判 false`)
  }
  // 反例同样经 preset 不得翻案：非命中 preset + 反例标签仍须 false。
  for (const label of [...composite, ...devTool, ...colonComposite, ...zhWhitespaceDevObject, ...enDevObject, ...enCompositeFix]) {
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，反例标签仍须判 false`)
  }
})

test('R19 isReviewerActivation：显式非 reviewer 名字优先判 false（即使 label 命中排查词组）', () => {
  for (const name of ['investigator', 'coder']) {
    for (const label of ['问题排查：登录超时', '代码审计', '排查故障 - 内存泄漏']) {
      assert.equal(verdict({ name, label }), false, `name=${JSON.stringify(name)} + label=${JSON.stringify(label)}：名字是非审查名字，label 再像审查任务也不得改判（名字优先）`)
    }
  }
  // 反向同样成立：reviewer 家族名字不因排查类实现类 label 动摇。
  for (const name of ['reviewer', 'reviewer-1', 'audit-reviewer']) {
    assert.equal(verdict({ name, label: '实现问题排查能力' }), true, `name=${JSON.stringify(name)}：reviewer 名字不得被实现类 label 推翻`)
  }
})

test('R20 isReviewerActivation：勘察 / 摸底类 label（B 类）必须判 false（中文勘察动词族/结构对象、英文勘察动词族）', () => {
  // B 类 = 实现任务开工前的前置勘察 / 摸底 / 理解：主旨不是找问题，必须回退 member / subagent 路由。
  const zhRecon = [
    '代码排查：先摸清结构', '只读审计 一下现有实现', '安全审计: 分析代码结构', '代码排查: 先看一下这个模块',
    '只读审计: 看一下现有实现', '问题排查：先了解一下现状', '只读审计: 面板', '代码排查: 工具开发',
    '代码审计: 功能开发', '勘察代码结构', '勘察现有实现', '摸底现有实现', '调研现有实现', '调研现有实现方案',
    '梳理代码结构', '了解代码库', '熟悉代码库', '探查相关文件', '定位相关代码位置',
  ]
  for (const label of zhRecon) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是勘察 / 摸底类 label：必须判 false`)
  }
  // 英文勘察/理解意图：explore/investigate/audit 加结构对象，或 to/for 后追加 understand/review/prepare。
  const enRecon = [
    'investigate the codebase structure', 'audit the codebase structure', 'investigate the code to prepare for refactor',
    'audit the codebase structure and design', 'audit codebase to review it', 'investigate the codebase for the refactor',
    'investigate the code to understand it', 'explore the codebase',
  ]
  for (const label of enRecon) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是英文勘察 / 摸底类 label：必须判 false`)
  }
  // 勘察反例同样经 preset 不得翻案：非命中 preset + 勘察标签仍须 false（A 类正例不受影响，见 R17）。
  for (const label of [...zhRecon, ...enRecon]) {
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，勘察标签仍须判 false`)
  }
})

// ── R21：按钮条件排除前瞻（index.js REVIEWER_INVESTIGATION_LABEL_RE 末尾「按钮 + 开发对象」条件前瞻）──
// 「按钮」不静态不排除（避免误杀 A 类正例「问题排查：按钮无响应」），仅当排查/审计词组后紧跟「按钮 + 开发/实现类对象词」时
// 才判 false；按钮作为排查对象、无开发词则必须判 true；agentPreset=coder 不得翻案。

test('R21 isReviewerActivation：按钮条件排除——「按钮 + 开发/实现类对象词」必须判 false、「按钮作为排查对象」必须判 true', () => {
  // false：排查/审计词组后紧跟按钮 + 工具/面板/页面/功能/能力/脚本/系统/平台/服务/插件/组件/开发/实现/修复/改造/重构。
  const buttonDevObject = [
    '代码审计: 按钮开发', '问题排查: 按钮修复', '安全审计: 按钮页面',
    '问题排查: 按钮页面', '代码排查: 按钮功能开发', '只读审计 - 按钮组件实现',
  ]
  for (const label of buttonDevObject) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是「按钮 + 开发/实现类对象词」类任务：必须判 false`)
  }
  // true：按钮作为排查对象，紧跟的词不是开发/实现类对象词（无分隔符/冒号/破折号后均不命中）——必须判 true。
  const buttonAsTarget = [
    '问题排查：按钮无响应', '问题排查: 按钮点击异常', '只读审计: 按钮无法提交', '代码审计: 按钮',
  ]
  for (const label of buttonAsTarget) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是「按钮作为排查对象」类任务：必须判 true`)
  }
  // coder preset 不得翻案：非命中 preset 下，false/true 判定与无 preset 一致。
  for (const label of buttonDevObject) {
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，「按钮 + 开发对象」标签仍须判 false`)
  }
  for (const label of buttonAsTarget) {
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，「按钮作为排查对象」标签仍须判 true`)
  }
})

// ── R22：实操排他判据（index.js REVIEWER_HANDSON_LABEL_RE，isReviewerActivation label 分支最前）──
// 用户判据：「进行实操的模型都是用默认的 subagent 模型，那种靠瞪眼把问题瞪出来的任务才使用审查模型。」
// 纯「瞪眼」分析型（只读代码推理，不跑命令、不复现、不改文件）仍走 reviewer 路由；
// 实操型（跑命令、复现、抓日志、跑测试、连服务调试、改代码）label 任意位置命中实操动词即判 false，
// 回退默认 member / subagent 模型；name / agentPreset 分支不受实操排他影响。
// 注：本组钉的是「动词 + 宾语」枚举字面量回归；枚举宾语表补不完开放集合（任意 runner / CLI 工具 /
// 英文测试类型词），类别级覆盖已升级为 R26 的结构性判据矩阵（S1–S5），本组字面量继续保留防回归。

test('R22 isReviewerActivation：实操型 label（复现 / 跑测试 / 抓日志 / 调试 / 压测 / 改代码…）一律判 false，preset=coder 不得翻案', () => {
  // 实操中文：label 以审查 / 排查前缀开头也不改判——任意位置命中实操动词即 false（此前这些误命中 true）。
  const handsOnZh = [
    '问题排查: 复现登录超时', '问题排查：跑测试定位', '审查代码: 复现超时问题', '代码审查: 抓日志分析',
    '故障排查：跑测试定位内存泄漏', '问题排查：调试按钮无响应', '根因分析：压测复现竞态',
    '代码审计: 抓日志分析', '只读审计：跑一遍测试确认', '问题排查：改代码验证',
  ]
  for (const label of handsOnZh) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是实操型任务（复现 / 跑测试 / 抓日志 / 调试 / 压测 / 改代码）：必须判 false，回退默认模型`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，实操标签仍须判 false`)
  }
  // 实操英文：reproduce / run / collect logs / debug / profiling / attach / debugger 任意命中即 false。
  const handsOnEn = [
    'review the code to reproduce the bug', 'audit the code and run the failing tests',
    'code audit: collect logs from production', 'diagnose timeout by running tests',
    'investigate crash with profiling', 'troubleshoot error by reproducing and capturing logs',
    'security audit: attach a debugger',
  ]
  for (const label of handsOnEn) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是英文实操型任务：必须判 false，回退默认模型`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，实操标签仍须判 false`)
  }
})

test('R23 isReviewerActivation：实操排他不得误伤纯「瞪眼」分析型，且 name / agentPreset 优先不被破坏', () => {
  // 纯分析不得误伤：无实操动词的只读推理 / 看 diff 仍须 true（「不修改代码」类只读约束不算实操）。
  const pureAnalysis = [
    '代码审计: 路由层', 'audit the codebase', 'audit the codebase for vulnerabilities',
    'code review', 'review the diff', '审查代码', '对抗审查',
    '问题排查：登录超时', 'investigate root cause of crash',
    '问题排查：只读取证，不修改代码', 'audit codebase (read-only, do not fix)',
  ]
  for (const label of pureAnalysis) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是纯「瞪眼」分析型任务：必须保持 true（不得被实操排他误伤）`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：纯分析标签仍须保持 true`)
  }
  // name / agentPreset 优先不得被实操排他破坏：name 命中 reviewer 家族判 true；name 非审查名字判 false；preset 不命中 + 实操 label 判 false。
  assert.equal(verdict({ name: 'reviewer-1', label: '复现登录超时' }), true, 'name 命中 reviewer 家族：label 含实操动词也不得改判（name 优先）')
  assert.equal(verdict({ name: 'debugger', label: '代码审计: 路由层' }), false, 'name 是非审查名字：label 命中审查词组也不得改判（name 优先）')
  assert.equal(verdict({ label: '复现登录超时', agentPreset: 'coder' }), false, 'preset 不命中 + 实操 label：必须判 false')
})

// ── R24：实操排他判据精修钉死（index.js REVIEWER_HANDSON_LABEL_RE 精修 + REVIEWER_RECON_ZH_OBJECTS 删「模块」）──
// 英文动词族全部改「动词 + 明确实操宾语」配对（debug 模块 / observer 模式 / run 循环 / trace 采样 这类代码标识符不得再误判为实操）；
// 中文族加负向前视（复现(?![步骤])、调试(?![器])、断点(?![逻辑])、采样(?!逻辑)）并新增实操词
// （运行测试 / 抓包 / 加日志 / 执行一下 / strace / perf / node *.js）；勘察对象词表删「模块」。
// 本测试钉住精修两侧：纯审查提到代码标识符必须保持 true（本轮修复的回归），新增实操表达必须判 false。

test('R24 isReviewerActivation：纯代码审查提到代码标识符必须判 true（动词+宾语配对 / 负向前视不误杀），新增实操表达必须判 false', () => {
  // 第一组：纯代码审查 / 审计只是提到代码标识符（调试器、断点逻辑、observer 模式、run 循环、trace 采样、
  // 重启后状态、复现步骤、reproduce 函数…）——它们是名词 / 模块名，不是实操动作，必须保持 true，
  // 不得被实操排他误杀出 reviewer 路由（动词宾语配对 + 负向前视 + 删「模块」的回归）。
  const identifierReview = [
    '代码审查：调试器断点逻辑', '代码审计：日志采集模块', '代码审查：debug 模块的实现',
    '代码审查：observer 模式的实现', '代码审计：trace 采样逻辑', '代码审查：run 循环的实现',
    '代码审查：重启后状态恢复逻辑', '代码审计：复现步骤的测试覆盖', '代码审计：reproduce 函数的边界条件',
    'code review: debugger implementation', 'code review: observer pattern usage',
    'review the diff: restart handling', '代码审计: reproduce() 的实现',
  ]
  for (const label of identifierReview) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是纯代码审查仅提到代码标识符（调试器 / 断点逻辑 / observer / run 循环 / trace 采样 / 复现步骤 / reproduce 函数…）：必须判 true，不得被实操排他误杀`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：纯分析标识符标签仍须保持 true`)
  }
  // 第二组：新增实操表达（运行测试 / strace / 抓包 / 加日志 / node *.js / 执行一下 / perf 采样）必须判 false。
  const newHandsOn = [
    '代码审计：运行测试定位', '审查代码: 用 strace 跟一下', 'audit the code: strace the process',
    '代码审计：抓包分析', '问题排查：加日志再跑', '代码审计：node scripts/check.js',
    '代码审计：执行一下脚本', '代码审计：用 perf 采样',
  ]
  for (const label of newHandsOn) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是新增实操表达（运行测试 / strace / 抓包 / 加日志 / node *.js / 执行一下 / perf 采样）：必须判 false，回退默认模型`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，实操标签仍须判 false`)
  }
})

// ── R25：实操排他判据双向修复的类别级探针（REVIEWER_HANDSON_LABEL_RE 类别级修复 + REVIEWER_RECON_ZH_OBJECTS 删「设计」）──
// R24 钉的是字面量回归；终检要求「733 绿不能证明 precision」，本轮补类别级探针：
//   第一组：明显实操表达（跑各类测试 / 执行包管理器命令 / 连库 / perf stat / 部署复现 / 压测 / 抓包 / 加日志 / gdb 跟踪）
//           必须判 false——按类别覆盖，不止 R24 枚举的字面量；
//   第二组：纯代码审查只提到高频标识符成分（attach / instrument / 断点续传 / 采样率 / 部署 / 压测 / curl / hook /
//           gdb / strace / 加日志 / 抓包）必须判 true——负向前视窗（模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑）不得误杀。
// 备注：「代码审计：部署方案」「代码审计：压测方案」实测判 false——「方案」收录于 REVIEWER_RECON_ZH_OBJECTS，
// 勘察前瞻（index.js:378）拒绝任何含「方案」的 label，而「代码审计」不在 REVIEWER_LABEL_RE 覆盖内，三条判据全落空。
// 按「不得改期望迁就实现」规则，该两条不纳入本轮断言，交 Lead 裁决（修 index.js 后补钉，或确认维持排除）。
// 注：本组钉的仍是枚举字面量（动词 + 宾语 / 工具专名 / 标识符成分）；其类别级覆盖已升级为 R26 的
// 结构性判据矩阵（S1 动词 + ASCII 命令串、S2 CLI 工具名组、S3 英文测试词组、S4 中文动词 + 英文测试名、
// S5 口语实操），本组字面量继续保留防回归。

test('R25 isReviewerActivation：实操排他判据双向修复的类别级探针——明显实操必须判 false，纯审查提到标识符成分必须判 true', () => {
  // 第一组：明显实操（跑各类测试 / 执行包管理器与脚本命令 / 连库调试 / perf stat / 部署到预发复现 / 压测 / 抓包 / 加日志 / gdb 跟踪）
  // 按类别必须全部判 false，回退默认 member / subagent 路由。
  const handsOnCategories = [
    '代码审计：跑一下 e2e', '代码审计：跑单元测试', '代码审计：运行 e2e', '代码审计：运行集成测试',
    '代码审计：执行 npm test', '代码审计：执行 pnpm test', '代码审计：执行 pytest',
    '代码审计：连数据库查一下', '代码审计：连 redis 看一下', '代码审计：连上 mysql',
    '代码审计：用 perf stat 看热点', '代码审计：跑一下冒烟测试', '问题排查：跑一遍集成用例',
    '代码审计：执行 ./scripts/e2e.sh', '代码审计：部署到预发复现', '代码审计：压测一下服务',
    '代码审计：抓包看请求流量', '问题排查：加日志再跑一遍', '代码审计：gdb 跟一下崩溃现场',
  ]
  for (const label of handsOnCategories) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是明显实操任务（跑测试 / 执行命令 / 连库 / perf stat / 部署复现 / 压测 / 抓包 / 加日志 / gdb 跟踪）：必须判 false，回退默认模型`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，实操标签仍须判 false`)
  }
  // 第二组：纯代码审查只提到高频标识符成分（attach / instrument / 断点续传 / 采样率 / 部署 / 压测 / curl / hook /
  // gdb / strace / 加日志 / 抓包）——它们是审查对象名，不是实操动作，必须保持 true，不得被实操排他误杀。
  const identifierCategories = [
    '代码审查：attach 钩子实现', '代码审计：instrument 埋点设计', '代码审查：断点续传实现',
    '代码审计：采样率计算逻辑', '代码审查：部署配置审查', '代码审计：压测工具设计',
    '代码审查：curl 封装实现', '代码审查：hook 封装', '代码审计：curl helper',
    '代码审查：部署脚本模块', '代码审计：压测框架设计', '代码审计：attach hook 实现',
    '代码审计：instrument 封装', '代码审查：gdb wrapper', '代码审计：strace helper',
    '代码审查：加日志模块', '代码审计：抓包钩子设计', '代码审计：部署函数',
  ]
  for (const label of identifierCategories) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是纯代码审查仅提到标识符成分（attach / instrument / 断点续传 / 采样率 / 部署 / 压测 / curl / hook / gdb / strace / 加日志 / 抓包）：必须判 true，不得被实操排他误杀`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：纯分析标识符标签仍须保持 true`)
  }
})

// ── R26：实操排他判据升级为结构性判据 S1–S5 后的类别级矩阵（index.js REVIEWER_HANDSON_LABEL_RE）──
// R22 / R24 / R25 钉的都是「动词 + 宾语」枚举字面量；枚举宾语表永远补不完开放集合（任意 runner、
// CLI 工具、英文测试类型词），终检证明补了 e2e / 集成 / 单元仍漏「跑 smoke test」「执行 cargo test」
// 「用 ab 压一下服务」「top 看 CPU」。index.js 已把判据升级为结构性 S1–S5：
//   S1 动词（跑|运行|执行）+ ASCII 命令串（任意 runner，无需枚举）；
//   S2 CLI 工具专名组（perf/strace/gdb/curl/ab/wrk/top/netstat/lsof/tcpdump…），右边界 (?![\w-])
//      防 top-level 连字符标识符，带标识符语境排除窗（模块|实现|设计|封装|钩子|hook|wrapper|helper|…|
//      module|implementation|design|class|function|method|listener）；
//   S3 英文测试词组（unit/integration/e2e/smoke/regression/performance/benchmark/load + test/testing/
//      suite/run/specs）；
//   S4 中文动词 + 英文测试名（跑 smoke test）；
//   S5 口语（抓一下包 / 压一下 / 打流量 / 施压），同带标识符语境排除窗。
// 本测试按类别矩阵验证两侧：实操表达（4 前缀 × 25 后缀 = 100 条）必须全 false；
// 工具名 / 测试词作为代码标识符出现时不得被误杀（必须 true）；硬契约回归不得破坏。

test('R26 isReviewerActivation：结构性判据 S1–S5 类别矩阵——4 前缀 × 25 实操后缀共 100 条必须全 false，preset=coder 不得翻案', () => {
  // 第一组：4 个排查 / 审计前缀 × 25 条实操后缀，双层循环程序化生成 100 条，全部必须判 false。
  // 覆盖 S1（执行 cargo test / bazel build / docker build 等任意 runner）、S2（top / netstat / lsof /
  // gdb / strace / ab / wrk 工具语境实操）、S3+S4（跑 smoke test / 跑单元测试）、S5（抓一下包 / 压一下 /
  // 打流量）与既有枚举族（复现 / 跑测试 / 连库 / 加日志 / 压测 / 重启服务 / 部署复现 / 打印日志 / 改代码）。
  const prefixes = ['问题排查：', '故障排查：', '代码排查：', '代码审计：']
  const handsOnSuffixes = [
    '复现登录超时', '跑测试定位', '跑一下 e2e', '跑单元测试', '跑 smoke test', '执行 npm test',
    '执行 cargo test', '执行 bazel build', '执行 docker build', '连数据库查一下', '抓包分析', '抓一下包',
    '加日志再跑', '压测服务', '用 ab 压一下服务', '用 wrk 打流量', 'top 看 CPU', 'netstat 查端口',
    'lsof 查句柄', '重启服务观察', '部署到预发复现', 'gdb 跟一下崩溃现场', 'strace 一下进程',
    '打印耗时日志', '改代码验证',
  ]
  for (const prefix of prefixes) {
    for (const suffix of handsOnSuffixes) {
      const label = prefix + suffix
      assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是实操型任务（S1–S5 任一命中）：必须判 false，回退默认 member / subagent 模型`)
      assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，实操标签仍须判 false`)
    }
  }
})

test('R26 isReviewerActivation：CLI 工具名作为代码标识符不得被 S2 误杀（必须 true），硬契约回归不得破坏', () => {
  // 第二组：S2 的标识符语境排除窗（词后 6 字符内出现 模块|实现|设计|封装|钩子|hook|wrapper|helper|…|
  // module|implementation|design|class|function|method|listener）与右边界 (?![\w-])（top-level）不得误杀。
  const cliIdentifiers = [
    '代码审查：top 模块的实现', '代码审计：curl 封装实现', '代码审查：gdb wrapper',
    '代码审计：strace helper', '代码审计：perf 采样逻辑', '代码审计：ab 压测工具设计',
    '代码审查：top-level 结构', '代码审计：ss 封装', '代码审查：ping 模块',
    '代码审查：netstat 输出解析',
  ]
  // 已修复并钉住（原 R26 留痕）：「代码审查：netstat 输出解析」曾因 S2 排除窗（词后 6 字符）不含
  // 「输出 / 解析」而被当工具专名实操排除，实测 false 与期望不符，按规则未写入断言、交 Lead 裁决。
  // index.js 已将 S2 / S3 排除窗合并为共用常量 REVIEWER_IDENTIFIER_CONTEXT（index.js:468），补入
  // 分析类名词 输出 / 解析 / 组织 / 分层 / 覆盖 等；该条现判 true，正式纳入上方 cliIdentifiers。
  for (const label of cliIdentifiers) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是纯代码审查仅提到 CLI 工具名标识符（top / curl / gdb / strace / perf / ab / ss / ping / netstat 输出解析 / top-level）：必须判 true，不得被 S2 误杀`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：纯分析标识符标签仍须保持 true`)
  }
  // 第三组（英文测试词作为标识符）：已修复并钉住（原 R26 留痕）——「代码审查：unit test 的组织方式」
  // 「代码审计：integration test 分层」「代码审查：smoke test 覆盖范围」曾因 S3 词组（unit/integration/
  // smoke + test）没有标识符语境排除窗、词组任意出现即判实操而实测 false，与期望不符未写入断言。
  // index.js 已给 S3 加同款排除窗（与 S2 共用 REVIEWER_IDENTIFIER_CONTEXT：组织 / 分层 / 覆盖 均在窗内），
  // 三条现均判 true，正式纳入下方断言。「代码审计：benchmark 结果解读」不含 tests?/testing/suite/run/
  // specs 宾语，S3 不命中，实测 true（纳入下方断言）。
  const testWordIdentifiers = [
    '代码审查：unit test 的组织方式', '代码审计：integration test 分层', '代码审查：smoke test 覆盖范围',
  ]
  for (const label of testWordIdentifiers) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是纯代码审查仅提到英文测试词标识符（unit / integration / smoke test + 分析名词 组织 / 分层 / 覆盖）：必须判 true，不得被 S3 误杀`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：纯分析标识符标签仍须保持 true`)
  }
  assert.equal(verdict({ label: '代码审计：benchmark 结果解读' }), true, 'label 含英文测试词但无 S3 宾语（结果解读），不是 S3 词组：必须判 true')
  assert.equal(verdict({ label: '代码审计：benchmark 结果解读', agentPreset: 'coder' }), true, 'preset=coder 不得翻案：纯分析标识符标签仍须保持 true')
  // 第四组：硬契约回归——既有 R17 / R23 正例不得被 S1–S5 升级破坏。
  const hardContract = [
    '代码审计: 路由层', 'audit the codebase', '问题排查：只读取证，不修改代码', '问题排查：登录超时',
  ]
  for (const label of hardContract) {
    assert.equal(verdict({ label }), true, `label=${JSON.stringify(label)} 是硬契约正例（纯分析 / 只读审计）：必须保持 true`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), true, `label=${JSON.stringify(label)} + preset=coder：硬契约正例仍须保持 true`)
  }
})

// ── R26 负向守护：S2 / S3 排除窗补入分析类名词（输出 / 解析 / 组织 / 分层 / 覆盖…）后，实操表达不得被窗放过 ──
// 排除窗只豁免「工具名 / 测试词 + 分析名词」的审查语境；下列实操表达词后无分析名词（S3 / S4 无窗判据），
// 或命中 S1 ASCII 命令串，必须仍判 false。核对 R26 第一组矩阵（4 前缀 × 25 后缀）：
// 「代码审计：netstat 查端口」已被矩阵覆盖（代码审计：× netstat 查端口），不重复；其余四条的
// 前缀 / 后缀组合均未被矩阵覆盖（跑 unit test / 跑 integration test / 执行 benchmark suite 不在后缀表，
// 代码审查：前缀不在前缀表），在此单独钉住。
test('R26 isReviewerActivation：排除词回归守护——排除窗补入分析类名词后，实操表达必须仍判 false', () => {
  const exclusionWordGuard = [
    '问题排查：跑 unit test', '代码审计：跑 integration test', '代码审查：跑 smoke test',
    '代码审计：执行 benchmark suite',
  ]
  for (const label of exclusionWordGuard) {
    assert.equal(verdict({ label }), false, `label=${JSON.stringify(label)} 是实操表达（S3 / S4 命中且词后无分析名词，或 S1 ASCII 命令串命中）：排除窗补词后必须仍判 false，回退默认 member / subagent 模型`)
    assert.equal(verdict({ label, agentPreset: 'coder' }), false, `label=${JSON.stringify(label)} + preset=coder：preset 不命中，实操标签仍须判 false`)
  }
})

// ── reasoningEffort（思考档位）schema、归一化、防串扰与激活注入 ─────────────────

test('Config.toJSON()：member / subagent / reviewer 与 workspaces 均含 reasoningEffort（默认空串），DEFAULT_ROUTE / DEFAULT_CONFIG 不含该键', () => {
  assert.equal('reasoningEffort' in DEFAULT_ROUTE, false, 'DEFAULT_ROUTE 不得包含 reasoningEffort 键')
  assert.equal('reasoningEffort' in DEFAULT_CONFIG, false)
  assert.equal('reasoningEffort' in DEFAULT_CONFIG.member, false, 'DEFAULT_CONFIG.member 不得包含 reasoningEffort 键')
  assert.equal('reasoningEffort' in DEFAULT_CONFIG.subagent, false, 'DEFAULT_CONFIG.subagent 不得包含 reasoningEffort 键')

  const json = Config.toJSON()
  const root = json.refs[json.uid]

  const assertRouteSchemaHasEffort = (routeUid, label) => {
    const routeNode = json.refs[routeUid]
    assert.ok(routeNode && routeNode.dict, `${label} schema 必须是 object`)
    assert.ok('reasoningEffort' in routeNode.dict, `${label} schema 必须声明 reasoningEffort 字段`)
    const effortNode = json.refs[routeNode.dict.reasoningEffort]
    assert.equal(effortNode.type, 'string', `${label}.reasoningEffort 类型必须是 string`)
    assert.equal(effortNode.meta?.default, '', `${label}.reasoningEffort 默认值必须是空串`)
    assert.equal('reasoningEffort' in (routeNode.meta?.default ?? {}), false, `${label} 默认对象不得包含 reasoningEffort 键`)
  }

  for (const key of ['member', 'subagent', 'reviewer']) {
    assertRouteSchemaHasEffort(root.dict[key], key)
  }

  const wsDictNode = json.refs[root.dict.workspaces]
  assert.equal(wsDictNode.type, 'dict')
  const wsItemNode = json.refs[wsDictNode.inner]
  for (const key of ['member', 'subagent', 'reviewer']) {
    assertRouteSchemaHasEffort(wsItemNode.dict[key], `workspaces.*.${key}`)
  }
})

test('resolveConfig：全局 member / subagent / reviewer 的 reasoningEffort 归一化（trim 保留，空串 / 空白 / 非字符串不挂键）', () => {
  const trimmed = resolveConfig({
    member: { provider: 'mp', model: 'mm', reasoningEffort: ' high ' },
    subagent: { provider: 'sp', model: 'sm', reasoningEffort: '\tmedium\n' },
    reviewer: { provider: 'rp', model: 'rm', reasoningEffort: '  low  ' },
  })
  assert.deepEqual(trimmed.member, { provider: 'mp', model: 'mm', reasoningEffort: 'high' })
  assert.deepEqual(trimmed.subagent, { provider: 'sp', model: 'sm', reasoningEffort: 'medium' })
  assert.deepEqual(trimmed.reviewer, { provider: 'rp', model: 'rm', reasoningEffort: 'low' })

  const omitted = resolveConfig({
    member: { provider: 'mp', model: 'mm', reasoningEffort: '' },
    subagent: { provider: 'sp', model: 'sm', reasoningEffort: '   ' },
    reviewer: { provider: 'rp', model: 'rm', reasoningEffort: 123 },
  })
  assert.deepEqual(omitted.member, { provider: 'mp', model: 'mm' })
  assert.deepEqual(omitted.subagent, { provider: 'sp', model: 'sm' })
  assert.deepEqual(omitted.reviewer, { provider: 'rp', model: 'rm' })
  assert.equal('reasoningEffort' in omitted.member, false)
  assert.equal('reasoningEffort' in omitted.subagent, false)
  assert.equal('reasoningEffort' in omitted.reviewer, false)

  const reviewerWhitespace = resolveConfig({
    reviewer: { provider: 'rp', model: 'rm', reasoningEffort: '   ' },
  })
  assert.deepEqual(reviewerWhitespace.reviewer, { provider: 'rp', model: 'rm' })
  assert.equal('reasoningEffort' in reviewerWhitespace.reviewer, false)
})

test('normalizeRoute(value, fallback)：防串扰与纯继承场景', () => {
  const fallback = { provider: 'fb-p', model: 'fb-m', reasoningEffort: 'high' }

  // 1. 选定新 provider 与 model 且 reasoningEffort 为空或未传 -> 绝不继承 fallback.reasoningEffort
  for (const value of [
    { provider: 'new-p', model: 'new-m', reasoningEffort: '' },
    { provider: 'new-p', model: 'new-m', reasoningEffort: '   ' },
    { provider: 'new-p', model: 'new-m' },
  ]) {
    const out = normalizeRoute(value, fallback)
    assert.deepEqual(out, { provider: 'new-p', model: 'new-m' })
    assert.equal('reasoningEffort' in out, false)
  }

  // 2. 只改了 provider 或只改了 model -> 同样绝不继承 fallback.reasoningEffort
  const onlyProvider = normalizeRoute({ provider: 'new-p', model: '' }, fallback)
  assert.deepEqual(onlyProvider, { provider: 'new-p', model: 'fb-m' })
  assert.equal('reasoningEffort' in onlyProvider, false, '只改 provider 时不得继承 fallback.reasoningEffort')

  const onlyModel = normalizeRoute({ provider: '  ', model: 'new-m', reasoningEffort: '' }, fallback)
  assert.deepEqual(onlyModel, { provider: 'fb-p', model: 'new-m' })
  assert.equal('reasoningEffort' in onlyModel, false, '只改 model 时不得继承 fallback.reasoningEffort')

  const onlyProviderWithOwnEffort = normalizeRoute({ provider: 'new-p', reasoningEffort: ' medium ' }, fallback)
  assert.deepEqual(onlyProviderWithOwnEffort, { provider: 'new-p', model: 'fb-m', reasoningEffort: 'medium' })

  // 3. provider 与 model 均为空且 reasoningEffort 为空 -> 继承 fallback.reasoningEffort
  for (const value of [undefined, {}, { provider: '', model: '', reasoningEffort: '' }, { provider: '  ', model: '  ', reasoningEffort: '  ' }]) {
    const inherited = normalizeRoute(value, fallback)
    assert.deepEqual(inherited, { provider: 'fb-p', model: 'fb-m', reasoningEffort: 'high' })
  }
  const noEffortFallback = normalizeRoute({}, { provider: 'fb-p', model: 'fb-m' })
  assert.deepEqual(noEffortFallback, { provider: 'fb-p', model: 'fb-m' })
  assert.equal('reasoningEffort' in noEffortFallback, false)

  // 4. provider 与 model 均为空但显式给 reasoningEffort: 'low' -> 取 'low' 覆盖 fallback.reasoningEffort
  const overrideEffortOnly = normalizeRoute({ provider: '', model: '   ', reasoningEffort: ' low ' }, fallback)
  assert.deepEqual(overrideEffortOnly, { provider: 'fb-p', model: 'fb-m', reasoningEffort: 'low' })
})

test('optionalRoute（reviewer）：带 reasoningEffort 保留、空白不挂键、全空不告警、半残带 reasoningEffort 忽略且 warn-once', async () => {
  const warnings = []
  const warn = (message) => warnings.push(message)

  // 配齐且带 reasoningEffort -> 保留并 trim
  assert.deepEqual(
    resolveConfig({ reviewer: { provider: 'rp', model: 'rm', reasoningEffort: ' high ' } }, warn).reviewer,
    { provider: 'rp', model: 'rm', reasoningEffort: 'high' },
  )

  // 配齐但 reasoningEffort 为空串 / 空白 -> 不挂键
  const blankEffort = resolveConfig({ reviewer: { provider: 'rp', model: 'rm', reasoningEffort: '  ' } }, warn)
  assert.deepEqual(blankEffort.reviewer, { provider: 'rp', model: 'rm' })
  assert.equal('reasoningEffort' in blankEffort.reviewer, false)

  // provider 与 model 均为空但携带 reasoningEffort -> 视为未配置，不挂 reviewer 键也不告警
  for (const reviewer of [
    { provider: '', model: '', reasoningEffort: 'high' },
    { provider: '   ', model: '\t', reasoningEffort: 'low' },
  ]) {
    const emptyRes = resolveConfig({ reviewer }, warn)
    assert.equal('reviewer' in emptyRes, false, 'provider/model 均空不得返回悬空 reasoningEffort')
  }
  assert.deepEqual(warnings, [], '全空 reviewer 携带 reasoningEffort 不得触发半残告警')

  // 半残带 reasoningEffort -> 整条忽略且 warn-once（使用独立模块实例避免被前面 R1 的全局 warn-once 吞掉）
  const fresh = await import(`../index.js?case=reviewer-half-effort`)
  const halfWarnings = []
  const halfWarn = (message) => halfWarnings.push(message)
  const r1 = fresh.resolveConfig({ reviewer: { provider: 'p', model: '', reasoningEffort: 'high' } }, halfWarn)
  const r2 = fresh.resolveConfig({ reviewer: { provider: '', model: 'm', reasoningEffort: 'high' } }, halfWarn)
  assert.equal('reviewer' in r1, false, '半残 reviewer 不得返回')
  assert.equal('reviewer' in r2, false, '半残 reviewer 不得返回')
  assert.equal(halfWarnings.filter((m) => /只配置了一半/.test(m)).length, 1, '半残带 reasoningEffort 必须 warn-once')
})

test('startActivation：member / subagent / reviewer 命中时注入或剥离 reasoningEffort，enabled=false 原样透传', () => {
  // 1. member / subagent / reviewer 各自配置 reasoningEffort -> 正确注入并覆盖调用方旧值
  const withEffort = install({
    member: { provider: 'p-member', model: 'm-member', reasoningEffort: 'low' },
    subagent: { provider: 'p-sub', model: 'm-sub', reasoningEffort: 'medium' },
    reviewer: { provider: 'p-rev', model: 'm-rev', reasoningEffort: 'xhigh' },
  })
  const memberSpec = {
    childId: 'child-m',
    provider: 'p-origin',
    request: {
      parent: { session: sessionWith(memberEvent('child-m')) },
      agentOptions: { reasoningEffort: 'high', maxTokens: 32 },
    },
  }
  withEffort.subagents.startActivation(memberSpec)
  assert.equal(withEffort.subagents.calls[0].request.agentOptions.provider, 'p-member')
  assert.equal(withEffort.subagents.calls[0].request.agentOptions.model, 'm-member')
  assert.equal(withEffort.subagents.calls[0].request.agentOptions.reasoningEffort, 'low')
  assert.equal(withEffort.subagents.calls[0].request.agentOptions.maxTokens, 32)
  assert.equal(memberSpec.request.agentOptions.reasoningEffort, 'high', '入参 spec 不得被就地改写')

  withEffort.subagents.startActivation({
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-m')) }, agentOptions: {} },
  })
  assert.equal(withEffort.subagents.calls[1].request.agentOptions.provider, 'p-sub')
  assert.equal(withEffort.subagents.calls[1].request.agentOptions.reasoningEffort, 'medium')

  withEffort.subagents.startActivation({
    childId: 'child-m',
    label: 'code review',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-m')) }, agentOptions: { reasoningEffort: 'low', temperature: 0.2 } },
  })
  assert.equal(withEffort.subagents.calls[2].request.agentOptions.provider, 'p-rev')
  assert.equal(withEffort.subagents.calls[2].request.agentOptions.reasoningEffort, 'xhigh')
  assert.equal(withEffort.subagents.calls[2].request.agentOptions.temperature, 0.2)

  // 2. 路由未配置 reasoningEffort -> 剥离调用方/继承的 reasoningEffort（包含 member / subagent / reviewer）
  const withoutEffort = install({
    member: { provider: 'p-member', model: 'm-member', reasoningEffort: '' },
    subagent: { provider: 'p-sub', model: 'm-sub' },
    reviewer: { provider: 'p-rev', model: 'm-rev', reasoningEffort: '   ' },
  })
  withoutEffort.subagents.startActivation({
    childId: 'child-m',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-m')) }, agentOptions: { reasoningEffort: 'high', maxTokens: 16 } },
  })
  assert.equal('reasoningEffort' in withoutEffort.subagents.calls[0].request.agentOptions, false)
  assert.equal(withoutEffort.subagents.calls[0].request.agentOptions.maxTokens, 16)

  withoutEffort.subagents.startActivation({
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-m')) }, agentOptions: { reasoningEffort: 'high' } },
  })
  assert.equal('reasoningEffort' in withoutEffort.subagents.calls[1].request.agentOptions, false)

  withoutEffort.subagents.startActivation({
    label: 'review impl',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-m')) }, agentOptions: { reasoningEffort: 'high' } },
  })
  assert.equal('reasoningEffort' in withoutEffort.subagents.calls[2].request.agentOptions, false)

  // 3. enabled: false -> 即使配置了路由 reasoningEffort 也原样透传不改写
  const disabled = install({
    enabled: false,
    member: { provider: 'p-member', model: 'm-member', reasoningEffort: 'low' },
  })
  const passthroughSpec = {
    childId: 'child-m',
    provider: 'p-origin',
    request: { parent: { session: sessionWith(memberEvent('child-m')) }, agentOptions: { reasoningEffort: 'high', maxTokens: 8 } },
  }
  disabled.subagents.startActivation(passthroughSpec)
  assert.equal(disabled.subagents.calls[0], passthroughSpec, 'enabled=false 必须原对象透传')
  assert.equal(disabled.subagents.calls[0].request.agentOptions.reasoningEffort, 'high')
  assert.equal('provider' in disabled.subagents.calls[0].request.agentOptions, false)
})
