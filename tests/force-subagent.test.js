/**
 * dsh-force-subagent 行为测试：命令门控从宿主 `command/run` 事件派生，无 pre-step、无状态。
 * 运行：node --test tests/
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply, parseCommandInput } = plugin

function createSystemPrompt() {
  const sections = []
  return {
    sections,
    section(definition) {
      sections.push(definition)
    },
  }
}

function createCommands() {
  const registered = []
  return {
    registered,
    register(definition) {
      registered.push(definition)
    },
  }
}

function createHost({ systemPrompt = createSystemPrompt(), commands = createCommands(), agentTeams, settings, tools } = {}) {
  const warnings = []
  const onCalls = []
  const ctx = {
    logger: { warn: (message) => warnings.push(message) },
    get: (service) => (
      service === 'systemPrompt' ? systemPrompt
        : service === 'commands' ? commands
          : service === 'agentTeams' ? agentTeams
            : service === 'tools' ? tools
              : service === 'settings' ? settings
                : undefined
    ),
    on: (...args) => {
      onCalls.push(args)
    },
    effect: (factory) => factory(),
    fiber: { uid: 'test-fiber' },
    settings: { configure: () => () => {} },
    inject: (deps, callback) => callback({
      effect: (factory) => factory(),
      fiber: ctx.fiber ?? { uid: 'test-fiber' },
      settings: ctx.settings ?? { configure: () => () => {} },
      logger: ctx.logger,
    }),
  }
  return { ctx, warnings, onCalls, systemPrompt, commands, agentTeams, settings, tools }
}

/**
 * rc.2 契约：text() 按本步 toolSet + ctx.tools 探测能力面，本文件的 fake ctx 没有 tools 服务，
 * 因此按 standard 档降级并额外 warn 一条「工具面探测降级」。
 * 所以 warn 断言一律按文案过滤，不能再拿 warnings.length 当总数比较。
 */
const TOOL_PROBE_FALLBACK = /工具面探测降级/
const relevantWarnings = (host) => host.warnings.filter((warning) => !TOOL_PROBE_FALLBACK.test(warning))

const runEvent = (name, args) => ({
  type: 'command/run',
  data: args === undefined ? { name } : { name, args },
})

function sectionOf(host) {
  assert.equal(host.systemPrompt.sections.length, 1, '必须恰好注册一个 systemPrompt section')
  return host.systemPrompt.sections[0]
}

const textFor = (host, session) => sectionOf(host).text({ agent: { session } })

test('apply 注册命令与 systemPrompt section，声明 inject、不监听 agent/pre-step', () => {
  const host = createHost()
  apply(host.ctx)

  assert.equal(plugin.name, 'force-subagent')
  assert.deepEqual(plugin.inject, ['commands', 'systemPrompt', 'subagents', 'tools'], '必须声明 inject（rc.2 增加 tools，用于按本步 toolSet 探测真实工具面）让 Cordis 门控 apply')

  const section = sectionOf(host)
  assert.equal(section.name, 'force-subagent:agent-team')
  assert.ok(section.order >= 0 && section.order <= 999)
  assert.equal(typeof section.text, 'function')

  assert.deepEqual(host.commands.registered.map((item) => item.name), ['using-agent-team', 'team-limit'], '本插件的两个命令都必须注册且各一次')
  const definition = host.commands.registered[0]
  assert.equal(definition.name, 'using-agent-team')
  assert.match(definition.description, /Agent-Team 强制委派/)
  assert.match(definition.description, /\/using-agent-team off/)
  assert.equal(definition.input.hint, '<task> | on | off')
  assert.equal(typeof definition.handler, 'function')

  assert.equal(host.onCalls.filter(([event]) => event === 'agent/pre-step').length, 0, '不得再注册 agent/pre-step 监听')
})

