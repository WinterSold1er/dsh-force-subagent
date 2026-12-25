/**
 * client.js（浏览器半边）的可执行契约测试。
 *
 * client.js 是 classic script，顶层调用 window.__ModuleLoader__.load；
 * 这里用 vm 提供最小 window / require('react')，取出 factory 的 module.exports，
 * 再对插槽注册与 __test 暴露的纯逻辑做真断言。
 */
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.join(TEST_DIR, '..', 'client.js');
const SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8');

/** 去掉 JS 注释后再做静态约束断言，避免注释里的模型名/示例造成未来假失败。 */
function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const CODE = stripComments(SOURCE);

const PANEL_ID = 'dsh-force-subagent';

function fakeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props === null || props === undefined ? {} : props, children };
    },
    useState() {
      return [undefined, () => {}];
    },
    useEffect() {},
    useCallback(callback) {
      return callback;
    },
    useRef() {
      return { current: 0 };
    },
  };
}

function loadPlugin() {
  let exported;
  const react = fakeReact();
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
          exported = definition.factory((name) => {
            if (name === 'react') return react;
            throw new Error('unexpected module: ' + name);
          });
        },
      },
    },
    Set,
    Object,
    Array,
    Promise,
    String,
    Error,
    Boolean,
    console,
  };
  vm.createContext(sandbox);
  new vm.Script(SOURCE, { filename: CLIENT_PATH }).runInContext(sandbox);
  return exported;
}

function fakeScope(snapshot) {
  return {
    getSnapshot() {
      return snapshot;
    },
    subscribe() {
      return () => {};
    },
    mutate() {
      return Promise.resolve(true);
    },
  };
}

function applyWithFakeCtx() {
  const plugin = loadPlugin();
  const entries = [];
  const selectPanelCalls = [];
  const ctx = {
    configForms: {
      get() {
        return fakeScope({ status: 'unavailable', value: null, revision: 0, writable: false });
      },
    },
    get() {
      return undefined;
    },
    slots: {
      inject(name, callback) {
        const result = callback();
        if (result !== null && result !== undefined && typeof result.next === 'function') result.next();
      },
      register(registration, component) {
        entries.push({ registration, component });
        return { registration };
      },
    },
    layout: {
      selectPanel(panelId) {
        selectPanelCalls.push(panelId);
      },
    },
    logger: { warn() {} },
  };
  plugin.apply(ctx);
  return { plugin, entries, selectPanelCalls };
}

function entryOf(entries, name) {
  return entries.find((entry) => entry.registration.name === name);
}

function catalogGroups() {
  return [
    { id: 'alpha', name: 'Alpha Provider', models: [{ id: 'alpha-fast', name: 'Alpha Fast' }, { id: 'alpha-pro', name: 'Alpha Pro' }] },
    { id: 'beta', name: 'Beta Provider', models: [{ id: 'beta-one', name: 'Beta One' }] },
  ];
}

test('client.js 注册 main、sidebar.panellist、hero、会话头、会话菜单与 dispatch_judgement 工具行六个入口', () => {
  const { entries } = applyWithFakeCtx();
  const names = entries.map((entry) => entry.registration.name).sort();
  assert.deepEqual(names, [
    'conversation.hero.options',
    'conversation.session.header.actions',
    'main',
    'sidebar.panellist',
    'sidebar.workspaces.session.menu.item',
    'tool.call.toolview',
  ]);

  const main = entryOf(entries, 'main');
  const sidebar = entryOf(entries, 'sidebar.panellist');
  assert.equal(main.registration.key, PANEL_ID);
  assert.equal(sidebar.registration.id, PANEL_ID);
  assert.equal(sidebar.registration.order, 20);
  assert.equal(sidebar.registration.label, '强制委派');
  assert.equal(typeof sidebar.component, 'function');
  assert.equal(typeof main.component, 'function');

  const toolview = entryOf(entries, 'tool.call.toolview');
  assert.ok(toolview, '必须注册 tool.call.toolview 工具行入口');
  assert.equal(toolview.registration.key, 'dispatch_judgement', '工具行入口 key 必须为 dispatch_judgement');
  assert.equal(typeof toolview.component, 'function', '工具行入口 component 必须是函数');
  // 其余入口不得被新增工具行挤掉或改名（deepEqual 已钉死集合，这里再钉死每个旧入口仍可查到）。
  for (const name of ['main', 'sidebar.panellist', 'conversation.hero.options', 'conversation.session.header.actions', 'sidebar.workspaces.session.menu.item']) {
    assert.ok(entryOf(entries, name), `旧入口 ${name} 不得丢失`);
  }
});

test('sidebar 图标只渲染分叉图形，不自行绑定点击', () => {
  const { entries } = applyWithFakeCtx();
  const sidebar = entryOf(entries, 'sidebar.panellist');
  const wrapper = sidebar.component({ size: 22, active: true });
  assert.equal(typeof wrapper.type, 'function');
  assert.equal(wrapper.props.onClick, undefined);

  const glyph = wrapper.type({ size: 22 });
  assert.equal(glyph.type, 'svg');
  assert.equal(glyph.props['aria-hidden'], 'true');
  assert.equal(glyph.props.focusable, 'false');
});

test('新会话 hero 入口点击后切换到 main 面板', () => {
  const { entries, selectPanelCalls } = applyWithFakeCtx();
  const hero = entryOf(entries, 'conversation.hero.options');
  assert.ok(hero, 'missing conversation.hero.options');
  assert.equal(hero.registration.order, 100);
  const tree = hero.component({ sessionId: 'session-blank' });
  assert.equal(typeof tree.props.onClick, 'function');
  tree.props.onClick();
  assert.deepEqual(selectPanelCalls, [PANEL_ID]);
});

test('会话头入口点击后切换到 main 面板', () => {
  const { entries, selectPanelCalls } = applyWithFakeCtx();
  const header = entryOf(entries, 'conversation.session.header.actions');
  const tree = header.component({ sessionId: 'session-1' });
  assert.equal(typeof tree.props.onClick, 'function');
  tree.props.onClick();
  assert.deepEqual(selectPanelCalls, [PANEL_ID]);
});

test('module.exports.__test 暴露纯逻辑给 Node 调用', () => {
  const plugin = loadPlugin();
  assert.equal(typeof plugin.apply, 'function');
  assert.equal(plugin.name, PANEL_ID);
  assert.deepEqual(plugin.inject, ['slots', 'configForms', 'layout', 'workspaces', 'sessions', 'remote', 'remote.session']);
  for (const name of [
    'buildEffortOptions',
    'buildModelOptions',
    'buildDraft',
    'buildSaveOperations',
    'buildWorkspacesMutation',
    'draftIsValid',
    'invalidRouteLabel',
    'providerGroupOf',
    'routeOf',
    'routeText',
    'workspaceBySession',
    'workspaceOf',
    'workspaceKeyOf',
    'workspaceTitleOf',
    'workspacesRecordOf',
    'buildAllWorkspacesMutation',
    'enumerableWorkspaceKeys',
    'judgementRowModel',
  ]) {
    assert.equal(typeof plugin.__test[name], 'function', 'missing __test.' + name);
  }
});

