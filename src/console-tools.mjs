// Panel account actions. They stay internal to the provider card and are not
// registered as MCP tools; account slots are explicit and console sessions never
// replace chat keys.
import { readAuthStore, accountsOf, configDirOf, importBrowserSession, importSessionValues, sessionSummary } from "./session.mjs"

const accountSchema = { type: "string", minLength: 1, maxLength: 320, pattern: "^openminds(?:#[^#\\s]+)?$", description: "OpenMinds account slot (openminds or openminds#id)" }
const schema = (properties = {}, required = []) => ({ type: "object", properties: { account: accountSchema, ...properties }, required, additionalProperties: false })
const allowed = (args, keys) => args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).every(k => keys.includes(k))
const assertArgs = (args, keys) => { if (!allowed(args, keys)) throw Object.assign(new Error("invalid_arguments: unexpected tool arguments"), { status: 400 }) }
const clean = value => value && typeof value === "object" ? structuredClone(value) : value

export function createConsoleTools({ client, input = {}, options = {}, getAuth } = {}) {
  if (!client) throw new Error("console client is required")
  const directory = configDirOf(input, options)
  const resolveAccount = options.resolveAccount
  const resolve = async (account, ctx) => {
    const signal = ctx?.abort ?? ctx?.signal
    signal?.throwIfAborted()
    if (account !== undefined && (typeof account !== "string" || !/^openminds(?:#[^#\s]+)?$/.test(account) || account.length > 320)) throw Object.assign(new Error("invalid_account"), { status: 400 })
    if (resolveAccount) {
      const resolved = await resolveAccount(account, ctx)
      signal?.throwIfAborted()
      return resolved
    }
    if (typeof getAuth === "function") {
      const auth = await getAuth(account, ctx)
      signal?.throwIfAborted()
      if (auth?.key) return { id: account || "openminds", key: auth.key }
    }
    const store = await readAuthStore(`${directory}/plugin-auth.json`)
    signal?.throwIfAborted()
    let records = accountsOf(store)
    if (account) records = records.filter(x => x.id === account)
    if (!records.length) throw Object.assign(new Error("account_not_found: sign in to OpenMinds first"), { status: 404 })
    if (records.length > 1) throw Object.assign(new Error("account_ambiguous: specify the exact account slot"), { status: 409 })
    return records[0]
  }
  const run = async (args, ctx, keys, fn) => {
    assertArgs(args, ["account", ...keys])
    const account = await resolve(args.account, ctx)
    const signal = ctx?.abort ?? ctx?.signal
    signal?.throwIfAborted()
    const result = await fn(account, signal)
    // A dispatched write can settle as unknown after cancellation. Preserve the
    // persistent-journal warning so callers do not blindly submit it again.
    if (result?.outcome !== "ambiguous") signal?.throwIfAborted()
    return clean(result)
  }
  return {
    claim_status: {
      name: "OpenMinds 每日额度状态", description: "Read daily refill, upgrade progress, invitation rewards and Astra balance without claiming.", args: schema(),
      execute: (args = {}, ctx = {}) => run(args, ctx, [], (account, signal) => client.status({ account, signal })),
    },
    claim_daily: {
      name: "领取 OpenMinds 每日额度", description: "Top up today's daily balance to the site target. Already claimed is returned as done without another POST.", args: schema(),
      execute: (args = {}, ctx = {}) => run(args, ctx, [], (account, signal) => client.claimDaily({ account, signal })),
    },
    claim_rewards: {
      name: "领取 OpenMinds 邀请奖励", description: "Claim available invitation rewards into the permanent balance.", args: schema(),
      execute: (args = {}, ctx = {}) => run(args, ctx, [], (account, signal) => client.claimRewards({ account, signal })),
    },
    redeem_code: {
      name: "兑换 OpenMinds 福利码", description: "Redeem a site benefit code. Requires confirm=true. Unknown submissions must be checked in history, never retried blindly.",
      args: schema({ code: { type: "string", minLength: 1, maxLength: 256 }, confirm: { type: "boolean", const: true } }, ["code", "confirm"]),
      execute: (args = {}, ctx = {}) => {
        if (!allowed(args, ["account", "code", "confirm"])) throw Object.assign(new Error("invalid_arguments"), { status: 400 })
        if (args.confirm !== true) return { success: false, needConfirm: true, submitted: false, message: "Set confirm=true after checking the code and target account." }
        if (typeof args.code !== "string" || !args.code.trim() || args.code.trim().length > 256) throw Object.assign(new Error("invalid_code"), { status: 400 })
        return run(args, ctx, ["code", "confirm"], (account, signal) => client.redeem({ account, code: args.code, confirm: true, signal }))
      },
    },
    redeem_history: {
      name: "OpenMinds 兑换记录", description: "Read recent redemption history, including daily refill entries; codes are masked.",
      args: schema({ page: { type: "integer", minimum: 1, maximum: 100000 }, page_size: { type: "integer", minimum: 1, maximum: 50 } }),
      execute: (args = {}, ctx = {}) => {
        assertArgs(args, ["account", "page", "page_size"])
        if ((args.page !== undefined && (!Number.isInteger(args.page) || args.page < 1 || args.page > 100000)) || (args.page_size !== undefined && (!Number.isInteger(args.page_size) || args.page_size < 1 || args.page_size > 50))) throw Object.assign(new Error("invalid_page"), { status: 400 })
        return run(args, ctx, ["page", "page_size"], (account, signal) => client.history({ account, page: args.page ?? 1, pageSize: args.page_size ?? 20, signal }))
      }
    },
    import_browser_session: {
      name: "导入 OpenMinds 官网会话", description: "Import the already signed-in OpenMinds browser session for account actions. Does not change the chat API key.", args: schema(),
      execute: async (args = {}, ctx = {}) => {
        assertArgs(args, ["account"])
        const account = await resolve(args.account, ctx)
        const session = await importBrowserSession(directory, account, { fetch: client.fetchImpl, signal: ctx?.abort ?? ctx?.signal })
        return { success: true, message: "官网会话已导入，聊天密钥继续沿用。", ...sessionSummary(session) }
      },
    },
    import_session: {
      name: "保存 OpenMinds 官网会话", description: "Verify and save a website session supplied by the signed-in user. Never use the chat key as a website token.",
      args: schema({ token: { type: "string", minLength: 1, maxLength: 16384 }, refresh: { type: "string", maxLength: 16384 }, expires_at: { type: "number", minimum: 1 } }, ["token"]),
      execute: async (args = {}, ctx = {}) => {
        assertArgs(args, ["account", "token", "refresh", "expires_at"])
        if (typeof args.token !== "string" || !args.token.trim() || args.token.length > 16384 || (args.refresh !== undefined && (typeof args.refresh !== "string" || args.refresh.length > 16384)) || (args.expires_at !== undefined && (!Number.isFinite(args.expires_at) || args.expires_at <= 0))) throw Object.assign(new Error("invalid_session"), { status: 400 })
        const account = await resolve(args.account, ctx)
        const session = await importSessionValues(directory, account, { token: args.token, refresh: args.refresh, expiresAt: args.expires_at }, { fetch: client.fetchImpl, signal: ctx?.abort ?? ctx?.signal })
        return { success: true, message: "官网会话已验证并保存，聊天密钥不变。", ...sessionSummary(session) }
      },
    },
  }
}
