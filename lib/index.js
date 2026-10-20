/**
 * dsh-cost-pill · 宿主半边
 *
 * 三件事：
 *   1. 把「本会话 API 费用」注册成官方会话投影（`ctx.sessionProjections` 的 `costPill`
 *      单元），浏览器半边用插槽运行时给的 `useProjection('costPill')` 读取；
 *   2. 在 web server 上注册 **loopback-only** 路由：
 *      - `/api/cost-pill/balance`：提供商账户余额（Key 只在宿主进程内使用）；
 *      - `/api/cost-pill/tree`：**含整棵子代理树**的会话费用汇总 —— 子代理是独立会话，
 *        投影只覆盖本会话自己的日志，而子代理烧的是同一个余额，必须单独汇总。
 *
 * 为什么余额/树不也走投影：投影的契约是「对已提交事件做同步纯折叠」，不能做 I/O，
 * 也看不到其他会话的日志。账户余额是外部状态；子代理属于别的会话 —— 两者都走只读
 * 的精确路由；API Key 只在宿主进程内解析与使用，**绝不**回传浏览器。
 *
 * 模型可见面：无。本插件不注入任何提示词、消息、工具或模型调用。
 */

import { statSync } from 'node:fs'

import { DEEPSEEK_DEFAULTS, balanceStatusOf, foreignCallerOf, queryBalance } from './balance.js'
import {
	collectTree,
	findWorkspaceDir,
	foldFile,
	listWorkspaceSessions,
	normalizeSessionId,
	sessionLogFile,
	sessionsRoot
} from './tree.js'
import { DEFAULT_TTL_MS, DEFAULT_TIMEOUT_MS, PRICING_URL, defaultCachePath, loadPricingModels, toPricingTable } from './price-source.js'
import { queryZaiQuota } from './zai-quota.js'
import { PRICING_CHECKED_AT, PRICING_SOURCE, applyEvent, initialState, resolvePricing, viewOf } from './pricing.js'

/** 客户端读取用的投影键（浏览器半边必须用同一个字符串）。 */
export const PROJECTION_KEY = 'costPill'

/** 状态结构或折叠语义一变就要 +1；注册表拒绝同键不同版本共享 cell。 */
export const STATE_VERSION = 1

/** 余额路由路径（精确路由，落在 /api 下）。 */
export const BALANCE_PATH = '/api/cost-pill/balance'

/** 含子代理树的费用汇总路由（精确路由，落在 /api 下）。 */
export const TREE_PATH = '/api/cost-pill/tree'

/** 智谱 GLM Coding Plan 额度路由（精确路由，落在 /api 下）。 */
export const ZAI_QUOTA_PATH = '/api/cost-pill/zai-quota'

/**
 * 客户端轮询参数随 payload 下发（余额与额度路由都带）：调参只改宿主一处，
 * 客户端不硬编码周期。`pollMs` 按数据分路 —— 余额 5 分钟、额度 2 分钟、树 30 秒；
 * `idleAfterMs` / `idlePollMs` 是空闲降频阈值（页面无操作多久算空闲、空闲后多久一轮）。
 */
const CLIENT_POLL_DEFAULTS = {
	pollMs: { balance: 300_000, quota: 120_000, tree: 30_000 },
	idleAfterMs: 300_000,
	idlePollMs: 300_000
}

export const name = 'dsh-cost-pill'

/** 投影注册表与 web server 都是硬依赖：缺任一都无法提供完整功能。 */
export const inject = ['sessionProjections', 'webServer']

/**
 * 注册表只用到 schema 的 `.parse(value)`（校验检查点与视图）。
 * 优先用官方 schemastery 拿到真实校验；万一它在当前解析根下不可 import
 * （本地 link 安装的插件，其依赖不一定能沿 node_modules 链找到），退化为直通
 * schema，功能不受影响，只是少了校验。
 */
