// 额度卡片：GET /v1/usage（兼容性映射；当前 key 分组实测 404 unsupported_endpoint，调用方按 kept 处理）
//
// 站点响应实测形状（源码 internal/handler/gateway_handler.go 的 usageQuotaLimited / usageUnrestricted）：
//   mode: "quota_limited" | "unrestricted"
//   quota: {limit, used, remaining, unit:"USD"}        按量计费分组
//   rate_limits: [{window:"5h"|"1d"|"7d", limit, used, remaining, reset_at}]
//   planName / subscription: {daily_usage_usd, daily_limit_usd, weekly_*, monthly_*, expires_at}
//
// 铁律：厂商报了 used 就原样给（漏报会把耗尽账号排到队首）；没报就省略，绝不填 0。
// 读不到 ≠ 账号失效：只有错误体里的码确实是账号级才 expired，其它一律 kept。
import { isAuthCode, codeOf, parseJsonSafe, readTextBounded } from "./errors.mjs"

const TIMEOUT_MS = 10_000
// 契约：成功结果可以长缓存（宿主一次渲染会连问多次），失败要短缓存（否则站点恢复后卡片还空着）。
const OK_TTL_MS = 60_000
const FAIL_TTL_MS = 5_000
const ERR_BYTES = 64 * 1024

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  return null
}

function windowName(id) {
  return { "5h": "5 小时", "1d": "今日", "7d": "本周" }[id] ?? String(id)
}

function isoOf(v) {
  const n = num(v)
  if (n === null) return typeof v === "string" && v.trim() ? v.trim() : undefined
  // <1e11 当秒，否则当毫秒
  const ms = n < 1e11 ? n * 1000 : n
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

export function mapUsage(payload) {
  if (!payload || typeof payload !== "object") return { windows: [] }
  const windows = []
  const plan = typeof payload.planName === "string" && payload.planName.trim()
    ? payload.planName.trim()
    : payload.mode === "quota_limited"
      ? "按量计费"
      : payload.mode === "unrestricted"
        ? "订阅"
        : undefined

  const quota = payload.quota && typeof payload.quota === "object" ? payload.quota : null
  const limit = num(quota?.limit)
  const used = num(quota?.used)
  const remaining = num(quota?.remaining ?? payload.remaining)
  if (limit !== null && limit > 0 && used !== null) {
    windows.push({
      name: "额度",
      limit,
      used,
      unit: "USD",
      span: 0,
      ...(remaining !== null ? { display: `余 $${remaining.toFixed(2)}` } : {}),
    })
  } else if (remaining !== null) {
    // 只有余额、没有额度上限：balance 不参与路由（绝不能写 used:0）
    windows.push({ name: "余额", balance: remaining, unit: "USD", display: `$${remaining.toFixed(2)}` })
  }

  const sub = payload.subscription && typeof payload.subscription === "object" ? payload.subscription : null
  if (sub) {
    const pairs = [
      ["今日", sub.daily_limit_usd, sub.daily_usage_usd],
      ["本周", sub.weekly_limit_usd, sub.weekly_usage_usd],
      ["本月", sub.monthly_limit_usd, sub.monthly_usage_usd],
    ]
    for (const [name, lim, usd] of pairs) {
      const l = num(lim)
      const u = num(usd)
      if (l !== null && l > 0 && u !== null) windows.push({ name, limit: l, used: u, unit: "USD" })
    }
  }

  if (Array.isArray(payload.rate_limits)) {
    for (const rl of payload.rate_limits) {
      const l = num(rl?.limit)
      const u = num(rl?.used)
      if (l === null || l <= 0) continue
      const w = { name: windowName(rl?.window), limit: l, unit: rl?.unit ?? "USD" }
      if (u !== null) w.used = u
      const resetAt = isoOf(rl?.reset_at)
      if (resetAt) w.resetsAt = resetAt
      const rest = num(rl?.remaining)
      if (rest !== null) w.display = `余 ${rest}`
      windows.push(w)
    }
  }

  const out = { windows }
  if (plan) out.plan = plan
  const until = isoOf(sub?.expires_at ?? payload.expires_at)
  if (until) out.until = until
  else if (num(payload.days_until_expiry) !== null) out.display = `${num(payload.days_until_expiry)} 天后到期`
  return out
}

export async function readUsage({ fetchImpl, key, userAgent, signal, timeoutMs = TIMEOUT_MS, cache }) {
  if (!key) return { windows: [] }
  // 宿主会在一次渲染里连问多次额度：短 TTL + inflight 去重，避免把站点打成 429。
  const store = cache ?? defaultCache
  const hit = store.get(key)
  if (hit && Date.now() - hit.at < (hit.failed ? FAIL_TTL_MS : OK_TTL_MS)) return hit.value
  const running = store.get(`inflight:${key}`)
  if (running) return running

  const task = (async () => {
    const ctrl = new AbortController()
    const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
    const timer = setTimeout(() => ctrl.abort(new Error("usage timeout")), timeoutMs)
    try {
      const res = await fetchImpl("https://openminds.one/v1/usage", {
        method: "GET",
        headers: { authorization: `Bearer ${key}`, "x-api-key": key, "user-agent": userAgent, "accept-encoding": "identity" },
        signal: merged,
      })
      if (!res.ok) {
        const text = await readTextBounded(res, { maxBytes: ERR_BYTES, timeoutMs: 5000 })
        const body = parseJsonSafe(text)
        let msg = `OpenMinds ${res.status}`
        if (body) msg = body?.error?.message ?? body?.message ?? body?.error ?? msg
        // 站点可把 /v1/usage 整个关掉（实测 404 unsupported_endpoint：
        // "This service only supports Codex CLI, Claude Code and Gemini CLI."）。
        // 额度读不到不是账号失效：只有错误体自己说是账号级才算 expired。
        const code = body ? codeOf(body) : ""
        const expired = res.status === 401 && isAuthCode(code)
        // 429/5xx 是瞬态：文案里带上 retry-after，方便用户知道「等多久再看」；但绝不标 expired。
        const retryAfter = res.headers.get("retry-after")
        const transient = res.status === 429 || res.status >= 500
        const suffix = transient && retryAfter ? `（${retryAfter}s 后可重试）` : ""
        const out = { windows: [], signIn: expired ? "expired" : "kept", error: msg + suffix }

        store.set(key, { at: Date.now(), value: out, failed: true })
        return out
      }
      const text = await readTextBounded(res, { maxBytes: 512 * 1024, timeoutMs })
      const payload = parseJsonSafe(text)
      if (!payload) {
        const out = { windows: [], signIn: "kept", error: "额度接口返回无法解析" }
        store.set(key, { at: Date.now(), value: out, failed: true })
        return out
      }
      const out = mapUsage(payload)
      store.set(key, { at: Date.now(), value: out, failed: false })
      return out
    } catch (err) {
      // 网络/超时：读不到额度，账号本身没被判死
      const out = { windows: [], signIn: "kept", error: String(err?.message ?? err) }
      store.set(key, { at: Date.now(), value: out, failed: true })
      return out
    } finally {
      clearTimeout(timer)
      store.delete(`inflight:${key}`)
    }
  })()
  store.set(`inflight:${key}`, task)
  return task
}

const defaultCache = new Map()
