// Host account adapter: read the current slot dynamically, never guess among saved accounts.
import { readAuthStore, accountsOf } from "./session.mjs"

export const chatKey = auth => {
  const raw = auth?.key ?? auth?.access ?? auth?.apiKey ?? ""
  return typeof raw === "string" ? raw.trim().replace(/^bearer\s+/i, "").trim() : ""
}
export function createHostAccount({ input = {}, directory, getAuth } = {}) {
  const scopeOf = () => {
    try { const scope = input?.magpie?.account?.("openminds"); if (typeof scope === "string" && scope) return scope } catch { /* no host account bridge in imports/tests */ }
    return typeof input?.account === "string" ? input.account : ""
  }
  return async (requested, ctx = {}) => {
    if (requested !== undefined && (typeof requested !== "string" || !/^openminds(?:#[^#\s]+)?$/.test(requested))) throw Object.assign(new Error("invalid_account"), { status: 400 })
    const signal = ctx?.abort ?? ctx?.signal
    signal?.throwIfAborted()
    const currentScope = scopeOf()
    if (currentScope && !/^openminds(?:#[^#\s]+)?$/.test(currentScope)) throw Object.assign(new Error("invalid_account"), { status: 400 })
    const scope = requested || currentScope
    const getter = typeof ctx.getAuth === "function" ? ctx.getAuth : getAuth
    // A host getter is scoped to the current account, not an arbitrary requested slot.
    // Resolve a different explicit slot from disk instead of binding the current key to it.
    let hostAuth
    if (typeof getter === "function" && (!requested || requested === currentScope)) {
      try {
        hostAuth = await getter()
        signal?.throwIfAborted()
      } catch (error) {
        signal?.throwIfAborted()
        if (error?.name === "AbortError" || error?.code === "ABORT_ERR") throw error
        // Transient host getter failure: disk is the documented fallback.
      }
    }
    const hostKey = chatKey(hostAuth)
    if (scope && hostKey) return { id: scope, key: hostKey, auth: hostAuth }
    const store = await readAuthStore(`${directory}/plugin-auth.json`)
    signal?.throwIfAborted()
    let records = accountsOf(store)
    if (scope) records = records.filter(x => x.id === scope)
    else if (hostKey) records = records.filter(x => chatKey(x.auth) === hostKey)
    if (records.length === 1) return records[0]
    throw Object.assign(new Error(records.length ? "account_ambiguous: select an exact account slot" : "account_not_found"), { status: records.length ? 409 : 404 })
  }
}

export function mapConsoleWindows(status, { actions = false, sessionReady = false, claimedToday = false } = {}) {
  const finite = value => typeof value === "number" && Number.isFinite(value) && value >= 0
  const windows = []
  const target = status?.target_usd, used = status?.used_today
  const total = status?.balance, bonus = status?.bonus_left
  // The site balance includes the permanent wallet. Missing bonus is unknown, not zero.
  const daily = finite(total) && finite(bonus) ? Math.max(0, total - bonus) : null
  const limit = finite(target) ? target : finite(used) && finite(daily) ? used + daily : null
  if (limit > 0 && finite(used)) windows.push({ name: "今日额度", limit, used: Math.max(0, Math.min(100, used / limit * 100)), amount: used, unit: "USD", ...(finite(daily) ? { display: `余 $${daily.toFixed(2)}` } : {}) })
  else if (finite(daily)) windows.push({ name: "每日余额", balance: daily, unit: "USD", display: `$${daily.toFixed(2)}` })
  if (finite(status?.bonus_left) && status.bonus_left > 0) windows.push({ name: "永久额度", balance: status.bonus_left, unit: "USD", display: `$${status.bonus_left.toFixed(2)}` })
  const astra = status?.astra
  if (astra?.enabled === true && finite(astra?.left) && astra.left > 0) windows.push({ name: "Astra", balance: astra.left, unit: "USD", display: `$${astra.left.toFixed(2)}` })
  const out = { plan: "每日免费额度", windows, signIn: "kept" }
  if (finite(status?.raise_at) && finite(status?.next_usd) && finite(used)) {
    const remaining = Math.max(0, status.raise_at - used)
    const days = finite(status.days_done) && finite(status.need_days) ? ` · 连续 ${status.days_done}/${status.need_days} 天` : ""
    out.display = remaining > 0 ? `距升级还差 $${remaining.toFixed(2)}${days}` : `今日已达标 · 下一档 $${status.next_usd}`
  }
  if (actions) out.actions = [
    { id: "daily_claim", label: claimedToday ? "今日已补满" : "领取今日额度", confirm: claimedToday ? "核对今日领取状态，不重复提交" : "把今日剩余额度补足到站点档位" },
    { id: "claim_rewards", label: "领取邀请奖励" },
    { id: "redeem_code", label: "兑换福利码" },
    { id: "claim_status", label: sessionReady ? "刷新额度" : "导入官网会话" },
  ]
  return out
}