async function loadSchemaFactory() {
	try {
		const mod = await import('@deepseek-ai/schemastery')
		const candidate = mod?.default ?? mod
		if (typeof candidate?.object === 'function') return candidate
	} catch {
		/* 落到直通 schema */
	}
	return undefined
}

/** 直通 schema：只满足注册表的 `.parse()` 契约。 */
function passthroughSchema() {
	return {
		parse: (value) => value,
		toString: () => 'passthrough'
	}
}

/**
 * 把任一 schema 实例对齐到注册表契约（`.parse(value)`）。
 *
 * 注册表只调用 `.parse`（zod 式），而 schemastery 的实例是**可调用函数、没有 .parse**
 * （校验靠 `schema(value)` 调用形式，非法输入抛错）——直接把实例交给注册表，会在
 * 检查点恢复与视图重算处抛 `TypeError`，炸掉整份会话投影快照。因此可调用的实例
 * 一律包一层 `.parse` 委托；既保留了真实校验，又满足注册表契约。
 */
function toContract(schema) {
	if (schema === null || schema === undefined) return passthroughSchema()
	if (typeof schema.parse === 'function') return schema
	if (typeof schema === 'function') {
		return {
			parse: (value) => schema(value),
			toString: () => 'schemastery(callable)'
		}
	}
	return passthroughSchema()
}

function buildSchemas(Schema) {
	if (Schema === undefined) {
		return { stateSchema: passthroughSchema(), viewSchema: passthroughSchema() }
	}
	const Buckets = Schema.object({
		input: Schema.number().default(0),
		cacheRead: Schema.number().default(0),
		cacheWrite: Schema.number().default(0),
		output: Schema.number().default(0)
	})
	const Periods = Schema.object({ peak: Buckets, offpeak: Buckets })
	const stateSchema = Schema.object({
		total: Periods,
		models: Schema.dict(Periods),
		updatedAt: Schema.number().default(0),
		samples: Schema.number().default(0)
	})
	const Rates = Schema.object({
		input: Schema.number(),
		cacheRead: Schema.number(),
		cacheWrite: Schema.number(),
		output: Schema.number()
	})
	const viewSchema = Schema.object({
		cost: Schema.number(),
		peakCost: Schema.number(),
		offpeakCost: Schema.number(),
		unpriced: Schema.array(Schema.string()),
		models: Schema.array(
			Schema.object({
				key: Schema.string(),
				priced: Schema.boolean(),
				cost: Schema.number().default(0),
				peakCost: Schema.number().default(0),
				offpeakCost: Schema.number().default(0),
				rates: Schema.object({ offpeak: Rates, peak: Rates }),
				tokens: Schema.object({
					input: Schema.number(),
					cacheRead: Schema.number(),
					cacheWrite: Schema.number(),
					output: Schema.number(),
					total: Schema.number()
				}),
				cacheHitRate: Schema.union([Schema.number(), Schema.const(null)]),
				peakTokens: Schema.number().default(0),
				offpeakTokens: Schema.number().default(0)
			})
		),
		tokens: Schema.object({
			input: Schema.number(),
			cacheRead: Schema.number(),
			cacheWrite: Schema.number(),
			output: Schema.number(),
			total: Schema.number()
		}),
		cacheHitRate: Schema.union([Schema.number(), Schema.const(null)]),
		updatedAt: Schema.number(),
		samples: Schema.number(),
		// 价目表来源元信息：schemastery 只保留声明过的字段，所以这里必须声明，
		// 否则界面拿不到「这份价目是哪来的、什么时候核对的」。
		pricing: Schema.object({
			source: Schema.string(),
			url: Schema.string(),
			checkedAt: Schema.string(),
			fetchedAt: Schema.union([Schema.number(), Schema.const(null)]),
			error: Schema.union([Schema.string(), Schema.const(null)])
		})
	})
	return {
		stateSchema: toContract(stateSchema),
		viewSchema: toContract(viewSchema)
	}
}

