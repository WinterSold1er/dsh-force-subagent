/**
 * 按工作区解析模型路由：workspaceKeyFor 的 5 个分支 + resolveRoute 覆盖/回退 +
 * resolveConfig 对 workspaces 的规范化 + DSH 0.4 environment 目录兼容。
 * 运行：node --test tests/
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  workspaceKey, workspaceKeyFor, resolveRoute, resolveConfig, DEFAULT_CONFIG, DEFAULT_ROUTE,
} from '../index.js'

const WORKSPACES = [
  { id: 'ws-a', path: '/repo/a', title: 'a', sessionIds: ['s-a'] },
  { id: 'ws-b', path: '/repo/b', title: 'b', sessionIds: [] },
]

function createCtx({ list, sessions = {}, environments, environmentsGetterError } = {}) {
  const warnings = []
  const registry = list === undefined ? undefined : {
    list,
    ...(environments !== undefined ? { environments } : {}),
  }
  if (registry !== undefined && environmentsGetterError !== undefined) {
    Object.defineProperty(registry, 'environments', {
      configurable: true,
      enumerable: true,
      get() { throw environmentsGetterError },
    })
  }
  const store = { get: (id) => sessions[id] }
  return {
    warnings,
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessions') return store
      return undefined
    },
    logger: { warn: (message) => warnings.push(message) },
  }
}

test('分支 a：session.id ∈ workspace.sessionIds → 用 path 作 key', () => {
  const ctx = createCtx({ list: () => WORKSPACES })
  assert.equal(workspaceKeyFor(ctx, { id: 's-a', header: {} }), '/repo/a')
})

test('分支 b：自身未登记，沿 header.parentSession 上溯命中顶层会话', () => {
  const ctx = createCtx({ list: () => WORKSPACES })
  const session = { id: 'child-1', header: { parentSession: 's-a' } }
  assert.equal(workspaceKeyFor(ctx, session), '/repo/a')
})

test('分支 b：跨两层上溯（需要 sessions.get 读取中间层）', () => {
  const ctx = createCtx({
    list: () => WORKSPACES,
    sessions: { mid: { id: 'mid', header: { parentSession: 's-a' } } },
  })
  const session = { id: 'grand', header: { parentSession: 'mid' } }
  assert.equal(workspaceKeyFor(ctx, session), '/repo/a')
})

test('分支 b：上溯遇到环不挂死（seen 防环）', () => {
  const ctx = createCtx({
    list: () => WORKSPACES,
    sessions: { loop: { id: 'loop', header: { parentSession: 'loop' } } },
  })
  const session = { id: 'child-2', header: { parentSession: 'loop' } }
  assert.equal(workspaceKeyFor(ctx, session), undefined)
})

test('分支 c：session.header.cwd 等于某个 workspace.path → 用该 workspace 的 key', () => {
  const ctx = createCtx({ list: () => WORKSPACES })
  const session = { id: 'unregistered', header: { cwd: '/repo/b' } }
  assert.equal(workspaceKeyFor(ctx, session), '/repo/b')
})

test('分支 d：cwd 未被任何 workspace 注册 → 把 cwd 本身当 key（按目录隔离）', () => {
  const ctx = createCtx({ list: () => WORKSPACES })
  const session = { id: 'unregistered-2', header: { cwd: '/repo/elsewhere' } }
  assert.equal(workspaceKeyFor(ctx, session), '/repo/elsewhere')
})

test('分支 e：既无 id 命中又无 cwd → undefined（回退全局默认）', () => {
  const ctx = createCtx({ list: () => WORKSPACES })
  assert.equal(workspaceKeyFor(ctx, { id: 'nobody', header: {} }), undefined)
  assert.equal(workspaceKeyFor(ctx, undefined), undefined)
})

test('workspaceRegistry 缺失：不抛，直接走 cwd 分支', () => {
  const ctx = createCtx({ list: undefined })
  const session = { id: 's-a', header: { cwd: '/repo/b' } }
  assert.equal(workspaceKeyFor(ctx, session), '/repo/b')
  assert.deepEqual(ctx.warnings, [], '服务缺失不是异常，不得 warn')
})

test('workspaceRegistry.list 抛错：fail-open 回退全局，且同一 ctx 只 warn 一次', () => {
  const ctx = createCtx({ list: () => { throw new Error('registry boom') } })
  const session = { id: 's-a', header: { cwd: '/repo/a' } }
  assert.equal(workspaceKeyFor(ctx, session), undefined)
  assert.equal(workspaceKeyFor(ctx, session), undefined)
  assert.equal(ctx.warnings.length, 1, `只能 warn 一次，实际 ${ctx.warnings.length} 次`)
  assert.match(ctx.warnings[0], /workspaceRegistry/)
})

test('workspace.path 为空且无 defaultEnvironmentId 时回退 String(id) 作 key，并按原因 warn-once', () => {
  const ctx = createCtx({ list: () => [{ id: 'ws-x', path: '', title: 'x', sessionIds: ['s-x'] }] })
  const session = { id: 's-x', header: {} }
  assert.equal(workspaceKeyFor(ctx, session), 'ws-x')
  assert.equal(workspaceKeyFor(ctx, session), 'ws-x')
  assert.equal(ctx.warnings.length, 1, `只能 warn 一次，实际 ${ctx.warnings.length} 次`)
  assert.match(ctx.warnings[0], /defaultEnvironmentId/)
})

test('resolveRoute：工作区条目覆盖全局路由', () => {
  const settings = resolveConfig({
    member: { provider: 'g-p', model: 'g-m' },
    subagent: { provider: 'g-sp', model: 'g-sm' },
    workspaces: { '/repo/a': { member: { provider: 'w-p', model: 'w-m' }, subagent: { provider: 'w-sp', model: 'w-sm' } } },
  })
  assert.deepEqual(resolveRoute(settings, '/repo/a', 'member'), { provider: 'w-p', model: 'w-m' })
  assert.deepEqual(resolveRoute(settings, '/repo/a', 'subagent'), { provider: 'w-sp', model: 'w-sm' })
})

test('resolveRoute：key 未命中或为 undefined → 回退全局', () => {
  const settings = resolveConfig({ member: { provider: 'g-p', model: 'g-m' }, subagent: { provider: 'g-sp', model: 'g-sm' } })
  assert.deepEqual(resolveRoute(settings, '/repo/unknown', 'member'), { provider: 'g-p', model: 'g-m' })
  assert.deepEqual(resolveRoute(settings, undefined, 'subagent'), { provider: 'g-sp', model: 'g-sm' })
})

test('resolveRoute：工作区条目缺某类路由时该类回退全局', () => {
  const settings = resolveConfig({
    member: { provider: 'g-p', model: 'g-m' },
    workspaces: { '/repo/a': { subagent: { provider: 'w-sp', model: 'w-sm' } } },
  })
  assert.equal(resolveRoute(settings, '/repo/a', 'member').provider, DEFAULT_ROUTE.provider)
  assert.equal(resolveRoute(settings, '/repo/a', 'subagent').provider, 'w-sp')
})

test('resolveConfig：workspaces 条目规范化 + 非法条目被丢弃', () => {
  const value = resolveConfig({
    workspaces: {
      '/repo/a': { member: { provider: 'p1' } },
      '/repo/bad': 'nope',
    },
  })
  assert.deepEqual(Object.keys(value.workspaces), ['/repo/a'])
  assert.equal(value.workspaces['/repo/a'].member.provider, 'p1')
  assert.equal(value.workspaces['/repo/a'].member.model, DEFAULT_ROUTE.model, '缺字段回退默认')
  assert.equal(value.workspaces['/repo/a'].subagent.provider, DEFAULT_ROUTE.provider)
})

test('resolveConfig：旧配置无 workspaces 字段时向后兼容为 {}', () => {
  const value = resolveConfig({ enabled: false, member: { provider: 'old-p', model: 'old-m' } })
  assert.deepEqual(value.workspaces, {})
  assert.equal(value.enabled, false)
  assert.equal(value.member.provider, 'old-p')
})

test('resolveConfig：空 workspaces 对象保持空对象', () => {
  assert.deepEqual(resolveConfig({ workspaces: {} }).workspaces, {})
})

// ── reviewer（可选第三类路由）的解析链 ────────────────────────────────────────
// 契约：reviewer 优先 scoped.reviewer → settings.reviewer → undefined；member / subagent 判定口径不变。

const REVIEWER_GLOBAL = { provider: 'g-review-p', model: 'g-review-m' }
const REVIEWER_SCOPED_A = { provider: 'ws-a-review-p', model: 'ws-a-review-m' }
const REVIEWER_SCOPED_B = { provider: 'ws-b-review-p', model: 'ws-b-review-m' }

test('resolveRoute：reviewer 优先工作区条目，工作区条目没配 reviewer 时回退全局 reviewer', () => {
  const settings = resolveConfig({
    member: { provider: 'g-p', model: 'g-m' },
    subagent: { provider: 'g-sp', model: 'g-sm' },
    reviewer: REVIEWER_GLOBAL,
    workspaces: {
      '/repo/a': { reviewer: REVIEWER_SCOPED_A },
      '/repo/b': { member: { provider: 'b-p', model: 'b-m' }, subagent: { provider: 'b-sp', model: 'b-sm' } },
    },
  })
  assert.deepEqual(resolveRoute(settings, '/repo/a', 'reviewer'), REVIEWER_SCOPED_A, '工作区 reviewer 必须优先于全局 reviewer')
  assert.deepEqual(resolveRoute(settings, '/repo/b', 'reviewer'), REVIEWER_GLOBAL, '工作区条目存在但没配 reviewer → 全局 reviewer，不是该工作区的 member')
  assert.deepEqual(resolveRoute(settings, '/repo/unknown', 'reviewer'), REVIEWER_GLOBAL, 'key 未命中同样回退全局 reviewer')
  assert.deepEqual(resolveRoute(settings, undefined, 'reviewer'), REVIEWER_GLOBAL, 'key 为 undefined 时同样回退全局 reviewer')
})

test('resolveRoute：两级 reviewer 都没配时 reviewer 是 undefined；member / subagent 行为完全不变', () => {
  const settings = resolveConfig({
    member: { provider: 'g-p', model: 'g-m' },
    subagent: { provider: 'g-sp', model: 'g-sm' },
    workspaces: { '/repo/a': { member: { provider: 'w-p', model: 'w-m' } } },
  })
  assert.equal(resolveRoute(settings, '/repo/a', 'reviewer'), undefined, '未配置的 reviewer 不得凭空造出默认路由')
  assert.equal(resolveRoute(settings, '/repo/unknown', 'reviewer'), undefined)
  assert.equal(resolveRoute(settings, undefined, 'reviewer'), undefined)
  // 两类必选路由不受 reviewer 是否配置影响：口径与改动前一致。
  assert.deepEqual(resolveRoute(settings, '/repo/a', 'member'), { provider: 'w-p', model: 'w-m' })
  assert.deepEqual(resolveRoute(settings, '/repo/a', 'subagent'), DEFAULT_CONFIG.subagent, '工作区没配 subagent 时补默认，永不 undefined')
  assert.deepEqual(resolveRoute(settings, '/repo/unknown', 'member'), { provider: 'g-p', model: 'g-m' })
})

test('resolveRoute：settings 缺失时一律 undefined（调用方 fail-open 不注入）', () => {
  assert.equal(resolveRoute(undefined, '/repo/a', 'reviewer'), undefined)
  assert.equal(resolveRoute(null, '/repo/a', 'member'), undefined)
})

test('resolveConfig：reviewer 半残配置在解析阶段就被丢弃，不会漏进 resolveRoute；全局与工作区各告警一次', () => {
  const warnings = []
  const settings = resolveConfig({
    reviewer: { provider: 'half-p', model: '' },
    workspaces: { '/repo/half': { reviewer: { provider: '', model: 'half-m' } } },
  }, (message) => warnings.push(message))
  assert.equal(resolveRoute(settings, '/repo/half', 'reviewer'), undefined, '工作区半残 reviewer 不得注入')
  assert.equal(resolveRoute(settings, '/repo/other', 'reviewer'), undefined, '全局半残 reviewer 不得注入')
  assert.equal(warnings.filter((message) => /只配置了一半/.test(message)).length, 2, `全局与工作区条目各告警一次，实际 ${JSON.stringify(warnings)}`)
  assert.ok(warnings.some((message) => message.includes('/repo/half')), '工作区条目的告警必须点名是哪个工作区')
})

test('工作区 key 解析出的 key 与 reviewer 覆盖同源：沿 parentSession 上溯命中 /repo/b 时吃到该工作区的 reviewer', () => {
  const ctx = createCtx({
    list: () => [{ id: 'ws-b', path: '/repo/b', title: 'b', sessionIds: ['s-b'] }],
    sessions: { 's-b': { id: 's-b', header: {} } },
  })
  const settings = resolveConfig({ reviewer: REVIEWER_GLOBAL, workspaces: { '/repo/b': { reviewer: REVIEWER_SCOPED_B } } })
  const key = workspaceKeyFor(ctx, { id: 'child-b', header: { parentSession: 's-b' } })
  assert.equal(key, '/repo/b')
  assert.deepEqual(resolveRoute(settings, key, 'reviewer'), REVIEWER_SCOPED_B, '上溯得到的 key 必须与工作区覆盖用同一个 key')
  assert.deepEqual(resolveRoute(settings, key, 'member'), DEFAULT_CONFIG.member, '该工作区没配 member：member 落默认，与 reviewer 互不干扰')
})

// ── 工作区路由 reasoningEffort：归一化、防串扰与回退 ──────────────────────────

test('resolveConfig：工作区条目中 member / subagent / reviewer 的 reasoningEffort 归一化（trim 与空白省略）', () => {
  const settings = resolveConfig({
    workspaces: {
      '/repo/trim': {
        member: { provider: 'wm-p', model: 'wm-m', reasoningEffort: ' high ' },
        subagent: { provider: 'ws-p', model: 'ws-m', reasoningEffort: '\tmedium ' },
        reviewer: { provider: 'wr-p', model: 'wr-m', reasoningEffort: ' low ' },
      },
      '/repo/blank': {
        member: { provider: 'bm-p', model: 'bm-m', reasoningEffort: '   ' },
        subagent: { provider: 'bs-p', model: 'bs-m', reasoningEffort: '' },
        reviewer: { provider: 'br-p', model: 'br-m', reasoningEffort: '  ' },
      },
    },
  })

  assert.deepEqual(settings.workspaces['/repo/trim'].member, { provider: 'wm-p', model: 'wm-m', reasoningEffort: 'high' })
  assert.deepEqual(settings.workspaces['/repo/trim'].subagent, { provider: 'ws-p', model: 'ws-m', reasoningEffort: 'medium' })
  assert.deepEqual(settings.workspaces['/repo/trim'].reviewer, { provider: 'wr-p', model: 'wr-m', reasoningEffort: 'low' })

  assert.deepEqual(settings.workspaces['/repo/blank'].member, { provider: 'bm-p', model: 'bm-m' })
  assert.deepEqual(settings.workspaces['/repo/blank'].subagent, { provider: 'bs-p', model: 'bs-m' })
  assert.deepEqual(settings.workspaces['/repo/blank'].reviewer, { provider: 'br-p', model: 'br-m' })
  assert.equal('reasoningEffort' in settings.workspaces['/repo/blank'].member, false)
  assert.equal('reasoningEffort' in settings.workspaces['/repo/blank'].subagent, false)
  assert.equal('reasoningEffort' in settings.workspaces['/repo/blank'].reviewer, false)
})

test('resolveRoute：工作区切换模型且未配 reasoningEffort 时绝不泄漏全局 reasoningEffort；未覆写时正确回退全局路由及其 reasoningEffort', () => {
  const settings = resolveConfig({
    member: { provider: 'g-mp', model: 'g-mm', reasoningEffort: 'high' },
    subagent: { provider: 'g-sp', model: 'g-sm', reasoningEffort: 'medium' },
    reviewer: { provider: 'g-rp', model: 'g-rm', reasoningEffort: 'xhigh' },
    workspaces: {
      '/repo/override': {
        member: { provider: 'w-mp', model: 'w-mm', reasoningEffort: '' },
        subagent: { model: 'w-sm' },
        reviewer: { provider: 'w-rp', model: 'w-rm', reasoningEffort: '   ' },
      },
      '/repo/inherit': {
        member: { provider: '', model: '' },
      },
      '/repo/effort-only': {
        member: { provider: '', model: '', reasoningEffort: ' low ' },
      },
    },
  })

  // 工作区切换模型（即使只切了 model 或 reasoningEffort 传空串/省略）-> 绝不泄漏全局 reasoningEffort
  const overrideMember = resolveRoute(settings, '/repo/override', 'member')
  assert.deepEqual(overrideMember, { provider: 'w-mp', model: 'w-mm' })
  assert.equal('reasoningEffort' in overrideMember, false, '工作区切换 member 模型不得泄漏全局 reasoningEffort')

  const overrideSubagent = resolveRoute(settings, '/repo/override', 'subagent')
  assert.deepEqual(overrideSubagent, { provider: DEFAULT_ROUTE.provider, model: 'w-sm' })
  assert.equal('reasoningEffort' in overrideSubagent, false, '工作区仅切换 subagent.model 不得泄漏全局 reasoningEffort')

  const overrideReviewer = resolveRoute(settings, '/repo/override', 'reviewer')
  assert.deepEqual(overrideReviewer, { provider: 'w-rp', model: 'w-rm' })
  assert.equal('reasoningEffort' in overrideReviewer, false, '工作区切换 reviewer 模型不得泄漏全局 reasoningEffort')

  // 工作区条目存在但 member/subagent 留空 -> 回退 DEFAULT_ROUTE（且不泄漏全局 reasoningEffort）；
  // reviewer 未配置 -> 回退全局 reviewer 及其 reasoningEffort；未命中 workspaces 的工作区 -> 全量回退全局路由及其 reasoningEffort
  assert.deepEqual(resolveRoute(settings, '/repo/inherit', 'member'), { provider: DEFAULT_ROUTE.provider, model: DEFAULT_ROUTE.model })
  assert.deepEqual(resolveRoute(settings, '/repo/inherit', 'subagent'), { provider: DEFAULT_ROUTE.provider, model: DEFAULT_ROUTE.model })
  assert.deepEqual(resolveRoute(settings, '/repo/inherit', 'reviewer'), { provider: 'g-rp', model: 'g-rm', reasoningEffort: 'xhigh' })
  assert.deepEqual(resolveRoute(settings, '/repo/unknown', 'member'), { provider: 'g-mp', model: 'g-mm', reasoningEffort: 'high' })
  assert.deepEqual(resolveRoute(settings, '/repo/unknown', 'subagent'), { provider: 'g-sp', model: 'g-sm', reasoningEffort: 'medium' })
  assert.deepEqual(resolveRoute(settings, '/repo/unknown', 'reviewer'), { provider: 'g-rp', model: 'g-rm', reasoningEffort: 'xhigh' })

  // 工作区条目的 member 仅填 reasoningEffort（provider/model 均空）-> 回退 DEFAULT_ROUTE 并保留去空白后的 reasoningEffort
  assert.deepEqual(resolveRoute(settings, '/repo/effort-only', 'member'), {
    provider: DEFAULT_ROUTE.provider,
    model: DEFAULT_ROUTE.model,
    reasoningEffort: 'low',
  })
})

test('resolveRoute：工作区 reviewer 仅填 reasoningEffort（provider/model 均空）或半残时被忽略并回退全局 reviewer', () => {
  const warnings = []
  const settings = resolveConfig({
    reviewer: { provider: 'g-rp', model: 'g-rm', reasoningEffort: 'xhigh' },
    workspaces: {
      '/repo/empty-rev': { reviewer: { provider: '', model: '', reasoningEffort: 'low' } },
      '/repo/half-rev-effort': { reviewer: { provider: 'only-p', model: '', reasoningEffort: 'low' } },
    },
  }, (message) => warnings.push(message))

  assert.equal('reviewer' in settings.workspaces['/repo/empty-rev'], false, 'provider/model 均空时不得保留悬空 reasoningEffort')
  assert.equal('reviewer' in settings.workspaces['/repo/half-rev-effort'], false, '半残 reviewer 携带 reasoningEffort 时仍必须整条忽略')

  assert.deepEqual(resolveRoute(settings, '/repo/empty-rev', 'reviewer'), { provider: 'g-rp', model: 'g-rm', reasoningEffort: 'xhigh' })
  assert.deepEqual(resolveRoute(settings, '/repo/half-rev-effort', 'reviewer'), { provider: 'g-rp', model: 'g-rm', reasoningEffort: 'xhigh' })

  const halfWarnings = warnings.filter((message) => /只配置了一半/.test(message))
  assert.equal(halfWarnings.length, 1, `仅半残工作区应告警一次，全空条目不得告警，实际：${JSON.stringify(warnings)}`)
  assert.ok(halfWarnings[0].includes('/repo/half-rev-effort'))
})

// ── DSH 0.4 兼容：Workspace 记录不再带 path，目录来自 environments.mainDirectory ──────────

const WORKSPACES_04 = [
  { id: 'ws-uuid-a', defaultEnvironmentId: 'env-a', title: 'a', sessionIds: ['s-a04'] },
  { id: 'ws-uuid-b', defaultEnvironmentId: 'env-b', title: 'b', sessionIds: [] },
]

/** 0.4 宿主的 EnvironmentStore 最小实现：按 environmentId 返回主目录并记录调用。 */
function environments04(directories = { 'env-a': '/repo/a', 'env-b': '/repo/b' }) {
  const calls = []
  return {
    calls,
    mainDirectory(id) {
      calls.push(id)
      if (!Object.prototype.hasOwnProperty.call(directories, id)) {
        throw new Error(`unknown environment: ${id}`)
      }
      return directories[id]
    },
  }
}