test('handler 返回会话页可见的 success 行；off 返回关闭确认', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]

  const enabled = handler({ rawInput: ' 写一个解析器 ' })
  assert.equal(enabled.kind, 'success')
  assert.equal(typeof enabled.text, 'string')
  assert.match(enabled.text, /\/using-agent-team off/)

  const explicitOn = handler({ rawInput: 'on' })
  assert.equal(explicitOn.kind, 'success')

  const disabled = handler({ rawInput: '  OFF  ' })
  assert.equal(disabled.kind, 'success')
  assert.doesNotMatch(disabled.text, /已开启/, 'off 分支不得复用 on 分支措辞')
  assert.notEqual(disabled.text, explicitOn.text, 'off 与 on 的返回文案必须不同')
})

test('无 command/run 记录的普通会话：text 返回空串', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(textFor(host, { events: [] }), '')
})

test('最后一条 using-agent-team 记录为 on/task：text 非空', () => {
  const host = createHost()
  apply(host.ctx)
  const text = textFor(host, { events: [runEvent('using-agent-team', 'on')] })
  assert.ok(text.length > 0)
  assert.match(text, /Agent-Team/)
  assert.match(text, /subagent/, 'fake ctx 无 tools 服务 → rc.2 standard 档，Lead nudge 仍必须点名委派工具')
})

test('未带 args（直接 /using-agent-team）：视为开启', () => {
  const host = createHost()
  apply(host.ctx)
  assert.ok(textFor(host, { events: [runEvent('using-agent-team')] }).length > 0)
})

test('最后一条记录为 off：text 返回空串（大小写/空格不敏感）', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(textFor(host, { events: [runEvent('using-agent-team', ' OFF ')] }), '')
})

test('只认 using-agent-team，其它命令记录不触发', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(textFor(host, { events: [runEvent('orchestrate', 'on'), runEvent('using-subagents', 'on')] }), '')
})

test('以最后一条 using-agent-team 记录为准：先 on 后 off 不注入，先 off 后 on 注入', () => {
  const host = createHost()
  apply(host.ctx)

  assert.equal(textFor(host, {
    events: [runEvent('using-agent-team', 'on'), runEvent('using-agent-team', 'off')],
  }), '')

  assert.ok(textFor(host, {
    events: [runEvent('using-agent-team', 'off'), runEvent('using-agent-team', 'task')],
  }).length > 0)
})

test('会话隔离：A 开启不影响 B；B 自己开启后才有提示', () => {
  const host = createHost()
  apply(host.ctx)

  const sessionA = { events: [runEvent('using-agent-team', 'on')] }
  const sessionB = { events: [] }

  assert.ok(textFor(host, sessionA).length > 0)
  assert.equal(textFor(host, sessionB), '')
  assert.ok(textFor(host, { events: [runEvent('using-agent-team', 'on')] }).length > 0)
})

test('context.agent 路径注入提醒（session 兜底已移除）', () => {
  const host = createHost()
  apply(host.ctx)
  const text = sectionOf(host).text({
    agent: { session: { snapshotEvents: () => [runEvent('using-agent-team', 'on')] } },
  })
  assert.ok(text.length > 0)
  assert.match(text, /委派/)
})

test('真实 Session 形态：私有日志通过 snapshotEvents() 读取', () => {
  const host = createHost()
  apply(host.ctx)
  const session = { snapshotEvents: () => [runEvent('using-agent-team', 'on')] }
  assert.ok(textFor(host, session).length > 0)
})

test('会话形状异常：返回空串且 logger.warn 记录异常（不空 catch）', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(textFor(host, { events: 'not-an-array' }), '')
  const readErrors = relevantWarnings(host)
  assert.equal(readErrors.length, 1, `会话读取异常必须 warn 一次：${host.warnings.join(' | ')}`)
  assert.match(readErrors[0], /读取会话事件失败/)

  const throwing = { snapshotEvents: () => { throw new Error('snapshot exploded') } }
  assert.equal(textFor(host, throwing), '')
  const thrownWarns = relevantWarnings(host)
  assert.equal(thrownWarns.length, 2, `两次读取异常必须各 warn 一次：${host.warnings.join(' | ')}`)
  assert.match(thrownWarns[1], /snapshot exploded/)
})