export { buildSchemas }

//#region 价目表刷新

/** 在线刷新默认值（可被插件行 config 的 `pricingRefresh` 段覆盖）。 */
const REFRESH_DEFAULTS = {
	enabled: true,
	ttlMs: DEFAULT_TTL_MS,
	timeoutMs: DEFAULT_TIMEOUT_MS
}

/** 归一化 `pricingRefresh` 段。自定义 URL 必须是 https（不允许明文与本地地址）。 */
function resolveRefreshConfig(raw) {
	const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
	const number = (value, fallback) =>
		typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
	return {
		enabled: source.enabled === undefined ? REFRESH_DEFAULTS.enabled : source.enabled === true,
		ttlMs: number(source.ttlMs, REFRESH_DEFAULTS.ttlMs),
		timeoutMs: number(source.timeoutMs, REFRESH_DEFAULTS.timeoutMs),
		url: typeof source.url === 'string' && source.url.startsWith('https://') ? source.url : PRICING_URL,
		cachePath: typeof source.cachePath === 'string' && source.cachePath.length > 0 ? source.cachePath : defaultCachePath()
	}
}

//#endregion

//#region 余额路由

/** 余额配置默认值（可被插件行 config 的 `balance` 段覆盖）。 */
const BALANCE_DEFAULTS = {
	enabled: true,
	cacheMs: 120_000,
	timeoutMs: 15_000,
	lowThreshold: 10,
	resolveTimeoutMs: 5_000
}

/** 归一化插件行 config 里的 `balance` 段。timeoutMs 必须 > 0（0 会让 AbortSignal 立即中止，
 *  余额从此永久 unavailable 且没有任何告警——比缺省更糟）。 */
function resolveBalanceConfig(raw) {
	const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
	const positive = (value, fallback) =>
		typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
	const nonNegative = (value, fallback) =>
		typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
	return {
		enabled: source.enabled === undefined ? BALANCE_DEFAULTS.enabled : source.enabled === true,
		cacheMs: nonNegative(source.cacheMs, BALANCE_DEFAULTS.cacheMs),
		timeoutMs: positive(source.timeoutMs, BALANCE_DEFAULTS.timeoutMs),
		lowThreshold: nonNegative(source.lowThreshold, BALANCE_DEFAULTS.lowThreshold),
		resolveTimeoutMs: positive(source.resolveTimeoutMs, BALANCE_DEFAULTS.resolveTimeoutMs)
	}
}

/** 智谱额度配置默认值（可被插件行 config 的 `zaiQuota` 段覆盖）。warnThreshold 为**剩余**百分比下限，低于即标红。 */
const ZAI_QUOTA_DEFAULTS = {
	enabled: true,
	cacheMs: 120_000,
	timeoutMs: 15_000,
	resolveTimeoutMs: 5_000,
	warnThreshold: 20
}

/** 归一化插件行 config 里的 `zaiQuota` 段（写法对齐 balance 段）。 */
function resolveZaiQuotaConfig(raw) {
	const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
	const positive = (value, fallback) =>
		typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
	const nonNegative = (value, fallback) =>
		typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
	return {
		enabled: source.enabled === undefined ? ZAI_QUOTA_DEFAULTS.enabled : source.enabled === true,
		cacheMs: nonNegative(source.cacheMs, ZAI_QUOTA_DEFAULTS.cacheMs),
		timeoutMs: positive(source.timeoutMs, ZAI_QUOTA_DEFAULTS.timeoutMs),
		resolveTimeoutMs: positive(source.resolveTimeoutMs, ZAI_QUOTA_DEFAULTS.resolveTimeoutMs),
		warnThreshold: nonNegative(source.warnThreshold, ZAI_QUOTA_DEFAULTS.warnThreshold)
	}
}

