import test from "node:test"
import assert from "node:assert/strict"
import { createRelay } from "../src/relay.mjs"
import { createResponsesAggregator } from "../src/responses.mjs"
import { createCatalogReader } from "../src/catalog.mjs"
import { readUsage } from "../src/usage.mjs"
import { OpenMindsPlugin } from "../index.mjs"

const B = "https://openminds.one/v1"

const relayWith = (body, ct = "text/event-stream", status = 200) =>
  createRelay({
    fetchImpl: async () => new Response(body, { status, headers: { "content-type": ct } }),
    getAuth: async () => ({ key: "k" }),
    keyOf: (a) => a.key,
  })

const POST = (url = `${B}/messages`) => ({ method: "POST", body: JSON.stringify({ model: "x" }) })

const GOOD =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"x"}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"完整回答"}}\n\n' +
  'event: message_stop\ndata: {"type":"message_stop"}\n\n'

// BUG-A：聚合器的 warn 曾引用闭包外的 log → 任何一帧坏 data 都让整段回答变 502
// "log is not defined"。守卫自身不能成为失败点。
for (const [name, body] of [
  ["中间插入无法解析的 data 帧", `${GOOD}data: \n\n`],
  ["末尾 [DONE] 带尾空格", `${GOOD}data: [DONE] \n\n`],
  ["被截断的 JSON 帧", `${GOOD}data: {"type":"content_block_delta","index":0,\n\n`],
]) {
  test(`坏帧不毁掉整段回答：${name}`, async () => {
    const res = await relayWith(body)(`${B}/messages`, POST())
    assert.equal(res.status, 200)
    const msg = await res.json()
    assert.equal(msg.content[0].text, "完整回答")
  })
}

// BUG-B：response.completed 带「非空但空壳」的 output 时，delta 必须回填而不是静默丢掉
for (const [name, output] of [
  ["output 为空数组", []],
  ["message item 的 content 为空数组", [{ type: "message", role: "assistant", content: [] }]],
  ["output_text 的 text 是空串", [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] }]],
]) {
  test(`completed 空壳回填：${name}`, () => {
    const a = createResponsesAggregator()
    for (const f of [
      { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "AB" },
      { type: "response.completed", response: { id: "r", status: "completed", output } },
    ]) a.push({ json: f })
    const out = a.result()
    assert.equal(out.id, "r")
    assert.equal(out.output[0].content[0].text, "AB")
  })
}

test("completed 自带正文时以 completed 为准，不被 delta 覆盖", () => {
  const a = createResponsesAggregator()
  for (const f of [
    { type: "response.output_item.added", output_index: 0, item: { type: "message", role: "assistant", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "delta" },
    { type: "response.completed", response: { id: "r", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "上游正文" }] }] } },
  ]) a.push({ json: f })
  assert.equal(a.result().output[0].content[0].text, "上游正文")
})

test("completed 里非 message item（function_call/reasoning）也算可读，不回填", () => {
  const a = createResponsesAggregator()
  a.push({ json: { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "x" } })
  a.push({ json: { type: "response.completed", response: { id: "r", output: [{ type: "function_call", name: "f", arguments: "{}" }] } } })
  const out = a.result()
  assert.equal(out.output[0].type, "function_call")
  assert.equal(out.output[0].name, "f")
})

// BUG-C：真实 undici 语义下 abort 落在挂起的 body.read() 上（AbortError 拒绝），
// 不能变成 502 aggregate_failed —— 宿主会把用户取消记成上游故障并重试。
test("abort 落在挂起的 read 上 → 499 cancelled，不是 502", async () => {
  const ctrl = new AbortController()
  const relay = createRelay({
    fetchImpl: async (u, init) => {
      let c
      const body = new ReadableStream({
        start(x) {
          c = x
          x.enqueue(new TextEncoder().encode('event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n'))
        },
      })
      init.signal.addEventListener("abort", () => {
        try {
          c.error(new DOMException("This operation was aborted", "AbortError"))
        } catch {}
      })
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    },
    getAuth: async () => ({ key: "k" }),
    keyOf: (a) => a.key,
  })
  setTimeout(() => ctrl.abort(), 20)
  const res = await relay(`${B}/messages`, { ...POST(), signal: ctrl.signal })
  assert.equal(res.status, 499)
  const err = await res.json()
  assert.equal(err.error.code, "cancelled")
  assert.notEqual(err.error.code, "aggregate_failed")
})

// BUG-D：站点强制流式 → 首字节后的错误只能走带内帧，8 类标准 type 必须分别归一
const IN_BAND = [
  ["authentication_error", 401, "sign_in_expired", "expired"],
  ["invalid_request_error", 400, "invalid_request_error", null],
  ["permission_error", 403, "permission_error", "kept"],
  ["not_found_error", 404, "model_unavailable", "kept"],
  ["rate_limit_error", 429, "rate_limited", null],
  ["overloaded_error", 503, "upstream_unavailable", "kept"],
  ["billing_error", 402, "insufficient_balance", "kept"],
  ["api_error", 502, "api_error", null],
]

