// OpenMinds（openminds.one）magpie 插件 —— 只做装配，协议细节全在 src/
//
// 与站点对齐的三条硬事实（2026-12-13 实测 + 源码核对）：
//   1. /v1/chat/completions 被站点主动禁用 → 本插件按模型族分别走
//      Anthropic Messages（claude 系）与 OpenAI Responses（gpt / codex 系）。
//   2. 站点只接受 stream:true → loader 里的 relay 无条件强制流式，
//      非流式调用由插件把 SSE 聚合回 JSON（否则宿主拿到的就是 400 stream_required）。
//   3. /v1/models 用同一把 sk- 密钥可读；/v1/usage 在部分分组已 404 unsupported_endpoint，读不到就显式说清、不标账号失效。
import { createRequire } from "node:module"
import {
  PROVIDER,
  PROVIDER_NAME,
  BASE,
  ICON,
  SDK,
  MODEL_DEFS,
  modelEntry,
  modelsForConfig,
  modelsForProvider,
  sdkFor,
} from "./src/provider.mjs"
import { createRelay } from "./src/relay.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { readUsage, mapUsage } from "./src/usage.mjs"
import { errorResponse, parseJsonSafe, numOption } from "./src/errors.mjs"
import { configDirOf, loadSession, readAuthStore, accountsOf, importBrowserSession } from "./src/session.mjs"
import { createHostAccount, mapConsoleWindows } from "./src/host-account.mjs"
import { createConsoleClient } from "./src/console-api.mjs"
import { createConsoleTools } from "./src/console-tools.mjs"
import { startClaimPanel } from "./src/panel.mjs"

const pkg = createRequire(import.meta.url)("./package.json")
const VERSION = pkg.version
const USER_AGENT = `magpie-openminds/${VERSION}`

const isCancellation = error => error?.name === "AbortError" || error?.code === "ABORT_ERR" || error?.code === "cancelled"

function keyOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  const raw = auth.key ?? auth.access ?? auth.apiKey ?? ""
  const key = typeof raw === "string" ? raw.trim() : ""
  if (!key) return ""
  // 兼容用户把 "Bearer xxx" 整段粘进来
  return key.replace(/^bearer\s+/i, "").trim()
}

