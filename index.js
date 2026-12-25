/**
 * dsh-force-subagent — 用 /using-agent-team 命令按会话启用 Agent-Team 强制委派提示。
 *
 * 开关来源与宿主「开启智能体团队协作」按钮（Team mode）双向绑定：
 * - DSH 0.4+ 宿主有 agentTeam 投影（`{ enabled, tasks, ... }`）时以投影为准：
 *   按钮 ON/OFF 写投影，插件 section / 门禁 / 路由注入 / Lead 工具全部读投影；
 *   按钮关即插件关，即使历史 command/run 为 on——唯一例外是窄兼容回退：会话从未出现
 *   `team/mode` 与 `team/task` 事件（只执行过 `/using-agent-team`、从未用过 Team 开关 /
 *   任务板）且旧 command/run 为 enabled 时，投影 `enabled:false` 按旧状态回退（DSH 0.4
 *   无 `team/mode` 事件的投影默认就是 false，不得把存量会话误判为关闭）；一旦出现过
 *   任意 Team 生命周期事件（包括按钮关写的 `team/mode {enabled:false}`）即严格以投影为准；
 * - `/using-agent-team` 命令 handler 在宿主提供 agentTeams.setEnabled 时同步写回根会话的
 *   Team mode（按钮状态），按钮与命令由此保持一致；
 * - 无 agentTeam 投影的旧宿主回退 `command/run` 事件语义
 *   （packages/interaction/commands/src/index.ts:373-378 写入 session 事件日志），
 *   在 systemPrompt.section 的 text(context) 里按会话读取即可，天然隔离、幂等。
 * 成员会话没有自己的 command/run 记录：rc.2 经 ctx.subagents.rootOf 回溯团队 root（Lead）会话开关；
 * 宿主仍暴露 agentTeams.tryMembership 时（rc.1）沿用该判定，行为不变。
 * 命令 handler 返回会话页可见的一行结果，同时投递一条模型可见的 user notice：
 * 带 task 走 agent.steer（空闲起一轮、运行中下一步送达），其余走 agent.inject（不唤醒）。
 * task 随 `command/run` 事件持久在 section 里，直到 `off`；有 Team 投影时仅当最后一次
 * `/using-agent-team <task>` 之后没有 `team/mode {enabled:false}` 才保留（按钮 off→on 不复活旧任务）；
 * 上述窄兼容回退命中时（含带 task 的 legacy）同样原样保留该 task。
 * 不写任何自定义状态。
 * tools/pre-execute：成员侧、flat 模式成员侧与 Lead 侧一律是软门禁（放行 + 投递一次模型可见提醒，复用 agent.inject 通道）；
 * 插件在任何判据下都不返回拒绝结果。监控面 = 「除编排动作（subagent / send_message / wait_agent / todo_write 等）以外的
 * 全部工具」：实现 / 取证 / 执行 / mcp__* 等未枚举工具都按「Lead 亲自下场」处理并照常放行：按阶段（派发前 / 派发后）独立计数，
 * 每段（每条真人消息之后）首次命中立即提醒，之后每累计 GATE_REMIND_EVERY（3）次受门禁调用再提醒一次（1、4、7…），其余命中静默放行；
 * read / grep / glob 仅在本 turn 已派发成员后视为「校验产物」而豁免。计数与 self_work_intent 编排型自查声明（非调研任务且少量定向自查有助更好编排 subagents；调研类任务不得调用 → 本段不计数、不提醒）
 * 都是内存态（WeakMap，宿主重启 / 插件重载即清零，不落盘）：计数键 = 阶段 + 最后一个 turn/start 的下标 + 本轮真人消息条数 N，
 * 用户插话或新的 turn 开始后键变化、自然从 1 重新计数并再提醒；self_work_intent 段键不匹配（下一条真人消息 / 新 turn）即失效恢复
 * ——「派发过一次」不再构成整轮豁免。
 * 注入文案与门禁分类都从本步真实工具面派生（systemPrompt 的 context.toolSet / tools/pre-execute 的 exec.toolSet +
 * ctx.tools.definitions(scope, toolSet)），探测不到时降级为标准档文案并 warn 一次，绝不静态断言工具存在。
 */

import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Schema from '@deepseek-ai/schemastery'

export const name = 'force-subagent'

/**
 * 注入 `tools` 是为了按本步 toolSet 探测真实工具面（见 apply 里的 capabilitiesFor）：
 * 探测不到时走标准档安全默认，不抛异常。宿主服务名为 `tools`
 * （packages/boot/plugin-manager/src/tools.ts:81、packages/core/agent-tool-presentation/src/index.ts:19）。
 */
export const inject = ['commands', 'systemPrompt', 'subagents', 'tools']

/** 默认路由（可被 Config 覆盖）：子代理默认继承 parent 路由（manager.resolveChildAgentOptions），未配置时本地 in-process 子代理落到 DEFAULT_ROUTE。 */
/** 默认路由：未配置时与历史硬编码一致，行为不变。 */
export const DEFAULT_ROUTE = { provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }
/** 兼容旧导出名。 */
export const TEAM_MEMBER_ROUTE = DEFAULT_ROUTE
/** 未配置时的完整默认值。 */
export const DEFAULT_CONFIG = { enabled: true, mode: 'nested', member: { ...DEFAULT_ROUTE }, subagent: { ...DEFAULT_ROUTE }, workspaces: {} }

const routeSchema = () => Schema.object({
  provider: Schema.string().default(DEFAULT_ROUTE.provider),
  model: Schema.string().default(DEFAULT_ROUTE.model),
  reasoningEffort: Schema.string().default(''),
})

/**
 * 可选路由（审查代码模型）：与 routeSchema 的区别是「两段都留空 = 未配置」。
 * 默认值是空串而不是 DEFAULT_ROUTE，是为了让「没配 reviewer」在服务端保持 undefined，
 * 从而回退到 member / subagent 路由；默认值填 DEFAULT_ROUTE 会让每次激活都强制覆盖。
 */
const optionalRouteSchema = () => Schema.object({
  provider: Schema.string().default(''),
  model: Schema.string().default(''),
  reasoningEffort: Schema.string().default(''),
})

const workspaceSchema = () => Schema.object({
  member: routeSchema().default({ ...DEFAULT_ROUTE }),
  subagent: routeSchema().default({ ...DEFAULT_ROUTE }),
  reviewer: optionalRouteSchema().default({ provider: '', model: '' }),
  engineRestart: optionalRouteSchema().default({ provider: '', model: '' }),
})

/**
 * rc.2 起「同时活着的成员数」归 subagent 服务管：profile 条目 `subagent` 的 volatile Config.maxActiveSubagents，
 * 嵌套深度由同一 Config.maxDepth 决定。插件不再写任何 patch 文件，改走 settings 服务写那个命名空间
 * （宿主负责持久化与即时生效）。这里只保留输入护栏。
 */
/** 护栏：一个成员是一个完整 agent 会话，超过这个数量就是误输入。宿主 zod 只有 min(1)，本身没有上限。 */
export const MAX_CAPACITY_LIMIT = 100_000
/** rc.1 之前宿主 bundle 的成员默认值，只用于文案说明，不再写回任何配置层。 */
export const LEGACY_TEAM_MEMBER_DEFAULT = 16

/**
 * Cordis Config：根 volatile，settings 服务据此暴露可写命名空间（namespace = entry id）。
 * 成员容量与嵌套深度不在本命名空间：面板直接读写 `subagent` 命名空间（见 CAPACITY_NS）。
 * 根 .volatile() 级联让各子路径都可经 configForms 读写（宿主 isVolatilePath：schema.meta.volatile → true）。
 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true),
  member: routeSchema().default({ ...DEFAULT_ROUTE }),
  subagent: routeSchema().default({ ...DEFAULT_ROUTE }),
  reviewer: optionalRouteSchema().default({ provider: '', model: '' }),
  engineRestart: optionalRouteSchema().default({ provider: '', model: '' }),
  mode: Schema.string().default('nested'),
  workspaces: Schema.dict(workspaceSchema()).default({}),
}).volatile()

/** 根 volatile 的 Config 会被 Cordis 解析成 Volatile 引用（有 .get()）：读值前统一解包。 */
function unwrapVolatile(value) {
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
}

/** mode 取值非法只警告一次：mode 在每次实时配置解析里都会归一化，逐次 warn 会刷屏。 */
let warnedMode = false

/** mode 归一化：只有字符串 'flat' / 'nested' 是有效取值；缺失、null、空串沿用 fallback；其它取值（拼错、非字符串）warn 一次后回退 'nested'。 */
function normalizeMode(value, fallback, warn) {
  if (value === 'flat' || value === 'nested') return value
  if (value === undefined || value === null || value === '') return fallback
  if (!warnedMode) {
    warnedMode = true
    warn?.(`配置 mode 取值非法（${typeof value === 'string' ? JSON.stringify(value) : typeof value}），已回退 'nested'。`)
  }
  return 'nested'
}

/**
 * 半残可选路由只告警一次：同一处配置在每次实时解析里都会重新归一化，逐次 warn 会刷屏。
 * 去重键是「配置位置」，所以全局 reviewer / engineRestart 与某个 workspaces 条目的同名可选路由各算一次。
 * warn-once 的确切语义：模块级 Set、每进程只提醒一次 —— 同一个配置位置在本进程内第一次半残才告警，
 * 之后无论重新解析多少次（含配置改好后再次半残）都不再重复告警；它不是「每次加载 / 每次解析都提醒」。
 * 跨进程（重启或热重载后重新 apply 插件、模块重新求值）才会重新计数。
 */
const warnedOptionalRouteConfig = new Set()