test('DSH 0.4：session.id ∈ workspace.sessionIds → 经 environments.mainDirectory 解析真实路径作 key（不是 UUID）', () => {
  const environments = environments04()
  const ctx = createCtx({ list: () => WORKSPACES_04, environments })
  assert.equal(workspaceKeyFor(ctx, { id: 's-a04', header: {} }), '/repo/a')
  assert.deepEqual(environments.calls, ['env-a'])
  assert.deepEqual(ctx.warnings, [], '正常解析不得 warn')
})

test('DSH 0.4：workspaceKey 直接调用传 registry 时解析环境目录；不传 registry 才回退 workspace id', () => {
  const registry = { list: () => WORKSPACES_04, environments: environments04() }
  const workspace = WORKSPACES_04[0]
  assert.equal(workspaceKey(workspace, { registry }), '/repo/a')
  assert.equal(workspaceKey(workspace), 'ws-uuid-a')
  assert.equal(workspaceKey(undefined, { registry }), undefined)
})

test('DSH 0.4：parentSession 上溯命中 workspace 时同样返回 environment 真实路径', () => {
  const environments = environments04()
  const ctx = createCtx({
    list: () => WORKSPACES_04,
    environments,
    sessions: { mid04: { id: 'mid04', header: { parentSession: 's-a04' } } },
  })
  assert.equal(workspaceKeyFor(ctx, { id: 'child04', header: { parentSession: 'mid04' } }), '/repo/a')
  assert.deepEqual(ctx.warnings, [])
})