test('无 session 上下文：返回空串且不告警', () => {
  const host = createHost()
  apply(host.ctx)
  assert.equal(sectionOf(host).text({}), '')
  assert.equal(host.warnings.length, 0)
})

const teammateAgent = (leadEvents, ownEvents = []) => ({
  session: { events: ownEvents },
  membership: { role: 'teammate', root: { session: { events: leadEvents } } },
})

const teammateHost = () => createHost({ agentTeams: { tryMembership: (agent) => agent.membership } })

test('成员：Lead 会话已开启时自动注入成员提醒（不依赖 Lead 手动提醒）', () => {
  const host = teammateHost()
  apply(host.ctx)
  const text = sectionOf(host).text({ agent: teammateAgent([runEvent('using-agent-team')]) })
  assert.match(text, /成员/)
  assert.match(text, /subagent/)
  assert.match(text, /第一个业务工具调用必须是委派/)
  assert.doesNotMatch(text, /team_task_create/, '成员提醒不得冒充 Lead 指令')
})

test('成员：Lead 未开启或已 off 时不注入', () => {
  const host = teammateHost()
  apply(host.ctx)
  assert.equal(sectionOf(host).text({ agent: teammateAgent([]) }), '')
  assert.equal(sectionOf(host).text({ agent: teammateAgent([runEvent('using-agent-team', 'off')]) }), '')
  assert.equal(sectionOf(host).text({ agent: teammateAgent([runEvent('using-agent-team', 'on'), runEvent('using-agent-team', 'off')]) }), '')
})

test('成员判定优先于自身记录：成员自身有 on 但 Lead 未开启仍不注入', () => {
  const host = teammateHost()
  apply(host.ctx)
  const agent = teammateAgent([], [runEvent('using-agent-team', 'on')])
  assert.equal(sectionOf(host).text({ agent }), '')
})

test('Lead 身份（role=lead）仍按自身会话门控，注入 Lead 版提醒', () => {
  const host = teammateHost()
  apply(host.ctx)
  const agent = {
    session: { events: [runEvent('using-agent-team')] },
    membership: { role: 'lead', root: { session: { events: [] } } },
  }
  const text = sectionOf(host).text({ agent })
  assert.match(text, /Lead/)
  assert.match(text, /不要独自实现|subagent/, 'Lead 版提醒必须要求委派而不是自己实现')
})

test('成员：无 agentTeams 服务时退回本会话门控，不误判为成员', () => {
  const host = createHost()
  apply(host.ctx)
  const text = sectionOf(host).text({ agent: { session: { events: [runEvent('using-agent-team')] } } })
  assert.match(text, /subagent/, '退回本会话门控后注入的仍是 Lead 版委派提醒')
})

test('成员：Lead 会话读取异常 → warn 且不注入', () => {
  const host = teammateHost()
  apply(host.ctx)
  const agent = {
    session: { events: [] },
    membership: {
      role: 'teammate',
      root: { session: { snapshotEvents: () => { throw new Error('lead snapshot exploded') } } },
    },
  }
  assert.equal(sectionOf(host).text({ agent }), '')
  const leadWarns = relevantWarnings(host)
  assert.equal(leadWarns.length, 1, `只许 warn 一次：${host.warnings.join(' | ')}`)
  assert.match(leadWarns[0], /lead snapshot exploded/)
})