for (const [type, status, code, signIn] of IN_BAND) {
  test(`带内错误类型 ${type} → ${status} ${code}`, async () => {
    const body = `event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message: "m" } })}\n\n`
    const res = await relayWith(body)(`${B}/messages`, POST())
    assert.equal(res.status, status)
    assert.equal(res.headers.get("x-magpie-sign-in"), signIn)
    assert.equal((await res.json()).error.code, code)
  })
}

// BUG-E：错误信封的判定按正文形状，不按 content-type（网关会把 JSON 改成 text/plain）
for (const ct of ["application/json", "text/plain", "text/html"]) {
  test(`GET 错误信封不吃 content-type 豁免：${ct}`, async () => {
    const res = await relayWith('{"code":"UNAUTHORIZED","message":"bad key"}', ct)("https://openminds.one/v1/usage", { method: "GET" })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  })

  test(`count_tokens 错误信封不吃 content-type 豁免：${ct}`, async () => {
    const res = await relayWith('{"code":"INVALID_API_KEY","message":"bad key"}', ct)(`${B}/messages/count_tokens`, POST(`${B}/messages/count_tokens`))
    assert.equal(res.status, 401)
  })
}

// BUG-F：GET 分支的带内 429 也必须带 retry-after（与主路径同口径）
test("GET 分支带内 429 带 retry-after", async () => {
  const res = await relayWith('{"code":"rate_limit_error","message":"slow"}', "application/json")("https://openminds.one/v1/models", { method: "GET" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "5")
})

test("GET 分支 429 沿用上游 retry-after", async () => {
  const relay = createRelay({
    fetchImpl: async () => new Response('{"code":"rate_limit_error"}', { status: 429, headers: { "content-type": "application/json", "retry-after": "37" } }),
    getAuth: async () => ({ key: "k" }),
    keyOf: (a) => a.key,
  })
  const res = await relay("https://openminds.one/v1/models", { method: "GET" })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "37")
})

// BUG-G：text/plain SSE 兜底与真 SSE 路径的错误头必须一致
test("text/plain SSE 兜底保留 sign-in / retry-after", async () => {
  const body = 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow"}}\n\n'
  const plain = await relayWith(body, "text/plain")(`${B}/messages`, POST())
  const sse = await relayWith(body, "text/event-stream")(`${B}/messages`, POST())
  assert.equal(plain.status, 429)
  assert.equal(plain.status, sse.status)
  assert.equal(plain.headers.get("retry-after"), sse.headers.get("retry-after"))
  assert.equal(plain.headers.get("retry-after"), "5")
})

// BUG-H：body.type 不是错误类型时不能当业务码，否则合法空 content 被当错误信封
test("合法空 content 的 message 不被当错误信封", async () => {
  const p = { id: "msg_1", type: "message", role: "assistant", model: "claude-x", content: [], stop_reason: "end_turn" }
  const res = await relayWith(JSON.stringify(p), "application/json")(`${B}/messages`, POST())
  assert.equal(res.status, 200)
  const msg = await res.json()
  assert.deepEqual(msg.content, [])
  assert.equal(msg.type, "message")
})

test("HTTP 401 + authentication_error → 401 expired（不再降级成 403 kept）", async () => {
  const res = await relayWith('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', "application/json", 401)(
    `${B}/messages`,
    POST(),
  )
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
})

test("HTTP 401 + 模型级文案仍降级 403 kept（分组限制不杀账号）", async () => {
  const res = await relayWith('{"type":"error","error":{"type":"not_available_error","message":"claude-x is not available for this group"}}', "application/json", 401)(
    `${B}/messages`,
    POST(),
  )
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

// BUG-B4：宿主取消目录请求不能把静态兜底写进 30s 失败缓存
test("目录读取被取消不毒化缓存：下一次仍打上游", async () => {
  let calls = 0
  const reader = createCatalogReader({
    fetchImpl: async (url, init) => {
      calls += 1
      const signal = init?.signal
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"))
        signal?.addEventListener?.("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
        setTimeout(() => resolve(new Response(JSON.stringify({ data: [{ id: "gpt-6.1-sol" }, { id: "gpt-6-astra" }] }), { status: 200 })), 5)
      })
    },
    getKey: (a) => a?.key ?? "",
    userAgent: "t",
  })
  const ctrl = new AbortController()
  setTimeout(() => ctrl.abort(), 5)
  const first = await reader.read("k", { signal: ctrl.signal })
  assert.equal(first[Symbol.for("magpie.fellBack")], true)
  const second = await reader.read("k", {})
  assert.equal(second[Symbol.for("magpie.fellBack")], false)
  assert.ok(second["gpt-6-astra"])
  assert.equal(calls, 2)
})

test("目录取消：取消瞬间就返回兜底，不等 15s", async () => {
  const reader = createCatalogReader({
    fetchImpl: async (url, init) => {
      const signal = init?.signal
      return new Promise((resolve, reject) => {
        signal?.addEventListener?.("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true })
      })
    },
    getKey: (a) => a?.key ?? "",
    userAgent: "t",
  })
  const ctrl = new AbortController()
  const t = Date.now()
  setTimeout(() => ctrl.abort(), 10)
  const models = await reader.read("k", { signal: ctrl.signal })
  assert.ok(Date.now() - t < 2000)
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
})

// BUG-B7：上游 id 为原型名时不能改模型表原型 / 不能拖累整份目录
test("目录跳过原型名 id，其余模型照常收录", async () => {
  const reader = createCatalogReader({
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "__proto__" }, { id: "gpt-6.1-sol" }] }), { status: 200 }),
    getKey: (a) => a?.key ?? "",
    userAgent: "t",
  })
  const models = await reader.read("k")
  assert.ok(models["gpt-6.1-sol"])
  assert.equal(Object.getPrototypeOf(models), Object.prototype)
  assert.equal(models["id"], undefined)
})