/** 从 harness settings 的 `llm-deepseek` 命名空间 + credentials 缝解析连接事实。 */
async function deepseekFacts(ctx, resolveTimeoutMs) {
	const settings = ctx.get('settings')
	const deepseek = settings?.get?.('llm-deepseek')
	const apiKeyEnv =
		typeof deepseek?.apiKeyEnv === 'string' && deepseek.apiKeyEnv.length > 0
			? deepseek.apiKeyEnv
			: DEEPSEEK_DEFAULTS.apiKeyEnv
	const baseURL =
		typeof deepseek?.baseURL === 'string' && deepseek.baseURL.length > 0
			? deepseek.baseURL
			: DEEPSEEK_DEFAULTS.baseURL

	const credentials = ctx.get('credentials')
	let apiKey = ''
	if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
		let timer = null
		try {
			// 凭据缝可能等待交互而永不 settle：不给 resolve 加超时，单飞闸里的 promise
			// 会永远挂着，余额路由到进程重启前都无响应（含 ?refresh=1）。
			const hit = await Promise.race([
				credentials.resolve(apiKeyEnv),
				new Promise((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error('credentials resolve timeout')), resolveTimeoutMs)
				})
			])
			apiKey = typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : ''
		} catch {
			apiKey = ''
		} finally {
			clearTimeout(timer)
		}
	}
	return { baseURL, apiKey, apiKeyEnv }
}

/**
 * 从 harness settings 的 `llm-pi-ai` 命名空间解析 zai-coding-cn 的连接事实，
 * 并把编码端点域名映射到同站的额度端点（bigmodel.cn ↔ open.bigmodel.cn，
 * z.ai ↔ api.z.ai，与 cc-switch 的 zhipu_quota_base 同一判定）。
 * Key 同样只从 credentials 缝解析、只在宿主进程内使用。
 */
async function zaiFacts(ctx, resolveTimeoutMs) {
	const settings = ctx.get('settings')
	const provider = settings?.get?.('llm-pi-ai')?.providers?.['zai-coding-cn']
	const apiKeyEnv =
		typeof provider?.apiKeyEnv === 'string' && provider.apiKeyEnv.length > 0
			? provider.apiKeyEnv
			: 'ZAI_CODING_CN_API_KEY'
	const baseUrl =
		typeof provider?.baseUrl === 'string' && provider.baseUrl.length > 0
			? provider.baseUrl
			: 'https://open.bigmodel.cn/api/coding/paas/v4'
	const lower = baseUrl.toLowerCase()
	const host = lower.includes('z.ai') && !lower.includes('bigmodel.cn') ? 'https://api.z.ai' : 'https://open.bigmodel.cn'

	const credentials = ctx.get('credentials')
	let apiKey = ''
	if (credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function') {
		let timer = null
		try {
			const hit = await Promise.race([
				credentials.resolve(apiKeyEnv),
				new Promise((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error('credentials resolve timeout')), resolveTimeoutMs)
				})
			])
			apiKey = typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : ''
		} catch {
			apiKey = ''
		} finally {
			clearTimeout(timer)
		}
	}
	return { host, apiKey, apiKeyEnv }
}

function writeJson(res, status, payload) {
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
	res.end(JSON.stringify(payload))
}

/**
 * 余额的 TTL 缓存与单飞闸：手动刷新（`?refresh=1`）绕过 TTL，但仍与并发请求合并，
 * 因此连点刷新不会把上游打出一串请求。
 */