test('命令撞名 already registered：warn 含命令名与修复步骤，section 仍注册', () => {
  const others = []
  const conflicting = {
    register(definition) {
      if (definition.name !== 'using-agent-team') {
        others.push(definition.name)
        return
      }
      throw new Error('command "using-agent-team" is already registered (for a per-agent variant, mount a command-injected plugin under that agent\'s `agent.ctx`)')
    },
  }
  const host = createHost({ commands: conflicting })
  apply(host.ctx)

  assert.equal(host.warnings.length, 1)
  assert.match(host.warnings[0], /using-agent-team/)
  assert.match(host.warnings[0], /dsh-plugin-subagent-director/)
  assert.match(host.warnings[0], /升级/)
  assert.equal(host.systemPrompt.sections.length, 1, '命令失败不得阻断 systemPrompt 注册')
  assert.deepEqual(others, ['team-limit'], '撞名只影响 using-agent-team，另一个命令照常注册')
})

test('命令注册的其它错误必须原样抛出，不得吞掉', () => {
  const broken = { register() { throw new Error('boom: disk on fire') } }
  const host = createHost({ commands: broken })
  assert.throws(() => apply(host.ctx), /boom: disk on fire/)
})

test('systemPrompt.section 撞名 already registered：warn 含 section 名，命令仍注册且 handler 返回 success', () => {
  const conflicting = {
    section() {
      throw new Error('section "force-subagent:agent-team" is already registered')
    },
  }
  const host = createHost({ systemPrompt: conflicting })
  apply(host.ctx)

  assert.equal(host.warnings.length, 1)
  assert.match(host.warnings[0], /force-subagent:agent-team/)
  assert.equal(host.commands.registered.filter((item) => item.name === 'using-agent-team').length, 1, 'section 失败不得阻断命令注册')
  assert.equal(host.commands.registered[0].name, 'using-agent-team')
  assert.equal(host.commands.registered[0].handler({ rawInput: 'on' }).kind, 'success')
})

test('systemPrompt.section 注册的其它错误必须原样抛出，不得吞掉', () => {
  const broken = {
    section() {
      throw new Error('boom: section exploded')
    },
  }
  const host = createHost({ systemPrompt: broken })
  assert.throws(() => apply(host.ctx), /boom: section exploded/)
  assert.equal(host.commands.registered.length, 0, 'section 抛错后不得继续注册命令')
})

test('parseCommandInput：空串与 on（含大小写/空白）开启且无 task，off 关闭，其它文本带 task 原文', () => {
  assert.deepEqual(parseCommandInput(undefined), { enabled: true })
  assert.deepEqual(parseCommandInput('   '), { enabled: true })
  assert.deepEqual(parseCommandInput('ON'), { enabled: true })
  assert.deepEqual(parseCommandInput(' off '), { enabled: false })
  assert.deepEqual(parseCommandInput('OFF'), { enabled: false })
  assert.deepEqual(parseCommandInput(' 写一个解析器 '), { enabled: true, task: '写一个解析器' })
  assert.deepEqual(parseCommandInput('offline 部署手册'), { enabled: true, task: 'offline 部署手册' }, 'off 前缀文本不得被当作关闭')
})

test('section 文本：开启带 task 时追加任务段并保留 Lead 指令', () => {
  const host = createHost()
  apply(host.ctx)
  const text = textFor(host, { events: [runEvent('using-agent-team', '写一个解析器')] })
  assert.match(text, /本会话已启用 Agent-Team 强制委派提示/, '任务段不得顶掉 Lead 指令')
  assert.match(text, /本会话任务/)
  assert.ok(text.includes('写一个解析器'), 'section 必须持久携带任务原文')
  assert.ok(
    text.indexOf('本会话任务') > text.indexOf('本会话已启用 Agent-Team 强制委派提示'),
    '任务段必须跟在 nudge 之后',
  )
})

test('section 文本：开启无 task 与关闭时都不出现任务段', () => {
  const host = createHost()
  apply(host.ctx)
  assert.doesNotMatch(textFor(host, { events: [runEvent('using-agent-team', 'on')] }), /本会话任务/)
  assert.equal(textFor(host, { events: [runEvent('using-agent-team', 'off')] }), '')
})