/** 字符串去空白后非空才返回，否则 undefined。 */
function nonEmpty(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * 路由归一化：缺省或空白的 provider / model 回退 fallback；
 * 只要 value 指定了非空 provider 或 model，绝不继承 fallback.reasoningEffort（防跨模型档位串扰）；
 * 仅当 provider 与 model 均为空时，才允许继承 fallback.reasoningEffort。
 */
export function normalizeRoute(value, fallback) {
  const candidate = unwrapVolatile(value)
  const fields = candidate !== null && typeof candidate === 'object' ? candidate : {}
  const rawProvider = nonEmpty(fields.provider)
  const rawModel = nonEmpty(fields.model)
  const hasOwnRoute = rawProvider !== undefined || rawModel !== undefined
  const provider = rawProvider ?? fallback.provider
  const model = rawModel ?? fallback.model
  const ownEffort = nonEmpty(fields.reasoningEffort)
  const fallbackEffort = nonEmpty(fallback.reasoningEffort)
  const reasoningEffort = hasOwnRoute ? ownEffort : (ownEffort ?? fallbackEffort)
  return reasoningEffort !== undefined ? { provider, model, reasoningEffort } : { provider, model }
}

/**
 * 可选路由归一化：provider 与 model 都是非空字符串才算「配置了」。
 * - 两段都空 / 缺失 / 非法 → undefined：不挂字段，配置结果仍与 DEFAULT_CONFIG 深相等，
 *   对应类型的激活（审查代码 / 引擎重启）因此回退 member / subagent 路由（面板「留空则回退」的口径）。
 * - 只配了一半（只有 provider 或只有 model）→ 忽略整条路由并 warn-once：
 *   半残配置注入出去就是「provider 配了、模型却是继承值」这种最难排查的错位，绝不注入残缺路由。
 */
function optionalRoute(value, location, warn) {
  const candidate = unwrapVolatile(value)
  const fields = candidate !== null && typeof candidate === 'object' ? candidate : {}
  const provider = nonEmpty(fields.provider) ?? ''
  const model = nonEmpty(fields.model) ?? ''
  const reasoningEffort = nonEmpty(fields.reasoningEffort)
  if (provider.length === 0 && model.length === 0) return undefined
  if (provider.length === 0 || model.length === 0) {
    if (!warnedOptionalRouteConfig.has(location)) {
      warnedOptionalRouteConfig.add(location)
      warn?.(`可选路由 ${location} 只配置了一半（provider=${provider === '' ? '空' : JSON.stringify(provider)}、model=${model === '' ? '空' : JSON.stringify(model)}），整条已忽略，对应激活回退 member / subagent 等其它路由。`)
    }
    return undefined
  }
  return reasoningEffort !== undefined ? { provider, model, reasoningEffort } : { provider, model }
}

/** 配置深合并：缺省/非法值回退默认，workspaces 逐项规范化，永不抛。warn 可选，用于 mode 非法取值与半残可选路由（reviewer / engineRestart，均 warn-once）。 */
export function resolveConfig(config, warn) {
  const source = unwrapVolatile(config)
  const root = source !== null && typeof source === 'object' ? source : {}
  const mode = normalizeMode(root.mode, DEFAULT_CONFIG.mode, warn)
  const workspaces = {}
  const rawWorkspaces = unwrapVolatile(root.workspaces)
  if (rawWorkspaces !== null && typeof rawWorkspaces === 'object' && !Array.isArray(rawWorkspaces)) {
    for (const [key, entry] of Object.entries(rawWorkspaces)) {
      if (typeof key !== 'string' || key.length === 0) continue
      const item = unwrapVolatile(entry)
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
      const normalized = {
        member: normalizeRoute(item.member, DEFAULT_CONFIG.member),
        subagent: normalizeRoute(item.subagent, DEFAULT_CONFIG.subagent),
      }
      // 工作区 reviewer 同样是可选的：未配就不挂字段，让 resolveRoute 回退全局 reviewer 或 member / subagent。
      const scopedReviewer = optionalRoute(item.reviewer, `workspaces[${JSON.stringify(key)}].reviewer`, warn)
      if (scopedReviewer !== undefined) normalized.reviewer = scopedReviewer
      // 工作区 engineRestart 同理：未配就不挂字段，回退全局 engineRestart，再回退 member / subagent。
      const scopedEngineRestart = optionalRoute(item.engineRestart, `workspaces[${JSON.stringify(key)}].engineRestart`, warn)
      if (scopedEngineRestart !== undefined) normalized.engineRestart = scopedEngineRestart
      workspaces[key] = normalized
    }
  }
  const resolved = {
    enabled: typeof root.enabled === 'boolean' ? root.enabled : DEFAULT_CONFIG.enabled,
    mode,
    member: normalizeRoute(root.member, DEFAULT_CONFIG.member),
    subagent: normalizeRoute(root.subagent, DEFAULT_CONFIG.subagent),
    workspaces,
  }
  // reviewer 未配置时不挂字段：DEFAULT_CONFIG 里没有这个键，resolveConfig({}) 必须仍与它深相等。
  const reviewer = optionalRoute(root.reviewer, 'reviewer', warn)
  if (reviewer !== undefined) resolved.reviewer = reviewer
  // engineRestart 同理：未配置不挂字段，DEFAULT_CONFIG 深相等契约不变。
  const engineRestart = optionalRoute(root.engineRestart, 'engineRestart', warn)
  if (engineRestart !== undefined) resolved.engineRestart = engineRestart
  return resolved
}

/** 沿 parentSession 上溯的最大层数（防环由 seen 集合额外保证）。 */
const WORKSPACE_TRACE_LIMIT = 8
/** workspaceRegistry 反查失败只警告一次（headless 组合可能根本没有该服务）。 */
let warnedWorkspaceRegistry = false
/**
 * workspace 目录解析降级按原因只警告一次：0.4 environment 路径取不到时避免每次派发刷屏。
 * 去重键是失败原因（配置位置 / failure mode），每进程每种失败只提醒一次。
 */
const warnedWorkspaceDirectory = new Set()

/** 按原因去重的工作区目录降级告警；warn 缺失（直接调用 workspaceKey 未传 logger）时不计数也不告警。 */
function warnWorkspaceDirectoryOnce(warn, reason, detail) {
  if (warnedWorkspaceDirectory.has(reason)) return
  if (typeof warn !== 'function') return
  warnedWorkspaceDirectory.add(reason)
  warn(detail)
}

/**
 * 解析 workspace 记录对应的目录（workspace key 的首选取值），兼容两代宿主形状：
 * 1) 旧形状：workspace.path 是非空字符串 → 直接使用，优先级最高，不查 environments；
 * 2) DSH 0.4+：Workspace 记录不再带 path，目录在 registry.environments 里：
 *    registry.environments.mainDirectory(workspace.defaultEnvironmentId)；
 * 3) 都拿不到目录 → undefined（不抛异常），由调用方决定回退 String(workspace.id)。
 * 任何失败都 fail-open 并按原因 warn-once（每进程每种失败只提醒一次，避免每次派发刷屏）。
 */
function resolveWorkspaceDirectory(workspace, registry, warn) {
  if (workspace === undefined || workspace === null) return undefined
  if (typeof workspace.path === 'string' && workspace.path.length > 0) return workspace.path
  const environmentId = workspace.defaultEnvironmentId
  if (typeof environmentId !== 'string' || environmentId.length === 0) {
    warnWorkspaceDirectoryOnce(
      warn,
      'default-environment-id',
      'workspace 记录缺少 path 与 defaultEnvironmentId，无法解析工作区目录，已 fail-open 回退。',
    )
    return undefined
  }
  let environments
  try {
    environments = registry?.environments
  } catch (error) {
    warnWorkspaceDirectoryOnce(
      warn,
      'environments-read',
      `读取 workspaceRegistry.environments 失败（${error instanceof Error ? error.message : String(error)}），无法解析工作区默认环境目录，已 fail-open 回退。`,
    )
    return undefined
  }
  if (environments === undefined || environments === null || typeof environments.mainDirectory !== 'function') {
    warnWorkspaceDirectoryOnce(
      warn,
      'environments-missing',
      'workspaceRegistry.environments 不可用，无法解析工作区默认环境目录，已 fail-open 回退。',
    )
    return undefined
  }
  let directory
  try {
    directory = environments.mainDirectory(environmentId)
  } catch (error) {
    warnWorkspaceDirectoryOnce(
      warn,
      'main-directory',
      `workspaceRegistry.environments.mainDirectory 失败（${error instanceof Error ? error.message : String(error)}），无法解析工作区默认环境目录，已 fail-open 回退。`,
    )
    return undefined
  }
  if (typeof directory === 'string' && directory.length > 0) return directory
  warnWorkspaceDirectoryOnce(
    warn,
    'main-directory-empty',
    'workspaceRegistry.environments.mainDirectory 返回空路径，无法解析工作区默认环境目录，已 fail-open 回退。',
  )
  return undefined
}

/**
 * workspaceKey 语义：优先工作区目录（旧形状 workspace.path；DSH 0.4+ 经
 * workspaceRegistry.environments.mainDirectory(defaultEnvironmentId) 解析），
 * 注册 id 仅在确实拿不到目录时兜底；页面与宿主必须同一取值。
 * options.registry = workspaceRegistry 服务（可选，旧形状 path 不需要）；
 * options.warn = 降级告警回调（可选，通常是 ctx.logger.warn）。
 */
export function workspaceKey(workspace, options = {}) {
  if (workspace === undefined || workspace === null) return undefined
  const directory = resolveWorkspaceDirectory(workspace, options?.registry, options?.warn)
  if (directory !== undefined) return directory
  if (workspace.id !== undefined && workspace.id !== null) return String(workspace.id)
  return undefined
}

/** 该 workspace 列表项的 sessionIds 是否包含给定 id。 */
function workspaceHasSession(workspace, id) {
  const sessionIds = workspace?.sessionIds
  return Array.isArray(sessionIds) && sessionIds.includes(id)
}

/** session.cwd 优先，宿主 Session 另暴露 header.cwd。 */
function sessionCwd(session) {
  if (typeof session?.cwd === 'string' && session.cwd.length > 0) return session.cwd
  const headerCwd = session?.header?.cwd
  return typeof headerCwd === 'string' && headerCwd.length > 0 ? headerCwd : undefined
}

/**
 * 解析会话所属工作区的 key：
 * 1) session.id ∈ workspace.sessionIds；
 * 2) 否则沿 session.header.parentSession 上溯（≤8 层，seen 防环）；
 * 3) 否则 session.cwd === workspace 目录（旧形状 path / 0.4 environments.mainDirectory）；
 * 4) 否则用 session.cwd 本身（未注册目录按目录隔离）；
 * 5) 拿不到 session/cwd → undefined（回退全局默认）。
 * workspaceRegistry 缺失、反查抛错、环境目录解析失败一律 fail-open，按原因只 warn 一次。
 */
export function workspaceKeyFor(ctx, session) {
  if (session === undefined || session === null) return undefined
  let registry
  try {
    registry = ctx?.get?.('workspaceRegistry')
  } catch (error) {
    if (!warnedWorkspaceRegistry) {
      warnedWorkspaceRegistry = true
      ctx?.logger?.warn?.(`[force-subagent] 读取 workspaceRegistry 失败，工作区路由回退全局默认：${error instanceof Error ? error.message : String(error)}`)
    }
    registry = undefined
  }
  let workspaces = []
  if (registry !== undefined && registry !== null) {
    try {
      const listed = typeof registry.list === 'function' ? registry.list() : undefined
      if (Array.isArray(listed)) workspaces = listed
    } catch (error) {
      if (!warnedWorkspaceRegistry) {
        warnedWorkspaceRegistry = true
        ctx?.logger?.warn?.(`[force-subagent] workspaceRegistry.list 失败，工作区路由回退全局默认：${error instanceof Error ? error.message : String(error)}`)
      }
      return undefined
    }
  }
  const warn = (detail) => ctx?.logger?.warn?.(`[force-subagent] ${detail}`)
  const keyFor = (workspace) => workspaceKey(workspace, { registry, warn })
  const seen = new Set()
  let cursor = session
  for (let depth = 0; depth <= WORKSPACE_TRACE_LIMIT && cursor !== undefined && cursor !== null; depth += 1) {
    const id = cursor.id
    if (typeof id === 'string' && id.length > 0) {
      if (seen.has(id)) break
      seen.add(id)
      const hit = workspaces.find((workspace) => workspaceHasSession(workspace, id))
      if (hit !== undefined) return keyFor(hit)
    }
    const parentId = cursor?.header?.parentSession
    if (typeof parentId !== 'string' || parentId.length === 0) break
    // 先用父会话 id 比对登记表：父会话对象未加载时也能命中，不必依赖 sessions.get。
    const parentHit = workspaces.find((workspace) => workspaceHasSession(workspace, parentId))
    if (parentHit !== undefined) return keyFor(parentHit)
    cursor = ctx?.get?.('sessions')?.get?.(parentId)
  }
  const cwd = sessionCwd(session)
  if (cwd === undefined) return undefined
  const byPath = workspaces.find((workspace) => resolveWorkspaceDirectory(workspace, registry, warn) === cwd)
  if (byPath !== undefined) return keyFor(byPath)
  return cwd
}

/**
 * 路由解析：工作区覆盖优先，否则回退全局同类路由。
 * member / subagent 一定存在（resolveConfig 逐项补默认），所以这两类永远返回一个完整路由。
 * reviewer / engineRestart 是可选路由：工作区条目没有 → 全局同名路由；全局也没有 → undefined，
 * 由调用方回退 baseKind（member / subagent）路由。判定口径对各可选路由完全一致，不分叉。
 */
export function resolveRoute(settings, key, kind) {
  if (settings === undefined || settings === null) return undefined
  const scoped = key !== undefined && settings.workspaces !== undefined ? settings.workspaces[key] : undefined
  if (scoped !== undefined && scoped !== null && scoped[kind] !== undefined) return scoped[kind]
  return settings[kind]
}

/**
 * 审查代码激活的识别（reviewer 路由的判据）。三段判定，从严到宽，绝不因文案里出现「审查」二字就误判：
 * 1) 显式给了 name：只认名字本身（reviewer / reviewer-1 / code-reviewer / adversarial-reviewer /
 *    review / code-review / code-review-1）。给了非 reviewer 的名字就是明确的命名意图，
 *    即使 label 写着「实现审查代码模型」也不改判 —— 名字优先，且 name 不可命中时绝不回落到 label。
 * 2) 没有 name 时看 request.agentPreset（宿主 preset id 与成员名同一套语法）。
 * 3) 都没有（未命名 subagent / workflow）才看 label，且只认「这条 label 本身就是一条审查指令」的写法：
 *    判定必须锚定在 label 开头（只容忍前置空白与 please 礼貌前缀），审查词组之后紧跟结尾或分隔符。
 *    禁止在 label 的任意位置做子串匹配：「修复 code review 面板的崩溃」「实现 code review 能力」
 *    「给 code-review 加个按钮」「修复 code review 的 bug」里的 code review 是待处理的对象，
 *    不是这条任务自身的意图。误判代价不对称 —— 假阳性会把实现类任务送进「审查代码模型」（有害），
 *    假阴性只是回退到该激活原本的 member / subagent 路由（安全）。
 *    所以本判据严格优先，宁可漏判，绝不因文案里某处出现 code review 就认定审查任务。
 */
const REVIEWER_NAME_RE = /^(?:[a-z0-9-]+-)?reviewer(?:-\d+)?$|^(?:code-)?review(?:-\d+)?$/
// label 判据锚定在开头：^\s*(?:please\s+)? 只容忍前置空白与礼貌前缀，不是放宽子串匹配。
// 旧版另有一条非锚定的 REVIEWER_LABEL_PHRASE_RE（/\bcode[\s_-]+review(?:er)?\b/，任意位置子串匹配），
// 它把实现类 label 误判成审查任务，已删除；锚定的 code…review 词组由本条覆盖。
// 裸 review / reviewing 不得带任意宾语：宾语是可选的时「review 需求文档」「review the docs」
// 「review 配置迁移」也会命中，与本判据「宁可漏判」的口径不符。故要么整条 label 到此结束，
// 要么紧跟冒号或左括号且其后只有「数字」轮次编号并到此结束（词族 round|pass|iter|iteration|轮|第|批|次
// + 可选空白 + 可选 # + 必需数字，或裸 #?数字：review: round 2 / review (2) 命中；
// review: round two / review: 3rd / review: 第 2 轮 / review: 批次 7 / review: round 2 附加说明 不命中），要么后接明确的代码审查宾语
// （可带冠词 the/this/that/a/an + code|diff|pr|changes|impl…|patch|commit|pull request）。
const REVIEWER_LABEL_RE = /^\s*(?:please\s+)?(?:code[\s_-]*review(?:er)?|review(?:ing)?\s+(?:the\s+|this\s+|that\s+|a\s+|an\s+)?(?:code|diff|pr|changes|impl\w*|patch|commit|pull request)|review(?:ing)?(?:[ \t]*$|[ \t]*[:：(（][ \t]*(?:(?:round|pass|iter|iteration|轮|第|批|次)[ \t]*#?\d+|#?\d+)[)）]?[ \t]*$)|代码审查|审查代码|对抗审查|代码评审|评审代码)(?:$|[\s:：\-—(（])/i

// 排查类 label 判据（与 REVIEWER_LABEL_RE 正交）：只认「无 name、无 agentPreset 命中」时，
// label 的主旨就是一场排查 / 找问题 / 只读审计——锚定在开头（^\s*(?:please\s+)? 只容忍前置空白与礼貌前缀），
// 中文排查 / 找问题 / 只读审计词组 + 英文绑定代码/问题/根因宾语的排查 / 诊断 / 审计 / 排障词组，
// 词组后紧跟结尾或分隔符。
// A/B 边界（收窄通过新增/修正负向前瞻完成，正向前缀词族不动）：
//   A 类 = 任务的主旨就是找问题 → reviewer 路由：排查 bug / 根因定位 / 缺陷 / 安全 / 架构审计 / 故障诊断 / 代码问题调查；
//   B 类 = 实现类任务开工前的前置勘察 / 摸底 / 理解（摸清代码结构、定位相关文件、理解现有实现、调研后再开发）→ 判 false，
//   仍走预设的成员 / 子代理路由，不得把勘察误判为排查流。
// 凡不确定就判 false（宁可漏判而非宁可误判），回退 member / subagent 路由由宿主负责。
// 排他否定前瞻（加在 ^\s*(?:please\s+)? 之后、仅保护本分支）：
//   1) 中文基础：label 含「排查/定位/诊断/审计/调查 并」或「并 修复/修改/改写/解决/实现/重构/开发」即判 false；
//      + 分隔符/连接词后直接跟修复/实现动词（如「代码审计：修复 SQL 注入」「问题排查 - 开发新功能」）亦判 false；
//   2) 英文：分隔符/连词（and / then / to / for）后紧跟 fix / patch / implement / resolve / refactor / update / edit / develop / build / add 亦判 false，
//      且 to / for 之后还可再追加勘察/理解动词（understand / learn / study / inspect / survey / explore / review / prepare / read），
//      如「investigate the code to understand it」「audit codebase to review it」「investigate the codebase to prepare for refactor」；
//      或 bug / issue / error / crash / failure 后紧跟 fix / fixes / fixing / patch / patching 亦判 false；
//   3) 开发对象词拦截：20 个中文前缀 / 英文短语组后紧跟冒号/空白/破折号 + 开发对象词（中文工具/面板/页面/功能/能力/脚本/系统/平台/服务/插件/开发/实现/修复/改造/重构，15 项；
//      英文 tool/.../modules）亦判 false——连接符容忍冒号/空白/破折号，
//      否则「只读审计: 面板」「代码排查: 工具开发」「代码审计: 功能开发」会漏网；
//      「按钮」不静态排除（避免误杀 A 类正例「问题排查：按钮无响应」），仅在紧跟开发/实现类对象词（工具/面板/页面/功能/能力/脚本/系统/平台/服务/插件/组件/开发/实现/修复/改造/重构）时由紧邻前瞻⑤之后的条件前瞻拦下，不静态并入上面的 15 词。
//   4) 勘察/理解意图拦截（B 类）：label 含中文勘察动词族（勘察|摸底|调研|摸清|探查|探索|了解|熟悉|读懂|通读|梳理|初步掌握|先看一下|先看一下这个|看一下|看一眼）、
//      中文结构/现状对象（代码结构|结构|架构|现有实现|实现细节|现状|方案；「设计」刻意不收录，见下方词表注释）、
//      英文勘察动词族（recon|explore|survey|understand|familiarize|look into|inspect|assess|prepare|learn|walk through|read through）、
//      英文结构对象（structure|design|architecture|implementation details|how\s+\S+\s+works|codebase structure）之一即判 false。
//      注：结构对象不要求勘察动词配合——否则「只读审计 一下现有实现」这类无显式勘察动词的摸底 label 会漏网；A 类正例与 R18 反例都不含结构对象 / 勘察动词，不会误判。
const REVIEWER_INVESTIGATION_ZH_PREFIX = '问题排查|故障排查|缺陷排查|根因排查|代码排查|排查问题|排查故障|排查缺陷|排查根因|找问题|查找问题|定位问题|根因分析|故障诊断|代码诊断|代码审计|安全审计|架构审计|只读审计|只读排查'
const REVIEWER_INVESTIGATION_EN_PREFIX = '(?:(?:code|security|architecture|root[\\s_-]*cause)\\s+(?:audit|investigation|triage|diagnosis|troubleshooting)|(?:investigat|diagnos|audit|troubleshoot)(?:e|ing)?\\s+(?:the\\s+|this\\s+|that\\s+|a\\s+|an\\s+)?(?:code|codebase|repo|repository|diff|pr|changes|bug|bugs|issue|issues|error|errors|crash|crashes|failure|failures|root[\\s_-]*cause|problem|problems))'
// 勘察 / 理解意图词表（B 类：实现任务开工前的勘察 / 摸底 / 理解 —— 摸清代码结构、定位文件、理解现有实现，主旨不是找问题）
const REVIEWER_RECON_ZH_VERBS = '勘察|摸底|调研|摸清|探查|探索|了解|熟悉|读懂|通读|梳理|初步掌握|先看一下|先看一下这个|看一下|看一眼'
// 「模块」「设计」刻意不收录进结构对象词表：它们是分析对象名的高频组成部分（「代码审计：日志采集模块」是对该模块做分析、
// 「代码审计：instrument 埋点设计」「代码审计：压测工具设计」是对 X 的设计做审查，都属 A 类排查 / 审计正例），
// 静态收录会把这类纯分析 label 误拦成勘察回退默认路由；
// B 类反例「代码排查: 先看一下这个模块」由勘察动词族（看一下）兜住，「了解设计 / 熟悉设计 / 梳理设计 / 摸底设计」类
// 勘察意图由勘察动词族（了解|熟悉|梳理|摸底|调研…）兜住，其余结构 / 现状对象不受影响。
const REVIEWER_RECON_ZH_OBJECTS = '代码结构|结构|架构|现有实现|实现细节|现状|方案'
const REVIEWER_RECON_EN_VERBS = 'recon\\b|explore|survey|understand|familiarize|look into|inspect|assess|prepare\\b|learn|walk through|read through'
const REVIEWER_RECON_EN_OBJECTS = 'structure|design|architecture|implementation details|how\\s+\\S+\\s+works|codebase structure'
// 修 / 实现动词与勘察 / 理解动词共用一套英文前瞻（收窄一律通过新增/修正负向前瞻完成，正向前缀词族不动）
const REVIEWER_FIX_VERBS = 'fix|patch|implement|resolve|refactor|update|edit|develop|build|add'
const REVIEWER_RECON_VERBS_EN = 'understand|learn|study|inspect|survey|explore|review|prepare|read'
// 复合修复/实现拦截与开发对象词拦截均为「^...(?:前瞻)*(?:前缀)(?:结尾/分隔符)」形式，无嵌套量词：
// [\s\S]* 只做线性回溯，50,000 字符基准实测 < 10ms（见 tests / 本轮验证）。
const REVIEWER_INVESTIGATION_LABEL_RE = new RegExp(
  '^\\s*(?:please\\s+)?' +
  '(?![\\s\\S]*(?:(?:排查|定位|诊断|审计|调查)并|并(?:修复|修改|改写|解决|实现|重构|开发)))' +
  '(?![\\s\\S]*(?:[:：\\-—,/&、，]|然后|再)[ \\t]*(?:修复|修改|改写|解决|实现|重构|开发))' +
  '(?![\\s\\S]*(?:[:：\\-—,/&]|\\b(?:and|then|to|for)\\b)[ \\t]*(?:(?:the|a|an)\\s+)?(?:' + REVIEWER_FIX_VERBS + '|' + REVIEWER_RECON_VERBS_EN + ')\\b)' +
  '(?![\\s\\S]*\\b(?:bug|issue|error|crash|failure)\\s+(?:fix|fixes|fixing|patch|patching)\\b)' +
  '(?![\\s\\S]*(?:' + REVIEWER_INVESTIGATION_ZH_PREFIX + ')[\\s:：\\-—]*(?:工具|面板|页面|功能|能力|脚本|系统|平台|服务|插件|开发|实现|修复|改造|重构))' +
  '(?![\\s\\S]*(?:' + REVIEWER_INVESTIGATION_ZH_PREFIX + ')[\\s:：\\-—]*按钮[\\s:：\\-—]*(?:工具|面板|页面|功能|能力|脚本|系统|平台|服务|插件|组件|开发|实现|修复|改造|重构))' +
  '(?![\\s\\S]*(?:' + REVIEWER_INVESTIGATION_EN_PREFIX + ')[\\s:：\\-—]*(?:tool|tools|panel|panels|button|buttons|page|pages|feature|features|capability|capabilities|script|scripts|ui|dashboard|dashboards|log|logs|widget|widgets|module|modules)\\b)' +
  '(?![\\s\\S]*(?:' + REVIEWER_RECON_ZH_VERBS + '|' + REVIEWER_RECON_ZH_OBJECTS + '|' + REVIEWER_RECON_EN_VERBS + '|' + REVIEWER_RECON_EN_OBJECTS + '))' +
  '(?:' + REVIEWER_INVESTIGATION_ZH_PREFIX + '|' + REVIEWER_INVESTIGATION_EN_PREFIX + ')' +
  '(?:$|[\\s:：\\-—(（])',
  'i'
)

// 实操动词排他判据（三段语义，用户原话为唯一判据）：
//   「进行实操的模型都是用默认的 subagent 模型，那种靠瞪眼把问题瞪出来的任务才使用审查模型。」
//   1) 纯「瞪眼」分析型（只读代码 / 看 diff / 纯推理找问题，不跑命令、不复现、不改文件）→ reviewer 路由（审查代码模型）；
//   2) 实操型（跑命令、复现、抓日志、读运行时输出、跑测试、连服务调试、改代码）→ 默认 member / subagent 模型；
//   3) 实现任务开工前的勘察 / 摸底 / 理解 → 默认模型。
// 为什么实操必须走默认模型：误判的代价不对称——假阳性会把要跑命令、复现、抓日志的成员送进「审查代码模型」
// （审查模型只适合纯推理，实操成员进去干不动活，正是用户投诉的「实操子代理被送进审查模型」）；
// 假阴性只是回退默认 member / subagent 路由，安全。与上方 REVIEWER_INVESTIGATION 判据同一口径：
// label 任意位置命中任一实操动词即判 false，不再看审查 / 排查前缀（前缀词族放行实操宾语正是此前误命中 true 的根因）。
// 只作用于 label 分支（无 name、无 agentPreset 命中）；name / agentPreset 分支在其之前已返回，R9 name 优先契约不受影响。
// 动词必须带宾语（或属工具专名）——避免把代码标识符 / 模块名误判为实操动作：终审残差 B 的根因正是裸动词把
// 「debug 模块」「observer 模式」「run 循环」「trace 采样」「调试器」「复现步骤」「重启后状态」这类代码标识符
// 当成了实操动词，把纯分析任务误杀出 reviewer 路由（如「代码审查：debug 模块的实现」应判 true）。
//   · 英文动词族一律与明确实操宾语配对（run the failing tests / debug the crash / reproduce the bug / trace the
//     request / restart the service / observe the logs / profile the memory…），宾语前容忍冠词与至多两个形容词；
//     裸词只保留本身即实操的词：工具专名（curl / gdb / strace）、attach / instrument / execut、collect|capture…logs、
//     stress-test、node *.js、perf record|top|stat；profiling 另带介词语境兜底（with / by / via / using profiling——
//     靠瞪眼不会「profiling」，investigate crash with profiling 仍是实操）。
//   · 实操宾语必须覆盖测试类型与包管理器命令：中文动词族 跑|运行|执行 的宾语表除 测试|用例|脚本|命令|程序|压测 外，
//     还须含 e2e|集成测试|集成用例|单元测试|单元用例|回归测试|冒烟测试|全量测试|接口测试——「跑一下 e2e」「跑单元测试」
//     「运行集成测试」「执行 npm test」都是明显实操；动词与宾语之间容忍 一下|一遍|个|几|全部|所有 等量词与空白；
//     执行另绑包管理器 / 构建命令（npm|pnpm|yarn|pytest|node|go test|make|mvn|gradle|./…）；
//     连库调试是实操：连(上)? 数据库|db|mysql|postgres|redis|mongodb|中间件；perf 除 record|top 外还有 stat。
//   · 中文动词族并对标识符形态加否定前视：
//     调试(?![器]) 放过「调试器」、复现(?![步骤]) 放过「复现步骤」、断点(?!(?:逻辑|续)) 放过「断点逻辑 / 断点续传」、
//     采样(?!(?:逻辑|率)) 放过「采样逻辑 / 采样率计算」（「用 perf 采样」的采样后不是率，仍照判实操）、
//     重启绑定服务类宾语（重启服务 / 重启进程…）放过「重启后状态恢复逻辑」。
//   · 裸词必须排除标识符语境：部署 / 压测 / 加日志 / 抓包 / attach / instrument / curl / gdb / strace 这些词同时是
//     代码标识符与审查对象的高频成分（「代码审查：attach 钩子实现」「代码审查：curl 封装实现」「代码审查：部署配置审查」
//     「代码审计：压测工具设计」「代码审计：instrument 埋点设计」都是纯审查而非实操），
//     故对其加负向前瞻：词后 6 字符内一旦出现标识符类名词
//     （模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑）即不判实操；
//     排除只认「词 + 近邻标识符名词」，「部署到测试环境复现」「压测复现内存泄漏」「用 strace 跟一下」等近邻没有
//     标识符名词的实操仍照判 false，不会矫枉过正。
// 结构性判据（S1–S5，本轮新增）：为何从「动词 + 宾语枚举」改为结构性判据——
//   枚举判据的宾语表（e2e|集成测试|单元测试|测试|用例|脚本|命令|程序|压测…）永远补不完：终检证明补了
//   e2e/集成/单元仍漏「跑 smoke test」「执行 cargo test」「用 ab 压一下服务」「top 看 CPU」——
//   runner（cargo/bazel/jest/phpunit/…）、CLI 工具（top/netstat/wrk/…）、英文测试类型词是开放集合，
//   枚举永远列不全，而漏判代价不对称（实操成员被送进审查模型）。结构性判据 = 有界、可证、线性回溯的模式：
//   S1 动词 + ASCII 命令串：跑|运行|执行 后接 1–3 个 ASCII token（[a-zA-Z0-9._/-]，含 . / - 以覆盖 ./x.sh
//      与路径），后接分隔符/结尾前瞻——任意 runner 都命中，无需枚举 runner；token 类仅 ASCII，
//      「执行 呢」之类绝不命中。token 串必须写成 [tok]+(?:\s+[tok]+){0,2}（\s+ 强制真实分隔）：
//      天真的 (?:[tok]+\s*){1,3} 允许 \s* 取空，同一段长 ASCII 串可被组合式切分，失败时 O(n²) 级回溯爆炸；
//      此写法失败回溯对 token 长度线性（50k 单 token 失败形态实测验证）。
//   S2 CLI 工具专名组：perf/strace/ltrace/gdb/lldb/curl/wget/ab/wrk/hey/siege/jmeter/locust/k6/vegeta/
//      tcpdump/wireshark/tshark/top/htop/atop/vmstat/iostat/netstat/ss/lsof/sar/dstat/traceroute/ping/dig/nslookup
//      本身即实操（无需宾语）；右边界用 (?![\w-]) 而非 \b，防 top-level 这类连字符标识符被拆出工具名；
//      裸词必须排除标识符语境：词后 6 字符内出现 REVIEWER_IDENTIFIER_CONTEXT（标识符成分词 + 分析类名词，
//      与 S3 共用同一常量）即不判实操——「代码审查：top 模块的实现」是审查对象不是命令，
//      「问题排查：top 看 CPU」才是实操；「代码审查：netstat 输出解析」词后是分析名词（输出 / 解析），
//      同样是审查对象而非跑 netstat。
//   S3 英文测试类型词组：unit/integration/e2e/smoke/regression/performance/benchmark/load/stress/acceptance
//      + tests/testing/suite/run/specs——「run integration test」「stress test」无需逐词枚举测试类型；
//      同款标识符语境排除窗（与 S2 共用 REVIEWER_IDENTIFIER_CONTEXT）：「代码审查：unit test 的组织方式」
//      词后 6 字符内是分析名词（组织），审查的是测试的组织方式，不是「跑 unit test」实操；
//      「问题排查：跑 smoke test」词后无分析名词，照判实操（S4 亦兜底）。
//   S4 中文动词 + 英文测试名：跑|运行|执行 + unit/integration/e2e/smoke/regression/benchmark/performance（± test）
//      ——「跑 smoke test」「执行 performance」命中。
//   S5 口语实操：抓(一下|个)包、压一下/压一压/打一下/打流量/施压——同样带标识符语境排除窗
//      （「代码审计：抓包钩子设计」是审查抓包钩子的设计而非抓包；「问题排查：抓包」是实操）。
//      注：S5 与 W1（抓包|加日志|压测|部署 中文窗）、W2（curl / strace / gdb / attach / instrument 中文窗）
//      的排除窗维持原词表，不并入 REVIEWER_IDENTIFIER_CONTEXT 的分析类名词——「抓一下包看输出」
//      「压一下服务看输出」是跑命令读输出的实操，扩窗会把它们放过（代价不对称：假阳性有害、假阴性安全）。
// 中文宾语表保留（它是中文动词的宾语侧，有界且条目少），本轮补「单元」（「跑单元」缩写是终检类别反例）；
// 枚举的漏网由 S1–S5 兜底：任何「动词 + 命令状宾语」形态都被结构性判据接住。
// 修改 / 改代码族带定长否定前视（lookbehind）：「不修改代码 / 禁止修改代码 / 不要改代码」这类只读约束是纯分析而非实操，
// 仍须判 true（R17 正例「问题排查：只读取证，不修改代码」）；漏拦否定式属假阴性，回退默认路由，安全方向。
// 所有量词有界或单段线性（\w* / \S* / \s* 均为单段线性回溯，无嵌套无界量词；标识符语境排除窗 [\s\S]{0,6} 定长；
// S1 token 串以 \s+ 强制真实分隔，失败回溯对 token 长度线性而非组合式切分），
// 100,000 字符超长输入（含实操词、重复「不修改代码」、50k ASCII token）实测 < 10ms（见验收）。
// S2 / S3 共用「标识符 / 分析语境」排除词表（常量引用，天然同步；窗口 [\s\S]{0,6} 定长，无回溯放大）：
//   · 为什么共用：S2 的工具专名（netstat / top / gdb…）与 S3 的英文测试词组（unit test / smoke test…）
//     都可能只是被审查的代码标识符而非实操动作——「代码审查：netstat 输出解析」「代码审查：unit test 的
//     组织方式」都是纯分析；两侧必须同一套语境词表，否则同一类「标识符 + 分析名词」形态会因判据不同而侧漏
//     （S2 已扩窗放过、S3 无窗误杀，正是本轮两类残余误杀的根因）。
//   · 词表构成：标识符成分词（模块 / 实现 / 设计 / 封装 / 钩子 / 类 / 函数 / 方法 / 组件 / 配置 / 方案 / 率 /
//     续传 / 逻辑 + hook / wrapper / helper + 英文 module / implementation / design / class / function / method /
//     listener）+ 本轮补入的分析类名词（输出 / 解析 / 组织 / 分层 / 覆盖 / 含义 / 语义 / 命名 / 写法 / 原理 / 机制 / 报表）。
//   · 分析类名词逐条验证（15 个候选 × false 侧全语料 164 条 + 疑似实操探针，模拟加词实测）：
//     15 个候选对 false 侧全语料（20 实操 + 4×25 矩阵 + 既有 false 组）均零破坏；
//     12 个入表——输出 / 解析 / 组织 / 分层 / 覆盖 5 个为修复所必需（分别对应「netstat 输出解析」与 S3 三条），
//     含义 / 语义 / 命名 / 写法 / 原理 / 机制 / 报表 7 个无实操探针翻转（「netstat 看含义」类形态本身即分析而非实操）；
//     结构 / 统计 / 指标 3 个被否决——探针实测会放过「tcpdump 看包结构」「vmstat 统计内存」「top 看指标」
//     这类跑命令读输出的实操，违反「不得放过实操」的代价不对称原则。
const REVIEWER_IDENTIFIER_CONTEXT = '模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑|module|implementation|design|class|function|method|listener|输出|解析|组织|分层|覆盖|含义|语义|命名|写法|原理|机制|报表'

const REVIEWER_HANDSON_LABEL_RE = new RegExp(
  '复现(?![步骤])|(?:跑|运行|执行)(?:一下|一遍|个|几|全部|所有)?\\s*(?:e2e|集成测试|集成用例|单元测试|单元用例|单元|回归测试|冒烟测试|全量测试|接口测试|测试|用例|脚本|命令|程序|压测)|执行(?:一下)?\\s*(?:npm|pnpm|yarn|pytest|node|go\\s+test|make|mvn|gradle|\\.\\/\\S+)|执行一下|(?:抓包|加日志|压测|部署)(?![\\s\\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑))|抓.{0,8}日志|看.{0,6}日志|读.{0,6}日志|打印.{0,10}日志|采集.{0,8}日志|加(?:个|些)?打印|调试(?![器])|断点(?!(?:逻辑|续))|压力测试|重启(?:一下|一次)?(?:服务|服务器|应用|程序|进程|容器)|连上.{0,6}服务器|连(?:上)?\\s*(?:数据库|db|mysql|postgres|redis|mongodb|中间件)|观察.{0,10}现象|观察.{0,10}日志|(?<![不别勿没未非修])(?<!禁止)(?<!不要)(?<!不用)(?<!不可)(?<!不得)(?<!无需)(?<!无须)(?<!不许)(?:修改|改)代码|采样(?!(?:逻辑|率))|(?:curl|\\bstrace\\b|\\bgdb\\b|\\battach\\b|\\binstrument\\w*)(?![\\s\\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑))|\\bstress[\\s-]*test\\w*|\\bexecut\\w*|\\bcollect\\w*.{0,15}\\blogs?\\b|\\bcaptur\\w*.{0,15}\\blogs?\\b|\\breproduc\\w*\\s+(?:the\\s+|this\\s+|that\\s+|a\\s+|an\\s+)?(?:bug|issue|error|crash|failure|timeout|problem|behaviou?r|500|regression)|\\brun(?:ning)?\\s+(?:(?:the|a|an|this|that)\\s+)?(?:\\w+\\s+){0,2}?(?:tests?|suites?|scripts?|commands?|builds?|lint|specs?|e2e|unit)\\b|\\bdebug(?:ging)?\\s+(?:the\\s+|this\\s+|that\\s+|a\\s+|an\\s+)?(?:crash|issue|error|bug|service|process|handler|app|server|test|code|build)\\b|\\btrac\\w*\\s+(?:the\\s+|a\\s+|an\\s+|this\\s+)?(?:request|calls?|process|execution|flow)\\b|\\brestart\\w*\\s+(?:the\\s+|a\\s+|an\\s+)?(?:service|server|app|process|daemon|container)\\b|\\bobserv\\w*\\s+(?:the\\s+|a\\s+|an\\s+)?(?:behaviou?r|logs?|output|response|failure)\\b|\\bprofil\\w*\\s+(?:the\\s+|a\\s+|an\\s+)?(?:memory|cpu|performance|flamegraph|app|process|allocation)\\b|\\b(?:with|by|via|using)\\s+profil\\w*\\b|\\bperf\\s+(?:record|top|stat)\\b|\\bnode\\s+\\S*\\.js\\b|(?:跑|运行|执行)(?:一下|一遍|个|几|全部|所有)?\\s*[a-zA-Z0-9._\\/\\-]+(?:\\s+[a-zA-Z0-9._\\/\\-]+){0,2}(?=[\\s:：，,。]|$)|\\b(?:perf|strace|ltrace|gdb|lldb|curl|wget|ab|wrk|hey|siege|jmeter|locust|k6|vegeta|tcpdump|wireshark|tshark|top|htop|atop|vmstat|iostat|netstat|ss|lsof|sar|dstat|traceroute|ping|dig|nslookup)(?![\\w-])(?![\\s\\S]{0,6}(?:' +
  REVIEWER_IDENTIFIER_CONTEXT +
  '))|\\b(?:unit|integration|e2e|smoke|regression|performance|benchmark|load|stress|acceptance)\\s+(?:tests?|testing|suite|run|specs?)\\b(?![\\s\\S]{0,6}(?:' +
  REVIEWER_IDENTIFIER_CONTEXT +
  '))|(?:跑|运行|执行)\\s*(?:一下\\s*)?(?:unit|integration|e2e|smoke|regression|benchmark|performance)\\s*(?:test|tests)?|抓(?:一下|个)?包(?![\\s\\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑|module|implementation|design|class|function|method|listener))|(?:压一下|压一压|打一下|打流量|施压)(?![\\s\\S]{0,6}(?:模块|实现|设计|封装|钩子|hook|wrapper|helper|类|函数|方法|组件|配置|方案|率|续传|逻辑|module|implementation|design|class|function|method|listener))',
  'i'
)

const normalizedName = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '')

/**
 * @param spec - 宿主 SubagentActivationSpec（rc.2 扁平形状：name? / label / provider 同在顶层）。
 * @param request - 与 spec 同源或它的 request 包装；只用其中的 agentPreset 作为身份线索。
 * @returns 是否应按 reviewer 路由注入模型。
 */
export function isReviewerActivation(spec, request) {
  const name = normalizedName(spec?.name)
  if (name !== '') return REVIEWER_NAME_RE.test(name)

  const preset = normalizedName(request?.agentPreset)
  if (preset !== '' && REVIEWER_NAME_RE.test(preset)) return true

  const label = typeof spec?.label === 'string' ? spec.label.trim() : ''
  if (label === '') return false
  // 实操排他先于审查 / 排查判据：label 任意位置命中实操表达（复现 / 跑测试 / 抓日志 / 调试 / 压测 / 部署 /
  // 重启服务 / 修改代码 / curl / reproduce the bug / run the tests / debug the crash / profile the memory…——
  // 动词必须带宾语或属工具专名，避免把代码标识符误判为实操，详见 REVIEWER_HANDSON_LABEL_RE 注释）就是实操任务——
  // 用户唯一判据：进行实操的模型都用默认的 subagent 模型——直接判 false 回退默认 member / subagent 路由，
  // 不再看审查 / 排查前缀，否则要跑命令、抓日志的成员会被送进审查代码模型。
  // 只作用于本分支：name / agentPreset 已在上面返回，name 优先契约（R9）不受影响。
  if (REVIEWER_HANDSON_LABEL_RE.test(label)) return false
  // 未命名激活把 reviewer 直接写在 label 里（宿主允许 label 就是成员名）时同样算审查任务；
  // 仍然只认整条 label 就是一个 reviewer 名字，不做子串匹配。
  // 两条判据都必须锚定：任何一条都不许退化成「label 里某处出现 code review」。
  return REVIEWER_LABEL_RE.test(label) || REVIEWER_INVESTIGATION_LABEL_RE.test(label) || REVIEWER_NAME_RE.test(label.toLowerCase())
}

/**
 * 引擎重启激活的识别（engineRestart 路由的判据）。与 isReviewerActivation 同一套三段判定
 * （name → agentPreset → label），同样从严到宽：REVIEWER_NAME_RE 与 ENGINE_RESTART_NAME_RE
 * 互不命中对方家族的普通名字（engine-restart 系名字绝不命中 reviewer 判据，反之亦然）；
 * 唯一交叠是 engine-restart-reviewer / reviewer-engine-restart 这类复合名——两者都命中时
 * apply 内先判 engineRestart，判定确定性由该顺序保证。
 * 1) 显式给了 name：只认名字本身——engine-restart、engine-restart-minor、engine-restart-major、
 *    engine-restart-2、engine-restart-basalt（连字符 kebab 作用域后缀均可）。给了非引擎重启的
 *    名字就是明确的命名意图，即使 label 写着「重启引擎」也不改判——名字优先，且 name 不可命中时绝不回落到 label。
 * 2) 没有 name 命中时看 request.agentPreset（宿主 preset id 与成员名同一套语法）；preset 不命中时
 *    仍看 label（与 reviewer 的 R10 口径一致：preset 是弱信号）。
 * 3) 才看 label，且只认「这条 label 自身以引擎重启指令开头」的写法：锚定在开头
 *    （^\s*(?:please\s+)? 只容忍前置空白与礼貌前缀），engine…restart 词组之后紧跟结尾或分隔符。
 *    「restart the engine」「重启 worker-1」「engine-restartx」等一律不命中。
 *    误判代价不对称：假阳性把普通子代理送进引擎重启专用模型（不合意图），假阴性只是回退该激活
 *    原本的 member / subagent 路由（安全），所以判据严格优先、宁可漏判。
 */
const ENGINE_RESTART_NAME_RE = /^(?:[a-z0-9-]+-)?engine-restart(?:-[a-z0-9]+)*$/
// label 判据锚定在开头：^\s*(?:please\s+)? 只容忍前置空白与礼貌前缀，不是放宽子串匹配。
const ENGINE_RESTART_LABEL_RE = /^\s*(?:please\s+)?engine[\s_-]*restart(?:$|[\s:：\-—(（])/i

/**
 * @param spec - 宿主 SubagentActivationSpec（rc.2 扁平形状：name? / label / provider 同在顶层）。
 * @param request - 与 spec 同源或它的 request 包装；只用其中的 agentPreset 作为身份线索。
 * @returns 是否应按 engineRestart 路由注入模型。
 */
export function isEngineRestartActivation(spec, request) {
  const name = normalizedName(spec?.name)
  if (name !== '') return ENGINE_RESTART_NAME_RE.test(name)

  const preset = normalizedName(request?.agentPreset)
  if (preset !== '' && ENGINE_RESTART_NAME_RE.test(preset)) return true

  const label = typeof spec?.label === 'string' ? spec.label.trim() : ''
  if (label === '') return false
  return ENGINE_RESTART_LABEL_RE.test(label)
}

/** 宿主 Session 的 id：Session.id 与 SessionHeader.id 同源（core/session/src/types.ts:95 起）。 */
function sessionIdOf(session) {
  const direct = session?.id
  if (typeof direct === 'string' && direct.length > 0) return direct
  const headerId = session?.header?.id
  return typeof headerId === 'string' && headerId.length > 0 ? headerId : undefined
}

/**
 * 读取会话「当前模型选择」，口径与宿主自身判定所用模型完全一致：
 * modelSelection 投影的 wire 视图是 `{ lastUsed, next }`，`next = pending ?? lastUsed`
 * （packages/core/agent/src/model-selection.ts:86-89），与宿主 AgentModel.recordedSelection 的
 * `pending ?? lastUsed`（同文件 :117-120）等价；只比 provider + model，与宿主 sameRoute 同一判据
 * （同文件 :42-44）——reasoningEffort 本来就被注入逻辑删掉，不参与比较。
 * 读通道用宿主公开的投影读面 `ctx.sessionProjections.snapshot(session)`（生产先例：
 * packages/api/session-controller/src/control.ts:67；该单元由 core/agent-loop/src/index.ts:334 注册）。
 * @param preloaded - 可选：同一次激活里 agentTeam 投影读取复用结果
 *   （`{ snapshot }` 或 `{ error }`，仅 snapshot-only 旧宿主由 activationCommandState 传入；
 *   该 snapshot 必须是不带 keys 的 `snapshot(session)` 全量读，values 同时含 agentTeam 与
 *   modelSelection——带 `['agentTeam']` 的过滤读不可复用，会丢掉 modelSelection）。
 * @returns {provider, model}，或 undefined（服务缺失 / 该单元未注册 / provider|model 不成对
 *   —— 判定不了就不比较，也不 warn）；ctx.get 或 snapshot 抛错时把 error 交给 onFailure，由调用方 warn 一次。
 */
export function sessionModelSelection(ctx, session, onFailure, preloaded) {
  if (session === undefined || session === null) return undefined
  const report = (error) => {
    if (typeof onFailure === 'function') onFailure(error)
  }
  let projections
  try {
    projections = ctx?.get?.('sessionProjections')
  } catch (error) {
    report(error)
    return undefined
  }
  if (projections === undefined || projections === null || typeof projections.snapshot !== 'function') return undefined
  let snapshot
  if (preloaded !== undefined && preloaded !== null) {
    if (preloaded.error !== undefined) {
      report(preloaded.error)
      return undefined
    }
    snapshot = preloaded.snapshot
  } else {
    try {
      snapshot = projections.snapshot(session)
    } catch (error) {
      report(error)
      return undefined
    }
  }
  const view = snapshot?.values?.modelSelection
  const selection = view?.next ?? view?.lastUsed
  const provider = selection?.provider
  const model = selection?.model
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** 会话里已登记的 Team 成员 childId 集合（agent-team 在 startActivation 前写 team/member 事件，member.id === childId）。 */
/** 读取失败的会话：同一 session 只告警一次，避免每次激活都刷屏。 */
const memberReadFailures = new WeakSet()

export function memberIds(sessionLike, onFailure) {
  const ids = new Set()
  try {
    const events = readEvents(sessionLike)
    if (!Array.isArray(events)) return ids
    for (const event of events) {
      const id = event?.type === 'team/member' ? event?.data?.member?.id : undefined
      if (typeof id === 'string') ids.add(id)
    }
  } catch (error) {
    if (typeof onFailure === 'function') {
      const key = sessionLike !== null && typeof sessionLike === 'object' ? sessionLike : undefined
      if (key === undefined || !memberReadFailures.has(key)) {
        if (key !== undefined) memberReadFailures.add(key)
        onFailure(error)
      }
    }
    return new Set()
  }
  return ids
}

/**
 * 「已完成成员」判定。宿主 team/task 事件是整值快照（task-board.ts:208 每次变更 appendAndFlush 一条），
 * 同一 task 会有多条快照，所以「当前状态」按 task.id 只认最后一条；「曾完成过」扫全部快照。
 * finished(m) = 曾完成过(m) AND 当前无在办(m)：
 * - 曾完成过：任一条快照 `ownerId === m && status ∈ {completed, deleted}`，永久置位、不清除。
 *   reopen 会清 owner（task-board.ts:170 withoutOwner），若不记历史，Lead 就能「reopen → 旧成员自 claim」绕过门禁。
 * - 当前无在办：最后快照里不存在 `ownerId === m && status ∈ {pending, in_progress}`。
 * 只认在 team/member 事件里登记过的成员：Lead 不在其中（宿主 projection.ts:344 合成 lead 行），Lead 永远不会被判 finished。
 * rc.2 起宿主不再写 team/member（成员就是委派树里的 subagent）：候选集退化为 team/task 快照出现过的 ownerId，
 * 并用 rootId 把 Lead 自己排除（rc.2 的任务 owner 可以是 root 的 Session id）。
 * 零任务成员 → 曾完成过不成立 → 永不 finished。failed 成员不在本判定范围。
 * @param events - Lead（root）会话事件数组。
 * @param rootId - 团队 root（Lead）的会话 id；rc.2 用它排除 Lead，rc.1 形状（有 team/member 登记）不受影响。
 * @returns {{ finished: Set<string>, idsByName: Map<string, string> }} idsByName 把模型侧 target / owner 名字映射成成员 id（宿主 roster.ts:42-53 用名字寻址）。
 */
export function finishedMembers(events, rootId) {
  const idsByName = new Map()
  const lastTask = new Map()
  const everDone = new Set()
  const owners = new Set()
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.type === 'team/member') {
      const member = event?.data?.member
      if (typeof member?.id === 'string' && typeof member?.name === 'string') idsByName.set(member.name, member.id)
      continue
    }
    if (event?.type !== 'team/task') continue
    const task = event?.data?.task
    const ownerId = task?.ownerId
    if (typeof task?.id === 'string') lastTask.set(task.id, task)
    if (typeof ownerId === 'string') {
      owners.add(ownerId)
      if (task?.status === 'completed' || task?.status === 'deleted') everDone.add(ownerId)
    }
  }
  const openByOwner = new Map()
  for (const task of lastTask.values()) {
    const ownerId = task?.ownerId
    if (typeof ownerId !== 'string' || typeof task?.id !== 'string') continue
    if (task?.status === 'pending' || task?.status === 'in_progress') openByOwner.set(ownerId, (openByOwner.get(ownerId) ?? 0) + 1)
  }
  // 有 team/member 登记（rc.1）就只认登记过的成员；没有登记（rc.2）就认任务快照里的 ownerId，并排除团队 root。
  const candidates = idsByName.size > 0
    ? idsByName.values()
    : Array.from(owners).filter((ownerId) => ownerId !== rootId)
  const finished = new Set()
  for (const memberId of candidates) {
    if (everDone.has(memberId) && !openByOwner.has(memberId)) finished.add(memberId)
  }
  return { finished, idsByName }
}

/**
 * 成员名 → 成员 id 的统一解析：已完成成员门禁的两个寻址口（send_message 的 agent、team_task_update 的 owner）共用。
 * 先看看板事件登记过的名字表（rc.1 的 team/member，roster.ts:42-53）；rc.2 不再写 team/member，
 * 名字是模型侧的，宿主自己经 subagents.resolveName 解析成 Session id（roster.ts），门禁按同一口径解析一次。
 * 两条路都拿不到就返回 undefined：按「判不了就不提醒」的既有 fail-open 口径放行，不 warn。
 */
async function memberByName(name, idsByName, ctx, agent, signal) {
  if (typeof name !== 'string' || name.length === 0) return undefined
  const registered = idsByName.get(name)
  if (registered !== undefined) return registered
  const subagents = ctx.get('subagents')
  if (typeof subagents?.resolveName !== 'function') return undefined
  try {
    return String(await subagents.resolveName(agent, name, signal))
  } catch (error) {
    // 名字解析不了（树里没有这个名字）就不是判定对象：按「判不了就不提醒」的既有口径放行，不 warn。
    void error
    return undefined
  }
}

/**
 * 会话在 Agent-Team 里的身份。
 * rc.1：宿主 `agentTeams.tryMembership` 还在时直接沿用，'lead' / 'teammate' / undefined 三种语义原样不变。
 * rc.2：该 API 已删除（docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents），改由委派树推导：
 *   ctx.subagents.rootOf(agent) 给出团队 root（Lead）会话；root 自身是 'lead'，
 *   root 的直接子级（delegationDepth === 1）就是团队成员，更深的后代返回 undefined，
 *   与旧版「provider 子代理没有 membership」同一条口径：不套成员门禁，也不套 Lead 门禁。
 * 身份来源缺失（服务没有 tryMembership 也没有 rootOf）或解析抛错时返回 undefined 并调用 onFailure，
 * 由调用方 fail-open 只 warn 一次；「不是成员」不是故障，不会触发 onFailure。
 * @param ctx - 宿主上下文。
 * @param agent - 待判定的 Agent。
 * @param onFailure - 身份来源不可用时的回调（只用于真正的不可用，不用于「非成员」）。
 * @returns { role, root, name? } 或 undefined。
 */
export function resolveMembership(ctx, agent, onFailure) {
  if (agent === undefined || agent === null) return undefined
  let agentTeams
  try {
    agentTeams = ctx?.get?.(AGENT_TEAMS_SERVICE)
  } catch (error) {
    onFailure?.(`服务 ${AGENT_TEAMS_SERVICE} 读取失败：${errText(error)}`)
    return undefined
  }
  if (typeof agentTeams?.tryMembership === 'function') {
    try {
      return agentTeams.tryMembership(agent)
    } catch (error) {
      onFailure?.(`服务 ${AGENT_TEAMS_SERVICE} 的 tryMembership 抛错：${errText(error)}`)
      return undefined
    }
  }
  // 没有 tryMembership 才走 rc.2 推导；两条路都没有就是身份不可用。
  let subagents
  try {
    subagents = ctx?.get?.('subagents')
  } catch (error) {
    onFailure?.(`服务 subagents 读取失败：${errText(error)}`)
    return undefined
  }
  if (typeof subagents?.rootOf !== 'function') {
    onFailure?.(`既无 ${AGENT_TEAMS_SERVICE}.tryMembership（rc.2 已删除），subagents 服务也没有 rootOf，无法判定成员身份`)
    return undefined
  }
  let root
  try {
    root = subagents.rootOf(agent)
  } catch (error) {
    onFailure?.(`subagents.rootOf 抛错：${errText(error)}`)
    return undefined
  }
  if (root === undefined || root === null) return undefined
  if (root === agent || root.id === agent.id) return { role: 'lead', root }
  if (delegationDepth(agent) !== 1) return undefined
  return { role: 'teammate', root, name: agent.name ?? String(agent.id) }
}

/** 会话在委派树里的深度：优先会话头 delegationDepth；读不到时只认「父会话就是 root」这一种可判定情形。 */
function delegationDepth(agent) {
  const headerDepth = agent?.session?.header?.delegationDepth
  if (Number.isSafeInteger(headerDepth) && headerDepth >= 0) return headerDepth
  return undefined
}

/** 该 Agent 是否就是团队 root（Lead）。 */
function isTeamRoot(ctx, agent) {
  const membership = resolveMembership(ctx, agent)
  return membership?.role === 'lead'
}

// 包裹标记打在包装函数自身（不是原方法）：dispose 后原方法不带标记，二次 apply 才会重新包裹；Symbol.for 让重复加载共用同一标记。
const ROUTE_WRAPPED = Symbol.for('force-subagent.team-member-route')

const COMMAND_NAME = 'using-agent-team'
const SECTION_NAME = 'force-subagent:agent-team'
// director 的 orchestrate section 用 55；57 相邻但不与宿主 SECTION_ORDERS 撞值。
const SECTION_ORDER = 57

// ── 工具面能力探测与分档文案（R1/R2）──────────────────────────────────────────────────────────
// 旧实现的根因：nudge 静态写死 team_task_create / 旧 spawn 工具名 / interrupt_agent 等名字，rc.2 里其中
// 若干不存在或默认关闭 → 模型拿到无法执行的指令，只好自己干。现在所有文案都由「本会话真实工具面」派生。

/**
 * 探测用的工具名标记：只在这里写死 rc.2 的真实注册名，其它地方一律先探测再引用。
 * - subagent / subagent_fork：tool-subagent 按加载期 toolName 注册（默认 `subagent`，
 *   packages/subagent/tool-subagent/src/index.ts:49-52），Web/Desktop 预设同时提供 `subagent_fork`
 *   （docs/tool-catalog.md:45）；
 * - send_message / list_agents / wait_agent / interrupt_agent：
 *   packages/subagent/tool-subagent-control/src/{index,list-agents,wait-agent}.ts，
 *   interrupt_agent 受配置层 `interrupt: false` 控制（内置配置已关闭，docs/tool-catalog.md:46）；
 * - todo_write：packages/todo/tool-todo/src/index.ts:137；workflow：docs/tool-catalog.md:2705；
 * - team_task_*：packages/team/tool-agent-team/src/index.ts:118-234，每个工具都带 `{ when: enabled(agent) }`，
 *   **必须带本步 toolSet 探测**（packages/core/tools/src/index.ts:239-241：省略 toolSet 只读注册期可见集合），
 *   否则 Team 开关 OFF 时会把 team_task_* 判成存在——这是本任务最容易踩的假阳性。
 */
const TOOL_MARKERS = Object.freeze({
  board: 'team_task_create',
  boardList: 'team_task_list',
  interrupt: 'interrupt_agent',
  subagent: 'subagent',
  fork: 'subagent_fork',
  send: 'send_message',
  list: 'list_agents',
  wait: 'wait_agent',
  todo: 'todo_write',
  workflow: 'workflow',
})

/**
 * 探测失败时的安全默认（standard 档）：只承诺 rc.2 稳定存在的委派名词。
 * 刻意不承诺 team_task_*（需要 Team 开关）、rc.1 的旧 spawn 工具（rc.2 已删除）——这两类正是旧文案把模型逼去自己干活的根因。
 * 能力字段是三态：true = 探测到确实存在，false = 探测到确实不存在，undefined = 未确认。
 * 未确认只能写中性表述，绝不做「本会话没有这个工具」的否定断言，也不点名它。
 * interrupt 留 undefined：interrupt_agent 默认注册、但可被配置关掉
 * （packages/subagent/tool-subagent-control/src/index.ts:30 的 `interrupt` 默认 true、:118-120 关成 false 时不注册），
 * 探测失败时无从确知，所以既不承诺、也不否定。
 */
const STANDARD_CAPABILITIES = Object.freeze({
  probed: false,
  board: false,
  interrupt: undefined,
  subagent: true,
  fork: true,
  send: true,
  list: true,
  wait: true,
  todo: true,
  workflow: true,
})

/** 工具名集合 → 能力快照（只记录文案与门禁真正会用到的能力）。 */
const capabilitiesFromNames = (names) => ({
  probed: true,
  board: names.has(TOOL_MARKERS.board),
  interrupt: names.has(TOOL_MARKERS.interrupt),
  subagent: names.has(TOOL_MARKERS.subagent),
  fork: names.has(TOOL_MARKERS.fork),
  send: names.has(TOOL_MARKERS.send),
  list: names.has(TOOL_MARKERS.list),
  wait: names.has(TOOL_MARKERS.wait),
  todo: names.has(TOOL_MARKERS.todo),
  workflow: names.has(TOOL_MARKERS.workflow),
})

/**
 * 文案档位（R2）：
 * - team：team_task_create 真实可见 → 保留看板式流程；
 * - standard：没有看板但有 subagent / subagent_fork → todo_write 任务板 + 派成员；
 * - none：连 subagent 都探测不到 → 直说「没有委派能力，直接执行」，不静默，也不教不存在的工具。
 */
const delegationTier = (caps) => (caps.board ? 'team' : caps.subagent || caps.fork ? 'standard' : 'none')

/** 「拆解 + 登记」的写法：只写当前档位真实存在的工具名。 */
const planningHint = (caps) => (delegationTier(caps) === 'team'
  ? '先用 team_task_create 把工作拆成互不依赖的小任务（blocked_by 只写真实依赖、write_scopes 互斥）并登记看板'
  : caps.todo
    ? '先把工作拆成互不依赖的小任务（写范围互斥、依赖只写真实依赖），用 todo_write 登记任务板'
    : '先把工作拆成互不依赖的小任务（写范围互斥、依赖只写真实依赖），并把各自的写范围写进派发说明')

/** 能力三态 → 工具名：只有确认存在（true）才点名；未确认（undefined）与确认没有（false）都不点名。 */
const knownTool = (caps, key) => (caps[key] === true ? TOOL_MARKERS[key] : '')

/** 本会话真实存在的委派动词串（传入的 key 里真实存在的那些），一个都没有就是空串。 */
const dispatchTools = (caps, ...keys) => keys.map((key) => knownTool(caps, key)).filter((tool) => tool !== '').join(' / ')

/** 「再派一个新成员」的写法：动词只取真实存在的派发动词，都没有就不点名。 */
const relaunchPhrase = (caps) => { const verb = dispatchTools(caps, 'subagent', 'fork').split(' / ')[0]; return verb === '' ? '再派一个新成员' : `再 ${verb} 派一个新成员` }

/** 批量拉齐成员的写法：同上，只点名真实存在的派发动词。 */
const launchPhrase = (caps) => { const verb = dispatchTools(caps, 'subagent', 'fork').split(' / ')[0]; return verb === '' ? '一次并行拉起全部成员' : `并行 ${verb} 一次拉起全部成员` }

/** 「不再唤醒已完成成员」的写法：探测到 send_message 才点名它，否则只说纪律。 */
const wakePhrase = (caps) => (caps.send === true ? `向它 ${TOOL_MARKERS.send} 唤醒` : '唤醒它')

/** 等待纪律的写法：探测到 wait_agent 才点名它；确认没有就说没有；未确认只讲纪律、不点名、不否定。 */
const waitAdvice = (caps) => (caps.wait === true
  ? `仅在确实被阻塞时才 ${TOOL_MARKERS.wait} 一次（同一 turn 不得连续两次）`
  : caps.wait === false ? '本会话没有等待成员结果的工具：阻塞时先推进可做的工作'
    : '阻塞时最多等一次，同一 turn 不得连续两次')

/** 「派发」的写法：只写本档真实存在的委派工具名；fork 只在探测到 subagent_fork 时才出现。 */
const dispatchHint = (caps) => {
  const launch = knownTool(caps, 'subagent') || knownTool(caps, 'fork')
  const inherit = caps.subagent === true && caps.fork === true ? `（需要继承本会话上下文用 ${TOOL_MARKERS.fork}）` : ''
  const track = caps.list === true ? `用 ${TOOL_MARKERS.list} 记下成员名` : '记下每个成员的名字'
  return `再在单轮内并行 ${launch} 拉起全部初始成员${inherit}，${track}，不要串行建一个等一个`
}

/**
 * Lead 提醒里的门禁规则：明确「派发过也不整轮豁免」，并给出只含真实工具名的出路。
 * 不枚举取证 / 实现工具名——被点名的工具由提醒正文按当次真实调用给出。
 */
const leadGateSentence = (caps, optOutReady = false) => `【Lead 委派提醒，每轮都会生效】你自己动取证 / 实现 / 执行类工具（含 mcp__* 等插件工具）时，无论本轮是否已经派发成员，每段（每条真人消息之后）首次命中受门禁工具立即收到一条前缀 [team-gate] 的提醒，之后每累计 ${GATE_REMIND_EVERY} 次受门禁调用会再提醒一次，工具照常执行；只有 read / grep / glob 在本轮已派发后视为校验、不再提醒。正确做法：${planningHint(caps)}，${dispatchHint(caps)}。用户插话或收到新消息开新一轮后同一判据会再提醒一次。${optOutReady ? `仅在按系统提示【先判断：自己先调研还是直接派发】得出「任务不是调研类且你少量定向调研有助更好编排 subagents」时，才可调用 ${SELF_WORK_TOOL}({ reason }) 声明并关闭本段提醒（下一条真人消息后自动恢复）；调研 / 排查 / 对比 / 评估类任务必须派发 subagents，不得调用；忘记委派时不要调用。` : ''}`

/** Lead nudge；关闭强制委派时由 promptText 返回空串。 */
const leadNudge = (caps, optOutReady = false) => {
  if (delegationTier(caps) === 'none') {
    return '本会话已启用 Agent-Team 强制委派提示（/using-agent-team off 可关闭），但本会话没有探测到委派工具（subagent / subagent_fork 都不可用）：没有委派能力，直接执行任务即可，不要声称已派发成员，也不要调用不存在的委派工具。若宿主本应提供委派能力，检查 subagent 服务是否加载与派发深度上限（maxDepth）；门禁只做提醒、不阻断任何工具调用。'
  }
  const parts = ['本会话已启用 Agent-Team 强制委派提示（/using-agent-team off 可关闭）。Lead：不要独自完成整个任务；']
  parts.push(`【先判断：自己先调研还是直接派发】收到任务后，在调用任何工具前先按下面顺序逐项判断、再行动（有步骤、有条理地思考后再做判断）：① 任务本身是否属于调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询？是 → 必须把工作拆成子任务交给 subagents 去做，你不先自行调研。② 不是调研类（实现、修改、配置、部署、修复等）→ 再判断：为拆出互不依赖的小任务并写清范围，你还缺哪些关键信息（模块边界 / 现有实现 / 写范围 / 依赖）？你先做少量定向调研能否显著帮助更好地拆分与编排 subagents？能 → 只做编排必需的最小范围调研（不顺手把任务做完），随后立即派发；不能 → 直接派发。${optOutReady ? `③ 只有第 ② 步得出「需要」时才可调用 ${SELF_WORK_TOOL}（reason 写明：任务类型、缺少的编排信息、自查范围、自查后如何拆分派发），本段提醒关闭（下一条真人消息后自动恢复）；调研类任务不得调用 ${SELF_WORK_TOOL}。` : '③ 若选择自己先调研，只做编排必需的最小范围调研，随后立即派发；调研类任务不得自己先调研。'}以上【先判断】三步逐项过完再行动。${optOutReady ? '三步【先判断】逐项过完后、在调用任何其他工具之前，必须先调用 dispatch_judgement 工具（task_type / path / reason）声明【先判断】的结果与理由，以工具调用 UI 呈现给用户；不要写成可见回复正文的纯文本，也不要只写在内部思考里。' : ''}`)
  parts.push(`${planningHint(caps)}，`)
  parts.push(`${dispatchHint(caps)}；`)
  parts.push('开发类任务中审查代码的成员 / 子代理建议命名为 reviewer（如 name: "reviewer"）；只有纯"瞪眼"分析型的子代理（只读代码、看 diff、纯推理找问题，不跑命令、不复现、不改文件）才命名为 reviewer / reviewer-1 / *-reviewer 以分配审查代码模型；要跑命令、复现、抓日志、跑测试、连服务调试或改代码的实操型排查，以及实现任务开工前的勘察 / 摸底，一律用普通命名（worker-1、debugger、investigator 等）走预设成员 / 子代理模型；严禁把整支队伍统一命名 reviewer。无 name 的 workflow 等纯分析型任务以「代码审查:」「代码审计:」这类明确的分析型前缀命名 label。')
  parts.push(`然后先推进可做的工作，${waitAdvice(caps)}，收到结果立即处理；你只做架构、拆解、调度、仲裁与最终验收，细节实现全部派发。`)
  if (caps.send === true) parts.push(`派活与追问统一用 ${TOOL_MARKERS.send}({ agent: 成员名, message: 内容 })。`)
  parts.push(caps.list === true
    ? `${TOOL_MARKERS.list} 不带参数（rc.2 签名）。`
    : caps.list === false
      ? '本会话没有列出成员的工具，按派发时宿主返回的成员名寻址成员。'
      : '本会话是否提供列出成员的工具未确认，按派发时宿主返回的成员名寻址成员。')
  parts.push(caps.interrupt === true
    ? `成员完成后可用 ${TOOL_MARKERS.interrupt} 收敛；宿主不提供删除成员的入口，不要声称删除成员。`
    : caps.interrupt === false
      ? `成员交回结果后不再${wakePhrase(caps)}、不复活已完成成员；${relaunchPhrase(caps)}承接新活。本会话没有中断成员的工具，不要声称中断或删除成员。`
      : `成员交回结果后不再${wakePhrase(caps)}、不复活已完成成员；${relaunchPhrase(caps)}承接新活。本会话是否提供中断成员的工具未确认，不要声称中断或删除成员。`)
  parts.push(leadGateSentence(caps, optOutReady))
  return parts.join('')
}

/** flat 模式追加在 Lead nudge 之后的一节：成员收敛动作 + 宿主无删除成员 API 的事实。 */
const flatLeadAppendix = (caps) => {
  if (delegationTier(caps) === 'none') return ''
  const verbs = dispatchTools(caps, 'subagent', 'fork', 'workflow')
  const addressHint = caps.list === true ? `${TOOL_MARKERS.list} 不带参数；` : ''
  const parts = ['\n\n【flat 模式：只用成员，不派子代理】成员就是你在委派树里直接派出的成员，每个成员自己执行分到的任务；成员再调 ' + verbs + ' 会被门禁放行但立即提醒。']
  if (caps.send === true) parts.push(`${addressHint}用 ${TOOL_MARKERS.send}({ agent: 成员名, message: 内容 }) 给成员派活，同一个成员名持续可寻址。`)
  parts.push(`你每收到一条成员消息，先判定该成员本次任务是否完成：已完成 → 不再${wakePhrase(caps)}、不复用该成员，需要新活就${relaunchPhrase(caps)}；未完成 → 继续给它派活。`)
  parts.push(caps.interrupt === true
    ? '已完成成员可用 interrupt_agent 中断其当前 turn。'
    : caps.interrupt === false
      ? '本会话没有中断成员的工具：成员完成后你只能不再唤醒它，不要声称中断或删除成员。'
      : '本会话是否提供中断成员的工具未确认：成员完成后你只能不再唤醒它，不要声称中断或删除成员。')
  parts.push('宿主没有删除成员的 API（没有删除工具），委派记录仍然存在——不要声称或假装删除成员。')
  parts.push(`构建团队时把工作拆成互不依赖的小任务（写范围互斥、依赖只写真实依赖），在单轮内${launchPhrase(caps)}，不要串行建一个等一个。`)
  parts.push('flat 不放宽 Lead 门禁：门禁规则与 nudge 正文相同，成员自己执行工具不受该提醒约束。')
  return parts.join('')
}

/** 成员 nudge：flat 整段替换（成员自己执行），nested 让成员继续派子代理；两档都只提真实工具。 */
const memberNudge = (caps, mode) => {
  const dispatchedBy = knownTool(caps, 'subagent') || knownTool(caps, 'fork')
  const head = caps.probed
    ? `你是 Agent-Team 成员（rc.2：你就是 Lead 直接派出的一个成员${dispatchedBy === '' ? '' : `（由 ${dispatchedBy} 派出）`}，${caps.list === true ? `靠 ${TOOL_MARKERS.list} 给出的 agent 名` : '靠 Lead 派发时记下的成员名'}被寻址）。`
    : '你是 Agent-Team 成员（本会话委派工具面未能探测，按 rc.2 标准工具面说明）。'
  if (delegationTier(caps) === 'none') {
    return `${head}本会话没有探测到委派工具（subagent / subagent_fork 都不可用）：直接执行分给你的任务即可（read / grep / glob 取证、write / edit 改代码、bash 跑命令与跑测试都由你完成），完成后${caps.send === true ? `用 ${TOOL_MARKERS.send} ` : ''}把结果交回 Lead。`
  }
  const board = caps.board ? 'team_task_*' : caps.todo ? 'todo_write' : ''
  if (mode === 'flat') {
    const verbs = dispatchTools(caps, 'subagent', 'fork', 'workflow')
    const parts = [`${head}flat 模式：本团队只用成员、不派子代理；${verbs} 会被门禁放行但立即提醒，你自己执行分给你的任务——read / grep / glob 取证、write / edit 改代码、bash 跑命令与跑测试都由你完成。`]
    if (board) parts.push(`用 ${board} 登记进度；`)
    parts.push(caps.send === true ? `完成后用 ${TOOL_MARKERS.send}({ agent: 成员名, message: 结果 }) 把结果交回 Lead，由 Lead 判定完成。` : '完成后把结果交回 Lead，由 Lead 判定完成。')
    parts.push(caps.interrupt === true ? `Lead 可能用 ${TOOL_MARKERS.interrupt} 收敛你。` : '宿主没有删除成员的 API，不要声称或假装删除成员。')
    parts.push(`你所在团队的构建方式：Lead 把工作拆成互不依赖的小任务并在单轮内${launchPhrase(caps)}，所以你只管自己这一小块，做完立即交回，不要等其它成员。`)
    return parts.join('')
  }
  const orchestration = [dispatchTools(caps, 'subagent', 'fork', 'workflow'), board, knownTool(caps, 'send'), knownTool(caps, 'wait'), knownTool(caps, 'list'), knownTool(caps, 'interrupt')]
    .filter((entry) => entry !== '').join(' / ')
  const parts = [`${head}本会话的 Lead 已启用强制委派提示（/using-agent-team off 可关闭）：除编排类与只读工具（${orchestration} / job_* / skill / read / grep / glob）外，其余工具会被门禁放行但立即提醒，仍必须委派；你只是编排者，加载必需技能后，本轮第一个业务工具调用必须是委派，拆分子任务（写范围互斥）后单轮批量派发`]
  parts.push(board ? `并在 ${board} 登记；` : '；')
  parts.push('判断标准逐成员适用：只有纯"瞪眼"分析型的下级子代理（只读代码推理，不跑命令、不复现、不改文件）才设为审查员（name 用 reviewer / reviewer-1 / *-reviewer）；要跑命令、复现、抓日志、跑测试、连服务调试或改代码的实操型子代理用普通命名走预设模型，不得命名 reviewer；实现任务开工前的勘察 / 摸底子代理同样用普通命名走预设模型，不得命名 reviewer；')
  parts.push(`宿主对委派深度有硬上限（subagent 服务的 maxDepth），派不出就是它太小，回报 Lead 调整而不是自己硬撑；只有 read、grep、glob 可自己用来校验产物，自己只做拆分、合并与校验；${waitAdvice(caps)}，收到结果立即处理。`)
  return parts.join('')
}

/** 开启且带 task 时，section 在 nudge 之后追加持续有效的任务段。 */
const TASK_PREFIX = '\n\n本会话任务（/using-agent-team 下达，持续有效）：'

/**
 * 命令 notice 也按档分文案：none 档的 section 已经说「没有委派能力、直接执行」，
 * notice 再命令「实现与测试必须委派」就是同一轮里两条互相打架的指令。
 * 档位只取自探测成功的快照（caps.probed === true）：
 * - 一条都没探过（命令是本会话第一个动作，section 与门禁都还没跑）或探测失败只拿到安全默认 → 中性句：
 *   既不承诺「能委派 / 必须委派」，也不断言「没有委派工具」，把能力判断让给同轮随后装配的 section，
 *   同轮两条指令因此不可能互相矛盾；
 * - 探测成功才按 none / 非 none 分档：none 才否定，非 none 才要求委派。
 * - dispatch_judgement 提示只在工具真正注册成功（ready，两个 Lead 工具共用 optOutToolReady）且非 none 档时出现；
 *   未就绪时不点名该工具、不保留旧正文要求，none 档也不加（与「直接执行」矛盾）。
 */
const leadClause = (caps, ready = false) => (caps === undefined || caps.probed !== true
  ? '本会话已开启 Agent-Team 强制委派提示；本会话的真实工具面尚未确认，是否具备委派能力以本轮系统提示的 Agent-Team 段为准。'
  : delegationTier(caps) === 'none'
    ? '但本会话未检测到委派工具，强制委派提示不生效：没有委派能力，直接执行任务即可，不要声称已派发成员（本会话真实工具面见系统提示的 Agent-Team 段）。'
    : `你是 Lead：只做架构、拆解、调度、仲裁与最终验收；实现与测试（以及找问题 / 排查类工作）必须委派——只有纯"瞪眼"分析型的排查子代理（只读代码推理，不跑命令、不复现、不改文件）才命名为 reviewer（如 name: "reviewer" / "reviewer-1"）以分配审查代码模型；要动手的实操型排查用普通命名走预设成员 / 子代理模型，实现任务开工前的勘察 / 摸底同样走预设模型；决策口径：任务本身是调研/排查/对比/评估类必须派发 subagents，非调研类任务若你少量定向自查能显著帮助更好编排，可按系统提示【先判断】步骤先做最小范围调研再派发（本会话真实可用的委派工具见系统提示的 Agent-Team 段）。${ready ? '三步【先判断】逐项过完后、在调用任何其他工具之前，必须先调用 dispatch_judgement 工具（task_type / path / reason）声明【先判断】的结果与理由，以工具调用 UI 呈现给用户；不要写成可见回复正文的纯文本，也不要只写在内部思考里。' : ''}`)

const ENABLED_REMINDER = (caps, ready = false) => `【强制委派提醒】用户通过 /using-agent-team 开启本会话的 Agent-Team 强制委派（持续到 /using-agent-team off）。${leadClause(caps, ready)}`
const ENABLED_TASK_REMINDER = (task, caps, ready = false) => `【强制委派提醒】用户通过 /using-agent-team 开启本会话的 Agent-Team 强制委派，并下达任务（本会话持续有效，/using-agent-team off 关闭）：\n${task}\n${leadClause(caps, ready)}`
const DISABLED_REMINDER = '【强制委派提醒已关闭】用户执行 /using-agent-team off：本会话不再强制委派，按普通方式处理。'

const reminderText = (state, caps, ready = false) =>
  !state.enabled ? DISABLED_REMINDER
    : state.task === undefined ? ENABLED_REMINDER(caps, ready)
      : ENABLED_TASK_REMINDER(state.task, caps, ready)

const summaryText = (state) =>
  !state.enabled ? '已关闭强制委派'
    : state.task === undefined ? '已开启强制委派'
      : `已开启强制委派：${state.task.slice(0, 40)}`

const resultText = (state) =>
  !state.enabled ? '已关闭 Agent-Team 强制委派提醒。'
    : state.task === undefined ? '已开启 Agent-Team 强制委派提醒。用 /using-agent-team off 关闭。'
      : '已开启 Agent-Team 强制委派，任务已转交给模型。用 /using-agent-team off 关闭。'

/** 模型可见提醒消息（UserMessage 形态）：宿主 UI 按 source.kind/form 归类为 notice。caps 是本会话最近一次能力快照，notice 按它分档；ready 是两个 Lead 工具是否都注册成功（optOutToolReady），只在就绪时点名 dispatch_judgement。 */
function buildNotice(state, caps, ready = false) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: reminderText(state, caps, ready) }],
    source: { kind: 'force-subagent', form: 'notice', summary: summaryText(state) },
  }
}