export const OpenMindsPlugin = async (input = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const log = (...args) => {
    void args
    // 宿主日志：token 绝不进日志
  }

  const catalog = createCatalogReader({
    fetchImpl,
    getKey: keyOf,
    userAgent: USER_AGENT,
    log,
  })

  const directory = configDirOf(input, options)
  const resolveAccount = createHostAccount({ input, directory, getAuth: options?.getAuth })
  const consoleClient = createConsoleClient({ fetchImpl, storeDir: directory, timeoutMs: numOption(options?.consoleTimeoutMs, 20_000) || 20_000 })
  const tools = createConsoleTools({ client: consoleClient, input, options: { ...options, storeDir: directory, resolveAccount } })
  // 浏览器官网会话导入（账号/登录区 oauth 登录选项用）；options.importBrowser 是测试接缝。
  const importBrowser = typeof options?.importBrowser === "function"
    ? options.importBrowser
    : (account, signal) => importBrowserSession(directory, account, { fetch: fetchImpl, signal })
  // The console client's persisted, day-scoped journal owns write deduplication.
  // An extra promise cache here would pin ambiguous results across days and share caller cancellation.
  const claimToday = async (account, signal) => {
    signal?.throwIfAborted()
    const result = await consoleClient.claimDaily({ account, signal })
    signal?.throwIfAborted()
    return result
  }
  const hostClaimOutcome = result => {
    if (result.outcome === "claimed") {
      const credit = result.credit?.amountUsd
      return { outcome: "claimed", ...(typeof credit === "number" && Number.isFinite(credit) && credit >= 0 ? { credit } : {}), message: result.message }
    }
    if (["done", "nothing"].includes(result.outcome)) return { outcome: "done", message: result.message || "今日额度已补满，无需重复领取" }
    if (result.outcome === "disabled") return { outcome: "inactive", message: result.message || "每日领取已暂停" }
    return { outcome: "failed", message: result.message || "领取结果待核实，请查看兑换记录" }
  }
  let panel
  let panelError = ""
  if (input?.magpie && options?.ui !== false) {
    try { panel = await startClaimPanel({ port: options?.uiPort ?? 3498, client: consoleClient, tools, storeDir: directory, version: VERSION }) }
    catch (error) { panelError = "领取与兑换面板暂不可用，可继续使用同包工具" }
  }

  const makeRelay = (getAuth) =>
    createRelay({
      fetchImpl,
      getAuth,
      keyOf,
      userAgent: USER_AGENT,
      log,
      // 上游空闲超时可调：options.idleMs / options.timeoutMs / 环境变量；0 = 关掉看门狗。
      idleMs: numOption(options?.idleMs ?? options?.timeoutMs ?? process.env.OPENMINDS_IDLE_MS, 180_000),
    })

  return {
    config: async (cfg) => {
      // 宿主在插件选项未配置时可能给 null（null 上写属性 = TypeError 炸宿主）
      if (cfg == null || typeof cfg !== "object") return
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(), // 未登录也给静态模型，否则卡片显示 0 models
        searches: false,
      }
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 1,
      methods: [
        {
          type: "api",
          label: "站点 API Key（openminds.one/keys 生成）",
          placeholder: "sk-…",
          validate: (v) => {
            const key = String(v ?? "").trim().replace(/^bearer\s+/i, "")
            if (!key) return "请填写站点密钥"
            if (key.length < 8) return "密钥太短，请复制完整 sk- 密钥"
            return undefined
          },
        },
        {
          // 账号/登录区的一键登录选项：读取本机浏览器里已登录的 openminds.one 官网会话，
          // 校验后导入（领取/兑换用），聊天 API Key 原样保留。与 OmniAI 的 type:"oauth"
          // 浏览器导入同契约：authorize 即时返回 {method:"auto", callback}，不联网不抛错；
          // 真正读取浏览器只在用户点选后由 callback 执行。
          type: "oauth",
          label: "导入浏览器官网登录（领取 / 兑换，保留现有 Key）",
          async authorize() {
            return {
              url: "https://openminds.one/login",
              method: "auto",
              instructions: "读取本机 Chrome/Edge 中 openminds.one 的现有登录并校验导入；聊天 API Key 不变。请先在浏览器登录官网。",
              callback: async (_input, ctx = {}) => {
                const signal = ctx?.signal ?? AbortSignal.timeout(45_000)
                try {
                  const getAuth = options?.getAuth
                  const auth = typeof getAuth === "function" ? await Promise.resolve().then(() => getAuth()).catch(() => null) : null
                  // 宿主把 oauth 登录跑在「新登录」作用域里：当前 key 可能为空、账号桥可能指向新槽。
                  // 因此账号解析必须独立于宿主作用域——先试 resolveAccount，再退回磁盘唯一账号，
                  // 再退回默认 openminds 槽（与 OmniAI loginFromBrowser 的 getStoredAuth 兜底同思路）。
                  let account = null
                  try { account = await resolveAccount(undefined, { getAuth, signal }) } catch { /* 新登录作用域无当前账号 */ }
                  if (!account) {
                    const records = accountsOf(await readAuthStore(`${directory}/plugin-auth.json`))
                    if (records.length === 1) account = records[0]
                    else if (records.length === 0) account = { id: "openminds" }
                    else return { type: "failed", error: "检测到多个账号，请先在上方选定一个 API Key 账号，再导入浏览器官网登录" }
                  }
                  signal.throwIfAborted?.()
                  const session = await importBrowser(account, signal)
                  const baseAuth = account.auth || auth || {}
                  return {
                    type: "success",
                    key: keyOf(baseAuth) || account.key || "",
                    access: session.token,
                    refresh: session.refresh || "",
                    expires: session.expiresAt ?? 0,
                    accountId: session.email ?? baseAuth.accountId,
                    ...(session.uid !== undefined ? { uid: session.uid } : {}),
                    metadata: {
                      ...(baseAuth.metadata || {}),
                      ...(session.email ? { email: session.email } : {}),
                      ...(session.uid !== undefined ? { uid: session.uid } : {}),
                      sessionSource: "browser",
                      sessionImportedAt: new Date().toISOString(),
                    },
                  }
                } catch (error) {
                  const raw = String(error?.message ?? error ?? "导入失败")
                  const msg = /account_ambiguous/.test(raw)
                    ? "检测到多个账号，请先在上方选定一个 API Key 账号，再导入浏览器官网登录"
                    : error?.requiresImport || /session_required|no matching/i.test(raw)
                      ? "浏览器里没有可用的官网登录，请先在浏览器登录 openminds.one 再导入"
                      : /browser_corrupt/i.test(raw)
                        ? "浏览器存储被占用，请关闭浏览器后重试导入"
                        : raw
                  return { type: "failed", error: msg.slice(0, 500) }
                }
              },
            }
          },
        },
      ],

      async loader(getAuth) {
        // 宿主异常态可能不给凭据读取器：返回显式 401，不抛裸 TypeError
        if (typeof getAuth !== "function") {
          return {
            baseURL: BASE,
            headers: { "user-agent": USER_AGENT },
            fetch: () => errorResponse(401, "sign_in_required", "请先登录 OpenMinds", { "x-magpie-sign-in": "expired" }),
          }
        }
        let auth
        try {
          auth = await getAuth()
        } catch (err) {
          // 凭据存储瞬态故障：受控 503 + kept，不抛裸异常炸宿主，也不误标 expired 踢人下线。
          return {
            baseURL: BASE,
            headers: { "user-agent": USER_AGENT },
            fetch: () => errorResponse(503, "credential_unavailable", `读取凭据失败：${err?.message ?? err}`, { "x-magpie-sign-in": "kept" }),
          }
        }
        if (!keyOf(auth)) {
          // 未登录必须显式 401 + X-Magpie-Sign-In: expired，返回 {} 会让宿主拿占位 key 直连上游
          return {
            baseURL: BASE,
            headers: { "user-agent": USER_AGENT },
            fetch: () => errorResponse(401, "sign_in_required", "请先登录 OpenMinds（填站点 sk- 密钥）", {
              "x-magpie-sign-in": "expired",
            }),
          }
        }
        return { baseURL: BASE, headers: { "user-agent": USER_AGENT }, fetch: makeRelay(getAuth) }
      },

      async usage(getAuth, _provider, opts = {}) {
        opts?.signal?.throwIfAborted()
        let auth = null
        if (typeof getAuth === "function") {
          try {
            // await 同时覆盖同步返回、同步抛错、Promise reject；.catch() 对同步 getter 会 TypeError。
            auth = await getAuth()
          } catch (err) {
            if (opts?.signal?.aborted || isCancellation(err)) throw err
            return { windows: [], signIn: "kept", error: `读取凭据失败：${err?.message ?? err}` }
          }
        }
        const key = keyOf(auth)
        if (!key) return { windows: [] }
        const billing = await readUsage({ fetchImpl, key, userAgent: USER_AGENT, signal: opts?.signal, force: opts?.asked === true || opts?.printOnly === true })
        opts?.signal?.throwIfAborted()
        if (billing.signIn === "expired" || billing.windows?.length) return billing
        try {
          const account = await resolveAccount(undefined, { getAuth, signal: opts?.signal })
          const session = await loadSession(directory, account, { signal: opts?.signal })
          if (!session) return { ...billing, windows: [], signIn: "kept", error: billing.error || "请导入官网会话以显示每日额度" }
          const result = await consoleClient.status({ account, signal: opts?.signal, force: opts?.asked === true || opts?.printOnly === true })
          const mapped = mapConsoleWindows(result.status, { actions: input?.magpie?.cardActions === true, sessionReady: true, claimedToday: result.status?.claimed_today === true || result.status?.claimed_today === 1 })
          return mapped
        } catch (error) {
          if (opts?.signal?.aborted || isCancellation(error)) throw error
          return { ...billing, windows: [], signIn: "kept", error: billing.error || "官网额度暂不可用，聊天密钥不受影响" }
        }
      },

      async checkin(getAuth, _provider, opts = {}) {
        try {
          const account = await resolveAccount(undefined, { getAuth, signal: opts?.signal })
          const session = await loadSession(directory, account, { signal: opts?.signal })
          if (!session) return { outcome: "ineligible", message: "请先导入官网会话；聊天密钥不变" }
          return hostClaimOutcome(await claimToday(account, opts?.signal))
        } catch (error) {
          if (opts?.signal?.aborted || isCancellation(error)) throw error
          return { outcome: "failed", message: error?.requiresImport ? "官网会话已过期，请重新导入；聊天密钥不变" : "每日领取暂不可用，请稍后查看状态" }
        }
      },
      async action(getAuth, _provider, opts = {}) {
        try {
          const account = await resolveAccount(undefined, { getAuth, signal: opts?.signal })
          if (opts.id === "daily_claim") return { message: hostClaimOutcome(await claimToday(account, opts.signal)).message }
          if (opts.id === "claim_rewards") return { message: (await consoleClient.claimRewards({ account, signal: opts.signal })).message }
          if (opts.id === "redeem_code") return { url: "https://openminds.one/redeem", message: "在官网兑换页输入福利码；也可在插件设置面板兑换" }
          if (opts.id === "claim_status") {
            const result = await consoleClient.status({ account, signal: opts.signal, force: true })
            const usd = value => typeof value === "number" && Number.isFinite(value) && value >= 0 ? `$${value}` : "待同步"
            return { message: `今日额度 ${usd(result.status?.target_usd)}，已用 ${usd(result.status?.used_today)}，永久额度 ${usd(result.status?.bonus_left)}` }
          }
          throw Object.assign(new Error("unknown_action"), { status: 400 })
        } catch (error) {
          if (opts.signal?.aborted || isCancellation(error)) throw error
          return { message: "操作未完成，请在官网会话导入后查看额度或兑换记录" }
        }
      },

      // 没有 refresh 端点：静态 sk- 密钥不声明续期（伪造续期只会写坏账号）
    },

    provider: {
      id: PROVIDER,
      async models(provider, ctx = {}) {
        const auth = ctx?.auth
        const key = keyOf(auth)
        // ctx.signal：宿主切页/换 provider 时立刻放弃目录请求，不占 15s
        const signal = ctx?.signal ?? ctx?.abort
        if (!key) return catalog.read("", { signal })
        return catalog.read(key, { signal })
      },
    },

    _internal: {
      consoleClient,
      resolveAccount,
      tools,
      mapConsoleWindows,
      hostClaimOutcome,
      panel: panel ?? null,
      panelError,
      PROVIDER,
      BASE,
      VERSION,
      keyOf,
      modelEntry,
      modelsForConfig,
      modelsForProvider,
      sdkFor,
      mapUsage,
      parseJsonSafe,
      MODEL_DEFS,
    },
  }
}