const recordingAgent = () => {
  const sent = { steer: [], inject: [] }
  return {
    agent: {
      session: { events: [] },
      steer: (message) => sent.steer.push(message),
      inject: (message) => sent.inject.push(message),
    },
    sent,
  }
}

test('handler 带 task：steer 恰好一次、inject 零次，消息为 user notice 且含任务原文', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]
  const { agent, sent } = recordingAgent()
  const result = handler({ rawInput: ' 写一个解析器 ', agent })

  assert.equal(result.kind, 'success')
  assert.match(result.text, /任务已转交给模型/)
  assert.equal(sent.steer.length, 1, '带 task 必须恰好 steer 一次')
  assert.equal(sent.inject.length, 0, '带 task 不得走 inject')

  const message = sent.steer[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'force-subagent')
  assert.equal(message.source.form, 'notice')
  assert.equal(message.source.summary, '已开启强制委派：写一个解析器')
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  assert.match(message.content[0].text, /【强制委派提醒】/)
  assert.ok(message.content[0].text.includes('写一个解析器'), '提醒必须携带任务原文')
  assert.match(message.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, '消息必须有 UUID id')
})

test('handler 无 task（裸命令 / on）：inject 一次、steer 零次，提醒说明持续到 off', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]
  for (const rawInput of ['', 'on']) {
    const { agent, sent } = recordingAgent()
    const result = handler({ rawInput, agent })
    assert.equal(result.kind, 'success', `rawInput=${JSON.stringify(rawInput)} 必须成功`)
    assert.equal(sent.inject.length, 1, `rawInput=${JSON.stringify(rawInput)} 必须 inject 一次`)
    assert.equal(sent.steer.length, 0, '无 task 不得 steer 唤醒')
    assert.match(sent.inject[0].content[0].text, /持续到 \/using-agent-team off/)
    assert.equal(sent.inject[0].source.summary, '已开启强制委派')
  }
})

test('handler off：inject 一次关闭提醒且文案表达关闭', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]
  const { agent, sent } = recordingAgent()
  const result = handler({ rawInput: 'off', agent })

  assert.equal(result.kind, 'success')
  assert.equal(sent.inject.length, 1)
  assert.equal(sent.steer.length, 0)
  assert.match(sent.inject[0].content[0].text, /【强制委派提醒已关闭】/)
  assert.equal(sent.inject[0].source.summary, '已关闭强制委派')
})

test('handler：agent 缺失 steer/inject 时跳过投递，仍 success 且不 warn', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]

  assert.equal(handler({ rawInput: '修 bug' }).kind, 'success', 'invocation.agent 缺失不得抛错')
  assert.equal(handler({ rawInput: '修 bug', agent: { session: { events: [] } } }).kind, 'success')
  assert.equal(handler({ rawInput: 'off', agent: { inject: 'not-a-function' } }).kind, 'success')
  assert.equal(host.warnings.length, 0, '方法缺失属正常跳过，不得 warn')
})

test('handler：steer / inject 抛错时各 warn 一次并仍返回 success（不空 catch）', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]

  assert.equal(handler({ rawInput: 'off', agent: { inject() { throw new Error('inject exploded') } } }).kind, 'success')
  assert.equal(host.warnings.length, 1)
  assert.match(host.warnings[0], /inject exploded/)
  assert.match(host.warnings[0], /\[force-subagent\] 模型可见提醒投递（agent\.inject）失败/)

  assert.equal(handler({ rawInput: '修 bug', agent: { steer() { throw new Error('steer exploded') } } }).kind, 'success')
  assert.equal(host.warnings.length, 2)
  assert.match(host.warnings[1], /steer exploded/)
})