function createBalanceSource(ctx, config) {
	let cache = null
	let inflight = null
	let factsCache = null

	const load = async () => {
		// 凭据与 settings 极少变化，缓存 5 分钟，避免每次刷新都过一遍凭据缝。
		if (factsCache === null || Date.now() - factsCache.at > 300_000) {
			factsCache = { facts: await deepseekFacts(ctx, config.resolveTimeoutMs), at: Date.now() }
		}
		const { baseURL, apiKey, apiKeyEnv } = factsCache.facts
		if (apiKey === '') {
			return { ok: false, error: 'no-credential', message: apiKeyEnv, fetchedAt: Date.now() }
		}
		try {
			const balance = await queryBalance({ baseURL, apiKey, timeoutMs: config.timeoutMs })
			return { ok: true, balance, fetchedAt: Date.now() }
		} catch (error) {
			// stale 降级：上游失败不顶掉好数据。有成功缓存时原样返回并打 stale 标，
			// fetchedAt 保持原值，界面的「更新于」如实反映数据年龄。
			if (cache !== null && cache.ok === true) {
				return { ...cache, stale: true, lastError: error instanceof Error ? error.message : String(error) }
			}
			return {
				ok: false,
				error: balanceStatusOf(error),
				message: error instanceof Error ? error.message : String(error),
				fetchedAt: Date.now()
			}
		}
	}

	return async (force) => {
		if (!force && cache !== null && Date.now() - cache.fetchedAt < config.cacheMs) return cache
		if (inflight !== null) return inflight
		inflight = load()
			.then((result) => {
				cache = result
				return result
			})
			.finally(() => {
				inflight = null
			})
		return inflight
	}
}

//#endregion

/**
 * 智谱额度的 TTL 缓存与单飞闸（结构对齐 createBalanceSource）：手动刷新
 * （`?refresh=1`）绕过 TTL 但仍合并并发；Key 只在宿主进程内使用，绝不回给浏览器。
 */
function createZaiQuotaSource(ctx, config) {
	let cache = null
	let inflight = null
	let factsCache = null

	const load = async () => {
		if (factsCache === null || Date.now() - factsCache.at > 300_000) {
			factsCache = { facts: await zaiFacts(ctx, config.resolveTimeoutMs), at: Date.now() }
		}
		const { host, apiKey, apiKeyEnv } = factsCache.facts
		if (apiKey === '') {
			return { ok: false, error: 'no-credential', message: apiKeyEnv, fetchedAt: Date.now() }
		}
		try {
			const quota = await queryZaiQuota({ host, apiKey, timeoutMs: config.timeoutMs })
			return { ok: true, quota, fetchedAt: Date.now() }
		} catch (error) {
			// stale 降级：与余额路由同款 —— 上游失败时保留上次成功数据并打 stale 标。
			if (cache !== null && cache.ok === true) {
				return { ...cache, stale: true, lastError: error instanceof Error ? error.message : String(error) }
			}
			return {
				ok: false,
				error: balanceStatusOf(error),
				message: error instanceof Error ? error.message : String(error),
				fetchedAt: Date.now()
			}
		}
	}

	return async (force) => {
		if (!force && cache !== null && Date.now() - cache.fetchedAt < config.cacheMs) return cache
		if (inflight !== null) return inflight
		inflight = load()
			.then((result) => {
				cache = result
				return result
			})
			.finally(() => {
				inflight = null
			})
		return inflight
	}
}

/**
 * 插件主体。
 *
 * @param ctx - 插件上下文；`sessionProjections` 与 `webServer` 由 `inject` 保证存在。
 * @param config - 插件行 config：`pricing` 覆盖价目表（最高优先级），`pricingRefresh` 配置
 *   在线刷新，`balance` 配置余额路由。
 */
