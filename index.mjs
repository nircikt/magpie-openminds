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

const pkg = createRequire(import.meta.url)("./package.json")
const VERSION = pkg.version
const USER_AGENT = `magpie-openminds/${VERSION}`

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
        let auth = null
        if (typeof getAuth === "function") {
          try {
            // await 同时覆盖同步返回、同步抛错、Promise reject；.catch() 对同步 getter 会 TypeError。
            auth = await getAuth()
          } catch (err) {
            return { windows: [], signIn: "kept", error: `读取凭据失败：${err?.message ?? err}` }
          }
        }
        const key = keyOf(auth)
        if (!key) return { windows: [] }
        return readUsage({
          fetchImpl,
          key,
          userAgent: USER_AGENT,
          signal: opts?.signal,
          force: opts?.asked === true || opts?.printOnly === true,
        })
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