test('handler 已开启会话再次执行：每次都再投递一条新 notice（重复 steer）', () => {
  const host = createHost()
  apply(host.ctx)
  const { handler } = host.commands.registered[0]
  const { agent, sent } = recordingAgent()

  handler({ rawInput: '修 bug', agent })
  handler({ rawInput: '修 bug', agent })
  assert.equal(sent.steer.length, 2, '已开启会话再次下达任务必须再 steer 一次')
  assert.notEqual(sent.steer[0].id, sent.steer[1].id, '每次投递必须是不同的消息 id')

  agent.session.events.push(runEvent('using-agent-team', '修 bug'))
  assert.equal(textFor(host, agent.session).split('本会话任务').length, 2, 'section 必须只出现一个任务段，不得叠加')
})

test('成员会话：Lead 下达的 task 也出现在成员 section 文本里', () => {
  const host = teammateHost()
  apply(host.ctx)
  const text = sectionOf(host).text({ agent: teammateAgent([runEvent('using-agent-team', '写一个解析器')]) })
  assert.match(text, /成员/)
  assert.match(text, /本会话任务/)
  assert.ok(text.includes('写一个解析器'), '成员必须看到 Lead 的任务原文')
  assert.doesNotMatch(text, /team_task_create/, '成员文本不得混入 Lead 指令')
})

// ── 排查 / 审查员指引（Lead / 成员 section + notice + 门禁提醒）───────────────────
// 本组锁定逐成员审查路由的文案同源性：Lead / 成员 section、/using-agent-team <task> 的
// notice、Lead 门禁提醒，都必须说清「只有纯"瞪眼"分析型（只读代码推理，不跑命令、不复现、
// 不改文件）才命名 reviewer 走审查代码模型；要跑命令、复现、抓日志、跑测试、连服务调试或
// 改代码的实操型排查，以及开工前勘察 / 摸底，一律用普通命名走预设（默认）成员 / 子代理模型，
// 严禁整队统一命名 reviewer」，且 nested 无 task 的 Lead section 必须严格单行。

const TOOL_SET_PROBE = Object.freeze({ step: 'test-force-subagent' })
const PROBE_TOOL_NAMES = [
  'subagent', 'subagent_fork', 'workflow',
  'team_task_create', 'team_task_update', 'team_task_list', 'interrupt_agent',
  'send_message', 'list_agents', 'wait_agent', 'todo_write',
  'read', 'grep', 'glob', 'write', 'edit', 'bash',
]
const probeTools = () => ({ definitions: () => PROBE_TOOL_NAMES.map((name) => ({ name })) })

test('Lead section（nested）：含排查 / 找问题逐成员审查指引（纯分析才 reviewer、实操走默认）；无 task 时必须严格单行', () => {
  const host = createHost()
  apply(host.ctx)
  const text = textFor(host, { events: [runEvent('using-agent-team')] })
  assert.match(text, /排查/, 'Lead 提醒必须点明排查类工作')
  assert.match(text, /找问题/, 'Lead 提醒必须点明找问题类工作')
  assert.match(text, /瞪眼/, 'Lead 提醒必须以「瞪眼」限定：只有纯分析型子代理才命名 reviewer 走审查模型')
  assert.match(text, /实操/, 'Lead 提醒必须点明实操型排查（跑命令 / 复现 / 抓日志 / 跑测试 / 改代码）')
  assert.match(text, /普通命名/, 'Lead 提醒必须要求实操型子代理用普通命名')
  assert.match(text, /预设成员|预设模型/, 'Lead 提醒必须要求实操型 / 勘察型走预设（默认）成员 / 子代理模型')
  assert.match(text, /严禁把整支队伍统一命名 reviewer|统一命名 reviewer/, 'Lead 提醒必须严禁整队统一命名 reviewer')
  assert.match(text, /reviewer/, 'Lead 提醒必须点名 reviewer 命名')
  assert.match(text, /勘察/, 'Lead 提醒必须写入勘察 / 摸底（A/B 边界）')
  assert.match(text, /摸底/, 'Lead 提醒必须写入勘察 / 摸底（A/B 边界）')
  assert.equal(text.split('\n').length, 1, 'nested 无 task 的 Lead section 必须严格单行（不得混入任务段或换行）')
})