test('DSH 0.4：cwd 回退按 environments.mainDirectory 比对 workspace 目录命中，返回该真实路径而非 UUID', () => {
  const environments = environments04()
  const ctx = createCtx({ list: () => WORKSPACES_04, environments })
  const session = { id: 'unregistered-04', header: { cwd: '/repo/b' } }
  assert.equal(workspaceKeyFor(ctx, session), '/repo/b')
  assert.ok(environments.calls.includes('env-b'), 'cwd 比对必须经 mainDirectory 解析 0.4 workspace 目录')
  assert.deepEqual(ctx.warnings, [])
})

test('旧 path 字段优先兼容：同时有 path 与 defaultEnvironmentId 时用 path，不查 environments', () => {
  const environments = environments04({ 'env-a': '/from-env/a' })
  const workspaces = [
    { id: 'ws-uuid-legacy', path: '/legacy/a', defaultEnvironmentId: 'env-a', title: 'a', sessionIds: ['s-legacy'] },
  ]
  const ctx = createCtx({ list: () => workspaces, environments })
  assert.equal(workspaceKeyFor(ctx, { id: 's-legacy', header: {} }), '/legacy/a')
  assert.equal(workspaceKey(workspaces[0], { registry: { environments } }), '/legacy/a')
  assert.deepEqual(environments.calls, [], 'path 存在时不得调用 mainDirectory')
  assert.deepEqual(ctx.warnings, [])
})