/**
 * 投递一条 notice。宿主 Agent 恒有 steer/inject，方法缺失（非宿主形态、测试替身）就跳过不抛错；
 * 投递失败只 warn 一次，命令仍返回 success——提示注入失败不该让用户的命令报错。
 */
function deliver(agent, method, message, warn) {
  const send = agent?.[method]
  if (typeof send !== 'function') return
  try {
    send.call(agent, message)
  } catch (error) {
    warn(`模型可见提醒投递（agent.${method}）失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Lead 门禁重提醒周期：本段（每条真人消息之后）首次命中受门禁工具立即提醒，之后每累计 3 次受门禁调用再提醒一次（1、4、7…）。 */
const GATE_REMIND_EVERY = 3

/**
 * self_work_intent：Lead 编排型自查声明工具（注册与 execute 见 apply 内）。
 * 语义：非调研任务且少量定向自查有助更好编排 subagents；调研类任务不得调用。
 * 调用本身进编排豁免集合：不触发 Lead / 成员提醒，也不被当成「亲自下场」。
 * rc.1 的 tools.register 没有 when 谓词，工具全局可见（已知取舍），成员调用由 execute 拒绝。
 */
const SELF_WORK_TOOL = 'self_work_intent'

/**
 * dispatch_judgement：Lead 在调用任何其他工具前声明【先判断】结果与理由的工具
 * （注册与 execute 见 apply 内，紧随 self_work_intent 同一注册块）。
 * 语义：三步【先判断】逐项过完后以工具调用 UI 呈现 task_type / path / reason，
 * 不写成可见回复正文的纯文本；不关闭提醒、不消耗门禁计数（与 self_work_intent 共用 optOutToolReady 就绪标志）。
 * rc.1 的 tools.register 没有 when 谓词，工具全局可见（已知取舍），成员调用由 execute 拒绝。
 */
const JUDGEMENT_TOOL = 'dispatch_judgement'

/**
 * 编排动作：只放行「派发 / 调度 / 看板 / 提问」这类不直接干活的工具，Lead 与成员调用都不提醒。
 * 只列 rc.2 真实存在的名字（rc.1 的成员生命周期工具在 rc.2 已不存在，不再列）。
 * team_task_* 的可用性由探测结果决定（见 isOrchestrationTool），不在静态集合里无条件放行。
 * self_work_intent 也在集合里：编排型自查声明（调研类任务不得调用）本身不触发提醒，也不被当成「亲自下场」。
 * dispatch_judgement 同理：【先判断】声明本身不触发提醒、不消耗受门禁计数，也不被当成「亲自下场」。
 */
const ORCHESTRATION_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'workflow',
  'send_message',
  'wait_agent',
  'list_agents',
  'interrupt_agent',
  'todo_write',
  'ask_user_question',
  'skill',
  SELF_WORK_TOOL,
  JUDGEMENT_TOOL,
])

/** 只读校验工具（设计 §3.1「有条件豁免」）：本轮已派发成员后，Lead 用它们校验产物不再提醒。 */
const VALIDATION_TOOLS = new Set(['read', 'grep', 'glob'])

/** job_* 是后台任务的读/杀，属于编排簿记：按前缀识别，避免每个版本逐个维护名字。 */
const isJobTool = (name) => typeof name === 'string' && name.startsWith('job_')

/**
 * 编排动作判定：静态编排集合 + job_* + 看板工具（team_task_*）。
 * 看板工具的两种放行口径：探测到 team_task_create（rc.2 Team 开关 ON）→ 放行；
 * 探测失败（caps.probed === false，rc.1 或诊断上下文）→ 也放行，宁可少提醒一次，避免把真实看板调用误判成「下场干活」。
 */
const isOrchestrationTool = (name, caps) => typeof name === 'string'
  && (ORCHESTRATION_TOOLS.has(name)
    || isJobTool(name)
    || (name.startsWith('team_task_') && (caps.board || !caps.probed)))

/** 成员侧额外收紧：向用户提问是 Lead 的职责，成员直接 ask_user_question 仍按越界提醒（保持既有成员门禁口径）。 */
const MEMBER_DISALLOWED_TOOLS = new Set(['ask_user_question'])

/** nested 模式成员的白名单：编排动作 + 只读校验；其余工具提醒一次后照常执行（插件不拒绝任何成员工具）。 */
const isAllowedTool = (name, caps) => (isOrchestrationTool(name, caps) && !MEMBER_DISALLOWED_TOOLS.has(name))
  || VALIDATION_TOOLS.has(name)

/** 成员越界的软提醒（nested）：工具已放行，文案直接给出只含真实工具名的正确做法。 */
const memberGateReminder = (caps, tool) => {
  const way = `用 subagent${caps.fork ? ' / subagent_fork' : ''}${caps.workflow ? ' / workflow' : ''} 委派子任务${caps.board ? '并在 team_task_* 登记' : caps.todo ? '并用 todo_write 登记' : ''}`
  return `[team-gate] 提醒：Agent-Team 成员不该直接执行「${tool}」——本次已放行，但 nested 模式的正确做法是${way}；自己只做拆分、合并与校验。`
}

/** flat 模式下封死成员派子代理的工具集：只列 rc.2 真实存在的委派入口。 */
const DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow'])

/** flat 模式成员试图派子代理的软提醒：放行 + 点名 flat 模式的正确动作。 */
const flatGateReminder = (caps, tool) => `[team-gate] 提醒：flat 模式只用成员，成员不派子代理——「${tool}」本次已放行，但它不是成员的动作：读文件、改代码、跑命令、跑测试一律由你自己执行，做完后用 send_message({ agent: 成员名, message: 结果 }) 把结果交回 Lead${caps.interrupt ? '，由 Lead 判定完成并 interrupt_agent 收敛你' : '，由 Lead 判定完成'}。`

/**
 * Lead 取证提醒的点名工具：只列「取证 / 执行动作」（跑命令、读文件、读图片、搜内容、列文件、抓网页、搜网页），
 * 针对的是 Lead 自己下场取证而不是委派；命中只投递提醒，工具照常执行。
 * 旁路补齐：`read_image` 是真实的取证入口（读文件类的图片版），宿主注册名见
 * packages/fs/tool-fs/src/read-image.ts:211；`pwsh` 是 bash 的 PowerShell 等价物（同一执行能力，注册名见
 * packages/shell/tool-pwsh/src/index.ts:385）。持久化 pwsh（packages/shell/tool-pwsh-persistent/src/index.ts:428）
 * 注册的模型可见工具名同样是 `pwsh`，与 tool-pwsh 共用同一个名字，因此一条 'pwsh' 同时覆盖前台与持久化两条路。
 * 已知未覆盖：MCP 工具（模型可见名为 `mcp__<server>__<tool>`，由服务器自行决定、逐名点名不可行）不进本集合，
 * MCP 工具（模型可见名为 `mcp__<server>__<tool>`，逐名点名不可行）与其它未枚举工具不再依赖本集合：
 *   门禁改为「凡不在编排动作集合内即提醒」，未知工具一律按硬接管处理（见 isOrchestrationTool）。
 */
const EVIDENCE_TOOLS = new Set(['bash', 'read', 'grep', 'glob', 'web_fetch', 'web_search', 'read_image', 'pwsh'])

/**
 * Lead 实现工具的点名工具：覆盖「Lead 被提醒取证后转而直接 write / edit 把活做掉」这条绕行——只提醒取证不提醒动手
 * 等于门禁没有生效。名字逐个核对宿主注册名：write 见 packages/fs/tool-fs/src/write.ts:74，
 * edit 见 edit.ts:86，apply_patch 见 apply-patch.ts:27，str_replace_editor 见
 * packages/fs/tool-str-replace-editor/src/index.ts:430；宿主不存在 multi_edit 一类名字，一律不列。
 */
const IMPLEMENTATION_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/**
 * Lead 执行面工具的点名工具：覆盖「Lead 被提醒 bash / write 之后改用宿主留下的另外两条执行通道」这条绕行——
 * 提醒针对的是「Lead 亲自干活」这件事，不是某两个工具名。名字逐个核对宿主 0.2.2-rc.1 真实注册名：
 * `run_code` 见 packages/core/tool-executor-ptc/src/ptc.ts:298（`defineTool({ name: RUN_CODE_NAME })`，
 * 常量值 'run_code' 见 packages/core/tools/src/contracts.ts:12），模型可见名表见
 * packages/core/tools/tests/gen-tool-catalog.spec.ts:36；它是取证 + 实现的等价组合——程序内可经 SDK 再派发
 * 其它 agent-visible 工具，只提醒 bash / write 不提醒它等于门禁形同虚设。
 * `terminal_open` / `terminal_send` / `terminal_read` / `terminal_signal` 见
 * packages/experimental/tool-terminal/src/index.ts:166 / :203 / :307 / :340（模型可见名表见同 spec :41-42）：
 * 持久终端会话就是可跨 turn 存活的 bash，宿主只有这一个注册点（tool-terminal 一个包同时提供持久与非持久后端，
 * 名字同一，一条覆盖两条路），没有第二个副本需要补。
 * `terminal_close`（:365）/ `terminal_list`（:396）刻意不列：它们只是终端会话的生命周期簿记，自身不执行任何
 * 东西，而终端只能由已在集合内的 `terminal_open` 建立——Lead 拿不到可操作的终端。
 */
const EXECUTION_TOOLS = new Set(['run_code', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_signal'])

/** 「本轮已经派发过成员」的判据：本 turn 内出现过委派类 tool/call（只认 rc.2 真实存在的委派入口）。 */
const DISPATCH_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow'])

/** 被点名工具在提醒文案里的归类名：实现类 / 执行类 / 取证类 / 其它（含 mcp__* 等未知工具）。 */
const leadGateToolCategory = (tool) => {
  if (IMPLEMENTATION_TOOLS.has(tool)) return '实现工具'
  if (EXECUTION_TOOLS.has(tool)) return '执行工具'
  if (EVIDENCE_TOOLS.has(tool)) return '取证工具'
  return '工具'
}

/**
 * Lead 亲自下场时的提醒正文：三态（未派发 / 已派发 / 无委派能力）加插话变体（N > 1），
 * 都只提探测到的真实工具名。
 * 第三种（探测不到任何委派工具）直说没有委派能力、直接执行——不教不存在的工具，也不静默。
 * 各分支都带本段受门禁调用计数（本段第 N 次）与重提醒口径（首次命中立即提醒，之后每累计
 * GATE_REMIND_EVERY 次受门禁调用再提醒一次）；optOutReady 时追加 self_work_intent 声明提示，
 * 否则文案不出现该工具名。具备委派工具且两 Lead 工具已注册成功（optOutReady）时，分支（插话 / 已派发 /
 * 未派发）还要求先调用 dispatch_judgement 声明【先判断】的结果与理由（工具调用 UI 呈现，不写正文纯文本）；
 * 未就绪或 none 档不加此句（未就绪不点名工具、none 档与「直接执行」矛盾）。
 */
const leadGateReminder = (caps, tool, dispatched, humanMessages = 0, count = 1, optOutReady = false) => {
  const category = leadGateToolCategory(tool)
  const cadence = `首次命中立即提醒，之后每累计 ${GATE_REMIND_EVERY} 次受门禁调用会再提醒一次`
  const optOutHint = optOutReady
    ? `若任务本身不是调研/排查/对比/评估类、且你少量定向调研能显著帮助更好编排 subagents，按系统提示【先判断】步骤判断后可调用 ${SELF_WORK_TOOL}（写明 reason）关闭本段提醒（下一条真人消息后自动恢复）；调研类任务必须派发 subagents，不得调用 ${SELF_WORK_TOOL}。`
    : ''
  // dispatch_judgement 提示只在具备委派工具且工具已注册成功时适用：none 档直说「直接执行」，
  // 再要求先声明【先判断】结果就是矛盾指令；未就绪时文案不得点名该工具，也不保留旧正文要求。
  const judgementInstruction = delegationTier(caps) === 'none' || !optOutReady
    ? ''
    : '三步【先判断】逐项过完后、在调用任何其他工具之前，必须先调用 dispatch_judgement 工具（task_type / path / reason）声明【先判断】的结果与理由，以工具调用 UI 呈现给用户；不要写成可见回复正文的纯文本，也不要只写在内部思考里。'
  // 插话变体（本轮中途又有一条真人新指令，N > 1）：提醒必须点明「重新判断新指令」，
  // 不能复用「本轮还没有派发成员」这类按轮生效的旧表述——插话时那句话可能已不成立。
  if (humanMessages > 1) {
    return `[team-gate] 提醒：用户在本轮中途又插话了一条新指令，请先判断这条新指令是否需要重新派发成员——需要就立即派发；若只是补充信息则用 read / grep / glob 校验。当前${category}「${tool}」仍会照常执行，本段第 ${count} 次受门禁调用（插话后重新计数）。本次调用已放行；${cadence}，插话后或新的 turn 开始后会再提醒一次。${judgementInstruction}${optOutHint}`
  }
  if (delegationTier(caps) === 'none') {
    return `[team-gate] 提醒：本会话没有探测到委派工具（subagent / subagent_fork 都不可用），无法派发成员，${category}「${tool}」由你直接执行，本段第 ${count} 次受门禁调用。本次调用已放行；${cadence}，用户插话后或新的 turn 开始后会再提醒一次。若宿主本应提供委派能力，请检查 subagent 服务与派发深度上限（maxDepth）。${optOutHint}`
  }
  if (dispatched) {
    return `[team-gate] 提醒：本轮已派发成员，但你仍在亲自执行${category}「${tool}」，本段第 ${count} 次受门禁调用——派发不等于放手：实现、排查与执行必须由成员完成（只有纯"瞪眼"分析型排查子代理命名为 reviewer 走审查代码模型；要跑命令、复现、抓日志、跑测试、改代码的实操型排查与开工前勘察 / 摸底走预设成员 / 子代理模型），Lead 只做拆分、派发、合并与校验。本次调用已放行；${cadence}，用户插话后或新的 turn 开始后会再提醒一次。${judgementInstruction}${optOutHint}`
  }
  return `[team-gate] 提醒：本轮还没有派发成员，${category}「${tool}」仍会照常执行，本段第 ${count} 次受门禁调用。正确做法：${planningHint(caps)}，${dispatchHint(caps)}；Lead 只做拆分、派发、合并与校验。本次调用已放行；${cadence}，用户插话后或新的 turn 开始后会再提醒一次。${judgementInstruction}${optOutHint}`
}

/** wait_agent 空转提醒：点名当前真实存在的处理入口（看板 / 任务板）。 */
const waitGateReminder = (caps) => {
  const board = caps.board ? 'team_task_list' : caps.todo ? 'todo_write 的任务状态' : '已有结果'
  return `[team-gate] 提醒：连续两次 wait_agent 之间没有任何有效动作，本次等待已放行，但同一 turn 此行为最多只提醒一次（用户插话后会重新提醒一次）。先用 list_agents 与 ${board} 处理已有结果（已结束的队友、已完成任务），或直接推进任务。`
}

/** 已完成成员门禁的软提醒：interrupt_agent 不可用时不得再写软踢出流程。前缀保持不变，供测试断言。 */
const finishedMemberReminder = (caps, subject) => `[team-gate] TEAM_MEMBER_FINISHED: ${subject} 已被判定为「已完成任务」——其名下任务全部处于 completed / deleted。本次调用已放行，但已完成成员不能再承接新任务：${caps.interrupt ? '宿主没有删除成员的 API，interrupt_agent 也只中断 turn 不删记录，成员在委派记录里仍然存在。' : '宿主没有删除成员的 API，成员在委派记录里仍然存在。'}正确做法是${relaunchPhrase(caps)}承接${caps.board ? '，并给它建新的 team_task' : ''}；不要继续向该成员 send_message，也不要把任务 claim / reassign 给它。`

/**
 * 命令输入 → 会话状态。空串与 `on`（忽略大小写）= 开启且无 task；`off` = 关闭；
 * 其它文本 = 开启并把原文（已去首尾空白）作为 task。
 */
export function parseCommandInput(args) {
  const text = String(args ?? '').trim()
  if (text.length === 0 || text.toLowerCase() === 'on') return { enabled: true }
  if (text.toLowerCase() === 'off') return { enabled: false }
  return { enabled: true, task: text }
}

/** section 文本：关闭为空串；开启为 nudge，带 task 时追加持续有效的任务段。 */
const promptText = (state, nudge) =>
  state.enabled ? nudge + (state.task === undefined ? '' : TASK_PREFIX + state.task) : ''

/** 会话最后一次 /using-agent-team 记录解析出的状态；无记录为关闭。事件不可读时抛 TypeError。 */
export function commandState(session) {
  const events = readEvents(session)
  if (events === undefined) {
    throw new TypeError('session 未暴露 events 数组或 snapshotEvents()')
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'command/run' || event?.data?.name !== COMMAND_NAME) continue
    return parseCommandInput(event.data.args)
  }
  return { enabled: false }
}

/**
 * Team 投影读取失败按 ctx 只 warn 一次（同进程内每个 ctx 一条，避免每次装配/门禁刷屏）。
 * ctx 不是对象 / 函数（理论上不会发生）时退化为进程级只提醒一次。
 */
const warnedTeamProjection = new WeakSet()
let warnedTeamProjectionWithoutCtx = false

function warnTeamProjectionOnce(ctx, error) {
  const key = ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : undefined
  if (key !== undefined) {
    if (warnedTeamProjection.has(key)) return
    warnedTeamProjection.add(key)
  } else {
    if (warnedTeamProjectionWithoutCtx) return
    warnedTeamProjectionWithoutCtx = true
  }
  try {
    ctx?.logger?.warn?.(`[force-subagent] 读取 agentTeam 投影失败，回退 /using-agent-team 命令状态：${error instanceof Error ? error.message : String(error)}`)
  } catch (warnError) {
    // 告警通道自身失败不得影响开关判定（继续 fail-open 回退 command/run），但也不得被空 catch
    // 吞掉：与 overrideWarn 同口径，本函数按 ctx 已先行去重（进程级 / 无 ctx 时亦只走一次），
    // 故这里首次失败只 console.error 一次，不抛。
    console.error(`[force-subagent] agentTeam 投影告警通道失败：${warnError instanceof Error ? warnError.message : String(warnError)}`)
  }
}

/**
 * 读取 agentTeam 投影的原始结果（团队开关判定与旧快照宿主上的模型覆盖观测共用一次读取）：
 * - attempted=false：无 sessionProjections 服务 / 无读取方法 / session 缺失（旧宿主语义）；
 * - error：ctx.get 或投影读取抛错；
 * - value：true/false，或 undefined（values.agentTeam 非对象 / enabled 非 boolean，无法判定）；
 * - reusable=true 仅当走的是已弃用 snapshot(session) 回退（不传 keys）：返回的原始 snapshot
 *   （或 error）是全量 values，同时含 agentTeam 与 modelSelection，可交给 sessionModelSelection
 *   复用，避免旧宿主每次激活重复读两次投影。切勿传 ['agentTeam']——宿主会按 keys 过滤 values，
 *   只剩 agentTeam、丢掉 modelSelection，复用即读不到会话模型。
 *   getProjections(session, ['agentTeam']) 同样按 key 过滤，不能用于 modelSelection，故不标记 reusable。
 */
function readTeamProjection(ctx, session) {
  if (session === undefined || session === null) return { attempted: false, reusable: false }
  let projections
  try {
    projections = ctx?.get?.('sessionProjections')
  } catch (error) {
    return { attempted: true, reusable: false, error }
  }
  if (projections === undefined || projections === null) return { attempted: false, reusable: false }
  let read
  let fromSnapshot = false
  try {
    if (typeof projections.getProjections === 'function') {
      read = () => projections.getProjections(session, ['agentTeam'])
    } else if (typeof projections.snapshot === 'function') {
      fromSnapshot = true
      // 不传 keys：全量读含 agentTeam 与 modelSelection，方可复用为 preloaded。
      read = () => projections.snapshot(session)
    }
  } catch (error) {
    return { attempted: true, reusable: false, error }
  }
  if (read === undefined) return { attempted: false, reusable: false }
  let snapshot
  try {
    snapshot = read()
  } catch (error) {
    return { attempted: true, reusable: fromSnapshot, error }
  }
  const reusableSnapshot = fromSnapshot ? snapshot : undefined
  const team = snapshot?.values?.agentTeam
  if (team === null || typeof team !== 'object' || Array.isArray(team) || typeof team.enabled !== 'boolean') {
    return { attempted: true, reusable: fromSnapshot, snapshot: reusableSnapshot, value: undefined }
  }
  return { attempted: true, reusable: fromSnapshot, snapshot: reusableSnapshot, value: team.enabled === true }
}

/**
 * 读取宿主「智能体团队协作」开关（agentTeam 投影，packages/team/agent-team/src/projection.ts）。
 * 读取优先 getProjections(session, ['agentTeam'])，没有该方法时兼容已弃用的 snapshot(session)
 * （不传 keys，全量读；带 keys 的过滤读会丢 modelSelection，见 readTeamProjection）。
 * - 返回 true / false：投影存在且 enabled 是 boolean；
 * - 返回 undefined：sessionProjections 服务或读取方法缺失、values.agentTeam 不是对象、
 *   enabled 不是 boolean（无法判定 → 调用方回退 command/run 旧语义）；
 * - ctx.get 或读取抛错：按 ctx warn-once 并返回 undefined，绝不抛出。
 */
export function teamModeSelection(ctx, session) {
  const read = readTeamProjection(ctx, session)
  if (read.error !== undefined) {
    warnTeamProjectionOnce(ctx, read.error)
    return undefined
  }
  return read.value
}

/**
 * Team 投影 enabled=true 时决定是否保留旧 command/run 下达的 task：
 * 仅当最后一次 `/using-agent-team <task>` 的 command/run 事件之后没有 `team/mode {enabled:false}`
 * 事件才保留（按钮 off→on 不得复活旧任务）；事件读不到 / 找不到命令事件时保守不保留。
 */
function commandTaskSurvivesTeamToggle(session, legacyTask) {
  let events
  try {
    events = readEvents(session)
  } catch {
    // 事件不可读 → 保守不保留旧 task；legacy 读取失败已由 commandState 的调用方告警路径处理。
    return false
  }
  if (!Array.isArray(events)) return false
  let commandIndex = -1
  let commandTask
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'command/run' || event?.data?.name !== COMMAND_NAME) continue
    const parsed = parseCommandInput(event.data.args)
    commandIndex = index
    commandTask = parsed.enabled && typeof parsed.task === 'string' ? parsed.task : undefined
    break
  }
  if (commandIndex < 0 || commandTask === undefined || commandTask !== legacyTask) return false
  for (let index = commandIndex + 1; index < events.length; index += 1) {
    const event = events[index]
    if (event?.type === 'team/mode' && event?.data?.enabled === false) return false
  }
  return true
}

/**
 * 会话是否出现过 Team 生命周期事件（任意 `team/mode` 或 `team/task`）。
 * 出现过即表示该会话已进入 Team 开关 / 任务板语义，投影 `enabled:false` 时不再回退旧状态。
 * 事件不可读 / 非数组时保守返回 true（阻止回退）；正常路径下 commandState 已先行读过同一事件源。
 */
function hasTeamLifecycleEvents(session) {
  let events
  try {
    events = readEvents(session)
  } catch {
    return true
  }
  if (!Array.isArray(events)) return true
  return events.some((event) => event?.type === 'team/mode' || event?.type === 'team/task')
}

/** legacy command/run 状态 + Team 投影值（true/false/undefined）→ 统一有效状态。 */
function combineCommandState(legacy, team, session) {
  if (team === undefined) return legacy
  if (team === false) {
    // 窄兼容回退：从未出现过 Team 生命周期事件的存量会话（只用过 /using-agent-team），
    // DSH 0.4 投影在无 team/mode 事件时默认 enabled:false，回退旧 legacy 状态（含 task）；
    // 出现过任意 team/mode 或 team/task（按钮关也写 team/mode false）则严格以投影为准。
    if (legacy.enabled === true && !hasTeamLifecycleEvents(session)) return legacy
    return { enabled: false }
  }
  if (legacy.enabled === true && typeof legacy.task === 'string' && legacy.task.length > 0) {
    if (commandTaskSurvivesTeamToggle(session, legacy.task)) return { enabled: true, task: legacy.task }
  }
  return { enabled: true }
}

/**
 * 统一开关判定（section / 各类门禁 / 子代理路由注入 / Lead 专用工具共用）：
 * 1) 先按旧语义解析 command/run（事件不可读时保留原样抛 TypeError，由调用方现有 catch 转 warn）；
 * 2) 有 agentTeam 投影：team=false → 严格关闭（按钮关即插件关，即使历史 command/run on），
 *    唯一例外是窄兼容回退——会话完全没有 team/mode 与 team/task 事件且 legacy 为 enabled
 *    时返回旧 legacy 状态（含 task）；team=true → 开启；legacy 有 task 且 enabled 时，
 *    仅当 task 后没有 team/mode false 才保留 task；
 * 3) 无投影 / 投影无法判定（旧宿主）→ 原样返回 legacy，完全兼容 command/run 语义。
 */
export function effectiveCommandState(ctx, session) {
  const legacy = commandState(session)
  const team = teamModeSelection(ctx, session)
  return combineCommandState(legacy, team, session)
}

/**
 * startActivation 专用：与 effectiveCommandState 判定完全一致，但保留本次投影读取结果，
 * 供同一次激活里的模型覆盖留痕（sessionModelSelection）复用，旧快照宿主每次激活只读一次投影。
 * preloaded 仅在 snapshot-only 回退（snapshot(session) 无 keys、全量 values 含 modelSelection）
 * 时传入；getProjections 的 ['agentTeam'] 过滤读不复用，sessionModelSelection 自行 snapshot(session)。
 */
function activationCommandState(ctx, session) {
  const legacy = commandState(session)
  const read = readTeamProjection(ctx, session)
  let team = read.value
  if (read.error !== undefined) {
    warnTeamProjectionOnce(ctx, read.error)
    team = undefined
  }
  const preloaded = read.reusable === true
    ? (read.error !== undefined ? { error: read.error } : { snapshot: read.snapshot })
    : undefined
  return { state: combineCommandState(legacy, team, session), preloaded }
}

/**
 * 旧宿主（无 agentTeam 投影）或事件层判定的薄封装：`commandState(session).enabled`。
 * 插件内部统一走 effectiveCommandState；导出保留既有行为供兼容调用。
 */
export const enabledIn = (session) => commandState(session).enabled

/** 内部统一开关判定薄封装：有 Team 投影以投影为准，无投影回退 command/run。 */
const effectiveEnabledIn = (ctx, session) => effectiveCommandState(ctx, session).enabled

/**
 * 取会话事件。真实 Session 的事件日志是私有的，只暴露 snapshotEvents()
 * （packages/core/session/src/index.ts:725-734）；兼容测试或其它实现直接给出的
 * events 数组（director 的 extractSessionEvents 同样做双路径，orchestrate.ts:80-96）。
 */
function readEvents(session) {
  if (Array.isArray(session.events)) return session.events
  if (typeof session.snapshotEvents === 'function') {
    const events = session.snapshotEvents()
    if (Array.isArray(events)) return events
  }
  return undefined
}

/**
 * 按 turn + 真人用户消息条数计算软门禁去重锚点（lead-evidence 与 wait-spin / member-gate / flat-delegation
 * 共用同一口径）：
 * - turnStart = 会话事件里最后一个 turn/start 的下标；
 * - humanMessageCount = events.slice(turnStart + 1) 中 type === 'user/message' 且
 *   data.source.kind === 'user' 的条数（只认真人消息；'force-subagent' 插件自注入
 *   （本门禁自己投的提醒）、'system-reminder'、'agent-instructions'、'time-context'、
 *   'runtime-context'、'agent-message'、'skill-catalog' 一律不计，防止门禁被自己的注入无限唤醒；
 * - lastHumanIndex = 上述真人消息中最后一条在本轮内的下标（lead-evidence 用于判定「插话后是否已派发」）。
 * 找不到 turn/start 或拿不到事件 → null，调用方退化成原静态键或 fail-open，绝不抛错。
 * @param events - 会话事件数组（未读取失败时传 undefined）。
 * @returns { turnStart, humanMessageCount, lastHumanIndex, thisTurn } 或 null。
 */
function turnAnchorFromEvents(events) {
  if (!Array.isArray(events)) return null
  let turnStart = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') {
      turnStart = index
      break
    }
  }
  if (turnStart < 0) return null
  const thisTurn = events.slice(turnStart + 1)
  let humanMessageCount = 0
  let lastHumanIndex = -1
  for (let index = 0; index < thisTurn.length; index += 1) {
    const event = thisTurn[index]
    if (event?.type === 'user/message' && event?.data?.source?.kind === 'user') {
      humanMessageCount += 1
      lastHumanIndex = index
    }
  }
  return { turnStart, humanMessageCount, lastHumanIndex, thisTurn }
}

/**
 * 会话版本的 turnAnchorFromEvents：读 events 后再调用；读取失败一律返回 null（fail-open）。
 */
function turnAnchor(session) {
  let events
  try {
    events = readEvents(session)
  } catch (error) {
    return null
  }
  return turnAnchorFromEvents(events)
}

/** 本插件的 loader entry id；settings.describe() 的 ns 就是它。 */
const ENTRY_ID = 'dsh-force-subagent'

/** 实时配置读取失败只告警一次。 */
let warnedLiveConfig = false

/**
 * 激活时实时读取当前配置。设置文档写入不触发插件热重载，apply 时的快照会过期。
 * describe 抛错 / settings 缺失 → 回退 fallbackConfig（warn-once，不静默）。
 * describe 提供了本命名空间但 value 为空对象 → 视为用户清空，直接用空对象，不回退。
 * @param ctx - 宿主上下文。
 * @param fallbackConfig - apply 时收到的配置。
 * @returns 原样配置对象（调用方负责 resolveConfig）。
 */
export function liveConfig(ctx, fallbackConfig) {
  try {
    const settings = ctx?.get?.('settings')
    if (settings !== undefined && settings !== null && typeof settings.describe === 'function') {
      const rows = settings.describe()
      const row = Array.isArray(rows)
        ? rows.find((item) => item !== null && typeof item === 'object' && item.ns === ENTRY_ID)
        : undefined
      if (row !== undefined && row.value !== undefined && row.value !== null) return row.value
    }
  } catch (error) {
    if (!warnedLiveConfig) {
      warnedLiveConfig = true
      ctx?.logger?.warn?.(`[force-subagent] 读取实时设置失败，回退 apply 时的配置：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return fallbackConfig
}

/* ────────────────────── 成员容量：读取 / 设置（rc.2：subagent 服务的 maxActiveSubagents / maxDepth） ────────────────────── */

/** TeamService 的注册名（rc.1 / rc.2 编译产物均为 `super(ctx, "agentTeams")`）。 */
const AGENT_TEAMS_SERVICE = 'agentTeams'
/** 成员容量所在的 settings 命名空间，就是 rc.2 profile 的条目 id（packages/bundle/base/cordis.patch.yml:363 `- id: subagent`）。 */
export const CAPACITY_NS = 'subagent'
/** rc.2 的容量旋钮：同时活着的 continuable 子代理数量上限（packages/subagent/subagent/src/index.ts:197，volatile）。 */
export const CAPACITY_LIMIT_KEY = 'maxActiveSubagents'
/** rc.2 的深度旋钮：委派树绝对深度上限（同文件 :196，volatile）。nested 模式让成员再派子代理需要 ≥ 2。 */
export const CAPACITY_DEPTH_KEY = 'maxDepth'
/** 命令名（宿主命令服务的 name 用小写、不带斜杠）。 */
const LIMIT_COMMAND_NAME = 'team-limit'

const errText = (error) => (error instanceof Error ? error.message : String(error))
const valueText = (value) => (typeof value === 'string' ? JSON.stringify(value) : String(value))

/** 读取结果里 source 的人话说明。插件不再读也不写任何 patch 文件，所以只剩服务与 settings 文档两条来源。 */
const CAPACITY_SOURCE_LABEL = {
  service: '运行中的 subagent 服务',
  settings: 'settings 文档（由宿主写进 profile 层 patch 并即时生效）',
  unknown: '读不到（宿主未暴露 subagent 服务，也没有 settings 文档里的该命名空间）',
}

/**
 * 校验容量取值：整数、≥ 1、≤ MAX_CAPACITY_LIMIT。
 * @param value - 数字或数字字符串。
 * @returns { limit } 或 { error }
 */
export function toCapacity(value) {
  let numeric
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'string' && /^\+?\d+$/.test(value.trim())) numeric = Number(value.trim())
  else return { error: `取值必须是整数（收到 ${valueText(value)}）` }
  if (!Number.isSafeInteger(numeric)) return { error: `取值不是安全整数（收到 ${valueText(value)}）` }
  if (numeric < 1) return { error: `取值必须 ≥ 1（收到 ${numeric}）` }
  if (numeric > MAX_CAPACITY_LIMIT) return { error: `取值超过护栏上限 ${MAX_CAPACITY_LIMIT}（收到 ${numeric}）` }
  return { limit: numeric }
}

/**
 * 校验深度取值：整数、≥ 0（宿主 zod 为 min(0)）、≤ MAX_CAPACITY_LIMIT。
 * @param value - 数字或数字字符串。
 * @returns { depth } 或 { error }
 */
export function toDepth(value) {
  let numeric
  if (typeof value === 'number') numeric = value
  else if (typeof value === 'string' && /^\+?\d+$/.test(value.trim())) numeric = Number(value.trim())
  else return { error: `深度取值必须是整数（收到 ${valueText(value)}）` }
  if (!Number.isSafeInteger(numeric)) return { error: `深度取值不是安全整数（收到 ${valueText(value)}）` }
  if (numeric < 0) return { error: `深度取值必须 ≥ 0（收到 ${numeric}）` }
  if (numeric > MAX_CAPACITY_LIMIT) return { error: `深度取值超过护栏上限 ${MAX_CAPACITY_LIMIT}（收到 ${numeric}）` }
  return { depth: numeric }
}

/** 取宿主 settings 服务；缺失或 get 抛错都 warn 出来，不静默。 */
function getSettingsService(ctx, warn) {
  try {
    return ctx?.get?.('settings')
  } catch (error) {
    warn(`读取 settings 服务失败：${errText(error)}`)
    return undefined
  }
}

/** 取宿主 subagent 服务实例；缺失或 get 抛错都 warn 出来，不静默。 */
function getSubagentService(ctx, warn) {
  try {
    return ctx?.get?.('subagents')
  } catch (error) {
    warn(`读取 subagents 服务失败：${errText(error)}`)
    return undefined
  }
}

/**
 * 从 settings.describe() 里取 `subagent` 命名空间的当前值。
 * @param settings - 宿主 settings 服务（可为 undefined）。
 * @returns { limit, depth, revision }，取不到的字段为 undefined。
 */
function capacityFromSettings(settings) {
  if (settings === undefined || settings === null || typeof settings.describe !== 'function') {
    return { limit: undefined, depth: undefined, revision: undefined }
  }
  const rows = settings.describe()
  const row = Array.isArray(rows)
    ? rows.find((item) => item !== null && typeof item === 'object' && item.ns === CAPACITY_NS)
    : undefined
  const value = unwrapVolatile(row?.value)
  const numbers = (key) => {
    const raw = unwrapVolatile(value?.[key])
    return Number.isSafeInteger(raw) ? raw : undefined
  }
  return { limit: numbers(CAPACITY_LIMIT_KEY), depth: numbers(CAPACITY_DEPTH_KEY), revision: row?.revision }
}

/**
 * 读当前成员容量：运行中的 subagent 服务 Config → settings 文档 → 读不到。
 * 不回退内置默认、不读 patch 文件：读不到就如实给出 source='unknown'，由面板与命令把话说清楚。
 * @param ctx - 宿主上下文。
 * @param options - { subagents, settings } 仅供测试注入。
 * @returns { ok: true, limit, depth, source } 或 { ok: false, error }
 */
export function readCapacity(ctx, options = {}) {
  const warn = (detail) => ctx?.logger?.warn?.(`[force-subagent] ${detail}`)
  const subagents = 'subagents' in options ? options.subagents : getSubagentService(ctx, warn)
  const fromService = (key) => {
    const raw = unwrapVolatile(subagents?.config?.[key])
    return Number.isSafeInteger(raw) ? raw : undefined
  }
  const serviceLimit = fromService(CAPACITY_LIMIT_KEY)
  const serviceDepth = fromService(CAPACITY_DEPTH_KEY)
  if (serviceLimit !== undefined) return { ok: true, limit: serviceLimit, depth: serviceDepth, source: 'service' }
  const fromSettings = capacityFromSettings('settings' in options ? options.settings : getSettingsService(ctx, warn))
  if (fromSettings.limit !== undefined) {
    return { ok: true, limit: fromSettings.limit, depth: serviceDepth ?? fromSettings.depth, source: 'settings' }
  }
  const notes = []
  if (subagents === undefined || subagents === null) notes.push(`${CAPACITY_NS} 服务不可用`)
  else notes.push(`${CAPACITY_NS} 服务上没有整数 ${CAPACITY_LIMIT_KEY}`)
  if (fromSettings.limit === undefined) notes.push(`settings 文档里的 ${CAPACITY_NS} 命名空间也没有 ${CAPACITY_LIMIT_KEY}`)
  warn(`成员容量读不到当前值：${notes.join('；')}。`)
  return { ok: false, error: `读不到 ${CAPACITY_NS}.${CAPACITY_LIMIT_KEY}：${notes.join('；')}`, limit: undefined, depth: fromSettings.depth }
}

/**
 * 写成员容量：只经 settings 服务写 `subagent` 命名空间的 volatile 字段（宿主负责持久化与即时生效）。
 * 插件自身不打开任何 cordis.patch.yml，也不改写别的插件实例。
 * @param ctx - 宿主上下文。
 * @param value - 容量输入（字符串或数字都接受）。
 * @param options - { settings, subagents, depth } 仅供测试注入；depth 一并写 maxDepth。
 * @returns { ok: true, limit, depth?, status } 或 { ok: false, error, limit? }
 */
export async function setCapacity(ctx, value, options = {}) {
  const warn = (detail) => ctx?.logger?.warn?.(`[force-subagent] ${detail}`)
  const parsed = toCapacity(value)
  if (parsed.error !== undefined) return { ok: false, error: `成员容量${parsed.error}` }
  const settings = 'settings' in options ? options.settings : getSettingsService(ctx, warn)
  if (settings === undefined || settings === null || typeof settings.update !== 'function') {
    return { ok: false, error: `宿主没有可用的 settings 服务，无法写入 ${CAPACITY_NS}.${CAPACITY_LIMIT_KEY}`, limit: parsed.limit }
  }
  const patch = { [CAPACITY_LIMIT_KEY]: parsed.limit }
  if (options.depth !== undefined) {
    const parsedDepth = toDepth(options.depth)
    if (parsedDepth.error !== undefined) return { ok: false, error: parsedDepth.error, limit: parsed.limit }
    patch[CAPACITY_DEPTH_KEY] = parsedDepth.depth
  }
  try {
    await settings.update(CAPACITY_NS, patch)
  } catch (error) {
    return { ok: false, error: `写入 ${CAPACITY_NS}.${CAPACITY_LIMIT_KEY} 失败：${errText(error)}`, limit: parsed.limit }
  }
  const read = readCapacity(ctx, options)
  const writtenDepth = patch[CAPACITY_DEPTH_KEY]
  const status = {
    state: read.ok ? (read.limit === parsed.limit ? 'applied' : 'unread') : 'unknown',
    requested: parsed.limit,
    limit: read.ok ? read.limit : parsed.limit,
    depth: read.depth ?? writtenDepth,
    source: read.ok ? read.source : 'unknown',
    message: read.ok
      ? (read.limit === parsed.limit
        ? `已写入 ${CAPACITY_NS}.${CAPACITY_LIMIT_KEY}=${parsed.limit}（宿主持久化并即时生效）`
        : `已写入，但回读当前值为 ${valueText(read.limit)}，与写入值 ${parsed.limit} 不一致`)
      : `已写入，但回读当前值失败：${read.error}`,
  }
  if (!read.ok) warn(`成员容量已写入但回读当前值失败：${read.error}`)
  if (status.state === 'unread') warn(`成员容量写入 ${parsed.limit} 后回读为 ${valueText(read.limit)}`)
  return { ok: true, limit: parsed.limit, depth: writtenDepth, status }
}

/** 容量来源的人话标签（供面板与命令文案复用）。 */
export const capacitySourceLabel = (source) => CAPACITY_SOURCE_LABEL[source] ?? String(source)

/**
 * ── 内置 skills 注册 ─────────────────────────────────────────────────────────
 * 本插件包内的 `skills/<name>/SKILL.md` 注册进宿主 `ctx.skills`，协议与宿主打包 provider 同形
 * （宿主先例：superpowers-dsh/lib/index.js:122 与 @deepseek-ai/dsh-skill-filesystem/src/index.ts:135）：
 *   list() 只发现候选（frontmatter 出 name / description，正文留到 get() 才读）；
 *   get() 解析完整定义，并给出 `{ kind: 'directory' }` 的 resourceBase 供正文里的相对引用。
 * 目录位置是包自身的装配事实（由 import.meta.url 推出），不是用户配置。
 * skills 服务缺失时安静降级：内置 skills 是增值能力，不能拿门禁 / 提示主功能去换。
 * 真实的 FS 或解析错误不吞：ENOENT 以外的失败 warn 一次（同一原因只一次，避免每次目录刷新刷屏）。
 */
const SKILLS_PROVIDER_NAME = 'dsh-force-subagent'
/** 打包 provider 的注册优先级：低于本地 bundled root，与宿主打包 provider 同一口径。 */
const PACKAGED_SKILL_RANK = 550
/** prompt 可见的来源桶（不是优先级）。 */
const SKILL_SOURCE = 'custom'
/** 宿主 skill 名语法（packages/skill/skill/src/index.ts:21 SKILL_NAME）；不合法的名字注册表不会接受。 */
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** 本包的 skills 目录：`<包目录>/skills`。目录不存在时 list() 就是空集合。 */
export const PACKAGED_SKILLS_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'skills')
/**
 * 同因只告警一次：目录读失败会在每次 catalog 刷新时重来一遍。
 * warn-once 的确切语义：模块级 Set、每进程一次，去重键是「问题键」（告警文案本身 —— 出问题的目录 /
 * 失败原因）。同一问题在本进程内只提醒一次，之后无论刷新多少次都不再重复告警；不是「每次加载都提醒」。
 * 跨进程（重启或热重载后重新 apply 插件、模块重新求值）才会重新计数。
 */
