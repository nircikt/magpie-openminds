import test from "node:test"
import assert from "node:assert/strict"
import { mapUsage, readUsage } from "../src/usage.mjs"

// 每个用例独立缓存，避免 30s TTL 串味
const fresh = (opts) => readUsage({ userAgent: "t", cache: new Map(), ...opts })

// 契约铁律：windows[].used 是「已用百分比」（0–100），绝对量放 amount。
// 把 USD 金额直接写进 used 会让 limit=3/used=3 显示成 3%，耗尽账号排不到队尾。
test("按量计费：quota 同时给 limit/used → used 是百分比，amount 是金额", () => {
  const out = mapUsage({ mode: "quota_limited", quota: { limit: 10, used: 2.5, remaining: 7.5, unit: "USD" }, remaining: 7.5, unit: "USD" })
  const w = out.windows.find((x) => x.name === "额度")
  assert.equal(w.limit, 10)
  assert.equal(w.used, 25)
  assert.equal(w.amount, 2.5)
  assert.equal(w.unit, "USD")
  assert.match(w.display, /7\.50/)
})

test("耗尽窗口 used=100（宿主可据此把账号排到最后）", () => {
  const out = mapUsage({ mode: "quota_limited", rate_limits: [{ window: "1d", limit: 3, used: 3, remaining: 0 }] })
  const w = out.windows.find((x) => x.name === "今日")
  assert.equal(w.used, 100)
  assert.equal(w.amount, 3)
  assert.ok(w.used >= 98)
})

test("只有余额没有额度 → 只给 balance，绝不写 used:0", () => {
  const out = mapUsage({ mode: "unrestricted", remaining: 12.25, unit: "USD" })
  const w = out.windows.find((x) => x.name === "余额")
  assert.equal(w.balance, 12.25)
  assert.equal("used" in w, false)
})

test("rate_limits → 5h/1d/7d 窗口（名称为中文，used 为百分比）", () => {
  const out = mapUsage({
    mode: "quota_limited",
    quota: { limit: 5, used: 1, remaining: 4, unit: "USD" },
    rate_limits: [
      { window: "5h", limit: 1, used: 0.25, remaining: 0.75, reset_at: "2026-12-13T05:00:00Z" },
      { window: "1d", limit: 3, used: 3, remaining: 0 },
    ],
  })
  const names = out.windows.map((w) => w.name)
  assert.ok(names.includes("5 小时"))
  assert.ok(names.includes("今日"))
  const five = out.windows.find((w) => w.name === "5 小时")
  assert.equal(five.limit, 1)
  assert.equal(five.used, 25)
  assert.equal(five.amount, 0.25)
  assert.equal(five.resetsAt, "2026-12-13T05:00:00Z")
})

test("订阅分组：daily / weekly / monthly 三条额度", () => {
  const out = mapUsage({
    mode: "unrestricted",
    planName: "公益月卡",
    subscription: { daily_usage_usd: 1, daily_limit_usd: 2, weekly_usage_usd: 3, weekly_limit_usd: 10, monthly_usage_usd: 4, monthly_limit_usd: 30 },
  })
  assert.equal(out.plan, "公益月卡")
  assert.equal(out.windows.length, 3)
  assert.equal(out.windows[0].limit, 2)
  assert.equal(out.windows[0].used, 50)
  assert.equal(out.windows[0].amount, 1)
})

test("limit 为 0 或缺失时不产窗口（0 = 不限量，不是已用尽）", () => {
  const out = mapUsage({ mode: "quota_limited", quota: { limit: 0, used: 0, remaining: 0 } })
  assert.equal(out.windows.filter((w) => w.name === "额度").length, 0)
})

test("readUsage：401 只有带账号级码才 expired；无码 401 / 5xx 一律 kept", async () => {
  const coded = await fresh({
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: "invalid_api_key", message: "bad" } }), { status: 401 }),
    key: "k",
  })
  assert.equal(coded.signIn, "expired")

  const noCode = await fresh({ fetchImpl: async () => new Response("{}", { status: 401 }), key: "k" })
  assert.equal(noCode.signIn, "kept")

  const boom = await fresh({ fetchImpl: async () => new Response("{}", { status: 502 }), key: "k" })
  assert.match(boom.error, /502/)
  assert.equal(boom.signIn, "kept")

  const disabled = await fresh({
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: "unsupported_endpoint", message: "This service only supports Codex CLI" } }), { status: 404 }),
    key: "k",
  })
  assert.equal(disabled.signIn, "kept")
  assert.match(disabled.error, /only supports Codex CLI/)

  const thrown = await fresh({
    fetchImpl: async () => {
      throw new Error("ECONNRESET")
    },
    key: "k",
  })
  assert.match(thrown.error, /ECONNRESET/)
  assert.equal(thrown.signIn, "kept")
})

test("readUsage：正常响应被打成 windows", async () => {
  const payload = { mode: "quota_limited", quota: { limit: 20, used: 5, remaining: 15, unit: "USD" } }
  const out = await fresh({ fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }), key: "k" })
  assert.equal(out.windows[0].limit, 20)
  assert.equal(out.windows[0].used, 25)
  assert.equal(out.windows[0].amount, 5)
})

test("readUsage：命中缓存不再发请求；不同 key 互不串味", async () => {
  let calls = 0
  const cache = new Map()
  const fetchImpl = async () => {
    calls += 1
    return new Response(JSON.stringify({ mode: "unrestricted", remaining: 9 }), { status: 200 })
  }
  await readUsage({ fetchImpl, key: "a", userAgent: "t", cache })
  await readUsage({ fetchImpl, key: "a", userAgent: "t", cache })
  assert.equal(calls, 1)
  await readUsage({ fetchImpl, key: "b", userAgent: "t", cache })
  assert.equal(calls, 2)
})

test("readUsage：没有 key 时直接空窗口，不发请求", async () => {
  let called = 0
  const out = await fresh({
    fetchImpl: async () => {
      called += 1
      return new Response("{}")
    },
    key: "",
  })
  assert.deepEqual(out.windows, [])
  assert.equal(called, 0)
})
