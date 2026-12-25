/**
 * dsh-force-subagent — 浏览器半边：按工作区保存的模型路由设置。
 *
 * 入口（会话内三处 + 侧栏常驻一处）：
 * - conversation.session.header.actions：非 blank 会话的会话头按钮；
 * - conversation.hero.options：新会话（blank）hero 区按钮（header chrome 被宿主隐藏时仍显示）；
 * - sidebar.workspaces.session.menu.item：会话行「…」菜单项；
 * - sidebar.panellist：左侧栏常驻入口（冷启动/无会话也能打开）。
 * 点击会话入口会切到 main 面板（key dsh-force-subagent），并绑定该会话所属工作区。
 *
 * sessionId → workspace：ctx.get('workspaces').list.getSnapshot().items 里找
 * sessionIds 含该 sessionId 的那条；没有绑定会话时面板显示工作区选择器。
 * 配置键 = workspace.path || String(workspaceId)，与 index.js 的 Config 契约一致。
 *
 * 模型下拉的数据源：
 * - 子代理允许模型策略（ctx.configForms.get('subagent-model-selection-settings')）；
 * - 宿主模型目录（DSH 0.3+：remote.models.catalog()；旧宿主：remote.session.modelCatalog()）。
 * 策略启用时以 allowedModels 为合法性围栏；否则使用模型目录；始终并入当前值。
 */