const warnedSkillIssues = new Set()

/**
 * 解析 SKILL.md 的 YAML frontmatter：只消费宿主会用到的标量（name / description / whenToUse），
 * 其余标量 metadata 原样透传。没有 frontmatter 块返回 null（不是错误，但这条 SKILL.md 不可用）。
 */
export function parseSkillFrontmatter(text) {
  if (typeof text !== 'string' || !text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  if (end === -1) return null
  const block = text.slice(3, end)
  const body = text.slice(end + 4).replace(/^\n+/, '')
  const metadata = {}
  for (const line of block.split('\n')) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim())
    if (!match) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    metadata[match[1]] = value
  }
  return { metadata, body }
}

/** 读一个 skill 目录的 SKILL.md。ENOENT = 该目录没有 SKILL.md（正常情况，安静跳过）；其它失败 warn 一次。 */
async function readSkillFile(skillFile, { signal, onError } = {}) {
  let text
  try {
    text = await readFile(skillFile, { encoding: 'utf8', signal })
  } catch (error) {
    if (error?.code !== 'ENOENT') onError?.(`读取 ${skillFile} 失败，该内置 skill 本次不可用：${errText(error)}`)
    return undefined
  }
  if (signal?.aborted) return undefined
  const parsed = parseSkillFrontmatter(text)
  if (parsed === null) {
    onError?.(`${skillFile} 没有 YAML frontmatter，内置 skill 已跳过（name / description 无从取得）。`)
    return undefined
  }
  return parsed
}

