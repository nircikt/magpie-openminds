import test from "node:test"
import assert from "node:assert/strict"
import { mapUsage, readUsage } from "../src/usage.mjs"

test("按量计费：quota 同时给 limit/used → 参与路由的窗口", () => {
  const out = mapUsage({ mode: "quota_limited", quota: { limit: 10, used: 2.5, remaining: 7.5, unit: "USD" }, remaining: 7.5, unit: "USD" })
  const w = out.windows.find((x) => x.name === "额度")
  assert.equal(w.limit, 10)
  assert.equal(w.used, 2.5)
  assert.equal(w.unit, "USD")
  assert.match(w.display, /7\.50/)
})

test("只有余额没有额度 → 只给 balance，绝不写 used:0", () => {
  const out = mapUsage({ mode: "unrestricted", remaining: 12.25, unit: "USD" })
  const w = out.windows.find((x) => x.name === "余额")
  assert.equal(w.balance, 12.25)
  assert.equal("used" in w, false)
})

test("rate_limits → 5h/1d/7d 窗口（名称为中文，used 原样）", () => {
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
  assert.equal(five.used, 0.25)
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
  assert.equal(out.windows[0].used, 1)
})

test("limit 为 0 或缺失时不产窗口（0 = 不限量，不是已用尽）", () => {
  const out = mapUsage({ mode: "quota_limited", quota: { limit: 0, used: 0, remaining: 0 } })
  assert.equal(out.windows.filter((w) => w.name === "额度").length, 0)
})

test("readUsage：401 → signIn expired；5xx → error 文本；网络炸 → error", async () => {
  const unauth = await readUsage({ fetchImpl: async () => new Response("{}", { status: 401 }), key: "k", userAgent: "t" })
  assert.equal(unauth.signIn, "expired")

  const boom = await readUsage({ fetchImpl: async () => new Response("{}", { status: 502 }), key: "k", userAgent: "t" })
  assert.match(boom.error, /502/)
  assert.equal(boom.signIn, "kept")

  const disabled = await readUsage({
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: "unsupported_endpoint", message: "This service only supports Codex CLI" } }), { status: 404 }),
    key: "k",
    userAgent: "t",
  })
  assert.equal(disabled.signIn, "kept")
  assert.match(disabled.error, /only supports Codex CLI/)

  const thrown = await readUsage({
    fetchImpl: async () => {
      throw new Error("ECONNRESET")
    },
    key: "k",
    userAgent: "t",
  })
  assert.match(thrown.error, /ECONNRESET/)
})

test("readUsage：正常响应被打成 windows", async () => {
  const payload = { mode: "quota_limited", quota: { limit: 20, used: 5, remaining: 15, unit: "USD" } }
  const out = await readUsage({ fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }), key: "k", userAgent: "t" })
  assert.equal(out.windows[0].limit, 20)
  assert.equal(out.windows[0].used, 5)
})

test("readUsage：没有 key 时直接空窗口，不发请求", async () => {
  let called = 0
  const out = await readUsage({
    fetchImpl: async () => {
      called += 1
      return new Response("{}")
    },
    key: "",
    userAgent: "t",
  })
  assert.deepEqual(out.windows, [])
  assert.equal(called, 0)
})