test('dispatch_judgement 工具行：静态注册口径与 judgementRowModel 导出 smoke', () => {
  assert.match(CODE, /function\s+judgementRowModel\(/, 'client.js 必须定义 judgementRowModel 纯模型');
  assert.match(CODE, /function\s+DispatchJudgementRow\(/, 'client.js 必须定义 DispatchJudgementRow 组件');
  assert.match(CODE, /['"]tool\.call\.toolview['"]/, 'client.js 必须注册 tool.call.toolview 入口');
  assert.match(CODE, /key:\s*['"]dispatch_judgement['"]/, 'tool.call.toolview 注册 key 必须为 dispatch_judgement');
  assert.match(CODE, /['"]先判断['"]/, '工具行标题必须是「先判断」');
  assert.match(CODE, /judgementRowModel:\s*judgementRowModel/, '__test 必须导出 judgementRowModel');

  const { __test } = loadPlugin();
  const preparing = __test.judgementRowModel(null);
  assert.equal(preparing.state, 'preparing');
  assert.equal(preparing.summary, '判断中…');
  assert.equal(preparing.output, null);
});

test('buildModelOptions：策略启用时只允许 allowedModels，并保留当前值', () => {
  const { __test } = loadPlugin();
  const options = __test.buildModelOptions({
    policy: {
      status: 'ready',
      value: { enabled: true, allowedModels: [{ provider: 'beta', model: 'beta-one' }] },
    },
    catalog: { status: 'ready', groups: catalogGroups() },
    current: { provider: 'legacy', model: 'legacy-model' },
  });
  assert.equal(options.source, 'allowed');
  assert.equal(options.status, 'ready');
  assert.deepEqual(options.providers.map((group) => group.provider).sort(), ['beta', 'legacy']);
  const legacy = options.providers.find((group) => group.provider === 'legacy');
  assert.deepEqual(legacy.models, [{ model: 'legacy-model', label: 'legacy-model' }]);
  const beta = options.providers.find((group) => group.provider === 'beta');
  assert.deepEqual(beta.models, [{ model: 'beta-one', label: 'beta-one' }]);
});

test('buildModelOptions：策略关闭时使用 modelCatalog 分组并保留当前值', () => {
  const { __test } = loadPlugin();
  const options = __test.buildModelOptions({
    policy: { status: 'ready', value: { enabled: false, allowedModels: [{ provider: 'beta', model: 'beta-one' }] } },
    catalog: { status: 'ready', groups: catalogGroups() },
    current: { provider: 'beta', model: 'beta-one' },
  });
  assert.equal(options.source, 'catalog');
  assert.deepEqual(options.providers.map((group) => group.provider), ['alpha', 'beta']);
  const alpha = options.providers.find((group) => group.provider === 'alpha');
  assert.deepEqual(alpha.models.map((model) => model.model), ['alpha-fast', 'alpha-pro']);
  assert.equal(alpha.models[0].label, 'Alpha Fast');
});

test('buildModelOptions：空策略、加载中、失败、空目录状态可区分', () => {
  const { __test } = loadPlugin();
  const emptyPolicy = __test.buildModelOptions({
    policy: { status: 'ready', value: { enabled: true, allowedModels: [] } },
    catalog: { status: 'ready', groups: [] },
    current: { provider: '', model: '' },
  });
  assert.equal(emptyPolicy.status, 'policy-empty');

  const loading = __test.buildModelOptions({
    policy: { status: 'unavailable' },
    catalog: { status: 'loading' },
    current: { provider: 'alpha', model: 'alpha-fast' },
  });
  assert.equal(loading.status, 'loading');
  assert.deepEqual(loading.providers[0].models.map((model) => model.model), ['alpha-fast']);

  const failure = __test.buildModelOptions({
    policy: { status: 'unavailable' },
    catalog: { status: 'error', groups: [] },
    current: { provider: '', model: '' },
  });
  assert.equal(failure.status, 'error');
  assert.deepEqual(failure.providers, []);

  const empty = __test.buildModelOptions({
    policy: { status: 'unavailable' },
    catalog: { status: 'ready', groups: [] },
    current: { provider: '', model: '' },
  });
  assert.equal(empty.status, 'empty');
});

test('buildModelOptions：current 兼容单个路由与路由数组（旧签名不破）；数组里的审查模型即使不在策略白名单也保留在候选里', () => {
  const { __test } = loadPlugin();

  const single = __test.buildModelOptions({
    policy: { status: 'ready', value: { enabled: true, allowedModels: [{ provider: 'beta', model: 'beta-one' }] } },
    catalog: { status: 'ready', groups: catalogGroups() },
    current: { provider: 'legacy', model: 'legacy-model' },
  });
  assert.deepEqual(single.providers.map((group) => group.provider).sort(), ['beta', 'legacy'],
    '旧的单对象 current 签名必须照常工作');

  const list = __test.buildModelOptions({
    policy: { status: 'ready', value: { enabled: true, allowedModels: [{ provider: 'beta', model: 'beta-one' }] } },
    catalog: { status: 'ready', groups: catalogGroups() },
    current: [
      { provider: 'beta', model: 'beta-one' },
      { provider: 'legacy', model: 'legacy-model' },
      { provider: '', model: '' },
      { provider: 'rev', model: 'rev-strong' },
    ],
  });
  assert.deepEqual(list.providers.map((group) => group.provider).sort(), ['beta', 'legacy', 'rev'],
    '已经配过的 provider/model 即使落在策略白名单外也必须留在下拉里，否则「留空回退」指向的模型选不回来');
  assert.deepEqual(list.providers.find((group) => group.provider === 'rev').models.map((m) => m.model), ['rev-strong']);
  assert.equal(list.providers.find((group) => group.provider === 'beta').models.length, 1, '当前值与策略重合时不得重复');

  const both = __test.buildModelOptions({
    policy: { status: 'unavailable' },
    catalog: { status: 'ready', groups: [] },
    current: { provider: 'a', model: 'm' },
    currents: [{ provider: 'b', model: 'n' }],
  });
  assert.deepEqual(both.providers.map((group) => group.provider).sort(), ['a', 'b'], 'current 与 currents 必须都进候选');

  const allEmpty = __test.buildModelOptions({
    policy: { status: 'unavailable' },
    catalog: { status: 'ready', groups: [] },
    current: [{ provider: '', model: '' }, undefined, null, 'nope'],
  });
  assert.deepEqual(allEmpty.providers, [], '全空 / 非对象的当前值必须被丢掉，不得造出空 provider 候选组');
  assert.equal(allEmpty.status, 'empty');
});

test('buildWorkspacesMutation：不修改入参、保留其它工作区与额外字段', () => {
  const { __test } = loadPlugin();
  const current = {
    '/a': { member: { provider: 'old', model: 'old' }, subagent: { provider: 'old', model: 'old' }, reviewer: { provider: 'keep', model: 'keep' }, extra: 'keep' },
    '/b': { member: { provider: 'other', model: 'other' } },
  };
  const next = __test.buildWorkspacesMutation(current, '/a', {
    memberProvider: 'alpha',
    memberModel: 'alpha-fast',
    subagentProvider: '',
    subagentModel: '',
    reviewerProvider: 'gamma',
    reviewerModel: 'gamma-strong',
  });
  assert.notEqual(next, current);
  assert.equal(current['/a'].member.provider, 'old', 'input must not be mutated');
  assert.equal(current['/a'].reviewer.provider, 'keep', '入参条目上的审查路由同样不得被动过');
  assert.equal(next['/a'].member.provider, 'alpha');
  assert.equal(next['/a'].member.model, 'alpha-fast');
  assert.equal(next['/a'].subagent.provider, '');
  assert.deepEqual(next['/a'].reviewer, { provider: 'gamma', model: 'gamma-strong' },
    '审查路由必须与成员 / 子代理写进同一条目，不能只写两条');
  assert.equal(next['/a'].extra, 'keep');
  assert.equal(next['/b'], current['/b']);

  const cleared = __test.buildWorkspacesMutation(current, '/a', {
    memberProvider: '', memberModel: '', subagentProvider: '', subagentModel: '', reviewerProvider: '', reviewerModel: '',
  });
  assert.deepEqual(cleared['/a'].reviewer, { provider: '', model: '' }, '空 draft 必须把审查路由显式清成继承默认，不得残留旧值');

  const legacyDraft = __test.buildWorkspacesMutation(current, '/a', {
    memberProvider: 'a', memberModel: 'm', subagentProvider: 'b', subagentModel: 'n',
  });
  assert.deepEqual(legacyDraft['/a'].reviewer, { provider: '', model: '' },
    'draft 完全没提 reviewer 字段时也要补出完整路由对象，不留 undefined');
  [undefined, null].forEach(function (draft) {
    assert.deepEqual(__test.buildWorkspacesMutation(current, '/a', draft)['/a'],
      { member: { provider: '', model: '' }, subagent: { provider: '', model: '' }, reviewer: { provider: '', model: '' }, extra: 'keep' },
      'draft 是 null / undefined 时必须降级成全继承默认，不得抛错');
  });
});

test('buildSaveOperations：两个 set op、workspaces 正确、不修改入参', () => {
  const { __test } = loadPlugin();
  const current = {
    '/a': { member: { provider: 'old', model: 'old' }, subagent: { provider: 'old', model: 'old' } },
    '/b': { member: { provider: 'other', model: 'other' } },
  };
  const draft = {
    memberProvider: 'alpha', memberModel: 'alpha-fast',
    subagentProvider: '', subagentModel: '',
    reviewerProvider: 'gamma', reviewerModel: 'gamma-strong',
  };
  const ops = __test.buildSaveOperations(current, '/a', draft, true);
  assert.equal(ops.length, 2);
  assert.deepEqual(ops[0].path, ['enabled']);
  assert.equal(ops[0].value, true);
  assert.deepEqual(ops[1].path, ['workspaces']);
  assert.equal(ops[1].value['/a'].member.provider, 'alpha');
  assert.equal(ops[1].value['/a'].member.model, 'alpha-fast');
  assert.equal(ops[1].value['/a'].subagent.provider, '');
  assert.deepEqual(ops[1].value['/a'].reviewer, { provider: 'gamma', model: 'gamma-strong' },
    '保存载荷必须带上第三条审查路由');
  assert.ok(!('reviewer' in ops[1].value['/b']), '没选中的工作区条目不得被顺手补上 reviewer 字段');
  assert.equal(ops[1].value['/b'].member.provider, 'other');
  assert.equal(current['/a'].member.provider, 'old', 'input must not be mutated');

  const off = __test.buildSaveOperations({}, '/x', draft, false);
  assert.equal(off[0].value, false);
  assert.equal(off[1].value['/x'].member.provider, 'alpha');
  assert.equal(off[1].value['/x'].reviewer.provider, 'gamma');
});

test('buildWorkspacesMutation：缺少 key 时返回副本且不改动', () => {
  const { __test } = loadPlugin();
  const current = { '/a': { member: { provider: 'x', model: 'x' } } };
  const next = __test.buildWorkspacesMutation(current, undefined, {
    memberProvider: 'y', memberModel: 'y', subagentProvider: '', subagentModel: '',
  });
  assert.notEqual(next, current);
  assert.deepEqual(next, current);
});

test('workflow 纯函数：workspace key、会话反查、草稿与成对校验', () => {
  const { __test } = loadPlugin();
  assert.equal(__test.workspaceKeyOf({ path: '/abs', workspaceId: 'w' }), '/abs');
  assert.equal(__test.workspaceKeyOf({ path: '', workspaceId: 'w' }), 'w');
  assert.equal(__test.workspaceKeyOf({ workspaceId: '' }), undefined);
  assert.equal(__test.workspaceKeyOf(null), undefined);
  assert.equal(__test.workspaceTitleOf({ path: '/abs', title: 'demo' }), 'demo');
  assert.equal(__test.workspaceTitleOf({ path: '/abs', title: '' }), '/abs');

  const items = [
    { path: '/one', sessionIds: ['s1'] },
    { path: '/two', sessionIds: ['s2', 's3'] },
  ];
  assert.equal(__test.workspaceBySession(items, 's3').path, '/two');
  assert.equal(__test.workspaceBySession(items, 'missing'), null);
  assert.equal(__test.workspaceBySession(undefined, 's1'), null);

  const workspaces = {
    '/one': {
      member: { provider: 'a', model: 'm', reasoningEffort: 'high' },
      subagent: { provider: '', model: '' },
      reviewer: { provider: 'r', model: 'rm' },
    },
    '/two': { member: { provider: 'x', model: 'y' } },
  };
  assert.deepEqual(__test.buildDraft(workspaces, '/one'), {
    memberProvider: 'a', memberModel: 'm', memberEffort: 'high',
    subagentProvider: '', subagentModel: '', subagentEffort: '',
    reviewerProvider: 'r', reviewerModel: 'rm', reviewerEffort: '',
  }, 'draft 必须同时带出成员 / 子代理 / 审查三组路由及各自 reasoningEffort');
  assert.deepEqual(__test.buildDraft(workspaces, '/two'), {
    memberProvider: 'x', memberModel: 'y', memberEffort: '',
    subagentProvider: '', subagentModel: '', subagentEffort: '',
    reviewerProvider: '', reviewerModel: '', reviewerEffort: '',
  }, '条目缺 reviewer 时必须归一成空串，不得留 undefined');
  assert.deepEqual(__test.buildDraft(workspaces, 'missing'), {
    memberProvider: '', memberModel: '', memberEffort: '',
    subagentProvider: '', subagentModel: '', subagentEffort: '',
    reviewerProvider: '', reviewerModel: '', reviewerEffort: '',
  }, '未配置的键必须得到全空 draft');

  assert.equal(__test.draftIsValid({ memberProvider: '', memberModel: '', subagentProvider: '', subagentModel: '', reviewerProvider: '', reviewerModel: '' }), true);
  assert.equal(__test.draftIsValid({ memberProvider: 'a', memberModel: '', subagentProvider: '', subagentModel: '' }), false);
  assert.equal(__test.draftIsValid({ memberProvider: 'a', memberModel: 'm', subagentProvider: 'b', subagentModel: 'n' }), true);
  assert.equal(__test.draftIsValid({ memberProvider: 'a', memberModel: 'm', reviewerProvider: 'r' }), false,
    '审查路由 provider 有值而 model 为空时必须判非法');
  assert.equal(__test.draftIsValid({ reviewerModel: 'rm' }), false, '只填审查 model 不填 provider 同样非法');
  assert.equal(__test.draftIsValid({ memberProvider: 'a', memberModel: 'm', subagentProvider: 'b', subagentModel: 'n', reviewerProvider: 'r', reviewerModel: 'rm' }), true,
    '三组各自成对即为合法，不要求三组互相一致');

  assert.equal(__test.invalidRouteLabel({ memberProvider: 'a', memberModel: 'm', subagentProvider: '', subagentModel: '', reviewerProvider: 'r' }), '审查代码模型',
    '禁用提示必须点名不成对的那张卡，三张卡共用一句不带主语的原因会把用户支到别的路由上');
  assert.equal(__test.invalidRouteLabel({ memberProvider: 'a', subagentProvider: '', subagentModel: '' }), '成员模型', '报第一组不成对的卡');
  assert.equal(__test.invalidRouteLabel({ memberProvider: '', memberModel: 'm', subagentProvider: 'b', subagentModel: 'n' }), '成员模型');
  assert.equal(__test.invalidRouteLabel({ memberProvider: '', memberModel: '', reviewerProvider: 'r', reviewerModel: 'rm' }), '', '全空 + 审查成对时必须合法');
  assert.equal(__test.invalidRouteLabel({}), '', '空 draft = 三组都继承默认，必须合法');
  // 空值防御（不是缺陷的期望值）：null / undefined / 非对象一律视为「三组都继承默认」= 合法，
  // 返回 ''，不抛 TypeError、也不谎报某张卡的名字。与 routeOf / buildWorkspacesMutation 同口径。
  assert.equal(__test.invalidRouteLabel(null), '', 'null 必须视为全继承默认 = 合法，且不得抛错');
  assert.equal(__test.invalidRouteLabel(undefined), '', 'undefined 必须视为全继承默认 = 合法');
  assert.equal(__test.invalidRouteLabel('nope'), '', '非对象标量必须视为全继承默认 = 合法');
  assert.equal(__test.invalidRouteLabel(42), '', '数字 draft 必须视为全继承默认 = 合法');
  assert.equal(__test.draftIsValid(null), true, 'draftIsValid 的空值语义必须与 invalidRouteLabel 一致');
  assert.equal(__test.draftIsValid(undefined), true, 'draftIsValid 的空值语义必须与 invalidRouteLabel 一致');
  assert.equal(__test.draftIsValid('nope'), true, 'draftIsValid 的空值语义必须与 invalidRouteLabel 一致');
});

test('readWorkspaceState：服务抛错返回错误态且只 warn 一次', () => {
  const plugin = loadPlugin();
  let warns = 0;
  const ctx = {
    get() { throw new Error('workspaces down'); },
    logger: { warn() { warns += 1; } },
  };
  assert.deepEqual(plugin.__test.readWorkspaceState(ctx), { items: [], error: 'workspaces down' });
  assert.deepEqual(plugin.__test.readWorkspaceState(ctx), { items: [], error: 'workspaces down' });
  assert.equal(warns, 1);
});

test('workspaceOf：直接命中、parentSession 上溯、cwd 兜底、未命中与环安全', () => {
  const { __test } = loadPlugin();
  const items = [
    { path: '/top', sessionIds: ['top'] },
    { path: '/cwd-ws', sessionIds: [] },
  ];

  assert.equal(__test.workspaceOf({ get() { return undefined; } }, 'top', items).path, '/top');

  const parentCtx = {
    get(name) {
      if (name !== 'sessions') return undefined;
      return { list: { getSnapshot() { return { byId: { s3: { parentId: 's2' }, s2: { parentId: 'top' }, top: {} } }; } } };
    },
  };
  assert.equal(__test.workspaceOf(parentCtx, 's3', items).path, '/top');

  const cwdCtx = {
    get(name) {
      if (name !== 'sessions') return undefined;
      return { list: { getSnapshot() { return { byId: { x: { cwd: '/cwd-ws' } } }; } } };
    },
  };
  assert.equal(__test.workspaceOf(cwdCtx, 'x', items).path, '/cwd-ws');

  const pseudoCtx = {
    get(name) {
      if (name !== 'sessions') return undefined;
      return { list: { getSnapshot() { return { byId: { y: { cwd: '/not-registered' } } }; } } };
    },
  };
  assert.deepEqual(__test.workspaceOf(pseudoCtx, 'y', items), { path: '/not-registered', title: '', workspaceId: '' });

  assert.equal(__test.workspaceOf({ get() { return undefined; } }, 'missing', items), null);

  const cycleCtx = {
    get(name) {
      if (name !== 'sessions') return undefined;
      return { list: { getSnapshot() { return { byId: { a: { parentId: 'b' }, b: { parentId: 'a' } } }; } } };
    },
  };
  assert.equal(__test.workspaceOf(cycleCtx, 'a', items), null);
});

test('client.js 不再有模型文本框，也不硬编码模型清单', () => {
  assert.doesNotMatch(CODE, /type:\s*'text'/);
  assert.doesNotMatch(CODE, /qwen3\.8-flash-next-iq3_xxs|deepseek-v4\.1-flash|minor-5090/);
  assert.match(CODE, /h\('select'/);
  assert.match(CODE, /sidebar\.panellist/);
  assert.match(CODE, /subagent-model-selection-settings/);
  assert.match(CODE, /modelCatalog/);
});

test('save 使用 form.mutate(operations, fresh.revision) 做 revision 围栏', () => {
  assert.match(CODE, /form\.mutate\(operations,\s*fresh\.revision\)/);
});

test('三张路由卡：审查代码模型卡的控件、继承提示与卡片描述齐备', () => {
  assert.match(CODE, /function renderRouteCard\(title, description, options, inheritedRoute, providerField, modelField, effortField, emptyHint\)/,
    'renderRouteCard 必须支持 effortField 与可选 emptyHint，缺省仍是「留空则继承全局默认路由」');
  assert.match(CODE, /renderSelect\('fsx-' \+ effortField, '思考强度'/, '每张路由卡必须渲染思考强度下拉');
  assert.match(CODE, /'留空则继承全局默认路由'/, '成员 / 子代理卡的缺省提示不得丢');
  assert.match(CODE, /'留空则回退到成员 \/ 子代理路由'/,
    '审查卡的回退说明必须点名「成员 / 子代理路由」，沿用「继承全局默认」会把用户指向错的旋钮');
  const cards = CODE.match(/renderRouteCard\('/g) || [];
  assert.equal(cards.length, 3, '成员 / 子代理 / 审查必须各有一张路由卡，不多不少');
  assert.match(CODE, /renderRouteCard\('审查代码模型'[\s\S]{0,600}?'reviewerProvider', 'reviewerModel'/,
    '审查卡必须绑定 reviewerProvider / reviewerModel 两个字段');
  assert.match(CODE, /inherited\.reviewer, 'reviewerProvider'/, '审查卡的继承提示必须取 inherited.reviewer');
  assert.match(CODE, /reviewer: routeOf\(value\.reviewer\)/, 'inherited 必须含全局 reviewer 路由');
  assert.match(CODE, /var reviewerOptions = buildModelOptions\(\{[\s\S]{0,400}?inherited\.reviewer,/,
    '审查下拉的 current 必须并入 inherited.reviewer，全局已配的审查模型要能直接选中');
  assert.match(CODE, /className: 'fsx-cards'/, '新增卡片仍必须在 .fsx-cards 栅格容器内');
  assert.doesNotMatch(CODE, /type:\s*'text'/, '新卡也不能退化成手填输入框');
});

test('client.js 的样式与可访问性硬性要求存在', () => {
  assert.match(CODE, /prefers-reduced-motion/);
  assert.match(CODE, /:focus-visible/);
  assert.match(CODE, /--dsw-alias-button-primary-fill/);
  assert.match(CODE, /--dsw-alias-settings-card-fill/);
  assert.match(CODE, /role:\s*'alert'/);
  assert.match(CODE, /role:\s*'status'/);
  assert.match(CODE, /全局开关/);
  assert.match(CODE, /保存设置/);
  assert.match(CODE, /工作区服务不可用/);
  assert.match(CODE, /允许模型策略不可读/);
  assert.match(CODE, /aria-describedby/);
  assert.match(CODE, /data-plugin/);
});

test('面板头退出控件走宿主 selectPanel(null)', () => {
  assert.match(CODE, /function closePanel\(\)/);
  assert.match(CODE, /selectPanelSafely\(null\)/);
  assert.match(CODE, /'aria-label':\s*'退出[^\n]*'/);
  assert.match(CODE, /onClick:\s*closePanel/);
});

test('窄屏 320/375px：header 换行、chip 可收缩、长串不撑破容器，且不用 display:none 藏内容', () => {
  assert.match(CODE, /\.fsx-header\{[^}]*flex-wrap:wrap[^}]*\}/, 'header 必须允许换行');
  assert.match(CODE, /\.fsx-heading\{[^}]*flex:1 1 auto[^}]*min-width:0/, '标题区必须可增长可收缩');
  assert.doesNotMatch(CODE, /\.fsx-chip\{[^}]*white-space:nowrap/, 'chip 不得再锁死为不可换行');
  assert.match(CODE, /\.fsx-chip\{[^}]*flex:0 1 auto[^}]*min-width:0/, 'chip 必须允许收缩');
  assert.match(CODE, /#dsh-force-subagent\{[^}]*overflow-wrap:break-word/, '根容器必须仍能换行超长串；不得用 anywhere——anywhere 会把 flex 项的 min-content 塌到单字');
  assert.match(CODE, /#dsh-force-subagent\{[^}]*width:100%;max-width:640px/, '面板必须是流式宽度（窄屏上限 640px，不再是 560px 窄条）');
  assert.doesNotMatch(CODE, /\.fsx-[a-z-]+\{[^}]*display:none/, '不得用 display:none 掩盖溢出');
  assert.match(CODE, /\.fsx-input\{[^}]*width:100%[^}]*max-width:140px/, '成员容量输入必须可收缩，不得定宽撑破窄屏');
  assert.match(CODE, /\.fsx-input\{[^}]*min-height:44px/, '成员容量输入必须是 44px 触控目标');
  assert.match(CODE, /\.fsx-field\{[^}]*min-width:0/, '容量所在卡片字段必须可收缩');
  assert.match(CODE, /\.fsx-savebar\{[^}]*flex-wrap:wrap/, '容量一行必须复用可换行的按钮排');
  assert.match(CODE, /className: 'fsx-card fsx-field'(?:(?!className: 'fsx-card)[\s\S]){0,1200}id: 'fsx-member-limit'/,
    '成员容量必须挂在可换行的卡片字段里，而不是浮在卡外（输入与卡片开标签之间不得跨入另一张卡）');
  assert.match(CODE, /id: 'fsx-member-limit'(?:(?!className: 'fsx-card)[\s\S]){0,1200}id: 'fsx-member-depth'/,
    '深度输入必须与容量输入同处一张卡片，窄屏才不会各占一整行');
  const fixedWidths = [...CODE.matchAll(/(?<![-\w])width:(\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(fixedWidths.length > 0, '遍历必须真的抓到固定宽度声明，否则下一条断言是空判');
  assert.ok(fixedWidths.every((w) => w < 300), '固定宽度不得逼近 320px 视口：' + fixedWidths.join(','));
});

test('窄屏 ≤560px：退出按钮触控目标 44px，宽屏保持 32px 紧凑高度', () => {
  const narrow = /@media \(max-width:560px\)\{\.fsx-exit\{([^}]*)\}\}/.exec(CODE)?.[1] ?? '';
  assert.ok(narrow !== '', '必须存在窄屏 .fsx-exit 断点，否则下面三条是空判');
  assert.match(narrow, /min-height:44px/, '窄屏退出按钮必须达到 44px 触控目标');
  assert.match(narrow, /padding:0 12px/, '窄屏必须同步放宽横向内边距');
  assert.match(CODE, /\.fsx-exit\{[^}]*min-height:32px/, '宽屏基线保持 32px 紧凑高度');
  const reduced = /@media \(prefers-reduced-motion:reduce\)\{([\s\S]*?)\n\s*'\}/.exec(CODE)?.[1] ?? '';
  assert.ok(reduced.includes('.fsx-exit,.fsx-exit svg{transition:none;}'), 'reduced-motion 段不得被改动');
  assert.doesNotMatch(reduced, /min-height/, 'reduced-motion 段不得掺入尺寸规则');
});

test('面板根必须自带滚动：任意视口高度都滚得到底部，禁止 hidden/clip 裁切', () => {
  const root = /#dsh-force-subagent\{([\s\S]*?)\n\s*'\}/.exec(CODE)?.[1] ?? '';
  assert.ok(root !== '', '必须抓到 #dsh-force-subagent 根规则，否则下面四条全是空判');
  assert.match(root, /height:100%;min-height:0/, '根必须把高度绑到宿主内容区、且允许收缩到可用高度（flex 项的自动最小尺寸会把内容顶出去）');
  assert.match(root, /max-height:100vh/, '宿主高度不可解析时必须有无条件兜底，保证一定可滚');
  assert.match(root, /overflow-y:auto/, '超出部分必须落到面板内部滚动，而不是被宿主 overflow:hidden 裁掉');
  assert.doesNotMatch(root, /overflow(-y)?:\s*(hidden|clip)/, '不得用 hidden/clip 藏内容');
});

test('两列看面板自身可用宽度而不是看视口：1024 视口（宿主侧栏 280px → 面板 744px）必须仍单列', () => {
  const wide = /@media \(min-width:1000px\)\{([\s\S]*?)\}\}/.exec(CODE)?.[1] ?? '';
  assert.ok(wide.includes('max-width:1152px'), '桌面内容块必须定宽居中（1152 含 24 内边距 → 1104 内容）');
  const container = /@container \(min-width:900px\)\{([\s\S]*?)\}\}/.exec(CODE)?.[1] ?? '';
  assert.ok(container !== '', '两列必须写在 @container 断点里，否则下面两条是空判');
  assert.match(container, /\.fsx-cards\{grid-template-columns:repeat\(2,minmax\(320px,1fr\)\)/, '只有面板自身内容宽度 ≥900px 才排两列');
  assert.doesNotMatch(CODE, /@media \(min-width:\d+px\)\{[^}]*\.fsx-cards\{[^}]*repeat\(2,/,
    '两列不得再由视口宽度决定：1024 视口会触发 1000px 媒体查询，而面板只有 744px，两列会把每张卡压到 338px');
  assert.match(CODE, /#dsh-force-subagent\{[^}]*container-type:inline-size/, '面板必须声明成容器查询的容器，否则 @container 永不生效');
  assert.match(CODE, /\.fsx-cards\{display:grid;grid-template-columns:minmax\(0,1fr\);/, '默认必须单列栅格');
  assert.match(CODE, /className: 'fsx-cards'/, '卡片必须被包进 .fsx-cards 栅格容器，否则两列无从生效');
});

test('间距节奏统一 8/12/16/24：卡片外间距交给栅格 gap，不叠加 margin', () => {
  assert.match(CODE, /\.fsx-header\{[^}]*margin:0 calc\(var\(--fsx-bleed\) \* -1\) 12px/, '头部向外扩出血，下间距仍是 12px');
  assert.match(CODE, /#dsh-force-subagent\{[^}]*padding:0 var\(--fsx-pad\)/, '面板不得自带上下内边距：sticky 会被 containing block 夹在 padding 内侧，滚到底头部停在 y=24 并漏出一条卡片穿过的缝');
  assert.match(CODE, /\.fsx-subtitle\{[^}]*margin:0 0 16px/, '副标题下间距 16px');
  assert.match(CODE, /\.fsx-field\{[^}]*gap:8px/, '字段内间距 8px');
  assert.match(CODE, /\.fsx-card\{[^}]*padding:16px[^}]*margin:0/, '卡片内 16px、外 0，避免与栅格 gap 叠加');
  assert.match(CODE, /\.fsx-grid\{[^}]*repeat\(auto-fit,minmax\(180px,1fr\)\)/, '卡内 Provider/Model 必须自适应，窄卡片自动改单列');
  assert.doesNotMatch(CODE, /@media \(min-width:480px\)\{\.fsx-grid/, '旧的 480px 定宽两列已被自适应栅格取代');
});

test('头部必须吸顶、面板级保存条必须吸底：滚到底标题/退出/保存设置仍在裁剪框内', () => {
  const header = /\.fsx-header\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.ok(header !== '', '必须抓到 .fsx-header 规则，否则下面四条是空判');
  assert.match(header, /position:sticky/, '头部必须 sticky');
  assert.match(header, /top:0/, 'sticky 必须贴住滚动容器上边缘（滚到底 getBoundingClientRect().top === 0）');
  assert.match(header, /z-index:3/, '头部必须压在被它盖住的卡片之上');
  assert.match(header, /background:var\(--fsx-bg\)/, '头部必须有不透明背景，否则卡片从底下穿过时糊成一团');
  assert.match(header, /flex-wrap:wrap/, 'sticky 后 header 仍必须允许换行');
  const bar = /#dsh-force-subagent>\.fsx-savebar\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.ok(bar !== '', '面板直接子级的保存条必须单独定义，否则卡片内那条 savebar 也会被一起吸底、两条叠在一起');
  assert.match(bar, /position:sticky/, '保存条必须吸底，让保存设置在任意滚动位置都可见');
  assert.match(bar, /bottom:0/, '保存条必须贴滚动容器下边缘');
  assert.match(bar, /background:var\(--fsx-bg\)/, '吸底的保存条必须有不透明背景');
  const baseBar = /\.fsx-savebar\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.ok(baseBar.includes('display:flex'), '必须抓到基线 .fsx-savebar 规则本身');
  assert.doesNotMatch(baseBar, /position:sticky/, 'sticky 只能加在面板直接子级那条，不得污染卡片内的那条');
});

test('卡标题不得逐字断行：卡头整块换行、标题整词保宽、不自我压缩', () => {
  const head = /\.fsx-card-head\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.ok(head !== '', '必须抓到 .fsx-card-head 规则，否则下面三条是空判');
  assert.match(head, /flex-wrap:wrap/, '卡头必须允许整块换行，而不是把标题挤到一字一行');
  assert.match(head, /gap:4px 12px/, '卡头行间距小于列间距');
  const title = /\.fsx-card-title\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.ok(title !== '', '必须抓到 .fsx-card-title 规则');
  assert.match(title, /word-break:keep-all/, '中日韩文本默认在任意字间断行，标题必须 keep-all 才能保持整词');
  assert.doesNotMatch(title, /min-width:0/, 'min-width:0 会让标题被 flex 压缩到单字宽（375 下 24x72 的成因）');
  assert.doesNotMatch(title, /white-space:nowrap/, '标题不得 nowrap 横向撑破卡片');
});

test('卡片不得被栅格拉成等高空高；卡片/头部/保存条的文字落在同一条内容基线上', () => {
  const cards = /\.fsx-cards\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.match(cards, /align-items:start/, '栅格不得把每张卡拉到整行最高——固定卡高不吸收内容，只制造底部空档');
  assert.match(CODE, /#dsh-force-subagent\{[^}]*display:flex;flex-direction:column/, '面板必须纵向 flex，卡区才谈得上吸收剩余高度');
  assert.match(cards, /flex:1 1 auto/, '卡区必须吸收面板剩余高度');
  assert.match(cards, /align-content:space-evenly/, '多余高度均匀分配到卡片上/行/下，而不是堆在页面底部（1920 底部空 278 的成因）');
  assert.match(cards, /margin:0 calc\(var\(--fsx-bleed\) \* -1\)/, '卡片向留白方向外扩 bleed，卡内文字才能与面板内容基线对齐');
  assert.match(CODE, /--fsx-bleed:17px/, 'bleed 必须等于卡内边距 16 + 卡描边 1');
  assert.match(CODE, /--fsx-pad:24px/, '面板内边距必须走同一令牌，头部才能按同样的距离外扩');
  const header = /\.fsx-header\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  const bar = /#dsh-force-subagent>\.fsx-savebar\{([^}]*)\}/.exec(CODE)?.[1] ?? '';
  assert.match(header, /padding:var\(--fsx-pad\) var\(--fsx-bleed\)/, '头部外扩后必须用同样的 padding 把文字送回基线');
  assert.match(bar, /padding:12px var\(--fsx-bleed\)/, '保存条同理，不得比卡内文字缩进 17px');
});

test('字阶分三级：11 辅助 / 13 正文 / 20 标题，卡标题 14 与 label 12 区分，不再只靠字重', () => {
  const sizes = {
    eyebrow: /\.fsx-eyebrow\{[^}]*font-size:(\d+)px/,
    title: /\.fsx-title\{[^}]*font-size:(\d+)px/,
    subtitle: /\.fsx-subtitle\{[^}]*font-size:(\d+)px/,
    cardTitle: /\.fsx-card-title\{[^}]*font-size:(\d+)px/,
    label: /\.fsx-label\{[^}]*font-size:(\d+)px/,
    hint: /\.fsx-hint\{[^}]*font-size:(\d+)px/,
    desc: /\.fsx-card-desc\{[^}]*font-size:(\d+)px/,
  };
  const got = {};
  for (const [name, re] of Object.entries(sizes)) {
    const hit = re.exec(CODE)?.[1];
    assert.ok(hit !== undefined, `必须抓到 ${name} 的字号声明`);
    got[name] = Number(hit);
  }
  assert.equal(got.title, 20, '主标题 20');
  assert.equal(got.cardTitle, 14, '卡标题 14，必须高于正文');
  assert.equal(got.subtitle, 13, '副标题走正文级 13');
  assert.equal(got.label, 12, 'label 12，必须与卡标题 14 区分');
  assert.equal(got.hint, 11, '辅助说明 11');
  assert.equal(got.desc, 11, '卡内说明同属辅助级 11');
  assert.equal(got.eyebrow, 11, '眉标 11');
  const distinct = new Set(Object.values(got));
  assert.ok(distinct.size >= 4, '同一页面上至少要有 4 个可区分的字号，不能只靠字重：' + [...distinct].join('/'));
});

test('buildAllWorkspacesMutation：入参一字不改，返回既有键∪枚举键，只替换 member/subagent/reviewer 并保留条目上的其它字段', () => {
  const { __test } = loadPlugin();
  const current = {
    '/a': { member: { provider: 'old', model: 'old' }, subagent: { provider: 'old', model: 'old' }, reviewer: { provider: 'old', model: 'old' }, extra: 'keep-a' },
    '/b': { member: { provider: 'x', model: 'y' }, note: 'keep-b' },
    '/only-config': { member: { provider: 'z', model: 'w' }, note: 'legacy' },
  };
  const snapshot = JSON.parse(JSON.stringify(current));
  const items = [
    { path: '/a', workspaceId: 'w1' },
    { path: '/c' },
    { path: '', workspaceId: 'w3' },
  ];
  const draft = {
    memberProvider: 'alpha', memberModel: 'alpha-fast',
    subagentProvider: 'beta', subagentModel: 'beta-slow',
    reviewerProvider: 'gamma', reviewerModel: 'gamma-strong',
  };

  const next = __test.buildAllWorkspacesMutation(current, items, draft);

  assert.notEqual(next, current, '必须返回新表，不能就地改宿主快照');
  assert.notEqual(next['/a'], current['/a'], '被广播的条目必须是新对象，否则面板仍在读的快照会被改写');
  assert.deepEqual(current, snapshot, '入参必须一字未改');

  assert.deepEqual(Object.keys(next).sort(), ['/a', '/b', '/c', '/only-config', 'w3'],
    '必须写「既有键 ∪ 枚举键」：既不被当前选中的工作区限死，也不丢配置里已有的其它键');

  const ROUTE_MEMBER = { provider: 'alpha', model: 'alpha-fast' };
  const ROUTE_SUBAGENT = { provider: 'beta', model: 'beta-slow' };
  const ROUTE_REVIEWER = { provider: 'gamma', model: 'gamma-strong' };
  assert.deepEqual(next['/a'], { member: ROUTE_MEMBER, subagent: ROUTE_SUBAGENT, reviewer: ROUTE_REVIEWER, extra: 'keep-a' },
    '已存在的条目只能换掉三条路由，未知字段必须原样留着');
  assert.deepEqual(next['/c'], { member: ROUTE_MEMBER, subagent: ROUTE_SUBAGENT, reviewer: ROUTE_REVIEWER }, '没配置过的枚举工作区必须被新建出来');
  assert.deepEqual(next['w3'], { member: ROUTE_MEMBER, subagent: ROUTE_SUBAGENT, reviewer: ROUTE_REVIEWER },
    'path 为空的条目按 workspaceId 兜底成键（与 workspaceKeyOf 同语义）');
  assert.deepEqual(next['/b'], current['/b'], '没被枚举到的既有条目不得被动过');
  assert.deepEqual(next['/only-config'], current['/only-config'], '只存在于配置里的工作区不得被广播抹掉');
});

test('buildAllWorkspacesMutation：缺失字段补全成完整路由、空 draft 清成继承默认、items 空或非数组时不新增任何工作区', () => {
  const { __test } = loadPlugin();

  const partial = __test.buildAllWorkspacesMutation(
    { '/a': { member: { provider: 'keep', model: 'keep' } } },
    [{ path: '/a' }],
    { memberProvider: 'alpha', memberModel: 'alpha-fast', reviewerProvider: 'gamma' },
  );
  assert.deepEqual(partial['/a'], {
    member: { provider: 'alpha', model: 'alpha-fast' },
    subagent: { provider: '', model: '' },
    reviewer: { provider: 'gamma', model: '' },
  }, '条目缺 subagent/reviewer、draft 缺字段时必须补成完整路由对象，不能留 undefined（provider 有值而 model 空是 draftIsValid 的事，这里只保结构）');

  const cleared = __test.buildAllWorkspacesMutation(
    { '/a': { member: { provider: 'old', model: 'old' }, subagent: { provider: 'old', model: 'old' }, reviewer: { provider: 'old', model: 'old' } } },
    [{ path: '/a' }],
    {},
  );
  assert.deepEqual(cleared['/a'], { member: { provider: '', model: '' }, subagent: { provider: '', model: '' }, reviewer: { provider: '', model: '' } },
    '空 draft 必须把三条路由都显式写成继承默认，而不是残留旧值');

  const current = { '/a': { member: { provider: 'x', model: 'y' } } };
  for (const items of [[], undefined, null, 'nope', [null, {}, { workspaceId: '' }]]) {
    const next = __test.buildAllWorkspacesMutation(current, items, { memberProvider: 'a', memberModel: 'b' });
    assert.deepEqual(Object.keys(next).sort(), ['/a'], '枚举不到任何键时不得新增工作区，也不得抛错');
    assert.equal(next['/a'], current['/a'], '没被枚举到的条目必须原样保留（同一个引用即可，别做无用深拷贝）');
  }
  for (const draft of [undefined, null]) {
    const next = __test.buildAllWorkspacesMutation(current, [{ path: '/a' }], draft);
    assert.deepEqual(next['/a'], { member: { provider: '', model: '' }, subagent: { provider: '', model: '' }, reviewer: { provider: '', model: '' } },
      'draft 是 null / undefined 时广播也必须写三条继承默认路由，不得抛错或留 undefined');
  }
});

test('enumerableWorkspaceKeys：按枚举顺序去重、path 优先 workspaceId 兜底、解析不出键的条目跳过', () => {
  const { __test } = loadPlugin();
  assert.deepEqual(__test.enumerableWorkspaceKeys([
    { path: '/b' },
    { path: '/a' },
    { path: '/b' },
    { workspaceId: 7 },
    { path: '', workspaceId: 'w9' },
    {},
    null,
    'not-an-object',
  ]), ['/b', '/a', '7', 'w9'], '顺序必须跟随枚举、重复键只留一次、坏条目只跳过不产出 undefined 键');
  assert.deepEqual(__test.enumerableWorkspaceKeys(undefined), [], '非数组必须安全返回空表');
  assert.deepEqual(__test.enumerableWorkspaceKeys([]), []);
});

test('buildModelOptions：无论 catalog、policy 白名单还是 current 兜底，都从 catalog.groups 关联 reasoning 元数据', () => {
  const { __test } = loadPlugin();
  const groups = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [{
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: {
          efforts: [
            { id: 'off', name: '关闭', description: '不启用推理' },
            { id: 'low', name: 'Low', description: '轻量推理' },
            { id: 'high', name: 'High', description: '深度推理' },
            { id: 'max', name: 'Max', description: '极限推理' },
          ],
          defaultEffort: 'high',
        },
      }],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
    },
  ];

  const catalogMode = __test.buildModelOptions({
    policy: { status: 'ready', value: { enabled: false, allowedModels: [] } },
    catalog: { status: 'ready', groups },
  });
  const ds = catalogMode.providers.find((g) => g.provider === 'deepseek').models[0];
  assert.equal(ds.reasoning.defaultEffort, 'high');
  assert.deepEqual(ds.reasoning.efforts.map((e) => e.id), ['off', 'low', 'high', 'max']);
  const gpt = catalogMode.providers.find((g) => g.provider === 'openai').models[0];
  assert.equal(gpt.reasoning, undefined);

  const policyMode = __test.buildModelOptions({
    policy: {
      status: 'ready',
      value: {
        enabled: true,
        allowedModels: [{ provider: 'deepseek', model: 'deepseek-reasoner' }],
      },
    },
    catalog: { status: 'ready', groups },
    current: { provider: 'openai', model: 'gpt-4o' },
  });
  assert.equal(policyMode.source, 'allowed');
  const policyDs = policyMode.providers.find((g) => g.provider === 'deepseek').models[0];
  assert.equal(policyDs.reasoning.defaultEffort, 'high');
  assert.equal(policyDs.reasoning.efforts.length, 4);
  const policyFallback = policyMode.providers.find((g) => g.provider === 'openai').models[0];
  assert.equal(policyFallback.reasoning, undefined);
});

test('buildEffortOptions：覆盖未选模型、不同模型菜单、不支持模型、目录未就绪与历史残留值兜底', () => {
  const { __test } = loadPlugin();
  const groups = [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [{
        id: 'deepseek-reasoner',
        name: 'DeepSeek Reasoner',
        reasoning: {
          efforts: [
            { id: 'off', name: 'Off' },
            { id: 'low', name: 'Low', description: '快速思考' },
            { id: 'high', name: 'High', description: '默认深度' },
            { id: 'max', name: 'Max' },
          ],
          defaultEffort: 'high',
        },
      }],
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      models: [
        {
          id: 'claude-sonnet-4-5',
          name: 'Claude Sonnet 4.5',
          reasoning: {
            efforts: [
              { id: 'off', name: 'Off' },
              { id: 'minimal', name: 'Minimal' },
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
            ],
          },
        },
        {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'medium', name: 'Medium' },
              { id: 'high', name: 'High' },
              { id: 'xhigh', name: 'XHigh' },
              { id: 'max', name: 'Max' },
            ],
          },
        },
      ],
    },
    {
      id: 'openai',
      name: 'OpenAI',
      models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
    },
  ];
  const options = __test.buildModelOptions({
    policy: { status: 'ready', value: { enabled: false, allowedModels: [] } },
    catalog: { status: 'ready', groups },
    current: { provider: 'legacy', model: 'legacy-m' },
  });

  // 1. 未选模型
  const unselected = __test.buildEffortOptions(options, '', '', '', 'ready');
  assert.equal(unselected.supported, false);
  assert.equal(unselected.disabled, true);
  assert.deepEqual(unselected.options, [{ value: '', label: '请先选择模型' }]);

  // 2. DeepSeek 4 档 + defaultEffort='high'
  const ds = __test.buildEffortOptions(options, 'deepseek', 'deepseek-reasoner', '', 'ready');
  assert.equal(ds.supported, true);
  assert.equal(ds.disabled, false);
  assert.equal(ds.options[0].value, '');
  assert.equal(ds.options[0].label, '模型默认（High）');
  assert.deepEqual(ds.options.slice(1).map((o) => o.value), ['off', 'low', 'high', 'max']);
  assert.equal(ds.options[2].description, '快速思考');

  // 3. Claude Sonnet 4.5（无 defaultEffort）
  const sonnet = __test.buildEffortOptions(options, 'anthropic', 'claude-sonnet-4-5', 'medium', 'ready');
  assert.equal(sonnet.supported, true);
  assert.equal(sonnet.disabled, false);
  assert.deepEqual(sonnet.options[0], { value: '', label: '模型默认' });
  assert.deepEqual(sonnet.options.slice(1).map((o) => o.value), ['off', 'minimal', 'low', 'medium', 'high']);

  // 4. Claude Opus 5.5 携带已保存但不属于其 efforts 的旧值 minimal
  const opusLegacy = __test.buildEffortOptions(options, 'anthropic', 'claude-opus-5-5', 'minimal', 'ready');
  assert.equal(opusLegacy.supported, true);
  assert.equal(opusLegacy.disabled, false);
  assert.deepEqual(opusLegacy.options[opusLegacy.options.length - 1], { value: 'minimal', label: 'minimal（当前配置）' });

  // 5. 不支持思考强度的模型（gpt-4o）
  const unsupportedClean = __test.buildEffortOptions(options, 'openai', 'gpt-4o', '', 'ready');
  assert.equal(unsupportedClean.supported, false);
  assert.equal(unsupportedClean.disabled, true);
  assert.deepEqual(unsupportedClean.options, [{ value: '', label: '不支持思考强度' }]);

  const unsupportedDirty = __test.buildEffortOptions(options, 'openai', 'gpt-4o', 'high', 'ready');
  assert.equal(unsupportedDirty.supported, false);
  assert.equal(unsupportedDirty.disabled, false);
  assert.deepEqual(unsupportedDirty.options, [
    { value: '', label: '不支持思考强度（清除）' },
    { value: 'high', label: 'high（当前配置，模型不支持）' },
  ]);

  // 6. 目录未就绪或模型仅在兜底中不在目录里
  const fallbackOnlyClean = __test.buildEffortOptions(options, 'legacy', 'legacy-m', '', 'ready');
  assert.equal(fallbackOnlyClean.supported, false);
  assert.equal(fallbackOnlyClean.disabled, true);
  assert.deepEqual(fallbackOnlyClean.options, [{ value: '', label: '模型默认' }]);

  const loadingClean = __test.buildEffortOptions(options, 'legacy', 'legacy-m', '', 'loading');
  assert.equal(loadingClean.disabled, true);
  assert.deepEqual(loadingClean.options, [{ value: '', label: '加载模型目录中…' }]);

  const errorDirty = __test.buildEffortOptions(options, 'legacy', 'legacy-m', 'max', 'error');
  assert.equal(errorDirty.supported, false);
  assert.equal(errorDirty.disabled, false);
  assert.deepEqual(errorDirty.options, [
    { value: '', label: '模型默认' },
    { value: 'max', label: 'max（当前配置）' },
  ]);
});

test('routeOf / routeText / buildWorkspacesMutation：正确写入、展示与清除 reasoningEffort', () => {
  const { __test } = loadPlugin();
  assert.deepEqual(__test.routeOf({ provider: 'dp', model: 'm1', reasoningEffort: 'high' }),
    { provider: 'dp', model: 'm1', reasoningEffort: 'high' });
  assert.deepEqual(__test.routeOf({ provider: 'dp', model: 'm1', reasoningEffort: '' }),
    { provider: 'dp', model: 'm1' });
  assert.deepEqual(__test.routeOf({ provider: '', model: '', reasoningEffort: 'high' }),
    { provider: '', model: '' });
  assert.equal(__test.routeText({ provider: 'dp', model: 'm1', reasoningEffort: 'max' }), 'dp / m1 (max)');
  assert.equal(__test.routeText({ provider: 'dp', model: 'm1' }), 'dp / m1');

  const current = {
    '/a': {
      member: { provider: 'dp', model: 'm1', reasoningEffort: 'high' },
      subagent: { provider: 'dp', model: 'm2', reasoningEffort: 'low' },
      reviewer: { provider: 'dp', model: 'm3', reasoningEffort: 'max' },
    },
  };
  const mutated = __test.buildWorkspacesMutation(current, '/a', {
    memberProvider: 'dp', memberModel: 'm1', memberEffort: '',
    subagentProvider: 'dp', subagentModel: 'm2', subagentEffort: 'xhigh',
    reviewerProvider: '', reviewerModel: '', reviewerEffort: '',
  });
  assert.deepEqual(mutated['/a'].member, { provider: 'dp', model: 'm1' });
  assert.equal('reasoningEffort' in mutated['/a'].member, false, '切回模型默认时必须清除 reasoningEffort 键');
  assert.deepEqual(mutated['/a'].subagent, { provider: 'dp', model: 'm2', reasoningEffort: 'xhigh' });
  assert.deepEqual(mutated['/a'].reviewer, { provider: '', model: '' });
});