test('Lead section（flat）：mode=flat 时仍含排查 / 找问题逐成员审查指引（纯分析才 reviewer、实操走默认）', () => {
  const host = createHost({ settings: { describe: () => [{ ns: 'dsh-force-subagent', value: { mode: 'flat' } }] } });
  apply(host.ctx)
  const text = textFor(host, { events: [runEvent('using-agent-team')] })
  assert.match(text, /[Ff]lat 模式|flat/, 'flat 模式 Lead section 必须带 flat 模式标识')
  assert.match(text, /排查/, 'flat 模式 Lead section 仍必须点明排查')
  assert.match(text, /瞪眼/, 'flat 模式 Lead section 仍以「瞪眼」限定纯分析型才命名 reviewer')
  assert.match(text, /实操/, 'flat 模式 Lead section 仍点明实操型排查走默认模型')
  assert.match(text, /普通命名/, 'flat 模式 Lead section 仍要求实操型用普通命名')
  assert.match(text, /预设成员|预设模型/, 'flat 模式 Lead section 仍要求实操型 / 勘察型走预设（默认）模型')
  assert.match(text, /严禁把整支队伍统一命名 reviewer|统一命名 reviewer/, 'flat 模式 Lead section 仍严禁整队统一命名 reviewer')
  assert.match(text, /勘察/, 'flat 模式 Lead section 必须写入勘察 / 摸底（A/B 边界）')
  assert.match(text, /摸底/, 'flat 模式 Lead section 必须写入勘察 / 摸底（A/B 边界）')
})

test('成员 section（nested）：含「纯分析才设为审查员、实操 / 勘察型走默认模型」逐成员指引', () => {
  const host = teammateHost()
  apply(host.ctx)
  const text = sectionOf(host).text({ agent: teammateAgent([runEvent('using-agent-team')]) })
  assert.match(text, /瞪眼/, '成员提醒必须以「瞪眼」限定：只有纯分析型下级子代理才设为审查员')
  assert.match(text, /实操/, '成员提醒必须点明实操型子代理（跑命令 / 复现 / 抓日志 / 跑测试 / 改代码）走默认模型')
  assert.match(text, /审查员|reviewer/, '成员提醒必须点明审查员 / reviewer 命名（仅纯分析型）')
  assert.match(text, /不得命名 reviewer/, '成员提醒必须要求实操型 / 勘察型子代理不得命名 reviewer')
  assert.match(text, /普通命名/, '成员提醒必须要求实操型 / 勘察型子代理用普通命名')
  assert.match(text, /预设模型/, '成员提醒必须要求实操型 / 勘察型子代理走预设（默认）模型')
  assert.match(text, /勘察/, '成员提醒必须写入勘察 / 摸底（A/B 边界）')
  assert.match(text, /摸底/, '成员提醒必须写入勘察 / 摸底（A/B 边界）')
})