/** frontmatter → 候选 / 定义的核心字段；名字缺省时用目录名（`<name>/SKILL.md` 的既有约定）。 */
function skillFields(parsed, { dirName, skillFile }) {
  const declared = typeof parsed.metadata.name === 'string' ? parsed.metadata.name.trim() : ''
  const skillName = declared !== '' ? declared : dirName
  if (!SKILL_NAME_RE.test(skillName)) {
    return { error: `${skillFile} 的 skill 名 ${JSON.stringify(skillName)} 不符合宿主语法（小写字母 / 数字 / 连字符）` }
  }
  const description = typeof parsed.metadata.description === 'string' ? parsed.metadata.description : ''
  const whenToUse = typeof parsed.metadata.whenToUse === 'string' ? parsed.metadata.whenToUse : undefined
  const metadata = Object.keys(parsed.metadata).length > 0 ? parsed.metadata : undefined
  return {
    fields: {
      name: skillName,
      description,
      ...(whenToUse !== undefined ? { whenToUse } : {}),
      invocation: { modelInvocable: true, userInvocable: true },
      source: SKILL_SOURCE,
      provider: SKILLS_PROVIDER_NAME,
      ...(metadata !== undefined ? { metadata } : {}),
    },
  }
}

/** 扫描 skills 根目录，一个子目录一个候选；正文留到 get() 才读。 */
export async function listPackagedSkillCandidates(skillsRoot, { signal, onError } = {}) {
  let entries
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true })
  } catch (error) {
    // ENOENT = 本包没有自带 skills 目录：不是故障，安静按空集合处理。
    if (error?.code !== 'ENOENT') onError?.(`读取内置 skills 目录 ${skillsRoot} 失败，内置 skills 本次未启用：${errText(error)}`)
    return []
  }
  const candidates = []
  for (const entry of entries) {
    if (signal?.aborted) break
    if (!entry.isDirectory()) continue
    const locator = join(skillsRoot, entry.name)
    const path = join(locator, 'SKILL.md')
    const parsed = await readSkillFile(path, { signal, onError })
    if (parsed === undefined) continue
    const { fields, error } = skillFields(parsed, { dirName: entry.name, skillFile: path })
    if (error !== undefined) {
      onError?.(error)
      continue
    }
    candidates.push({ ...fields, rank: PACKAGED_SKILL_RANK, locator, path })
  }
  return candidates
}

