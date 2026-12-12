// 运行时行为回归：直接 import 真实入口，用注入 fetch 覆盖全链路
import test from "node:test"
import assert from "node:assert/strict"
import { OpenMindsPlugin } from "../index.mjs"

const KEY = "sk-runtime-test"

function auth(key = KEY) {
  return async () => ({ type: "api", key })
}

const frame = (event, payload) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`
const STREAM = [
  frame("message_start", { type: "message_start", message: { id: "msg_rt", model: "claude-sonnet-4-5", role: "assistant", content: [], usage: { input_tokens: 3, output_tokens: 0 } } }),
  frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  frame("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "runtime-ok" } }),
  frame("content_block_stop", { type: "content_block_stop", index: 0 }),
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
  frame("message_stop", { type: "message_stop" }),
].join("")

test("真实入口：config → loader → 强制流式 → 聚合回 message 全链路", async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push({ url, init })
    if (url.includes("/v1/usage")) {
      return new Response(JSON.stringify({ mode: "quota_limited", quota: { limit: 10, used: 2, remaining: 8, unit: "USD" } }), { status: 200 })
    }
    return new Response(STREAM, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  const p = await OpenMindsPlugin({}, { fetch: fetchImpl })
  const cfg = {}
  await p.config(cfg)
  assert.ok(cfg.provider.openminds)

  const loader = await p.auth.loader(auth())
  const res = await loader.fetch("https://openminds.one/v1/messages", {
    method: "POST",
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 128, messages: [{ role: "user", content: "ping" }] }),
  })
  assert.equal(res.status, 200)
  const msg = await res.json()
  assert.equal(msg.content[0].text, "runtime-ok")
  assert.equal(JSON.parse(urls[0].init.body).stream, true)
  assert.equal(urls[0].init.headers.get("authorization"), `Bearer ${KEY}`)

  const q = await p.auth.usage(auth())
  assert.equal(q.windows[0].used, 20)
  assert.equal(q.windows[0].amount, 2)
  assert.equal(urls[1].url, "https://openminds.one/v1/usage")
})

test("真实入口：上游 401 经 loader 出来是 401 + expired，不折 200 正文", async () => {
  const p = await OpenMindsPlugin({}, { fetch: async () => new Response(JSON.stringify({ code: "INVALID_API_KEY" }), { status: 401 }) })
  const loader = await p.auth.loader(auth())
  const res = await loader.fetch("https://openminds.one/v1/messages", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  const body = await res.json()
  assert.equal(body.type, "error")
})

test("真实入口：缺凭据直接 401，零网络请求", async () => {
  let called = 0
  const p = await OpenMindsPlugin({}, { fetch: async () => {
    called += 1
    return new Response("{}")
  } })
  const loader = await p.auth.loader(auth(""))
  const res = await loader.fetch("https://openminds.one/v1/messages", { method: "POST", body: "{}" })
  assert.equal(res.status, 401)
  assert.equal(called, 0)
})

test("真实入口：模块加载对代理环境变量免疫", async () => {
  const keys = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"]
  const saved = new Map(keys.map((k) => [k, process.env[k]]))
  try {
    for (const k of keys) delete process.env[k]
    const a = await import("../index.mjs?proxy=off")
    for (const k of keys) process.env[k] = "http://127.0.0.1:7897"
    const b = await import("../index.mjs?proxy=on")
    assert.equal(typeof a.OpenMindsPlugin, "function")
    assert.equal(typeof b.OpenMindsPlugin, "function")
  } finally {
    for (const k of keys) {
      if (saved.get(k) === undefined) delete process.env[k]
      else process.env[k] = saved.get(k)
    }
  }
  const p = await OpenMindsPlugin({}, { fetch: async () => new Response("{}") })
  assert.equal(typeof p.provider.models, "function")
})
