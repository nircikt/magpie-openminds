// 额度卡片：GET /v1/usage（同一把 sk- 密钥即可读，无需账号登录态）
//
// 站点响应实测形状（源码 internal/handler/gateway_handler.go 的 usageQuotaLimited / usageUnrestricted）：
//   mode: "quota_limited" | "unrestricted"
//   quota: {limit, used, remaining, unit:"USD"}        按量计费分组
//   rate_limits: [{window:"5h"|"1d"|"7d", limit, used, remaining, reset_at}]
//   planName / subscription: {daily_usage_usd, daily_limit_usd, weekly_*, monthly_*, expires_at}
//
// 铁律：厂商报了 used 就原样给（漏报会把耗尽账号排到队首）；没报就省略，绝不填 0。
const TIMEOUT_MS = 10_000

function num(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v)
  return null
}

function windowName(id) {
  return { "5h": "5 小时", "1d": "今日", "7d": "本周" }[id] ?? String(id)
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
      display: remaining !== null ? `余 $${remaining.toFixed(2)}` : undefined,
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
      if (rl?.reset_at) w.resetsAt = rl.reset_at
      if (num(rl?.remaining) !== null) w.display = `余 ${num(rl.remaining)}`
      windows.push(w)
    }
  }

  const out = { windows }
  if (plan) out.plan = plan
  if (numberSafe(payload.days_until_expiry) !== null) out.until = `${payload.days_until_expiry} 天后到期`
  return out
}

function numberSafe(v) {
  return num(v)
}

export async function readUsage({ fetchImpl, key, userAgent, signal, timeoutMs = TIMEOUT_MS }) {
  if (!key) return { windows: [] }
  const ctrl = new AbortController()
  const merged = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  const timer = setTimeout(() => ctrl.abort(new Error("usage timeout")), timeoutMs)
  try {
    const res = await fetchImpl("https://openminds.one/v1/usage", {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, "x-api-key": key, "user-agent": userAgent, "accept-encoding": "identity" },
      signal: merged,
    })
    if (res.status === 401) return { windows: [], signIn: "expired" }
    if (!res.ok) {
      // 站点可把 /v1/usage 整个关掉（实测 404 unsupported_endpoint：
      // "This service only supports Codex CLI, Claude Code and Gemini CLI."）。
      // 额度读不到不是账号失效，别标 expired；用 kept + 简洁提示。
      const text = await res.text().catch(() => "")
      let msg = `OpenMinds ${res.status}`
      try {
        const body = JSON.parse(text)
        msg = body?.error?.message ?? body?.message ?? msg
      } catch {
        /* 非 JSON 错误体用状态码文案 */
      }
      return { windows: [], signIn: "kept", error: msg }
    }
    const payload = await res.json().catch(() => null)
    if (!payload) return { windows: [], signIn: "kept", error: "额度接口返回无法解析" }
    return mapUsage(payload)
  } catch (err) {
    return { windows: [], error: String(err?.message ?? err) }
  } finally {
    clearTimeout(timer)
  }
}