test('/using-agent-team <task>：带 task 的 notice 的 leadClause 携带排查类逐成员审查指引（纯分析才 reviewer、实操走默认）', () => {
  const host = createHost({ tools: probeTools() })
  apply(host.ctx)
  // 先走一次带 toolSet 的 section 探测，刷新 latestCaps（命令 handler 没有 step toolSet，
  // notice 只能按最近一次能力快照分文案）。
  sectionOf(host).text({ agent: { session: { events: [runEvent('using-agent-team', 'on')] } }, toolSet: TOOL_SET_PROBE })
  const { handler } = host.commands.registered[0]
  const { agent, sent } = recordingAgent()
  const result = handler({ rawInput: '排查登录超时问题', agent })
  assert.equal(result.kind, 'success')
  assert.equal(sent.steer.length, 1, '带 task 必须恰好 steer 一次')
  const text = sent.steer[0].content[0].text
  assert.match(text, /排查/, 'leadClause 必须提及排查类工作')
  assert.match(text, /瞪眼/, 'leadClause 必须以「瞪眼」限定：只有纯分析型排查子代理才命名 reviewer')
  assert.match(text, /实操/, 'leadClause 必须点明实操型排查（要动手）走默认模型')
  assert.match(text, /普通命名/, 'leadClause 必须要求实操型排查用普通命名')
  assert.match(text, /预设成员|预设模型/, 'leadClause 必须要求实操型 / 勘察型走预设（默认）模型')
  assert.match(text, /必须委派/, 'leadClause 必须保留实现与测试 / 排查类工作必须委派的委派铁律')
  assert.ok(text.includes('排查登录超时问题'), 'notice 必须携带任务原文')
  assert.match(text, /勘察/, 'leadClause 必须写入勘察 / 摸底（A/B 边界）')
  assert.match(text, /摸底/, 'leadClause 必须写入勘察 / 摸底（A/B 边界）')
})

test('leadGateReminder（dispatched 档）：本轮已派发后的提醒含实操型走默认模型指引', async () => {
  const host = createHost({ tools: probeTools(), agentTeams: { tryMembership: () => undefined } })
  apply(host.ctx)
  const agent = {
    id: 'lead-1',
    session: {
      id: 'session-lead-1',
      events: [
        runEvent('using-agent-team', 'on'),
        { type: 'turn/start', data: { turn: 1 } },
        { type: 'tool/call', data: { name: 'subagent' } },
      ],
    },
    notices: [],
    inject(message) { this.notices.push(message) },
  }
  const handlers = host.onCalls.filter(([event]) => event === 'tools/pre-execute').map(([, handler]) => handler)
  assert.equal(handlers.length, 1, 'apply 必须恰好注册 1 个 tools/pre-execute 处理器')
  const next = () => Promise.resolve({ kind: 'allow', via: 'next' })
  let threw
  try {
    for (const handler of handlers) await handler({ callId: 'call-bash', name: 'bash', arguments: {}, agent, toolSet: TOOL_SET_PROBE, signal: new AbortController().signal }, next)
  } catch (error) { threw = error }
  assert.equal(threw, undefined, '门禁处理器不得抛异常')
  assert.equal(agent.notices.length, 1, `dispatched 档必须恰好提醒一次，实际 ${agent.notices.length} 条：${JSON.stringify(agent.notices.map((m) => m.content?.[0]?.text))}`)
  const text = agent.notices[0].content[0].text
  assert.match(text, /\[team-gate\]/, '提醒必须带 [team-gate] 前缀')
  assert.match(text, /本轮已派发成员/, 'dispatched 档提醒必须点明本轮已派发')
  assert.match(text, /排查/, 'dispatched 档提醒必须点明排查类工作')
  assert.match(text, /瞪眼/, 'dispatched 档提醒必须以「瞪眼」限定：只有纯分析型排查子代理命名 reviewer')
  assert.match(text, /实操/, 'dispatched 档提醒必须点明实操型排查（跑命令 / 复现 / 抓日志 / 跑测试 / 改代码）')
  assert.match(text, /审查代码模型/, 'dispatched 档提醒必须点明 reviewer 走审查代码模型')
  assert.match(text, /预设成员|预设模型/, 'dispatched 档提醒必须要求实操型 / 勘察型走预设（默认）成员 / 子代理模型')
  assert.match(text, /Lead 只做拆分/, 'dispatched 档提醒必须要求 Lead 只做拆分、派发、合并与校验')
  assert.match(text, /勘察/, 'dispatched 档提醒必须写入勘察 / 摸底（A/B 边界）')
  assert.match(text, /摸底/, 'dispatched 档提醒必须写入勘察 / 摸底（A/B 边界）')
})