/** 造 provider：宿主 registerProvider 的 create 回调形状（control 由宿主生命周期提供）。 */
export function createPackagedSkillProvider(skillsRoot = PACKAGED_SKILLS_ROOT, onError) {
  return () => ({
    name: SKILLS_PROVIDER_NAME,
    async list(options) {
      return listPackagedSkillCandidates(skillsRoot, { signal: options?.signal, onError })
    },
    async get(candidate, options) {
      const locator = typeof candidate?.locator === 'string' && candidate.locator.length > 0 ? candidate.locator : skillsRoot
      const skillFile = typeof candidate?.path === 'string' && candidate.path.length > 0 ? candidate.path : join(locator, 'SKILL.md')
      const parsed = await readSkillFile(skillFile, { signal: options?.signal, onError })
      if (parsed === undefined) return undefined
      const { fields, error } = skillFields(parsed, { dirName: basename(locator), skillFile })
      if (error !== undefined) {
        onError?.(error)
        return undefined
      }
      return {
        ...fields,
        resourceBase: { kind: 'directory', path: locator },
        path: skillFile,
        content: parsed.body,
      }
    },
  })
}

/** 注册入口：优先延迟注入（inject 缺服务不会让插件不 apply），退化路径直接 ctx.get('skills')。 */
export function installSkillsProvider(ctx, { skillsRoot = PACKAGED_SKILLS_ROOT } = {}) {
  const warnSkills = (detail) => {
    if (warnedSkillIssues.has(detail)) return
    warnedSkillIssues.add(detail)
    ctx?.logger?.warn?.(`[force-subagent] 内置 skills：${detail}`)
  }
  const hasSkills = (skills) => skills !== undefined && skills !== null && typeof skills.registerProvider === 'function'
  const create = createPackagedSkillProvider(skillsRoot, warnSkills)

  if (typeof ctx?.inject === 'function') {
    let providerRegistered = false
    ctx.inject(['skills'], (child) => {
      const skills = child?.skills
      // 服务缺失（headless 组合 / 未装 skill 层的宿主）：安静降级，不抛也不 warn。
      if (!hasSkills(skills)) return
      try {
        // registerProvider 返回注销器：必须挂到这个注入 scope 的 effect 上，插件卸载 / 热重载时
        // 才会把这条 provider 从 skills 服务里摘掉；丢着不管会让重复 apply 叠加同名 provider。
        const dispose = skills.registerProvider(create)
        providerRegistered = true
        if (typeof dispose === 'function' && typeof child?.effect === 'function') {
          child.effect(() => dispose, 'force-subagent:skills provider')
        } else if (typeof dispose === 'function') {
          warnSkills('注入上下文没有 effect 通道，内置 skills provider 无法随插件卸载释放。')
        }
      } catch (error) {
        warnSkills(`provider 注册失败，内置 skills 未启用：${errText(error)}`)
      }
    })
    // registered 只回答「provider 是否确实已经注册进宿主 skills 服务」：注入是延迟的，
    // 服务缺失、注册失败或回调还没轮到执行时一律 false，不得谎报成功。
    return { registered: providerRegistered, via: 'inject' }
  }

  let skills
  try {
    skills = ctx?.get?.('skills')
  } catch (error) {
    warnSkills(`读取 skills 服务失败，内置 skills 未启用：${errText(error)}`)
    return { registered: false, via: 'get' }
  }
  if (!hasSkills(skills)) return { registered: false, via: 'get' }
  try {
    const dispose = skills.registerProvider(create)
    // 退化路径没有注入 scope 托管注销器：交给 ctx.effect，卸载时释放这条 provider。
    if (typeof dispose === 'function' && typeof ctx?.effect === 'function') {
      ctx.effect(() => dispose, 'force-subagent:skills provider')
    }
    return { registered: true, via: 'get' }
  } catch (error) {
    warnSkills(`provider 注册失败，内置 skills 未启用：${errText(error)}`)
    return { registered: false, via: 'get' }
  }
}