window.__ModuleLoader__.load({
  id: 'dsh-force-subagent',
  factory(require) {
    var module = { exports: {} };
    var React = require('react');
    var h = React.createElement;

    var ENTRY = 'dsh-force-subagent';
    var PANEL = 'dsh-force-subagent';
    var POLICY_NS = 'subagent-model-selection-settings';
    // rc.2 的成员容量与嵌套深度不在本插件命名空间：宿主旋钮在 `subagent` 服务条目（与 index.js CAPACITY_NS 同源）。
    var CAPACITY_NS = 'subagent';
    var CAPACITY_LIMIT_KEY = 'maxActiveSubagents';
    var CAPACITY_DEPTH_KEY = 'maxDepth';
    var STYLE_ID = 'dsh-force-subagent-style';

    // 当前绑定的 sessionId：两个会话入口共用，页面订阅它。
    var boundSessionId = null;
    var bindListeners = new Set();
    var warnedWorkspaceRead = false;

    function subscribeBind(listener) {
      bindListeners.add(listener);
      return function () { bindListeners.delete(listener); };
    }

    function bindSession(sessionId) {
      boundSessionId = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
      bindListeners.forEach(function (listener) { listener(); });
    }

    // ------------------------------------------------------------------
    // 纯逻辑（无副作用；module.exports.__test 暴露给 Node 测试）
    // ------------------------------------------------------------------

    function isObject(value) {
      return value !== null && typeof value === 'object';
    }

    function nonEmptyString(value) {
      return typeof value === 'string' && value.length > 0;
    }

    function routeOf(value) {
      var source = isObject(value) ? value : {};
      var provider = nonEmptyString(source.provider) ? source.provider : '';
      var model = nonEmptyString(source.model) ? source.model : '';
      var effort = nonEmptyString(source.reasoningEffort) ? source.reasoningEffort.trim() : '';
      if (provider !== '' && model !== '' && effort !== '') {
        return { provider: provider, model: model, reasoningEffort: effort };
      }
      return { provider: provider, model: model };
    }

    function routeText(route) {
      var source = routeOf(route);
      if (!source.provider) return '继承默认';
      var text = source.provider + ' / ' + source.model;
      return source.reasoningEffort ? text + ' (' + source.reasoningEffort + ')' : text;
    }

    /** 工作区配置键：优先绝对路径，注册 id 仅作兜底；与 index.js 的 workspaceKey 同语义。 */
    function workspaceKeyOf(item) {
      if (!isObject(item)) return undefined;
      if (nonEmptyString(item.path)) return item.path;
      if (item.workspaceId !== undefined && item.workspaceId !== null && String(item.workspaceId).length > 0) {
        return String(item.workspaceId);
      }
      return undefined;
    }

    function workspaceTitleOf(item) {
      if (!isObject(item)) return '未命名工作区';
      if (nonEmptyString(item.title)) return item.title;
      if (nonEmptyString(item.path)) return item.path;
      if (nonEmptyString(item.name)) return item.name;
      return workspaceKeyOf(item) || '未命名工作区';
    }

    /**
     * 读取工作区列表。服务故障返回 {items:[], error}，不得伪装成“没有工作区”；
     * 同一失败只 warn 一次，避免每次渲染刷屏。
     */
    function readWorkspaceState(ctx) {
      try {
        var service = ctx.get('workspaces');
        var list = service !== null && service !== undefined ? service.list : undefined;
        var snapshot = list !== null && list !== undefined && typeof list.getSnapshot === 'function'
          ? list.getSnapshot()
          : undefined;
        var items = snapshot !== null && snapshot !== undefined && Array.isArray(snapshot.items) ? snapshot.items : [];
        return {
          items: items.filter(function (item) { return workspaceKeyOf(item) !== undefined; }),
          error: '',
        };
      } catch (error) {
        var message = error instanceof Error ? error.message : String(error);
        if (!warnedWorkspaceRead) {
          warnedWorkspaceRead = true;
          try {
            if (ctx.logger !== undefined && ctx.logger !== null && typeof ctx.logger.warn === 'function') {
              ctx.logger.warn('[force-subagent] 读取工作区列表失败：' + message + '；面板显示不可用态。');
            }
          } catch (logError) {
            // 日志服务自身失败不能阻断面板；错误已经被 error 状态带出。
          }
        }
        return { items: [], error: message };
      }
    }

    function workspaceBySession(items, sessionId) {
      if (!Array.isArray(items) || !nonEmptyString(sessionId)) return null;
      for (var index = 0; index < items.length; index += 1) {
        var item = items[index];
        if (isObject(item) && Array.isArray(item.sessionIds) && item.sessionIds.indexOf(sessionId) >= 0) return item;
      }
      return null;
    }

    /**
     * 解析会话所属工作区，顺序：
     * 1) 直接命中 workspace.sessionIds；
     * 2) 沿 sessions.byId[id].parentId 上溯（≤8 层、防环）——宿主只登记顶层会话；
     * 3) 用 sessions.byId[id].cwd 匹配 workspace.path；
     * 4) 未注册目录用 cwd 本身当 key（与 index.js 同语义，按目录隔离）。
     * 任何一步失败都返回 null，由调用方要求用户显式选择，绝不默认落到第一个工作区。
     */
    function workspaceOf(ctx, sessionId, items) {
      if (!nonEmptyString(sessionId)) return null;
      var list = Array.isArray(items) ? items : [];
      var direct = workspaceBySession(list, sessionId);
      if (direct !== null) return direct;

      var sessions;
      try {
        sessions = ctx.get('sessions');
      } catch (error) {
        sessions = undefined;
      }
      if (sessions === undefined || sessions === null || sessions.list === undefined
        || typeof sessions.list.getSnapshot !== 'function') return null;
      var snapshot = sessions.list.getSnapshot();
      var byId = snapshot !== null && typeof snapshot === 'object'
        && snapshot.byId !== null && typeof snapshot.byId === 'object' ? snapshot.byId : {};

      var seen = {};
      seen[sessionId] = true;
      var cursor = byId[sessionId];
      var hops = 0;
      while (cursor !== undefined && cursor !== null && hops < 8) {
        var parentId = cursor.parentId;
        if (!nonEmptyString(parentId) || seen[parentId] === true) break;
        seen[parentId] = true;
        hops += 1;
        var hit = workspaceBySession(list, parentId);
        if (hit !== null) return hit;
        cursor = byId[parentId];
      }

      var self = byId[sessionId];
      var cwd = isObject(self) && nonEmptyString(self.cwd) ? self.cwd : '';
      if (cwd.length > 0) {
        for (var index = 0; index < list.length; index += 1) {
          if (isObject(list[index]) && list[index].path === cwd) return list[index];
        }
        return { path: cwd, title: '', workspaceId: '' };
      }
      return null;
    }

    function workspacesRecordOf(value) {
      var source = isObject(value) ? value : {};
      return isObject(source.workspaces) ? source.workspaces : {};
    }

    function routeAt(workspaces, key, kind) {
      var record = isObject(workspaces) && nonEmptyString(key) ? workspaces[key] : undefined;
      return routeOf(isObject(record) ? record[kind] : undefined);
    }

    function buildDraft(workspaces, key) {
      var member = routeAt(workspaces, key, 'member');
      var subagent = routeAt(workspaces, key, 'subagent');
      var reviewer = routeAt(workspaces, key, 'reviewer');
      return {
        memberProvider: member.provider,
        memberModel: member.model,
        memberEffort: nonEmptyString(member.reasoningEffort) ? member.reasoningEffort : '',
        subagentProvider: subagent.provider,
        subagentModel: subagent.model,
        subagentEffort: nonEmptyString(subagent.reasoningEffort) ? subagent.reasoningEffort : '',
        reviewerProvider: reviewer.provider,
        reviewerModel: reviewer.model,
        reviewerEffort: nonEmptyString(reviewer.reasoningEffort) ? reviewer.reasoningEffort : '',
      };
    }

    /** 返回一份新的 workspaces 字典，不修改入参；保留其它工作区与条目上的其它字段。 */
    function buildWorkspacesMutation(currentWorkspaces, key, draft) {
      var next = {};
      var source = isObject(currentWorkspaces) ? currentWorkspaces : {};
      Object.keys(source).forEach(function (name) { next[name] = source[name]; });
      if (!nonEmptyString(key)) return next;
      var existing = isObject(source[key]) ? source[key] : {};
      var record = {};
      Object.keys(existing).forEach(function (name) { record[name] = existing[name]; });
      record.member = routeOf(draft && {
        provider: draft.memberProvider, model: draft.memberModel, reasoningEffort: draft.memberEffort,
      });
      record.subagent = routeOf(draft && {
        provider: draft.subagentProvider, model: draft.subagentModel, reasoningEffort: draft.subagentEffort,
      });
      record.reviewer = routeOf(draft && {
        provider: draft.reviewerProvider, model: draft.reviewerModel, reasoningEffort: draft.reviewerEffort,
      });
      next[key] = record;
      return next;
    }

    /** 可写入的工作区键：按枚举顺序去重；解析不出键的条目直接跳过，绝不默认落到某个工作区。 */
    function enumerableWorkspaceKeys(items) {
      var list = Array.isArray(items) ? items : [];
      var keys = [];
      list.forEach(function (item) {
        var key = workspaceKeyOf(item);
        if (key !== undefined && keys.indexOf(key) < 0) keys.push(key);
      });
      return keys;
    }

    /**
     * 「保存设置到所有工作区」的 workspaces 字典，与 buildWorkspacesMutation 同构：
     * 整表浅拷贝（不修改入参），既有条目与条目上的其它字段原样保留；
     * 再把当前 draft 的 member / subagent / reviewer 路由广播到枚举出的每个工作区键，
     * 返回「既有键 ∪ 枚举键」的并集。
     */
    function buildAllWorkspacesMutation(currentWorkspaces, items, draft) {
      var source = isObject(currentWorkspaces) ? currentWorkspaces : {};
      var next = {};
      Object.keys(source).forEach(function (name) { next[name] = source[name]; });
      var memberInput = draft && {
        provider: draft.memberProvider, model: draft.memberModel, reasoningEffort: draft.memberEffort,
      };
      var subagentInput = draft && {
        provider: draft.subagentProvider, model: draft.subagentModel, reasoningEffort: draft.subagentEffort,
      };
      var reviewerInput = draft && {
        provider: draft.reviewerProvider, model: draft.reviewerModel, reasoningEffort: draft.reviewerEffort,
      };
      enumerableWorkspaceKeys(items).forEach(function (key) {
        var existing = isObject(source[key]) ? source[key] : {};
        var record = {};
        Object.keys(existing).forEach(function (name) { record[name] = existing[name]; });
        record.member = routeOf(memberInput);
        record.subagent = routeOf(subagentInput);
        record.reviewer = routeOf(reviewerInput);
        next[key] = record;
      });
      return next;
    }

    /** 宿主没有声明 mode 时的取值；与插件侧 DEFAULT_CONFIG.mode 同值，面板里所有 mode 兜底只认这一个来源。 */
    var DEFAULT_MODE = 'nested';

    /**
     * 从宿主配置读全局字段（enabled / mode）的真值：enabled 只认严格 true；
     * mode 与插件侧 normalizeMode 同口径——只有 'flat' / 'nested' 是有效取值，缺失或非法一律 DEFAULT_MODE。
     * 面板的显示初值、同步兜底、未同步时的写入兜底都只经这一个来源，绝不凭空造默认值。
     */
    function hostGlobalsOf(value) {
      var source = isObject(value) ? value : {};
      return {
        enabled: source.enabled === true,
        mode: source.mode === 'flat' || source.mode === 'nested' ? source.mode : DEFAULT_MODE,
      };
    }

    /** 保存载荷：enabled / workspaces 两个必发 set op，加 mode 这个可选 set op（仅取 nested|flat，未提供则不写该字段）。revision 围栏由调用方 form.mutate(ops, revision) 传入。 */
    function buildSaveOperations(currentWorkspaces, key, draft, enabled, mode) {
      var operations = [
        { op: 'set', path: ['enabled'], value: enabled === true },
        { op: 'set', path: ['workspaces'], value: buildWorkspacesMutation(currentWorkspaces, key, draft) },
      ];
      if (mode === 'nested' || mode === 'flat') operations.push({ op: 'set', path: ['mode'], value: mode });
      return operations;
    }

    /** 三组模型路由的字段表：卡片、校验与禁用提示都只认这一张表，新增一组路由不会漏掉校验。 */
    var ROUTE_GROUPS = [
      { providerField: 'memberProvider', modelField: 'memberModel', effortField: 'memberEffort', label: '成员模型' },
      { providerField: 'subagentProvider', modelField: 'subagentModel', effortField: 'subagentEffort', label: '子代理模型' },
      { providerField: 'reviewerProvider', modelField: 'reviewerModel', effortField: 'reviewerEffort', label: '审查代码模型' },
    ];

    /** 单组路由的合法性口径：provider 与 model 必须「都为空」或「都非空」。 */
    function routePairValid(provider, model) {
      var hasProvider = nonEmptyString(provider) ? provider : '';
      var hasModel = nonEmptyString(model) ? model : '';
      return (hasProvider === '' && hasModel === '') || (hasProvider !== '' && hasModel !== '');
    }

    /**
     * 第一组「provider 与 model 不成对」的路由卡名；全合法返回 ''。
     * 提示必须点名是哪张卡：三张卡共用一句不带主语的「需成对选择」会把用户支到别的路由上去改。
     * 空值口径与 routeOf / buildWorkspacesMutation 一致：draft 不是对象（null / undefined / 字符串之类）
     * 一律视为「三组路由都继承默认」= 合法，返回 ''，不谎报卡名、也不抛 TypeError。
     */
    function invalidRouteLabel(draft) {
      var source = isObject(draft) ? draft : {};
      var found = '';
      ROUTE_GROUPS.forEach(function (group) {
        if (found !== '') return;
        if (!routePairValid(source[group.providerField], source[group.modelField])) found = group.label;
      });
      return found;
    }

    /**
     * draft 是否可提交。语义完全由 invalidRouteLabel 决定，空值语义也随之确定：
     * 非对象（null / undefined / 非对象标量）→ 视为全继承默认 → 合法 → true。
     * 面板的两个调用点（保存前的 invalidGroup 提示、保存前的 draftIsValid 拦截）拿到的 draft
     * 来自 React state（初始即六字段对象，且只会被 buildDraft 替换），所以这条防御不改变线上路径，
     * 只是把「缺空值防御」从测试里记录的缺陷变成真正的防御。
     */
    function draftIsValid(draft) {
      return invalidRouteLabel(draft) === '';
    }

    /** 成员容量护栏，与宿主侧 index.js `MAX_CAPACITY_LIMIT` 对齐（真正的执行上限由宿主 subagent 服务持有）。 */
    var MEMBER_LIMIT_MAX = 100000;

    /** 成员容量校验：只接受 1..MEMBER_LIMIT_MAX 的十进制正整数，其它一律就地拒绝并说明收到了什么。 */
    function parseMemberLimit(value) {
      var raw = typeof value === 'number' ? String(value)
        : typeof value === 'string' ? value.trim() : '';
      if (!/^\d+$/.test(raw)) {
        return {
          ok: false,
          error: '成员容量必须是 1–' + MEMBER_LIMIT_MAX + ' 的正整数（收到“' + (raw === '' ? '空' : raw) + '”）。',
        };
      }
      var numeric = Number(raw);
      if (numeric < 1 || numeric > MEMBER_LIMIT_MAX) {
        return { ok: false, error: '成员容量必须在 1–' + MEMBER_LIMIT_MAX + ' 之间（收到 ' + raw + '）。' };
      }
      return { ok: true, limit: numeric };
    }

    /**
     * 把 `subagent` 命名空间快照映射为面板文案（纯函数，暴露给测试）。
     * 只报宿主当前值：快照没就绪或没有该字段就返回 null，由卡片显示「尚未从宿主读取」，不用默认值冒充当前值。
     */
    function capacityStatusText(snapshot) {
      if (!isObject(snapshot) || snapshot.status !== 'ready' || !isObject(snapshot.value)) return null;
      var limit = snapshot.value[CAPACITY_LIMIT_KEY];
      if (typeof limit !== 'number' || !isFinite(limit)) return null;
      var depth = snapshot.value[CAPACITY_DEPTH_KEY];
      var depthText = typeof depth === 'number' && isFinite(depth) ? '，嵌套深度上限 ' + depth : '';
      return { tone: 'ok', text: '当前 ' + limit + depthText + '（来源：' + CAPACITY_NS + ' 服务，写入即持久化并即时生效）。' };
    }

    /** 从 `subagent` 命名空间快照里取出容量与深度的当前值；读不到为 null。 */
    function parseCapacitySnapshot(snapshot) {
      if (!isObject(snapshot) || snapshot.status !== 'ready' || !isObject(snapshot.value)) {
        return { limit: null, depth: null };
      }
      var limit = snapshot.value[CAPACITY_LIMIT_KEY];
      var depth = snapshot.value[CAPACITY_DEPTH_KEY];
      return {
        limit: typeof limit === 'number' && isFinite(limit) ? limit : null,
        depth: typeof depth === 'number' && isFinite(depth) ? depth : null,
      };
    }

    /** 嵌套深度校验：只接受 0..MEMBER_LIMIT_MAX 的十进制整数；nested 模式需要 ≥ 2 才能让成员再派子代理。 */
    function parseDepthLimit(value) {
      var raw = typeof value === 'string' ? value.trim() : String(value === null || value === undefined ? '' : value);
      if (raw === '') return { ok: false, error: '嵌套深度必须是 0–' + MEMBER_LIMIT_MAX + ' 的整数（收到空值）。' };
      if (!/^\+?\d+$/.test(raw)) {
        return { ok: false, error: '嵌套深度必须是 0–' + MEMBER_LIMIT_MAX + ' 的整数（收到“' + raw + '”）。' };
      }
      var numeric = Number(raw);
      if (numeric < 0 || numeric > MEMBER_LIMIT_MAX) {
        return { ok: false, error: '嵌套深度必须在 0–' + MEMBER_LIMIT_MAX + ' 之间（收到 ' + raw + '）。' };
      }
      return { ok: true, depth: numeric };
    }

    function policyRoutes(snapshot) {
      if (!isObject(snapshot) || snapshot.status !== 'ready' || !isObject(snapshot.value)) {
        return { active: false, routes: [] };
      }
      var enabled = snapshot.value.enabled === true;
      var list = Array.isArray(snapshot.value.allowedModels) ? snapshot.value.allowedModels : [];
      var routes = [];
      list.forEach(function (entry) {
        var route = routeOf(entry);
        if (route.provider && route.model) routes.push(route);
      });
      return { active: enabled, routes: routes };
    }

    /**
     * 把 `current` 归一成「当前路由列表」：既接受单个 { provider, model }（旧签名），
     * 也接受一组当前路由（成员 / 子代理 / 审查各一条，或再加 inherited）。
     * 非对象与全空条目被丢掉，绝不产出 provider 为空的候选组。
     */
    function routesOf(value) {
      var list = Array.isArray(value) ? value : [value];
      var routes = [];
      list.forEach(function (entry) {
        var route = routeOf(entry);
        if (route.provider === '' && route.model === '') return;
        routes.push(route);
      });
      return routes;
    }

    function normalizeReasoning(raw) {
      if (!isObject(raw) || !Array.isArray(raw.efforts)) return undefined;
      var efforts = [];
      raw.efforts.forEach(function (item) {
        if (!isObject(item) || !nonEmptyString(item.id)) return;
        var id = item.id.trim();
        var effort = {
          id: id,
          name: nonEmptyString(item.name) ? item.name.trim() : id,
        };
        if (nonEmptyString(item.description)) effort.description = item.description.trim();
        efforts.push(effort);
      });
      if (efforts.length === 0) return undefined;
      var result = { efforts: efforts };
      if (nonEmptyString(raw.defaultEffort)) result.defaultEffort = raw.defaultEffort.trim();
      return result;
    }

    /**
     * 合并允许模型策略与模型目录，产出下拉选项。
     * input: { policy, catalog, current }（`current` 可为单个路由或路由数组；另有可选 `currents` 数组）
     * 返回: { status, source, providers:[{provider,label,models:[{model,label,reasoning?}]}] }
     */
    function buildModelOptions(input) {
      var source = isObject(input) ? input : {};
      var policy = isObject(source.policy) ? source.policy : null;
      var catalog = isObject(source.catalog) ? source.catalog : null;
      var currents = routesOf(source.current).concat(routesOf(source.currents));
      var groups = [];
      var byId = Object.create(null);
      var status = 'ready';
      var origin = 'current';
      var catalogIndex = Object.create(null);

      if (catalog !== null && Array.isArray(catalog.groups)) {
        catalog.groups.forEach(function (group) {
          var sourceGroup = isObject(group) ? group : {};
          var provider = nonEmptyString(sourceGroup.id) ? sourceGroup.id : '';
          if (provider === '') return;
          var models = Array.isArray(sourceGroup.models) ? sourceGroup.models : [];
          var byModel = catalogIndex[provider] || Object.create(null);
          catalogIndex[provider] = byModel;
          models.forEach(function (model) {
            var sourceModel = isObject(model) ? model : {};
            var id = nonEmptyString(sourceModel.id) ? sourceModel.id : '';
            if (id === '') return;
            byModel[id] = {
              label: nonEmptyString(sourceModel.name) ? sourceModel.name : id,
              reasoning: normalizeReasoning(sourceModel.reasoning),
            };
          });
        });
      }

      function add(provider, model, providerLabel, modelLabel, explicitReasoning) {
        if (!nonEmptyString(provider)) return;
        var group = byId[provider];
        if (group === undefined) {
          group = { provider: provider, label: providerLabel || provider, models: [], seen: Object.create(null) };
          byId[provider] = group;
          groups.push(group);
        }
        if (!nonEmptyString(model)) return;
        var catInfo = catalogIndex[provider] ? catalogIndex[provider][model] : undefined;
        var reasoning = explicitReasoning !== undefined ? explicitReasoning : (catInfo ? catInfo.reasoning : undefined);
        if (group.seen[model] !== undefined) {
          if (modelLabel && group.seen[model].label === group.seen[model].model) group.seen[model].label = modelLabel;
          if (group.seen[model].reasoning === undefined && reasoning !== undefined) group.seen[model].reasoning = reasoning;
          if (catInfo !== undefined && group.seen[model].__inCatalog === false) {
            Object.defineProperty(group.seen[model], '__inCatalog', { value: true, enumerable: false, configurable: true });
          }
          return;
        }
        var entry = { model: model, label: modelLabel || model };
        if (reasoning !== undefined) entry.reasoning = reasoning;
        if (catInfo === undefined) {
          Object.defineProperty(entry, '__inCatalog', { value: false, enumerable: false, configurable: true });
        }
        group.seen[model] = entry;
        group.models.push(entry);
      }

      var allowed = policyRoutes(policy);
      if (allowed.active) {
        origin = 'allowed';
        if (allowed.routes.length === 0) status = 'policy-empty';
        allowed.routes.forEach(function (route) { add(route.provider, route.model); });
      } else if (catalog !== null && catalog.status === 'ready'
        && Array.isArray(catalog.groups) && catalog.groups.length > 0) {
        origin = 'catalog';
        catalog.groups.forEach(function (group) {
          var sourceGroup = isObject(group) ? group : {};
          var provider = nonEmptyString(sourceGroup.id) ? sourceGroup.id : '';
          var providerLabel = nonEmptyString(sourceGroup.name) ? sourceGroup.name : provider;
          var models = Array.isArray(sourceGroup.models) ? sourceGroup.models : [];
          models.forEach(function (model) {
            var sourceModel = isObject(model) ? model : {};
            var id = nonEmptyString(sourceModel.id) ? sourceModel.id : '';
            var name = nonEmptyString(sourceModel.name) ? sourceModel.name : id;
            add(provider, id, providerLabel, name, normalizeReasoning(sourceModel.reasoning));
          });
        });
      } else if (catalog !== null && catalog.status === 'loading') {
        status = 'loading';
      } else if (catalog !== null && catalog.status === 'error') {
        status = 'error';
      }

      currents.forEach(function (current) {
        if (current.provider) add(current.provider, current.model);
      });

      if (groups.length === 0 && status === 'ready') status = 'empty';

      groups.sort(function (a, b) { return a.label < b.label ? -1 : a.label > b.label ? 1 : 0; });
      groups.forEach(function (group) {
        group.models.sort(function (a, b) { return a.label < b.label ? -1 : a.label > b.label ? 1 : 0; });
      });

      return { status: status, source: origin, providers: groups };
    }

    function providerGroupOf(options, provider) {
      if (!isObject(options) || !Array.isArray(options.providers)) return null;
      for (var index = 0; index < options.providers.length; index += 1) {
        if (options.providers[index].provider === provider) return options.providers[index];
      }
      return null;
    }

    function modelEntryOf(options, provider, model) {
      if (!nonEmptyString(provider) || !nonEmptyString(model)) return null;
      var group = providerGroupOf(options, provider);
      if (group === null || !Array.isArray(group.models)) return null;
      for (var index = 0; index < group.models.length; index += 1) {
        if (group.models[index].model === model) return group.models[index];
      }
      return null;
    }

    /**
     * 按当前选中的 (provider, model) 与模型目录状态构建思考强度下拉选项。
     * 返回: { supported: boolean, disabled: boolean, options: Array<{ value, label, description? }> }
     */
    function buildEffortOptions(options, provider, model, currentEffort, catalogStatus) {
      var selectedProvider = nonEmptyString(provider) ? provider : '';
      var selectedModel = nonEmptyString(model) ? model : '';
      var effort = nonEmptyString(currentEffort) ? currentEffort.trim() : '';
      var effectiveCatalogStatus = nonEmptyString(catalogStatus)
        ? catalogStatus
        : (isObject(options) && nonEmptyString(options.status) ? options.status : 'unavailable');

      if (selectedProvider === '' || selectedModel === '') {
        return {
          supported: false,
          disabled: true,
          options: [{ value: '', label: '请先选择模型' }],
        };
      }

      var entry = modelEntryOf(options, selectedProvider, selectedModel);
      var reasoning = entry !== null ? normalizeReasoning(entry.reasoning) : undefined;

      if (reasoning !== undefined) {
        var defaultId = nonEmptyString(reasoning.defaultEffort) ? reasoning.defaultEffort : '';
        var defaultLabel = defaultId;
        var hasCurrent = false;
        var effortChoices = [];

        reasoning.efforts.forEach(function (item) {
          if (defaultId !== '' && item.id === defaultId) defaultLabel = item.name;
          if (effort !== '' && item.id === effort) hasCurrent = true;
          var choice = { value: item.id, label: item.name };
          if (nonEmptyString(item.description)) choice.description = item.description;
          effortChoices.push(choice);
        });

        var list = [{
          value: '',
          label: defaultId !== '' ? '模型默认（' + defaultLabel + '）' : '模型默认',
        }].concat(effortChoices);

        if (effort !== '' && !hasCurrent) {
          list.push({ value: effort, label: effort + '（当前配置）' });
        }

        return {
          supported: true,
          disabled: false,
          options: list,
        };
      }

      if (effectiveCatalogStatus === 'ready' && entry !== null && entry.__inCatalog !== false) {
        if (effort !== '') {
          return {
            supported: false,
            disabled: false,
            options: [
              { value: '', label: '不支持思考强度（清除）' },
              { value: effort, label: effort + '（当前配置，模型不支持）' },
            ],
          };
        }
        return {
          supported: false,
          disabled: true,
          options: [{ value: '', label: '不支持思考强度' }],
        };
      }

      if (effort !== '') {
        return {
          supported: false,
          disabled: false,
          options: [
            { value: '', label: '模型默认' },
            { value: effort, label: effort + '（当前配置）' },
          ],
        };
      }

      return {
        supported: false,
        disabled: true,
        options: [{ value: '', label: effectiveCatalogStatus === 'loading' ? '加载模型目录中…' : '模型默认' }],
      };
    }

    // ------------------------------------------------------------------
    // dispatch_judgement 工具行（tool.call.toolview keyed 视图）纯模型
    // ------------------------------------------------------------------

    function judgementFirstLine(text) {
      var newline = text.indexOf('\n');
      return newline === -1 ? text : text.slice(0, newline);
    }

    function judgementStringField(source, key) {
      if (!isObject(source)) return '';
      var value = source[key];
      return typeof value === 'string' ? value.trim() : '';
    }

    /**
     * 从 argsRaw（可能是不完整的流式 JSON）或 args 对象里尽力提取
     * task_type / path / reason。JSON.parse 失败时用正则抢救已出现的字段，
     * 仍失败则返回 rawSummary（原始参数首行截断），不抛错。
     */
    function parseJudgementArgs(argsRaw, argsObject) {
      var fields = { taskType: '', path: '', reason: '', rawSummary: '' };
      if (nonEmptyString(argsRaw)) {
        fields.rawSummary = judgementFirstLine(argsRaw).slice(0, 80);
        var parsed = null;
        try {
          parsed = JSON.parse(argsRaw);
        } catch (parseError) {
          parsed = null;
        }
        if (isObject(parsed)) {
          fields.taskType = judgementStringField(parsed, 'task_type');
          fields.path = judgementStringField(parsed, 'path');
          fields.reason = judgementStringField(parsed, 'reason');
          return fields;
        }
        var keys = [['task_type', 'taskType'], ['path', 'path'], ['reason', 'reason']];
        for (var index = 0; index < keys.length; index += 1) {
          var match = new RegExp('"' + keys[index][0] + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"').exec(argsRaw);
          if (match !== null && match[1] !== '') fields[keys[index][1]] = match[1];
        }
        return fields;
      }
      if (typeof argsObject === 'string') return parseJudgementArgs(argsObject, null);
      if (isObject(argsObject)) {
        fields.taskType = judgementStringField(argsObject, 'task_type');
        fields.path = judgementStringField(argsObject, 'path');
        fields.reason = judgementStringField(argsObject, 'reason');
      }
      return fields;
    }

    /** 与 ui-skill SkillRow.resultText 同口径：只拼 {type:'text',text}，其余块 JSON 化。 */
    function judgementResultText(block) {
      if (!isObject(block) || !Array.isArray(block.content)) return null;
      var parts = [];
      for (var index = 0; index < block.content.length; index += 1) {
        var item = block.content[index];
        if (isObject(item) && item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
        else if (item !== null && item !== undefined) {
          try { parts.push(JSON.stringify(item, null, 2)); } catch (stringifyError) { parts.push(String(item)); }
        }
      }
      if (parts.length === 0 && isObject(block.error)) {
        var name = nonEmptyString(block.error.name) ? block.error.name : 'Error';
        var code = nonEmptyString(block.error.code) ? block.error.code : '';
        parts.push(code !== '' ? name + ': ' + code : name);
      }
      return parts.join('\n') || null;
    }

    /**
     * dispatch_judgement 工具行的纯解析模型；DispatchJudgementRow 与 __test 共用。
     * 入参可为 (phase, block)、{ phase, block } 或裸 block（按 content/kind 推断 result、
     * 按 argsRaw/args 推断 start、其余 preparing）；null/非对象一律按 preparing 的空模型返回。
     * 返回 { taskType, path, reason, output, state, summary, rawSummary }：
     * state ∈ preparing | running | ok | error | stopped；output 仅 result 阶段有值（否则 null）。
     */
    function judgementRowModel(input, phaseHint) {
      var phase = '';
      var block = null;
      if (typeof input === 'string' && isObject(phaseHint)) {
        phase = input;
        block = phaseHint;
      } else if (isObject(input) && isObject(input.block)) {
        phase = nonEmptyString(input.phase) ? input.phase : '';
        block = input.block;
      } else if (isObject(input)) {
        block = input;
      }
      if (phase === '') {
        if (isObject(block) && (Array.isArray(block.content) || 'kind' in block)) phase = 'result';
        else if (isObject(block) && ('argsRaw' in block || 'args' in block)) phase = 'start';
        else phase = 'preparing';
      }
      if (phase !== 'preparing' && phase !== 'start' && phase !== 'result') phase = 'preparing';
      if (!isObject(block)) block = {};

      var args = { taskType: '', path: '', reason: '', rawSummary: '' };
      if (phase === 'start') {
        args = parseJudgementArgs(
          nonEmptyString(block.argsRaw) ? block.argsRaw : undefined,
          block.args,
        );
        if (args.taskType === '' && args.path === '' && args.reason === '' && args.rawSummary === ''
          && isObject(block.call)) {
          args = parseJudgementArgs(nonEmptyString(block.call.argsRaw) ? block.call.argsRaw : undefined, block.call.args);
        }
      } else if (phase === 'result') {
        var callArgsRaw = isObject(block.call) && nonEmptyString(block.call.argsRaw) ? block.call.argsRaw : undefined;
        args = parseJudgementArgs(
          callArgsRaw !== undefined ? callArgsRaw : (nonEmptyString(block.argsRaw) ? block.argsRaw : undefined),
          isObject(block.call) ? block.call.args : block.args,
        );
      }

      var output = phase === 'result' ? judgementResultText(block) : null;
      var state = 'preparing';
      if (phase === 'start') state = 'running';
      else if (phase === 'result') {
        if (isObject(block.error) && block.error.code === 'interrupted') state = 'stopped';
        else if (block.isError === true || (isObject(block.error) && (nonEmptyString(block.error.name) || nonEmptyString(block.error.code) || nonEmptyString(block.error.message)))) state = 'error';
        else state = 'ok';
      }
      var summary;
      if (phase === 'preparing') summary = '判断中…';
      else if (nonEmptyString(args.path)) summary = args.path;
      else if (nonEmptyString(args.taskType)) summary = args.taskType;
      else if (nonEmptyString(args.rawSummary)) summary = args.rawSummary;
      else summary = 'Lead 先判断';
      return {
        taskType: args.taskType,
        path: args.path,
        reason: args.reason,
        output: output,
        state: state,
        summary: summary,
        rawSummary: args.rawSummary,
      };
    }

    // ------------------------------------------------------------------
    // 样式：一次注入、幂等、作用域限定 #dsh-force-subagent
    // ------------------------------------------------------------------

    var PANEL_CSS = [
      '#dsh-force-subagent{',
      '--fsx-bg:var(--dsw-alias-bg-base,#fff);',
      '--fsx-text:var(--dsw-alias-label-primary,#0f1115);',
      '--fsx-muted:var(--dsw-alias-label-secondary,#61666b);',
      '--fsx-faint:var(--dsw-alias-label-tertiary,#81858c);',
      '--fsx-hair:var(--dsw-alias-border-l2,rgba(0,0,0,.1));',
      '--fsx-card:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#fff));',
      '--fsx-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l4,rgba(0,0,0,.12)));',
      '--fsx-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));',
      '--fsx-accent:var(--dsw-alias-state-business-primary,#4176e6);',
      '--fsx-ok:var(--dsw-alias-state-success-primary,#22c55e);',
      '--fsx-warn:var(--dsw-alias-state-warn-primary,#f59e0b);',
      '--fsx-err:var(--dsw-alias-state-error-primary,#ec1313);',
      /* --fsx-pad 面板内边距；--fsx-bleed = 卡内边距 16 + 卡描边 1。
         卡片向留白方向外扩 --fsx-bleed，卡内文字与头部/保存条文字落在同一条基线。 */
      '--fsx-pad:24px;',
      '--fsx-bleed:17px;',
      'width:100%;max-width:640px;margin:0 auto;padding:0 var(--fsx-pad);container-type:inline-size;display:flex;flex-direction:column;',
      'color:var(--fsx-text);font-family:var(--dsw-font-family,system-ui,-apple-system,"Segoe UI",sans-serif);',
      'font-size:14px;line-height:22px;box-sizing:border-box;overflow-wrap:break-word;',
      'height:100%;min-height:0;max-height:100vh;overflow-y:auto;overscroll-behavior:contain;',
      'animation:fsx-rise var(--ds-transition-duration-slow,.3s) var(--ds-ease-in-out,ease) both;',
      '}',
      '#dsh-force-subagent *,#dsh-force-subagent *::before,#dsh-force-subagent *::after{box-sizing:border-box;}',
      '#dsh-force-subagent :focus-visible{outline:2px solid var(--fsx-accent);outline-offset:2px;}',
      /* 面板上下内边距为 0：顶部留白由吸顶头部自己的 padding 提供，sticky 才不会被
         containing block 夹在 padding 内侧（否则滚到底停在 y=24，头部上方漏出一条卡片穿过的缝）。 */
      '.fsx-header{position:sticky;top:0;z-index:3;display:flex;align-items:flex-start;flex-wrap:wrap;gap:10px 16px;margin:0 calc(var(--fsx-bleed) * -1) 12px;padding:var(--fsx-pad) var(--fsx-bleed) 12px;background:var(--fsx-bg);}',
      '.fsx-heading{display:flex;align-items:center;gap:12px;flex:1 1 auto;min-width:0;}',
      '.fsx-mark{width:40px;height:40px;border-radius:12px;display:inline-flex;align-items:center;justify-content:center;background:var(--fsx-hover);color:var(--fsx-text);flex:none;}',
      '.fsx-eyebrow{margin:0 0 2px;font-size:11px;line-height:14px;letter-spacing:.12em;font-weight:600;color:var(--fsx-faint);}',
      '.fsx-title{margin:0;font-size:20px;line-height:28px;font-weight:600;letter-spacing:-.2px;}',
      '.fsx-subtitle{margin:0 0 16px;color:var(--fsx-muted);font-size:13px;line-height:20px;}',
      '.fsx-chip{display:inline-flex;align-items:center;gap:7px;padding:5px 10px;border-radius:999px;background:var(--fsx-hover);font-size:12px;line-height:16px;font-weight:500;flex:0 1 auto;min-width:0;}',
      '.fsx-dot{width:7px;height:7px;border-radius:999px;background:var(--fsx-muted);}',
      '.fsx-chip--ok .fsx-dot{background:var(--fsx-ok);}',
      '.fsx-chip--warn .fsx-dot{background:var(--fsx-warn);}',
      '.fsx-chip--error .fsx-dot{background:var(--fsx-err);}',
      /* 卡片区吃掉面板剩余高度，多余空间均匀落到卡片上/行/下而不是堆成页面底部的大空档；
         align-items:start 保证每张卡只用自己的内容高度，栅格不再生成等高空卡。 */
      '.fsx-cards{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;align-items:start;align-content:space-evenly;flex:1 1 auto;margin:0 calc(var(--fsx-bleed) * -1);}',
      '.fsx-card{background:var(--fsx-card);border:1px solid var(--fsx-stroke);border-radius:var(--dsw-radius-md,12px);padding:16px;margin:0;box-shadow:var(--dsw-elevation-soft,0 1px 2px rgba(0,0,0,.04));transition:border-color 160ms var(--ds-ease-in-out,ease),box-shadow 160ms var(--ds-ease-in-out,ease);}',
      '.fsx-card:hover{border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.16));}',
      '.fsx-card-head{display:flex;align-items:baseline;justify-content:space-between;gap:4px 12px;flex-wrap:wrap;margin-bottom:10px;}',
      /* 卡标题 keep-all：中日韩文本默认可在任意字间断行，卡头 flex 挤压时标题会塌成一字一行；
         keep-all 关掉字间断行，标题保持整词宽度，放不下时整条说明换到下一行。 */
      '.fsx-card-title{font-size:14px;font-weight:600;line-height:20px;margin:0;flex:1 1 auto;word-break:keep-all;}',
      '.fsx-card-desc{font-size:11px;line-height:16px;color:var(--fsx-faint);margin:0;flex:0 1 auto;}',
      '.fsx-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;}',
      '.fsx-field{display:flex;flex-direction:column;gap:8px;min-width:0;}',
      '.fsx-label{font-size:12px;line-height:17px;font-weight:500;color:var(--fsx-muted);}',
      '.fsx-select{appearance:none;-webkit-appearance:none;width:100%;min-height:44px;padding:8px 34px 8px 12px;border:1px solid var(--fsx-hair);border-radius:var(--dsw-radius-sm,8px);background-color:var(--fsx-bg);color:var(--fsx-text);font:inherit;font-size:13px;line-height:20px;cursor:pointer;transition:border-color 160ms var(--ds-ease-in-out,ease),background 160ms var(--ds-ease-in-out,ease);background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2712%27 height=%278%27 viewBox=%270 0 12 8%27%3E%3Cpath d=%27M1 1.5 6 6.5l5-5%27 fill=%27none%27 stroke=%27%2381858c%27 stroke-width=%271.5%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E");background-repeat:no-repeat;background-position:right 12px center;}',
      '.fsx-select:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.16));}',
      'body[data-ds-dark-theme] #dsh-force-subagent .fsx-select{background-image:url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%2712%27 height=%278%27 viewBox=%270 0 12 8%27%3E%3Cpath d=%27M1 1.5 6 6.5l5-5%27 fill=%27none%27 stroke=%27%23cfd3d6%27 stroke-width=%271.5%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E");}',
      '.fsx-select:disabled{opacity:.55;cursor:not-allowed;}',
      '.fsx-input{width:100%;max-width:140px;min-height:44px;padding:8px 12px;border:1px solid var(--fsx-hair);border-radius:var(--dsw-radius-sm,8px);background-color:var(--fsx-bg);color:var(--fsx-text);font:inherit;font-size:13px;line-height:20px;transition:border-color 160ms var(--ds-ease-in-out,ease),background 160ms var(--ds-ease-in-out,ease);}',
      '.fsx-hint{margin:0;font-size:11px;line-height:16px;color:var(--fsx-faint);}',
      '.fsx-hint--error{color:var(--fsx-err);}',
      '.fsx-switch-row{display:flex;align-items:center;justify-content:space-between;gap:16px;}',
      '.fsx-switch-copy{display:flex;flex-direction:column;gap:3px;min-width:0;}',
      '.fsx-checkbox{width:18px;height:18px;accent-color:var(--fsx-accent);cursor:pointer;flex:none;}',
      '.fsx-savebar{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:16px;}',
      /* 面板直接子级的保存条吸底：滚到任何位置「保存设置」都在首屏内，同时收尾底部留白。 */
      '#dsh-force-subagent>.fsx-savebar{position:sticky;bottom:0;z-index:2;margin:16px calc(var(--fsx-bleed) * -1) 0;padding:12px var(--fsx-bleed) var(--fsx-pad);background:var(--fsx-bg);border-top:1px solid var(--fsx-hair);}',
      '.fsx-primary{min-height:44px;padding:0 18px;border:0;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-button-primary-fill,#0f1115);color:var(--dsw-alias-label-primary-foreground,#fff);font:inherit;font-size:13px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:8px;transition:background 160ms var(--ds-ease-in-out,ease),transform 120ms var(--ds-ease-in-out,ease),opacity 160ms;}',
      '.fsx-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#2a2a2e);}',
      '.fsx-primary:active:not(:disabled){transform:translateY(1px);}',
      '.fsx-primary:disabled{opacity:.45;cursor:not-allowed;}',
      /* 次要按钮与 .fsx-primary 同尺寸同手感，只换成面板已有的描边/卡片 token，不新增颜色字面量。 */
      '.fsx-secondary{min-height:44px;padding:0 18px;border:1px solid var(--fsx-stroke);border-radius:var(--dsw-radius-sm,8px);background:var(--fsx-card);color:var(--fsx-text);font:inherit;font-size:13px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:8px;transition:background 160ms var(--ds-ease-in-out,ease),border-color 160ms var(--ds-ease-in-out,ease),transform 120ms var(--ds-ease-in-out,ease),opacity 160ms;}',
      '.fsx-secondary:hover:not(:disabled){background:var(--fsx-hover);border-color:var(--fsx-accent);}',
      '.fsx-secondary:active:not(:disabled){transform:translateY(1px);}',
      '.fsx-secondary:disabled{opacity:.45;cursor:not-allowed;}',
      '.fsx-feedback{margin:0;font-size:12px;line-height:18px;}',
      '.fsx-feedback--ok{color:var(--fsx-muted);}',
      '.fsx-feedback--error{color:var(--fsx-err);}',
      '.fsx-spinner{width:12px;height:12px;border-radius:999px;border:2px solid currentColor;border-right-color:transparent;display:inline-block;animation:fsx-spin .8s linear infinite;}',
      '.fsx-banner{display:flex;gap:10px;align-items:flex-start;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);background:var(--fsx-hover);font-size:12px;line-height:18px;color:var(--fsx-muted);margin:0 0 12px;}',
      '.fsx-banner strong{color:var(--fsx-text);font-weight:600;}',
      '.fsx-link{background:none;border:0;padding:0;color:var(--fsx-accent);font:inherit;font-size:12px;cursor:pointer;text-decoration:underline;text-underline-offset:2px;}',
      '.fsx-exit{display:inline-flex;align-items:center;gap:6px;flex:none;min-height:32px;padding:0 10px;border:0.5px solid var(--fsx-hair);border-radius:8px;background:transparent;color:var(--fsx-muted);font:inherit;font-size:12px;line-height:20px;cursor:pointer;transition:background-color .18s var(--ds-ease-in-out,ease),border-color .18s var(--ds-ease-in-out,ease),color .18s var(--ds-ease-in-out,ease);}',
      '.fsx-exit:hover{background:var(--fsx-hover);border-color:var(--fsx-stroke);color:var(--fsx-text);}',
      '.fsx-exit:active{transform:translateY(.5px);}',
      '.fsx-exit svg{width:14px;height:14px;transition:transform .18s var(--ds-ease-in-out,ease);}',
      '.fsx-exit:hover svg{transform:translateX(-2px);}',
      '.fsx-empty{padding:18px;border:1px dashed var(--fsx-hair);border-radius:var(--dsw-radius-md,12px);text-align:center;color:var(--fsx-muted);font-size:13px;line-height:20px;}',
      '.fsx-skeleton{height:14px;border-radius:999px;background:var(--fsx-hover);animation:fsx-pulse 1.2s ease-in-out infinite;}',
      '@keyframes fsx-rise{from{opacity:0;transform:translateY(6px);}to{opacity:1;transform:none;}}',
      '@keyframes fsx-pulse{0%,100%{opacity:.45;}50%{opacity:.9;}}',
      '@keyframes fsx-spin{to{transform:rotate(360deg);}}',
      '@media (min-width:1000px){#dsh-force-subagent{max-width:1152px;}}',
      /* 两列看容器宽度而不是视口：宿主侧栏 280px，1024 视口下面板内容只有 696px，
         按视口判断会切两列把每张卡压到 338px；900px 内容宽以下保持单列。 */
      '@container (min-width:900px){.fsx-cards{grid-template-columns:repeat(2,minmax(320px,1fr));gap:16px;}}',
      '@media (max-width:560px){.fsx-exit{min-height:44px;padding:0 12px;}}',
      '@media (prefers-reduced-motion:reduce){',
      '#dsh-force-subagent{animation:none;}',
      '#dsh-force-subagent *{transition-duration:0ms !important;}',
      '.fsx-skeleton,.fsx-spinner{animation:none !important;}',
      '.fsx-card{animation:none;}',
      '.fsx-exit,.fsx-exit svg{transition:none;}',
      '.fsx-exit:active,.fsx-exit:hover svg{transform:none;}',
      '}',
    ].join('\n');

    // dispatch_judgement 工具行样式：工具行渲染在对话区而非 #dsh-force-subagent 面板内，
    // 因此自带宿主变量 fallback，不依赖面板作用域变量；并并入 PANEL_CSS（面板打开时也有一份）。
    var JUDGEMENT_STYLE_ID = 'dsh-force-subagent-judgement-style';
    var JUDGEMENT_CSS = [
      '.fsx-judgement{--fsx-j-text:var(--dsw-alias-label-primary,#0f1115);--fsx-j-muted:var(--dsw-alias-label-secondary,#61666b);--fsx-j-hair:var(--dsw-alias-border-l2,rgba(0,0,0,.1));--fsx-j-accent:var(--dsw-alias-state-business-primary,#4176e6);--fsx-j-err:var(--dsw-alias-state-error-primary,#ec1313);--fsx-j-hover:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.12));color:var(--fsx-j-text);font-family:var(--dsw-font-family,system-ui,-apple-system,"Segoe UI",sans-serif);font-size:13px;line-height:20px;}',
      '.fsx-judgement-head{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;background:transparent;border:0;border-radius:8px;color:inherit;font:inherit;text-align:left;cursor:pointer;}',
      '.fsx-judgement-head:not(:disabled):hover{background:var(--fsx-j-hover);}',
      '.fsx-judgement-head:focus-visible{outline:2px solid var(--fsx-j-accent);outline-offset:2px;}',
      '.fsx-judgement-icon{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;flex:none;border-radius:6px;background:var(--fsx-j-hover);color:var(--fsx-j-text);font-size:11px;}',
      '.fsx-judgement-title{font-weight:600;white-space:nowrap;flex:none;}',
      '.fsx-judgement-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fsx-j-muted);}',
      '.fsx-judgement[data-state="error"] .fsx-judgement-summary{color:var(--fsx-j-err);}',
      '.fsx-judgement[data-state="preparing"] .fsx-judgement-summary,.fsx-judgement[data-state="running"] .fsx-judgement-summary{color:var(--fsx-j-muted);}',
      '.fsx-judgement-chevron{margin-left:auto;flex:none;color:var(--fsx-j-muted);transition:transform .15s ease;}',
      '.fsx-judgement-head[aria-expanded="true"] .fsx-judgement-chevron{transform:rotate(90deg);}',
      '.fsx-judgement-body{display:grid;gap:6px;padding:2px 8px 8px 36px;}',
      '.fsx-judgement-row{display:grid;grid-template-columns:76px minmax(0,1fr);gap:8px;min-width:0;}',
      '.fsx-judgement-row dt{margin:0;color:var(--fsx-j-muted);}',
      '.fsx-judgement-row dd{margin:0;overflow-wrap:break-word;min-width:0;}',
      '.fsx-judgement-output{white-space:pre-wrap;overflow-wrap:break-word;}',
      '.fsx-judgement-output--error{color:var(--fsx-j-err);}',
      '@media (prefers-reduced-motion:reduce){.fsx-judgement *{transition:none !important;animation:none !important;}}',
    ];

    /** 全局一次注入工具行样式（幂等、不随面板卸载移除）；无 document 时安全空操作。 */
    function ensureJudgementStyle() {
      try {
        if (typeof document === 'undefined' || document === null || !document.head
          || typeof document.createElement !== 'function') return;
        if (typeof document.getElementById === 'function'
          && document.getElementById(JUDGEMENT_STYLE_ID) !== null) return;
        var style = document.createElement('style');
        style.id = JUDGEMENT_STYLE_ID;
        if (typeof style.setAttribute === 'function') style.setAttribute('data-plugin', ENTRY);
        style.textContent = JUDGEMENT_CSS.join('\n');
        document.head.appendChild(style);
      } catch (error) {
        // 样式注入失败不能阻断 apply；工具行仍以无样式文本呈现。
      }
    }
    PANEL_CSS += '\n' + JUDGEMENT_CSS.join('\n');

    function useInjectedStyle() {
      React.useEffect(function () {
        if (typeof document === 'undefined' || document === null) return undefined;
        if (document.getElementById(STYLE_ID) !== null) return undefined;
        var style = document.createElement('style');
        style.id = STYLE_ID;
        style.setAttribute('data-plugin', ENTRY);
        style.textContent = PANEL_CSS;
        document.head.appendChild(style);
        return function () {
          var node = document.getElementById(STYLE_ID);
          if (node !== null && node.parentNode !== null) node.parentNode.removeChild(node);
        };
      }, []);
    }

    // ------------------------------------------------------------------
    // dispatch_judgement 工具行（tool.call.toolview keyed 视图）
    // ------------------------------------------------------------------

    function judgementRow(label, value, extraClass) {
      return h('div', { className: 'fsx-judgement-row' },
        h('dt', null, label),
        h('dd', { className: extraClass || undefined }, value));
    }

    /**
     * Lead「先判断」工具调用行：props 为 ToolCallOwnerProps（phase/block/toolName 等）。
     * 渲染一律经 judgementRowModel 解析（与 __test 同一函数）；preparing 不展开、
     * start/result 展示参数摘要，可折叠查看任务类型 / 路径 / 理由 / 结果。
     */
    function DispatchJudgementRow(props) {
      var expandedState = React.useState(false);
      var expanded = expandedState[0] === true;
      var setExpanded = expandedState[1];
      var phase = isObject(props) && nonEmptyString(props.phase) ? props.phase : 'preparing';
      var model = judgementRowModel(props);
      var rows = [];
      if (nonEmptyString(model.taskType)) rows.push(judgementRow('任务类型', model.taskType));
      if (nonEmptyString(model.path)) rows.push(judgementRow('选择的路径', model.path));
      if (nonEmptyString(model.reason)) rows.push(judgementRow('理由', model.reason));
      if (nonEmptyString(model.output)) {
        rows.push(judgementRow('结果', model.output,
          model.state === 'error' ? 'fsx-judgement-output fsx-judgement-output--error' : 'fsx-judgement-output'));
      } else if (nonEmptyString(model.rawSummary)) {
        rows.push(judgementRow('参数', model.rawSummary));
      }
      var expandable = phase !== 'preparing' && rows.length > 0;
      var headProps = {
        className: 'fsx-judgement-head',
        type: 'button',
        'aria-expanded': expandable ? expanded : undefined,
        onClick: expandable && typeof setExpanded === 'function'
          ? function () { setExpanded(function (value) { return value !== true; }); } : undefined,
      };
      if (!expandable) {
        // 不可展开时不挂 button 语义：用 div 呈现同一行，避免无操作控件。
        headProps.type = undefined;
        headProps.onClick = undefined;
      }
      var headChildren = [
        h('span', { className: 'fsx-judgement-icon', 'aria-hidden': 'true' }, '◆'),
        h('span', { className: 'fsx-judgement-title' }, '先判断'),
        h('span', { className: 'fsx-judgement-summary' }, phase === 'preparing' ? '判断中…' : model.summary),
      ];
      if (expandable) headChildren.push(h('span', { className: 'fsx-judgement-chevron', 'aria-hidden': 'true' }, '▸'));
      var children = [h(expandable ? 'button' : 'div', headProps, headChildren)];
      if (expandable && expanded) {
        children.push(h('div', { className: 'fsx-judgement-body' }, rows));
      }
      return h('div', {
        className: 'fsx-judgement',
        'data-tool': 'dispatch_judgement',
        'data-state': model.state,
      }, children);
    }

    // ------------------------------------------------------------------
    // 图标 / 入口组件
    // ------------------------------------------------------------------

    /** 分叉图形：一根主干分叉成两条支线（团队 / 委派语义），非齿轮、非字体字符。 */
    function ForkGlyph(props) {
      var size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 16;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      },
        h('path', {
          d: 'M4.6 4.8 8 8.2l3.4-3.4M8 8.2V12.4',
          stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M4.6 3.2h.01M11.4 3.2h.01M8 12.9h.01',
          stroke: 'currentColor', strokeWidth: 2.6, strokeLinecap: 'round',
        }));
    }

    function apply(ctx) {
      // 工具行样式全局一次注入：面板关闭时对话区仍需样式；不随面板卸载移除。
      ensureJudgementStyle();
      var form;
      try {
        form = ctx.configForms.get(ENTRY);
      } catch (error) {
        form = null;
      }
      if (form === null || form === undefined || typeof form.getSnapshot !== 'function') {
        form = {
          getSnapshot: function () { return { status: 'unavailable', value: null, revision: 0, writable: false }; },
          subscribe: function () { return function () {}; },
          mutate: function () { return Promise.resolve(false); },
        };
      }

      var capacityScope;
      try {
        capacityScope = ctx.configForms.get(CAPACITY_NS);
      } catch (error) {
        capacityScope = null;
      }
      if (capacityScope === null || capacityScope === undefined || typeof capacityScope.getSnapshot !== 'function') {
        capacityScope = {
          getSnapshot: function () { return { status: 'unavailable', value: null, revision: 0, writable: false }; },
          subscribe: function () { return function () {}; },
          mutate: function () { return Promise.resolve(false); },
        };
      }

      var policyScope;
      try {
        policyScope = ctx.configForms.get(POLICY_NS);
      } catch (error) {
        policyScope = null;
      }
      if (policyScope === null || policyScope === undefined || typeof policyScope.getSnapshot !== 'function') {
        policyScope = {
          getSnapshot: function () { return { status: 'unavailable', value: null, revision: 0, writable: false }; },
          subscribe: function () { return function () {}; },
        };
      }

      function selectPanelSafely(panelId) {
        try {
          ctx.layout.selectPanel(panelId);
        } catch (error) {
          if (ctx.logger !== undefined && ctx.logger !== null && typeof ctx.logger.warn === 'function') {
            ctx.logger.warn('[force-subagent] 切换面板失败：' + (error instanceof Error ? error.message : String(error)));
          }
        }
      }

      function openPanel(sessionId) {
        bindSession(sessionId);
        selectPanelSafely(PANEL);
      }

      /** 退出本页：宿主语义是 selectPanel(null) → 显示 Conversation，不改变当前会话。 */
      function closePanel() {
        selectPanelSafely(null);
      }

      /** 会话头按钮（工作区语境）：按钮本身就是自绘图标。 */
      function HeaderButton(props) {
        return h('button', {
          type: 'button',
          title: '强制委派模型设置（当前工作区）',
          'aria-label': '强制委派模型设置（当前工作区）',
          onClick: function () { openPanel(props.sessionId); },
          style: {
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            width: 28, height: 28, padding: 0, border: '0.5px solid var(--dsw-alias-border-l2, #494949)',
            borderRadius: 'var(--dsw-radius-sm, 8px)', background: 'transparent',
            color: 'inherit', cursor: 'pointer',
          },
        }, h(ForkGlyph, { size: 15 }));
      }

      /** 侧栏常驻入口：侧栏拥有按钮与点击，occupant 只渲染图标。 */
      function PanelIcon(props) {
        var size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 18;
        return h(ForkGlyph, { size: size });
      }

      /** 会话行「…」菜单项（工作区树里）。 */
      function WorkspaceMenuItem(props) {
        return h('button', {
          type: 'button', role: 'menuitem',
          onClick: function () {
            var pair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null;
            if (pair !== null && pair !== undefined) pair[1](false);
            openPanel(props.sessionId);
          },
          style: {
            display: 'block', width: '100%', padding: '6px 10px', border: 0,
            background: 'transparent', color: 'inherit', textAlign: 'left',
            font: 'inherit', cursor: 'pointer',
          },
        }, '强制委派模型设置');
      }

      /** 新会话 hero 区入口：blank 会话不渲染 header chrome，但会渲染 hero.options。 */
      function HeroAction(props) {
        return h('button', {
          type: 'button',
          title: '强制委派模型设置',
          'aria-label': '强制委派模型设置',
          onClick: function () { openPanel(props.sessionId); },
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 8,
            minHeight: 36, padding: '0 12px',
            border: '1px solid var(--dsw-alias-border-l2, #494949)',
            borderRadius: 'var(--dsw-radius-sm, 8px)',
            background: 'transparent', color: 'inherit',
            font: 'inherit', fontSize: 13, cursor: 'pointer',
          },
        }, h(ForkGlyph, { size: 15 }), h('span', null, '强制委派模型'));
      }

      // ------------------------------------------------------------------
      // hooks
      // ------------------------------------------------------------------

      function useScopeSnapshot(scope) {
        var state = React.useState(scope.getSnapshot());
        var snapshot = state[0], setSnapshot = state[1];
        React.useEffect(function () {
          var off = scope.subscribe(function () { setSnapshot(scope.getSnapshot()); });
          setSnapshot(scope.getSnapshot());
          return function () { if (typeof off === 'function') off(); };
        }, [scope]);
        return snapshot;
      }

      function useWorkspaceItems() {
        var state = React.useState(function () { return readWorkspaceState(ctx); });
        var current = state[0], setCurrent = state[1];
        React.useEffect(function () {
          var service;
          try {
            service = ctx.get('workspaces');
          } catch (error) {
            setCurrent(readWorkspaceState(ctx));
            return undefined;
          }
          var list = service !== null && service !== undefined ? service.list : undefined;
          var applyLatest = function () { setCurrent(readWorkspaceState(ctx)); };
          applyLatest();
          if (list === null || list === undefined || typeof list.subscribe !== 'function') return undefined;
          var off;
          try {
            off = list.subscribe(applyLatest);
          } catch (error) {
            setCurrent(readWorkspaceState(ctx));
            return undefined;
          }
          return function () { if (typeof off === 'function') off(); };
        }, []);
        return current;
      }

      function useBoundSession() {
        var state = React.useState(boundSessionId);
        var sessionId = state[0], setSessionId = state[1];
        React.useEffect(function () {
          return subscribeBind(function () { setSessionId(boundSessionId); });
        }, []);
        return sessionId;
      }

      function useCatalog() {
        var state = React.useState({ status: 'idle', groups: [], failures: [], error: '' });
        var catalog = state[0], setCatalog = state[1];
        var generation = React.useRef(0);

        /**
         * 解析宿主模型目录的请求函数：DSH 0.3+ 把目录从 session/modelCatalog 迁到
         * models/catalog（remote.models.catalog()），旧宿主仍走 remote.session.modelCatalog()。
         * 用 ctx.get 读取命名空间服务可绕开 inject 守卫：旧宿主没有 remote.models 时返回
         * undefined 而不是抛错，从而无损回退；优先新接口。
         */
        var resolveCatalogRequest = React.useCallback(function () {
          var models;
          try {
            models = ctx.get('remote.models');
          } catch (error) {
            models = undefined;
          }
          if (models !== null && models !== undefined && typeof models.catalog === 'function') {
            return function () { return models.catalog(); };
          }
          var remote;
          try {
            remote = ctx.get('remote');
          } catch (error) {
            remote = undefined;
          }
          var session = remote !== null && remote !== undefined ? remote.session : undefined;
          if (session !== null && session !== undefined && typeof session.modelCatalog === 'function') {
            return function () { return session.modelCatalog(); };
          }
          return null;
        }, []);

        var load = React.useCallback(function () {
          var requestCatalog = resolveCatalogRequest();
          if (requestCatalog === null) {
            setCatalog({ status: 'unavailable', groups: [], failures: [], error: '' });
            return;
          }
          var current = generation.current + 1;
          generation.current = current;
          setCatalog(function (previous) {
            return { status: 'loading', groups: previous.groups, failures: [], error: '' };
          });
          Promise.resolve()
            .then(function () { return requestCatalog(); })
            .then(function (response) {
              if (generation.current !== current) return;
              if (response !== null && response !== undefined && response.ok === true && isObject(response.value)) {
                var groups = Array.isArray(response.value.groups) ? response.value.groups : [];
                var failures = Array.isArray(response.value.failures) ? response.value.failures : [];
                setCatalog({ status: 'ready', groups: groups, failures: failures, error: '' });
              } else {
                var message = response !== null && response !== undefined && isObject(response.error)
                  && typeof response.error.message === 'string' ? response.error.message : '模型目录请求失败';
                setCatalog({ status: 'error', groups: [], failures: [], error: message });
              }
            })
            .catch(function (failure) {
              if (generation.current !== current) return;
              setCatalog({
                status: 'error', groups: [], failures: [],
                error: failure instanceof Error ? failure.message : String(failure),
              });
            });
        }, [resolveCatalogRequest]);

        React.useEffect(function () {
          load();
          var remote;
          try {
            remote = ctx.get('remote');
          } catch (error) {
            remote = undefined;
          }
          var offs = [];
          if (remote !== null && remote !== undefined && typeof remote.$on === 'function') {
            ['llm/adapters-updated', 'llm/models-updated'].forEach(function (eventName) {
              try {
                var off = remote.$on(eventName, load);
                if (typeof off === 'function') offs.push(off);
              } catch (error) {
                // 旧宿主不转发该事件名时跳过，不影响其余事件订阅
              }
            });
          }
          return function () {
            generation.current += 1;
            offs.forEach(function (off) { off(); });
          };
        }, [load]);

        return { catalog: catalog, reload: load };
      }

      // ------------------------------------------------------------------
      // 面板
      // ------------------------------------------------------------------

      function SettingsPanel() {
        useInjectedStyle();

        var snapshot = useScopeSnapshot(form);
        var policySnapshot = useScopeSnapshot(policyScope);
        var capacitySnapshot = useScopeSnapshot(capacityScope);
        var workspaceState = useWorkspaceItems();
        var workspaces = workspaceState.items;
        var workspaceError = workspaceState.error;
        var bound = useBoundSession();
        var catalogState = useCatalog();
        var catalog = catalogState.catalog;
        var keyState = React.useState(null);
        var selectedKey = keyState[0], setSelectedKey = keyState[1];
        var draftState = React.useState({
          memberProvider: '', memberModel: '', memberEffort: '',
          subagentProvider: '', subagentModel: '', subagentEffort: '',
          reviewerProvider: '', reviewerModel: '', reviewerEffort: '',
        });
        var draft = draftState[0], setDraft = draftState[1];
        var hostGlobals = hostGlobalsOf(snapshot.value);
        var enabledState = React.useState(hostGlobals.enabled);
        var enabled = enabledState[0], setEnabled = enabledState[1];
        var modeState = React.useState(hostGlobals.mode);
        var mode = modeState[0], setMode = modeState[1];
        /** enabled / mode 是否已经从宿主同步过：快照一就绪初值就是宿主真值，所以初值跟随 status。 */
        var globalsSyncedRef = React.useRef(snapshot.status === 'ready');
        var busyState = React.useState(false);
        var busy = busyState[0], setBusy = busyState[1];
        var noticeState = React.useState('');
        var notice = noticeState[0], setNotice = noticeState[1];
        var errorState = React.useState('');
        var error = errorState[0], setError = errorState[1];
        var limitInputState = React.useState('');
        var limitInput = limitInputState[0], setLimitInput = limitInputState[1];
        var depthInputState = React.useState('');
        var depthInput = depthInputState[0], setDepthInput = depthInputState[1];
        var limitNoticeState = React.useState('');
        var limitNotice = limitNoticeState[0], setLimitNotice = limitNoticeState[1];
        var limitErrorState = React.useState('');
        var limitError = limitErrorState[0], setLimitError = limitErrorState[1];

        var itemsVersion = workspaces.map(function (item) { return workspaceKeyOf(item) || ''; }).join('\u0001');
        var allWorkspaceKeys = enumerableWorkspaceKeys(workspaces);
        var globalsVersion = (hostGlobals.enabled ? '1' : '0') + '\u0001' + hostGlobals.mode;

        React.useEffect(function () {
          if (bound !== null && bound !== undefined) {
            var match = workspaceOf(ctx, bound, workspaces);
            setSelectedKey(match !== null ? workspaceKeyOf(match) : null);
            return;
          }
          if (selectedKey !== null && selectedKey !== undefined) {
            var exists = workspaces.some(function (item) { return workspaceKeyOf(item) === selectedKey; });
            if (exists) return;
          }
          // 根入口没有会话上下文：不自动挑第一个工作区，要求用户显式选择，避免静默写错。
          setSelectedKey(null);
        }, [bound, itemsVersion]);

        /**
         * 全局字段（enabled / mode）的同步：只以宿主快照就绪为条件，不受 selectedKey 门控。
         * 全局开关与委派模式不属于任何工作区，快照一就绪就该显示宿主真值而不是灰态占位；
         * 是否允许写入由 canSave / canSaveAll 的 selectedKey 门禁决定，这里只负责「显示的是宿主真值」。
         */
        React.useEffect(function () {
          if (snapshot.status !== 'ready') return;
          var host = hostGlobalsOf(snapshot.value);
          setEnabled(host.enabled);
          setMode(host.mode);
          globalsSyncedRef.current = true;
        }, [globalsVersion, snapshot.revision, snapshot.status]);

        /** 工作区路由 draft：仍保持选中门控——未选中时保持空 draft（保存时继承默认），不替用户挑工作区。 */
        React.useEffect(function () {
          if (snapshot.status !== 'ready' || selectedKey === null || selectedKey === undefined) return;
          setDraft(buildDraft(workspacesRecordOf(snapshot.value), selectedKey));
        }, [selectedKey, snapshot.revision, snapshot.status]);

        var value = isObject(snapshot.value) ? snapshot.value : {};
        var inherited = {
          member: routeOf(value.member),
          subagent: routeOf(value.subagent),
          reviewer: routeOf(value.reviewer),
        };
        var memberOptions = buildModelOptions({ policy: policySnapshot, catalog: catalog, current: {
          provider: draft.memberProvider, model: draft.memberModel,
        } });
        var subagentOptions = buildModelOptions({ policy: policySnapshot, catalog: catalog, current: {
          provider: draft.subagentProvider, model: draft.subagentModel,
        } });
        /** 审查路由的候选同时并入本工作区已存的 reviewer 与全局 reviewer：
         *  否则「留空则回退」指向的那个模型选不回来，策略白名单外也复用它就得手填。 */
        var reviewerOptions = buildModelOptions({ policy: policySnapshot, catalog: catalog, current: [
          { provider: draft.reviewerProvider, model: draft.reviewerModel },
          inherited.reviewer,
        ] });

        var editable = snapshot.status === 'ready' && selectedKey !== null && selectedKey !== undefined && busy !== true;
        /** 全局开关与委派模式不属于某个工作区：快照就绪就可编辑，未选中时也必须显示宿主真值而不是灰态占位。 */
        var globalsEditable = snapshot.status === 'ready' && busy !== true;
        var invalidGroup = invalidRouteLabel(draft);
        var valid = invalidGroup === '';
        var canSave = editable && valid;
        /** 广播也必须先选中工作区：要写进各工作区的模型路由就是选中那个工作区 draft 里的，未选中就没有可广播的路由。
         * `allWorkspaceKeys.length > 0` 是纵深防御，UI 上目前走不到：工作区被清空时上面的 useEffect 会把 selectedKey 归 null，
         * canSave 已经先为 false 了。留着它是因为 canSave 并不直接依赖枚举结果，一旦两者解耦（入口 bound 兜底、列表与选中状态不同步），
         * 这道护栏仍能挡住「没有任何工作区可写」的广播。行为不变，只是不依赖上游巧合。 */
        var canSaveAll = canSave && allWorkspaceKeys.length > 0;

        var capacityValues = parseCapacitySnapshot(capacitySnapshot);
        var memberLimitStatus = capacityStatusText(capacitySnapshot);
        var depthNeeded = snapshot.status === 'ready' && isObject(snapshot.value) && snapshot.value.mode === 'nested'
          && capacityValues.depth !== null && capacityValues.depth < 2;

        var chip = { tone: 'ok', text: '已就绪' };
        if (snapshot.status === 'loading') chip = { tone: 'warn', text: '加载中' };
        else if (snapshot.status === 'unavailable') chip = { tone: 'error', text: '配置不可用' };
        else if (selectedKey === null || selectedKey === undefined) chip = { tone: 'warn', text: '未选择工作区' };
        else if (policySnapshot.status === 'ready' && isObject(policySnapshot.value)
          && policySnapshot.value.enabled === true && policyOptionsEmpty(policySnapshot)) {
          chip = { tone: 'warn', text: '允许模型为空' };
        }

        function resetFeedback() {
          setNotice('');
          setError('');
        }

        /** 失败提示：先清掉上一条成功提示，notice 与 error 不会同时挂在面板上。 */
        function showFailure(message) {
          setNotice('');
          setError(message);
        }

        /** 成功提示：先清掉上一条错误提示（包括写入期间再点按钮落下的「保存中…」）。 */
        function showSuccess(message) {
          setError('');
          setNotice(message);
        }

        /**
         * 写入用的全局字段取值：已经从宿主同步过就用面板当前值；还没同步过（快照刚就绪、同步 effect
         * 尚未跑到的窗口）就取宿主刚读到的真值并回填面板，绝不把 useState 的初值当成用户设置写进配置。
         */
        function resolveGlobalFields(freshValue) {
          if (globalsSyncedRef.current === true) return { enabled: enabled === true, mode: mode };
          var host = hostGlobalsOf(freshValue);
          globalsSyncedRef.current = true;
          setEnabled(host.enabled);
          setMode(host.mode);
          return host;
        }

        function selectWorkspace(event) {
          resetFeedback();
          setSelectedKey(event.target.value === '' ? null : event.target.value);
        }

        function changeProvider(field, modelField, effortField, options, provider) {
          resetFeedback();
          setDraft(function (previous) {
            var next = {};
            Object.keys(previous).forEach(function (name) { next[name] = previous[name]; });
            next[field] = provider;
            next[effortField] = '';
            if (provider === '') {
              next[modelField] = '';
              return next;
            }
            var group = providerGroupOf(options, provider);
            next[modelField] = group !== null && group.models.length > 0 ? group.models[0].model : '';
            return next;
          });
        }

        function changeModel(field, effortField, model) {
          resetFeedback();
          setDraft(function (previous) {
            var next = {};
            Object.keys(previous).forEach(function (name) { next[name] = previous[name]; });
            next[field] = model;
            next[effortField] = '';
            return next;
          });
        }

        function changeEffort(effortField, effort) {
          resetFeedback();
          setDraft(function (previous) {
            var next = {};
            Object.keys(previous).forEach(function (name) { next[name] = previous[name]; });
            next[effortField] = effort;
            return next;
          });
        }

        /**
         * 成员容量「应用」：真写入。经 ctx.configForms.get('subagent').mutate 写 maxActiveSubagents（宿主 volatile 字段），
         * 宿主持久化进 profile 层 patch 并即时生效；深度输入非空时一并写 maxDepth。
         * 非法值就地拦截、零调用；取值与当前一致时零写入；失败显示宿主原文。
         */
        function applyCapacity() {
          var parsed = parseMemberLimit(limitInput);
          if (!parsed.ok) {
            setLimitNotice('');
            setLimitError(parsed.error);
            return;
          }
          var parsedDepth = null;
          if (String(depthInput).trim() !== '') {
            parsedDepth = parseDepthLimit(depthInput);
            if (!parsedDepth.ok) {
              setLimitNotice('');
              setLimitError(parsedDepth.error);
              return;
            }
          }
          var fresh = capacityScope.getSnapshot();
          if (fresh.status !== 'ready') {
            setLimitNotice('');
            setLimitError('宿主配置服务不可用或未就绪：' + CAPACITY_NS + ' 命名空间状态为 ' + fresh.status + '，无法写入成员容量。');
            return;
          }
          var current = parseCapacitySnapshot(fresh);
          var operations = [];
          if (current.limit !== parsed.limit) {
            operations.push({ op: 'set', path: [CAPACITY_LIMIT_KEY], value: parsed.limit });
          }
          if (parsedDepth !== null && current.depth !== parsedDepth.depth) {
            operations.push({ op: 'set', path: [CAPACITY_DEPTH_KEY], value: parsedDepth.depth });
          }
          if (operations.length === 0) {
            setLimitError('');
            setLimitNotice('当前已是该取值，无需写入。');
            return;
          }
          setLimitError('');
          setLimitNotice('正在写入 ' + parsed.limit + '…');
          var pending;
          try {
            pending = capacityScope.mutate(operations, fresh.revision);
          } catch (failure) {
            setLimitNotice('');
            setLimitError('写入失败：' + (failure instanceof Error ? failure.message : String(failure)));
            return;
          }
          Promise.resolve(pending).then(function (ok) {
            if (ok === true) setLimitNotice('已写入 ' + parsed.limit + '，正在确认生效状态…');
            else setLimitError('写入未生效：配置可能已在别处更新，或宿主拒绝覆盖更高优先级的配置层，请重试');
          }, function (failure) {
            setLimitNotice('');
            setLimitError('写入失败：' + (failure !== null && failure !== undefined && failure.message
              ? failure.message : String(failure)));
          });
        }

        function save() {
          if (!canSave) return;
          var fresh = form.getSnapshot();
          if (fresh.status !== 'ready') {
            showFailure('配置尚未就绪，稍后重试');
            return;
          }
          var key = selectedKey;
          var globals = resolveGlobalFields(fresh.value);
          var operations = buildSaveOperations(workspacesRecordOf(fresh.value), key, draft, globals.enabled, globals.mode);
          setBusy(true);
          resetFeedback();
          var pending;
          try {
            pending = form.mutate(operations, fresh.revision);
          } catch (failure) {
            setBusy(false);
            showFailure('保存失败：' + (failure instanceof Error ? failure.message : String(failure)));
            return;
          }
          Promise.resolve(pending).then(function (ok) {
            setBusy(false);
            if (ok === true) showSuccess('已保存');
            else showFailure('保存未生效：配置可能已在别处更新，请重试');
          }, function (failure) {
            setBusy(false);
            showFailure('保存失败：' + (failure !== null && failure !== undefined && failure.message
              ? failure.message : String(failure)));
          });
        }

        /**
         * 「保存设置到所有工作区」：与 save() 同构，一次 form.mutate（单 revision 围栏，原子写），
         * 把 enabled / mode 与选中工作区 draft 里的模型路由广播到枚举到的每个工作区；不碰成员容量（容量只由「应用容量」写 subagent 命名空间）。
         * 全局字段走 resolveGlobalFields：快照刚就绪、同步 effect 尚未跑到的窗口里取宿主刚读到的真值，
         * 绝不会把面板没同步过的初值广播成全局设置。
         */
        function saveAll() {
          if (selectedKey === null || selectedKey === undefined) {
            showFailure('请先选择一个工作区，再应用到所有已枚举的工作区');
            return;
          }
          if (busy === true) {
            showFailure('保存中…，请等待当前写入结束');
            return;
          }
          var fresh;
          try {
            fresh = form.getSnapshot();
          } catch (failure) {
            showFailure('读取最新配置失败：' + (failure instanceof Error ? failure.message : String(failure)));
            return;
          }
          if (fresh.status !== 'ready') {
            showFailure('配置尚未就绪，稍后重试');
            return;
          }
          var keys = enumerableWorkspaceKeys(workspaces);
          if (keys.length === 0) {
            showFailure(workspaceError !== ''
              ? '工作区列表不可用：' + workspaceError
              : '没有找到工作区，无法广播设置。');
            return;
          }
          if (!draftIsValid(draft)) {
            showFailure(invalidGroup + '的 provider 与 model 需成对选择');
            return;
          }
          var globals = resolveGlobalFields(fresh.value);
          var operations = [
            { op: 'set', path: ['enabled'], value: globals.enabled },
            { op: 'set', path: ['workspaces'], value: buildAllWorkspacesMutation(workspacesRecordOf(fresh.value), workspaces, draft) },
          ];
          if (globals.mode === 'nested' || globals.mode === 'flat') operations.push({ op: 'set', path: ['mode'], value: globals.mode });
          setBusy(true);
          resetFeedback();
          var pending;
          try {
            pending = form.mutate(operations, fresh.revision);
          } catch (failure) {
            setBusy(false);
            showFailure('保存失败：' + (failure instanceof Error ? failure.message : String(failure)));
            return;
          }
          Promise.resolve(pending).then(function (ok) {
            setBusy(false);
            if (ok === true) showSuccess('已写入 ' + keys.length + ' 个工作区（并更新全局开关与模式）');
            else showFailure('保存未生效：配置可能已在别处更新，请重试');
          }, function (failure) {
            setBusy(false);
            showFailure('保存失败：' + (failure !== null && failure !== undefined && failure.message
              ? failure.message : String(failure)));
          });
        }

        function renderSelect(id, label, hint, value, disabled, options, onChange) {
          var hintId = id + '-hint';
          return h('div', { className: 'fsx-field' },
            h('label', { className: 'fsx-label', htmlFor: id }, label),
            h('select', {
              id: id, className: 'fsx-select', value: value,
              disabled: disabled === true,
              'aria-describedby': hintId,
              onChange: function (event) { onChange(event.target.value); },
            }, options),
            h('p', { className: 'fsx-hint', id: hintId }, hint));
        }

        function providerChoices(options) {
          var list = [h('option', { value: '' }, '继承默认')];
          options.providers.forEach(function (group) {
            var text = group.label === group.provider ? group.provider : group.label;
            list.push(h('option', { value: group.provider, title: group.provider }, text));
          });
          return list;
        }

        function modelChoices(provider, options) {
          var group = providerGroupOf(options, provider);
          var list = [h('option', { value: '' }, provider === '' ? '继承默认' : '请选择模型')];
          if (group === null) return list;
          group.models.forEach(function (entry) {
            var text = entry.label === entry.model ? entry.model : entry.label;
            list.push(h('option', { value: entry.model, title: entry.model }, text));
          });
          return list;
        }

        function renderRouteCard(title, description, options, inheritedRoute, providerField, modelField, effortField, emptyHint) {
          var provider = draft[providerField];
          var model = draft[modelField];
          var effort = draft[effortField] || '';
          var group = providerGroupOf(options, provider);
          var noModels = provider !== '' && (group === null || group.models.length === 0);
          var effortState = buildEffortOptions(options, provider, model, effort, catalogState.catalog.status);
          var providerHint = inheritedRoute.provider
            ? '留空则继承全局默认：' + routeText(inheritedRoute)
            : (emptyHint === undefined || emptyHint === '' ? '留空则继承全局默认路由' : emptyHint);
          var modelHint = provider === ''
            ? '选择 provider 后可选模型'
            : noModels ? '该 provider 暂无可选模型' : ('当前：' + routeText({ provider: provider, model: model, reasoningEffort: effort }));
          var selectedEffortOption = null;
          for (var effortIndex = 0; effortIndex < effortState.options.length; effortIndex += 1) {
            if (effortState.options[effortIndex].value === effort) {
              selectedEffortOption = effortState.options[effortIndex];
              break;
            }
          }
          var effortHint = '';
          if (selectedEffortOption !== null && nonEmptyString(selectedEffortOption.description)) {
            effortHint = selectedEffortOption.description;
          } else if (provider === '' || model === '') {
            effortHint = '选择模型后可设置思考强度';
          } else if (effortState.supported) {
            effortHint = '留空则使用模型默认思考强度';
          } else if (catalogState.catalog.status === 'ready') {
            effortHint = effort !== '' ? '当前模型不支持思考强度，切回首项可清除' : '该模型不支持思考强度';
          } else {
            effortHint = '模型目录未就绪，暂使用当前配置或模型默认';
          }
          var effortChoices = effortState.options.map(function (opt) {
            var props = { key: opt.value, value: opt.value };
            if (nonEmptyString(opt.description)) props.title = opt.description;
            return h('option', props, opt.label);
          });
          var catalogHint = null;
          if (options.status === 'loading') catalogHint = h('p', { className: 'fsx-hint' }, '模型目录加载中…');
          else if (options.status === 'error') {
            catalogHint = h('p', { className: 'fsx-hint fsx-hint--error', role: 'status' },
              '模型目录加载失败，仅显示当前配置。',
              h('button', {
                type: 'button', className: 'fsx-link',
                onClick: function () { catalogState.reload(); },
              }, '重试'));
          } else if (options.status === 'policy-empty') {
            catalogHint = h('p', { className: 'fsx-hint fsx-hint--error' },
              '子代理允许模型策略已启用但列表为空，请先在 设置 → 子代理 → 允许模型 中添加。');
          } else if (options.status === 'empty') {
            catalogHint = h('p', { className: 'fsx-hint fsx-hint--error' },
              '没有可用模型：请检查模型 provider 或子代理允许模型设置。');
          } else if (catalogState.catalog.status === 'unavailable' && options.source === 'current') {
            catalogHint = h('p', { className: 'fsx-hint' }, '模型目录不可用，仅显示当前配置。');
          }
          return h('section', { className: 'fsx-card' },
            h('div', { className: 'fsx-card-head' },
              h('h2', { className: 'fsx-card-title' }, title),
              h('p', { className: 'fsx-card-desc' }, description)),
            h('div', { className: 'fsx-grid' },
              renderSelect('fsx-' + providerField, 'Provider', providerHint, provider,
                editable !== true, providerChoices(options),
                function (next) { changeProvider(providerField, modelField, effortField, options, next); }),
              renderSelect('fsx-' + modelField, 'Model', modelHint, model,
                editable !== true || provider === '' || noModels, modelChoices(provider, options),
                function (next) { changeModel(modelField, effortField, next); }),
              renderSelect('fsx-' + effortField, '思考强度', effortHint, effort,
                editable !== true || effortState.disabled === true, effortChoices,
                function (next) { changeEffort(effortField, next); })),
            catalogHint);
        }

        var banner = null;
        if (snapshot.status === 'unavailable') {
          banner = h('p', { className: 'fsx-banner', role: 'alert' },
            h('span', null, h('strong', null, '配置不可用。'), '宿主没有提供 ' + ENTRY + ' 的设置命名空间，请检查插件是否安装并重启宿主。'));
        } else if (snapshot.status === 'loading') {
          banner = h('p', { className: 'fsx-banner', role: 'status' }, h('span', null, '正在读取配置…'));
        } else if (workspaceError !== '') {
          banner = h('p', { className: 'fsx-banner', role: 'alert' },
            h('span', null, h('strong', null, '工作区服务不可用。'), '原因：' + workspaceError + '。请重启宿主或检查插件加载。'));
        } else if (selectedKey === null || selectedKey === undefined) {
          banner = h('p', { className: 'fsx-banner', role: 'status' },
            h('span', null,
              h('strong', null, bound !== null && bound !== undefined ? '当前会话未归属任何工作区。' : '请选择工作区。'),
              bound !== null && bound !== undefined
                ? '不会自动回退到第一个工作区；请手动选择，避免把路由写错地方。'
                : '选择后即可编辑该工作区的模型路由。'));
        } else if (policySnapshot.status === 'loading') {
          banner = h('p', { className: 'fsx-banner', role: 'status' }, h('span', null, '允许模型策略加载中…'));
        } else if (policySnapshot.status === 'unavailable') {
          banner = h('p', { className: 'fsx-banner', role: 'alert' },
            h('span', null, h('strong', null, '允许模型策略不可读。'), '下拉仅显示模型目录与当前路由；保存的模型路由可能被宿主拒绝。'));
        } else if (policySnapshot.status === 'ready' && isObject(policySnapshot.value)
          && policySnapshot.value.enabled === true && policyOptionsEmpty(policySnapshot)) {
          banner = h('p', { className: 'fsx-banner', role: 'status' },
            h('span', null, h('strong', null, '允许模型为空。'), '子代理模型策略已启用但未配置 allowedModels，保存的模型路由会被宿主拒绝。'));
        }

        var workspaceSelect = null;
        if (workspaceError !== '') {
          workspaceSelect = h('p', { className: 'fsx-hint fsx-hint--error', role: 'alert' },
            '工作区服务不可用，无法选择工作区。');
        } else if (workspaces.length > 0 || (selectedKey !== null && selectedKey !== undefined)) {
          var workspaceChoices = workspaces.slice();
          var selectedListed = workspaceChoices.some(function (item) { return workspaceKeyOf(item) === selectedKey; });
          if (!selectedListed && selectedKey !== null && selectedKey !== undefined) {
            workspaceChoices.push({ path: selectedKey, title: '', workspaceId: '' });
          }
          var workspaceOptions = [h('option', { value: '' }, '请选择工作区…')];
          workspaceChoices.forEach(function (item) {
            var key = workspaceKeyOf(item);
            if (key === undefined) return;
            workspaceOptions.push(h('option', { key: key, value: key }, workspaceTitleOf(item)));
          });
          workspaceSelect = h('div', { className: 'fsx-field' },
            h('label', { className: 'fsx-label', htmlFor: 'fsx-workspace' }, '工作区'),
            h('select', {
              id: 'fsx-workspace', className: 'fsx-select',
              value: selectedKey === null || selectedKey === undefined ? '' : selectedKey,
              disabled: busy === true,
              onChange: selectWorkspace,
            }, workspaceOptions),
            h('p', { className: 'fsx-hint' },
              selectedKey !== null && selectedKey !== undefined ? selectedKey : '选择一个工作区以编辑其模型路由'));
        } else {
          workspaceSelect = h('div', { className: 'fsx-empty' }, '没有找到工作区。请先创建工作区，再从工作区里的会话打开本页。');
        }

        var disabledReason = '';
        if (snapshot.status !== 'ready') disabledReason = '配置不可用';
        else if (selectedKey === null || selectedKey === undefined) disabledReason = '请选择工作区';
        else if (!valid) disabledReason = invalidGroup + '的 provider 与 model 需成对选择';
        else if (busy === true) disabledReason = '保存中…';

        /* 「保存设置到所有工作区」与「保存设置」一样要求先选中工作区：广播的路由来自选中那个工作区的 draft。
           禁用原因按「用户下一步能做什么」排序：没有任何可枚举的工作区时选择无从谈起，所以先说工作区不可用；
           有工作区但没选中时才要求选择；配置不可用 / 写入中属于用户无法自行解决的状态，放在具体操作之后。 */
        var allDisabledReason = '';
        if (allWorkspaceKeys.length === 0) {
          allDisabledReason = workspaceError !== '' ? '工作区列表不可用：' + workspaceError : '未发现任何工作区';
        }
        else if (selectedKey === null || selectedKey === undefined) allDisabledReason = '请先选择一个工作区，再应用到所有已枚举的工作区';
        else if (!valid) allDisabledReason = invalidGroup + '的 provider 与 model 需成对选择';
        else if (snapshot.status !== 'ready') allDisabledReason = '配置不可用';
        else if (busy === true) allDisabledReason = '保存中…';

        /* 禁用原因必须在页面上读得到，不能只挂在 title 上：键盘与屏幕阅读器不会播报 title。
           广播的门槛是单个保存门槛的子集，disabledReason 非空时两个按钮一起禁用，所以复用同一条可见文案；
           只有「能单个保存、却没有任何可枚举工作区」这条纵深防御分支会让两者不一致，这时改用广播自己的原因。 */
        var sharedDisabledReason = disabledReason !== '' ? disabledReason : allDisabledReason;

        return h('section', { id: PANEL },
          h('header', { className: 'fsx-header' },
            h('div', { className: 'fsx-heading' },
              h('span', { className: 'fsx-mark', 'aria-hidden': 'true' }, h(ForkGlyph, { size: 20 })),
              h('div', { style: { minWidth: 0 } },
                h('p', { className: 'fsx-eyebrow' }, 'AGENT TEAM'),
                h('h1', { className: 'fsx-title' }, '强制委派'))),
            h('span', { className: 'fsx-chip fsx-chip--' + chip.tone },
              h('span', { className: 'fsx-dot', 'aria-hidden': 'true' }), chip.text),
            h('button', {
              type: 'button', className: 'fsx-exit',
              'aria-label': '退出强制委派面板，返回当前会话',
              onClick: closePanel,
            },
            h('svg', {
              width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none',
              'aria-hidden': 'true', focusable: 'false',
            }, h('path', {
              d: 'M8.6 3.6 5.2 7l3.4 3.4',
              stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
            })),
            '退出')),
          h('p', { className: 'fsx-subtitle' },
            '按工作区设置成员与子代理的模型路由；保存后对该工作区的新会话同样生效。'),
          banner,
          h('div', { className: 'fsx-cards' },
          h('section', { className: 'fsx-card' },
            h('div', { className: 'fsx-card-head' },
              h('h2', { className: 'fsx-card-title' }, '工作区配置'),
              h('p', { className: 'fsx-card-desc' }, '模型路由跟随工作区保存')),
            workspaceSelect),
          renderRouteCard('成员模型', 'Team 成员子代理使用的模型路由（flat 模式下成员不派子代理，此路由不生效）',
            memberOptions, inherited.member, 'memberProvider', 'memberModel', 'memberEffort'),
          renderRouteCard('子代理模型', '普通 subagent 使用的模型路由',
            subagentOptions, inherited.subagent, 'subagentProvider', 'subagentModel', 'subagentEffort'),
          renderRouteCard('审查代码模型', '审查代码及纯"瞪眼"分析型排查 / 找问题 / 审计子代理（只读代码推理，不跑命令、不复现、不改文件；如 name="reviewer"、"reviewer-1"）单独使用的模型路由；要跑命令、复现、抓日志、跑测试、改代码的实操型排查与实现任务开工前的勘察 / 摸底不要用该命名，仍走成员 / 子代理路由；留空则回退到成员 / 子代理路由',
            reviewerOptions, inherited.reviewer, 'reviewerProvider', 'reviewerModel', 'reviewerEffort', '留空则回退到成员 / 子代理路由'),
          h('section', { className: 'fsx-card fsx-field' },
            renderSelect('fsx-mode', '委派模式', 'A：成员可派子代理；B：只用成员，成员不再派子代理。', mode,
              globalsEditable !== true,
              [h('option', { value: 'nested' }, '成员可派子代理'), h('option', { value: 'flat' }, '仅用成员（不派子代理）')],
              function (next) { setMode(next); resetFeedback(); })),
          h('section', { className: 'fsx-card fsx-switch-row' },
            h('div', { className: 'fsx-switch-copy' },
              h('label', { className: 'fsx-card-title', htmlFor: 'fsx-enabled' }, '启用强制委派提示（全局）'),
              h('p', { className: 'fsx-hint' }, '全局开关：关闭后对所有工作区生效，子代理不再套用本页的模型路由；Agent-Team 提示词由 /using-agent-team 命令控制。')),
            h('input', {
              id: 'fsx-enabled', className: 'fsx-checkbox', type: 'checkbox',
              checked: enabled === true, disabled: globalsEditable !== true,
              onChange: function (event) { setEnabled(event.target.checked === true); resetFeedback(); },
            })),
          h('section', { className: 'fsx-card fsx-field' },
            h('label', { className: 'fsx-label', htmlFor: 'fsx-member-limit' }, '团队成员容量'),
            h('p', { className: 'fsx-hint', id: 'fsx-member-limit-hint' },
              'rc.2 的成员就是委派树里的 subagent：容量与嵌套深度都由宿主 subagent 服务的 volatile 字段决定。「应用容量」经宿主写进 profile 层 patch 并即时生效；插件不写任何配置文件，也不再写 agent-team 的成员上限（rc.2 的 agent-team 已不接受该键）。'),
            memberLimitStatus === null
              ? h('p', { className: 'fsx-hint', role: 'status' }, '当前容量尚未从宿主读取；写入一次后这里显示宿主回读的真实当前值。')
              : h('p', { className: 'fsx-feedback', role: 'status' }, memberLimitStatus.text),
            depthNeeded
              ? h('p', { className: 'fsx-feedback fsx-feedback--error', role: 'alert' },
                '当前模式允许成员派子代理，但宿主嵌套深度上限只有 ' + capacityValues.depth + '：成员再派子代理会被宿主拒绝，请同时写入更大的深度。')
              : null,
            h('div', { className: 'fsx-savebar' },
              h('input', {
                id: 'fsx-member-limit', className: 'fsx-input', type: 'number',
                min: 1, max: MEMBER_LIMIT_MAX, step: 1, inputMode: 'numeric',
                value: limitInput, 'aria-describedby': 'fsx-member-limit-hint',
                placeholder: capacityValues.limit === null ? '同时活着的成员数' : String(capacityValues.limit),
                onChange: function (event) {
                  setLimitInput(event.target.value);
                  setLimitNotice('');
                  setLimitError('');
                },
              }),
              h('input', {
                id: 'fsx-member-depth', className: 'fsx-input', type: 'number',
                min: 0, max: MEMBER_LIMIT_MAX, step: 1, inputMode: 'numeric',
                value: depthInput, 'aria-describedby': 'fsx-member-limit-hint',
                placeholder: capacityValues.depth === null ? '嵌套深度（可选）' : '深度 ' + capacityValues.depth,
                onChange: function (event) {
                  setDepthInput(event.target.value);
                  setLimitNotice('');
                  setLimitError('');
                },
              }),
              h('button', { type: 'button', className: 'fsx-primary', disabled: capacitySnapshot.status !== 'ready' || busy === true, onClick: applyCapacity }, '应用容量'),
              limitNotice === '' ? null : h('p', { className: 'fsx-feedback fsx-feedback--ok', role: 'status' }, limitNotice),
              limitError === '' ? null : h('p', { className: 'fsx-feedback fsx-feedback--error', role: 'alert' }, limitError))),
          ), // .fsx-cards
          h('div', { className: 'fsx-savebar' },
            h('button', {
              id: 'fsx-save', type: 'button', className: 'fsx-primary', disabled: canSave !== true, onClick: save,
              'aria-busy': busy === true,
            },
              busy === true ? h('span', { className: 'fsx-spinner', 'aria-hidden': 'true' }) : null,
              busy === true ? '保存中…' : '保存设置'),
            h('button', {
              id: 'fsx-save-all', type: 'button', className: 'fsx-secondary',
              disabled: canSaveAll !== true,
              title: allDisabledReason === '' ? '把选中工作区的模型路由与全局开关、模式写入每个已枚举的工作区，没枚举到的条目保持不变' : allDisabledReason,
              onClick: saveAll,
            }, '保存设置到所有工作区'),
            h('p', { className: 'fsx-hint' }, '把选中工作区的模型路由，连同全局开关与委派模式，一次写入所有已枚举的工作区；配置里已有但没枚举到的工作区条目原样保留；成员上限仍是全局单值，请用「应用上限」。'),
            h('p', { className: 'fsx-hint' }, '保存会同时写入全局开关与当前工作区的模型路由。'),
            sharedDisabledReason === '' ? null
              : h('p', { className: 'fsx-hint' }, '保存设置与「保存设置到所有工作区」都暂不可用：' + sharedDisabledReason),
            notice === '' ? null : h('p', { className: 'fsx-feedback fsx-feedback--ok', role: 'status' }, notice),
            error === '' ? null : h('p', { className: 'fsx-feedback fsx-feedback--error', role: 'alert' }, error)));
      }

      // dispatch_judgement 的 keyed 工具行：宿主无 slots 时不影响既有入口注册。
      if (ctx.slots !== null && ctx.slots !== undefined
        && typeof ctx.slots.inject === 'function' && typeof ctx.slots.register === 'function') {
        ctx.slots.inject('tool.call.toolview', function () {
          return ctx.slots.register({ name: 'tool.call.toolview', key: 'dispatch_judgement' }, DispatchJudgementRow);
        });
      }

      ctx.slots.inject('main', function* () {
        yield ctx.slots.register({
          name: 'main', key: PANEL,
          inject: function () { return {}; },
        }, SettingsPanel);
      });

      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL,
          order: 20,
          label: '强制委派',
        }, PanelIcon);
      });

      ctx.slots.inject('conversation.session.header.actions', function () {
        return ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'force-subagent-route',
          order: 30,
          inject: function () { return {}; },
        }, HeaderButton);
      });

      ctx.slots.inject('conversation.hero.options', function () {
        return ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'force-subagent-route',
          order: 100,
          inject: function () { return {}; },
        }, HeroAction);
      });

      ctx.slots.inject('sidebar.workspaces.session.menu.item', function () {
        return ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'force-subagent-route',
          order: 900,
          inject: function () { return {}; },
        }, WorkspaceMenuItem);
      });
    }

    function policyOptionsEmpty(snapshot) {
      if (!isObject(snapshot) || !isObject(snapshot.value)) return false;
      var list = Array.isArray(snapshot.value.allowedModels) ? snapshot.value.allowedModels : [];
      return list.length === 0;
    }

    module.exports = {
      name: ENTRY,
      inject: ['slots', 'configForms', 'layout', 'workspaces', 'sessions', 'remote', 'remote.session'],
      apply: apply,
      __test: {
        buildEffortOptions: buildEffortOptions,
        buildModelOptions: buildModelOptions,
        buildDraft: buildDraft,
        buildSaveOperations: buildSaveOperations,
        buildWorkspacesMutation: buildWorkspacesMutation,
        buildAllWorkspacesMutation: buildAllWorkspacesMutation,
        enumerableWorkspaceKeys: enumerableWorkspaceKeys,
        draftIsValid: draftIsValid,
        invalidRouteLabel: invalidRouteLabel,
        parseMemberLimit: parseMemberLimit,
        parseDepthLimit: parseDepthLimit,
        capacityStatusText: capacityStatusText,
        parseCapacitySnapshot: parseCapacitySnapshot,
        providerGroupOf: providerGroupOf,
        routeOf: routeOf,
        routeText: routeText,
        readWorkspaceState: readWorkspaceState,
        workspaceBySession: workspaceBySession,
        workspaceOf: workspaceOf,
        workspaceKeyOf: workspaceKeyOf,
        workspaceTitleOf: workspaceTitleOf,
        workspacesRecordOf: workspacesRecordOf,
        judgementRowModel: judgementRowModel,
      },
    };

    return module.exports;
  },
});
