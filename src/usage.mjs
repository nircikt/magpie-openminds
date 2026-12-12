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
// HTTP 200 也可能是错误信封（new-api 栈常态）：必须归一，不能当成功缓存 60s。
import { parseJsonSafe, readTextBounded, isErrorEnvelope, normalizeVendorError } from "./errors.mjs"

const TIMEOUT_MS = 10_000
// 契约：成功结果可以长缓存（宿主一次渲染会连问多次），失败要短缓存（否则站点恢复后卡片还空着）。
const OK_TTL_MS = 60_000
const FAIL_TTL_MS = 5_000
const ERR_BYTES = 64 * 1024

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(v.trim())) {
    const n = Number(v.trim())
    if (Number.isFinite(n)) return n
  }
  return null
}

function usedPercent(used, limit) {
  if (used === null || limit === null || limit <= 0) return undefined
  return Math.max(0, Math.min(100, Math.round((used / limit) * 10000) / 100))
}

function quotaWindow(name, limit, used, extra = {}) {
  const pct = usedPercent(used, limit)
  return { name, limit, unit: "USD", span: 0, ...(pct === undefined ? {} : { used: pct }), ...(used === null ? {} : { amount: used }), ...extra }
}

// 原型键安全：constructor/toString/__proto__ 不能从对象原型继承出函数/对象当名字。
const WINDOW_NAMES = new Map([["5h", "5 小时"], ["1d", "今日"], ["7d", "本周"]])
function windowName(id) {
  const key = String(id ?? "")
  return WINDOW_NAMES.get(key) ?? key
}