export function apply(ctx, config = {}) {

  // 关闭宿主自动设置页：本插件自带浏览器页面与侧栏图标，避免设置对话框里多出一个重复的齿轮入口
  // （外壳 SettingsRoot.tsx:32-39 对未知分区 id 一律渲染齿轮）。
  // auto 只写进描述符的 autoGenerate 字段，不影响命名空间出现在 describe() 里，也不影响
  // configForms 的读写（packages/settings/settings/src/index.ts:312 / 315 / 326）。
  // 用延迟注入而不是把 'settings' 写进 inject：inject 缺服务会让整个插件不 apply（门禁静默失效），
  // 而关闭自动设置页只是 UI 优化，不能拿门禁可用性去换。settings 就绪后再注册策略。
  if (typeof ctx.inject !== 'function') {
    ctx.logger?.warn?.('[force-subagent] ctx.inject 不可用，宿主自动设置页未关闭（设置里可能出现重复入口）。')
  } else ctx.inject(['settings'], (child) => {
    if (typeof child?.effect !== 'function') {
      // 不静默：注入上下文不合契约时也要留下可见痕迹，否则自动设置页没关也无人知晓。
      ctx.logger?.warn?.('[force-subagent] settings 注入上下文缺少 effect，宿主自动设置页未关闭（设置里可能出现重复入口）。')
      return
    }
    child.effect(() => {
      if (typeof child.settings?.configure !== 'function') {
        ctx.logger?.warn?.('[force-subagent] settings 服务缺少 configure 方法，宿主自动设置页未关闭（设置里可能出现重复入口）。')
        return () => {}
      }
      try {
        return child.settings.configure({ auto: false }, ctx.fiber)
      } catch (error) {
        ctx.logger?.warn?.(`[force-subagent] 宿主自动设置页未关闭：${error instanceof Error ? error.message : String(error)}`)
        return () => {}
      }
    }, 'force-subagent: settings page policy')
  })

  // 内置 skills 与设置页策略同一口径：走延迟注入，不把 'skills' 写进 inject —— 那会让没装 skill 层的
  // 宿主整个插件都不 apply（门禁静默失效）。服务缺失时安静降级，真实读取失败 warn 一次。
  installSkillsProvider(ctx)

  // 成员容量与嵌套深度不在本插件的命名空间：面板直接读写 `subagent` 命名空间，/team-limit 走 setCapacity；
  // 插件不监听 settings/document-updated，也不写任何 patch 文件（rc.2 的 agent-team 不接受成员上限键）。
  // 降级只 warn 一次：门禁评估发生在每次工具调用上，逐次 warn 会刷屏。warn 必须点名缺失服务与放行后果。
  let warnedFailOpen = false
  const warnFailOpen = (tool, detail) => {
    if (warnedFailOpen) return
    warnedFailOpen = true
    ctx.logger?.warn?.(`[force-subagent] ${detail}，门禁未生效，本次放行「${tool}」。`)
  }
  /** 配置解析告警出口：mode 非法取值经 normalizeMode 全局只 warn 一次。 */
  const configWarn = (detail) => ctx.logger?.warn?.(`[force-subagent] ${detail}`)
  /**
   * 软门禁提醒：门禁只判定、不拦截——工具调用照常放行，这里补一条模型可见的 notice。
   * 通道复用命令 handler 的既有先例（agent.inject + UserMessage 形态的 notice，见 buildNotice/deliver），不自造通道。
   * 去重口径：同一会话（agent.session 对象，回退 agent 对象）同一 key 只投递一次，避免逐次工具调用刷屏。
   * fail-open：投递失败（无 inject 方法 / inject 抛错）只 warn，绝不影响工具调用结果。
   */
  /** 已提醒过的 (会话, key)：WeakMap 按会话对象挂 Set，与 memberReadFailures 的 WeakSet 同一去重口径，随会话回收、无需容量上限。 */
  const remindedKeys = new WeakMap()
  let warnedRemindChannel = false
  const remindOnce = (agent, key, text) => {
    const scope = agent?.session !== null && typeof agent?.session === 'object' ? agent.session : agent
    if (scope === null || typeof scope !== 'object') return
    let seen = remindedKeys.get(scope)
    if (seen === undefined) {
      seen = new Set()
      remindedKeys.set(scope, seen)
    }
    if (seen.has(key)) return
    seen.add(key)
    if (typeof agent?.inject !== 'function') {
      if (!warnedRemindChannel) {
        warnedRemindChannel = true
        ctx.logger?.warn?.('[force-subagent] 会话 Agent 无 inject 方法，软门禁提醒未投递（工具调用照常放行）。')
      }
      return
    }
    deliver(
      agent,
      'inject',
      {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'force-subagent', form: 'notice', summary: text.slice(0, 40) },
      },
      (detail) => ctx.logger?.warn?.(`[force-subagent] ${detail}，工具调用照常放行。`),
    )
  }
  /** 实时 mode：只有全局设置这一个来源（页面也只有一个下拉）。读配置失败沿用现成 fail-open：liveConfig 已 warn-once 回退 apply 快照，返回值只会是 'flat' 或 'nested'。 */
  const modeFor = () => resolveConfig(liveConfig(ctx, config), configWarn).mode

  /**
   * Lead 门禁持续重提醒状态（设计稿 §1 / §2）：全部内存态，宿主重启 / 插件重载即清零，不落盘。
   * - gateCounts：session → Map<countKey, 命中次数>；countKey = `${phase}:${turnStart}:${humanMessageCount}`；
   *   pre-dispatch / post-dispatch 独立计数，新 turn 或真人插话（turnStart / 条数变化）→ key 变化自然从 1 重新计数；
 * - selfWorkSegments：session → { segmentKey, reason, at }，本段编排型自查声明（调研类任务不得调用）；
   *   segmentKey = `${turnStart}:${humanMessageCount}`，下一条真人消息或新 turn 后 segmentKey 不再匹配 → 自动恢复提醒；
   * - optOutToolReady：self_work_intent 与 dispatch_judgement 是否都注册成功（两个 register 都成功才置 true）；
   *   false 时提醒与 nudge / notice 文案不出现这两个工具名（降级 / 抛错时均不点名）。
   */
  const gateCounts = new WeakMap()
  const selfWorkSegments = new WeakMap()
  let optOutToolReady = false

  /**
   * 工具面探测（R1）：按 rc.2 的 tools 服务派生「本步真实可用工具集」，注入文案与门禁都从它派生，
   * 不再静态断言工具存在。源码依据：
   * - `definitions(scope, toolSet)` 见 packages/core/tools/src/index.ts:305；`get(name, scope, toolSet)`
   *   见同文件 :239-241；
   * - **必须传本步 toolSet**：省略时只读注册期可见集合（同文件 :239-241），而 team_task_* 带
   *   `{ when: enabled(agent) }` 注册（packages/team/tool-agent-team/src/index.ts:118-234），
   *   Team 开关 OFF 时会被误判为可用；
   * - 本步 toolSet 的来源：系统提示装配走 `AssembleContext.toolSet`（模块扩展见
   *   packages/core/tools/src/index.ts:19-23，agent-loop 在 packages/core/agent-loop/src/agent.ts:298-300 注入），
   *   工具执行走 `ToolExecution.toolSet`（packages/core/tools/src/executor.ts:32-37）；
   * - 宿主内置 section 的同一写法见 packages/subagent/tool-subagent-control/src/index.ts:90-105
   *   （`text: ({ agent, scope, toolSet }) => ctx.tools.get(name, scope, toolSet)`）。
   * 降级链（设计 §1.4）：tools 服务缺失 / toolSet 缺失 / definitions 抛错 → 标准档安全默认，
   * 每次 apply 只 warn 一次，绝不抛。
   */
  let warnedToolProbe = false
  const noteToolProbeFallback = (detail) => {
    if (warnedToolProbe) return
    warnedToolProbe = true
    ctx.logger?.warn?.(`[force-subagent] ${detail}，工具面探测降级为标准委派文案（只提 rc.2 稳定存在的委派工具）。`)
  }
  /**
   * 本会话最近一次能力快照（探测成功或降级都算一次快照）。
   * 命令 handler 没有 step toolSet（命令调用不带工具面），notice 只能按最近一次能力快照分文案；
   * 快照没探过或探测失败（probed !== true）时由 leadClause 走中性句，不凭空再探一次、也不凭空造一条 warn。
   */
  let latestCaps
  const rememberCaps = (caps) => { latestCaps = caps; return caps }
  /**
   * toolSet 缺失时的兜底能力：rc.1 没有 step toolSet 概念，用宿主 Team 开关还原「看板是否真实可用」，
   * 避免 rc.1（有 team 工具）被误降级成 standard 文案；rc.2 Team 开关 ON 但没有 toolSet 时同样适用。
   * isEnabled 抛错只走 warn-once，不阻断。
   */
  const fallbackCapabilities = (agent) => {
    try {
      const teamService = typeof ctx.get === 'function' ? ctx.get(AGENT_TEAMS_SERVICE) : undefined
      if (teamService !== undefined && teamService !== null && typeof teamService.isEnabled === 'function'
        && teamService.isEnabled(agent) === true) {
        return Object.freeze({ ...STANDARD_CAPABILITIES, board: true })
      }
    } catch (error) {
      noteToolProbeFallback(`读取 Team 开关失败（${error instanceof Error ? error.message : String(error)}），无法还原看板能力`)
    }
    return STANDARD_CAPABILITIES
  }
  /** 探测结果按 toolSet 对象缓存：同一 step 内多次调用只扫一次；toolSet 随 step 回收，WeakMap 不泄漏。 */
  const capabilitiesCache = new WeakMap()
  const capabilitiesFor = (context) => {
    const toolSet = context?.toolSet
    if (toolSet !== null && typeof toolSet === 'object') {
      const cached = capabilitiesCache.get(toolSet)
      if (cached !== undefined) return rememberCaps(cached)
    }
    const tools = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
    if (tools === undefined || tools === null || typeof tools.definitions !== 'function') {
      noteToolProbeFallback('宿主 tools 服务不可用（无法读取本会话真实工具清单）')
      return rememberCaps(fallbackCapabilities(context?.agent))
    }
    if (toolSet === undefined || toolSet === null) {
      noteToolProbeFallback('当前步 toolSet 缺失（省略 toolSet 会读到注册期可见集合，team_task_* 会假阳性）')
      return rememberCaps(fallbackCapabilities(context?.agent))
    }
    try {
      // scope 就是宿主本步 consult 这个 toolSet 用的键：ResolvedToolSet 由解析它的 agent 持有，
      // view(scope) 只认同一 agent（packages/core/tools/src/index.ts:284-290），
      // 工具执行侧同样用 exec.agent（packages/core/tools/src/pipeline.ts:107 / :127）；
      // 系统提示装配侧宿主直接给出 scope === agent（packages/core/agent/src/dispatch.ts:174-176：assembleContextFor 返回 { agent, scope: agent }）。
      const scope = context?.scope ?? context?.agent
      const names = new Set()
      for (const definition of tools.definitions(scope, toolSet)) {
        if (typeof definition?.name === 'string') names.add(definition.name)
      }
      if (names.size === 0) {
        // 空清单不是「确认本会话没有委派工具」：toolSet 已 dispose、或 scope 与本步解析者不一致时，
        // 宿主 view() 一律返回空 Map（packages/core/tools/src/index.ts:286）。
        // 把它当成 none 档会让文案与门禁反过来劝 Lead 自己干活，而且没有任何 warn 可追查——
        // 按探测失败走安全默认档（Team 开关还原 / 标准委派文案）并 warn 一次。
        noteToolProbeFallback('工具面探测结果为空（toolSet 可能已 dispose，或 scope 与本步解析者不一致）')
        const fallback = fallbackCapabilities(context?.agent)
        // 同一个 toolSet 对象的同一判据不会变（已释放就是已释放），缓存住免得同一 step 反复探测。
        capabilitiesCache.set(toolSet, fallback)
        return rememberCaps(fallback)
      }
      const caps = capabilitiesFromNames(names)
      capabilitiesCache.set(toolSet, caps)
      return rememberCaps(caps)
    } catch (error) {
      noteToolProbeFallback(`工具面探测抛错（${error instanceof Error ? error.message : String(error)}）`)
      const fallback = fallbackCapabilities(context?.agent)
      // 与空结果那一支同理：缓存的是「该 toolSet 的能力快照」，与这次是探测成功还是降级无关；
      // 同一 toolSet 的判据不会变（抛错的宿主实现不会中途变好），免得同一 step 内反复调 definitions 反复抛。
      if (toolSet !== null && typeof toolSet === 'object') capabilitiesCache.set(toolSet, fallback)
      return rememberCaps(fallback)
    }
  }

  // 成员软门禁：不依赖提示词自觉，判定发生在工具执行前，但只放行 + 提醒，不再拦死工具调用。监听器抛异常会让工具整体失败，故自带 catch 兜底放行。
  ctx.on('tools/pre-execute', async (exec, next) => {
    const tool = exec?.name
    try {
      const agent = exec?.agent
      if (agent === undefined) return next()
      // 能力快照（R1）：本批调用所属 step 的真实工具面；探测失败时是标准档安全默认。
      const caps = capabilitiesFor(exec)
      // 身份判定：rc.1 走 agentTeams.tryMembership，rc.2 走 ctx.subagents.rootOf（见 resolveMembership）。
      let identityUnavailable = false
      const membership = resolveMembership(ctx, agent, (detail) => {
        identityUnavailable = true
        warnFailOpen(tool, detail)
      })
      if (identityUnavailable) return next()
      // wait_agent 空转拦截：判据只看「本 turn 内上一次工具调用是否也是 wait_agent」——相邻两次
      // wait_agent 之间没有任何有效动作，只说明在空转。不用成员状态 API，避免依赖未验证的接口。
      // 门控：空转拦截只在 /using-agent-team 或 Team 按钮开启时生效。成员会话没有自己的 command/run 记录，
      // 开关语义必须取 root 会话（同下方成员门禁 effectiveEnabledIn(ctx, membership.root?.session)）。
      if (tool === 'wait_agent') {
        const gateSession = membership?.root?.session ?? agent?.session
        let waitGateEnabled = false
        try {
          waitGateEnabled = gateSession !== undefined && gateSession !== null && effectiveEnabledIn(ctx, gateSession) === true
        } catch (error) {
          // 开关读不到 → 与其它门禁同策略 fail-open：warn 一次后按普通方式处理。
          warnFailOpen(tool, `wait_agent 空转拦截读取开关状态失败：${error instanceof Error ? error.message : String(error)}`)
        }
        if (waitGateEnabled) {
          const waitSession = agent?.session
          if (waitSession !== undefined && waitSession !== null) {
            let waitEvents
            try {
              waitEvents = readEvents(waitSession)
            } catch (error) {
              warnFailOpen(tool, `wait_agent 空转拦截读取会话事件失败：${error instanceof Error ? error.message : String(error)}`)
              waitEvents = undefined
            }
            if (Array.isArray(waitEvents)) {
              let lastTurnStart = -1
              for (let index = waitEvents.length - 1; index >= 0; index -= 1) {
                if (waitEvents[index]?.type === 'turn/start') {
                  lastTurnStart = index
                  break
                }
              }
              const turnEvents = lastTurnStart < 0 ? waitEvents : waitEvents.slice(lastTurnStart + 1)
              // 宿主在 prepare(call.exec) 之前就把本次调用自身的 tool/call 写入 session
              // （packages/core/tools/src/batch.ts:157 先 settlement.start，:243-249 才 append('tool/call', { callId: block.id })；pipeline.ts:120 的 exec.callId 与之同源），不排除就会每次命中自己、每次都提醒。
              const currentCallId = exec?.callId
              let lastCall
              for (let index = turnEvents.length - 1; index >= 0; index -= 1) {
                const turnEvent = turnEvents[index]
                if (turnEvent?.type !== 'tool/call') continue
                if (currentCallId !== undefined && turnEvent?.data?.callId === currentCallId) continue
                lastCall = turnEvent
                break
              }
              if (lastCall?.data?.name === 'wait_agent') {
                // 去重键 = 共享锚点 helper（与 lead-evidence 同口径）：按 turn + 真人消息条数分键，
                // 插话后令牌变化 → 重新提醒一次；拿不到 turn/start 时退化成原静态键，绝不抛错。
                const waitAnchor = turnAnchorFromEvents(waitEvents)
                const waitKey = waitAnchor ? `wait-spin:${waitAnchor.turnStart}:${waitAnchor.humanMessageCount}` : 'wait-spin'
                remindOnce(agent, waitKey, waitGateReminder(caps))
                return next()
              }
            }
          }
        }
      }
      // 已完成成员门禁：send_message 复用已完成成员、team_task_update 把任务交给已完成成员，判定后放行并投递一次提醒。
      // 必须排在下面成员门禁之前——send_message / team_task_update 都算编排动作，排后面会被
      // flat 的提前 return 或 nested 白名单放行短路。sender 是谁都拦（Lead 与其它成员同样受拦）。
      const callArgs = exec?.arguments !== null && typeof exec?.arguments === 'object' ? exec.arguments : undefined
      const callAction = typeof callArgs?.action === 'string' ? callArgs.action : undefined
      // 设计 §3.5：standard 档停用本门禁——rc.2 不写 team/member 事件、send_message 用成员名寻址，
      // 没有看板就没有「成员名下任务全部 completed」这个判据；此时纪律由注入文案承担。
      // team 档（有 team_task_create）保留完整判定。
      if (caps.board && (tool === 'send_message' || (tool === 'team_task_update' && (callAction === 'claim' || callAction === 'reassign')))) {
        // Team 事件只写在 Lead（root）会话上（宿主 journal.appendAndFlush(root, …)）；成员会话上没有，
        // 所以必须走 membership.root.session。读不到一律沿用既有 fail-open：warn 一次后放行。
        const teamSession = membership?.root?.session ?? agent?.session
        if (teamSession !== undefined && teamSession !== null) {
          let teamEvents
          let gateEnabled = false
          try {
            teamEvents = readEvents(teamSession)
            // 开关与其余三条门禁同一来源（有 Team 投影以投影为准，无投影回退 command/run）：
            // /using-agent-team off 或 Team 按钮关闭时本门禁完全不干预，保持插件「off 即不干预」的既有契约。
            gateEnabled = effectiveEnabledIn(ctx, teamSession) === true
          } catch (error) {
            warnFailOpen(tool, `已完成成员门禁读取 Team 事件失败：${error instanceof Error ? error.message : String(error)}`)
            teamEvents = undefined
          }
          if (Array.isArray(teamEvents) && gateEnabled) {
            const { finished, idsByName } = finishedMembers(teamEvents, membership?.root?.id ?? teamSession?.id)
            let memberId
            let subject
            if (tool === 'send_message') {
              // rc.2 的 send_message 参数是 { agent: 成员名, message }（docs/tool-catalog.md:2313）；
              // 旧的 target / agent_id 寻址已删除，这里只读 agent，不再猜兼容参数。
              const name = typeof callArgs?.agent === 'string' ? callArgs.agent.trim() : ''
              memberId = await memberByName(name, idsByName, ctx, agent, exec.signal)
              subject = name.length > 0 ? `send_message 的目标成员「${name}」` : 'send_message 的目标成员'
            } else if (callAction === 'claim') {
              // 宿主用名字寻址成员，但 claim 的承接者就是调用者本人，成员 id === 其 Agent id（roster.ts:96-98）。
              memberId = agent?.id
              subject = `claim 新任务的成员「${membership?.name ?? agent?.id}」（你自己）`
            } else {
              const name = typeof callArgs?.owner === 'string' ? callArgs.owner.trim() : ''
              // rc.2：看板 owner 与 send_message 的成员名是同一套模型侧寻址，走同一个解析口径。
              memberId = await memberByName(name, idsByName, ctx, agent, exec.signal)
              subject = `team_task_update action=reassign 指定的 owner「${name}」`
            }
            if (memberId !== undefined && finished.has(memberId)) {
              remindOnce(agent, `finished-member:${memberId}`, finishedMemberReminder(caps, subject))
              return next()
            }
          } else if (!Array.isArray(teamEvents)) {
            warnFailOpen(tool, '已完成成员门禁读不到 Lead 会话事件（readEvents 无返回），无法判定成员是否已完成')
          }
        }
      }
      // Lead 自身也有 membership（role==='lead'），只拦 teammate；subagent 无 membership → undefined。
      if (membership?.role === 'teammate') {
        // flat 模式：成员自己执行，只封死派子代理这条路；白名单不再限制成员的其余工具。
        if (modeFor() === 'flat') {
          if (DELEGATION_TOOLS.has(tool) && effectiveEnabledIn(ctx, membership.root?.session)) {
            // 去重键 = 共享锚点 helper（与 lead-evidence 同口径）：成员锚点取成员自身会话
            // （agent.session），插话后令牌变化 → 重新提醒一次；成员会话拿不到 turn/start 时
            // 退化成原静态键，绝不抛错。
            const flatAnchor = turnAnchor(agent?.session)
            const flatKey = flatAnchor ? `flat-delegation:${flatAnchor.turnStart}:${flatAnchor.humanMessageCount}` : 'flat-delegation'
            remindOnce(agent, flatKey, flatGateReminder(caps, tool))
          }
          return next()
        }
        // nested 模式（默认）：编排动作短路只对成员生效——read / grep / glob 属于校验集合，若提前放行会绕过下面的 Lead 取证门禁。
        if (isAllowedTool(tool, caps)) return next()
        // 开关取 Lead（root）会话：成员会话没有自己的 command/run 记录。
        if (effectiveEnabledIn(ctx, membership.root?.session)) {
          // 去重键 = 共享锚点 helper（与 lead-evidence 同口径）：成员锚点取成员自身会话
          // （agent.session），插话后令牌变化 → 重新提醒一次；成员会话拿不到 turn/start 时退化成
          // 原静态键，绝不抛错。
          const memberAnchor = turnAnchor(agent?.session)
          const memberKey = memberAnchor ? `member-gate:${memberAnchor.turnStart}:${memberAnchor.humanMessageCount}` : 'member-gate'
          remindOnce(agent, memberKey, memberGateReminder(caps, tool))
        }
      }
      // Lead 门禁（R3）：监控面 = 「除编排动作以外的全部工具」——不再维护 17 个硬编码工具名，
      // mcp__* / office_* / present 等未枚举工具同样命中（isOrchestrationTool 之外一律按下场处理）。
      // 持续重提醒（设计 §1）：按段（每条真人消息之后）、按阶段计数：
      // - 实现 / 执行 / 外部取证 / 未知工具：首次命中受门禁工具立即触发一条 [team-gate]，之后每累计
      //   GATE_REMIND_EVERY 次受门禁调用再提醒一次（1、4、7…）；
      // - read / grep / glob：仅在本轮已派发成员后视为「校验产物」豁免，未派发时照样提醒；
      // - 已派发成员**不构成整轮豁免**：旧实现「本轮出现过 DISPATCH_TOOLS 就整轮静默」让 Lead 派一次
      //   subagent 换整轮自由（S1），这条已删除；
      // - 提醒始终是 notice（remindOnce → agent.inject + notice 形态），不 deny、不阻断。
      // 计数键 = 阶段（派发前 / 派发后）+ 最后一个 turn/start 的下标 + 本轮真人消息条数 N：
      // pre 与 post 计数互不混合；turnStart 变化或插话后 N 变化 → 键变化，自然从 1 重新计数。
      // 本段已用 self_work_intent 作编排型自查声明（非调研任务且少量定向自查有助更好编排 subagents；调研类任务不得调用）→ 不计数、不提醒，直接放行。
      // 拿不到判定依据（无 session / 事件读不到 / 找不到 turn/start / 读取抛错）一律 fail-open：
      // 不提醒、放行工具调用，只 warn 一次，避免把宿主卡死或刷屏。
      if (membership?.role !== 'teammate' && !isOrchestrationTool(tool, caps)) {
        // 子代理（subagent/fork）同样没有 membership，且 fork 会继承父会话事件前缀；用会话头 delegationDepth≥1 排除，避免 Lead 派出的取证 subagent 被自家门禁拦死。
        let depth
        try {
          depth = agent?.session?.header?.delegationDepth ?? 0
        } catch (error) {
          warnFailOpen(tool, `Lead 门禁读取会话头 delegationDepth 失败：${error instanceof Error ? error.message : String(error)}`)
          return next()
        }
        if (Number(depth) >= 1) return next()
        const session = agent?.session
        if (session === undefined || session === null) {
          warnFailOpen(tool, '无法定位会话（exec.agent.session 缺失），无法判定本轮是否已派发成员')
          return next()
        }
        let enabled
        try {
          enabled = effectiveEnabledIn(ctx, session)
        } catch (error) {
          warnFailOpen(tool, `Lead 门禁读取会话事件失败：${error instanceof Error ? error.message : String(error)}`)
          return next()
        }
        if (!enabled) return next()
        const events = readEvents(session)
        if (!Array.isArray(events)) {
          warnFailOpen(tool, '会话事件不可读（readEvents 无返回），无法判定本轮是否已派发成员')
          return next()
        }
        // 按共享锚点 helper 判定「本轮」：turn/start 的下标 + 本轮真人消息条数 N。
        // 只认 source.kind === 'user' 的 user/message——机器消息（force-subagent 自注入、
        // system-reminder / agent-instructions / time-context / runtime-context / agent-message /
        // skill-catalog 等）一律不计，防止门禁被自己的注入无限唤醒。
        const anchor = turnAnchorFromEvents(events)
        if (!anchor) {
          warnFailOpen(tool, '会话事件中找不到 turn/start，无法判定「本轮」')
          return next()
        }
        const { turnStart, humanMessageCount, lastHumanIndex, thisTurn } = anchor
        // 「已派发」的新口径 = 最后一条真人消息**之后**是否派发过成员：插话之前派发过 ≠ 插话之后已派发，
        // 插话之后门禁必须重新要求委派。lastHuman 取不到（理论上不应发生）→ 安全回退到旧口径（整轮扫描），不抛错。
        const dispatchSource = lastHumanIndex >= 0 ? thisTurn.slice(lastHumanIndex + 1) : thisTurn
        const dispatched = dispatchSource.some((event) => event?.type === 'tool/call' && DISPATCH_TOOLS.has(event?.data?.name))
        // 校验豁免：本轮（或插话后）已派发 → read / grep / glob 不再提醒。
        if (VALIDATION_TOOLS.has(tool) && dispatched) return next()
        // 非校验类工具不享受豁免：派发后仍亲自执行同样是违规，计数走 post-dispatch 阶段。
        // 段键 = turnStart + 本轮真人消息条数 N；派发前 / 派发后独立计数（两阶段互不混合）。
        // 本段已声明编排型自查（self_work_intent 且 segmentKey 匹配）→ 不计数、不提醒，直接放行；
        // segmentKey 不匹配（下一条真人消息 / 新 turn）时声明自然失效，恢复计数与提醒。
        const segmentKey = `${turnStart}:${humanMessageCount}`
        const closed = selfWorkSegments.get(session)
        if (closed !== undefined && closed !== null && closed.segmentKey === segmentKey) return next()
        const phase = dispatched ? 'post-dispatch' : 'pre-dispatch'
        let counts = gateCounts.get(session)
        if (counts === undefined) {
          counts = new Map()
          gateCounts.set(session, counts)
        }
        const countKey = `${phase}:${segmentKey}`
        const count = (counts.get(countKey) ?? 0) + 1
        counts.set(countKey, count)
        // 只在首次命中与其后每第 GATE_REMIND_EVERY 次命中（1、4、7…）投递提醒；其它命中只放行、不叠加提醒。
        if (count !== 1 && (count - 1) % GATE_REMIND_EVERY !== 0) return next()
        // 提醒键带 count：同一 key 不会吞掉不同计数点的重提醒。
        remindOnce(agent, `lead-evidence:${countKey}:${count}`, leadGateReminder(caps, tool, dispatched, humanMessageCount, count, optOutToolReady))
        return next()
      }
      return next()
    } catch (error) {
      warnFailOpen(tool, `成员门禁评估失败：${error instanceof Error ? error.message : String(error)}`)
      return next()
    }
  })

  // 子代理模型路由：判别只看两件事——本会话 /using-agent-team 或 Team 按钮已开启，且 spec.provider 对应的
  // provider 声明了 capabilities.agentOptions（公开访问器 subagents.getProvider，见
  // subagent/src/index.ts:573-575；能力形状见 subagent-fork-in-process/src/index.ts:61-62）。
  // 成员判定 = childId ∈ root 会话 team/member 事件登记的 member.id 集合；childId 存在本身不是判据。
  // teammate / 普通 subagent / fork / workflow 的本地 in-process 路径一律适用；
  // 外部 provider（acp / codex / claude-code / dsh-sdk）capabilities.agentOptions === false，原样放行，
  // 不按名字特判、也不改它们的路由。命中即严格覆盖 provider/model 并删掉继承来的 reasoningEffort
  // （child-agent.ts:117 只在调用方未显式给 reasoningEffort 时才清继承值），其余 agentOptions 字段
  // （maxTokens 等）与返回值/异常原样透传；入参 spec 不被就地改写。
  // 会话读不到（commandState 抛 TypeError）或 getProvider 抛错一律 fail-open：不注入、不抛，warn 一次避免逐次刷屏。
  let warnedRoute = false
  const warnRoute = (detail) => {
    if (warnedRoute) return
    warnedRoute = true
    ctx.logger?.warn?.(`[force-subagent] ${detail}，子代理模型路由未注入。`)
  }

  /**
   * 模型覆盖可观测性（覆盖优先不变：resolveRoute 的判定口径一行未动）。
   * 触发条件：注入的 provider/model ≠ gateSession 的当前模型选择。留痕两条：
   * 1) ctx.logger.warn 一条，含 session id、会话模型、注入模型、命中的 workspace key 与覆盖来源；
   * 2) 一条 [team-gate] MODEL_OVERRIDE 提醒，复用软门禁既有通道 remindOnce（agent.inject + notice）。
   * 去重口径：WeakMap<会话对象, Set<kind + 注入路由>> —— 同一「会话 + 注入路由」只留痕一次，
   * 与 memberReadFailures / remindedKeys 的 WeakMap 口径一致（随会话回收，无容量上限）。
   * fail-open：本函数内部消化全部异常成一次 warn（不抛给 startActivation、不取消注入）；
   * 读不到会话当前模型时不比较也不告警——判定不了就不告警，与 provider 不可查询时的既有口径一致。
   */
  const overrideReports = new WeakMap()
  let warnedOverrideRead = false
  let overrideLoggerFailures = 0
  /**
   * 留痕专用的告警出口：告警本身不得成为异常来源。宿主 logger 自己抛错时按仓库既有的 sink 兜底口径
   * （见 applyRuntimeLimit 的 console.error 兜底，index.js:776）只兜底一次，并计数，
   * 让「告警通道坏了」这件事本身可见，而不是被空 catch 吞掉。
   */
  const overrideWarn = (detail) => {
    try {
      ctx.logger?.warn?.(`[force-subagent] ${detail}`)
    } catch (error) {
      overrideLoggerFailures += 1
      if (overrideLoggerFailures === 1) {
        console.error(`[force-subagent] 模型覆盖留痕的告警通道失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const warnOverrideRead = (detail) => {
    if (warnedOverrideRead) return
    warnedOverrideRead = true
    overrideWarn(`${detail}，本次模型覆盖留痕跳过（注入照常执行）。`)
  }
  const KIND_LABEL = { member: '成员', subagent: '子代理', reviewer: '审查代码', engineRestart: '引擎重启' }
  const kindLabel = (kind) => KIND_LABEL[kind] ?? String(kind)

  const observeRouteOverride = (agent, gateSession, kind, workspaceKey, route, scopedHit, preloadedProjection) => {
    try {
      if (gateSession === null || typeof gateSession !== 'object') return
      if (typeof route?.provider !== 'string' || typeof route?.model !== 'string') return
      const sessionModel = sessionModelSelection(ctx, gateSession, (error) => {
        warnOverrideRead(`读取会话 ${sessionIdOf(gateSession) ?? '（id 不可读）'} 的当前模型失败：${error instanceof Error ? error.message : String(error)}`)
      }, preloadedProjection)
      if (sessionModel === undefined) return
      if (sessionModel.provider === route.provider && sessionModel.model === route.model) return
      const routeKey = `${kind}|${route.provider}/${route.model}`
      let seen = overrideReports.get(gateSession)
      if (seen === undefined) {
        seen = new Set()
        overrideReports.set(gateSession, seen)
      }
      if (seen.has(routeKey)) return
      seen.add(routeKey)
      const sessionId = sessionIdOf(gateSession) ?? '（会话 id 不可读）'
      const source = scopedHit
        ? `工作区 ${workspaceKey} 的 ${kind} 条目覆盖`
        : workspaceKey === undefined
          ? '未命中任何 workspace key，取全局路由'
          : `workspace key ${workspaceKey} 无 ${kind} 条目，取全局路由`
      overrideWarn(
        `模型覆盖留痕：session=${sessionId} 会话模型=${sessionModel.provider}/${sessionModel.model} → 注入模型=${route.provider}/${route.model}（${kindLabel(kind)}；来源：${source}）`,
      )
      remindOnce(agent, `model-override:${routeKey}`,
        `[team-gate] MODEL_OVERRIDE: ${kindLabel(kind)}模型被覆盖——会话 ${sessionId} 的当前模型是 ${sessionModel.provider}/${sessionModel.model}，本次实际注入 ${route.provider}/${route.model}（来源：${source}）。覆盖优先仍然生效，本条只是留痕；要换回会话模型，改的是 dsh-force-subagent 的 ${kind} 路由或对应 workspaces 条目，不是 /using-agent-team。`)
    } catch (error) {
      warnOverrideRead(`模型覆盖留痕评估失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const installTeamMemberRoute = (subagents) => {
    const original = subagents?.startActivation
    if (typeof original !== 'function') return
    if (original[ROUTE_WRAPPED] === true) {
      // 已包裹：重复 apply / 重复加载不叠加。按次告警（每次 apply 一次，非每次调用），
      // 否则静默跳过会让「为何不生效」无从排查。
      ctx.logger?.warn?.('[force-subagent] 子代理路由包裹已安装，跳过重复 apply。')
      return
    }
    const wrapped = function startActivation(spec) {
      // 每次激活实时读一次配置：设置文档写入不触发插件热重载，apply 时的快照会过期。
      const live = resolveConfig(liveConfig(ctx, config), configWarn)
      if (live.enabled === false) return original.call(this, spec)
      let nextSpec = spec
      // 入参形状兼容（0.2.2-rc.2）：SubagentActivationSpec 是**扁平**的——
      // `extends Omit<SubagentStartRequest, 'label' | 'signal'>`（宿主 packages/subagent/subagent/src/types.ts:29），
      // parent / prompt / agentOptions 与 provider / label / delivery / signal 同在顶层，
      // 调用点 tool-subagent/src/index.ts:317-333 也是 `{ provider, label, ...request, signal, delivery }` 展开；
      // 生产 spec 里没有 `request` 包装键。rc.1 与本仓库旧测试用 spec.request 包装。
      // 判据：顶层有 parent 就认顶层（宿主当前消费的形状），否则回落 request 包装；
      // 两者都拿不到 parent 时沿用既有 fail-open：不注入、不抛。
      const nested = spec?.request !== undefined && spec?.parent === undefined
      const request = nested ? spec.request : spec
      if (request !== undefined && request !== null) {
        try {
          const parent = request.parent
          // 父会话可能是 teammate（它自己没有 /using-agent-team 记录）：与门禁分支同源，
          // 先解析 membership 拿团队 root 会话，否则 teammate 派生的子代理会漏注入。
          const parentMembership = resolveMembership(ctx, parent)
          const gateSession = parentMembership?.root?.session ?? parent?.session
          const gate = activationCommandState(ctx, gateSession)
          if (gate.state.enabled) {
            // 能力判定只认公开访问器返回的 provider 对象；拿不到（无 getProvider / undefined / 非对象）
            // 就 fail-open 不注入，也不 warn——这不是故障，只是该 provider 未注册或不可查询。
            const provider = typeof subagents.getProvider === 'function' ? subagents.getProvider(spec.provider) : undefined
            if (provider !== undefined && provider !== null && typeof provider === 'object'
              && provider.capabilities?.agentOptions === true) {
              const rosterIds = memberIds(gateSession, (error) => {
                ctx.logger?.warn?.(`[force-subagent] 读取会话 team/member 事件失败，本次按「非成员」处理：${error instanceof Error ? error.message : String(error)}`)
              })
              // 成员判定保持原语义，不得放宽成「全员 member」：
              //  - 带 childId（rc.1 宿主写法，或 rc.2 本地 child 的预留身份 types.ts:41）：优先 team/member 名册，
              //    名册为空才看父是不是 root；
              //  - 不带 childId（rc.2 外部调用恒如此）：只能用 parent 的身份推断——root（Lead）直接派的子级才是
              //    成员，teammate 再派的下级、以及身份解析不出来的父，一律走 'subagent' 路由。
              const isMember = typeof spec.childId === 'string'
                ? (rosterIds.size > 0 ? rosterIds.has(spec.childId) : parentMembership?.role === 'lead')
                : parentMembership?.role === 'lead'
              // 工作区覆盖：workspaceKey 优先取工作区目录（旧形状 path；0.4 由 environments.mainDirectory 解析），
              // 未注册目录用 cwd 本身；目录与 cwd 都拿不到则回退全局。
              const workspaceKey = workspaceKeyFor(ctx, gateSession)
              // engineRestart / reviewer 是可选路由：只在激活本身被识别为对应任务（引擎重启 / 审查代码）时
              // 参与判定，优先级链是 工作区 engineRestart > 全局 engineRestart > 工作区 reviewer > 全局 reviewer
              // > 该激活本来的 member / subagent 路由。任一可选路由未配置（resolveRoute 返回 undefined）时，
              // kind 与 route 都与未引入该路由前完全一致（零回归）。
              const baseKind = isMember ? 'member' : 'subagent'
              const engineRestartRoute = isEngineRestartActivation(spec, request)
                ? resolveRoute(live, workspaceKey, 'engineRestart')
                : undefined
              const reviewerRoute = engineRestartRoute === undefined && isReviewerActivation(spec, request)
                ? resolveRoute(live, workspaceKey, 'reviewer')
                : undefined
              const kind = engineRestartRoute !== undefined
                ? 'engineRestart'
                : reviewerRoute !== undefined ? 'reviewer' : baseKind
              const route = engineRestartRoute ?? reviewerRoute ?? resolveRoute(live, workspaceKey, baseKind)
              const agentOptions = {
                ...(request.agentOptions ?? {}),
                provider: route.provider,
                model: route.model,
              }
              if (route.reasoningEffort !== undefined) {
                agentOptions.reasoningEffort = route.reasoningEffort
              } else {
                // 显式给了 reasoningEffort 也要删：核心只在「调用方未显式给」时才清继承的推理档位。
                delete agentOptions.reasoningEffort
              }
              // 注入落点必须是顶层 agentOptions：宿主只读顶层——manager.resolveChildAgentOptions(parent,
              // spec.agentOptions)（packages/subagent/subagent/src/manager.ts:340），写进 request 包装等于没写。
              // 仍组装新 spec 而非就地写：入参 spec 保持未污染，调用方与并发观察者看到的仍是原值。
              nextSpec = { ...spec, agentOptions }
              // rc.1 嵌套形状（spec.request 包装）保留兼容写回：包装内同步更新，宿主消费的仍是顶层。
              if (nested) nextSpec = { ...nextSpec, request: { ...request, agentOptions } }
              // 注入已经发生（覆盖优先不变），这里只补留痕：注入模型 ≠ 会话当前模型时 warn + [team-gate] 提醒各一次。
              observeRouteOverride(parent, gateSession, kind, workspaceKey, route,
                workspaceKey !== undefined && live.workspaces?.[workspaceKey]?.[kind] !== undefined,
                gate.preloaded)
            }
          }
        } catch (error) {
          warnRoute(`子代理路由判定失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return original.call(this, nextSpec)
    }
    wrapped[ROUTE_WRAPPED] = true
    subagents.startActivation = wrapped
    // disposer 必须删掉本插件写入的自有属性，既不回写 original、也不做身份比较：真实 cordis 4.0.5 的
    // subagents 服务是 traceable Proxy，每次读取方法属性都生成新的函数 Proxy（保留 this 绑定），故
    // `subagents.startActivation === wrapped` 恒为 false；回写 original 则会在 Proxy 上留下自有影子属性，
    // 永久遮蔽宿主 prototype 上的新方法（真实 E2E 探针 c6_ownPropertyAfterDispose=true）。
    // delete 移除本插件写入的自有影子属性后，宿主原型方法随之恢复；本插件未写入时 delete 是 no-op。
    ctx.effect(() => () => {
      delete subagents.startActivation
    }, 'force-subagent:team-member-route')
  }
  installTeamMemberRoute(ctx.get('subagents'))

  /**
   * self_work_intent + dispatch_judgement：两个 Lead 专用工具在同一注册块里紧邻注册（后者紧随前者）。
   * self_work_intent：Lead 显式声明「本段做编排型自查（按系统提示【先判断】步骤逐项判断后，
   * 少量定向调研再派发）」，关闭本段 [team-gate] 提醒；工具调用落在会话事件流里可审计，下一条真人消息或新 turn 自动恢复提醒。
   * dispatch_judgement：Lead 在调用任何其他工具前声明【先判断】的结果与理由（task_type / path / reason），
   * 以工具调用 UI 呈现给用户，不写成可见回复正文的纯文本；无关闭提醒副作用（关闭提醒仍只由 self_work_intent 负责）。
   * 降级链（设计 §2）：tools 服务或 register 缺失 → 静默降级——产品理由：正常宿主 inject 已声明 tools，
   * tools 缺失时能力探测路径（capabilitiesFor → noteToolProbeFallback）本身已 warn-once 可观测；register 缺失
   * 仅出现在降级 / 精简夹具，两个工具都不注册、不新增 warn；register 抛错仍 warn 一次（见下方 catch），此处再 warn 只是重复同一事实。
   * optOutToolReady 只能在两个 register 都成功后置 true；保持 false → 提醒与 nudge / notice 文案不出现这两个工具名。
   * execute 永不抛错：全部异常收敛为 ok:false 文案（不空 catch 吞错不给用户信息）。
   */
  const toolsSvc = typeof ctx.get === 'function' ? ctx.get('tools') : undefined
  if (toolsSvc && typeof toolsSvc.register === 'function') {
    try {
      toolsSvc.register({
        name: SELF_WORK_TOOL,
        description: 'Lead 专用：声明本段的编排型自查并关闭本段 [team-gate] 委派提醒（下一条真人消息或新一轮自动恢复）。仅当任务本身不是调研/排查/对比/评估/资料检索类，且 Lead 先做少量定向调研能显著帮助更好地拆分与编排 subagents 时才调用；调用前必须按系统提示【先判断】的步骤逐项判断（有步骤、有条理地思考后再做判断）。reason 写明：① 任务类型（确认不是调研类）；② 缺少哪些编排必需信息；③ Lead 自查范围（只做编排所需，不顺手完成实现）；④ 自查后如何拆分与派发 subagents。任务本身是调研/排查/对比/评估时必须派发 subagents，不得调用本工具；忘记委派时不要调用。成员调用无效。',
        parameters: {
          type: 'object',
          properties: {
            reason: { type: 'string', minLength: 1, description: '编排型自查声明（会记录在会话里供用户查看），按顺序写明：① 任务类型（确认不是调研/排查/对比/评估类）；② 为拆分与编排 subagents 缺少哪些编排必需信息（模块边界 / 现有实现 / 写范围 / 依赖）；③ 你的自查范围（只做编排必需的最小调研，不顺手完成实现）；④ 自查后如何拆分与派发 subagents。' },
          },
          required: ['reason'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok', 'message'], additionalProperties: false },
          render(_args, value) {
            return [{ type: 'text', text: String(value?.message ?? '') }]
          },
        },
        execute(args, exec) {
          try {
            const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
            if (reason === '') {
              return { ok: false, message: 'self_work_intent 需要非空的 reason：请按【先判断】步骤写明任务类型、缺少的编排信息、自查范围与自查后如何拆分派发 subagents。' }
            }
            const agent = exec?.agent
            const session = agent?.session
            if (session === undefined || session === null) {
              return { ok: false, message: 'self_work_intent 无法定位当前会话（exec.agent.session 缺失），本次未关闭提醒。' }
            }
            const depth = session.header?.delegationDepth ?? 0
            if (Number(depth) >= 1 || resolveMembership(ctx, agent)?.role === 'teammate') {
              return { ok: false, message: 'self_work_intent 仅 Lead 可用：成员直接执行分到的任务，不需要关闭 Lead 委派提醒。' }
            }
            let gateEnabled
            try {
              gateEnabled = effectiveEnabledIn(ctx, session)
            } catch (error) {
              return { ok: false, message: `self_work_intent 读取会话事件失败，本次未关闭提醒：${error instanceof Error ? error.message : String(error)}` }
            }
            if (!gateEnabled) {
              return { ok: false, message: '当前会话未开启 Agent-Team 强制委派提示，无需关闭提醒。' }
            }
            const events = readEvents(session)
            const anchor = turnAnchorFromEvents(events)
            if (!anchor) {
              return { ok: false, message: 'self_work_intent 无法定位当前段（会话事件里找不到 turn/start），本次未关闭提醒。' }
            }
            const segmentKey = `${anchor.turnStart}:${anchor.humanMessageCount}`
            selfWorkSegments.set(session, { segmentKey, reason, at: Date.now() })
            return { ok: true, message: '已记录本段编排型自查声明并关闭 [team-gate] 提醒；下一条真人消息或新一轮开始后自动恢复。' }
          } catch (error) {
            return { ok: false, message: `self_work_intent 执行失败，本次未关闭提醒：${error instanceof Error ? error.message : String(error)}` }
          }
        },
      })
      toolsSvc.register({
        name: JUDGEMENT_TOOL,
        description: 'Lead 专用：在调用任何其他工具之前声明【先判断】的结果与理由（任务类型、选择的路径、为什么），以工具调用 UI 呈现给用户，不要写成可见回复正文的纯文本，也不要只写在内部思考里。【先判断】政策：调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询类任务必须派发 subagents；非调研类任务仅当少量定向自查显著有助编排时才先做最小范围自查再派发；需要最小范围自查时另调 self_work_intent 关闭本段提醒。成员调用无效。',
        parameters: {
          type: 'object',
          properties: {
            task_type: { type: 'string', minLength: 1, description: '任务类型：写明任务本身属于调研 / 排查 / 对比 / 评估 / 资料检索 / 技术咨询等调研类，还是实现 / 修改 / 配置 / 部署 / 修复等非调研类。' },
            path: { type: 'string', minLength: 1, description: '选择的路径（拆成子任务派发 / 先做最小范围调研再派发 / 直接派发 / 无需委派直接执行 等）：写明三步【先判断】逐项过完后选定的行动路径。' },
            reason: { type: 'string', minLength: 1, description: '为什么这样判断（简短理由）：写明得出该任务类型与路径的简短理由。' },
          },
          required: ['task_type', 'path', 'reason'],
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: { ok: { type: 'boolean' }, message: { type: 'string' } }, required: ['ok', 'message'], additionalProperties: false },
          render(_args, value) {
            return [{ type: 'text', text: String(value?.message ?? '') }]
          },
        },
        execute(args, exec) {
          try {
            const taskType = typeof args?.task_type === 'string' ? args.task_type.trim() : ''
            const path = typeof args?.path === 'string' ? args.path.trim() : ''
            const reason = typeof args?.reason === 'string' ? args.reason.trim() : ''
            if (taskType === '' || path === '' || reason === '') {
              return { ok: false, message: 'dispatch_judgement 需要非空的 task_type、path、reason：请写明任务类型、选择的路径与为什么这样判断。' }
            }
            const agent = exec?.agent
            const session = agent?.session
            if (session === undefined || session === null) {
              return { ok: false, message: 'dispatch_judgement 无法定位当前会话（exec.agent.session 缺失），本次未记录【先判断】。' }
            }
            const depth = session.header?.delegationDepth ?? 0
            if (Number(depth) >= 1 || resolveMembership(ctx, agent)?.role === 'teammate') {
              return { ok: false, message: 'dispatch_judgement 仅 Lead 可用：成员直接执行分到的任务，不需要声明【先判断】。' }
            }
            let gateEnabled
            try {
              gateEnabled = effectiveEnabledIn(ctx, session)
            } catch (error) {
              return { ok: false, message: `dispatch_judgement 读取会话事件失败，本次未记录【先判断】：${error instanceof Error ? error.message : String(error)}` }
            }
            if (!gateEnabled) {
              return { ok: false, message: '当前会话未开启 Agent-Team 强制委派提示，本次未记录【先判断】。' }
            }
            return { ok: true, message: '已记录【先判断】——任务类型：' + taskType + '；选择的路径：' + path + '；理由：' + reason }
          } catch (error) {
            return { ok: false, message: `dispatch_judgement 执行失败，本次未记录【先判断】：${error instanceof Error ? error.message : String(error)}` }
          }
        },
      })
      optOutToolReady = true
    } catch (error) {
      ctx.logger?.warn?.(`[force-subagent] ${SELF_WORK_TOOL} / ${JUDGEMENT_TOOL} 注册失败，Lead 工具通道不可用（提醒与 nudge / notice 文案不再提这两个工具名）：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const systemPrompt = ctx.get('systemPrompt')
  const commands = ctx.get('commands')
  if (!systemPrompt || !commands) {
    ctx.logger?.warn?.(`[force-subagent] 服务未就绪（inject 未生效？）：${!systemPrompt ? 'systemPrompt ' : ''}${!commands ? 'commands' : ''}缺失，提示与命令停用（门禁仍生效）。`)
    return
  }

  try {
    systemPrompt.section({
      name: SECTION_NAME,
      order: SECTION_ORDER,
      text: (context) => {
        try {
          const agent = context?.agent
          const session = agent?.session
          if (session === undefined || session === null) return ''
          // 每次装配按本步 toolSet 重新探测（不冻结）：Team 开关 / preset 变化后下一步自动换档（设计 §3.4）。
          const caps = capabilitiesFor(context)
          const mode = modeFor() === 'flat' ? 'flat' : 'nested'
          const membership = agent === undefined ? undefined : resolveMembership(ctx, agent)
          if (membership?.role === 'teammate') {
            const rootSession = membership.root.session
            return promptText(effectiveCommandState(ctx, rootSession), memberNudge(caps, mode))
          }
          const nudge = leadNudge(caps, optOutToolReady)
          return promptText(effectiveCommandState(ctx, session), mode === 'flat' ? nudge + flatLeadAppendix(caps) : nudge)
        } catch (error) {
          ctx.logger?.warn?.(`[force-subagent] 读取会话事件失败，本次不注入 Agent-Team 提示：${error instanceof Error ? error.message : String(error)}`)
          return ''
        }
      },
    })
  } catch (error) {
    if (!(error instanceof Error) || !/already registered/.test(error.message)) throw error
    ctx.logger?.warn?.(`[force-subagent] systemPrompt section "${SECTION_NAME}" 已存在（同一插件只允许挂载一次：检查 profile 是否同时存在 bundle 自挂载与手工 insert）。本次跳过 section 注册，命令仍会注册。`)
  }

  /** 投递模型可见 notice 并返回会话页一行结果（原命令成功路径，setEnabled 同步之后执行）。 */
  const finishCommand = (invocation, state) => {
    deliver(
      invocation?.agent,
      state.enabled && state.task !== undefined ? 'steer' : 'inject',
      buildNotice(state, latestCaps, optOutToolReady),
      (detail) => ctx.logger?.warn?.(`[force-subagent] ${detail}，命令仍返回成功。`),
    )
    return { kind: 'success', text: resultText(state) }
  }

  /**
   * 把命令开关同步回宿主 Team mode（根会话 agentTeams.setEnabled）。
   * 仅当 root === agent 时允许（宿主 setEnabled 对后代抛 TEAM_LEAD_REQUIRED）；失败返回 error 结果，
   * 不投递 notice、不抛异常。agent / root 缺失或 rootOf 抛错同样收敛为 error。
   */
  const syncTeamMode = async (agentTeams, setEnabled, invocation, state) => {
    const agent = invocation?.agent
    if (agent === undefined || agent === null) {
      return { ok: false, result: { kind: 'error', text: '同步智能体团队协作开关失败：无法定位当前会话（invocation.agent 缺失）。' } }
    }
    let root
    try {
      const subagents = ctx.get?.('subagents')
      root = typeof subagents?.rootOf === 'function' ? subagents.rootOf(agent) : agent
    } catch (error) {
      return { ok: false, result: { kind: 'error', text: `同步智能体团队协作开关失败：${errText(error)}` } }
    }
    if (root === undefined || root === null) {
      return { ok: false, result: { kind: 'error', text: '同步智能体团队协作开关失败：无法定位团队根会话。' } }
    }
    if (root !== agent) {
      return { ok: false, result: { kind: 'error', text: '/using-agent-team 只能在根会话执行（智能体团队协作开关仅根会话可切换）。' } }
    }
    try {
      await setEnabled.call(agentTeams, root, state.enabled, invocation?.signal)
    } catch (error) {
      return { ok: false, result: { kind: 'error', text: `同步智能体团队协作开关失败：${errText(error)}` } }
    }
    return { ok: true }
  }

  /**
   * 命令 handler：会话页一行结果 + 一条模型可见 notice（带 task 走 steer，其余走 inject）。
   * 双向绑定：宿主存在 agentTeams.setEnabled 时先同步 Team mode（返回 Promise，宿主命令服务 await），
   * 同步成功后才 deliver；旧宿主 / 无团队包跳过同步并保持同步返回（兼容既有同步调用方）。
   * 同步失败返回 error 且不 deliver。
   */
  const handleCommand = (invocation) => {
    const state = parseCommandInput(invocation?.rawInput)
    let agentTeams
    try {
      agentTeams = ctx.get?.('agentTeams')
    } catch (error) {
      return { kind: 'error', text: `同步智能体团队协作开关失败：${errText(error)}` }
    }
    let setEnabled
    if (agentTeams !== undefined && agentTeams !== null) {
      try {
        setEnabled = agentTeams.setEnabled
      } catch (error) {
        return { kind: 'error', text: `同步智能体团队协作开关失败：${errText(error)}` }
      }
    }
    if (typeof setEnabled !== 'function') return finishCommand(invocation, state)
    return syncTeamMode(agentTeams, setEnabled, invocation, state).then((synced) => (
      synced.ok ? finishCommand(invocation, state) : synced.result
    ))
  }

  try {
    commands.register({
      name: COMMAND_NAME,
      description: '为本会话启用 Agent-Team 强制委派提示，可下达任务，持久到 /using-agent-team off。',
      input: { hint: '<task> | on | off' },
      handler: handleCommand,
    })
  } catch (error) {
    if (!(error instanceof Error) || !/already registered/.test(error.message)) throw error
    ctx.logger?.warn?.(`[force-subagent] 命令 "${COMMAND_NAME}" 已被另一个插件注册（很可能是旧版 dsh-plugin-subagent-director）。修复：将 dsh-plugin-subagent-director 升级到已删除该命令的版本后重启宿主；本次跳过命令注册，systemPrompt 提示仍然生效。`)
  }

  /** 成员容量命令：不带参数 = 读当前值与来源；带整数 = 经 settings 服务写 subagent 命名空间（宿主持久化 + 即时生效）。 */
  try {
    commands.register({
      name: LIMIT_COMMAND_NAME,
      description: `读取或设置 Agent-Team 成员容量：不带参数读当前值与来源，带整数写入 ${CAPACITY_NS}.${CAPACITY_LIMIT_KEY}（rc.2 的宿主旋钮，由宿主持久化并即时生效）。`,
      input: { hint: `[<1–${MAX_CAPACITY_LIMIT} 的整数>]` },
      handler: async (invocation) => {
        const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
        if (raw === '') {
          const read = readCapacity(ctx)
          if (!read.ok) return { kind: 'error', text: `读取成员容量失败：${read.error}` }
          const depth = read.depth === undefined ? '' : `，嵌套深度上限 ${read.depth}`
          return { kind: 'success', text: `Agent-Team 成员容量：${read.limit}${depth}（来源：${capacitySourceLabel(read.source)}）` }
        }
        const result = await setCapacity(ctx, raw)
        if (!result.ok) return { kind: 'error', text: `设置成员容量失败：${result.error}` }
        return { kind: 'success', text: `Agent-Team 成员容量：${result.limit}（${result.status.message}）` }
      },
    })
  } catch (error) {
    if (!(error instanceof Error) || !/already registered/.test(error.message)) throw error
    ctx.logger?.warn?.(`[force-subagent] 命令 "${LIMIT_COMMAND_NAME}" 已被占用，本次跳过注册：/team-limit 不可用，成员容量仍只能在设置页改 ${CAPACITY_NS} 的 ${CAPACITY_LIMIT_KEY}。`)
  }
}