test("目录只有原型名 id 时整份回落静态兜底，不产出毒化键", async () => {
  const reader = createCatalogReader({
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "__proto__" }, { id: "constructor" }] }), { status: 200 }),
    getKey: (a) => a?.key ?? "",
    userAgent: "t",
  })
  const models = await reader.read("k")
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
  assert.ok(models["gpt-6.1-sol"])
})

// BUG-B5：额度单飞不共享首个调用方的 signal（AC8）
test("额度单飞：发起方取消不毒化搭车方，也不写失败缓存", async () => {
  const cache = new Map()
  let calls = 0
  const fetchImpl = async (url, init) => {
    calls += 1
    return new Promise((resolve) => {
      setTimeout(() => resolve(new Response(JSON.stringify({ mode: "unrestricted", remaining: 10 }), { status: 200 })), 20)
    })
  }
  const ctrl = new AbortController()
  const a = readUsage({ fetchImpl, key: "k", userAgent: "t", cache, signal: ctrl.signal })
  const b = readUsage({ fetchImpl, key: "k", userAgent: "t", cache })
  setTimeout(() => ctrl.abort(), 5)
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(ra.error, "cancelled")
  assert.equal(rb.error, undefined)
  assert.equal(rb.windows[0].balance, 10)
  assert.equal(calls, 1)
  assert.equal(cache.get("k")?.failed, false)
})

test("额度：取消不写失败缓存（取消后立刻重读不返回 cancelled）", async () => {
  const cache = new Map()
  const fetchImpl = async () => {
    await new Promise((r) => setTimeout(r, 20))
    return new Response(JSON.stringify({ mode: "unrestricted", remaining: 7 }), { status: 200 })
  }
  const ctrl = new AbortController()
  const p = readUsage({ fetchImpl, key: "k", userAgent: "t", cache, signal: ctrl.signal })
  setTimeout(() => ctrl.abort(), 5)
  const cancelled = await p
  assert.equal(cancelled.error, "cancelled")
  // 关键：取消不能落成失败缓存
  assert.equal(cache.get("k"), undefined)
  const again = await readUsage({ fetchImpl, key: "k", userAgent: "t", cache })
  assert.equal(again.error, undefined)
  assert.equal(again.windows[0].balance, 7)
  assert.equal(cache.get("k")?.failed, false)
})

// BUG-B6：asked/printOnly（手动刷新）必须跳过长缓存
test("额度手动刷新（asked/printOnly）绕过 60s 缓存", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return new Response(JSON.stringify({ mode: "unrestricted", remaining: 10 + calls }), { status: 200 })
  }
  const p = await OpenMindsPlugin({}, { fetch: fetchImpl })
  const auth = async () => ({ key: "sk-1" })
  const first = await p.auth.usage(auth)
  assert.equal(first.windows[0].balance, 11)
  const again = await p.auth.usage(auth)
  assert.equal(again.windows[0].balance, 11)
  assert.equal(calls, 1)
  const forced = await p.auth.usage(auth, undefined, { asked: true, printOnly: true })
  assert.equal(forced.windows[0].balance, 12)
  assert.equal(calls, 2)
})

// 非法 JSON 请求体 / count_tokens 原样 / HEAD：确认新分支没破坏正常路径
test("HEAD /models 不误判成坏响应体", async () => {
  const relay = createRelay({
    fetchImpl: async () => new Response(null, { status: 200, headers: { "content-type": "application/json", etag: 'W/"x"' } }),
    getAuth: async () => ({ key: "k" }),
    keyOf: (a) => a.key,
  })
  const res = await relay("https://openminds.one/v1/models", { method: "HEAD" })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get("etag"), 'W/"x"')
})

test("GET /models 正常 JSON 照常返回", async () => {
  const res = await relayWith('{"data":[{"id":"gpt-6.1-sol"}]}', "application/json")("https://openminds.one/v1/models", { method: "GET" })
  assert.equal(res.status, 200)
  assert.equal((await res.json()).data[0].id, "gpt-6.1-sol")
})