export async function apply(ctx, config) {
	const balanceConfig = resolveBalanceConfig(config?.balance)
	const refreshConfig = resolveRefreshConfig(config?.pricingRefresh)
	const Schema = await loadSchemaFactory()
	const { stateSchema, viewSchema } = buildSchemas(Schema)

	/**
	 * 价目表与它的来源元信息放在可变持有器里：在线刷新是**后台**完成的，投影的 view
	 * 每次被调用时读当前值，因此刷新会在下一个计费样本到来时体现（注册表只在事件提交
	 * 时重算 wire.view，没有「主动 poke」的接口 —— 这是投影契约的取舍，见 README）。
	 */
	const holder = {
		pricing: resolvePricing(config?.pricing),
		meta: { source: 'builtin', url: PRICING_SOURCE, checkedAt: PRICING_CHECKED_AT, fetchedAt: null, error: null }
	}

	ctx.sessionProjections.register({
		key: PROJECTION_KEY,
		stateVersion: STATE_VERSION,
		stateSchema,
		init: () => initialState(),
		apply: (state, event) => applyEvent(state, event),
		wire: {
			viewSchema,
			view: (state) => viewOf(state, holder.pricing, holder.meta)
		}
	})

	// 在线刷新：不阻塞注册与渲染，失败只降级来源（见 lib/price-source.js）。
	if (refreshConfig.enabled) {
		void loadPricingModels({
			cachePath: refreshConfig.cachePath,
			ttlMs: refreshConfig.ttlMs,
			timeoutMs: refreshConfig.timeoutMs,
			url: refreshConfig.url
		})
			.then((result) => {
				if (result.models === null) {
					holder.meta = { ...holder.meta, source: 'builtin', error: result.error }
					return
				}
				holder.pricing = resolvePricing(config?.pricing, toPricingTable(result.models))
				holder.meta = {
					source: result.source,
					url: result.url ?? refreshConfig.url,
					checkedAt: PRICING_CHECKED_AT,
					fetchedAt: result.fetchedAt,
					error: result.error
				}
			})
			.catch((error) => {
				holder.meta = { ...holder.meta, error: error instanceof Error ? error.message : String(error) }
			})
	}

	// 余额路由与树路由是两个独立功能：关掉余额（balance.enabled=false）只应下线余额，
	// 不能顺带杀掉子代理树汇总 —— 那会让 pill 永远回退到「仅本会话」的费用。
	if (balanceConfig.enabled) {
		const readBalance = createBalanceSource(ctx, balanceConfig)
		ctx.effect(
			() =>
				ctx.webServer.register({
					kind: 'exact',
					path: BALANCE_PATH,
					handler: async (req, res) => {
						const refused = foreignCallerOf(req)
						if (refused !== null) {
							writeJson(res, refused.status, { ok: false, error: refused.error })
							return
						}
						const url = new URL(req.url ?? BALANCE_PATH, 'http://localhost')
						const result = await readBalance(url.searchParams.get('refresh') === '1')
						writeJson(res, 200, { ...result, lowThreshold: balanceConfig.lowThreshold, client: CLIENT_POLL_DEFAULTS })
					}
				}),
			'cost-pill: balance route'
		)
	}

	// —— 智谱 GLM Coding Plan 额度（loopback-only）：zai-coding-cn 会话的 5h/周窗口 ——
	// 与余额路由相互独立：关掉 balance 不影响额度，反之亦然。
	const zaiQuotaConfig = resolveZaiQuotaConfig(config?.zaiQuota)
	if (zaiQuotaConfig.enabled) {
		const readZaiQuota = createZaiQuotaSource(ctx, zaiQuotaConfig)
		ctx.effect(
			() =>
				ctx.webServer.register({
					kind: 'exact',
					path: ZAI_QUOTA_PATH,
					handler: async (req, res) => {
						const refused = foreignCallerOf(req)
						if (refused !== null) {
							writeJson(res, refused.status, { ok: false, error: refused.error })
							return
						}
						const url = new URL(req.url ?? ZAI_QUOTA_PATH, 'http://localhost')
						const result = await readZaiQuota(url.searchParams.get('refresh') === '1')
						writeJson(res, 200, { ...result, warnThreshold: zaiQuotaConfig.warnThreshold, client: CLIENT_POLL_DEFAULTS })
					}
				}),
			'cost-pill: zai-quota route'
		)
	}

	// —— 含子代理树的费用汇总（loopback-only）——
	// 投影只覆盖本会话日志；子代理是独立会话、烧同一个余额。这条路由把「本会话 + 整棵
	// 子代理树」折出来交给浏览器。折叠按日志 mtime 增量缓存，轮询成本 = 20 次 stat。
	const sessionDirs = new Map() // 会话 id → 工作区目录
	const foldCache = new Map() // 日志路径 → { mtimeMs, state }
	const readTree = createTreeSource(sessionDirs, foldCache, config?.subagents, holder)
	ctx.effect(
		() =>
			ctx.webServer.register({
				kind: 'exact',
				path: TREE_PATH,
				handler: async (req, res) => {
					const refused = foreignCallerOf(req)
					if (refused !== null) {
						writeJson(res, refused.status, { ok: false, error: refused.error })
						return
					}
					const url = new URL(req.url ?? TREE_PATH, 'http://localhost')
					const sessionId = url.searchParams.get('session') ?? ''
					if (sessionId === '') {
						writeJson(res, 400, { ok: false, error: 'missing session' })
						return
					}
					writeJson(res, 200, await readTree(normalizeSessionId(sessionId)))
				}
			}),
		'cost-pill: tree route'
	)
}