test('path 为空时不直接认 UUID：有 defaultEnvironmentId 时继续经 environments 解析目录', () => {
  const environments = environments04()
  const workspaces = [
    { id: 'ws-uuid-empty-path', path: '', defaultEnvironmentId: 'env-a', title: 'a', sessionIds: ['s-empty-path'] },
  ]
  const ctx = createCtx({ list: () => workspaces, environments })
  assert.equal(workspaceKeyFor(ctx, { id: 's-empty-path', header: {} }), '/repo/a')
  assert.deepEqual(ctx.warnings, [])
})

test('DSH 0.4：registry 缺 environments 时 fail-open 回退 UUID，cwd 仍可用，并按原因 warn-once', () => {
  const workspaces = [
    { id: 'ws-uuid-no-env', defaultEnvironmentId: 'env-a', title: 'a', sessionIds: ['s-no-env'] },
  ]
  const ctx = createCtx({ list: () => workspaces })
  const session = { id: 's-no-env', header: {} }
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-no-env')
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-no-env')
  assert.equal(ctx.warnings.length, 1, `只能 warn 一次，实际 ${ctx.warnings.length} 次`)
  assert.match(ctx.warnings[0], /environments/)
  assert.equal(workspaceKeyFor(ctx, { id: 'other-no-env', header: { cwd: '/repo/elsewhere' } }), '/repo/elsewhere')
  assert.equal(ctx.warnings.length, 1, 'cwd 回退时不得再次告警')
})