function isoOf(v) {
  const n = num(v)
  if (n === null) {
    // 字符串日期必须真实有效才采纳；坏值省略。有效值保留原样（不强行重规范化，避免改写厂商口径）。
    if (typeof v === "string" && v.trim()) {
      const ms = Date.parse(v.trim())
      return Number.isNaN(ms) ? undefined : v.trim()
    }
    return undefined
  }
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
    windows.push(quotaWindow("额度", limit, used, remaining !== null ? { display: `余 $${remaining.toFixed(2)}` } : {}))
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
      if (l !== null && l > 0 && u !== null) windows.push({ name, limit: l, used: usedPercent(u, l), amount: u, unit: "USD" })
    }
  }

  if (Array.isArray(payload.rate_limits)) {
    for (const rl of payload.rate_limits) {
      const l = num(rl?.limit)
      const u = num(rl?.used)
      if (l === null || l <= 0) continue
      const pct = usedPercent(u, l)
      const w = { name: windowName(rl?.window), limit: l, unit: rl?.unit ?? "USD" }
      if (pct !== undefined) w.used = pct
      if (u !== null) w.amount = u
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

// 单体取消：只影响自己，不写缓存、不影响共享 inflight（AC8：发起方记账、搭车方取消不毒化全员）
function cancelledResult() {
  return { windows: [], signIn: "kept", error: "cancelled" }
}

function cloneUsage(out) {
  return structuredClone(out)
}

function isCancel(err) {
  return err?.name === "AbortError" || err?.code === "ABORT_ERR"
}

function abortError(reason) {
  return reason instanceof Error ? reason : new DOMException(String(reason ?? "aborted"), "AbortError")
}

const defaultCache = new Map()

export async function readUsage({ fetchImpl, key, userAgent, signal, timeoutMs = TIMEOUT_MS, cache, force = false }) {
  if (!key) return { windows: [] }
  if (signal?.aborted) return cancelledResult() // preabort：不发上游请求
  const store = cache ?? defaultCache
  // Symbol 与任意字符串 key（包括字面量 "inflight:…"）处于不同命名空间，账号键不能撞上内部任务元数据。
  const ikey = Symbol.for(`magpie.openminds.usage.inflight:${key}`)
  const hit = store.get(key)
  if (!force && hit && Date.now() - hit.at < (hit.failed ? FAIL_TTL_MS : OK_TTL_MS)) return cloneUsage(hit.value)
  let entry = store.get(ikey)
  if (!entry) {
    entry = startUsageTask({ fetchImpl, key, userAgent, timeoutMs, store })
    store.set(ikey, entry)
  }
  const out = await joinUsage(entry, signal, store, ikey)
  return cloneUsage(out)
}

// 共享任务只绑内部 ctrl + 硬 deadline race；调用方 signal 不进共享 promise。
function startUsageTask({ fetchImpl, key, userAgent, timeoutMs, store }) {
  const ctrl = new AbortController()
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort(new DOMException("usage timeout", "TimeoutError"))
      reject(new DOMException("usage timeout", "TimeoutError"))
    }, timeoutMs)
  })
  const run = (async () => {
    const res = await fetchImpl("https://openminds.one/v1/usage", {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, "x-api-key": key, "user-agent": userAgent, "accept-encoding": "identity" },
      signal: ctrl.signal,
    })
    if (!res.ok) {
      const text = await readTextBounded(res, { maxBytes: ERR_BYTES, timeoutMs: 5000, signal: ctrl.signal })
      const body = parseJsonSafe(text)
      // HTTP 错误与 200 信封共用同一归一器，避免 403 + AUTH_UNAUTHORIZED 被误判 kept。
      const norm = normalizeVendorError(res.status, body)
      // 裸 401 没有账号级业务码时属于不确定态，不能据此踢掉仍可能有效的静态 key。
      const explicitAuth = body && (body.code || body.error?.code || body.error?.type || body.type === "error")
      const expired = norm.signIn === "expired" && (res.status !== 401 || explicitAuth)
      const retryAfter = norm.retryAfter ?? res.headers.get("retry-after")
      const transient = norm.status === 429 || norm.status >= 500
      const suffix = transient && retryAfter ? `（${retryAfter}s 后可重试）` : ""
      return { windows: [], signIn: expired ? "expired" : "kept", error: norm.message + suffix, __failed: true }
    }
    const text = await readTextBounded(res, { maxBytes: 512 * 1024, timeoutMs, signal: ctrl.signal })
    const payload = parseJsonSafe(text)
    if (!payload) return { windows: [], signIn: "kept", error: "额度接口返回无法解析", __failed: true }
    // HTTP 200 错误信封：归一后按失败短缓存，鉴权类才 expired，绝不抹成干净空窗清掉 lapsed。
    if (isErrorEnvelope(payload)) {
      const norm = normalizeVendorError(200, payload)
      return { windows: [], signIn: norm.signIn === "expired" ? "expired" : "kept", error: norm.message, __failed: true }
    }
    return mapUsage(payload)
  })()
  run.catch(() => {})
  const promise = Promise.race([run, deadline])
    .then((out) => {
      const failed = out.__failed === true
      const value = failed ? { windows: out.windows, signIn: out.signIn, error: out.error } : out
      store.set(key, { at: Date.now(), value, failed })
      return value
    })
    .catch((err) => {
      // 用户取消（AbortError）不写缓存；内部超时/网络错误按失败短缓存，下一轮 5s 后重试。
      if (isCancel(err)) return cancelledResult()
      const out = { windows: [], signIn: "kept", error: String(err?.message ?? err) }
      store.set(key, { at: Date.now(), value: out, failed: true })
      return out
    })
    .finally(() => {
      clearTimeout(timer)
    })
  return { promise, ctrl, refs: 0 }
}

function joinUsage(entry, signal, store, ikey) {
  entry.refs += 1
  const release = () => {
    entry.refs -= 1
    if (entry.refs === 0) {
      entry.ctrl.abort(abortError("cancelled"))
      if (store.get(ikey) === entry) store.delete(ikey)
    }
  }
  if (!signal) return entry.promise.finally(release)
  if (signal.aborted) {
    release()
    return Promise.resolve(cancelledResult())
  }
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => {
      if (done) return
      done = true
      signal.removeEventListener("abort", onAbort)
      release()
      resolve(v)
    }
    const onAbort = () => finish(cancelledResult())
    signal.addEventListener("abort", onAbort, { once: true })
    entry.promise.then(finish, () => finish(cancelledResult()))
  })
}