//#region 子代理树汇总

function createTreeSource(sessionDirs, foldCache, subagentConfig, holder) {
	const includeSubagents = subagentConfig === undefined || subagentConfig === null ? true : subagentConfig !== false
	return async function readTree(rootId) {
		if (!includeSubagents) return { ok: true, sessionId: rootId, includeSubagents: false }
		// 定位该会话的工作区目录（首次之后缓存）
		let workspace = sessionDirs.get(rootId)
		if (workspace === undefined) {
			workspace = findWorkspaceDir(sessionsRoot(), rootId)
			if (workspace !== undefined) sessionDirs.set(rootId, workspace)
		}
		if (workspace === undefined) {
			return { ok: false, error: 'workspace-not-found', sessionId: rootId }
		}

		// 工作区里所有会话的头部（构建父子树用），60 秒缓存
		const now = Date.now()
		let headers = headerCache.get(workspace)
		if (headers === undefined || now - headers.at > 60_000) {
			headers = { at: now, sessions: listWorkspaceSessions(workspace) }
			headerCache.set(workspace, headers)
		}

		const treeIds = collectTree(headers.sessions, rootId)
		let total = 0
		let subagentCost = 0
		let subagentCount = 0
		let own = null
		const members = []
		for (const id of treeIds) {
			const logPath = sessionLogFile(workspace, id)
			let mtimeMs
			try {
				mtimeMs = statSync(logPath).mtimeMs
			} catch {
				continue // 日志还没落盘的活会话
			}
			const cachedFold = foldCache.get(logPath)
			let state
			if (cachedFold !== undefined && cachedFold.mtimeMs === mtimeMs) {
				state = cachedFold.state
			} else {
				try {
					state = foldFile(logPath, initialState())
				} catch {
					continue
				}
				foldCache.set(logPath, { mtimeMs, state })
			}
			const entryView = viewOf(state, holder.pricing, holder.meta)
			if (id === rootId) own = { key: id, ...entryView }
			else {
				subagentCost += entryView.cost
				subagentCount += 1
				members.push({ key: id, cost: entryView.cost, samples: entryView.samples })
			}
			total += entryView.cost
		}
		members.sort((a, b) => b.cost - a.cost)
		return {
			ok: true,
			sessionId: rootId,
			includeSubagents,
			own: own === null ? null : { cost: own.cost, samples: own.samples },
			subagents: { count: subagentCount, cost: subagentCost, members: members.slice(0, 20) },
			total,
			// 兼容：客户端把 total 当「费用」显示，把 samples 当「有没有样本」判断
			samples: own === null ? 0 : own.samples,
			fetchedAt: now
		}
	}
}

const headerCache = new Map() // 工作区目录 → { at, sessions }

//#endregion

