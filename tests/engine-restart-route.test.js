/**
 * engineRestart（引擎重启模型）路由测试：检测判据、配置归一化、优先级链、强制覆盖与零回归。
 * 运行：node --test tests/
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../index.js'

const { apply, resolveConfig, isEngineRestartActivation, isReviewerActivation, DEFAULT_CONFIG, DEFAULT_ROUTE } = plugin

const COMMAND_NAME = 'using-agent-team'

/** 开启 Agent-Team 的 command/run 事件（parseCommandInput('') 解析为 enabled: true）。 */
const enableEvent = () => ({ type: 'command/run', data: { name: COMMAND_NAME, args: '' } })
/** 真实结构：request.parent 是 Agent，其 .session 才暴露 events（与 index.js 既有 commandState 用法一致）。 */
const sessionWith = (...events) => ({ events: [enableEvent(), ...events] })

function createSubagents() {
  const calls = []
  return {
    calls,
    startActivation(spec) {
      calls.push(spec)
      return { ok: true }
    },
    getProvider: () => ({ capabilities: { agentOptions: true } }),
  }
}

function createHost(subagents, warnings) {
  const disposers = []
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

function install(config) {
  const subagents = createSubagents()
  const warnings = []
  const host = createHost(subagents, warnings)
  apply(host.ctx, config)
  return { subagents, warnings, ctx: host.ctx, disposers: host.disposers }
}

// ── 检测判据：isEngineRestartActivation ──────────────────────────────
// 三段判定（name → agentPreset → label），从严到宽；与 reviewer 判据互不误伤。

/** 生产扁平形状：宿主 spec 与 request 同源（index.js 里 request === spec）。 */
const flatActivation = ({ name, label, agentPreset } = {}) => {
  const spec = { provider: 'spawn', prompt: [{ type: 'text', text: 'work' }], signal: new AbortController().signal }
  if (name !== undefined) spec.name = name
  if (label !== undefined) spec.label = label
  if (agentPreset !== undefined) spec.agentPreset = agentPreset
  return spec
}
const engineVerdict = ({ name, label, agentPreset } = {}) => {
  const spec = flatActivation({ name, label, agentPreset })
  return isEngineRestartActivation(spec, spec)
}

test('ER1 isEngineRestartActivation：name 命中 engine-restart 家族（含编号与 kebab 作用域后缀），大小写与首尾空白不影响判定', () => {
  for (const [name, expected] of [
    ['engine-restart', true], ['engine-restart-1', true], ['engine-restart-12', true],
    ['engine-restart-minor', true], ['engine-restart-major', true], ['engine-restart-basalt', true],
    ['strata-engine-restart', true], ['strata-engine-restart-2', true],
    ['Engine-Restart', true], ['  engine-restart  ', true],
    // 负例：reviewer 家族、普通名、近似名一律不命中
    ['worker-1', false], ['restart-worker', false], ['engine', false], ['restart', false],
    ['engine-restartx', false], ['reviewer', false], ['code-reviewer', false],
    ['engine-re', false], ['enginerestart', false], ['', false],
  ]) {
    assert.equal(engineVerdict({ name, label: 'impl' }), expected, `name=${JSON.stringify(name)} 的判定必须是 ${expected}`)
  }
})

test('ER2 isEngineRestartActivation：name 优先——给了非引擎重启的 name，label 再像引擎重启也不改判', () => {
  for (const [name, label] of [
    ['worker-1', 'engine-restart'], ['worker-1', 'engine restart: basalt'], ['restart-worker', '引擎重启'],
    ['engine-restartx', 'engine-restart: basalt'],
  ]) {
    assert.equal(engineVerdict({ name, label }), false, `name=${JSON.stringify(name)} + label=${JSON.stringify(label)}：名字非引擎重启名字，必须判 false`)
  }
  // 反向同样成立：name 命中时 label 是什么都不动摇判定。
  assert.equal(engineVerdict({ name: 'engine-restart', label: '实现引擎重启面板' }), true, 'name 命中即算引擎重启任务')
})

test('ER3 isEngineRestartActivation：无 name 命中时 agentPreset 命中 engine-restart 家族；preset 不命中时仍看 label', () => {
  assert.equal(engineVerdict({ agentPreset: 'engine-restart' }), true, 'preset=engine-restart 必须命中')
  assert.equal(engineVerdict({ agentPreset: 'engine-restart-minor', label: 'impl' }), true, 'preset 命中时不必再看 label')
  assert.equal(engineVerdict({ agentPreset: 'worker-1', label: 'impl' }), false, 'preset 与 label 都不是引擎重启任务')
  // preset 是弱信号（与 reviewer R10 口径一致）：不命中时 label 仍可兜底。
  assert.equal(engineVerdict({ agentPreset: 'worker-1', label: 'engine-restart: basalt' }), true, 'preset 不命中时锚定 label 仍兜底')
})

test('ER4 isEngineRestartActivation：无 name 无 preset 时只认「这条任务自身以引擎重启指令开头」的 label', () => {
  for (const [label, expected] of [
    ['engine-restart', true], ['engine restart', true], ['engine restart: basalt', true],
    ['engine_restart-minor', true], ['please engine-restart: basalt', true], ['  engine restart  ', true],
    ['engine-restart（basalt）', true],
    // 负例：restart 在前、engine 在后的普通语句，以及任意位置的 substring，一律不命中
    ['restart the engine', false], ['重启 basalt 引擎', false], ['实现引擎重启面板', false],
    ['fix engine-restart script', false], ['worker-1', false], ['impl', false], ['', false],
  ]) {
    assert.equal(engineVerdict({ label }), expected, `label=${JSON.stringify(label)} 的判定必须是 ${expected}`)
  }
})

test('ER5 isEngineRestartActivation 与 isReviewerActivation 互不误伤：engine-restart 系名字绝不命中 reviewer 判据', () => {
  for (const name of ['engine-restart', 'engine-restart-minor', 'engine-restart-2', 'strata-engine-restart']) {
    const spec = flatActivation({ name })
    assert.equal(isEngineRestartActivation(spec, spec), true, `${name} 应命中 engineRestart`)
    assert.equal(isReviewerActivation(spec, spec), false, `${name} 不得命中 reviewer`)
  }
  for (const name of ['reviewer', 'reviewer-1', 'code-review', 'worker-1']) {
    const spec = flatActivation({ name })
    assert.equal(isEngineRestartActivation(spec, spec), false, `${name} 不得命中 engineRestart`)
  }
})

// ── 配置归一化：resolveConfig ──────────────────────────────

const ENGINE_ROUTE = { provider: 'dsh-opencode-go', model: 'hy4-flash' }

test('ER6 resolveConfig：未配置 engineRestart 时不挂字段，DEFAULT_CONFIG 深相等契约不变', () => {
  assert.equal('engineRestart' in DEFAULT_CONFIG, false, 'DEFAULT_CONFIG 不得含 engineRestart 键')
  assert.deepEqual(resolveConfig({}), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({ engineRestart: { provider: '', model: '' } }), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({ workspaces: { '/repo/a': { member: { provider: 'p', model: 'm' } } } }).workspaces['/repo/a'], {
    member: { provider: 'p', model: 'm' },
    subagent: DEFAULT_ROUTE,
  }, '工作区条目未配 engineRestart 时不得挂该字段')
})

test('ER7 resolveConfig：全局与工作区的 engineRestart 完整配置原样保留（含 reasoningEffort 缺省）', () => {
  const resolved = resolveConfig({
    engineRestart: { ...ENGINE_ROUTE },
    workspaces: { '/repo/a': { engineRestart: { provider: 'ws-p', model: 'ws-m', reasoningEffort: 'high' } } },
  })
  assert.deepEqual(resolved.engineRestart, ENGINE_ROUTE)
  assert.deepEqual(resolved.workspaces['/repo/a'].engineRestart, { provider: 'ws-p', model: 'ws-m', reasoningEffort: 'high' })
})

test('ER8 resolveConfig：engineRestart 半残配置整条忽略并 warn-once，全局与工作区各算一次', () => {
  const warnings = []
  const config = {
    engineRestart: { provider: 'dsh-opencode-go', model: '' },
    workspaces: { '/repo/b': { engineRestart: { provider: '', model: 'hy4-flash' } } },
  }
  const first = resolveConfig(config, (message) => warnings.push(message))
  resolveConfig(config, (message) => warnings.push(message))
  assert.equal('engineRestart' in first, false, '半残全局 engineRestart 不得挂字段')
  assert.equal('engineRestart' in first.workspaces['/repo/b'], false, '半残工作区 engineRestart 不得挂字段')
  const halfWarnings = warnings.filter((message) => /只配置了一半/.test(message))
  assert.equal(halfWarnings.length, 2, `全局与工作区条目各告警一次，实际 ${JSON.stringify(warnings)}`)
  assert.ok(halfWarnings.some((message) => /engineRestart/.test(message)), '告警必须点出 engineRestart 位置')
  const before = halfWarnings.length
  resolveConfig(config, (message) => warnings.push(message))
  assert.equal(warnings.filter((message) => /只配置了一半/.test(message)).length, before, 'warn-once 失效：重复解析仍在告警')
})

// ── 注入优先级链与强制覆盖 ──────────────────────────────

/** 嵌套形状激活（本文件 harness 沿用 model-route-config.test.js 的 request.parent 包装）。 */
// 身份字段（name / label）必须与宿主 rc.2 一样放在 spec 顶层：检测判据读 spec.name / spec.label，
// request 包装只承载 parent / agentOptions（agentPreset 才从 request 读）；
// cwd 必须挂在 session 上（workspaceKeyFor 读 session.cwd / session.header.cwd，不读 parent.cwd）。
const activation = (cwd, { name, label, agentOptions = {}, ...rest } = {}) => ({
  ...(name !== undefined ? { name } : {}),
  ...(label !== undefined ? { label } : {}),
  provider: 'spawn',
  request: { parent: { session: { events: [enableEvent()], cwd, header: { cwd } } }, agentOptions, ...rest },
})

test('ER9 工作区 engineRestart 优先：engine-restart 激活注入工作区路由而非 reviewer / member', () => {
  const installed = install({
    engineRestart: { ...ENGINE_ROUTE },
    reviewer: { provider: 'reviewer-p', model: 'reviewer-m' },
    workspaces: {
      '/repo/a': {
        engineRestart: { provider: 'ws-engine-p', model: 'ws-engine-m' },
        reviewer: { provider: 'ws-reviewer-p', model: 'ws-reviewer-m' },
        member: { provider: 'ws-m-p', model: 'ws-m-m' },
      },
    },
  })
  installed.subagents.startActivation(activation('/repo/a', { name: 'engine-restart', label: '重启 basalt' }))
  assert.deepEqual(
    { provider: installed.subagents.calls[0].request.agentOptions.provider, model: installed.subagents.calls[0].request.agentOptions.model },
    { provider: 'ws-engine-p', model: 'ws-engine-m' },
    '优先级链：工作区 engineRestart > 全局 engineRestart > 工作区 reviewer > 全局 reviewer > member / subagent',
  )
  assert.deepEqual(installed.warnings, [], `正常 engineRestart 注入不得 warn，实际：${JSON.stringify(installed.warnings)}`)
})

test('ER10 全局 engineRestart 兜底：工作区没配时落全局路由', () => {
  const installed = install({
    engineRestart: { ...ENGINE_ROUTE },
    workspaces: { '/repo/a': { member: { provider: 'ws-m-p', model: 'ws-m-m' } } },
  })
  installed.subagents.startActivation(activation('/repo/a', { name: 'engine-restart-minor', label: 'minor 引擎切换' }))
  assert.deepEqual(
    { provider: installed.subagents.calls[0].request.agentOptions.provider, model: installed.subagents.calls[0].request.agentOptions.model },
    ENGINE_ROUTE,
    '工作区没配 engineRestart 时必须落全局 engineRestart，而不是 member 路由',
  )
})

test('ER11 强制覆盖到 hy4-flash：调用方显式 provider / model / reasoningEffort 全部被路由覆盖', () => {
  const installed = install({ workspaces: { '/repo/a': { engineRestart: { ...ENGINE_ROUTE } } } })
  installed.subagents.startActivation(activation('/repo/a', {
    name: 'engine-restart-basalt',
    label: '重启 basalt 引擎',
    agentOptions: { provider: 'caller-p', model: 'caller-m', reasoningEffort: 'high', maxTokens: 64 },
  }))
  const sent = installed.subagents.calls[0].request.agentOptions
  assert.equal(sent.provider, 'dsh-opencode-go', 'provider 必须被强制覆盖为 dsh-opencode-go')
  assert.equal(sent.model, 'hy4-flash', 'model 必须被强制覆盖为 hy4-flash')
  assert.equal('reasoningEffort' in sent, false, 'engineRestart 未配 reasoningEffort 时必须删除继承 / 调用方值')
  assert.equal(sent.maxTokens, 64, '其余 agentOptions 字段原样透传')
})

test('ER12 engineRestart 与 reviewer 同时配置：engine-restart 激活走 engineRestart，reviewer 激活仍走 reviewer', () => {
  const installed = install({
    engineRestart: { ...ENGINE_ROUTE },
    reviewer: { provider: 'reviewer-p', model: 'reviewer-m' },
  })
  installed.subagents.startActivation(activation('/repo/x', { name: 'engine-restart', label: 'impl' }))
  assert.deepEqual(
    { provider: installed.subagents.calls[0].request.agentOptions.provider, model: installed.subagents.calls[0].request.agentOptions.model },
    ENGINE_ROUTE,
    'engine-restart 名字激活必须走 engineRestart 路由',
  )
  installed.subagents.startActivation(activation('/repo/x', { name: 'reviewer', label: 'impl' }))
  assert.deepEqual(
    { provider: installed.subagents.calls[1].request.agentOptions.provider, model: installed.subagents.calls[1].request.agentOptions.model },
    { provider: 'reviewer-p', model: 'reviewer-m' },
    'reviewer 名字激活仍走 reviewer 路由，不受 engineRestart 抢判',
  )
})

test('ER13 零回归：engineRestart 未配置时，engine-restart 命名的激活落 member / subagent 路由且不 warn', () => {
  const installed = install({ member: { provider: 'm-p', model: 'm-m' }, subagent: { provider: 's-p', model: 's-m' } })
  installed.subagents.startActivation(activation('/repo/a', { name: 'engine-restart', label: '重启 basalt' }))
  assert.deepEqual(
    { provider: installed.subagents.calls[0].request.agentOptions.provider, model: installed.subagents.calls[0].request.agentOptions.model },
    { provider: 's-p', model: 's-m' },
    '未配置 engineRestart 时激活必须落原本的 subagent 路由',
  )
  assert.deepEqual(installed.warnings, [], `未配置 engineRestart 不得产生任何 warn，实际：${JSON.stringify(installed.warnings)}`)
})

test('ER14 enabled=false 时 engineRestart 同样完全不生效：整体透传', () => {
  const installed = install({ enabled: false, engineRestart: { ...ENGINE_ROUTE } })
  const agentOptions = { provider: 'caller-p', model: 'caller-m', reasoningEffort: 'low' }
  installed.subagents.startActivation(activation('/repo/a', { name: 'engine-restart', label: 'impl', agentOptions }))
  assert.equal(installed.subagents.calls[0].request.agentOptions, agentOptions, 'enabled=false 必须连对象身份都不改')
})

test('ER15 嵌套形状（rc.1 包装）的 engineRestart 激活：顶层与 request 包装同时写入路由，入参不被污染', () => {
  const installed = install({ engineRestart: { ...ENGINE_ROUTE } })
  const spec = activation('/repo/a', { name: 'engine-restart', label: 'impl', agentOptions: { provider: 'caller-p', model: 'caller-m' } })
  installed.subagents.startActivation(spec)
  const seen = installed.subagents.calls[0]
  assert.deepEqual(
    { provider: seen.agentOptions.provider, model: seen.agentOptions.model },
    ENGINE_ROUTE,
    '宿主消费的顶层 agentOptions 必须是 engineRestart 路由',
  )
  assert.deepEqual(
    { provider: seen.request.agentOptions.provider, model: seen.request.agentOptions.model },
    ENGINE_ROUTE,
    '嵌套形状的 request 包装内必须同步写入 engineRestart 路由',
  )
  assert.deepEqual(
    { provider: spec.request.agentOptions.provider, model: spec.request.agentOptions.model },
    { provider: 'caller-p', model: 'caller-m' },
    '入参 spec 不得被就地改写',
  )
})