test('DSH 0.4：读取 registry.environments 抛错时 fail-open 回退 UUID，并按原因 warn-once', () => {
  const workspaces = [
    { id: 'ws-uuid-env-read', defaultEnvironmentId: 'env-a', title: 'a', sessionIds: ['s-env-read'] },
  ]
  const ctx = createCtx({
    list: () => workspaces,
    environmentsGetterError: new Error('environments getter boom'),
  })
  const session = { id: 's-env-read', header: {} }
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-env-read')
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-env-read')
  assert.equal(ctx.warnings.length, 1, `只能 warn 一次，实际 ${ctx.warnings.length} 次`)
  assert.match(ctx.warnings[0], /environments/)
  assert.match(ctx.warnings[0], /environments getter boom/)
})

test('DSH 0.4：mainDirectory 抛错时 fail-open 回退 UUID，并按原因 warn-once', () => {
  const environments = {
    calls: 0,
    mainDirectory() {
      this.calls += 1
      throw new Error('env boom')
    },
  }
  const workspaces = [
    { id: 'ws-uuid-md-throw', defaultEnvironmentId: 'env-boom', title: 'a', sessionIds: ['s-md-throw'] },
  ]
  const ctx = createCtx({ list: () => workspaces, environments })
  const session = { id: 's-md-throw', header: {} }
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-md-throw')
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-md-throw')
  assert.equal(environments.calls, 2)
  assert.equal(ctx.warnings.length, 1, `只能 warn 一次，实际 ${ctx.warnings.length} 次`)
  assert.match(ctx.warnings[0], /mainDirectory/)
  assert.match(ctx.warnings[0], /env boom/)
  assert.equal(
    workspaceKeyFor(ctx, { id: 'other-md-throw', header: { cwd: '/repo/elsewhere' } }),
    '/repo/elsewhere',
    'cwd 回退路径下 mainDirectory 抛错同样不得外抛',
  )
  assert.equal(ctx.warnings.length, 1, 'cwd 回退时不得再次告警')
})

test('DSH 0.4：mainDirectory 返回空路径时 fail-open 回退 UUID，并按原因 warn-once', () => {
  const environments = { mainDirectory: () => '' }
  const workspaces = [
    { id: 'ws-uuid-md-empty', defaultEnvironmentId: 'env-empty', title: 'a', sessionIds: ['s-md-empty'] },
  ]
  const ctx = createCtx({ list: () => workspaces, environments })
  const session = { id: 's-md-empty', header: {} }
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-md-empty')
  assert.equal(workspaceKeyFor(ctx, session), 'ws-uuid-md-empty')
  assert.equal(ctx.warnings.length, 1, `只能 warn 一次，实际 ${ctx.warnings.length} 次`)
  assert.match(ctx.warnings[0], /mainDirectory|空路径/)
})
